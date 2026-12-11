/* Musica della TV: temi 8-bit originali, sostituibili con i propri MP3 (vedi README) */
'use strict';

const music = (() => {
  // note come numeri MIDI, una per ottavo; 0 = pausa
  const THEMES = {
    classifica: {
      bpm: 112,
      lead: [72, 0, 76, 79, 81, 0, 79, 76, 77, 0, 81, 84, 83, 81, 79, 0, 76, 0, 79, 84, 83, 0, 79, 76, 74, 77, 81, 79, 74, 0, 71, 0],
      bass: [48, 55, 48, 55, 53, 60, 53, 60, 52, 59, 52, 59, 55, 62, 55, 62],
    },
    sfida: {
      bpm: 170,
      lead: [69, 69, 76, 69, 75, 69, 74, 73, 69, 69, 76, 69, 77, 76, 74, 72, 70, 70, 77, 70, 76, 70, 74, 72, 68, 71, 74, 77, 80, 77, 74, 71],
      bass: [45, 45, 57, 45, 45, 45, 57, 45, 46, 46, 58, 46, 44, 44, 56, 44],
    },
  };
  let ctx, out, track = null, key = '', stopCurrent = null, onChange = () => {};
  let enabled = localStorage.getItem('tvMusic') !== 'off';
  const files = {};

  // MP3 personale, se presente sul server. Si scarica subito all'apertura della pagina, così è pronto
  // quando serve: con file pesanti (e dietro il tunnel) il download può richiedere diversi secondi.
  const downloads = {};
  const download = (name) => (downloads[name] ||= fetch(`/music/${name}.mp3`)
    .then((r) => (r.ok ? r.arrayBuffer() : null))
    .catch(() => null));
  const load = (name) => (files[name] ||= download(name)
    .then((b) => b && ctx.decodeAudioData(b))
    .catch(() => null));

  function playSynth(theme, gain) {
    const step = 60 / theme.bpm / 2;
    let i = 0, next = ctx.currentTime + 0.05;
    const note = (midi, type, vol, at) => {
      if (!midi) return;
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type;
      o.frequency.value = 440 * 2 ** ((midi - 69) / 12);
      g.gain.setValueAtTime(vol, at);
      g.gain.exponentialRampToValueAtTime(0.001, at + step * 0.95);
      o.connect(g).connect(gain);
      o.start(at);
      o.stop(at + step);
    };
    const schedule = () => {
      if (next < ctx.currentTime) next = ctx.currentTime + 0.05; // scheda rimasta in background
      while (next < ctx.currentTime + 1.2) {
        note(theme.lead[i % theme.lead.length], 'square', 0.12, next);
        note(theme.bass[i % theme.bass.length], 'triangle', 0.3, next);
        next += step;
        i++;
      }
    };
    schedule();
    const timer = setInterval(schedule, 250);
    return () => clearInterval(timer);
  }

  async function restart() {
    if (stopCurrent) stopCurrent();
    stopCurrent = null;
    if (!enabled || !track || !ctx || ctx.state !== 'running') return;
    const gain = ctx.createGain();
    gain.connect(out);
    let cancelled = false, stopSource = null;
    stopCurrent = () => { cancelled = true; gain.disconnect(); if (stopSource) stopSource(); };
    const name = track;
    const buffer = await load(name);
    if (cancelled) return;
    if (buffer) {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = true;
      src.connect(gain);
      src.start();
      stopSource = () => src.stop();
    } else stopSource = playSynth(THEMES[name], gain);
  }

  /** I browser non fanno partire l'audio senza un clic o un tasto. */
  async function unlock() {
    if (!ctx) {
      ctx = new AudioContext();
      out = ctx.createGain();
      out.gain.value = 0.5;
      out.connect(ctx.destination);
      ctx.onstatechange = () => { onChange(); restart(); };
    }
    if (ctx.state !== 'running') await ctx.resume().catch(() => {});
  }

  return {
    /** 'classifica', 'sfida' o null; con una chiave diversa il brano riparte da capo. */
    set(name, newKey = '') {
      if (name === track && newKey === key) return;
      track = name;
      key = newKey;
      restart();
    },
    async toggle() {
      const playing = this.playing;
      enabled = !playing;
      localStorage.setItem('tvMusic', enabled ? 'on' : 'off');
      if (enabled) await unlock();
      onChange();
      restart();
    },
    /** Prova a partire da sola (funziona se il browser lo consente), altrimenti al primo clic. */
    init(listener) {
      onChange = listener;
      Object.keys(THEMES).forEach(download);
      if (enabled) unlock();
      const first = (e) => {
        if (e.target.closest?.('#music') || e.key === 'm') return; // ci pensa toggle()
        if (enabled) unlock();
      };
      addEventListener('pointerdown', first);
      addEventListener('keydown', first);
      onChange();
    },
    get playing() { return enabled && ctx?.state === 'running'; },
  };
})();
