import test from 'node:test';
import assert from 'node:assert/strict';
import { processVoice } from '../js/dsp/voice.js';
import { FFT } from '../js/dsp/fft.js';

const SR = 44100;

// Voix synthétique : fondamentale f0 et harmoniques, avec un formant vers 700 Hz.
function vowel(f0, seconds = 1) {
  const n = Math.round(SR * seconds);
  const out = new Float32Array(n);
  for (let h = 1; f0 * h < 8000; h++) {
    const f = f0 * h;
    const amp = 0.3 / h * (1 + 3 * Math.exp(-(((f - 700) / 250) ** 2)));
    for (let i = 0; i < n; i++) out[i] += amp * Math.sin((2 * Math.PI * f * i) / SR);
  }
  return out;
}

const sine = (f, seconds = 1) => {
  const n = Math.round(SR * seconds);
  const a = new Float32Array(n);
  for (let i = 0; i < n; i++) a[i] = 0.5 * Math.sin((2 * Math.PI * f * i) / SR);
  return a;
};

/** Fréquence de la raie la plus forte, mesurée au milieu du signal. */
function peakFreq(x) {
  const N = 8192;
  const fft = FFT.of(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const start = Math.floor((x.length - N) / 2);
  for (let i = 0; i < N; i++) re[i] = x[start + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  fft.transform(re, im);
  let best = 1;
  for (let k = 1; k < N / 2; k++) if (Math.hypot(re[k], im[k]) > Math.hypot(re[best], im[best])) best = k;
  return (best * SR) / N;
}

/** Fréquence où l'enveloppe est la plus forte (centre de gravité spectral entre 200 et 3000 Hz). */
function centroid(x) {
  const N = 8192;
  const fft = FFT.of(N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const start = Math.floor((x.length - N) / 2);
  for (let i = 0; i < N; i++) re[i] = x[start + i] * (0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  fft.transform(re, im);
  let s = 0, w = 0;
  for (let k = Math.round((200 * N) / SR); k < (3000 * N) / SR; k++) {
    const m = Math.hypot(re[k], im[k]) ** 2;
    s += m * (k * SR) / N;
    w += m;
  }
  return s / w;
}

test('FFT aller-retour', () => {
  const fft = FFT.of(16);
  const re = Float64Array.from({ length: 16 }, (_, i) => Math.sin(i) + i * 0.1);
  const im = new Float64Array(16);
  const orig = Float64Array.from(re);
  fft.transform(re, im);
  fft.transform(re, im, true);
  for (let i = 0; i < 16; i++) assert.ok(Math.abs(re[i] - orig[i]) < 1e-9);
});

test('hauteur +12 demi-tons : 440 Hz devient 880 Hz', () => {
  const [out] = processVoice([sine(440)], SR, { pitch: 12 });
  assert.equal(out.length, SR);
  const f = peakFreq(out);
  assert.ok(Math.abs(f - 880) < 10, `${f.toFixed(1)} Hz`);
});

test('hauteur -5 demi-tons', () => {
  const [out] = processVoice([sine(440)], SR, { pitch: -5 });
  const f = peakFreq(out);
  const expected = 440 * 2 ** (-5 / 12);
  assert.ok(Math.abs(f - expected) < 10, `${f.toFixed(1)} Hz au lieu de ${expected.toFixed(1)}`);
});

test('tempo ×2 : deux fois plus court, même note', () => {
  const [out] = processVoice([sine(440, 2)], SR, { tempo: 2 });
  assert.ok(Math.abs(out.length - SR) < 2);
  const f = peakFreq(out);
  assert.ok(Math.abs(f - 440) < 10, `${f.toFixed(1)} Hz`);
});

test('corps (formants) : le timbre bouge, pas la note', () => {
  const v = vowel(150);
  const [up] = processVoice([v], SR, { formant: 6 });
  const [down] = processVoice([v], SR, { formant: -6 });
  // La fondamentale reste 150 Hz (ou un harmonique proche du formant), donc multiple de 150.
  for (const x of [up, down]) {
    const f = peakFreq(x);
    const h = f / 150;
    assert.ok(Math.abs(h - Math.round(h)) < 0.1, `raie à ${f.toFixed(1)} Hz, pas un harmonique de 150 Hz`);
  }
  const c0 = centroid(v), cu = centroid(up), cd = centroid(down);
  assert.ok(cu > c0 * 1.15, `timbre plus clair : ${c0.toFixed(0)} → ${cu.toFixed(0)} Hz`);
  assert.ok(cd < c0 * 0.9, `timbre plus sombre : ${c0.toFixed(0)} → ${cd.toFixed(0)} Hz`);
});

test('hauteur avec formants préservés : la note monte, le timbre reste proche', () => {
  const v = vowel(150);
  const [out] = processVoice([v], SR, { pitch: 7 });
  const c0 = centroid(v), c1 = centroid(out);
  // Sans préservation, le centre de gravité monterait de 50 % (×1,5).
  assert.ok(c1 < c0 * 1.25, `timbre ${c0.toFixed(0)} → ${c1.toFixed(0)} Hz`);
});

test('reconstruction quasi transparente', () => {
  const v = vowel(200);
  // warmth minuscule : force le passage par le moteur fréquentiel sans changer le son.
  const [out] = processVoice([v], SR, { warmth: 1e-9 });
  let err = 0, ref = 0;
  for (let i = 2048; i < v.length - 2048; i++) {
    err += (out[i] - v[i]) ** 2;
    ref += v[i] ** 2;
  }
  const snr = 10 * Math.log10(ref / err);
  assert.ok(snr > 30, `rapport signal/erreur ${snr.toFixed(1)} dB`);
});

test('coupe-bas et coupe-haut (téléphone) filtrent les extrêmes', () => {
  const lo = sine(100), hi = sine(8000), mid = sine(1000);
  const level = (x) => Math.sqrt(x.reduce((a, b) => a + b * b, 0) / x.length);
  const p = { lowCut: 300, highCut: 3400 };
  // Chaque son est traité seul ; le niveau est ramené au niveau d'origine, on compare donc à un mélange.
  const mix = lo.map((v, i) => v + hi[i] + mid[i]);
  const [out] = processVoice([mix], SR, p);
  const f = peakFreq(out);
  assert.ok(Math.abs(f - 1000) < 10, `il reste surtout 1 kHz (${f.toFixed(0)} Hz)`);
  assert.ok(level(out) > 0.1);
});

test('stéréo, chuchotement, robot, grain : pas de NaN ni de saturation', () => {
  const v = vowel(180, 0.5);
  for (const p of [{ breath: 1 }, { robot: true }, { grain: 1, drive: 0.5 }, { ring: 80, pitch: 3, formant: -4 }]) {
    const out = processVoice([v, v], SR, p);
    assert.equal(out.length, 2);
    for (const ch of out) {
      for (const x of ch) assert.ok(Number.isFinite(x) && Math.abs(x) <= 1, JSON.stringify(p));
    }
  }
});
