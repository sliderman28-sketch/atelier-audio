// Modèle d'édition non destructif.
//
// L'audio importé est rangé dans des « sources » immuables. La piste n'est
// qu'une liste de segments { src, off, len } qui pointent dans ces sources
// (src = -1 : silence). Couper, coller, annuler… ne font que manipuler cette
// liste : aucune copie d'échantillons, donc rapide et économe en mémoire.

export const SILENCE = -1;

const PEAK_BLOCK = 128; // taille de bloc du niveau de détail le plus fin
const PEAK_FACTOR = 4; // rapport entre deux niveaux
const HISTORY_LIMIT = 200;

// ---------- Fonctions pures sur les listes de segments ----------

export function segsLength(segs) {
  let n = 0;
  for (const s of segs) n += s.len;
  return n;
}

/** Fusionne les segments contigus et retire les segments vides. */
export function normalize(segs) {
  const out = [];
  for (const s of segs) {
    if (s.len <= 0) continue;
    const last = out[out.length - 1];
    if (last && last.src === s.src && (s.src === SILENCE || last.off + last.len === s.off)) {
      out[out.length - 1] = { src: last.src, off: last.off, len: last.len + s.len };
    } else {
      out.push({ src: s.src, off: s.off, len: s.len });
    }
  }
  return out;
}

/** Segments couvrant l'intervalle [a, b) de la piste. */
export function sliceSegs(segs, a, b) {
  const out = [];
  if (b <= a) return out;
  let pos = 0;
  for (const s of segs) {
    const end = pos + s.len;
    if (end > a && pos < b) {
      const from = Math.max(a, pos) - pos;
      const to = Math.min(b, end) - pos;
      out.push({ src: s.src, off: s.src === SILENCE ? 0 : s.off + from, len: to - from });
    }
    pos = end;
    if (pos >= b) break;
  }
  return out;
}

export function removeSegs(segs, a, b) {
  const total = segsLength(segs);
  return normalize([...sliceSegs(segs, 0, a), ...sliceSegs(segs, b, total)]);
}

export function insertSegs(segs, pos, ins) {
  const total = segsLength(segs);
  return normalize([...sliceSegs(segs, 0, pos), ...ins, ...sliceSegs(segs, pos, total)]);
}

export function replaceSegs(segs, a, b, ins) {
  const total = segsLength(segs);
  return normalize([...sliceSegs(segs, 0, a), ...ins, ...sliceSegs(segs, b, total)]);
}

// ---------- Pics pour l'affichage de la forme d'onde ----------

