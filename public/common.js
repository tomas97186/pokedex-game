/* Utility condivise da tutte le pagine */
'use strict';

const TYPE_COLORS = {
  normale: '#9fa19f', fuoco: '#e8622c', acqua: '#3f8fe8', elettro: '#f2c21b', erba: '#3fa63a', ghiaccio: '#3dcef3',
  lotta: '#c03028', veleno: '#9141cb', terra: '#b8873c', volante: '#81b9ef', psico: '#ef4179', coleottero: '#91a119',
  roccia: '#afa981', spettro: '#704170', drago: '#5060e1', acciaio: '#60a1b8', folletto: '#ef70ef',
};

const SPRITE_BASE = 'https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites/pokemon';
const sprite = (id) => `${SPRITE_BASE}/${id}.png`;
const artwork = (id) => `${SPRITE_BASE}/other/official-artwork/${id}.png`;
const dexNo = (id) => '#' + String(id).padStart(3, '0');

const POKEBALL_SVG = `<svg viewBox="0 0 100 100" class="pokeball" aria-hidden="true">
  <circle cx="50" cy="50" r="46" fill="#fff" stroke="#1d1d1f" stroke-width="6"/>
  <path d="M4 50a46 46 0 0 1 92 0z" fill="#e3350d" stroke="#1d1d1f" stroke-width="6"/>
  <line x1="4" y1="50" x2="96" y2="50" stroke="#1d1d1f" stroke-width="6"/>
  <circle cx="50" cy="50" r="14" fill="#fff" stroke="#1d1d1f" stroke-width="6"/>
  <circle cx="50" cy="50" r="6" fill="#fff" stroke="#1d1d1f" stroke-width="3"/>
</svg>`;

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function typeBadges(types) {
  return String(types || '').split('/').filter(Boolean)
    .map((t) => `<span class="type" style="--c:${TYPE_COLORS[t] || '#888'}">${esc(t)}</span>`).join('');
}

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
}

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'Errore di rete');
    err.status = res.status;
    throw err;
  }
  return data;
}

function toast(msg, kind = '') {
  let box = document.querySelector('.toasts');
  if (!box) {
    box = document.createElement('div');
    box.className = 'toasts';
    document.body.appendChild(box);
  }
  const t = document.createElement('div');
  t.className = 'toast ' + kind;
  t.textContent = msg;
  box.appendChild(t);
  setTimeout(() => t.classList.add('out'), 3200);
  setTimeout(() => t.remove(), 3700);
}

/** Form di accesso giocatore. Chiama onDone(player) quando l'accesso riesce. */
function renderLogin(container, onDone, intro = '') {
  container.innerHTML = `
    <form class="card login" autocomplete="on">
      <div class="login-ball">${POKEBALL_SVG}</div>
      <h2>Diventa un allenatore</h2>
      ${intro ? `<p class="muted">${intro}</p>` : ''}
      <label>Codice festa
        <input name="partyCode" required autocapitalize="characters" autocomplete="off" placeholder="Te lo dà l'organizzatore">
      </label>
      <label>Nome allenatore
        <input name="name" required minlength="2" maxlength="20" autocomplete="nickname" placeholder="Es. Ash">
      </label>
      <label>PIN personale (4 cifre)
        <input name="pin" required inputmode="numeric" pattern="\\d{4}" maxlength="4" type="password" autocomplete="off" placeholder="••••">
      </label>
      <p class="hint">Ricordati il PIN: ti serve per ritrovare il tuo Pokédex se il telefono apre i tag con un altro browser.</p>
      <p class="error" hidden></p>
      <button class="btn primary" type="submit">Inizia l'avventura</button>
    </form>`;
  const form = container.querySelector('form');
  const err = form.querySelector('.error');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.hidden = true;
    const btn = form.querySelector('button');
    btn.disabled = true;
    try {
      const fd = new FormData(form);
      const r = await api('/api/join', { method: 'POST', body: Object.fromEntries(fd) });
      onDone(r.player);
    } catch (ex) {
      err.textContent = ex.message;
      err.hidden = false;
    } finally {
      btn.disabled = false;
    }
  });
}

/** Aggiornamenti in tempo reale via SSE, con polling di riserva. */
function liveUpdates(url, onUpdate, pollMs = 15000) {
  let es;
  let timer;
  const connect = () => {
    es = new EventSource(url);
    es.addEventListener('update', (e) => {
      let data = {};
      try { data = JSON.parse(e.data); } catch {}
      onUpdate(data);
    });
    es.onerror = () => {
      // il browser riprova da solo; nel frattempo il polling copre i buchi
    };
  };
  connect();
  timer = setInterval(() => onUpdate({ type: 'poll' }), pollMs);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') onUpdate({ type: 'visible' });
  });
  return () => { es && es.close(); clearInterval(timer); };
}
