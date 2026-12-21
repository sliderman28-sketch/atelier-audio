// Extraction de la piste audio AAC d'un fichier MP4 / MOV / M4A.
//
// Pourquoi : les vidéos de l'iPhone contiennent souvent plusieurs pistes audio,
// dont une piste « audio spatial » (APAC) que les navigateurs ne savent pas
// décoder. decodeAudioData échoue alors sur tout le fichier. On lit donc
// nous-mêmes la structure du fichier, on repère la piste AAC et on la convertit
// en flux AAC « ADTS », que les navigateurs décodent sans problème.
//
// Le fichier est lu par morceaux (Blob.slice) : une vidéo de plusieurs centaines
// de Mo n'est jamais chargée en entier en mémoire.

const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts', 'udta']);

const FREQS = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

const fourcc = (v, o) => String.fromCharCode(v.getUint8(o), v.getUint8(o + 1), v.getUint8(o + 2), v.getUint8(o + 3));

async function readBytes(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

/** Liste des boîtes de premier niveau : [{ type, start, size, header }]. */
async function topLevelBoxes(blob) {
  const boxes = [];
  let pos = 0;
  while (pos + 8 <= blob.size) {
    const h = await readBytes(blob, pos, Math.min(pos + 16, blob.size));
    const v = new DataView(h.buffer);
    let size = v.getUint32(0);
    const type = fourcc(v, 4);
    let header = 8;
    if (size === 1) {
      if (h.length < 16) break;
      size = Number(v.getBigUint64(8));
      header = 16;
    } else if (size === 0) {
      size = blob.size - pos;
    }
    if (size < header) break;
    boxes.push({ type, start: pos, size, header });
    pos += size;
  }
  return boxes;
}

/** Boîtes enfants dans un tampon, entre start et end. */
function children(v, start, end) {
  const out = [];
  let pos = start;
  while (pos + 8 <= end) {
    let size = v.getUint32(pos);
    const type = fourcc(v, pos + 4);
    let header = 8;
    if (size === 1) {
      size = Number(v.getBigUint64(pos + 8));
      header = 16;
    } else if (size === 0) {
      size = end - pos;
    }
    if (size < header || pos + size > end) break;
    out.push({ type, start: pos, size, header, body: pos + header, end: pos + size });
    pos += size;
  }
  return out;
}

function find(v, box, path) {
  let cur = box;
  for (const type of path) {
    cur = children(v, cur.body, cur.end).find((c) => c.type === type);
    if (!cur) return null;
  }
  return cur;
}

/** Lit une longueur de descripteur MPEG-4 (1 à 4 octets de 7 bits). */
function descLength(bytes, pos) {
  let len = 0;
  for (let i = 0; i < 4; i++) {
    const b = bytes[pos++];
    len = (len << 7) | (b & 0x7f);
    if (!(b & 0x80)) break;
  }
  return [len, pos];
}

/** Trouve la configuration AAC (AudioSpecificConfig) dans une boîte esds. */
function parseEsds(bytes, start, end) {
  let pos = start + 4; // version + flags
  while (pos < end) {
    const tag = bytes[pos++];
    let len;
    [len, pos] = descLength(bytes, pos);
    if (tag === 0x03) {
      pos += 2; // ES_ID
      const flags = bytes[pos++];
      if (flags & 0x80) pos += 2;
      if (flags & 0x40) pos += 1 + bytes[pos];
      if (flags & 0x20) pos += 2;
      continue; // on entre dans le descripteur
    }
    if (tag === 0x04) {
      const objectType = bytes[pos];
      if (objectType !== 0x40 && objectType !== 0x66 && objectType !== 0x67 && objectType !== 0x68) return null;
      pos += 13;
      continue;
    }
    if (tag === 0x05) return bytes.slice(pos, pos + len);
    pos += len;
  }
  return null;
}

/** Décode l'AudioSpecificConfig : type d'objet, indice de fréquence, canaux. */
function parseAsc(asc) {
  let bit = 0;
  const read = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++, bit++) v = (v << 1) | ((asc[bit >> 3] >> (7 - (bit & 7))) & 1);
    return v;
  };
  let aot = read(5);
  if (aot === 31) aot = 32 + read(6);
  let freqIndex = read(4);
  if (freqIndex === 15) {
    const f = read(24);
    freqIndex = FREQS.reduce((best, x, i) => (Math.abs(x - f) < Math.abs(FREQS[best] - f) ? i : best), 0);
  }
  const channels = read(4);
  return { aot, freqIndex, channels };
}

