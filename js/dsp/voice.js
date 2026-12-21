// Moteur de transformation de la voix (et de changement de tempo).
//
// Principe : vocodeur de phase. Le son est découpé en tranches qui se
// chevauchent ; chaque tranche est passée en fréquences (FFT). Dans chaque
// tranche on sépare :
//   - l'ENVELOPPE spectrale (les formants : le « timbre », la taille du conduit
//     vocal), obtenue en lissant le spectre (méthode du cepstre) ;
//   - l'EXCITATION (les harmoniques : la hauteur de la note).
// On peut alors déplacer la hauteur et les formants indépendamment, mêler du
// souffle, colorer le timbre, puis reconstruire le son.

import { FFT } from './fft.js';
import { analyzePitch, psolaChannel } from './psola.js';

export const DEFAULT_VOICE = Object.freeze({
  pitch: 0, // demi-tons, hauteur de la note
  formant: 0, // demi-tons, « corps » : négatif = voix plus large, positif = plus fine
  tempo: 1, // vitesse de lecture (1 = inchangée), sans changer la hauteur
  breath: 0, // 0..1, souffle (1 = chuchotement)
  warmth: 0, // -1..1, sombre ↔ brillant (pente du spectre)
  nasal: 0, // 0..1
  robot: false, // voix monocorde métallique
  lowCut: 0, // Hz, coupe les graves en dessous (0 = désactivé)
  highCut: 0, // Hz, coupe les aigus au-dessus (0 = désactivé)
  grain: 0, // 0..1, voix rauque / éraillée
  drive: 0, // 0..1, saturation
  ring: 0, // Hz, modulation en anneau (0 = désactivé)
  ringMix: 0.5,
});

const TWO_PI = Math.PI * 2;

function wrap(phase) {
  return phase - TWO_PI * Math.round(phase / TWO_PI);
}

function needsSpectral(p) {
  return p.pitch !== 0 || p.formant !== 0 || p.tempo !== 1 || p.breath > 0 || p.warmth !== 0 ||
    p.nasal > 0 || p.robot || p.lowCut > 0 || p.highCut > 0;
}

/** Générateur pseudo-aléatoire reproductible (même résultat à l'aperçu et à l'application). */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/** Gain par case de fréquence : pente (chaleur), nasalité, coupe-bas, coupe-haut. */
function binGains(p, n, sr) {
  const half = n / 2;
  const g = new Float64Array(half + 1);
  for (let k = 0; k <= half; k++) {
    const f = Math.max(1, (k * sr) / n);
    let db = 0;
    // Chaleur : ±4 dB par octave autour de 1 kHz, bornée à ±15 dB.
    if (p.warmth) db += Math.max(-15, Math.min(15, -p.warmth * 4 * Math.log2(f / 1000)));
    // Nasal : bosse vers 1,2 kHz, creux vers 300 Hz.
    if (p.nasal) {
      const o1 = Math.log2(f / 1200);
      const o2 = Math.log2(f / 300);
      db += p.nasal * (10 * Math.exp(-(o1 * o1) / 0.18) - 8 * Math.exp(-(o2 * o2) / 0.5));
    }
    let gain = 10 ** (db / 20);
    // Filtres raides (24 dB/octave)
    if (p.lowCut > 0) gain *= 1 / Math.sqrt(1 + (p.lowCut / f) ** 8);
    if (p.highCut > 0) gain *= 1 / Math.sqrt(1 + (f / p.highCut) ** 8);
    g[k] = gain;
  }
  return g;
}

