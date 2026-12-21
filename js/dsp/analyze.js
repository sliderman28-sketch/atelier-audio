// Analyse d'un morceau : tempo, tonalité, structure (sections), voix, caractère du son.
// Tout est calculé sur l'appareil, à partir du mélange mono.

import { FFT } from './fft.js';
import { analyzePitch } from './psola.js';

const NOTE_NAMES = ['C', 'C#', 'D', 'Eb', 'E', 'F', 'F#', 'G', 'Ab', 'A', 'Bb', 'B'];
const NOTE_NAMES_FR = ['Do', 'Do#', 'Ré', 'Mib', 'Mi', 'Fa', 'Fa#', 'Sol', 'Lab', 'La', 'Sib', 'Si'];
// Profils de Krumhansl-Kessler (importance de chaque degré dans une tonalité).
const MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];

const clamp01 = (v) => Math.max(0, Math.min(1, v));

function corr(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) {
    num += (a[i] - ma) * (b[i] - mb);
    da += (a[i] - ma) ** 2;
    db += (b[i] - mb) ** 2;
  }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

function cosine(a, b) {
  let s = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { s += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return na && nb ? s / Math.sqrt(na * nb) : 0;
}

function percentile(values, p) {
  const v = Float32Array.from(values).sort();
  if (!v.length) return 0;
  return v[Math.min(v.length - 1, Math.max(0, Math.round(p * (v.length - 1))))];
}

/** Filtre passe-haut puis passe-bas du 2e ordre (bande de la voix). */
function bandpass(x, sr, lo, hi) {
  const y = new Float32Array(x.length);
  const biq = (f, type) => {
    const w = (2 * Math.PI * f) / sr;
    const al = Math.sin(w) / Math.SQRT2;
    const c = Math.cos(w);
    const a0 = 1 + al;
    return type === 'hp'
      ? [(1 + c) / 2 / a0, -(1 + c) / a0, (1 + c) / 2 / a0, (-2 * c) / a0, (1 - al) / a0]
      : [(1 - c) / 2 / a0, (1 - c) / a0, (1 - c) / 2 / a0, (-2 * c) / a0, (1 - al) / a0];
  };
  y.set(x);
  for (const [b0, b1, b2, a1, a2] of [biq(lo, 'hp'), biq(hi, 'lp')]) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < y.length; i++) {
      const v = y[i];
      const o = b0 * v + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = v; y2 = y1; y1 = o;
      y[i] = o;
    }
  }
  return y;
}

/**
 * Analyse complète. mono : Float32Array, sr : fréquence d'échantillonnage.
 * onprogress(0..1) facultatif.
 */
