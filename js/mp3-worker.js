/* global lamejs */
// Encodeur MP3 (lamejs, licence LGPL, fichier non modifié dans vendor/lamejs).
importScripts('../vendor/lamejs/lame.min.js');

function toInt16(f32) {
  const out = new Int16Array(f32.length);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

self.onmessage = (e) => {
  try {
    const { channels, sampleRate, kbps } = e.data;
    const numCh = channels.length;
    const enc = new lamejs.Mp3Encoder(numCh, sampleRate, kbps);
    const left = toInt16(channels[0]);
    const right = numCh > 1 ? toInt16(channels[1]) : null;
    const block = 1152 * 20;
    const chunks = [];
    for (let i = 0; i < left.length; i += block) {
      const l = left.subarray(i, i + block);
      const out = right ? enc.encodeBuffer(l, right.subarray(i, i + block)) : enc.encodeBuffer(l);
      if (out.length) chunks.push(new Uint8Array(out.buffer, out.byteOffset, out.length).slice());
      if ((i / block) % 20 === 0) self.postMessage({ type: 'progress', value: i / left.length });
    }
    const end = enc.flush();
    if (end.length) chunks.push(new Uint8Array(end.buffer, end.byteOffset, end.length).slice());
    self.postMessage({ type: 'done', chunks });
  } catch (err) {
    self.postMessage({ type: 'error', message: String(err && err.message || err) });
  }
};
