// Worker de traitement : transforme un canal sans figer l'écran.
import { processVoiceChannel } from './dsp/voice.js';
import { denoiseChannel } from './dsp/denoise.js';

self.onmessage = (e) => {
  const { id, kind = 'voice', input, mono, sampleRate, params, channelIndex } = e.data;
  try {
    let last = 0;
    const report = (f) => {
      if (f - last > 0.02) {
        last = f;
        self.postMessage({ id, type: 'progress', value: f });
      }
    };
    const out = kind === 'denoise'
      ? denoiseChannel(input, sampleRate, params.strength, null, report)
      : processVoiceChannel(input, sampleRate, params, channelIndex, report, mono || input);
    self.postMessage({ id, type: 'done', output: out }, [out.buffer]);
  } catch (err) {
    self.postMessage({ id, type: 'error', message: String((err && err.message) || err) });
  }
};
