'use strict';

/**
 * Estructura confirmada por tu tree:
 * sampler/
 *   index.html
 *   app.js
 *   styles.css
 *   CS Drumkit/CS BD/*.wav, CS SD/*.wav, CS HH/*.wav, CS CH/*.wav
 */

const TRACK_DEFS = [
  {
    id: 'kick',
    name: 'Kick',
    folder: 'CS Drumkit/CS BD/',
    files: Array.from({ length: 10 }, (_, i) => `CS_DrumHits_Kick_${i + 1}.wav`),
    defaults: { vol: 0.90, pitch: 0, accent: 0.35, gate: 220, pan: 0.00 },
  },
  {
    id: 'snare',
    name: 'Snare',
    folder: 'CS Drumkit/CS SD/',
    files: Array.from({ length: 20 }, (_, i) => `CS_DrumHits_Snare_${i + 1}.wav`),
    defaults: { vol: 0.85, pitch: 0, accent: 0.40, gate: 180, pan: -0.05 },
  },
  {
    id: 'hat',
    name: 'Hat',
    folder: 'CS Drumkit/CS HH/',
    files: Array.from({ length: 10 }, (_, i) => `CS_DrumHits_Hat_${i + 1}.wav`),
    defaults: { vol: 0.55, pitch: 0, accent: 0.50, gate: 90,  pan: 0.25 },
  },
  {
    id: 'cym',
    name: 'Cym',
    folder: 'CS Drumkit/CS CH/',
    files: Array.from({ length: 10 }, (_, i) => `CS_DrumHits_Cym_${i + 1}.wav`),
    defaults: { vol: 0.45, pitch: 0, accent: 0.55, gate: 420, pan: 0.35 },
  }
];

const STEPS = 16;
const LOOKAHEAD_MS = 25;      // scheduler tick
const SCHEDULE_AHEAD = 0.12;  // seconds
const SHIFT_FINE_FACTOR = 0.1;

let audio = {
  ctx: null,
  masterGain: null,
  isPlaying: false,
  nextNoteTime: 0,
  currentStep: 0,
  timerId: null,
};

const sampleCache = new Map(); // url -> AudioBuffer

const state = {
  bpm: 140,
  master: 0.90,
  tracks: [] // built after UI
};

const $ = (sel) => document.querySelector(sel);
const statusEl = $('#status');
const tracksEl = $('#tracks');
const btnPlay = $('#btnPlay');

const bpmRange = $('#bpm');
const bpmNum = $('#bpmNum');
const masterVol = $('#masterVol');
const masterVolVal = $('#masterVolVal');

function setStatus(msg) {
  if (statusEl) statusEl.textContent = msg;
}

function clamp(v, min, max) {
  return Math.max(min, Math.min(max, v));
}

function semitoneToRate(semi) {
  return Math.pow(2, semi / 12);
}

function stepDurationSeconds() {
  // 16 steps = 4 beats (4/4), each step = 1/4 beat (16th note)
  const spb = 60 / state.bpm; // seconds per beat
  return spb / 4;
}

async function ensureAudio() {
  if (audio.ctx) return;

  const ctx = new (window.AudioContext || window.webkitAudioContext)();
  audio.ctx = ctx;

  const masterGain = ctx.createGain();
  masterGain.gain.value = state.master;
  masterGain.connect(ctx.destination);

  audio.masterGain = masterGain;

  setStatus('AudioContext listo. Cargando buffers bajo demanda…');

  // Build per-track audio nodes
  for (const t of state.tracks) {
    t.trackGain = ctx.createGain();
    t.trackGain.gain.value = t.params.vol;

    t.panner = ctx.createStereoPanner();
    t.panner.pan.value = t.params.pan;

    t.trackGain.connect(t.panner);
    t.panner.connect(audio.masterGain);
  }
}

async function resumeIfNeeded() {
  if (!audio.ctx) return;
  if (audio.ctx.state === 'suspended') {
    try { await audio.ctx.resume(); } catch (_) {}
  }
}

async function loadSample(url) {
  if (sampleCache.has(url)) return sampleCache.get(url);

  // encodeURI: evita problemas con espacios ("CS Drumkit")
  const res = await fetch(encodeURI(url));
  if (!res.ok) throw new Error(`No se pudo cargar: ${url}`);

  const arrayBuf = await res.arrayBuffer();

  const audioBuf = await new Promise((resolve, reject) => {
    const p = audio.ctx.decodeAudioData(arrayBuf, resolve, reject);
    if (p && typeof p.then === 'function') p.then(resolve).catch(reject);
  });

  sampleCache.set(url, audioBuf);
  return audioBuf;
}