function buildPeaks(channels) {
  const length = channels[0].length;
  const levels = [];
  let block = PEAK_BLOCK;
  // Niveau 0 calculé depuis les échantillons.
  let count = Math.ceil(length / block);
  let mins = new Float32Array(count);
  let maxs = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    let lo = 1, hi = -1;
    const start = i * block;
    const end = Math.min(start + block, length);
    for (const ch of channels) {
      for (let j = start; j < end; j++) {
        const v = ch[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    mins[i] = lo;
    maxs[i] = hi;
  }
  levels.push({ block, mins, maxs });
  // Niveaux plus grossiers.
  while (count > 1) {
    const prev = levels[levels.length - 1];
    block *= PEAK_FACTOR;
    count = Math.ceil(length / block);
    mins = new Float32Array(count);
    maxs = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      let lo = 1, hi = -1;
      const s = i * PEAK_FACTOR;
      const e = Math.min(s + PEAK_FACTOR, prev.mins.length);
      for (let j = s; j < e; j++) {
        if (prev.mins[j] < lo) lo = prev.mins[j];
        if (prev.maxs[j] > hi) hi = prev.maxs[j];
      }
      mins[i] = lo;
      maxs[i] = hi;
    }
    levels.push({ block, mins, maxs });
  }
  return levels;
}

/** Min et max exacts d'une source sur [from, to) : blocs entiers des pics, bords en détail. */
function sourceMinMax(src, from, to, levelIdx = src.peaks.length - 1) {
  let lo = 1, hi = -1;
  // Niveau le plus grossier dont au moins un bloc entier tient dans la plage.
  while (levelIdx >= 0 && src.peaks[levelIdx].block * 2 > to - from) levelIdx--;
  if (levelIdx < 0) {
    for (const ch of src.channels) {
      for (let j = from; j < to; j++) {
        const v = ch[j];
        if (v < lo) lo = v;
        if (v > hi) hi = v;
      }
    }
    return [lo, hi];
  }
  const level = src.peaks[levelIdx];
  const bs = Math.ceil(from / level.block);
  const be = Math.floor(to / level.block);
  for (let j = bs; j < be; j++) {
    if (level.mins[j] < lo) lo = level.mins[j];
    if (level.maxs[j] > hi) hi = level.maxs[j];
  }
  // Le dernier bloc d'une source peut être partiel : be * block peut dépasser la fin, c'est voulu.
  const edges = [[from, Math.min(to, bs * level.block)], [Math.max(from, be * level.block), to]];
  for (const [a, b] of edges) {
    if (b > a) {
      const [l, h] = sourceMinMax(src, a, b, levelIdx - 1);
      if (l < lo) lo = l;
      if (h > hi) hi = h;
    }
  }
  return [lo, hi];
}

// ---------- La piste ----------

export class Track {
  constructor(sampleRate) {
    this.sampleRate = sampleRate;
    this.sources = []; // { channels: Float32Array[], length, peaks }
    this.segs = [];
    this.channelCount = 1;
    this.undoStack = [];
    this.redoStack = [];
    this.clipboard = null;
    this._prefix = null;
    this.onchange = null;
  }

  get length() {
    return segsLength(this.segs);
  }

  get duration() {
    return this.length / this.sampleRate;
  }

  /** Ajoute de l'audio brut et renvoie l'identifiant de sa source. */
  addSource(channels) {
    const id = this.sources.length;
    this.sources.push({ channels, length: channels[0].length, peaks: buildPeaks(channels) });
    this.channelCount = Math.max(this.channelCount, channels.length);
    return id;
  }

  /** Segments représentant une source entière. */
  sourceSegs(id) {
    return [{ src: id, off: 0, len: this.sources[id].length }];
  }

  // ----- Historique -----

  _commit(newSegs, label) {
    this.undoStack.push({ segs: this.segs, label });
    if (this.undoStack.length > HISTORY_LIMIT) this.undoStack.shift();
    this.redoStack = [];
    this._setSegs(newSegs);
  }

  _setSegs(segs) {
    this.segs = segs;
    this._prefix = null;
    if (this.onchange) this.onchange();
  }

  get canUndo() {
    return this.undoStack.length > 0;
  }

  get canRedo() {
    return this.redoStack.length > 0;
  }

  undo() {
    const entry = this.undoStack.pop();
    if (!entry) return null;
    this.redoStack.push({ segs: this.segs, label: entry.label });
    this._setSegs(entry.segs);
    return entry.label;
  }

  redo() {
    const entry = this.redoStack.pop();
    if (!entry) return null;
    this.undoStack.push({ segs: this.segs, label: entry.label });
    this._setSegs(entry.segs);
    return entry.label;
  }

  // ----- Opérations d'édition (a, b en échantillons, a < b) -----

  /** Remplace tout le contenu (ex. ouverture d'un fichier) en vidant l'historique. */
  load(segs) {
    this.undoStack = [];
    this.redoStack = [];
    this._setSegs(normalize(segs));
  }

  copy(a, b) {
    this.clipboard = sliceSegs(this.segs, a, b);
  }

  cut(a, b) {
    this.copy(a, b);
    this._commit(removeSegs(this.segs, a, b), 'Couper');
  }

  remove(a, b) {
    this._commit(removeSegs(this.segs, a, b), 'Supprimer');
  }

  /** Colle le presse-papiers à la position pos, ou à la place de [a, b). Renvoie la longueur collée. */
  paste(a, b = a) {
    if (!this.clipboard || this.clipboard.length === 0) return 0;
    this._commit(replaceSegs(this.segs, a, b, this.clipboard), 'Coller');
    return segsLength(this.clipboard);
  }

  /** Ne garde que [a, b). */
  trim(a, b) {
    this._commit(normalize(sliceSegs(this.segs, a, b)), 'Rogner');
  }

  silence(a, b) {
    this._commit(replaceSegs(this.segs, a, b, [{ src: SILENCE, off: 0, len: b - a }]), 'Silence');
  }

  /** Ne garde que les plages [{ a, b }] données, mises bout à bout. */
  keepRanges(ranges, label) {
    const segs = [];
    for (const r of ranges) segs.push(...sliceSegs(this.segs, r.a, r.b));
    this._commit(normalize(segs), label);
  }

  insertSilence(pos, len) {
    this._commit(insertSegs(this.segs, pos, [{ src: SILENCE, off: 0, len }]), 'Insérer un silence');
  }

  insertSegments(pos, ins, label = 'Insérer') {
    this._commit(insertSegs(this.segs, pos, ins), label);
  }

  /** Remplace [a, b) par de l'audio neuf (utilisé par les effets). */
  replaceWithAudio(a, b, channels, label) {
    const id = this.addSource(channels);
    this._commit(replaceSegs(this.segs, a, b, this.sourceSegs(id)), label);
  }

  // ----- Lecture des échantillons -----

  _prefixStarts() {
    if (!this._prefix) {
      const starts = new Array(this.segs.length);
      let pos = 0;
      for (let i = 0; i < this.segs.length; i++) {
        starts[i] = pos;
        pos += this.segs[i].len;
      }
      this._prefix = starts;
    }
    return this._prefix;
  }

  /** Indice du segment qui contient l'échantillon pos. */
  _segIndexAt(pos) {
    const starts = this._prefixStarts();
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= pos) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  /** Rend [a, b) en un tableau de Float32Array (un par canal). */
  render(a, b) {
    a = Math.max(0, Math.floor(a));
    b = Math.min(this.length, Math.floor(b));
    const n = Math.max(0, b - a);
    const out = [];
    for (let c = 0; c < this.channelCount; c++) out.push(new Float32Array(n));
    if (n === 0) return out;
    let written = 0;
    for (const s of sliceSegs(this.segs, a, b)) {
      if (s.src !== SILENCE) {
        const src = this.sources[s.src];
        for (let c = 0; c < this.channelCount; c++) {
          const ch = src.channels[Math.min(c, src.channels.length - 1)];
          out[c].set(ch.subarray(s.off, s.off + s.len), written);
        }
      }
      written += s.len;
    }
    return out;
  }

  /** Min et max (tous canaux confondus) sur [a, b), pour l'affichage. */
  minMax(a, b) {
    let lo = 1, hi = -1;
    const total = this.length;
    a = Math.max(0, Math.floor(a));
    b = Math.min(total, Math.ceil(b));
    if (b <= a || this.segs.length === 0) return [0, 0];
    const starts = this._prefixStarts();
    let i = this._segIndexAt(a);
    for (; i < this.segs.length && starts[i] < b; i++) {
      const s = this.segs[i];
      const from = Math.max(a, starts[i]) - starts[i] + s.off;
      const to = Math.min(b, starts[i] + s.len) - starts[i] + s.off;
      if (s.src === SILENCE) {
        if (lo > 0) lo = 0;
        if (hi < 0) hi = 0;
        continue;
      }
      const [l, h] = sourceMinMax(this.sources[s.src], from, to);
      if (l < lo) lo = l;
      if (h > hi) hi = h;
    }
    if (lo > hi) return [0, 0];
    return [lo, hi];
  }
}
