'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const POKEMON = require('./pokemon');
const CHALLENGES = require('./challenges');

// ---------------------------------------------------------------------------
// Configurazione
// ---------------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const PARTY_CODE = String(process.env.PARTY_CODE || 'PIKACHU').trim();
const ADMIN_PASSWORD = String(process.env.ADMIN_PASSWORD || 'admin');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/+$/, '');
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const MUSIC_DIR = process.env.MUSIC_DIR || path.join(__dirname, '..', 'music');

if (!process.env.PARTY_CODE || !process.env.ADMIN_PASSWORD) {
  console.warn('[!] PARTY_CODE o ADMIN_PASSWORD non impostati: uso i valori di default. Impostali prima della festa!');
}

// Segreto per firmare il cookie admin: deriva dalla password, così cambiando password si invalidano le sessioni.
const ADMIN_TOKEN = crypto.createHmac('sha256', 'pokedex-admin').update(ADMIN_PASSWORD).digest('hex');

// ---------------------------------------------------------------------------
// Database
// ---------------------------------------------------------------------------
fs.mkdirSync(DATA_DIR, { recursive: true });
const db = new DatabaseSync(path.join(DATA_DIR, 'pokedex.db'));
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  PRAGMA busy_timeout = 3000;

  CREATE TABLE IF NOT EXISTS players (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    pin_hash TEXT NOT NULL,
    token TEXT NOT NULL UNIQUE,
    banned INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS pokemon (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    types TEXT NOT NULL,
    tag_code TEXT NOT NULL UNIQUE,
    active INTEGER NOT NULL DEFAULT 1,
    challenge TEXT NOT NULL DEFAULT ''
  );

  CREATE TABLE IF NOT EXISTS catches (
    id INTEGER PRIMARY KEY,
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    pokemon_id INTEGER NOT NULL REFERENCES pokemon(id),
    status TEXT NOT NULL DEFAULT 'valid',      -- valid | annulled
    created_at INTEGER NOT NULL,
    updated_at INTEGER
  );
  -- Un Pokémon può avere una sola cattura valida in tutta la partita
  CREATE UNIQUE INDEX IF NOT EXISTS one_owner_per_pokemon ON catches(pokemon_id) WHERE status = 'valid';

  CREATE TABLE IF NOT EXISTS events (
    id INTEGER PRIMARY KEY,
    type TEXT NOT NULL,                         -- join | login | scan | catch | challenge | annul | restore | ban | unban | pin | delete | settings
    player_id INTEGER,
    player_name TEXT,
    pokemon_id INTEGER,
    catch_id INTEGER,
    detail TEXT,
    created_at INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

  -- Coda delle sfide: se ne gioca una alla volta per tutta la festa (la più vecchia ancora aperta)
  CREATE TABLE IF NOT EXISTS challenge_queue (
    id INTEGER PRIMARY KEY,
    pokemon_id INTEGER NOT NULL REFERENCES pokemon(id),
    player_id INTEGER NOT NULL REFERENCES players(id) ON DELETE CASCADE,
    status TEXT NOT NULL DEFAULT 'waiting',     -- waiting | won | lost | left | cancelled
    origin TEXT NOT NULL DEFAULT 'scan',        -- scan (ha trovato il tag) | passed (ricevuta da chi ha fallito)
    from_player TEXT,                           -- per le sfide passate: chi l'ha fallita
    created_at INTEGER NOT NULL,
    started_at INTEGER,                         -- quando è arrivata in testa alla coda
    ended_at INTEGER
  );
  -- Un Pokémon può avere una sola sfida aperta alla volta
  CREATE UNIQUE INDEX IF NOT EXISTS one_open_challenge_per_pokemon ON challenge_queue(pokemon_id) WHERE status = 'waiting';
`);

function randomCode(len = 10) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(len);
  let out = '';
  for (let i = 0; i < len; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

// Colonna con l'ultima sfida letta da challenges.js (per sapere quando il file cambia)
if (!db.prepare('PRAGMA table_info(pokemon)').all().some((c) => c.name === 'challenge_file')) {
  db.exec('ALTER TABLE pokemon ADD COLUMN challenge_file TEXT');
}

if (db.prepare('SELECT COUNT(*) AS n FROM pokemon').get().n === 0) {
  const ins = db.prepare('INSERT INTO pokemon (id, name, types, tag_code) VALUES (?, ?, ?, ?)');
  tx(() => {
    for (const p of POKEMON) ins.run(p.id, p.name, p.types, randomCode());
  });
  console.log('Database inizializzato con 151 Pokémon.');
}

// Sincronizza le sfide da challenges.js: aggiorna solo quelle cambiate nel file dall'ultimo avvio,
// così le modifiche fatte dal pannello admin non vengono sovrascritte a ogni riavvio.
{
  const names = new Set(POKEMON.map((p) => p.name));
  const unknown = Object.keys(CHALLENGES).filter((n) => !names.has(n));
  if (unknown.length) console.warn(`[!] challenges.js: nomi non riconosciuti (controlla come sono scritti): ${unknown.join(', ')}`);

  const rows = db.prepare('SELECT id, name, challenge_file FROM pokemon').all();
  const upd = db.prepare('UPDATE pokemon SET challenge = ?, challenge_file = ? WHERE id = ?');
  let changed = 0;
  tx(() => {
    for (const r of rows) {
      const text = String(CHALLENGES[r.name] || '').trim();
      if (text && text !== r.challenge_file) {
        upd.run(text, text, r.id);
        changed++;
      }
    }
  });
  if (changed) console.log(`Sfide aggiornate da challenges.js: ${changed}`);
  const missing = POKEMON.filter((p) => !String(CHALLENGES[p.name] || '').trim()).map((p) => p.name);
  if (missing.length) console.log(`Pokémon senza sfida in challenges.js: ${missing.length}`);
}

function tx(fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const r = fn();
    db.exec('COMMIT');
    return r;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

function getSetting(key, def) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? JSON.parse(row.value) : def;
}
function setSetting(key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

function logEvent(type, { player, pokemonId = null, catchId = null, detail = null } = {}) {
  db.prepare('INSERT INTO events (type, player_id, player_name, pokemon_id, catch_id, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(type, player ? player.id : null, player ? player.name : null, pokemonId, catchId, detail, Date.now());
}

function hashPin(pin) {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pin, salt, 32).toString('hex');
}
function checkPin(pin, stored) {
  const [salt, hash] = stored.split(':');
  const test = crypto.scryptSync(pin, salt, 32);
  return crypto.timingSafeEqual(test, Buffer.from(hash, 'hex'));
}
function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

// ---------------------------------------------------------------------------
// Rate limiting semplice in memoria (anti brute-force su PIN e password admin)
// ---------------------------------------------------------------------------
const attempts = new Map();
function tooManyAttempts(key, max = 8, windowMs = 5 * 60 * 1000) {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.reset < now) return false;
  return a.count >= max;
}
function registerFailure(key, windowMs = 5 * 60 * 1000) {
  const now = Date.now();
  const a = attempts.get(key);
  if (!a || a.reset < now) attempts.set(key, { count: 1, reset: now + windowMs });
  else a.count++;
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of attempts) if (v.reset < now) attempts.delete(k);
}, 60 * 1000).unref();

// ---------------------------------------------------------------------------
// Server-Sent Events: notifica TV, admin e giocatori quando cambia qualcosa
// ---------------------------------------------------------------------------
const streams = new Set();
function broadcast(payload) {
  const msg = `event: update\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const res of streams) res.write(msg);
}
setInterval(() => {
  for (const res of streams) res.write(': ping\n\n');
}, 20 * 1000).unref();