export function analyzeMusic(mono, sr, onprogress = () => {}) {
  const duration = mono.length / sr;
  // Sous-échantillonnage par 2 (moyenne) : assez précis et deux fois plus rapide.
  const D = sr >= 32000 ? 2 : 1;
  const fs = sr / D;
  const len = Math.floor(mono.length / D);
  const x = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    let s = 0;
    for (let j = 0; j < D; j++) s += mono[i * D + j];
    x[i] = s / D;
  }

  // ---------- Spectre image par image ----------
  const N = 1024;
  const HOP = 256;
  const half = N / 2;
  const fps = fs / HOP;
  const frames = Math.max(1, Math.floor((len - N) / HOP) + 1);
  const fft = FFT.of(N);
  const win = new Float64Array(N);
  for (let i = 0; i < N; i++) win[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N);
  const re = new Float64Array(N);
  const im = new Float64Array(N);
  const prevLog = new Float64Array(half + 1);
  const onset = new Float32Array(frames);
  const rms = new Float32Array(frames);

  // Bandes logarithmiques de 40 Hz à 10 kHz (forme du spectre = timbre).
  const NB = 20;
  const bandOf = new Int16Array(half + 1).fill(-1);
  for (let k = 1; k <= half; k++) {
    const f = (k * fs) / N;
    if (f < 40 || f > 10000) continue;
    bandOf[k] = Math.min(NB - 1, Math.floor((Math.log(f / 40) / Math.log(10000 / 40)) * NB));
  }
  const bands = new Float32Array(frames * NB);
  const kLow = Math.round((120 * N) / fs);
  const kF1 = Math.round((1000 * N) / fs);
  const kF2 = Math.round((5000 * N) / fs);
  let eTotal = 0, eLow = 0, centroidW = 0, flatW = 0, flatE = 0;

  // Chroma (notes), avec une FFT plus longue pour séparer les notes graves.
  const NC = 4096;
  const fftC = FFT.of(NC);
  const winC = new Float64Array(NC);
  for (let i = 0; i < NC; i++) winC[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / NC);
  const reC = new Float64Array(NC);
  const imC = new Float64Array(NC);
  const pcOf = new Int8Array(NC / 2).fill(-1);
  for (let k = 1; k < NC / 2; k++) {
    const f = (k * fs) / NC;
    if (f < 55 || f > 4000) continue;
    const midi = 69 + 12 * Math.log2(f / 440);
    pcOf[k] = ((Math.round(midi) % 12) + 12) % 12;
  }
  const CHROMA_EVERY = 8; // une mesure de chroma toutes les 8 images (~93 ms)
  const chromaCount = Math.ceil(frames / CHROMA_EVERY);
  const chroma = new Float32Array(chromaCount * 12);
  const keyAcc = new Float64Array(12);
  const bassAcc = new Float64Array(12); // notes de la basse (55–220 Hz) : souvent la tonique

  for (let t = 0; t < frames; t++) {
    const start = t * HOP;
    let e = 0;
    for (let i = 0; i < N; i++) {
      const v = x[start + i];
      e += v * v;
      re[i] = v * win[i];
      im[i] = 0;
    }
    rms[t] = Math.sqrt(e / N);
    fft.transform(re, im);
    let flux = 0, frameE = 0, cw = 0, logSum = 0, linSum = 0;
    const bOff = t * NB;
    for (let k = 1; k <= half; k++) {
      const p = re[k] * re[k] + im[k] * im[k];
      const lg = Math.log(1 + 1000 * Math.sqrt(p));
      const dlt = lg - prevLog[k];
      if (dlt > 0) flux += dlt;
      prevLog[k] = lg;
      frameE += p;
      cw += p * k;
      if (k < kLow) eLow += p;
      const b = bandOf[k];
      if (b >= 0) bands[bOff + b] += p;
      if (k >= kF1 && k <= kF2) {
        logSum += Math.log(p + 1e-12);
        linSum += p;
      }
    }
    onset[t] = flux;
    eTotal += frameE;
    centroidW += cw;
    if (linSum > 0) {
      const cnt = kF2 - kF1 + 1;
      const flat = Math.exp(logSum / cnt) / (linSum / cnt);
      flatW += flat * frameE;
      flatE += frameE;
    }
    for (let b = 0; b < NB; b++) bands[bOff + b] = 10 * Math.log10(bands[bOff + b] + 1e-10);

    if (t % CHROMA_EVERY === 0) {
      const c = t / CHROMA_EVERY;
      const s0 = start + half - NC / 2;
      for (let i = 0; i < NC; i++) {
        const j = s0 + i;
        reC[i] = j >= 0 && j < len ? x[j] * winC[i] : 0;
        imC[i] = 0;
      }
      fftC.transform(reC, imC);
      for (let k = 1; k < NC / 2; k++) {
        const pc = pcOf[k];
        if (pc < 0) continue;
        const m = Math.sqrt(reC[k] * reC[k] + imC[k] * imC[k]);
        if (k * fs < 220 * NC) bassAcc[pc] += m;
        else chroma[c * 12 + pc] += m;
      }
      for (let p = 0; p < 12; p++) keyAcc[p] += chroma[c * 12 + p];
    }
    if ((t & 511) === 0) onprogress(0.5 * (t / frames));
  }

  // ---------- Tempo ----------
  // Enveloppe d'attaques : on retire la moyenne locale pour ne garder que les pics.
  const env = new Float32Array(frames);
  {
    const w = Math.max(1, Math.round(fps * 0.25));
    let acc = 0;
    const pre = new Float64Array(frames + 1);
    for (let i = 0; i < frames; i++) pre[i + 1] = pre[i] + onset[i];
    for (let i = 0; i < frames; i++) {
      const a = Math.max(0, i - w), b = Math.min(frames, i + w + 1);
      acc = (pre[b] - pre[a]) / (b - a);
      env[i] = Math.max(0, onset[i] - acc);
    }
  }
  const lagMin = Math.max(2, Math.floor((fps * 60) / 200));
  const lagMax = Math.min(frames - 1, Math.ceil((fps * 60) / 55));
  const acf = new Float64Array(lagMax * 4 + 2);
  const acfAt = (L) => {
    if (L >= frames) return 0;
    if (acf[L]) return acf[L];
    let s = 0;
    for (let i = 0; i + L < frames; i++) s += env[i] * env[i + L];
    acf[L] = s / (frames - L) + 1e-12;
    return acf[L];
  };
  let bestL = 0, bestScore = -1, meanAcf = 0, cntAcf = 0;
  for (let L = lagMin; L <= lagMax; L++) {
    const bpm = (60 * fps) / L;
    const wgt = Math.exp(-0.5 * (Math.log2(bpm / 120) / 0.9) ** 2);
    const a = acfAt(L);
    meanAcf += a;
    cntAcf++;
    const score = (a + 0.5 * acfAt(2 * L) + 0.25 * acfAt(4 * L)) * wgt;
    if (score > bestScore) { bestScore = score; bestL = L; }
  }
  meanAcf /= Math.max(1, cntAcf);
  let period = bestL;
  if (bestL > lagMin && bestL < lagMax) {
    const a = acfAt(bestL - 1), b = acfAt(bestL), c = acfAt(bestL + 1);
    const den = a - 2 * b + c;
    if (den < 0) period = bestL + Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den));
  }
  // Affinage sur toute la durée : on cherche la période dont le peigne colle le mieux aux attaques.
  const combAt = (P, phase) => {
    let s = 0, n = 0;
    for (let p = phase; p < frames; p += P) { s += env[Math.round(p)] || 0; n++; }
    return n ? s / n : 0;
  };
  let bestP = period, bestPhase = 0, bestComb = -1;
  for (let dP = -0.3; dP <= 0.3001; dP += 0.02) {
    const P = period * (1 + dP / 10);
    for (let ph = 0; ph < P; ph += 1) {
      const c = combAt(P, ph);
      if (c > bestComb) { bestComb = c; bestP = P; bestPhase = ph; }
    }
  }
  let bpm = (60 * fps) / bestP;
  if (Math.abs(bpm - Math.round(bpm)) < 0.35) bpm = Math.round(bpm);
  else bpm = Math.round(bpm * 10) / 10;
  const beatStrength = acfAt(bestL) / (meanAcf || 1);
  // Premier temps fort : parmi les 4 décalages possibles, celui dont les temps portent le plus de graves.
  let bestDown = 0, bestDownE = -1;
  for (let o = 0; o < 4; o++) {
    let s = 0;
    for (let p = bestPhase + o * bestP; p < frames; p += 4 * bestP) {
      const f = Math.round(p);
      if (f < frames) s += bands[f * NB] + bands[f * NB + 1] + 0.5 * env[f];
    }
    if (s > bestDownE) { bestDownE = s; bestDown = o; }
  }
  const firstDownbeat = (bestPhase + bestDown * bestP) / fps;
  onprogress(0.55);

  // ---------- Tonalité ----------
  let bestKey = { score: -2, tonic: 0, mode: 'minor' };
  let second = -2;
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const [mode, prof] of [['major', MAJOR], ['minor', MINOR]]) {
      const rot = prof.map((_, i) => prof[(i - tonic + 12) % 12]);
      const sc = corr(keyAcc, rot);
      if (sc > bestKey.score) { second = bestKey.score; bestKey = { score: sc, tonic, mode }; }
      else if (sc > second) second = sc;
    }
  }
  {
    // Majeur ou mineur relatif (mêmes notes) : on départage par la note la plus présente à la basse.
    const rel = bestKey.mode === 'major' ? (bestKey.tonic + 9) % 12 : (bestKey.tonic + 3) % 12;
    if (bassAcc[rel] > bassAcc[bestKey.tonic] * 1.15) {
      bestKey = { score: bestKey.score, tonic: rel, mode: bestKey.mode === 'major' ? 'minor' : 'major' };
    }
  }
  const key = {
    tonic: bestKey.tonic,
    mode: bestKey.mode,
    name: `${NOTE_NAMES[bestKey.tonic]} ${bestKey.mode}`,
    nameFr: `${NOTE_NAMES_FR[bestKey.tonic]} ${bestKey.mode === 'major' ? 'majeur' : 'mineur'}`,
    confidence: clamp01((bestKey.score - second) * 8 + bestKey.score * 0.5),
  };

  // ---------- Voix ----------
  // Bande de la voix : on retire franchement basse et grosse caisse (filtre appliqué deux fois).
  const vocalBand = bandpass(bandpass(x, fs, 200, 3200), fs, 200, 3200);
  const pa = analyzePitch(vocalBand, fs, { strict: 0.12, loose: 0.2, marks: false });
  const pf = pa.f0;
  const pSec = pa.frameSeconds;
  const moving = new Uint8Array(pf.length);
  const vocalF0 = [];
  const vocalRuns = [];
  // Une voix forme des traits de hauteur continus d'au moins ~100 ms, qui bougent sans cesse
  // un peu (glissés, vibrato) ; une note d'instrument reste fixe, et les fausses détections
  // sur la batterie sont trop courtes ou sautent dans tous les sens.
  const minRun = Math.max(4, Math.round(0.1 / pSec));
  let i0 = 0;
  while (i0 < pf.length) {
    if (!pf[i0] || pf[i0] < 90 || pf[i0] > 1100) { i0++; continue; }
    let i1 = i0 + 1;
    while (i1 < pf.length && pf[i1] && Math.abs(1200 * Math.log2(pf[i1] / pf[i1 - 1])) < 90) i1++;
    const run = i1 - i0;
    if (run >= minRun) {
      // Écarts d'une image à l'autre (en cents). Mouvement de voix : écarts qui se suivent
      // (r1 positif) sur une plage notable. Bruit d'estimation : zigzag (r1 négatif).
      let num = 0, den = 0, lo = Infinity, hi = -Infinity, prev = 0;
      for (let i = i0 + 1; i < i1; i++) {
        const d = 1200 * Math.log2(pf[i] / pf[i - 1]);
        num += d * prev;
        den += d * d;
        prev = d;
      }
      // contour lissé (moyenne sur 3 images) pour la plage
      for (let i = i0 + 1; i < i1 - 1; i++) {
        const c = 1200 * Math.log2((pf[i - 1] + pf[i] + pf[i + 1]) / 3 / pf[i0]);
        lo = Math.min(lo, c);
        hi = Math.max(hi, c);
      }
      const r1 = den ? num / den : 0;
      if (r1 > 0.15 && hi - lo > 12) {
        for (let i = i0; i < i1; i++) moving[i] = 1;
        vocalRuns.push([i0, i1]);
        const seg = Array.from(pf.subarray(i0, i1)).sort((a, b) => a - b);
        for (let k = 0; k < run; k += 2) vocalF0.push(seg[seg.length >> 1]);
      }
    }
    i0 = i1;
  }
  onprogress(0.75);

  // ---------- Blocs (mesures) et structure ----------
  const beatSec = 60 / bpm;
  const rhythmic = beatStrength > 1.25 && bpm >= 60 && bpm <= 200;
  const blockSec = rhythmic ? beatSec * 4 * (bpm > 150 ? 2 : 1) : 2;
  const origin = rhythmic ? firstDownbeat % blockSec : 0;
  const blocks = [];
  for (let s = origin > 0.05 ? origin - blockSec : 0; s < duration - 0.05; s += blockSec) {
    blocks.push({ start: Math.max(0, s), end: Math.min(duration, s + blockSec) });
  }
  const feats = [];
  for (const b of blocks) {
    const f0 = Math.max(0, Math.floor(b.start * fps));
    const f1 = Math.min(frames, Math.max(f0 + 1, Math.floor(b.end * fps)));
    const v = new Float64Array(NB + 12 + 1);
    let e = 0;
    for (let f = f0; f < f1; f++) {
      for (let k = 0; k < NB; k++) v[k] += bands[f * NB + k];
      e += rms[f] * rms[f];
    }
    const cnt = f1 - f0;
    let mean = 0;
    for (let k = 0; k < NB; k++) { v[k] /= cnt; mean += v[k]; }
    mean /= NB;
    for (let k = 0; k < NB; k++) v[k] -= mean; // forme du spectre, sans le volume
    const c0 = Math.floor(f0 / CHROMA_EVERY), c1 = Math.max(c0 + 1, Math.floor(f1 / CHROMA_EVERY));
    let cmax = 1e-9;
    for (let c = c0; c < c1 && c < chromaCount; c++) for (let p = 0; p < 12; p++) v[NB + p] += chroma[c * 12 + p];
    for (let p = 0; p < 12; p++) cmax = Math.max(cmax, v[NB + p]);
    for (let p = 0; p < 12; p++) v[NB + p] /= cmax;
    b.db = 10 * Math.log10(e / cnt + 1e-12);
    v[NB + 12] = b.db;
    // Part des images « voix » dans le bloc
    const p0 = Math.floor(b.start / pSec), p1 = Math.max(p0 + 1, Math.floor(b.end / pSec));
    let mv = 0;
    for (let i = p0; i < p1 && i < moving.length; i++) mv += moving[i];
    b.vocal = mv / (p1 - p0);
    feats.push(v);
  }
  const nb = blocks.length;
  const maxDb = Math.max(...blocks.map((b) => b.db));
  // Normalisation de chaque dimension sur tout le morceau (z-score), volume renforcé.
  const dim = NB + 13;
  const z = feats.map(() => new Float64Array(dim));
  for (let d = 0; d < dim; d++) {
    let m = 0, s = 0;
    for (const f of feats) m += f[d];
    m /= nb;
    for (const f of feats) s += (f[d] - m) ** 2;
    s = Math.sqrt(s / nb) || 1;
    const w = d === dim - 1 ? 3 : d >= NB ? 0.8 : 1;
    feats.forEach((f, i) => { z[i][d] = ((f[d] - m) / s) * w; });
  }
  const S = z.map((a) => z.map((b) => cosine(a, b)));

  // Nouveauté : un noyau en damier glisse le long de la diagonale ; un pic = un changement de section.
  const K = Math.min(4, Math.max(1, Math.floor(nb / 4)));
  const novelty = new Float64Array(nb);
  for (let i = 1; i < nb; i++) {
    let s = 0;
    for (let a = -K; a < K; a++) {
      for (let b = -K; b < K; b++) {
        const ia = i + a, ib = i + b;
        if (ia < 0 || ib < 0 || ia >= nb || ib >= nb) continue;
        const g = Math.exp(-((a + 0.5) ** 2 + (b + 0.5) ** 2) / (2 * (K * 0.6) ** 2));
        s += ((a < 0) === (b < 0) ? 1 : -1) * g * S[ia][ib];
      }
    }
    // Saut de volume : changement de section quasi certain.
    s += Math.max(0, Math.abs(blocks[i].db - blocks[i - 1].db) - 4) * 0.6;
    novelty[i] = s;
  }
  const nv = [...novelty].slice(1);
  const nMean = nv.reduce((a, b) => a + b, 0) / Math.max(1, nv.length);
  const nStd = Math.sqrt(nv.reduce((a, b) => a + (b - nMean) ** 2, 0) / Math.max(1, nv.length)) || 1;
  const minLen = rhythmic ? 4 : 4; // blocs
  const cands = [];
  for (let i = 1; i < nb; i++) {
    let isMax = true;
    for (let j = Math.max(1, i - 2); j <= Math.min(nb - 1, i + 2); j++) if (novelty[j] > novelty[i]) isMax = false;
    if (isMax && novelty[i] > nMean + 0.4 * nStd) cands.push(i);
  }
  // Les plus forts d'abord, en respectant une longueur minimale de section.
  cands.sort((a, b) => novelty[b] - novelty[a]);
  const bounds = [0, nb];
  for (const c of cands) {
    if (bounds.every((b) => Math.abs(b - c) >= minLen)) bounds.push(c);
  }
  bounds.sort((a, b) => a - b);
  // Les sections durent presque toujours un multiple de 4 mesures : on recale d'une mesure
  // une limite si la nouveauté y est presque aussi forte.
  if (rhythmic) {
    for (let k = 1; k < bounds.length - 1; k++) {
      const len = bounds[k] - bounds[k - 1];
      if (len % 4 === 0) continue;
      for (const d of [-1, 1]) {
        const c = bounds[k] + d;
        if ((c - bounds[k - 1]) % 4 === 0 && c > bounds[k - 1] && c < bounds[k + 1] && novelty[c] >= 0.5 * novelty[bounds[k]]) {
          bounds[k] = c;
          break;
        }
      }
    }
  }

  const sections = [];
  for (let s = 0; s < bounds.length - 1; s++) {
    const i0 = bounds[s], i1 = bounds[s + 1];
    const vec = new Float64Array(dim);
    let db = 0, vocal = 0;
    for (let i = i0; i < i1; i++) {
      for (let d = 0; d < dim; d++) vec[d] += z[i][d];
      db += blocks[i].db;
      vocal += blocks[i].vocal;
    }
    const n = i1 - i0;
    sections.push({
      start: blocks[i0].start,
      end: blocks[i1 - 1].end,
      bars: rhythmic ? Math.round(((blocks[i1 - 1].end - blocks[i0].start) / (beatSec * 4))) : 0,
      blocks: [i0, i1],
      vec,
      db: db / n,
      level: db / n - maxDb, // dB sous la section la plus forte
      vocal: vocal / n,
      trend: n > 1 ? blocks[i1 - 1].db - blocks[i0].db : 0,
    });
  }
  // Ressemblance entre sections : moyenne des similarités des blocs alignés (on essaie plusieurs décalages).
  const segSim = (A, B) => {
    const la = A.blocks[1] - A.blocks[0], lb = B.blocks[1] - B.blocks[0];
    const L = Math.min(la, lb);
    let best = -1;
    for (let oa = 0; oa <= la - L; oa += Math.max(1, Math.floor((la - L) / 3) || 1)) {
      for (let ob = 0; ob <= lb - L; ob += Math.max(1, Math.floor((lb - L) / 3) || 1)) {
        let s = 0;
        for (let i = 0; i < L; i++) s += S[A.blocks[0] + oa + i][B.blocks[0] + ob + i];
        best = Math.max(best, s / L);
      }
    }
    return 0.5 * best + 0.5 * cosine(A.vec, B.vec);
  };
  // Regroupement : deux sections assez proches reçoivent la même lettre (A, B, C…).
  let nextGroup = 0;
  for (let i = 0; i < sections.length; i++) {
    let bestG = -1, bestS = 0.55;
    for (let j = 0; j < i; j++) {
      const sim = segSim(sections[i], sections[j]);
      if (sim > bestS) { bestS = sim; bestG = sections[j].group; }
    }
    sections[i].group = bestG >= 0 ? bestG : nextGroup++;
  }
  onprogress(0.9);

  // ---------- Caractère global ----------
  const vocalShare = blocks.filter((b) => b.vocal > 0.1).length / Math.max(1, nb);
  const hasVocals = vocalShare > 0.2;
  vocalF0.sort((a, b) => a - b);
  const medF0 = vocalF0.length ? vocalF0[vocalF0.length >> 1] : 0;
  let gender = null;
  if (hasVocals && medF0) gender = medF0 < 172 ? 'male' : 'female';
  const centroid = eTotal ? ((centroidW / eTotal) * fs) / N : 0;
  const lowRatio = eTotal ? eLow / eTotal : 0;
  const flatness = flatE ? flatW / flatE : 0;
  const loud = blocks.map((b) => b.db);
  const lra = percentile(loud, 0.95) - percentile(loud, 0.1);
  const features = {
    perc: clamp01((beatStrength - 1) / 1.6),
    vocal: clamp01(vocalShare),
    bright: clamp01((centroid - 700) / 2800),
    bass: clamp01(lowRatio / 0.45),
    dist: clamp01((flatness - 0.04) / 0.25),
    dyn: clamp01((lra - 3) / 12),
    centroid,
    lowRatio,
    flatness,
    lra,
  };

  const result = {
    duration,
    bpm,
    rhythmic,
    beatStrength,
    firstDownbeat,
    key,
    vocals: {
      present: hasVocals,
      share: vocalShare,
      gender,
      medianF0: medF0,
      portrait: hasVocals ? voicePortrait({ pf, aper: pa.aper, runs: vocalRuns, pSec, gender, bands, NB, fps, frames }) : null,
    },
    features,
    sections: sections.map(({ vec, blocks: _b, ...s }) => s),
  };
  result.sections = labelSections(result);
  result.fadeOut = sections.length > 1 && sections[sections.length - 1].trend < -8;
  onprogress(1);
  return result;
}

