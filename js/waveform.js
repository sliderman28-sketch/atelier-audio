// Affichage de la forme d'onde et gestes tactiles.
//  - 1 doigt : sélectionner (ou déplacer un bord de la sélection)
//  - toucher bref : placer le curseur
//  - 2 doigts : zoomer (pincer) et se déplacer
//  - mini-carte : glisser pour naviguer

const EDGE_GRAB_PX = 22;
const TAP_MOVE_PX = 8;

export function formatTime(seconds, precise = true) {
  if (!isFinite(seconds)) seconds = 0;
  const neg = seconds < 0;
  seconds = Math.abs(seconds);
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  const ss = precise ? s.toFixed(2).padStart(5, '0') : String(Math.floor(s)).padStart(2, '0');
  return `${neg ? '-' : ''}${m}:${ss}`;
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

export class WaveView {
  constructor(canvas, overview, track) {
    this.canvas = canvas;
    this.overview = overview;
    this.track = track;
    this.viewStart = 0; // premier échantillon affiché
    this.spp = 1000; // échantillons par pixel CSS
    this.cursor = 0;
    this.selection = null; // { a, b } avec a < b
    this.playhead = null;
    this.onchange = null; // sélection / curseur modifiés
    this._pointers = new Map();
    this._dirty = true;
    this._bindGestures();
    this._bindOverview();
    new ResizeObserver(() => this.resize()).observe(canvas);
    new ResizeObserver(() => this.resize()).observe(overview);
    const loop = () => {
      if (this._dirty) this._draw();
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
  }

  get width() {
    return this.canvas.clientWidth || 1;
  }

  invalidate() {
    this._dirty = true;
  }

  resize() {
    const dpr = window.devicePixelRatio || 1;
    for (const c of [this.canvas, this.overview]) {
      c.width = Math.max(1, Math.round(c.clientWidth * dpr));
      c.height = Math.max(1, Math.round(c.clientHeight * dpr));
    }
    this._clampView();
    this.invalidate();
  }

  // ----- Vue -----

  get maxSpp() {
    return Math.max(1, this.track.length / this.width);
  }

  _clampView() {
    this.spp = Math.min(Math.max(this.spp, 0.05), Math.max(this.maxSpp, 0.05));
    const visible = this.width * this.spp;
    this.viewStart = Math.max(0, Math.min(this.viewStart, this.track.length - visible));
  }

  fit() {
    this.spp = this.maxSpp;
    this.viewStart = 0;
    this._clampView();
    this.invalidate();
  }

  zoomAt(factor, x = this.width / 2) {
    const sample = this.viewStart + x * this.spp;
    this.spp /= factor;
    this._clampView();
    this.viewStart = sample - x * this.spp;
    this._clampView();
    this.invalidate();
  }

  zoomToSelection() {
    if (!this.selection) return;
    const { a, b } = this.selection;
    const margin = (b - a) * 0.05;
    this.spp = (b - a + 2 * margin) / this.width;
    this._clampView();
    this.viewStart = a - margin;
    this._clampView();
    this.invalidate();
  }

  /** Fait défiler pour que l'échantillon soit visible. */
  reveal(sample) {
    const visible = this.width * this.spp;
    if (sample < this.viewStart || sample > this.viewStart + visible) {
      this.viewStart = sample - visible * 0.1;
      this._clampView();
      this.invalidate();
    }
  }

  xToSample(x) {
    return Math.round(Math.max(0, Math.min(this.track.length, this.viewStart + x * this.spp)));
  }

  sampleToX(s) {
    return (s - this.viewStart) / this.spp;
  }

  // ----- Sélection -----

  setSelection(a, b) {
    if (a > b) [a, b] = [b, a];
    a = Math.max(0, Math.min(a, this.track.length));
    b = Math.max(0, Math.min(b, this.track.length));
    this.selection = b > a ? { a, b } : null;
    if (this.selection) this.cursor = a;
    this.invalidate();
    this.onchange?.();
  }

  setCursor(s) {
    this.cursor = Math.max(0, Math.min(s, this.track.length));
    this.selection = null;
    this.invalidate();
    this.onchange?.();
  }

  // ----- Gestes -----

  _bindGestures() {
    const c = this.canvas;
    const local = (e) => {
      const r = c.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };

    c.addEventListener('pointerdown', (e) => {
      c.setPointerCapture(e.pointerId);
      this._pointers.set(e.pointerId, local(e));
      if (this._pointers.size === 1) {
        const { x } = local(e);
        this._gesture = { type: 'pending', startX: x, prevSel: this.selection, prevCursor: this.cursor };
        // Saisie d'un bord de la sélection existante ?
        if (this.selection) {
          const xa = this.sampleToX(this.selection.a);
          const xb = this.sampleToX(this.selection.b);
          if (Math.abs(x - xa) < EDGE_GRAB_PX) this._gesture = { type: 'edge', fixed: this.selection.b };
          else if (Math.abs(x - xb) < EDGE_GRAB_PX) this._gesture = { type: 'edge', fixed: this.selection.a };
        }
      } else if (this._pointers.size === 2) {
        // Passage au pincement : on annule la sélection en cours.
        if (this._gesture && this._gesture.type !== 'pinch' && this._gesture.prevSel !== undefined) {
          this.selection = this._gesture.prevSel;
          this.cursor = this._gesture.prevCursor;
        }
        const [p1, p2] = [...this._pointers.values()];
        const cx = (p1.x + p2.x) / 2;
        this._gesture = {
          type: 'pinch',
          d0: Math.max(20, Math.abs(p1.x - p2.x)),
          spp0: this.spp,
          anchor: this.viewStart + cx * this.spp,
        };
        this.invalidate();
      }
    });

    c.addEventListener('pointermove', (e) => {
      if (!this._pointers.has(e.pointerId)) return;
      this._pointers.set(e.pointerId, local(e));
      const g = this._gesture;
      if (!g) return;
      const { x } = local(e);
      if (g.type === 'pinch' && this._pointers.size >= 2) {
        const [p1, p2] = [...this._pointers.values()];
        const d = Math.max(20, Math.abs(p1.x - p2.x));
        const cx = (p1.x + p2.x) / 2;
        this.spp = g.spp0 * (g.d0 / d);
        this._clampView();
        this.viewStart = g.anchor - cx * this.spp;
        this._clampView();
        this.invalidate();
      } else if (g.type === 'pending') {
        if (Math.abs(x - g.startX) > TAP_MOVE_PX) {
          this._gesture = { type: 'select', anchor: this.xToSample(g.startX), prevSel: g.prevSel, prevCursor: g.prevCursor };
          this.setSelection(this._gesture.anchor, this.xToSample(x));
        }
      } else if (g.type === 'select') {
        this.setSelection(g.anchor, this.xToSample(x));
        this._autoScroll(x);
      } else if (g.type === 'edge') {
        this.setSelection(g.fixed, this.xToSample(x));
        this._autoScroll(x);
      }
    });

    const end = (e) => {
      if (!this._pointers.has(e.pointerId)) return;
      const p = this._pointers.get(e.pointerId);
      this._pointers.delete(e.pointerId);
      const g = this._gesture;
      if (g && g.type === 'pending' && e.type === 'pointerup') {
        this.setCursor(this.xToSample(p.x));
      }
      if (this._pointers.size === 0) this._gesture = null;
      else if (g && g.type === 'pinch') this._gesture = { type: 'idle' };
    };
    c.addEventListener('pointerup', end);
    c.addEventListener('pointercancel', end);

    // Ordinateur : molette = défiler, Ctrl/⌘ + molette ou pincement du pavé = zoomer.
    c.addEventListener('wheel', (e) => {
      e.preventDefault();
      const { x } = local(e);
      if (e.ctrlKey || e.metaKey) {
        this.zoomAt(Math.exp(-e.deltaY * 0.01), x);
      } else {
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
        this.viewStart += delta * this.spp;
        this._clampView();
        this.invalidate();
      }
    }, { passive: false });
  }

  _autoScroll(x) {
    const edge = 24;
    if (x < edge) this.viewStart -= (edge - x) * this.spp * 0.5;
    else if (x > this.width - edge) this.viewStart += (x - (this.width - edge)) * this.spp * 0.5;
    else return;
    this._clampView();
    this.invalidate();
  }

  _bindOverview() {
    const o = this.overview;
    const move = (e) => {
      const r = o.getBoundingClientRect();
      const frac = (e.clientX - r.left) / r.width;
      const visible = this.width * this.spp;
      this.viewStart = frac * this.track.length - visible / 2;
      this._clampView();
      this.invalidate();
    };
    o.addEventListener('pointerdown', (e) => {
      o.setPointerCapture(e.pointerId);
      this._ovDrag = true;
      move(e);
    });
    o.addEventListener('pointermove', (e) => this._ovDrag && move(e));
    const stop = () => { this._ovDrag = false; };
    o.addEventListener('pointerup', stop);
    o.addEventListener('pointercancel', stop);
  }

  // ----- Dessin -----

  _draw() {
    this._dirty = false;
    this._drawMain();
    this._drawOverview();
  }

  _drawMain() {
    const c = this.canvas;
    const ctx = c.getContext('2d');
    const dpr = window.devicePixelRatio || 1;
    const W = c.width, H = c.height;
    const w = W / dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = cssVar('--wave-bg');
    ctx.fillRect(0, 0, W, H);
    ctx.scale(dpr, dpr);
    const h = H / dpr;
    const rulerH = 18;
    const top = rulerH;
    const waveH = h - rulerH;
    const mid = top + waveH / 2;

    if (this.track.length === 0) return;

    // Sélection
    if (this.selection) {
      const xa = Math.max(0, this.sampleToX(this.selection.a));
      const xb = Math.min(w, this.sampleToX(this.selection.b));
      if (xb > xa) {
        ctx.fillStyle = cssVar('--sel-bg');
        ctx.fillRect(xa, top, xb - xa, waveH);
      }
    }

    // Ligne du zéro
    ctx.fillStyle = cssVar('--wave-axis');
    ctx.fillRect(0, Math.round(mid), w, 1);

    // Forme d'onde
    const end = this.track.length;
    ctx.fillStyle = cssVar('--wave');
    const step = 1 / dpr;
    const amp = waveH / 2 - 2;
    if (this.spp < 1.5) {
      // Très zoomé : on relie les échantillons.
      const a = Math.max(0, Math.floor(this.viewStart));
      const b = Math.min(end, Math.ceil(this.viewStart + w * this.spp) + 1);
      const data = this.track.render(a, b);
      ctx.strokeStyle = cssVar('--wave');
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      for (let i = 0; i < b - a; i++) {
        let v = 0;
        for (const ch of data) v += ch[i];
        v /= data.length;
        const x = this.sampleToX(a + i);
        const y = mid - v * amp;
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
      if (this.spp < 0.25) {
        for (let i = 0; i < b - a; i++) {
          let v = 0;
          for (const ch of data) v += ch[i];
          v /= data.length;
          ctx.fillRect(this.sampleToX(a + i) - 2, mid - v * amp - 2, 4, 4);
        }
      }
    } else {
      for (let x = 0; x < w; x += step) {
        const s0 = this.viewStart + x * this.spp;
        if (s0 >= end) break;
        const s1 = Math.min(end, s0 + step * this.spp);
        const [lo, hi] = this.track.minMax(s0, s1);
        const y1 = mid - hi * amp;
        const y2 = mid - lo * amp;
        ctx.fillRect(x, y1, step, Math.max(step, y2 - y1));
      }
    }

    // Bords de la sélection (poignées)
    if (this.selection) {
      ctx.fillStyle = cssVar('--sel-edge');
      for (const s of [this.selection.a, this.selection.b]) {
        const x = this.sampleToX(s);
        if (x >= -2 && x <= w + 2) {
          ctx.fillRect(x - 1, top, 2, waveH);
          ctx.beginPath();
          ctx.arc(x, h - 10, 7, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    } else {
      const x = this.sampleToX(this.cursor);
      ctx.fillStyle = cssVar('--cursor');
      ctx.fillRect(x - 1, top, 2, waveH);
    }

    // Tête de lecture
    if (this.playhead != null) {
      const x = this.sampleToX(this.playhead);
      ctx.fillStyle = cssVar('--playhead');
      ctx.fillRect(x - 1, 0, 2, h);
    }

    this._drawRuler(ctx, w, rulerH);
  }

  _drawRuler(ctx, w, rulerH) {
    const sr = this.track.sampleRate;
    const secPerPx = this.spp / sr;
    const steps = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const tick = steps.find((s) => s / secPerPx >= 70) || 600;
    ctx.fillStyle = cssVar('--ruler-bg');
    ctx.fillRect(0, 0, w, rulerH);
    ctx.fillStyle = cssVar('--ruler-fg');
    ctx.font = '10px -apple-system, system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const t0 = this.viewStart / sr;
    let t = Math.ceil(t0 / tick) * tick;
    const t1 = t0 + w * secPerPx;
    for (; t <= t1; t += tick) {
      const x = (t - t0) / secPerPx;
      ctx.fillRect(x, rulerH - 5, 1, 5);
      const label = tick < 1 ? formatTime(t).replace(/0+$/, '').replace(/\.$/, '') : formatTime(t, false);
      ctx.fillText(label, x + 3, rulerH / 2 - 1);
    }
  }

  _drawOverview() {
    const c = this.overview;
    const ctx = c.getContext('2d');
    const W = c.width, H = c.height;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.fillStyle = cssVar('--ov-bg');
    ctx.fillRect(0, 0, W, H);
    const total = this.track.length;
    if (!total) return;
    const mid = H / 2;
    // Mise en cache : on ne recalcule la mini-carte que si la piste a changé.
    if (this._ovKey !== this.track.segs || this._ovW !== W) {
      this._ovKey = this.track.segs;
      this._ovW = W;
      this._ovPeaks = [];
      for (let x = 0; x < W; x++) {
        this._ovPeaks.push(this.track.minMax((x / W) * total, ((x + 1) / W) * total));
      }
    }
    ctx.fillStyle = cssVar('--ov-wave');
    this._ovPeaks.forEach(([lo, hi], x) => {
      ctx.fillRect(x, mid - hi * (mid - 1), 1, Math.max(1, (hi - lo) * (mid - 1)));
    });
    if (this.selection) {
      ctx.fillStyle = cssVar('--sel-bg');
      const xa = (this.selection.a / total) * W;
      const xb = (this.selection.b / total) * W;
      ctx.fillRect(xa, 0, Math.max(1, xb - xa), H);
    }
    // Fenêtre visible
    const xa = (this.viewStart / total) * W;
    const xw = Math.max(4, ((this.width * this.spp) / total) * W);
    ctx.strokeStyle = cssVar('--ov-window');
    ctx.lineWidth = 2 * (window.devicePixelRatio || 1);
    ctx.strokeRect(xa + 1, 1, xw - 2, H - 2);
    if (this.playhead != null) {
      ctx.fillStyle = cssVar('--playhead');
      ctx.fillRect((this.playhead / total) * W, 0, 2, H);
    }
  }
}