/** Traite un canal dans le domaine des fréquences. */
function spectralChannel(input, sr, p, seed, onFrame) {
  const N = sr >= 32000 ? 2048 : 1024;
  const half = N / 2;
  const osamp = 8;
  const hopA = N / osamp;
  const tempo = Math.max(0.25, Math.min(4, p.tempo));
  const hopS = Math.max(1, Math.round(hopA / tempo));
  const pitch = 2 ** (p.pitch / 12);
  const formant = 2 ** (p.formant / 12);
  const useEnv = p.pitch !== 0 || p.formant !== 0 || p.breath > 0;
  const lifter = Math.max(8, Math.round(sr / 900)); // coefficients cepstraux gardés
  const fft = FFT.of(N);
  const gains = binGains(p, N, sr);
  const random = rng(seed);

  // Fenêtre de Hann
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((TWO_PI * i) / N);

  const inLen = input.length;
  const outLen = Math.max(1, Math.round(inLen / tempo));
  const frames = Math.ceil((inLen + N) / hopA);
  const out = new Float64Array(outLen + N * 2);
  const norm = new Float64Array(outLen + N * 2);

  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const cre = new Float64Array(N);
  const cim = new Float64Array(N);
  const mag = new Float64Array(half + 1);
  const freq = new Float64Array(half + 1);
  const env = new Float64Array(half + 1);
  const outMag = new Float64Array(half + 1);
  const outFreq = new Float64Array(half + 1);
  const lastPhase = new Float64Array(half + 1);
  const sumPhase = new Float64Array(half + 1);
  const expected = (TWO_PI * hopA) / N;

  const envAt = (bin) => {
    if (bin <= 0) return env[0];
    if (bin >= half) return env[half];
    const i = Math.floor(bin);
    const t = bin - i;
    return env[i] * (1 - t) + env[i + 1] * t;
  };

  for (let t = 0; t < frames; t++) {
    // Analyse : tranche centrée en t*hopA (on part de -N/2).
    const start = t * hopA - half;
    for (let i = 0; i < N; i++) {
      const j = start + i;
      re[i] = j >= 0 && j < inLen ? input[j] * win[i] : 0;
      im[i] = 0;
    }
    fft.transform(re, im);

    for (let k = 0; k <= half; k++) {
      const m = Math.sqrt(re[k] * re[k] + im[k] * im[k]);
      const ph = Math.atan2(im[k], re[k]);
      const d = wrap(ph - lastPhase[k] - k * expected);
      lastPhase[k] = ph;
      mag[k] = m;
      freq[k] = k + d / expected; // fréquence réelle, en cases
    }

    if (useEnv) {
      // Enveloppe par cepstre : log du spectre → IFFT → on garde les premiers coefficients → FFT.
      for (let k = 0; k <= half; k++) {
        cre[k] = Math.log(mag[k] + 1e-9);
        cim[k] = 0;
        if (k > 0 && k < half) {
          cre[N - k] = cre[k];
          cim[N - k] = 0;
        }
      }
      fft.transform(cre, cim, true);
      for (let i = lifter; i <= N - lifter; i++) {
        cre[i] = 0;
        cim[i] = 0;
      }
      cre[lifter - 1] *= 0.5;
      cre[N - lifter + 1] *= 0.5;
      fft.transform(cre, cim);
      for (let k = 0; k <= half; k++) env[k] = Math.exp(cre[k]);

      // Déplacement de l'excitation (hauteur), puis ré-application de l'enveloppe décalée (formants).
      outMag.fill(0);
      outFreq.fill(0);
      for (let k = 0; k <= half; k++) {
        const j = Math.round(k * pitch);
        if (j > half) break;
        outMag[j] += mag[k] / env[k];
        outFreq[j] = freq[k] * pitch;
      }
      let excMean = 0;
      for (let k = 0; k <= half; k++) excMean += mag[k] / env[k];
      excMean /= half + 1;
      for (let j = 0; j <= half; j++) {
        const e = envAt(j / formant);
        outMag[j] *= e;
        env[j] = e * excMean; // réutilisé pour le souffle
      }
    } else {
      outMag.set(mag);
      outFreq.set(freq);
    }

    // Synthèse
    const b = Math.min(1, Math.max(0, p.breath));
    for (let j = 0; j <= half; j++) {
      sumPhase[j] += (TWO_PI * hopS * outFreq[j]) / N;
      const ph = p.robot ? 0 : sumPhase[j];
      let r = (1 - b) * outMag[j] * Math.cos(ph);
      let i = (1 - b) * outMag[j] * Math.sin(ph);
      if (b > 0) {
        const rp = random() * TWO_PI;
        r += b * env[j] * Math.cos(rp);
        i += b * env[j] * Math.sin(rp);
      }
      re[j] = r * gains[j];
      im[j] = i * gains[j];
    }
    im[0] = 0;
    im[half] = 0;
    for (let j = 1; j < half; j++) {
      re[N - j] = re[j];
      im[N - j] = -im[j];
    }
    fft.transform(re, im, true);

    const outStart = t * hopS; // position (décalée de N/2) dans out
    for (let i = 0; i < N; i++) {
      const w = win[i];
      out[outStart + i] += re[i] * w;
      norm[outStart + i] += w * w;
    }
    if (onFrame && (t & 63) === 0) onFrame(t / frames);
  }

  const result = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const n = norm[i + half];
    result[i] = n > 1e-6 ? out[i + half] / Math.max(n, 0.1) : 0;
  }
  return result;
}