/** Nomme les sections (Intro, Couplet, Refrain, Drop…) d'après leurs répétitions, leur volume et la voix. */
export function labelSections(a) {
  const secs = a.sections.map((s) => ({ ...s }));
  const n = secs.length;
  if (!n) return secs;
  const vocalSong = a.vocals.present;
  const electronic = !vocalSong && a.features.perc > 0.35;
  const groups = new Map();
  for (const s of secs) {
    if (!groups.has(s.group)) groups.set(s.group, []);
    groups.get(s.group).push(s);
  }
  const loudness = (list) => list.reduce((t, s) => t + s.level, 0) / list.length;
  // Refrain (ou drop) : le groupe répété le plus fort.
  let chorusG = null, best = -Infinity;
  for (const [g, list] of groups) {
    const score = loudness(list) + (list.length > 1 ? 4 + list.length : 0);
    if (score > best) { best = score; chorusG = g; }
  }
  // Couplet : un autre groupe répété, plutôt moins fort.
  let verseG = null;
  best = -Infinity;
  for (const [g, list] of groups) {
    if (g === chorusG || list.length < 2) continue;
    const score = list.length * 2 - Math.abs(loudness(list) - loudness(groups.get(chorusG)) + 3);
    if (score > best) { best = score; verseG = g; }
  }
  const chorusLevel = loudness(groups.get(chorusG));
  for (let i = 0; i < n; i++) {
    const s = secs[i];
    if (s.group === chorusG) s.label = electronic ? 'Drop' : 'Chorus';
    else if (s.group === verseG) s.label = electronic ? 'Break' : 'Verse';
  }
  // Début et fin
  if (n > 1 && secs[0].group !== chorusG && (secs[0].level < chorusLevel - 2 || secs[0].vocal < 0.1 || !secs[0].label)) secs[0].label = 'Intro';
  const last = secs[n - 1];
  if (n > 2 && last.group !== chorusG && !(last.group === verseG && last.level > chorusLevel - 2)) last.label = 'Outro';
  // Sections restantes
  for (let i = 0; i < n; i++) {
    const s = secs[i];
    if (s.label) continue;
    const next = secs[i + 1];
    const beforeChorus = next && (next.label === 'Chorus' || next.label === 'Drop');
    if (beforeChorus && (s.trend > 2 || s.end - s.start < 20)) s.label = electronic || s.vocal < 0.1 ? 'Build-Up' : 'Pre-Chorus';
    else if (s.level < chorusLevel - 6) s.label = electronic ? 'Breakdown' : vocalSong ? 'Bridge' : 'Breakdown';
    else if (vocalSong && s.vocal < 0.06) s.label = 'Instrumental';
    else if (i > n / 2) s.label = vocalSong ? 'Bridge' : 'Interlude';
    else s.label = vocalSong ? 'Verse' : 'Instrumental';
  }
  // Dans un morceau chanté, un couplet sans voix est plutôt un passage instrumental.
  if (vocalSong) for (const s of secs) if (s.label === 'Verse' && s.vocal < 0.04) s.label = 'Instrumental';
  // Sections instrumentales repérées dans le morceau chanté
  const instrumentalLabels = ['Intro', 'Outro', 'Build-Up', 'Drop', 'Breakdown', 'Instrumental', 'Break', 'Interlude'];
  const sungLabels = ['Verse', 'Chorus', 'Pre-Chorus', 'Bridge'];
  for (const s of secs) {
    s.sung = vocalSong && (sungLabels.includes(s.label) || (s.vocal >= 0.06 && !instrumentalLabels.includes(s.label)));
  }
  // Deux sections voisines identiques : fusion.
  const merged = [];
  for (const s of secs) {
    const prev = merged[merged.length - 1];
    if (prev && prev.label === s.label) {
      prev.end = s.end;
      prev.bars += s.bars;
      prev.level = Math.max(prev.level, s.level);
      prev.trend += s.trend;
    } else merged.push(s);
  }
  return merged;
}