async function ensureTrackBuffer(track) {
  if (track.buffer) return track.buffer;

  const url = track.folder + track.sampleFile;
  setStatus(`Cargando: ${track.name} → ${track.sampleFile}`);

  track.buffer = await loadSample(url);

  setStatus(`Listo: ${track.name}`);
  if (track.subEl) track.subEl.textContent = track.sampleFile;

  return track.buffer;
}

function scheduleStep(stepIndex, time) {
  for (const t of state.tracks) {
    if (!t.pattern[stepIndex]) continue;
    const isAccent = !!t.accent[stepIndex];
    triggerTrack(t, time, isAccent);
  }
}

function triggerTrack(track, time, isAccentStep) {
  const ctx = audio.ctx;

  if (!track.buffer) {
    ensureTrackBuffer(track)
      .then(() => triggerTrack(track, time, isAccentStep))
      .catch(err => setStatus(`Error carga ${track.name}: ${err.message}`));
    return;
  }

  const src = ctx.createBufferSource();
  src.buffer = track.buffer;

  // Pitch (semitonos)
  const rate = semitoneToRate(track.params.pitch);
  src.playbackRate.setValueAtTime(rate, time);

  // Voice envelope (gate)
  const vGain = ctx.createGain();

  const base = 1.0;
  const accentMul = isAccentStep ? (1.0 + track.params.accent) : 1.0;
  const level = base * accentMul;

  const gateSec = clamp(track.params.gate, 10, 2000) / 1000;

  // Envelope sin clicks
  vGain.gain.setValueAtTime(0.0001, time);
  vGain.gain.exponentialRampToValueAtTime(level, time + 0.003);
  vGain.gain.setValueAtTime(level, time + gateSec);
  vGain.gain.exponentialRampToValueAtTime(0.0001, time + gateSec + 0.03);

  src.connect(vGain);
  vGain.connect(track.trackGain);

  try {
    src.start(time);
    src.stop(time + gateSec + 0.08);
  } catch (_) {}
}

function scheduler() {
  const ctx = audio.ctx;
  while (audio.nextNoteTime < ctx.currentTime + SCHEDULE_AHEAD) {
    scheduleStep(audio.currentStep, audio.nextNoteTime);
    audio.nextNoteTime += stepDurationSeconds();
    audio.currentStep = (audio.currentStep + 1) % STEPS;
  }
}

function start() {
  if (audio.isPlaying) return;
  audio.isPlaying = true;

  audio.currentStep = 0;
  audio.nextNoteTime = audio.ctx.currentTime + 0.05;

  audio.timerId = setInterval(scheduler, LOOKAHEAD_MS);

  btnPlay.classList.add('playing');
  btnPlay.textContent = '⏸ Pause';
  setStatus('Reproduciendo…');

  requestAnimationFrame(uiTick);
}

function stop() {
  if (!audio.isPlaying) return;
  audio.isPlaying = false;

  clearInterval(audio.timerId);
  audio.timerId = null;

  btnPlay.classList.remove('playing');
  btnPlay.textContent = '▶ Play';
  setStatus('Pausado.');

  for (const t of state.tracks) {
    t.stepEls.forEach(el => el.classList.remove('playhead'));
  }
}

function togglePlay() {
  if (!audio.ctx) return;
  if (audio.isPlaying) stop();
  else start();
}

function uiTick() {
  if (!audio.isPlaying) return;

  const stepIdx = (audio.currentStep + STEPS - 1) % STEPS;

  for (const t of state.tracks) {
    t.stepEls.forEach((el, i) => {
      if (i === stepIdx) el.classList.add('playhead');
      else el.classList.remove('playhead');
    });
  }

  requestAnimationFrame(uiTick);
}

/* ---------- UI BUILD ---------- */

