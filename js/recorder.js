// Enregistrement au micro, en PCM brut (sans compression).
import { getAudioContext } from './player.js';

export class Recorder {
  constructor() {
    this.chunks = [];
    this.length = 0;
    this.level = 0; // niveau crête récent, 0..1
    this.recording = false;
  }

  get sampleRate() {
    return this.ctx ? this.ctx.sampleRate : 48000;
  }

  get seconds() {
    return this.length / this.sampleRate;
  }

  async start() {
    if (!navigator.mediaDevices?.getUserMedia) throw new Error('Micro non disponible dans ce navigateur');
    this.ctx = getAudioContext();
    // Pas de traitement automatique : on veut le son tel quel.
    this.stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
    });
    if (this.ctx.state === 'suspended') await this.ctx.resume();
    this.source = this.ctx.createMediaStreamSource(this.stream);
    this.chunks = [];
    this.length = 0;
    const onData = (chans) => {
      if (!this.recording) return;
      this.chunks.push(chans);
      this.length += chans[0].length;
      let peak = 0;
      for (const ch of chans) for (let i = 0; i < ch.length; i++) peak = Math.max(peak, Math.abs(ch[i]));
      this.level = Math.max(peak, this.level * 0.92);
    };
    // Le nœud doit être relié à la sortie pour tourner : on passe par un volume nul.
    this.mute = this.ctx.createGain();
    this.mute.gain.value = 0;
    this.mute.connect(this.ctx.destination);
    if (this.ctx.audioWorklet) {
      await this.ctx.audioWorklet.addModule(new URL('./rec-worklet.js', import.meta.url));
      this.node = new AudioWorkletNode(this.ctx, 'atelier-recorder');
      this.node.port.onmessage = (e) => onData(e.data);
    } else {
      this.node = this.ctx.createScriptProcessor(4096, 2, 2);
      this.node.onaudioprocess = (e) => {
        const b = e.inputBuffer;
        const chans = [];
        for (let c = 0; c < b.numberOfChannels; c++) chans.push(b.getChannelData(c).slice(0));
        onData(chans);
      };
    }
    this.source.connect(this.node);
    this.node.connect(this.mute);
    this.recording = true;
  }

  /** Arrête et renvoie les canaux enregistrés. */
  stop() {
    this.recording = false;
    try {
      this.source?.disconnect();
      this.node?.disconnect();
      this.mute?.disconnect();
    } catch { /* déjà déconnecté */ }
    this.stream?.getTracks().forEach((t) => t.stop());
    // Un micro d'iPhone est mono ; si deux canaux identiques arrivent, on garde le premier.
    const numCh = Math.max(1, ...this.chunks.map((c) => c.length));
    const out = [];
    for (let c = 0; c < numCh; c++) {
      const data = new Float32Array(this.length);
      let o = 0;
      for (const chunk of this.chunks) {
        const ch = chunk[Math.min(c, chunk.length - 1)];
        data.set(ch, o);
        o += ch.length;
      }
      out.push(data);
    }
    this.chunks = [];
    if (out.length === 2 && out[0].every((v, i) => v === out[1][i])) out.pop();
    return out;
  }
}