// ---------- Portrait de la voix ----------

/** Tessiture d'après la hauteur moyenne de la voix. */
export function tessituraFor(gender, f0) {
  const t = TESSITURA[gender === 'male' ? 'male' : 'female'].find(([a, b]) => f0 >= a && f0 < b);
  return { id: t[2], fr: t[3], en: t[4] };
}

/** Nom de note (français) d'une fréquence, ex. 220 → « La2 ». */
export function noteName(f) {
  const NAMES = ['Do', 'Do#', 'Ré', 'Mib', 'Mi', 'Fa', 'Fa#', 'Sol', 'Lab', 'La', 'Sib', 'Si'];
  const m = Math.round(69 + 12 * Math.log2(f / 440));
  return `${NAMES[((m % 12) + 12) % 12]}${Math.floor(m / 12) - 1}`;
}

const TESSITURA = {
  male: [
    [0, 105, 'bass', 'Basse', 'deep bass voice'],
    [105, 150, 'baritone', 'Baryton', 'baritone voice'],
    [150, 1e9, 'tenor', 'Ténor', 'tenor voice'],
  ],
  female: [
    [0, 235, 'alto', 'Alto (grave)', 'low alto voice'],
    [235, 320, 'mezzo', 'Mezzo', 'mezzo-soprano voice'],
    [320, 1e9, 'soprano', 'Soprano (aiguë)', 'high soprano voice'],
  ],
};

