// Export M4A (AAC) et sonnerie iPhone (.m4r, même format).
//
// L'encodage AAC est fait par le navigateur (WebCodecs AudioEncoder, présent
// dans Safari récent). Le rangement des trames dans un fichier MP4 (« mux »)
// est fait ici, à la main.

const enc = new TextEncoder();

function u32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]; }
function u16(n) { return [(n >>> 8) & 255, n & 255]; }

function concat(parts) {
  const arrays = parts.map((p) => (p instanceof Uint8Array ? p : Uint8Array.from(p)));
  const out = new Uint8Array(arrays.reduce((a, b) => a + b.length, 0));
  let o = 0;
  for (const a of arrays) {
    out.set(a, o);
    o += a.length;
  }
  return out;
}

function box(type, ...parts) {
  const body = concat(parts);
  return concat([u32(body.length + 8), enc.encode(type), body]);
}

function fullBox(type, version, flags, ...parts) {
  return box(type, [version, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255], ...parts);
}

function descriptor(tag, ...parts) {
  const body = concat(parts);
  // Longueur sur 4 octets (forme longue, toujours valide).
  return concat([[tag, 0x80 | ((body.length >> 21) & 127), 0x80 | ((body.length >> 14) & 127), 0x80 | ((body.length >> 7) & 127), body.length & 127], body]);
}

const MATRIX = [...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x10000), ...u32(0), ...u32(0), ...u32(0), ...u32(0x40000000)];

/**
 * Range des trames AAC brutes dans un fichier M4A.
 * frames : Uint8Array[] (une trame AAC chacune, 1024 échantillons)
 * asc : AudioSpecificConfig (Uint8Array)
 * priming : échantillons d'amorce à ignorer au début (liste de montage)
 */
export function muxM4a({ frames, asc, sampleRate, channels, bitrate = 192000, priming = 0 }) {
  const count = frames.length;
  const duration = count * 1024;
  const playDuration = Math.max(0, duration - priming);
  const sizes = frames.map((f) => f.length);
  const maxSize = Math.max(0, ...sizes);

  const ftyp = box('ftyp', enc.encode('M4A '), u32(0), enc.encode('M4A '), enc.encode('isom'), enc.encode('mp42'));

  const build = (mdatOffset) => {
    const esds = fullBox('esds', 0, 0,
      descriptor(0x03, u16(1), [0],
        descriptor(0x04, [0x40, 0x15], [(maxSize >> 16) & 255, (maxSize >> 8) & 255, maxSize & 255], u32(bitrate), u32(bitrate),
          descriptor(0x05, asc)),
        descriptor(0x06, [0x02])));
    const mp4a = box('mp4a',
      [0, 0, 0, 0, 0, 0], u16(1), // réservé, index de référence
      u32(0), u32(0), // version, révision, fournisseur
      u16(channels), u16(16), u16(0), u16(0),
      u32(sampleRate * 65536 >>> 0),
      esds);
    const stbl = box('stbl',
      fullBox('stsd', 0, 0, u32(1), mp4a),
      fullBox('stts', 0, 0, u32(1), u32(count), u32(1024)),
      fullBox('stsc', 0, 0, u32(1), u32(1), u32(count), u32(1)),
      fullBox('stsz', 0, 0, u32(0), u32(count), ...sizes.map(u32)),
      fullBox('stco', 0, 0, u32(1), u32(mdatOffset)));
    const minf = box('minf',
      fullBox('smhd', 0, 0, u16(0), u16(0)),
      box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1))),
      stbl);
    const mdia = box('mdia',
      fullBox('mdhd', 0, 0, u32(0), u32(0), u32(sampleRate), u32(duration), u16(0x55c4), u16(0)),
      fullBox('hdlr', 0, 0, u32(0), enc.encode('soun'), u32(0), u32(0), u32(0), enc.encode('SoundHandler\0')),
      minf);
    const edts = box('edts', fullBox('elst', 0, 0, u32(1), u32(playDuration), u32(priming), u16(1), u16(0)));
    const tkhd = fullBox('tkhd', 0, 7, u32(0), u32(0), u32(1), u32(0), u32(playDuration), u32(0), u32(0),
      u16(0), u16(0), u16(0x0100), u16(0), MATRIX, u32(0), u32(0));
    const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(sampleRate), u32(playDuration), u32(0x10000), u16(0x0100),
      new Uint8Array(10), MATRIX, new Uint8Array(24), u32(2));
    return box('moov', mvhd, box('trak', tkhd, edts, mdia));
  };

  const moovSize = build(0).length;
  const moov = build(ftyp.length + moovSize + 8);
  const mdat = box('mdat', ...frames);
  return new Blob([ftyp, moov, mdat], { type: 'audio/mp4' });
}

