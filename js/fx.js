// Effets audio : définitions et calculs.
import { finishLevels, DEFAULT_VOICE } from './dsp/voice.js';

// ---------- Moteur de voix dans des workers (un par canal, en parallèle) ----------

let jobId = 0;

/**
 * Lance le moteur de voix. Renvoie { promise, cancel }.
 * onprogress reçoit une valeur entre 0 et 1.
 */
export function runVoice(channels, sampleRate, params, onprogress) {
  return runWorkers('voice', channels, sampleRate, params, onprogress, (out) => finishLevels(channels, out, params));
}

/** Lance un traitement par canal dans des workers en parallèle. */
export function runWorkers(kind, channels, sampleRate, params, onprogress, finish = (out) => out) {
  const workers = [];
  const progress = channels.map(() => 0);
  let cancelled = false;
  const promise = Promise.all(channels.map((ch, c) => new Promise((resolve, reject) => {
    const w = new Worker(new URL('./fx-worker.js', import.meta.url), { type: 'module' });
    workers.push(w);
    const id = ++jobId;
    w.onmessage = (e) => {
      const m = e.data;
      if (m.id !== id) return;
      if (m.type === 'progress') {
        progress[c] = m.value;
        onprogress?.(progress.reduce((a, b) => a + b, 0) / channels.length);
      } else if (m.type === 'done') {
        w.terminate();
        resolve(m.output);
      } else if (m.type === 'error') {
        w.terminate();
        reject(new Error(m.message));
      }
    };
    w.onerror = (e) => {
      w.terminate();
      reject(new Error(e.message || 'Erreur de traitement'));
    };
    const input = Float32Array.from(ch);
    w.postMessage({ id, kind, input, sampleRate, params, channelIndex: c }, [input.buffer]);
  }))).then((out) => {
    if (cancelled) throw new DOMException('Annulé', 'AbortError');
    return finish(out);
  });
  return {
    promise,
    cancel() {
      cancelled = true;
      workers.forEach((w) => w.terminate());
    },
  };
}

// ---------- Effets simples ----------

const dbToGain = (db) => 10 ** (db / 20);

function peak(channels) {
  let p = 0;
  for (const ch of channels) for (let i = 0; i < ch.length; i++) p = Math.max(p, Math.abs(ch[i]));
  return p;
}

export function fade(channels, direction) {
  return channels.map((ch) => {
    const out = Float32Array.from(ch);
    const n = out.length;
    for (let i = 0; i < n; i++) {
      const t = n > 1 ? i / (n - 1) : 1;
      // Courbe à puissance constante : plus naturelle à l'oreille qu'une droite.
      out[i] *= direction === 'in' ? Math.sin((t * Math.PI) / 2) : Math.cos((t * Math.PI) / 2);
    }
    return out;
  });
}

export function gain(channels, db) {
  const g = dbToGain(db);
  return channels.map((ch) => ch.map((v) => Math.max(-1, Math.min(1, v * g))));
}

export function normalize(channels, db = -1) {
  const p = peak(channels);
  if (p === 0) return channels.map((ch) => Float32Array.from(ch));
  const g = dbToGain(db) / p;
  return channels.map((ch) => ch.map((v) => v * g));
}

export function reverse(channels) {
  return channels.map((ch) => Float32Array.from(ch).reverse());
}

/** Change la vitesse ET la hauteur (comme un disque), par interpolation cubique. */
export function resample(channels, rate) {
  return channels.map((ch) => {
    const n = Math.max(1, Math.round(ch.length / rate));
    const out = new Float32Array(n);
    const at = (i) => ch[Math.max(0, Math.min(ch.length - 1, i))];
    for (let j = 0; j < n; j++) {
      const x = j * rate;
      const i = Math.floor(x);
      const t = x - i;
      const y0 = at(i - 1), y1 = at(i), y2 = at(i + 1), y3 = at(i + 2);
      // Hermite (Catmull-Rom)
      const c1 = 0.5 * (y2 - y0);
      const c2 = y0 - 2.5 * y1 + 2 * y2 - 0.5 * y3;
      const c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
      out[j] = ((c3 * t + c2) * t + c1) * t + y1;
    }
    return out;
  });
}

