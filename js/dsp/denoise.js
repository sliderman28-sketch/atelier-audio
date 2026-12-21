// Réduction de bruit de fond (souffle, ventilation, ronronnement) par porte spectrale.
//
// 1. On estime le bruit de fond : pour chaque fréquence, le niveau des moments
//    les plus calmes (15e centile).
// 2. Chaque tranche est atténuée là où elle ne dépasse pas ce bruit, avec un
//    lissage dans le temps et entre fréquences pour éviter les « gazouillis ».

import { FFT } from './fft.js';

const TWO_PI = Math.PI * 2;
const MAX_PROFILE_FRAMES = 800;

function stftSetup(sr) {
  const N = sr >= 32000 ? 2048 : 1024;
  const hop = N / 4;
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((TWO_PI * i) / N);
  return { N, hop, half: N / 2, win, fft: FFT.of(N) };
}

function frameSpectrum(input, start, s, re, im) {
  const { N, win } = s;
  for (let i = 0; i < N; i++) {
    const j = start + i;
    re[i] = j >= 0 && j < input.length ? input[j] * win[i] : 0;
    im[i] = 0;
  }
  s.fft.transform(re, im);
}

/** Profil de bruit (magnitude par case de fréquence) d'un signal. */
export function noiseProfile(input, sr) {
  const s = stftSetup(sr);
  const { N, hop, half } = s;
  const frames = Math.max(1, Math.ceil((input.length + N) / hop));
  const step = Math.max(1, Math.floor(frames / MAX_PROFILE_FRAMES));
  const picked = [];
  for (let t = 0; t < frames; t += step) picked.push(t);
  const mags = picked.map(() => new Float32Array(half + 1));
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  picked.forEach((t, f) => {
    frameSpectrum(input, t * hop - half, s, re, im);
    for (let k = 0; k <= half; k++) mags[f][k] = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
  });
  // Ignore les tranches totalement muettes (silence numérique) pour l'estimation.
  const energy = mags.map((m) => m.reduce((a, b) => a + b, 0));
  const active = mags.filter((_, i) => energy[i] > 1e-6);
  const pool = active.length >= 8 ? active : mags;
  const profile = new Float64Array(half + 1);
  const col = new Float32Array(pool.length);
  for (let k = 0; k <= half; k++) {
    for (let f = 0; f < pool.length; f++) col[f] = pool[f][k];
    col.sort();
    profile[k] = col[Math.floor(pool.length * 0.15)];
  }
  return profile;
}

/**
 * Réduit le bruit d'un canal. strength entre 0 et 1.
 * profile : facultatif, sinon estimé sur le canal lui-même.
 */
export function denoiseChannel(input, sr, strength = 0.5, profile = null, onprogress) {
  const s = stftSetup(sr);
  const { N, hop, half, win } = s;
  const noise = profile || noiseProfile(input, sr);
  const over = 1.5 + strength * 2.5; // marge au-dessus du bruit
  const floorGain = 10 ** (-(6 + strength * 24) / 20); // 6 à 30 dB d'atténuation
  const release = 0.6; // lissage temporel des gains

  const frames = Math.ceil((input.length + N) / hop);
  const out = new Float64Array(input.length + N * 2);
  const norm = new Float64Array(input.length + N * 2);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const raw = new Float64Array(half + 1);
  const gain = new Float64Array(half + 1).fill(1);
  // Le 15e centile d'une amplitude de bruit (loi de Rayleigh) vaut √0,1625 fois sa valeur efficace :
  // on le convertit en puissance moyenne du bruit.
  const noise2 = noise.map((n) => ((n * n) / 0.1625) * over);

  for (let t = 0; t < frames; t++) {
    const start = t * hop - half;
    frameSpectrum(input, start, s, re, im);
    for (let k = 0; k <= half; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      raw[k] = p > 0 ? Math.max(floorGain, 1 - noise2[k] / p) : floorGain;
    }
    // Lissage entre fréquences voisines, puis dans le temps (relâchement lent).
    for (let k = 0; k <= half; k++) {
      const g = (raw[Math.max(0, k - 1)] + 2 * raw[k] + raw[Math.min(half, k + 1)]) / 4;
      gain[k] = g >= gain[k] ? g : gain[k] * release + g * (1 - release);
    }
    for (let k = 0; k <= half; k++) {
      re[k] *= gain[k];
      im[k] *= gain[k];
    }
    for (let k = 1; k < half; k++) {
      re[N - k] = re[k];
      im[N - k] = -im[k];
    }
    s.fft.transform(re, im, true);
    for (let i = 0; i < N; i++) {
      out[t * hop + i] += re[i] * win[i];
      norm[t * hop + i] += win[i] * win[i];
    }
    if (onprogress && (t & 127) === 0) onprogress(t / frames);
  }

  const result = new Float32Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const n = norm[i + half];
    result[i] = n > 1e-6 ? out[i + half] / Math.max(n, 0.1) : 0;
  }
  return result;
}
