// Analyse du morceau dans un worker, pour ne pas figer l'écran.
import { analyzeMusic } from './dsp/analyze.js';

self.onmessage = (e) => {
  const { id, mono, sampleRate } = e.data;
  try {
    let last = 0;
    const result = analyzeMusic(mono, sampleRate, (f) => {
      if (f - last > 0.02) {
        last = f;
        self.postMessage({ id, type: 'progress', value: f });
      }
    });
    self.postMessage({ id, type: 'done', result });
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String((err && err.message) || err) });
  }
};
