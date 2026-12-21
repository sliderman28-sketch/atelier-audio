// Lecture de la piste par petits morceaux programmés à l'avance.
// On ne crée jamais un énorme AudioBuffer : important sur iPhone.

const CHUNK_SECONDS = 2;
const LOOKAHEAD_SECONDS = 1.5;

let sharedContext = null;

/** Contexte audio partagé. À appeler depuis un geste de l'utilisateur sur iOS. */
export function getAudioContext() {
  if (!sharedContext) {
    // Sur iOS 17+, « playback » permet d'entendre le son même avec le bouton silencieux activé.
    try {
      if (navigator.audioSession) navigator.audioSession.type = 'playback';
    } catch (_) { /* API absente : rien à faire */ }
    const Ctx = window.AudioContext || window.webkitAudioContext;
    sharedContext = new Ctx();
  }
  if (sharedContext.state === 'suspended') sharedContext.resume();
  return sharedContext;
}

export class Player {
  constructor(track) {
    this.track = track;
    this.playing = false;
    this.loop = false;
    this._nodes = [];
    this._timer = null;
    this.onstop = null;
  }

  /** Lit de from à to (échantillons). Avec loop, recommence au début de la plage. */
  play(from, to, loop = false) {
    this.stop(true);
    const ctx = getAudioContext();
    const total = this.track.length;
    to = Math.min(to ?? total, total);
    from = Math.max(0, Math.min(from, to));
    if (to - from < 1) return;
    this.ctx = ctx;
    this.from = from;
    this.to = to;
    this.loop = loop;
    this.playing = true;
    this._next = from; // prochain échantillon à programmer
    this._t0 = ctx.currentTime + 0.05; // heure de début de la lecture
    this._scheduledUntil = this._t0;
    this._played = 0; // échantillons programmés avant _next (pour la position)
    this._schedule();
    this._timer = setInterval(() => this._schedule(), 250);
  }

  _schedule() {
    if (!this.playing) return;
    const ctx = this.ctx;
    const sr = this.track.sampleRate;
    const chunk = Math.round(CHUNK_SECONDS * sr);
    while (this._scheduledUntil < ctx.currentTime + LOOKAHEAD_SECONDS) {
      if (this._next >= this.to) {
        if (!this.loop) break;
        this._next = this.from;
      }
      const end = Math.min(this._next + chunk, this.to);
      const data = this.track.render(this._next, end);
      const buf = ctx.createBuffer(data.length, end - this._next, sr);
      data.forEach((ch, i) => buf.copyToChannel(ch, i));
      const node = ctx.createBufferSource();
      node.buffer = buf;
      node.connect(ctx.destination);
      node.start(this._scheduledUntil);
      this._nodes.push(node);
      node.onended = () => {
        this._nodes = this._nodes.filter((n) => n !== node);
      };
      this._scheduledUntil += (end - this._next) / sr;
      this._next = end;
    }
    if (!this.loop && this._next >= this.to && ctx.currentTime >= this._scheduledUntil) {
      this.stop();
    }
  }

  /** Position de lecture actuelle (échantillon dans la piste). */
  get position() {
    if (!this.playing) return null;
    const elapsed = Math.max(0, this.ctx.currentTime - this._t0) * this.track.sampleRate;
    const span = this.to - this.from;
    if (this.loop) return this.from + (elapsed % span);
    return Math.min(this.from + elapsed, this.to);
  }

  stop(silent = false) {
    if (this._timer) clearInterval(this._timer);
    this._timer = null;
    for (const n of this._nodes) {
      try { n.stop(); } catch (_) { /* déjà arrêté */ }
    }
    this._nodes = [];
    const was = this.playing;
    this.playing = false;
    if (was && !silent && this.onstop) this.onstop();
  }
}
