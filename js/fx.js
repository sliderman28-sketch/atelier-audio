// Effets audio : définitions et calculs.
import { finishLevels, DEFAULT_VOICE, monoMix } from './dsp/voice.js';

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
  const mono = kind === 'voice' && channels.length > 1 ? monoMix(channels) : null;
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
    const msg = { id, kind, input, sampleRate, params, channelIndex: c };
    const transfer = [input.buffer];
    if (kind === 'voice' && channels.length > 1) {
      msg.mono = Float32Array.from(mono);
      transfer.push(msg.mono.buffer);
    }
    w.postMessage(msg, transfer);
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

/** Bandes de l'égaliseur : fréquence, type de filtre, largeur. */
export const EQ_BANDS = [
  { id: 'sub', f: 70, type: 'lowshelf' },
  { id: 'bass', f: 200, type: 'peaking', q: 0.9 },
  { id: 'mid', f: 900, type: 'peaking', q: 0.9 },
  { id: 'presence', f: 3000, type: 'peaking', q: 0.9 },
  { id: 'air', f: 9000, type: 'highshelf' },
];

/** Coefficients d'un filtre biquad (formules de R. Bristow-Johnson). */
function biquad(type, f, q, db, sr) {
  const A = 10 ** (db / 40);
  const w = (2 * Math.PI * Math.min(f, sr * 0.45)) / sr;
  const cw = Math.cos(w);
  const sw = Math.sin(w);
  let b0, b1, b2, a0, a1, a2;
  if (type === 'peaking') {
    const al = sw / (2 * q);
    b0 = 1 + al * A; b1 = -2 * cw; b2 = 1 - al * A;
    a0 = 1 + al / A; a1 = -2 * cw; a2 = 1 - al / A;
  } else {
    const al = (sw / 2) * Math.SQRT2; // pente « douce » (S = 1)
    const sq = 2 * Math.sqrt(A) * al;
    if (type === 'lowshelf') {
      b0 = A * ((A + 1) - (A - 1) * cw + sq); b1 = 2 * A * ((A - 1) - (A + 1) * cw); b2 = A * ((A + 1) - (A - 1) * cw - sq);
      a0 = (A + 1) + (A - 1) * cw + sq; a1 = -2 * ((A - 1) + (A + 1) * cw); a2 = (A + 1) + (A - 1) * cw - sq;
    } else {
      b0 = A * ((A + 1) + (A - 1) * cw + sq); b1 = -2 * A * ((A - 1) + (A + 1) * cw); b2 = A * ((A + 1) + (A - 1) * cw - sq);
      a0 = (A + 1) - (A - 1) * cw + sq; a1 = 2 * ((A - 1) - (A + 1) * cw); a2 = (A + 1) - (A - 1) * cw - sq;
    }
  }
  return [b0 / a0, b1 / a0, b2 / a0, a1 / a0, a2 / a0];
}

/** Gain (en dB) de l'égaliseur à une fréquence donnée : sert à dessiner la courbe. */
export function eqResponse(values, f, sr = 44100) {
  let db = 0;
  const w = (2 * Math.PI * f) / sr;
  for (const band of EQ_BANDS) {
    const g = values[band.id] || 0;
    if (!g) continue;
    const [b0, b1, b2, a1, a2] = biquad(band.type, band.f, band.q || 0.7, g, sr);
    // |H(e^jw)|
    const cr = (c0, c1, c2) => [c0 + c1 * Math.cos(-w) + c2 * Math.cos(-2 * w), c1 * Math.sin(-w) + c2 * Math.sin(-2 * w)];
    const [nr, ni] = cr(b0, b1, b2);
    const [dr, di] = cr(1, a1, a2);
    db += 10 * Math.log10((nr * nr + ni * ni) / (dr * dr + di * di));
  }
  return db;
}