/** Égaliseur 3 bandes, rendu par le moteur audio du navigateur. */
export async function equalize(channels, sampleRate, { bass, mid, treble }) {
  const n = channels[0].length;
  const Offline = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new Offline(channels.length, n, sampleRate);
  const buf = ctx.createBuffer(channels.length, n, sampleRate);
  channels.forEach((ch, i) => buf.copyToChannel(ch, i));
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const low = ctx.createBiquadFilter();
  low.type = 'lowshelf';
  low.frequency.value = 200;
  low.gain.value = bass;
  const peaking = ctx.createBiquadFilter();
  peaking.type = 'peaking';
  peaking.frequency.value = 1000;
  peaking.Q.value = 0.8;
  peaking.gain.value = mid;
  const high = ctx.createBiquadFilter();
  high.type = 'highshelf';
  high.frequency.value = 4000;
  high.gain.value = treble;
  src.connect(low).connect(peaking).connect(high).connect(ctx.destination);
  src.start();
  const rendered = await ctx.startRendering();
  const out = [];
  for (let c = 0; c < rendered.numberOfChannels; c++) out.push(Float32Array.from(rendered.getChannelData(c)));
  // Évite la saturation si on a beaucoup monté une bande.
  const p = peak(out);
  if (p > 0.99) for (const ch of out) for (let i = 0; i < ch.length; i++) ch[i] *= 0.99 / p;
  return out;
}

// ---------- Catalogue des effets ----------
// process(channels, sampleRate, values, onprogress) → { promise, cancel } ou Promise de canaux.

const done = (value) => ({ promise: Promise.resolve(value), cancel() {} });

export const EFFECTS = [
  {
    id: 'fadein',
    name: 'Fondu d’entrée',
    icon: '◢',
    hint: 'Sur la sélection, ou les 3 premières secondes',
    instant: true,
    range: 'start',
    process: (ch) => done(fade(ch, 'in')),
  },
  {
    id: 'fadeout',
    name: 'Fondu de sortie',
    icon: '◣',
    hint: 'Sur la sélection, ou les 3 dernières secondes',
    instant: true,
    range: 'end',
    process: (ch) => done(fade(ch, 'out')),
  },
  {
    id: 'normalize',
    name: 'Normaliser',
    icon: '⇕',
    hint: 'Monte le volume au maximum sans saturer',
    params: [{ id: 'level', label: 'Niveau maximal', min: -12, max: 0, step: 0.5, value: -1, unit: 'dB' }],
    process: (ch, sr, v) => done(normalize(ch, v.level)),
  },
  {
    id: 'gain',
    name: 'Volume',
    icon: 'dB',
    hint: 'Plus fort ou moins fort',
    params: [{ id: 'db', label: 'Volume', min: -24, max: 24, step: 0.5, value: 0, unit: 'dB', signed: true }],
    process: (ch, sr, v) => done(gain(ch, v.db)),
  },
  {
    id: 'speed',
    name: 'Vitesse',
    icon: '»',
    hint: 'Plus rapide ou plus lent',
    params: [{ id: 'pct', label: 'Vitesse', min: 50, max: 200, step: 1, value: 100, unit: '%' }],
    toggles: [{ id: 'keepPitch', label: 'Garder la même hauteur de voix', value: true }],
    process: (ch, sr, v, onprogress) => (v.keepPitch
      ? runVoice(ch, sr, { ...DEFAULT_VOICE, tempo: v.pct / 100 }, onprogress)
      : done(resample(ch, v.pct / 100))),
  },
  {
    id: 'eq',
    name: 'Égaliseur',
    icon: '≋',
    hint: 'Graves, médiums, aigus',
    params: [
      { id: 'bass', label: 'Graves', min: -12, max: 12, step: 0.5, value: 0, unit: 'dB', signed: true },
      { id: 'mid', label: 'Médiums', min: -12, max: 12, step: 0.5, value: 0, unit: 'dB', signed: true },
      { id: 'treble', label: 'Aigus', min: -12, max: 12, step: 0.5, value: 0, unit: 'dB', signed: true },
    ],
    process: (ch, sr, v) => ({ promise: equalize(ch, sr, v), cancel() {} }),
  },
  {
    id: 'denoise',
    name: 'Réduire le bruit',
    icon: '∿',
    hint: 'Souffle, ventilation, ronronnement',
    params: [{ id: 'strength', label: 'Force', min: 0, max: 1, step: 0.01, value: 0.5, pct: true }],
    process: (ch, sr, v, onprogress) => runWorkers('denoise', ch, sr, v, onprogress),
  },
  {
    id: 'reverse',
    name: 'Inverser',
    icon: '⇄',
    hint: 'Joue le son à l’envers',
    instant: true,
    process: (ch) => done(reverse(ch)),
  },
];