/** Décrit les pistes d'un fichier MP4/MOV. Renvoie null si ce n'en est pas un. */
export async function probeMp4(blob) {
  if (blob.size < 16) return null;
  const head = await readBytes(blob, 0, 12);
  const hv = new DataView(head.buffer);
  const t = fourcc(hv, 4);
  if (!['ftyp', 'moov', 'wide', 'mdat', 'free', 'skip'].includes(t)) return null;

  const moovBox = (await topLevelBoxes(blob)).find((b) => b.type === 'moov');
  if (!moovBox) return null;
  const bytes = await readBytes(blob, moovBox.start, moovBox.start + moovBox.size);
  const v = new DataView(bytes.buffer);
  const moov = { body: moovBox.header, end: bytes.length };

  const tracks = [];
  for (const trak of children(v, moov.body, moov.end).filter((c) => c.type === 'trak')) {
    const hdlr = find(v, trak, ['mdia', 'hdlr']);
    const handler = hdlr ? fourcc(v, hdlr.body + 8) : '?';
    const stbl = find(v, trak, ['mdia', 'minf', 'stbl']);
    if (!stbl) continue;
    const stsd = children(v, stbl.body, stbl.end).find((c) => c.type === 'stsd');
    const codec = stsd ? fourcc(v, stsd.body + 8 + 4) : '?';
    const track = { handler, codec, stbl, skip: 0 };
    // Liste de montage (elst) : début utile du son, en secondes (retire l'amorce de l'encodeur).
    const mdhd = find(v, trak, ['mdia', 'mdhd']);
    const elst = find(v, trak, ['edts', 'elst']);
    if (mdhd && elst) {
      const mv = v.getUint8(mdhd.body);
      const timescale = v.getUint32(mdhd.body + (mv === 1 ? 20 : 12));
      const ev = v.getUint8(elst.body);
      const entries = v.getUint32(elst.body + 4);
      for (let i = 0, p = elst.body + 8; i < entries; i++) {
        const mediaTime = ev === 1 ? Number(v.getBigInt64(p + 8)) : v.getInt32(p + 4);
        p += ev === 1 ? 20 : 12;
        if (mediaTime >= 0) {
          track.skip = mediaTime / timescale;
          break;
        }
      }
    }
    if (handler === 'soun' && codec === 'mp4a') {
      // L'esds peut être imbriquée (boîte « wave » des fichiers QuickTime) : on la cherche.
      const entryStart = stsd.body + 8;
      const entryEnd = Math.min(stsd.end, entryStart + v.getUint32(entryStart));
      for (let p = entryStart + 8; p + 8 <= entryEnd; p++) {
        if (bytes[p] === 0x65 && fourcc(v, p) === 'esds') {
          const size = v.getUint32(p - 4);
          const asc = parseEsds(bytes, p + 4, Math.min(entryEnd, p - 4 + size));
          if (asc) track.config = parseAsc(asc);
          break;
        }
      }
    }
    tracks.push(track);
  }
  return { tracks, bytes, view: v };
}

