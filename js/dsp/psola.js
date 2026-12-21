// Changement de hauteur et de timbre d'une voix par PSOLA
// (Pitch-Synchronous Overlap-Add).
//
// Une voix parlée est une suite d'impulsions des cordes vocales, chacune
// « colorée » par la bouche et la gorge. On repère chaque impulsion (une par
// période), on découpe un petit grain autour de chacune, puis on reconstruit :
//   - en rapprochant ou en écartant les grains, on change la HAUTEUR sans
//     toucher au timbre ;
//   - en compressant ou en étirant chaque grain, on déplace les FORMANTS
//     (le « corps » de la voix : grande ou petite personne) ;
//   - en dérangeant un peu la régularité des grains, on rend la voix rauque.
// Pour la parole, le résultat est bien plus naturel qu'un vocodeur de phase
// (pas d'effet métallique ni de résonance).

/** Générateur pseudo-aléatoire reproductible. */
function rng(seed) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 4294967296;
  };
}

/**
 * Détection de la hauteur (algorithme YIN) puis placement des repères de période.
 * Renvoie { marks, periods, voiced, voicedRatio }.
 */
export function analyzePitch(mono, sr, { strict = 0.15, loose = 0.3, marks: wantMarks = true } = {}) {
  const n = mono.length;
  // Sous-échantillonnage vers ~11 kHz (moyenne de D échantillons : filtre passe-bas grossier).
  const D = Math.max(1, Math.round(sr / 11025));
  const fs = sr / D;
  const m = Math.floor(n / D);
  const x = new Float32Array(m);
  for (let i = 0; i < m; i++) {
    let s = 0;
    for (let j = 0; j < D; j++) s += mono[i * D + j];
    x[i] = s / D;
  }
  const minLag = Math.max(2, Math.floor(fs / 700));
  const maxLag = Math.ceil(fs / 60);
  const W = maxLag;
  const hop = Math.round(fs * 0.01);
  const frames = Math.max(1, Math.ceil(m / hop));
  const f0 = new Float32Array(frames); // 0 = non voisé
  const aper = new Float32Array(frames); // apériodicité (0 = son parfaitement périodique)
  const rms = new Float32Array(frames);
  const d = new Float64Array(maxLag + 2);
  let maxRms = 0;

  for (let f = 0; f < frames; f++) {
    const start = f * hop - (W >> 1);
    let e = 0;
    for (let i = 0; i < W; i++) {
      const j = start + i;
      const v = j >= 0 && j < m ? x[j] : 0;
      e += v * v;
    }
    rms[f] = Math.sqrt(e / W);
    if (rms[f] > maxRms) maxRms = rms[f];
    if (start < 0 || start + W + maxLag + 1 >= m) continue;
    // Fonction de différence et sa version normalisée (YIN).
    let cum = 0;
    d[0] = 1;
    let best = -1;
    for (let tau = 1; tau <= maxLag + 1; tau++) {
      let s = 0;
      for (let i = 0; i < W; i++) {
        const diff = x[start + i] - x[start + i + tau];
        s += diff * diff;
      }
      cum += s;
      d[tau] = cum > 0 ? (s * tau) / cum : 1;
    }
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (d[tau] < strict) {
        while (tau + 1 <= maxLag && d[tau + 1] < d[tau]) tau++;
        best = tau;
        break;
      }
    }
    if (best < 0) {
      // Pas de minimum net : on prend le plus bas, mais seulement s'il reste assez périodique.
      let bt = minLag;
      for (let tau = minLag; tau <= maxLag; tau++) if (d[tau] < d[bt]) bt = tau;
      if (d[bt] < loose) best = bt;
    }
    if (best > 0) {
      // Erreur d'octave : si une période deux fois plus courte est presque aussi nette, c'est elle.
      for (const div of [2, 3]) {
        const c = Math.round(best / div);
        if (c < minLag) continue;
        let m = c;
        for (let t2 = c - 1; t2 <= c + 1; t2++) if (d[t2] < d[m]) m = t2;
        if (d[m] < Math.max(2.5 * strict, d[best] + 0.12)) { best = m; break; }
      }
      // Interpolation parabolique pour une période plus précise.
      const a = d[best - 1], b = d[best], c = d[best + 1];
      const den = a - 2 * b + c;
      const shift = den > 1e-12 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
      f0[f] = fs / (best + shift);
      aper[f] = Math.max(0, d[best]);
    }
  }

  // Trames trop faibles : non voisées.
  for (let f = 0; f < frames; f++) if (rms[f] < maxRms * 0.02) f0[f] = 0;
  // Filtre médian sur 5 trames voisées : supprime les erreurs d'octave isolées.
  const sm = new Float32Array(frames);
  const buf = [];
  for (let f = 0; f < frames; f++) {
    if (!f0[f]) continue;
    buf.length = 0;
    for (let k = f - 2; k <= f + 2; k++) if (k >= 0 && k < frames && f0[k]) buf.push(f0[k]);
    buf.sort((p, q) => p - q);
    sm[f] = buf[buf.length >> 1];
  }
  // Trous voisés isolés d'une trame : bouchés.
  for (let f = 1; f < frames - 1; f++) if (!sm[f] && sm[f - 1] && sm[f + 1]) sm[f] = 0.5 * (sm[f - 1] + sm[f + 1]);

  let loud = 0, voicedLoud = 0;
  for (let f = 0; f < frames; f++) {
    if (rms[f] >= maxRms * 0.05) {
      loud++;
      if (sm[f]) voicedLoud++;
    }
  }

  const voicedRatio = loud ? voicedLoud / loud : 0;
  const frameSeconds = (hop * D) / sr;
  if (!wantMarks) return { f0: sm, aper, rms, frameSeconds, voicedRatio };

  // Repères de période sur le signal d'origine, alignés sur les crêtes d'un signal lissé.
  const lp = new Float32Array(n);
  {
    const a = 1 - Math.exp((-2 * Math.PI * 900) / sr);
    let y1 = 0, y2 = 0;
    for (let i = 0; i < n; i++) {
      y1 += a * (mono[i] - y1);
      y2 += a * (y1 - y2);
      lp[i] = y2;
    }
    // Compensation (approximative) du retard du filtre : on décale de quelques échantillons.
    const delay = Math.round(sr / (2 * Math.PI * 900));
    lp.copyWithin(0, delay);
  }
  const frameAt = (i) => Math.min(frames - 1, Math.max(0, Math.round(i / D / hop)));
  const unvoicedT = Math.round(sr * 0.008);
  const marks = [];
  const periods = [];
  const voiced = [];
  let pos = 0;
  let prevVoiced = false;
  while (pos < n) {
    const fr = sm[frameAt(pos)];
    if (fr) {
      const T = sr / fr;
      let lo, hi;
      if (prevVoiced) {
        lo = Math.round(pos - 0.2 * T);
        hi = Math.round(pos + 0.2 * T);
      } else {
        lo = Math.round(pos);
        hi = Math.round(pos + T);
      }
      lo = Math.max(0, lo);
      hi = Math.min(n - 1, hi);
      let best = lo;
      for (let i = lo; i <= hi; i++) if (lp[i] > lp[best]) best = i;
      if (marks.length && best <= marks[marks.length - 1]) best = marks[marks.length - 1] + 1;
      marks.push(best);
      periods.push(T);
      voiced.push(1);
      pos = best + T;
      prevVoiced = true;
    } else {
      const p = Math.round(pos);
      if (!marks.length || p > marks[marks.length - 1]) {
        marks.push(p);
        periods.push(unvoicedT);
        voiced.push(0);
      }
      pos = p + unvoicedT;
      prevVoiced = false;
    }
  }
  return {
    marks: Int32Array.from(marks),
    periods: Float32Array.from(periods),
    voiced: Uint8Array.from(voiced),
    voicedRatio,
    f0: sm,
    rms,
    frameSeconds,
  };
}