/** Effets dans le domaine temporel : grain, saturation, modulation en anneau. */
function timeEffects(data, sr, p, seed) {
  const random = rng(seed + 7);
  const g = Math.min(1, Math.max(0, p.grain));
  const drive = Math.min(1, Math.max(0, p.drive)) + g * 0.35;
  const k = 1 + drive * 8;
  const norm = Math.tanh(k);
  // Modulation d'amplitude aléatoire lissée, vers 30 à 70 Hz : la sensation de voix rauque.
  let m = 0;
  let target = 0;
  const changeEvery = Math.max(1, Math.round(sr / 55));
  const smooth = 1 - Math.exp(-1 / (sr / 300));
  const ringW = (TWO_PI * p.ring) / sr;
  for (let i = 0; i < data.length; i++) {
    let x = data[i];
    if (g > 0) {
      if (i % changeEvery === 0) target = random() * 2 - 1;
      m += (target - m) * smooth;
      x *= 1 + g * 0.9 * m;
    }
    if (drive > 0) x = Math.tanh(x * k) / norm;
    if (p.ring > 0) x = x * (1 - p.ringMix) + x * Math.sin(ringW * i) * p.ringMix * 2;
    data[i] = x;
  }
}

/** La transformation touche-t-elle la hauteur ou le corps de la voix ? */
function wantsPsola(p) {
  return p.pitch !== 0 || p.formant !== 0 || p.robot || p.grain > 0;
}

/**
 * Transforme un seul canal (utilisé par les workers, un par canal).
 * mono : mélange de tous les canaux, pour que l'analyse de la voix soit la même partout.
 */
export function processVoiceChannel(input, sr, params, channelIndex = 0, onprogress, mono = input) {
  const p = { ...DEFAULT_VOICE, ...params };
  let data;
  let grainDone = false;
  if (wantsPsola(p)) {
    // Voix parlée ou chantée : PSOLA, bien plus naturel. Musique (peu de passages
    // périodiques) : on garde le vocodeur de phase.
    const analysis = analyzePitch(mono, sr);
    if (analysis.voicedRatio >= 0.3) {
      const report = onprogress && ((f) => onprogress(f * 0.6));
      data = psolaChannel(input, sr, analysis, {
        pitch: 2 ** (p.pitch / 12),
        formant: 2 ** (p.formant / 12),
        tempo: p.tempo,
        robot: p.robot ? 110 * 2 ** (p.pitch / 12) : 0,
        grain: p.grain,
        seed: 4321,
      }, report);
      grainDone = true;
      const color = { ...p, pitch: 0, formant: 0, tempo: 1, robot: false };
      if (needsSpectral(color)) {
        data = spectralChannel(data, sr, color, 1234 + channelIndex, onprogress && ((f) => onprogress(0.6 + f * 0.4)));
      }
    }
  }
  if (!data) data = needsSpectral(p) ? spectralChannel(input, sr, p, 1234 + channelIndex, onprogress) : Float32Array.from(input);
  const q = grainDone ? { ...p, grain: 0 } : p;
  if (q.grain > 0 || q.drive > 0 || q.ring > 0) timeEffects(data, sr, q, 99 + channelIndex);
  return data;
}

/** Ajuste le niveau de sortie (identique sur tous les canaux) : garde le niveau d'origine, évite la saturation. */
export function finishLevels(inputs, outputs, params) {
  const p = { ...DEFAULT_VOICE, ...params };
  let peakIn = 0;
  for (const ch of inputs) for (let i = 0; i < ch.length; i++) peakIn = Math.max(peakIn, Math.abs(ch[i]));
  let peakOut = 0;
  for (const ch of outputs) for (let i = 0; i < ch.length; i++) peakOut = Math.max(peakOut, Math.abs(ch[i]));
  if (peakOut === 0) return outputs;
  const colored = p.lowCut || p.highCut || p.warmth || p.nasal || p.grain > 0 || p.drive > 0 || p.ring > 0;
  const target = Math.min(0.99, Math.max(peakIn, 0.05));
  const scale = colored ? target / peakOut : Math.min(1, 0.99 / peakOut);
  if (scale !== 1) for (const ch of outputs) for (let i = 0; i < ch.length; i++) ch[i] *= scale;
  return outputs;
}

/**
 * Transforme des canaux audio (Float32Array[]) dans le fil courant. Renvoie de nouveaux canaux.
 * onprogress reçoit une valeur entre 0 et 1.
 */
export function processVoice(channels, sr, params, onprogress) {
  const mono = monoMix(channels);
  const out = channels.map((ch, c) =>
    processVoiceChannel(ch, sr, params, c, (f) => onprogress && onprogress((c + f) / channels.length), mono));
  return finishLevels(channels, out, params);
}

/** Mélange mono de plusieurs canaux. */
export function monoMix(channels) {
  if (channels.length === 1) return channels[0];
  const n = channels[0].length;
  const out = new Float32Array(n);
  for (const ch of channels) for (let i = 0; i < n; i++) out[i] += ch[i] / channels.length;
  return out;
}