/** Table des échantillons : [{ offset, size }] dans l'ordre de lecture. */
function sampleTable(v, stbl) {
  const kids = Object.fromEntries(children(v, stbl.body, stbl.end).map((c) => [c.type, c]));
  const stsz = kids.stsz;
  const stsc = kids.stsc;
  const co = kids.stco || kids.co64;
  if (!stsz || !stsc || !co) throw new Error('Table des échantillons incomplète');

  const fixed = v.getUint32(stsz.body + 4);
  const count = v.getUint32(stsz.body + 8);
  const sizes = new Array(count);
  for (let i = 0; i < count; i++) sizes[i] = fixed || v.getUint32(stsz.body + 12 + i * 4);

  const chunkCount = v.getUint32(co.body + 4);
  const offsets = new Array(chunkCount);
  for (let i = 0; i < chunkCount; i++) {
    offsets[i] = co.type === 'co64' ? Number(v.getBigUint64(co.body + 8 + i * 8)) : v.getUint32(co.body + 8 + i * 4);
  }

  const entries = v.getUint32(stsc.body + 4);
  const runs = [];
  for (let i = 0; i < entries; i++) {
    const p = stsc.body + 8 + i * 12;
    runs.push({ first: v.getUint32(p) - 1, perChunk: v.getUint32(p + 4) });
  }

  const chunks = []; // [{ offset, sizes: [] }]
  let s = 0;
  for (let r = 0; r < runs.length; r++) {
    const last = r + 1 < runs.length ? runs[r + 1].first : chunkCount;
    for (let c = runs[r].first; c < last && s < count; c++) {
      const n = Math.min(runs[r].perChunk, count - s);
      chunks.push({ offset: offsets[c], sizes: sizes.slice(s, s + n) });
      s += n;
    }
  }
  return chunks;
}

/** Faut-il extraire la piste nous-mêmes plutôt que de décoder le fichier entier ? */
export function needsExtraction(info) {
  if (!info) return false;
  const audio = info.tracks.filter((t) => t.handler === 'soun');
  const hasVideo = info.tracks.some((t) => t.handler === 'vide');
  const aac = audio.find((t) => t.config);
  if (!aac) return false;
  return hasVideo || audio.length > 1 || audio[0] !== aac;
}

/** Secondes à retirer au début du son décodé (amorce de l'encodeur). */
export function leadingSkip(info) {
  return info.tracks.find((t) => t.handler === 'soun' && t.config)?.skip || 0;
}

/**
 * Extrait la première piste AAC sous forme de flux ADTS (ArrayBuffer).
 * onprogress reçoit une valeur entre 0 et 1.
 */
export async function extractAacAsAdts(blob, info, onprogress) {
  const track = info.tracks.find((t) => t.handler === 'soun' && t.config);
  if (!track) throw new Error('Aucune piste AAC');
  const { aot, freqIndex, channels } = track.config;
  const profile = (aot >= 1 && aot <= 4 ? aot : 2) - 1; // HE-AAC : on annonce de l'AAC-LC, le décodeur gère le reste
  const chunks = sampleTable(info.view, track.stbl);

  let total = 0;
  for (const c of chunks) for (const s of c.sizes) total += s + 7;
  const out = new Uint8Array(total);
  let w = 0;

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i];
    const len = c.sizes.reduce((a, b) => a + b, 0);
    const data = await readBytes(blob, c.offset, c.offset + len);
    let r = 0;
    for (const size of c.sizes) {
      const frame = size + 7;
      out[w] = 0xff;
      out[w + 1] = 0xf1; // MPEG-4, sans CRC
      out[w + 2] = (profile << 6) | (freqIndex << 2) | ((channels >> 2) & 1);
      out[w + 3] = ((channels & 3) << 6) | (frame >> 11);
      out[w + 4] = (frame >> 3) & 0xff;
      out[w + 5] = ((frame & 7) << 5) | 0x1f;
      out[w + 6] = 0xfc;
      out.set(data.subarray(r, r + size), w + 7);
      w += frame;
      r += size;
    }
    if (onprogress && i % 50 === 0) onprogress(i / chunks.length);
  }
  return out.buffer;
}
