// Worker de traitement : transforme un canal sans figer l'écran.
import { processVoiceChannel } from './dsp/voice.js';

self.onmessage = (e) => {
  const { id, input, sampleRate, params, channelIndex } = e.data;
  try {
    let last = 0;
    const out = processVoiceChannel(input, sampleRate, params, channelIndex, (f) => {
      if (f - last > 0.02) {
        last = f;
        self.postMessage({ id, type: 'progress', value: f });
      }
    });
    self.postMessage({ id, type: 'done', output: out }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String((err && err.message) || err) });
  }
};