// ---------------------------------------------------------------------------
// Helpers HTTP
// ---------------------------------------------------------------------------
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isHttps(req) {
  return (req.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
}

function setCookie(req, res, name, value, maxAgeSec) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (isHttps(req)) parts.push('Secure');
  const prev = res.getHeader('Set-Cookie') || [];
  res.setHeader('Set-Cookie', [...prev, parts.join('; ')]);
}

function clientIp(req) {
  return req.headers['cf-connecting-ip'] || (req.headers['x-forwarded-for'] || '').split(',')[0].trim() || req.socket.remoteAddress;
}

function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  return `${isHttps(req) ? 'https' : 'http'}://${req.headers.host}`;
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(body);
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 64 * 1024) throw new HttpError(413, 'Richiesta troppo grande');
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'JSON non valido');
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
};

function serveFile(res, file) {
  const full = path.join(PUBLIC_DIR, file);
  if (!full.startsWith(PUBLIC_DIR + path.sep)) return sendJson(res, 404, { error: 'Not found' });
  fs.readFile(full, (err, data) => {
    if (err) return sendJson(res, 404, { error: 'Not found' });
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

// ---------------------------------------------------------------------------
// Autenticazione
// ---------------------------------------------------------------------------
function currentPlayer(req) {
  const token = parseCookies(req).pt;
  if (!token) return null;
  return db.prepare('SELECT id, name, banned, created_at FROM players WHERE token = ?').get(token) || null;
}
function requirePlayer(req) {
  const p = currentPlayer(req);
  if (!p) throw new HttpError(401, 'Devi entrare nel gioco');
  if (p.banned) throw new HttpError(403, 'Il tuo account è stato sospeso dall\'admin');
  return p;
}
function isAdmin(req) {
  const t = parseCookies(req).at;
  return !!t && safeEqual(t, ADMIN_TOKEN);
}
function requireAdmin(req) {
  if (!isAdmin(req)) throw new HttpError(401, 'Accesso admin richiesto');
}
function canSeeLeaderboard(req, url) {
  const code = url.searchParams.get('code');
  return isAdmin(req) || !!currentPlayer(req) || (code && safeEqual(code.trim().toUpperCase(), PARTY_CODE.toUpperCase()));
}

// ---------------------------------------------------------------------------
// Query condivise
// ---------------------------------------------------------------------------
function ownerOf(pokemonId) {
  return db.prepare(`
    SELECT c.id AS catch_id, c.created_at, p.id AS player_id, p.name AS player_name
    FROM catches c JOIN players p ON p.id = c.player_id
    WHERE c.pokemon_id = ? AND c.status = 'valid'`).get(pokemonId) || null;
}

// ---------------------------------------------------------------------------
// Coda delle sfide
// ---------------------------------------------------------------------------
const QUEUE_SELECT = `
  SELECT q.*, p.name AS player_name, k.name AS pokemon_name
  FROM challenge_queue q JOIN players p ON p.id = q.player_id JOIN pokemon k ON k.id = q.pokemon_id`;

function queueEntry(id) {
  return db.prepare(`${QUEUE_SELECT} WHERE q.id = ?`).get(Number(id)) || null;
}
function openEntryFor(pokemonId) {
  return db.prepare(`${QUEUE_SELECT} WHERE q.pokemon_id = ? AND q.status = 'waiting'`).get(pokemonId) || null;
}
/** La sfida in corso: la più vecchia ancora aperta. */
function queueHead() {
  return db.prepare(`${QUEUE_SELECT} WHERE q.status = 'waiting' ORDER BY q.id LIMIT 1`).get() || null;
}
function waitingCount() {
  return db.prepare('SELECT COUNT(*) AS n FROM challenge_queue WHERE status = \'waiting\'').get().n;
}
function aheadOf(entry) {
  return db.prepare('SELECT COUNT(*) AS n FROM challenge_queue WHERE status = \'waiting\' AND id < ?').get(entry.id).n;
}
/** Segna l'orario d'inizio della sfida arrivata in testa alla coda. */
function markHeadStarted() {
  const h = queueHead();
  if (h && !h.started_at) db.prepare('UPDATE challenge_queue SET started_at = ? WHERE id = ?').run(Date.now(), h.id);
}
/** Chiude tutte le sfide aperte (di un Pokémon, di un giocatore o tutte) senza passarle ad altri. */
function cancelOpenChallenges(where = '', ...args) {
  const r = db.prepare(`UPDATE challenge_queue SET status = 'cancelled', ended_at = ? WHERE status = 'waiting' ${where}`)
    .run(Date.now(), ...args);
  if (r.changes) markHeadStarted();
  return r.changes;
}

/**
 * Sceglie a chi passare una sfida fallita: un giocatore a caso (non sospeso) che non abbia già
 * fallito o rifiutato questo Pokémon. Chi ha meno catture ha più probabilità di essere scelto:
 * peso = (catture del primo in classifica − catture del giocatore) + 1.
 * Esempio con 5, 2 e 0 catture: pesi 1, 4 e 6 → probabilità 9%, 36% e 55%.
 */
function pickNextPlayer(pokemonId) {
  const rows = db.prepare(`
    SELECT p.id, p.name,
      (SELECT COUNT(*) FROM catches c WHERE c.player_id = p.id AND c.status = 'valid') AS score
    FROM players p
    WHERE p.banned = 0 AND p.id NOT IN (
      SELECT player_id FROM challenge_queue WHERE pokemon_id = ? AND status IN ('lost', 'left'))`).all(pokemonId);
  if (!rows.length) return null;
  const max = Math.max(...rows.map((r) => r.score));
  const weights = rows.map((r) => max - r.score + 1);
  let x = Math.random() * weights.reduce((a, b) => a + b, 0);
  for (let i = 0; i < rows.length; i++) {
    x -= weights[i];
    if (x < 0) return rows[i];
  }
  return rows[rows.length - 1];
}

/** Cosa vede il giocatore della propria sfida (stessa forma di /api/encounter). */
function entryView(q) {
  const k = db.prepare('SELECT id, name, types, challenge FROM pokemon WHERE id = ?').get(q.pokemon_id);
  const base = {
    challengeId: q.id, origin: q.origin, from: q.from_player,
    pokemon: { id: k.id, name: k.name, types: k.types }, challenge: null,
  };
  if (q.status !== 'waiting') return { ...base, state: q.status === 'won' ? 'mine' : q.status };
  if (!getSetting('gameOpen', true)) return { ...base, state: 'closed' };
  const ahead = aheadOf(q);
  if (ahead === 0) return { ...base, state: 'active', challenge: k.challenge };
  const head = queueHead();
  return { ...base, state: 'queued', ahead, current: head && { player: head.player_name, pokemon: head.pokemon_name } };
}

/**
 * Chiude una sfida. outcome: won | lost | left (rinuncia del giocatore) | cancelled (admin).
 * - won: cattura il Pokémon;
 * - lost, o rinuncia a una sfida ricevuta: la sfida passa a un altro giocatore (vedi pickNextPlayer);
 * - rinuncia a una sfida trovata col tag, o annullata dall'admin: il Pokémon torna libero.
 */
function resolveChallenge(id, outcome, { me = null, byAdmin = false } = {}) {
  let out;
  try {
    out = tx(() => {
      const q = queueEntry(id);
      if (!q) throw new HttpError(404, 'Sfida non trovata');
      if (me && q.player_id !== me.id) throw new HttpError(403, 'Questa sfida non è tua');
      if (q.status !== 'waiting') throw new HttpError(409, 'Questa sfida è già conclusa');
      const head = queueHead();
      if ((outcome === 'won' || outcome === 'lost') && head.id !== q.id) {
        throw new HttpError(409, 'Non è ancora il turno di questa sfida: aspetta che finisca quella in corso');
      }
      const k = db.prepare('SELECT * FROM pokemon WHERE id = ?').get(q.pokemon_id);
      const player = { id: q.player_id, name: q.player_name };
      const now = Date.now();
      db.prepare('UPDATE challenge_queue SET status = ?, ended_at = ? WHERE id = ?').run(outcome, now, q.id);
      const res = { outcome, player, pokemon: { id: k.id, name: k.name, types: k.types } };

      if (outcome === 'won') {
        if (getSetting('finished', false)) throw new HttpError(409, 'La caccia è finita!');
        if (!getSetting('gameOpen', true)) throw new HttpError(409, 'La caccia è chiusa in questo momento');
        if (!k.active) throw new HttpError(409, 'Questo Pokémon non è in gioco');
        const r = db.prepare('INSERT INTO catches (player_id, pokemon_id, status, created_at) VALUES (?, ?, \'valid\', ?)')
          .run(player.id, k.id, now);
        res.catchId = r.lastInsertRowid;
        logEvent('catch', { player, pokemonId: k.id, catchId: res.catchId, detail: byAdmin ? 'confermata dall\'admin' : null });
      } else {
        const passOn = outcome === 'lost' || (outcome === 'left' && q.origin === 'passed');
        let next = null;
        if (passOn && k.active && !getSetting('finished', false)) {
          next = pickNextPlayer(k.id);
          if (next) {
            db.prepare(`INSERT INTO challenge_queue (pokemon_id, player_id, status, origin, from_player, created_at)
              VALUES (?, ?, 'waiting', 'passed', ?, ?)`).run(k.id, next.id, player.name, now);
          }
        }
        const what = { lost: 'Sfida fallita', left: 'Rinuncia alla sfida', cancelled: 'Sfida annullata dall\'admin' }[outcome];
        const by = byAdmin && outcome === 'lost' ? ' (decisione dell\'admin)' : '';
        const then = next ? ` → passa a ${next.name}` : passOn ? ' → nessun altro può affrontarla, il Pokémon torna libero' : ' → il Pokémon torna libero';
        logEvent('challenge', { player, pokemonId: k.id, detail: what + by + then });
        res.next = next && { name: next.name };
      }
      markHeadStarted();
      return res;
    });
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new HttpError(409, 'Questo Pokémon è già stato catturato');
    throw e;
  }
  if (out.outcome === 'won') broadcast({ type: 'catch', player: out.player.name, pokemon: out.pokemon });
  broadcast({ type: 'challenge' });
  return out;
}

function leaderboard() {
  const players = db.prepare(`
    SELECT p.id, p.name, COUNT(c.id) AS count, MAX(c.created_at) AS last
    FROM players p
    LEFT JOIN catches c ON c.player_id = p.id AND c.status = 'valid'
    WHERE p.banned = 0
    GROUP BY p.id
    ORDER BY count DESC, last IS NULL, last ASC, p.created_at ASC`).all();
  const recent = db.prepare(`
    SELECT c.id, c.created_at, p.name AS player_name, k.id AS pokemon_id, k.name AS pokemon_name, k.types
    FROM catches c JOIN players p ON p.id = c.player_id JOIN pokemon k ON k.id = c.pokemon_id
    WHERE c.status = 'valid' AND p.banned = 0
    ORDER BY c.created_at DESC LIMIT 12`).all();
  const active = db.prepare('SELECT COUNT(*) AS n FROM pokemon WHERE active = 1').get().n;
  const caught = db.prepare(`
    SELECT COUNT(*) AS n FROM catches c JOIN pokemon k ON k.id = c.pokemon_id
    WHERE c.status = 'valid' AND k.active = 1`).get().n;
  const finished = getSetting('finished', false);
  const head = queueHead();
  const result = {
    players, recent,
    challenge: head && { player: head.player_name, pokemonId: head.pokemon_id, pokemon: head.pokemon_name, waiting: waitingCount() - 1 },
    totals: { active, caught, free: Math.max(0, active - caught) },
    gameOpen: getSetting('gameOpen', true),
    finished,
  };
  if (finished) {
    // Podio: primi 3 con almeno una cattura, con l'elenco dei loro Pokémon
    const mons = db.prepare(`
      SELECT k.id, k.name FROM catches c JOIN pokemon k ON k.id = c.pokemon_id
      WHERE c.player_id = ? AND c.status = 'valid' ORDER BY c.created_at`);
    result.podium = players.filter((p) => p.count > 0).slice(0, 3)
      .map((p) => ({ name: p.name, count: p.count, pokemon: mons.all(p.id) }));
    // Pareggio sul numero di catture: ha deciso l'orario
    result.tieBreak = players.length > 1 && players[0].count > 0 && players[0].count === players[1].count;
  }
  return result;
}

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------
const routes = [];
function route(method, pattern, handler) {
  const keys = [];
  const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
  routes.push({ method, re, keys, handler });
}

// ---- Pagine ----
route('GET', '/', (req, res) => serveFile(res, 'index.html'));
route('GET', '/c/:code', (req, res) => serveFile(res, 'catch.html'));
route('GET', '/s/:id', (req, res) => serveFile(res, 'catch.html')); // sfida ricevuta da un altro giocatore
route('GET', '/admin', (req, res) => serveFile(res, 'admin.html'));
route('GET', '/tv', (req, res) => serveFile(res, 'tv.html'));
route('GET', '/healthz', (req, res) => sendJson(res, 200, { ok: true }));

// ---- Giocatore ----
route('POST', '/api/join', async (req, res) => {
  const body = await readBody(req);
  const ip = clientIp(req);
  const name = String(body.name || '').trim().replace(/\s+/g, ' ');
  const pin = String(body.pin || '').trim();
  const code = String(body.partyCode || '').trim();

  if (tooManyAttempts('join:' + ip) || tooManyAttempts('name:' + name.toLowerCase())) {
    throw new HttpError(429, 'Troppi tentativi, riprova tra qualche minuto');
  }
  if (!safeEqual(code.toUpperCase(), PARTY_CODE.toUpperCase())) {
    registerFailure('join:' + ip);
    throw new HttpError(400, 'Codice festa sbagliato');
  }
  if (name.length < 2 || name.length > 20) throw new HttpError(400, 'Il nome deve avere tra 2 e 20 caratteri');
  if (!/^\d{4}$/.test(pin)) throw new HttpError(400, 'Il PIN deve essere di 4 cifre');

  const existing = db.prepare('SELECT * FROM players WHERE name = ?').get(name);
  let player;
  if (existing) {
    if (!checkPin(pin, existing.pin_hash)) {
      registerFailure('join:' + ip);
      registerFailure('name:' + name.toLowerCase());
      throw new HttpError(400, 'Nome già usato da un altro allenatore (o PIN sbagliato)');
    }
    if (existing.banned) throw new HttpError(403, 'Il tuo account è stato sospeso dall\'admin');
    player = existing;
    logEvent('login', { player });
  } else {
    const token = crypto.randomBytes(32).toString('hex');
    const r = db.prepare('INSERT INTO players (name, pin_hash, token, created_at) VALUES (?, ?, ?, ?)')
      .run(name, hashPin(pin), token, Date.now());
    player = db.prepare('SELECT * FROM players WHERE id = ?').get(r.lastInsertRowid);
    logEvent('join', { player });
    broadcast({ type: 'join', player: player.name });
  }
  setCookie(req, res, 'pt', player.token, 60 * 60 * 24 * 60);
  sendJson(res, 200, { ok: true, player: { id: player.id, name: player.name } });
});

route('POST', '/api/logout', (req, res) => {
  setCookie(req, res, 'pt', '', 0);
  sendJson(res, 200, { ok: true });
});

route('GET', '/api/me', (req, res) => {
  const p = requirePlayer(req);
  sendJson(res, 200, { player: { id: p.id, name: p.name }, gameOpen: getSetting('gameOpen', true) });
});

route('GET', '/api/pokedex', (req, res) => {
  const me = requirePlayer(req);
  const rows = db.prepare(`
    SELECT k.id, k.name, k.types, k.active, c.created_at AS caught_at, c.player_id, p.name AS owner
    FROM pokemon k
    LEFT JOIN catches c ON c.pokemon_id = k.id AND c.status = 'valid'
    LEFT JOIN players p ON p.id = c.player_id
    ORDER BY k.id`).all();
  const list = rows.map((r) => {
    if (r.player_id === me.id) return { id: r.id, name: r.name, types: r.types, state: 'mine', caughtAt: r.caught_at };
    if (r.player_id) return { id: r.id, state: 'taken', owner: r.owner };
    return { id: r.id, state: r.active ? 'unknown' : 'inactive' };
  });
  const mine = list.filter((x) => x.state === 'mine').length;
  const active = rows.filter((r) => r.active).length;
  const taken = rows.filter((r) => r.active && r.player_id).length;
  let finish = null;
  if (getSetting('finished', false)) {
    const lb = leaderboard();
    const winner = lb.players[0] && lb.players[0].count > 0 ? lb.players[0] : null;
    const rank = lb.players.findIndex((p) => p.id === me.id) + 1;
    finish = { winner: winner && { name: winner.name, count: winner.count }, rank: rank || null, total: lb.players.length };
  }
  // Le sfide aperte del giocatore (anche quelle ricevute da chi ha fallito)
  const challenges = db.prepare(`${QUEUE_SELECT} WHERE q.player_id = ? AND q.status = 'waiting' ORDER BY q.id`).all(me.id)
    .map(entryView);
  sendJson(res, 200, { player: { id: me.id, name: me.name }, pokemon: list, stats: { mine, active, free: active - taken }, finish, challenges });
});

function findByTag(code) {
  const p = db.prepare('SELECT * FROM pokemon WHERE tag_code = ?').get(code);
  if (!p) throw new HttpError(404, 'Questo tag non corrisponde a nessun Pokémon');
  return p;
}

function encounterState(pokemon, me) {
  if (!pokemon.active) return { state: 'inactive' };
  const owner = ownerOf(pokemon.id);
  if (owner && owner.player_id === me.id) return { state: 'mine', caughtAt: owner.created_at };
  if (owner) return { state: 'taken', owner: owner.player_name, caughtAt: owner.created_at };
  if (getSetting('finished', false)) return { state: 'finished' };
  const q = openEntryFor(pokemon.id);
  if (q && q.player_id === me.id) return { state: 'queued', entry: q };
  if (q) return { state: 'busy', holder: q.player_name };
  if (!getSetting('gameOpen', true)) return { state: 'closed' };
  return { state: 'available', waiting: waitingCount() };
}

function encounterView(p, st) {
  if (st.entry) return entryView(st.entry);
  return { pokemon: { id: p.id, name: p.name, types: p.types }, challenge: null, ...st };
}

route('GET', '/api/encounter/:code', (req, res, { code }) => {
  const me = requirePlayer(req);
  const p = findByTag(code);
  const st = encounterState(p, me);
  // Registra la scansione (al massimo una ogni 2 minuti per giocatore/Pokémon, per non intasare il log)
  const recent = db.prepare(`SELECT 1 FROM events WHERE type = 'scan' AND player_id = ? AND pokemon_id = ? AND created_at > ?`)
    .get(me.id, p.id, Date.now() - 2 * 60 * 1000);
  if (!recent) {
    logEvent('scan', { player: me, pokemonId: p.id, detail: st.state });
    broadcast({ type: 'scan' });
  }
  sendJson(res, 200, encounterView(p, st));
});

// Il giocatore accetta la sfida del Pokémon trovato: entra in coda (la vedrà quando tocca a lui)
route('POST', '/api/encounter/:code/accept', (req, res, { code }) => {
  const me = requirePlayer(req);
  const p = findByTag(code);
  let view;
  try {
    view = tx(() => {
      const st = encounterState(p, me);
      if (st.state === 'inactive') throw new HttpError(409, 'Questo Pokémon non è in gioco');
      if (st.state === 'mine') throw new HttpError(409, 'Hai già catturato questo Pokémon');
      if (st.state === 'taken') throw new HttpError(409, `Troppo tardi! ${st.owner} l'ha già catturato`);
      if (st.state === 'finished') throw new HttpError(409, 'La caccia è finita!');
      if (st.state === 'busy') throw new HttpError(409, `${st.holder} sta già affrontando la sfida di questo Pokémon`);
      if (st.state === 'closed') throw new HttpError(409, 'La caccia è chiusa in questo momento');
      if (st.state === 'queued') return entryView(st.entry);
      const r = db.prepare('INSERT INTO challenge_queue (pokemon_id, player_id, status, origin, created_at) VALUES (?, ?, \'waiting\', \'scan\', ?)')
        .run(p.id, me.id, Date.now());
      markHeadStarted();
      logEvent('challenge', { player: me, pokemonId: p.id, detail: 'Accetta la sfida ed entra in coda' });
      return entryView(queueEntry(r.lastInsertRowid));
    });
  } catch (e) {
    if (/UNIQUE/i.test(e.message)) throw new HttpError(409, 'Qualcuno sta già affrontando la sfida di questo Pokémon');
    throw e;
  }
  broadcast({ type: 'challenge' });
  sendJson(res, 200, view);
});

// Una sfida del giocatore (anche ricevuta da un altro): /s/:id
route('GET', '/api/challenge/:id', (req, res, { id }) => {
  const me = requirePlayer(req);
  const q = queueEntry(id);
  if (!q || q.player_id !== me.id) throw new HttpError(404, 'Sfida non trovata');
  sendJson(res, 200, entryView(q));
});

// Esito deciso dal giocatore: win (superata, cattura) | lose (fallita) | leave (rinuncia)
route('POST', '/api/challenge/:id/:action', (req, res, { id, action }) => {
  const me = requirePlayer(req);
  const outcome = { win: 'won', lose: 'lost', leave: 'left' }[action];
  if (!outcome) throw new HttpError(404, 'Azione non valida');
  const r = resolveChallenge(id, outcome, { me });
  sendJson(res, 200, { ok: true, ...r });
});

// ---- Classifica (TV) ----
// MP3 personali per la TV: se mancano, la pagina usa i temi sintetizzati
route('GET', '/music/:file', (req, res, { file }) => {
  if (!['classifica.mp3', 'sfida.mp3'].includes(file)) throw new HttpError(404, 'Not found');
  const full = path.join(MUSIC_DIR, file);
  fs.stat(full, (statErr, stat) => {
    if (statErr) return sendJson(res, 404, { error: 'Not found' });
    // con l'ETag il browser riusa la copia già scaricata finché il file non cambia
    const etag = `"${stat.size}-${Math.round(stat.mtimeMs)}"`;
    const headers = { 'Content-Type': 'audio/mpeg', 'Cache-Control': 'no-cache', ETag: etag };
    if (String(req.headers['if-none-match'] || '').includes(etag)) {
      res.writeHead(304, headers);
      return res.end();
    }
    fs.readFile(full, (err, data) => {
      if (err) return sendJson(res, 404, { error: 'Not found' });
      res.writeHead(200, { ...headers, 'Content-Length': data.length });
      res.end(data);
    });
  });
});

route('GET', '/api/leaderboard', (req, res, _params, url) => {
  if (!canSeeLeaderboard(req, url)) throw new HttpError(401, 'Codice festa richiesto');
  // chi arriva fin qui conosce già il codice (o è un admin o un giocatore): la TV lo mostra accanto al QR
  sendJson(res, 200, { ...leaderboard(), url: baseUrl(req), partyCode: PARTY_CODE });
});

route('GET', '/api/stream', (req, res, _params, url) => {
  if (!canSeeLeaderboard(req, url)) throw new HttpError(401, 'Codice festa richiesto');
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 3000\n\n');
  streams.add(res);
  req.on('close', () => streams.delete(res));
});

// ---- Admin ----
route('POST', '/api/admin/login', async (req, res) => {
  const body = await readBody(req);
  const ip = clientIp(req);
  if (tooManyAttempts('admin:' + ip, 5)) throw new HttpError(429, 'Troppi tentativi, riprova tra qualche minuto');
  if (!safeEqual(String(body.password || ''), ADMIN_PASSWORD)) {
    registerFailure('admin:' + ip);
    throw new HttpError(401, 'Password sbagliata');
  }
  setCookie(req, res, 'at', ADMIN_TOKEN, 60 * 60 * 24 * 7);
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/admin/logout', (req, res) => {
  setCookie(req, res, 'at', '', 0);
  sendJson(res, 200, { ok: true });
});

route('GET', '/api/admin/state', (req, res) => {
  requireAdmin(req);
  const lb = leaderboard();
  sendJson(res, 200, {
    gameOpen: lb.gameOpen, finished: lb.finished, partyCode: PARTY_CODE, baseUrl: baseUrl(req), ...lb.totals,
    leader: lb.players[0] && lb.players[0].count > 0 ? lb.players[0] : null, podium: lb.podium || null,
  });
});

route('POST', '/api/admin/settings', async (req, res) => {
  requireAdmin(req);
  const body = await readBody(req);
  if (typeof body.gameOpen === 'boolean') {
    setSetting('gameOpen', body.gameOpen);
    let detail = body.gameOpen ? 'Caccia aperta' : 'Caccia chiusa';
    if (body.gameOpen && getSetting('finished', false)) {
      setSetting('finished', false); // riaprire la caccia annulla la conclusione
      detail = 'Caccia riaperta (conclusione annullata)';
    }
    logEvent('settings', { detail });
  }
  broadcast({ type: 'settings' });
  sendJson(res, 200, { ok: true, gameOpen: getSetting('gameOpen', true) });
});

// Concludi la caccia: blocca le catture e lancia la premiazione sulla TV
route('POST', '/api/admin/finish', async (req, res) => {
  requireAdmin(req);
  const body = await readBody(req);
  const finished = body.finished !== false;
  if (finished) {
    setSetting('gameOpen', false);
    setSetting('finished', true);
    cancelOpenChallenges();
    const lb = leaderboard();
    const w = lb.podium && lb.podium[0];
    logEvent('settings', { detail: w ? `Caccia conclusa: vince ${w.name} con ${w.count} Pokémon` : 'Caccia conclusa senza catture' });
    broadcast({ type: 'finish' });
  } else {
    setSetting('finished', false);
    logEvent('settings', { detail: 'Conclusione annullata (caccia ancora chiusa)' });
    broadcast({ type: 'unfinish' });
  }
  sendJson(res, 200, { ok: true });
});

// Ripete l'animazione della premiazione sulle TV collegate
route('POST', '/api/admin/finish/replay', (req, res) => {
  requireAdmin(req);
  if (!getSetting('finished', false)) throw new HttpError(409, 'La caccia non è ancora conclusa');
  broadcast({ type: 'finish' });
  sendJson(res, 200, { ok: true });
});

route('GET', '/api/admin/events', (req, res, _params, url) => {
  requireAdmin(req);
  const type = url.searchParams.get('type');
  const limit = Math.min(1000, Number(url.searchParams.get('limit')) || 300);
  const where = type ? 'WHERE e.type = ?' : '';
  const rows = db.prepare(`
    SELECT e.*, k.name AS pokemon_name, c.status AS catch_status
    FROM events e
    LEFT JOIN pokemon k ON k.id = e.pokemon_id
    LEFT JOIN catches c ON c.id = e.catch_id
    ${where} ORDER BY e.id DESC LIMIT ${limit}`).all(...(type ? [type] : []));
  sendJson(res, 200, rows);
});

route('GET', '/api/admin/catches', (req, res) => {
  requireAdmin(req);
  sendJson(res, 200, db.prepare(`
    SELECT c.*, p.name AS player_name, k.name AS pokemon_name
    FROM catches c JOIN players p ON p.id = c.player_id JOIN pokemon k ON k.id = c.pokemon_id
    ORDER BY c.id DESC`).all());
});

function loadCatch(id) {
  const c = db.prepare(`
    SELECT c.*, p.name AS player_name FROM catches c JOIN players p ON p.id = c.player_id WHERE c.id = ?`).get(Number(id));
  if (!c) throw new HttpError(404, 'Cattura non trovata');
  return c;
}

route('POST', '/api/admin/catches/:id/annul', (req, res, { id }) => {
  requireAdmin(req);
  const c = loadCatch(id);
  if (c.status !== 'valid') throw new HttpError(409, 'Cattura già annullata');
  db.prepare('UPDATE catches SET status = \'annulled\', updated_at = ? WHERE id = ?').run(Date.now(), c.id);
  logEvent('annul', { player: { id: c.player_id, name: c.player_name }, pokemonId: c.pokemon_id, catchId: c.id });
  broadcast({ type: 'annul' });
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/admin/catches/:id/restore', (req, res, { id }) => {
  requireAdmin(req);
  const c = loadCatch(id);
  if (c.status === 'valid') throw new HttpError(409, 'Cattura già valida');
  const owner = ownerOf(c.pokemon_id);
  if (owner) throw new HttpError(409, `Non posso ripristinarla: ora il Pokémon appartiene a ${owner.player_name}`);
  const open = openEntryFor(c.pokemon_id);
  if (open) throw new HttpError(409, `Non posso ripristinarla: ${open.player_name} ha una sfida aperta per questo Pokémon (annullala dalla scheda Sfide)`);
  db.prepare('UPDATE catches SET status = \'valid\', updated_at = ? WHERE id = ?').run(Date.now(), c.id);
  logEvent('restore', { player: { id: c.player_id, name: c.player_name }, pokemonId: c.pokemon_id, catchId: c.id });
  broadcast({ type: 'restore' });
  sendJson(res, 200, { ok: true });
});

// Coda delle sfide: la prima è quella in corso
route('GET', '/api/admin/queue', (req, res) => {
  requireAdmin(req);
  const open = db.prepare(`${QUEUE_SELECT} WHERE q.status = 'waiting' ORDER BY q.id`).all();
  const recent = db.prepare(`${QUEUE_SELECT} WHERE q.status != 'waiting' ORDER BY q.ended_at DESC LIMIT 30`).all();
  sendJson(res, 200, { open, recent });
});

// L'admin decide l'esito: win (superata) | lose (fallita, passa a un altro) | cancel (annulla, Pokémon libero)
route('POST', '/api/admin/queue/:id/:action', (req, res, { id, action }) => {
  requireAdmin(req);
  const outcome = { win: 'won', lose: 'lost', cancel: 'cancelled' }[action];
  if (!outcome) throw new HttpError(404, 'Azione non valida');
  const r = resolveChallenge(id, outcome, { byAdmin: true });
  sendJson(res, 200, { ok: true, ...r });
});

route('GET', '/api/admin/pokemon', (req, res) => {
  requireAdmin(req);
  const base = baseUrl(req);
  const rows = db.prepare(`
    SELECT k.*, p.name AS owner, c.id AS catch_id,
      (SELECT COUNT(*) FROM events e WHERE e.type = 'scan' AND e.pokemon_id = k.id) AS scans
    FROM pokemon k
    LEFT JOIN catches c ON c.pokemon_id = k.id AND c.status = 'valid'
    LEFT JOIN players p ON p.id = c.player_id
    ORDER BY k.id`).all();
  sendJson(res, 200, rows.map((r) => ({ ...r, url: `${base}/c/${r.tag_code}` })));
});

route('PATCH', '/api/admin/pokemon/:id', async (req, res, { id }) => {
  requireAdmin(req);
  const body = await readBody(req);
  const p = db.prepare('SELECT * FROM pokemon WHERE id = ?').get(Number(id));
  if (!p) throw new HttpError(404, 'Pokémon non trovato');
  if (typeof body.active === 'boolean') {
    db.prepare('UPDATE pokemon SET active = ? WHERE id = ?').run(body.active ? 1 : 0, p.id);
    if (!body.active) cancelOpenChallenges('AND pokemon_id = ?', p.id);
  }
  if (typeof body.challenge === 'string') db.prepare('UPDATE pokemon SET challenge = ? WHERE id = ?').run(body.challenge.slice(0, 1000), p.id);
  broadcast({ type: 'pokemon' });
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/admin/pokemon/bulk', async (req, res) => {
  requireAdmin(req);
  const body = await readBody(req);
  if (typeof body.active !== 'boolean') throw new HttpError(400, 'Parametro active mancante');
  db.prepare('UPDATE pokemon SET active = ?').run(body.active ? 1 : 0);
  if (!body.active) cancelOpenChallenges();
  broadcast({ type: 'pokemon' });
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/admin/pokemon/:id/regenerate', (req, res, { id }) => {
  requireAdmin(req);
  const code = randomCode();
  const r = db.prepare('UPDATE pokemon SET tag_code = ? WHERE id = ?').run(code, Number(id));
  if (!r.changes) throw new HttpError(404, 'Pokémon non trovato');
  sendJson(res, 200, { ok: true, url: `${baseUrl(req)}/c/${code}` });
});

route('GET', '/api/admin/export.csv', (req, res) => {
  requireAdmin(req);
  const base = baseUrl(req);
  const q = (s) => `"${String(s).replace(/"/g, '""')}"`;
  const rows = db.prepare('SELECT * FROM pokemon ORDER BY id').all();
  const csv = ['numero;nome;attivo;url_tag;sfida']
    .concat(rows.map((r) => [r.id, q(r.name), r.active ? 'si' : 'no', `${base}/c/${r.tag_code}`, q(r.challenge)].join(';')))
    .join('\r\n');
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': 'attachment; filename="pokedex-tag.csv"',
  });
  res.end('﻿' + csv);
});

route('GET', '/api/admin/players', (req, res) => {
  requireAdmin(req);
  sendJson(res, 200, db.prepare(`
    SELECT p.id, p.name, p.banned, p.created_at,
      (SELECT COUNT(*) FROM catches c WHERE c.player_id = p.id AND c.status = 'valid') AS count,
      (SELECT COUNT(*) FROM catches c WHERE c.player_id = p.id AND c.status = 'annulled') AS annulled
    FROM players p ORDER BY p.created_at`).all());
});

function loadPlayer(id) {
  const p = db.prepare('SELECT * FROM players WHERE id = ?').get(Number(id));
  if (!p) throw new HttpError(404, 'Giocatore non trovato');
  return p;
}

route('POST', '/api/admin/players/:id/ban', async (req, res, { id }) => {
  requireAdmin(req);
  const body = await readBody(req);
  const p = loadPlayer(id);
  db.prepare('UPDATE players SET banned = ? WHERE id = ?').run(body.banned ? 1 : 0, p.id);
  if (body.banned) cancelOpenChallenges('AND player_id = ?', p.id); // le sue sfide liberano i Pokémon
  logEvent(body.banned ? 'ban' : 'unban', { player: p });
  broadcast({ type: 'player' });
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/admin/players/:id/pin', async (req, res, { id }) => {
  requireAdmin(req);
  const body = await readBody(req);
  const pin = String(body.pin || '');
  if (!/^\d{4}$/.test(pin)) throw new HttpError(400, 'Il PIN deve essere di 4 cifre');
  const p = loadPlayer(id);
  db.prepare('UPDATE players SET pin_hash = ? WHERE id = ?').run(hashPin(pin), p.id);
  logEvent('pin', { player: p });
  sendJson(res, 200, { ok: true });
});

route('DELETE', '/api/admin/players/:id', (req, res, { id }) => {
  requireAdmin(req);
  const p = loadPlayer(id);
  db.prepare('DELETE FROM players WHERE id = ?').run(p.id);
  markHeadStarted(); // se aveva la sfida in corso, tocca al prossimo
  logEvent('delete', { player: p, detail: 'Giocatore eliminato, le sue catture sono state liberate' });
  broadcast({ type: 'player' });
  sendJson(res, 200, { ok: true });
});

route('POST', '/api/admin/reset', async (req, res) => {
  requireAdmin(req);
  const body = await readBody(req);
  if (body.confirm !== 'RESET') throw new HttpError(400, 'Scrivi RESET per confermare');
  tx(() => {
    db.exec('DELETE FROM challenge_queue; DELETE FROM catches; DELETE FROM players; DELETE FROM events;');
  });
  setSetting('finished', false);
  logEvent('settings', { detail: 'Partita azzerata' });
  broadcast({ type: 'reset' });
  sendJson(res, 200, { ok: true });
});

// ---------------------------------------------------------------------------
// Avvio
// ---------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer'); // non far trapelare i codici dei tag
  try {
    if (req.method === 'GET' && url.pathname.startsWith('/static/')) {
      return serveFile(res, decodeURIComponent(url.pathname.slice('/static/'.length)));
    }
    if (req.method === 'GET' && (url.pathname === '/favicon.ico' || url.pathname === '/manifest.webmanifest')) {
      return serveFile(res, url.pathname === '/favicon.ico' ? 'favicon.svg' : 'manifest.webmanifest');
    }
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = url.pathname.match(r.re);
      if (!m) continue;
      const params = {};
      r.keys.forEach((k, i) => { params[k] = decodeURIComponent(m[i + 1]); });
      return await r.handler(req, res, params, url);
    }
    sendJson(res, 404, { error: 'Pagina non trovata' });
  } catch (e) {
    if (!(e instanceof HttpError)) console.error(e);
    if (!res.headersSent) sendJson(res, e.status || 500, { error: e instanceof HttpError ? e.message : 'Errore del server' });
    else res.end();
  }
});

server.listen(PORT, () => {
  console.log(`Pokédex in ascolto su http://localhost:${PORT}`);
  console.log(`Codice festa: ${PARTY_CODE}`);
});

function shutdown() {
  for (const s of streams) s.end();
  server.close(() => { db.close(); process.exit(0); });
  setTimeout(() => process.exit(0), 3000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