/**
 * Transforme un canal. analysis vient d'analyzePitch (sur le mélange mono, pour
 * que tous les canaux restent synchrones).
 * opts : { pitch (facteur), formant (facteur), tempo, robot (Hz ou 0), grain (0..1), seed }
 */
export function psolaChannel(input, sr, analysis, opts, onprogress) {
  const { marks, periods, voiced } = analysis;
  const n = input.length;
  const pitch = opts.pitch || 1;
  const phi = opts.formant || 1;
  const tempo = opts.tempo || 1;
  const g = Math.min(1, Math.max(0, opts.grain || 0));
  const random = rng(opts.seed || 1);
  const outLen = Math.max(1, Math.round(n / tempo));
  const out = new Float32Array(outLen);
  if (!marks.length) return out;

  const last = marks.length - 1;
  // Distance (bornée) entre deux repères voisins : sert de demi-largeur aux grains.
  const gap = (a, b) => {
    const T = periods[a];
    return Math.min(2 * T, Math.max(0.5 * T, Math.abs(marks[b] - marks[a])));
  };
  let k = 0;
  let ts = marks[0] / tempo;
  let count = 0;
  let parity = 0;
  while (ts < outLen) {
    const tin = ts * tempo;
    while (k < last && Math.abs(marks[k + 1] - tin) <= Math.abs(marks[k] - tin)) k++;
    const T = periods[k];
    const isVoiced = voiced[k] === 1;
    const step = isVoiced ? phi : 1;
    // Fenêtre asymétrique : moitié gauche jusqu'au repère précédent, moitié droite jusqu'au suivant.
    // Sans modification, les grains se recollent alors exactement.
    let Lw = (k > 0 ? gap(k, k - 1) : T) / step;
    let Rw = (k < last ? gap(k, k + 1) : T) / step;
    // Écart réel jusqu'au repère suivant : sans modification, la sortie suit exactement l'entrée.
    const next = k < last ? Math.max(1, marks[k + 1] - marks[k]) : T;
    let Tout = next;
    let amp = 1;
    if (isVoiced) {
      Tout = opts.robot ? sr / opts.robot : Math.min(2 * T, next) / pitch;
      if (g > 0) {
        Tout *= 1 + g * 0.07 * (random() * 2 - 1); // irrégularité de la période
        amp *= 1 + g * 0.45 * (random() * 2 - 1); // irrégularité de l'amplitude
        parity ^= 1;
        if (parity) amp *= 1 - 0.45 * g; // une impulsion sur deux plus faible : voix éraillée
      }
      // Grains serrés (voix plus aiguë) : on compense leur recouvrement.
      amp *= Math.min(1, phi / (opts.robot ? (T * opts.robot) / sr : pitch));
    } else {
      parity = 0;
    }
    const center = marks[k];
    const lo = Math.max(0, Math.ceil(ts - Lw));
    const hi = Math.min(outLen - 1, Math.floor(ts + Rw));
    for (let i = lo; i <= hi; i++) {
      const u = i - ts;
      const W = u < 0 ? Lw : Rw;
      if (u <= -W || u >= W) continue;
      const win = 0.5 + 0.5 * Math.cos((Math.PI * u) / W);
      const xi = center + u * step;
      const j = Math.floor(xi);
      if (j < 0 || j + 1 >= n) continue;
      const t = xi - j;
      out[i] += amp * win * (input[j] * (1 - t) + input[j + 1] * t);
    }
    ts += Math.max(1, Tout);
    if (onprogress && (++count & 255) === 0) onprogress(ts / outLen);
  }
  return out;
}
