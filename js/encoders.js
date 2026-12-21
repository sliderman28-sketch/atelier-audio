// Export : WAV directement, MP3 dans un worker pour ne pas figer l'écran.

export function encodeWav(channels, sampleRate) {
  const numCh = channels.length;
  const n = channels[0].length;
  const bytesPerSample = 2;
  const dataSize = n * numCh * bytesPerSample;
  const buf = new ArrayBuffer(44 + dataSize);
  const v = new DataView(buf);
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + dataSize, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true); // PCM
  v.setUint16(22, numCh, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * numCh * bytesPerSample, true);
  v.setUint16(32, numCh * bytesPerSample, true);
  v.setUint16(34, 16, true);
  str(36, 'data');
  v.setUint32(40, dataSize, true);
  let o = 44;
  for (let i = 0; i < n; i++) {
    for (let c = 0; c < numCh; c++) {
      const s = Math.max(-1, Math.min(1, channels[c][i]));
      v.setInt16(o, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      o += 2;
    }
  }
  return new Blob([buf], { type: 'audio/wav' });
}

/** Encode en MP3 dans un worker. onprogress reçoit une valeur entre 0 et 1. */
export function encodeMp3(channels, sampleRate, kbps, onprogress) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./mp3-worker.js', import.meta.url));
    worker.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') onprogress?.(m.value);
      else if (m.type === 'done') {
        worker.terminate();
        resolve(new Blob(m.chunks, { type: 'audio/mpeg' }));
      } else if (m.type === 'error') {
        worker.terminate();
        reject(new Error(m.message));
      }
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || 'Erreur de l’encodeur MP3'));
    };
    // Deux canaux au maximum pour le MP3.
    const chans = channels.slice(0, 2);
    worker.postMessage({ channels: chans, sampleRate, kbps }, chans.map((c) => c.buffer));
  });
}