/**
 * Décrit la voix détectée : tessiture, étendue, vibrato, grain (rauque / soufflé),
 * couleur (sombre / brillante), manière de chanter. Renvoie des descripteurs pour Suno.
 */
function voicePortrait({ pf, aper, runs, pSec, gender, bands, NB, fps, frames }) {
  const g = gender || 'female';
  const all = [];
  for (const [a, b] of runs) for (let i = a; i < b; i++) all.push(pf[i]);
  all.sort((x, y) => x - y);
  const q = (p) => all[Math.min(all.length - 1, Math.floor(p * all.length))];
  const med = q(0.5), lo = q(0.1), hi = q(0.9);
  const rangeSt = 12 * Math.log2(hi / lo);

  // Vibrato, irrégularité (grain), longueur des traits.
  let vibRuns = 0, longRuns = 0;
  const depths = [];
  let jitAcc = 0, jitN = 0, aperAcc = 0, aperN = 0;
  const lens = [];
  for (const [a, b] of runs) {
    const n = b - a;
    lens.push(n * pSec);
    const c = new Float64Array(n);
    for (let i = 0; i < n; i++) c[i] = 1200 * Math.log2(pf[a + i] / med);
    for (let i = 0; i < n; i++) { aperAcc += aper[a + i]; aperN++; }
    for (let i = 2; i < n; i++) {
      const d2 = c[i] - 2 * c[i - 1] + c[i - 2];
      jitAcc += d2 * d2;
      jitN++;
    }
    if (n * pSec < 0.35) continue;
    longRuns++;
    // Résidu autour d'une moyenne glissante d'environ 0,3 s : il ne reste que les oscillations.
    const w = Math.max(2, Math.round(0.15 / pSec));
    const r = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      let m = 0, k = 0;
      for (let j = Math.max(0, i - w); j <= Math.min(n - 1, i + w); j++) { m += c[j]; k++; }
      r[i] = c[i] - m / k;
    }
    let e0 = 0;
    for (let i = 0; i < n; i++) e0 += r[i] * r[i];
    if (e0 <= 0) continue;
    let best = 0;
    for (let lag = Math.round(1 / 8 / pSec); lag <= Math.round(1 / 4 / pSec); lag++) {
      let s = 0;
      for (let i = lag; i < n; i++) s += r[i] * r[i - lag];
      best = Math.max(best, s / e0);
    }
    if (best > 0.35) {
      vibRuns++;
      depths.push(2 * Math.SQRT2 * Math.sqrt(e0 / n));
    }
  }
  const jitter = jitN ? Math.sqrt(jitAcc / jitN) : 0; // cents
  const aperMean = aperN ? aperAcc / aperN : 0;
  depths.sort((x, y) => x - y);
  const vibShare = longRuns ? vibRuns / longRuns : 0;
  const vibDepth = depths.length ? depths[depths.length >> 1] : 0;
  lens.sort((x, y) => x - y);
  const medLen = lens.length ? lens[lens.length >> 1] : 0;

  // Couleur : spectre des moments chantés comparé aux moments sans voix (pour retirer la couleur du mix).
  const isVocal = new Uint8Array(frames);
  for (const [a, b] of runs) {
    for (let f = Math.floor(a * pSec * fps); f < Math.min(frames, Math.ceil(b * pSec * fps)); f++) isVocal[f] = 1;
  }
  const bandIdx = (hz) => Math.min(NB - 1, Math.max(0, Math.floor((Math.log(hz / 40) / Math.log(10000 / 40)) * NB)));
  // Pente entre deux zones du spectre (dB), sur les images avec voix (want = 1) ou sans (0).
  // Images assez fortes (on ignore les silences, qui fausseraient la comparaison).
  let maxE = -Infinity;
  const frameE = new Float32Array(frames);
  for (let f = 0; f < frames; f++) {
    let e = -Infinity;
    for (let b = 0; b < NB; b++) e = Math.max(e, bands[f * NB + b]);
    frameE[f] = e;
    if (e > maxE) maxE = e;
  }
  const slope = (want, lo, hi) => {
    let l = 0, h = 0, n = 0;
    for (let f = 0; f < frames; f++) {
      if (isVocal[f] !== want || frameE[f] < maxE - 35) continue;
      for (let b = lo[0]; b <= lo[1]; b++) l += bands[f * NB + b];
      for (let b = hi[0]; b <= hi[1]; b++) h += bands[f * NB + b];
      n++;
    }
    return n ? { v: h / n / (hi[1] - hi[0] + 1) - l / n / (lo[1] - lo[0] + 1), n } : null;
  };
  const relative = (lo, hi) => {
    const v = slope(1, lo, hi), o = slope(0, lo, hi);
    // Sans assez de passages sans voix pour comparer, on ne conclut pas.
    return v && o && o.n > 50 && v.n > 50 ? v.v - o.v : null;
  };
  // Souffle : bruit aigu (5–10 kHz) qui apparaît avec la voix. Voix seule (rien à comparer) :
  // on regarde directement la part d'aigus dans la voix.
  const breathLo = [bandIdx(300), bandIdx(3000)], breathHi = [bandIdx(5000), bandIdx(9900)];
  let breathDelta = relative(breathLo, breathHi);
  if (breathDelta == null) {
    const v = slope(1, breathLo, breathHi);
    if (v && v.n > 50) breathDelta = v.v + 33;
  }

  // ----- Traduction en mots -----
  const traits = [];
  const add = (id, text, fr, on = true) => traits.push({ id, text, fr, on });
  const tess = tessituraFor(g, med);
  add('tessitura', tess.en, tess.fr);
  if (rangeSt > 14) add('range', 'wide vocal range', 'Grande étendue');
  else if (rangeSt < 6) add('range', 'narrow, steady pitch range', 'Étendue réduite');
  if (g === 'male' && hi > 330) add('falsetto', 'falsetto high notes', 'Voix de tête dans les aigus');
  if (g === 'female' && hi > 650) add('belting', 'soaring high notes', 'Aigus puissants');

  let texture;
  // Parole ou rap (traits courts) : l'intonation bouge vite, on exige plus d'irrégularité.
  const rasped = jitter > (medLen < 0.25 ? 16 : 11.5);
  if (rasped) texture = ['raspy', 'raspy, gritty voice', 'Rauque, éraillée'];
  else if (breathDelta != null && breathDelta > 3) texture = ['breathy', 'breathy, airy voice', 'Soufflée, aérienne'];
  else if (jitter > 10.5) texture = ['husky', 'husky voice', 'Voilée'];
  else texture = ['clear', 'clear, smooth voice', 'Claire, lisse'];
  add('texture', texture[1], texture[2]);

  add('warm', 'warm, dark vocal tone', 'Timbre chaud, sombre', false);
  add('bright', 'bright, forward vocal tone', 'Timbre brillant, en avant', false);

  if (vibShare > 0.5 && vibDepth > 70) add('vibrato', 'wide vibrato', 'Vibrato large');
  else if (vibShare > 0.3) add('vibrato', 'subtle vibrato', 'Léger vibrato');
  else if (longRuns > 3) add('vibrato', 'straight tone, no vibrato', 'Sans vibrato');

  if (medLen < 0.2 && rangeSt < 9) add('delivery', 'rhythmic, rap-like delivery', 'Débit rythmé, proche du rap');
  else if (medLen < 0.2) add('delivery', 'spoken, conversational delivery', 'Débit parlé, naturel');
  else if (medLen > 0.45) add('delivery', 'sustained, melodic phrasing', 'Phrasé tenu, mélodique');
  if (texture[0] === 'breathy' && medLen > 0.3) add('mood', 'intimate, soft delivery', 'Interprétation intime', false);
  add('emotion', 'emotional delivery', 'Interprétation émouvante', false);
  add('powerful', 'powerful, belting voice', 'Voix puissante', false);
  add('autotune', 'autotuned vocals', 'Auto-tune', false);
  add('double', 'layered, double-tracked vocals', 'Voix doublées', false);

  return {
    medianF0: med,
    lowF0: lo,
    highF0: hi,
    rangeSemitones: rangeSt,
    vibratoShare: vibShare,
    vibratoDepth: vibDepth,
    jitter,
    aperiodicity: aperMean,
    breathDelta,
    phraseSeconds: medLen,
    traits,
  };
}