/** Le navigateur sait-il encoder de l'AAC ? */
export async function canEncodeAac(sampleRate, channels) {
  if (typeof AudioEncoder === 'undefined') return false;
  try {
    const { supported } = await AudioEncoder.isConfigSupported({ codec: 'mp4a.40.2', sampleRate, numberOfChannels: channels, bitrate: 192000 });
    return !!supported;
  } catch {
    return false;
  }
}

/** Encode en AAC avec WebCodecs puis range en M4A. */
export async function encodeM4a(channels, sampleRate, kbps = 192, onprogress) {
  const numCh = Math.min(2, channels.length);
  const frames = [];
  let asc = null;
  let error = null;
  const encoder = new AudioEncoder({
    output(chunk, meta) {
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      frames.push(data);
      const d = meta?.decoderConfig?.description;
      if (d && !asc) {
        asc = ArrayBuffer.isView(d)
          ? new Uint8Array(d.buffer.slice(d.byteOffset, d.byteOffset + d.byteLength))
          : new Uint8Array(d.slice(0));
      }
    },
    error(e) { error = e; },
  });
  encoder.configure({ codec: 'mp4a.40.2', sampleRate, numberOfChannels: numCh, bitrate: kbps * 1000 });
  const n = channels[0].length;
  const block = 4096;
  for (let pos = 0; pos < n; pos += block) {
    const len = Math.min(block, n - pos);
    const planar = new Float32Array(len * numCh);
    for (let c = 0; c < numCh; c++) planar.set(channels[c].subarray(pos, pos + len), c * len);
    encoder.encode(new AudioData({
      format: 'f32-planar', sampleRate, numberOfFrames: len, numberOfChannels: numCh,
      timestamp: Math.round((pos / sampleRate) * 1e6), data: planar,
    }));
    if (encoder.encodeQueueSize > 32) await new Promise((r) => setTimeout(r, 0));
    if ((pos / block) % 50 === 0) onprogress?.(pos / n);
  }
  await encoder.flush();
  encoder.close();
  if (error) throw error;
  if (!asc) asc = defaultAsc(sampleRate, numCh);
  // Amorce habituelle des encodeurs AAC : 1024 échantillons, plus le reste de la dernière trame.
  return muxM4a({ frames, asc, sampleRate, channels: numCh, bitrate: kbps * 1000, priming: Math.min(1024, frames.length * 1024 - n) });
}

/** AudioSpecificConfig AAC-LC par défaut. */
export function defaultAsc(sampleRate, channels) {
  const freqs = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];
  const idx = Math.max(0, freqs.indexOf(sampleRate));
  return Uint8Array.from([(2 << 3) | (idx >> 1), ((idx & 1) << 7) | (channels << 3)]);
}

/**
 * Solution de secours sans WebCodecs : on rejoue le son en temps réel dans un
 * MediaRecorder qui enregistre en AAC (plus lent : durée réelle du son).
 */
export async function recordM4aRealtime(channels, sampleRate, onprogress) {
  if (typeof MediaRecorder === 'undefined' || !MediaRecorder.isTypeSupported('audio/mp4')) {
    throw new Error('Export M4A non pris en charge par ce navigateur');
  }
  const ctx = new AudioContext({ sampleRate });
  const buf = ctx.createBuffer(channels.length, channels[0].length, sampleRate);
  channels.forEach((ch, i) => buf.copyToChannel(ch, i));
  const src = ctx.createBufferSource();
  src.buffer = buf;
  const dest = ctx.createMediaStreamDestination();
  src.connect(dest);
  const rec = new MediaRecorder(dest.stream, { mimeType: 'audio/mp4', audioBitsPerSecond: 192000 });
  const parts = [];
  rec.ondataavailable = (e) => e.data.size && parts.push(e.data);
  const done = new Promise((resolve) => { rec.onstop = resolve; });
  rec.start(500);
  src.start();
  const timer = setInterval(() => onprogress?.(Math.min(1, ctx.currentTime / buf.duration)), 250);
  await new Promise((resolve) => { src.onended = resolve; });
  clearInterval(timer);
  rec.stop();
  await done;
  await ctx.close();
  return new Blob(parts, { type: 'audio/mp4' });
}