/** Égaliseur 5 bandes, calculé directement (ne dépend pas du moteur audio du navigateur). */
export function equalize(channels, sampleRate, values) {
  const filters = EQ_BANDS.filter((b) => values[b.id]).map((b) => biquad(b.type, b.f, b.q || 0.7, values[b.id], sampleRate));
  const out = channels.map((ch) => {
    const y = Float32Array.from(ch);
    for (const [b0, b1, b2, a1, a2] of filters) {
      let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
      for (let i = 0; i < y.length; i++) {
        const x = y[i];
        const v = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
        x2 = x1; x1 = x; y2 = y1; y1 = v;
        y[i] = v;
      }
    }
    return y;
  });
  // Évite la saturation : on ne baisse le volume que si c'est nécessaire.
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
    curve: true,
    note: 'Le haut-parleur de l’iPhone ne restitue presque pas les basses : écoutez au casque pour juger les graves.',
    params: [
      { id: 'sub', label: 'Basses profondes · 70 Hz', min: -15, max: 15, step: 0.5, value: 0, unit: 'dB', signed: true },
      { id: 'bass', label: 'Graves · 200 Hz', min: -15, max: 15, step: 0.5, value: 0, unit: 'dB', signed: true },
      { id: 'mid', label: 'Médiums · 900 Hz', min: -15, max: 15, step: 0.5, value: 0, unit: 'dB', signed: true },
      { id: 'presence', label: 'Présence · 3 kHz', min: -15, max: 15, step: 0.5, value: 0, unit: 'dB', signed: true },
      { id: 'air', label: 'Brillance · 9 kHz', min: -15, max: 15, step: 0.5, value: 0, unit: 'dB', signed: true },
    ],
    presets: [
      { name: 'À plat', values: { sub: 0, bass: 0, mid: 0, presence: 0, air: 0 } },
      { name: 'Voix plus claire', values: { sub: -6, bass: -2, mid: 0, presence: 5, air: 3 } },
      { name: 'Voix plus chaude', values: { sub: 0, bass: 4, mid: 0, presence: -2, air: -3 } },
      { name: 'Plus de basses', values: { sub: 8, bass: 4, mid: 0, presence: 0, air: 0 } },
      { name: 'Moins de basses', values: { sub: -12, bass: -6, mid: 0, presence: 0, air: 0 } },
      { name: 'Plus brillant', values: { sub: 0, bass: 0, mid: 0, presence: 3, air: 8 } },
      { name: 'Étouffé', values: { sub: 0, bass: 2, mid: 0, presence: -10, air: -15 } },
      { name: 'Creusé (musique)', values: { sub: 5, bass: 2, mid: -5, presence: 2, air: 5 } },
    ],
    process: (ch, sr, v) => done(equalize(ch, sr, v)),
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
  { id: 'formant', label: 'Corps', left: 'Large', right: 'Fine', min: -8, max: 8, step: 0.25, unit: ' dt', signed: true },
  { id: 'grain', label: 'Grain', left: 'Lisse', right: 'Rauque', min: 0, max: 1, step: 0.01, pct: true },
  { id: 'breath', label: 'Souffle', left: 'Claire', right: 'Voilée', min: 0, max: 1, step: 0.01, pct: true },
];

export const VOICE_SLIDERS_MORE = [
  { id: 'warmth', label: 'Chaleur', left: 'Brillante', right: 'Sombre', min: -1, max: 1, step: 0.01, pct: true, signed: true },
  { id: 'nasal', label: 'Nasal', left: 'Normal', right: 'Nasal', min: 0, max: 1, step: 0.01, pct: true },
];

export const VOICE_PRESETS = [
  { group: 'Type de voix', name: 'Naturelle', values: {} },
  { group: 'Type de voix', name: 'Homme', values: { pitch: -5, formant: -2.5 } },
  { group: 'Type de voix', name: 'Femme', values: { pitch: 5, formant: 2.5 } },
  { group: 'Type de voix', name: 'Enfant', values: { pitch: 8, formant: 4 } },
  { group: 'Type de voix', name: 'Âgée', values: { pitch: -1, formant: -0.5, grain: 0.45, breath: 0.15 } },
  { group: 'Type de voix', name: 'Géant', values: { pitch: -9, formant: -5, warmth: 0.3 } },
  { group: 'Type de voix', name: 'Lutin', values: { pitch: 10, formant: 6 } },
  { group: 'Personnages', name: 'Robot', values: { robot: true, drive: 0.15 } },
  { group: 'Personnages', name: 'Monstre', values: { pitch: -7, formant: -4, grain: 0.7, drive: 0.2 } },
  { group: 'Personnages', name: 'Alien', values: { pitch: 3, formant: -3, ring: 80, ringMix: 0.5 } },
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
