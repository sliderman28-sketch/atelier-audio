// Détection des silences, pour les supprimer ou pour découper en plusieurs fichiers.

const WINDOW_SECONDS = 0.01; // analyse par fenêtres de 10 ms
const CHUNK_SECONDS = 20; // lecture de la piste par morceaux (mémoire)

/**
 * Niveau (dBFS, valeur efficace) de chaque fenêtre de 10 ms.
 * read(a, b) renvoie les canaux de [a, b) ; length = nombre d'échantillons.
 */
export function levels(read, length, sr) {
  const win = Math.max(1, Math.round(sr * WINDOW_SECONDS));
  const count = Math.ceil(length / win);
  const db = new Float32Array(count);
  const chunk = Math.ceil((CHUNK_SECONDS * sr) / win) * win;
  for (let start = 0; start < length; start += chunk) {
    const chans = read(start, Math.min(length, start + chunk));
    const n = chans[0].length;
    for (let w = 0; w * win < n; w++) {
      let sum = 0;
      const a = w * win;
      const b = Math.min(n, a + win);
      for (const ch of chans) for (let i = a; i < b; i++) sum += ch[i] * ch[i];
      const rms = Math.sqrt(sum / ((b - a) * chans.length));
      db[start / win + w] = rms > 1e-10 ? 20 * Math.log10(rms) : -200;
    }
  }
  return { db, win };
}

/** Seuil automatique : un peu au-dessus du fond sonore (10e centile des niveaux). */
export function autoThreshold(db) {
  const sorted = Float32Array.from(db).filter((v) => v > -150).sort();
  if (sorted.length === 0) return -50;
  const floor = sorted[Math.floor(sorted.length * 0.1)];
  const loud = sorted[Math.floor(sorted.length * 0.95)];
  // Entre le fond et le son fort, plus près du fond.
  return Math.max(-70, Math.min(-20, floor + Math.max(6, (loud - floor) * 0.25)));
}

/**
 * Plages silencieuses [{ a, b }] (en échantillons) d'au moins minSeconds,
 * sous thresholdDb.
 */
export function findSilences({ db, win }, length, sr, thresholdDb, minSeconds) {
  const minWindows = Math.max(1, Math.round(minSeconds / WINDOW_SECONDS));
  const out = [];
  let start = -1;
  for (let w = 0; w <= db.length; w++) {
    const quiet = w < db.length && db[w] < thresholdDb;
    if (quiet && start < 0) start = w;
    if (!quiet && start >= 0) {
      if (w - start >= minWindows) out.push({ a: start * win, b: Math.min(length, w * win) });
      start = -1;
    }
  }
  return out;
}

/**
 * Plages à GARDER pour raccourcir chaque silence à keepSeconds
 * (la moitié de chaque côté du son ; rien au tout début ni à la toute fin).
 */
export function rangesWithoutSilences(silences, length, sr, keepSeconds) {
  const keep = Math.round(keepSeconds * sr);
  const ranges = [];
  let pos = 0;
  for (const s of silences) {
    const atStart = s.a === 0;
    const atEnd = s.b >= length;
    const cutA = atStart ? s.a : Math.min(s.b, s.a + Math.floor(keep / 2));
    const cutB = atEnd ? s.b : Math.max(cutA, s.b - Math.ceil(keep / 2));
    if (cutA > pos) ranges.push({ a: pos, b: cutA });
    pos = Math.max(pos, cutB);
  }
  if (pos < length) ranges.push({ a: pos, b: length });
  return ranges.filter((r) => r.b > r.a);
}

/**
 * Morceaux de son séparés par les silences (pour découper en plusieurs fichiers).
 * Chaque morceau garde marginSeconds de silence avant et après ; les morceaux
 * plus courts que minPieceSeconds sont rattachés au précédent.
 */
export function piecesBetweenSilences(silences, length, sr, marginSeconds, minPieceSeconds) {
  const margin = Math.round(marginSeconds * sr);
  const pieces = [];
  let pos = 0;
  for (const s of silences) {
    if (s.a > pos) pieces.push({ a: pos, b: s.a });
    pos = s.b;
  }
  if (pos < length) pieces.push({ a: pos, b: length });
  const merged = [];
  for (const p of pieces) {
    const last = merged[merged.length - 1];
    if (last && (p.b - p.a) / sr < minPieceSeconds) last.b = p.b;
    else merged.push({ ...p });
  }
  if (merged.length > 1 && (merged[0].b - merged[0].a) / sr < minPieceSeconds) {
    merged[1].a = merged[0].a;
    merged.shift();
  }
  return merged.map((p) => ({ a: Math.max(0, p.a - margin), b: Math.min(length, p.b + margin) }));
}