// ---------- Panneau Voix : réglages et préréglages ----------

export const VOICE_SLIDERS = [
  { id: 'pitch', label: 'Hauteur', left: 'Grave', right: 'Aiguë', min: -12, max: 12, step: 0.5, unit: ' dt', signed: true },
  { id: 'formant', label: 'Corps', left: 'Large', right: 'Fine', min: -12, max: 12, step: 0.5, unit: ' dt', signed: true },
  { id: 'grain', label: 'Grain', left: 'Lisse', right: 'Rauque', min: 0, max: 1, step: 0.01, pct: true },
  { id: 'breath', label: 'Souffle', left: 'Claire', right: 'Voilée', min: 0, max: 1, step: 0.01, pct: true },
];

export const VOICE_SLIDERS_MORE = [
  { id: 'warmth', label: 'Chaleur', left: 'Brillante', right: 'Sombre', min: -1, max: 1, step: 0.01, pct: true, signed: true },
  { id: 'nasal', label: 'Nasal', left: 'Normal', right: 'Nasal', min: 0, max: 1, step: 0.01, pct: true },
];

export const VOICE_PRESETS = [
  { group: 'Type de voix', name: 'Naturelle', values: {} },
  { group: 'Type de voix', name: 'Homme', values: { pitch: -4, formant: -3 } },
  { group: 'Type de voix', name: 'Femme', values: { pitch: 4, formant: 3 } },
  { group: 'Type de voix', name: 'Enfant', values: { pitch: 7, formant: 5, warmth: -0.2 } },
  { group: 'Type de voix', name: 'Âgée', values: { pitch: -1, formant: -1, grain: 0.35, breath: 0.25 } },
  { group: 'Type de voix', name: 'Géant', values: { pitch: -10, formant: -7, warmth: 0.5 } },
  { group: 'Type de voix', name: 'Lutin', values: { pitch: 10, formant: 7 } },
  { group: 'Personnages', name: 'Robot', values: { robot: true, drive: 0.2 } },
  { group: 'Personnages', name: 'Monstre', values: { pitch: -8, formant: -6, grain: 0.6, drive: 0.3 } },
  { group: 'Personnages', name: 'Alien', values: { pitch: 3, formant: -4, ring: 80, ringMix: 0.5 } },
  { group: 'Personnages', name: 'Chuchotement', values: { breath: 1 } },
  { group: 'Personnages', name: 'Radio', values: { lowCut: 400, highCut: 3500, drive: 0.35, nasal: 0.3 } },
  { group: 'Personnages', name: 'Téléphone', values: { lowCut: 300, highCut: 3400, drive: 0.15 } },
  { group: 'Personnages', name: 'Mégaphone', values: { lowCut: 600, highCut: 4500, drive: 0.7, nasal: 0.4 } },
];

const STORE_KEY = 'atelier.voicePresets';

export function loadUserPresets() {
  try {
    const list = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    return Array.isArray(list) ? list.filter((p) => p && typeof p.name === 'string' && p.values) : [];
  } catch {
    return [];
  }
}

export function saveUserPresets(list) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
    return true;
  } catch {
    return false;
  }
}

export function voiceProcess(channels, sampleRate, values, onprogress) {
  return runVoice(channels, sampleRate, { ...DEFAULT_VOICE, ...values }, onprogress);
}