function mkRangeCtrl({ key, label, min, max, step, value, unit = '' }) {
  const wrap = document.createElement('div');
  wrap.className = 'ctrl';

  const top = document.createElement('div');
  top.className = 'ctrlTop';

  const k = document.createElement('div');
  k.className = 'k';
  k.textContent = label;

  const v = document.createElement('div');
  v.className = 'v';
  v.textContent = `${value}${unit}`;

  top.appendChild(k);
  top.appendChild(v);

  const input = document.createElement('input');
  input.type = 'range';
  input.min = String(min);
  input.max = String(max);
  input.step = String(step);
  input.value = String(value);
  input.dataset.stepBase = String(step); // base para modo Shift

  wrap.appendChild(top);
  wrap.appendChild(input);

  return { wrap, input, valueEl: v, key, unit };
}

function buildTrack(trackDef) {
  const t = {
    id: trackDef.id,
    name: trackDef.name,
    folder: trackDef.folder,
    files: trackDef.files,
    sampleFile: trackDef.files[0],
    buffer: null,
    pattern: Array.from({ length: STEPS }, () => false),
    accent:  Array.from({ length: STEPS }, () => false),
    params: { ...trackDef.defaults },
    trackGain: null,
    panner: null,
    stepEls: [],
    subEl: null,
  };

  const card = document.createElement('section');
  card.className = 'track';

  const head = document.createElement('div');
  head.className = 'trackHead';

  const nameBox = document.createElement('div');
  nameBox.className = 'trackName';

  const nameEl = document.createElement('div');
  nameEl.className = 'name';
  nameEl.textContent = trackDef.name;

  const subEl = document.createElement('div');
  subEl.className = 'sub';
  subEl.textContent = trackDef.files[0];
  t.subEl = subEl;

  nameBox.appendChild(nameEl);
  nameBox.appendChild(subEl);

  const controls = document.createElement('div');
  controls.className = 'controls';

  // Sample select
  const sampleCtrl = document.createElement('div');
  sampleCtrl.className = 'ctrl';

  const sampleTop = document.createElement('div');
  sampleTop.className = 'ctrlTop';

  const sampleK = document.createElement('div');
  sampleK.className = 'k';
  sampleK.textContent = 'Sample';

  const sampleV = document.createElement('div');
  sampleV.className = 'v';
  sampleV.textContent = 'selección';

  sampleTop.appendChild(sampleK);
  sampleTop.appendChild(sampleV);

  const select = document.createElement('select');
  for (const f of trackDef.files) {
    const opt = document.createElement('option');
    opt.value = f;
    opt.textContent = f;
    select.appendChild(opt);
  }

  select.addEventListener('change', async () => {
    t.sampleFile = select.value;
    t.buffer = null;
    t.subEl.textContent = t.sampleFile;

    if (audio.ctx) {
      try { await ensureTrackBuffer(t); }
      catch (e) { setStatus(`Error: ${e.message}`); }
    }
  });

  sampleCtrl.appendChild(sampleTop);
  sampleCtrl.appendChild(select);

  const vol    = mkRangeCtrl({ key:'vol',    label:'Vol',         min:0,   max:1,    step:0.01, value:t.params.vol });
  const pitch  = mkRangeCtrl({ key:'pitch',  label:'Pitch (st)',  min:-24, max:24,   step:1,    value:t.params.pitch });
  const accent = mkRangeCtrl({ key:'accent', label:'Accent amt',  min:0,   max:1,    step:0.05, value:t.params.accent });
  const gate   = mkRangeCtrl({ key:'gate',   label:'Gate (ms)',   min:10,  max:2000, step:10,   value:t.params.gate });
  const pan    = mkRangeCtrl({ key:'pan',    label:'Pan',         min:-1,  max:1,    step:0.05, value:t.params.pan });

  controls.appendChild(sampleCtrl);
  controls.appendChild(vol.wrap);
  controls.appendChild(pitch.wrap);
  controls.appendChild(accent.wrap);
  controls.appendChild(gate.wrap);
  controls.appendChild(pan.wrap);

  const bind = (ctrl) => {
    ctrl.input.addEventListener('input', () => {
      const val = parseFloat(ctrl.input.value);
      t.params[ctrl.key] = val;
      ctrl.valueEl.textContent = `${ctrl.input.value}${ctrl.unit}`;

      // Inmediato en audio (vol/pan son nodos persistentes)
      if (audio.ctx) {
        if (ctrl.key === 'vol' && t.trackGain) {
          t.trackGain.gain.setTargetAtTime(val, audio.ctx.currentTime, 0.01);
        }
        if (ctrl.key === 'pan' && t.panner) {
          t.panner.pan.setTargetAtTime(val, audio.ctx.currentTime, 0.01);
        }
      }
    });
  };

  [vol, pitch, accent, gate, pan].forEach(bind);

  head.appendChild(nameBox);
  head.appendChild(controls);

  const steps = document.createElement('div');
  steps.className = 'steps';

  for (let i = 0; i < STEPS; i++) {
    const s = document.createElement('button');
    s.className = 'step';
    s.type = 'button';
    s.title = `Step ${i + 1}`;

    const dot = document.createElement('span');
    dot.className = 'dot';
    s.appendChild(dot);

    s.addEventListener('click', (ev) => {
      const isShift = !!ev.shiftKey;

      if (isShift) {
        if (t.pattern[i]) t.accent[i] = !t.accent[i];
      } else {
        t.pattern[i] = !t.pattern[i];
        if (!t.pattern[i]) t.accent[i] = false;
      }

      redrawStep(i);
    });

    t.stepEls.push(s);
    steps.appendChild(s);
  }

  card.appendChild(head);
  card.appendChild(steps);

  function redrawStep(idx) {
    const el = t.stepEls[idx];
    el.classList.toggle('on', t.pattern[idx]);
    el.classList.toggle('accent', t.accent[idx]);
  }

  // Patrón demo inicial
  if (t.id === 'kick')  [0, 8].forEach(i => (t.pattern[i] = true));
  if (t.id === 'snare') [4, 12].forEach(i => (t.pattern[i] = true));
  if (t.id === 'hat')   [0, 4, 8, 12].forEach(i => (t.pattern[i] = true));
  if (t.id === 'cym')   [15].forEach(i => (t.pattern[i] = true));
  if (t.id === 'hat')   [4, 12].forEach(i => (t.accent[i] = true));

  for (let i = 0; i < STEPS; i++) redrawStep(i);

  tracksEl.appendChild(card);
  return t;
}

/* ---------- SHIFT = ajuste fino ---------- */
function applyShiftFine(isShiftDown) {
  document.querySelectorAll('input[type="range"]').forEach(r => {
    const base = parseFloat(r.dataset.stepBase || r.step || '1');
    const fine = base * SHIFT_FINE_FACTOR;
    r.step = String(isShiftDown ? fine : base);
  });
}

/* ---------- INIT ---------- */
function initUI() {
  state.tracks = TRACK_DEFS.map(buildTrack);

  const setBpm = (v) => {
    const bpm = clamp(Math.round(v), 60, 350);
    state.bpm = bpm;
    bpmRange.value = String(bpm);
    bpmNum.value = String(bpm);
  };

  bpmRange.addEventListener('input', () => setBpm(parseFloat(bpmRange.value)));
  bpmNum.addEventListener('input', () => setBpm(parseFloat(bpmNum.value)));
  setBpm(state.bpm);

  masterVol.addEventListener('input', () => {
    const v = parseFloat(masterVol.value);
    state.master = v;
    masterVolVal.textContent = v.toFixed(2);
    if (audio.ctx && audio.masterGain) {
      audio.masterGain.gain.setTargetAtTime(v, audio.ctx.currentTime, 0.01);
    }
  });
  masterVol.dispatchEvent(new Event('input'));

  btnPlay.addEventListener('click', async () => {
    await ensureAudio();
    await resumeIfNeeded();

    // Preload (para que no se “coma” el primer golpe)
    try {
      await Promise.all(state.tracks.map(t => ensureTrackBuffer(t)));
    } catch (e) {
      setStatus(`Error al cargar samples: ${e.message}`);
    }

    togglePlay();
  });

  window.addEventListener('keydown', async (ev) => {
    if (ev.key === 'Shift') applyShiftFine(true);

    if (ev.code === 'Space') {
      ev.preventDefault();
      if (ev.repeat) return; // evita toggles múltiples al mantener apretado

      await ensureAudio();
      await resumeIfNeeded();

      // Si falta un buffer, lo pedimos sin bloquear
      state.tracks.forEach(t => { if (!t.buffer) ensureTrackBuffer(t).catch(()=>{}); });

      togglePlay();
    }
  });

  window.addEventListener('keyup', (ev) => {
    if (ev.key === 'Shift') applyShiftFine(false);
  });

  applyShiftFine(false);
  setStatus('Listo. Presiona Play o Space.');
}

initUI();
