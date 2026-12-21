// Panneaux « Voix » et « Effets » : réglages, aperçu en boucle, application.
import {
  EFFECTS, VOICE_SLIDERS, VOICE_SLIDERS_MORE, VOICE_PRESETS,
  loadUserPresets, saveUserPresets, voiceProcess, eqResponse,
} from './fx.js';
import { DEFAULT_VOICE } from './dsp/voice.js';
import { getAudioContext } from './player.js';
import { formatTime } from './waveform.js';
import { levels, autoThreshold, findSilences, rangesWithoutSilences, piecesBetweenSilences } from './dsp/silence.js';

const PREVIEW_SECONDS = 8;
const FADE_DEFAULT_SECONDS = 3;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function formatValue(def, v) {
  if (def.pct) {
    const n = Math.round(v * 100);
    return `${def.signed && n > 0 ? '+' : ''}${n} %`;
  }
  const decimals = def.step < 0.1 ? 2 : def.step < 1 ? 1 : 0;
  const n = Number(v).toFixed(decimals).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '').replace('.', ',');
  return `${def.signed && v > 0 ? '+' : ''}${n}${def.unit ? ` ${def.unit.trim()}` : ''}`;
}

/** Dessine la courbe de l'égaliseur (de 20 Hz à 20 kHz, ±15 dB). */
function drawEqCurve(canvas, values, sr) {
  const dpr = window.devicePixelRatio || 1;
  const w = canvas.clientWidth || 300;
  const h = canvas.clientHeight || 90;
  canvas.width = Math.round(w * dpr);
  canvas.height = Math.round(h * dpr);
  const g = canvas.getContext('2d');
  g.scale(dpr, dpr);
  const css = getComputedStyle(canvas);
  const accent = css.getPropertyValue('--accent').trim() || '#ff8a3d';
  const muted = css.getPropertyValue('--muted').trim() || '#888';
  const fx = (f) => (Math.log10(f / 20) / 3) * w;
  const fy = (db) => h / 2 - (db / 16) * (h / 2);
  g.strokeStyle = muted;
  g.globalAlpha = 0.35;
  g.lineWidth = 1;
  g.font = '10px -apple-system, system-ui, sans-serif';
  g.fillStyle = muted;
  for (const [f, label] of [[100, '100'], [1000, '1k'], [10000, '10k']]) {
    g.beginPath(); g.moveTo(fx(f), 0); g.lineTo(fx(f), h); g.stroke();
    g.fillText(label, fx(f) + 3, h - 4);
  }
  g.beginPath(); g.moveTo(0, fy(0)); g.lineTo(w, fy(0)); g.stroke();
  g.globalAlpha = 1;
  g.strokeStyle = accent;
  g.lineWidth = 2.5;
  g.beginPath();
  for (let x = 0; x <= w; x += 2) {
    const f = 20 * 10 ** ((3 * x) / w);
    const y = fy(Math.max(-16, Math.min(16, eqResponse(values, f, sr))));
    if (x === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.stroke();
}

function sliderHtml(def, value) {
  return `
    <div class="slider" data-id="${def.id}">
      <div class="slider-top"><span>${esc(def.label)}</span><output>${esc(formatValue(def, value))}</output></div>
      <input type="range" min="${def.min}" max="${def.max}" step="${def.step}" value="${value}" aria-label="${esc(def.label)}">
      ${def.left ? `<div class="slider-ends"><span>${esc(def.left)}</span><span>${esc(def.right)}</span></div>` : ''}
    </div>`;
}

/** Lecture en boucle d'un court extrait, avec échange du son sans couper. */
class PreviewPlayer {
  constructor() {
    this.node = null;
    this.buffer = null;
  }

  get playing() {
    return !!this.node;
  }

  _make(channels, sr) {
    const ctx = getAudioContext();
    const buf = ctx.createBuffer(channels.length, Math.max(1, channels[0].length), sr);
    channels.forEach((ch, i) => buf.copyToChannel(ch, i));
    return buf;
  }

  play(channels, sr, offsetFraction = 0) {
    const ctx = getAudioContext();
    this.stop();
    this.buffer = this._make(channels, sr);
    const node = ctx.createBufferSource();
    node.buffer = this.buffer;
    node.loop = true;
    node.connect(ctx.destination);
    const offset = (offsetFraction % 1) * this.buffer.duration;
    node.start(0, offset);
    this.node = node;
    this.startedAt = ctx.currentTime - offset;
  }

  /** Position dans la boucle, de 0 à 1. */
  get fraction() {
    if (!this.node) return 0;
    const ctx = getAudioContext();
    return ((ctx.currentTime - this.startedAt) / this.buffer.duration) % 1;
  }

  swap(channels, sr) {
    if (!this.node) return;
    this.play(channels, sr, this.fraction);
  }

  stop() {
    if (this.node) {
      try { this.node.stop(); } catch (_) { /* déjà arrêté */ }
      this.node.disconnect();
    }
    this.node = null;
  }
}

export class Panels {
  /**
   * host : {
   *   track(), selection(), cursor(),
   *   apply(a, b, channels, label),   // remplace [a, b) par les canaux
   *   stopMain(), toast(msg), progress(text, fraction|null), idle(),
   *   keepRanges(ranges, label),      // garde seulement ces plages
   *   exportPieces(pieces),           // exporte chaque morceau dans un fichier
   * }
   */
  constructor(dialog, host) {
    this.dialog = dialog;
    this.host = host;
    this.preview = new PreviewPlayer();
    this.voice = { ...DEFAULT_VOICE };
    this.voicePreset = 'Naturelle';
    this.userPresets = loadUserPresets();
    this.job = null;
    dialog.addEventListener('close', () => this._cleanup());
    dialog.addEventListener('click', (e) => {
      if (e.target === dialog) dialog.close(); // toucher à côté ferme le panneau
    });
  }

  // ---------- Commun ----------

  _range(effect) {
    const t = this.host.track();
    const sel = this.host.selection();
    if (sel) return { a: sel.a, b: sel.b, label: `la sélection (${formatTime((sel.b - sel.a) / t.sampleRate)})` };
    const fadeLen = Math.min(t.length, Math.round(FADE_DEFAULT_SECONDS * t.sampleRate));
    if (effect?.range === 'start') return { a: 0, b: fadeLen, label: `les ${FADE_DEFAULT_SECONDS} premières secondes` };
    if (effect?.range === 'end') return { a: t.length - fadeLen, b: t.length, label: `les ${FADE_DEFAULT_SECONDS} dernières secondes` };
    return { a: 0, b: t.length, label: `tout le fichier (${formatTime(t.duration)})` };
  }

  _previewRange() {
    const t = this.host.track();
    const sel = this.host.selection();
    const max = Math.round(PREVIEW_SECONDS * t.sampleRate);
    if (sel) return [sel.a, Math.min(sel.b, sel.a + max)];
    let a = this.host.cursor();
    if (t.length - a < t.sampleRate) a = 0;
    return [a, Math.min(t.length, a + max)];
  }

  _open(html) {
    this._cleanup();
    this.host.stopMain();
    // Contenu neuf à chaque ouverture : les écouteurs d'événements partent avec l'ancien.
    this.dialog.innerHTML = `<div class="sheet-body">${html}</div>`;
    if (!this.dialog.open) this.dialog.showModal();
    this.dialog.querySelector('[data-close]')?.addEventListener('click', () => this.dialog.close());
    return this.dialog.firstElementChild;
  }

  _cleanup() {
    this.preview.stop();
    this.job?.cancel();
    this.job = null;
    clearTimeout(this._debounce);
    this._previewSource = null;
    this._previewProcessed = null;
  }

  /** Prépare l'aperçu : extrait d'origine + bouton lecture + avant/après. */
  _setupPreview(process) {
    const t = this.host.track();
    const [a, b] = this._previewRange();
    this._previewSource = t.render(a, b);
    this._previewProcessed = null;
    this._previewVersion = 0;
    this._showOriginal = false;
    const btn = this.dialog.querySelector('[data-preview]');
    const status = this.dialog.querySelector('[data-preview-status]');
    const ab = this.dialog.querySelectorAll('[data-ab]');

    const render = async () => {
      const version = ++this._previewVersion;
      this.job?.cancel();
      status.textContent = 'Calcul…';
      const job = process(this._previewSource, t.sampleRate, () => {});
      this.job = job;
      try {
        const out = await job.promise;
        if (version !== this._previewVersion) return;
        this._previewProcessed = out;
        status.textContent = '';
        if (this.preview.playing && !this._showOriginal) this.preview.swap(out, t.sampleRate);
        else if (this._wantPlay) {
          this._wantPlay = false;
          this.preview.play(this._showOriginal ? this._previewSource : out, t.sampleRate);
        }
      } catch (err) {
        if (err.name !== 'AbortError') {
          console.error(err);
          status.textContent = 'Erreur';
        }
      }
    };

    this._schedulePreview = () => {
      this._previewProcessed = null;
      clearTimeout(this._debounce);
      if (this.preview.playing || this._wantPlay) this._debounce = setTimeout(render, 180);
    };

    const updateBtn = () => {
      btn.textContent = this.preview.playing || this._wantPlay ? '■ Arrêter l’écoute' : '▶ Écouter un extrait';
      btn.classList.toggle('on', this.preview.playing || this._wantPlay);
    };

    btn.addEventListener('click', () => {
      getAudioContext();
      if (this.preview.playing || this._wantPlay) {
        this._wantPlay = false;
        this.preview.stop();
      } else if (this._showOriginal) {
        this.preview.play(this._previewSource, t.sampleRate);
      } else if (this._previewProcessed) {
        this.preview.play(this._previewProcessed, t.sampleRate);
      } else {
        this._wantPlay = true;
        render().then(updateBtn);
      }
      updateBtn();
    });

    ab.forEach((el) => el.addEventListener('change', () => {
      this._showOriginal = el.value === 'before' && el.checked;
      if (!this.preview.playing) return;
      if (this._showOriginal) this.preview.swap(this._previewSource, t.sampleRate);
      else if (this._previewProcessed) this.preview.swap(this._previewProcessed, t.sampleRate);
      else render();
    }));
  }

  async _apply(effectName, process, effect) {
    const t = this.host.track();
    const { a, b } = this._range(effect);
    if (b <= a) return this.host.toast('Rien à traiter');
    this.preview.stop();
    this.dialog.close();
    this.host.progress(`${effectName}…`, 0);
    try {
      const job = process(t.render(a, b), t.sampleRate, (f) => this.host.progress(`${effectName}…`, f));
      const out = await job.promise;
      this.host.apply(a, b, out, effectName);
      this.host.toast(`${effectName} appliqué`);
    } catch (err) {
      console.error(err);
      this.host.toast('Le traitement a échoué');
    } finally {
      this.host.idle();
    }
  }

  // ---------- Panneau Voix ----------

  openVoice() {
    const range = this._range();
    const groups = [...new Set(VOICE_PRESETS.map((p) => p.group))];
    const chip = (p, user = false) => `
      <button type="button" class="chip${p.name === this.voicePreset ? ' on' : ''}" data-preset="${esc(p.name)}" data-user="${user ? 1 : 0}">
        ${esc(p.name)}${user ? '<span class="chip-x" data-delete aria-label="Supprimer">×</span>' : ''}
      </button>`;
    this._open(`
      <div class="sheet-head">
        <h2>Voix</h2>
        <button type="button" class="btn icon small" data-close aria-label="Fermer">✕</button>
      </div>
      <p class="sheet-sub">S’applique à ${esc(range.label)}</p>
      ${groups.map((g) => `
        <div class="chip-group"><div class="chip-label">${esc(g)}</div>
          <div class="chips">${VOICE_PRESETS.filter((p) => p.group === g).map((p) => chip(p)).join('')}</div>
        </div>`).join('')}
      <div class="chip-group" data-user-group ${this.userPresets.length ? '' : 'hidden'}><div class="chip-label">Mes réglages</div>
        <div class="chips" data-user-chips>${this.userPresets.map((p) => chip(p, true)).join('')}</div>
      </div>
      <div class="sliders">${VOICE_SLIDERS.map((d) => sliderHtml(d, this.voice[d.id])).join('')}</div>
      <details class="more"><summary>Plus de réglages</summary>
        <div class="sliders">${VOICE_SLIDERS_MORE.map((d) => sliderHtml(d, this.voice[d.id])).join('')}</div>
      </details>
      <div class="sheet-foot">
      <div class="preview-bar">
        <button type="button" class="btn" data-preview>▶ Écouter un extrait</button>
        <div class="seg small"><label><input type="radio" name="ab" value="before" data-ab><span>Avant</span></label><label><input type="radio" name="ab" value="after" data-ab checked><span>Après</span></label></div>
        <span class="preview-status" data-preview-status></span>
      </div>
      <div class="save-row" data-save-row hidden>
        <input type="text" maxlength="24" placeholder="Nom du réglage" data-save-name>
        <button type="button" class="btn" data-save-ok>OK</button>
      </div>
      <div class="actions">
        <button type="button" class="btn" data-save>Enregistrer le réglage</button>
        <button type="button" class="btn primary" data-apply>Appliquer</button>
      </div>
      </div>`);

    const d = this.dialog.firstElementChild;
    const process = (ch, sr, onp) => voiceProcess(ch, sr, this.voice, onp);
    this._setupPreview(process);

    const syncSliders = () => {
      for (const def of [...VOICE_SLIDERS, ...VOICE_SLIDERS_MORE]) {
        const row = d.querySelector(`.slider[data-id="${def.id}"]`);
        row.querySelector('input').value = this.voice[def.id];
        row.querySelector('output').textContent = formatValue(def, this.voice[def.id]);
      }
    };

    const selectChip = (name) => {
      this.voicePreset = name;
      d.querySelectorAll('.chip').forEach((c) => c.classList.toggle('on', c.dataset.preset === name));
    };

    d.addEventListener('click', (e) => {
      const del = e.target.closest('[data-delete]');
      const c = e.target.closest('.chip');
      if (del && c) {
        e.stopPropagation();
        this.userPresets = this.userPresets.filter((p) => p.name !== c.dataset.preset);
        saveUserPresets(this.userPresets);
        c.remove();
        d.querySelector('[data-user-group]').hidden = this.userPresets.length === 0;
        return;
      }
      if (!c) return;
      const list = c.dataset.user === '1' ? this.userPresets : VOICE_PRESETS;
      const preset = list.find((p) => p.name === c.dataset.preset);
      if (!preset) return;
      this.voice = { ...DEFAULT_VOICE, ...preset.values };
      selectChip(preset.name);
      syncSliders();
      this._schedulePreview();
    });

    d.querySelectorAll('.slider input').forEach((input) => {
      input.addEventListener('input', () => {
        const id = input.closest('.slider').dataset.id;
        const def = [...VOICE_SLIDERS, ...VOICE_SLIDERS_MORE].find((x) => x.id === id);
        this.voice[id] = Number(input.value);
        input.closest('.slider').querySelector('output').textContent = formatValue(def, this.voice[id]);
        selectChip(null);
        this._schedulePreview();
      });
    });

    d.querySelector('[data-save]').addEventListener('click', () => {
      const row = d.querySelector('[data-save-row]');
      row.hidden = false;
      row.querySelector('input').focus();
    });
    d.querySelector('[data-save-ok]').addEventListener('click', () => {
      const name = d.querySelector('[data-save-name]').value.trim();
      if (!name) return;
      const values = {};
      for (const [k, v] of Object.entries(this.voice)) if (v !== DEFAULT_VOICE[k]) values[k] = v;
      this.userPresets = [...this.userPresets.filter((p) => p.name !== name), { name, values }];
      const ok = saveUserPresets(this.userPresets);
      const box = d.querySelector('[data-user-chips]');
      box.innerHTML = this.userPresets.map((p) => chip(p, true)).join('');
      d.querySelector('[data-user-group]').hidden = false;
      d.querySelector('[data-save-row]').hidden = true;
      selectChip(name);
      this.host.toast(ok ? `Réglage « ${name} » enregistré` : 'Réglage gardé pour cette session seulement');
    });

    d.querySelector('[data-apply]').addEventListener('click', () => this._apply('Voix', process));
  }

  // ---------- Panneau Silences ----------

  openSilences() {
    const t = this.host.track();
    if (!t.length) return;
    this.host.progress('Analyse…', null);
    // Analyse du niveau sonore, une seule fois à l'ouverture.
    const lv = levels((a, b) => t.render(a, b), t.length, t.sampleRate);
    this.host.idle();
    const auto = Math.round(autoThreshold(lv.db));
    const v = { mode: 'shorten', threshold: auto, minSilence: 0.6, keep: 0.3, margin: 0.15 };
    const sliders = {
      threshold: { id: 'threshold', label: 'Seuil du silence', left: 'Strict', right: 'Large', min: -70, max: -20, step: 1, unit: 'dB' },
      minSilence: { id: 'minSilence', label: 'Durée minimale d’un silence', min: 0.2, max: 3, step: 0.1, unit: 's' },
      keep: { id: 'keep', label: 'Silence gardé entre deux sons', min: 0, max: 1.5, step: 0.05, unit: 's' },
      margin: { id: 'margin', label: 'Marge autour de chaque morceau', min: 0, max: 1, step: 0.05, unit: 's' },
    };
    const d = this._open(`
      <div class="sheet-head">
        <h2>Silences</h2>
        <button type="button" class="btn icon small" data-close aria-label="Fermer">✕</button>
      </div>
      <div class="seg" style="margin-bottom:10px">
        <label><input type="radio" name="silmode" value="shorten" checked><span>Raccourcir les silences</span></label>
        <label><input type="radio" name="silmode" value="split"><span>Découper en fichiers</span></label>
      </div>
      <canvas class="sil-map" data-map></canvas>
      <p class="sil-info" data-info></p>
      <div class="sliders">
        ${sliderHtml(sliders.threshold, v.threshold)}
        ${sliderHtml(sliders.minSilence, v.minSilence)}
        <div data-only="shorten">${sliderHtml(sliders.keep, v.keep)}</div>
        <div data-only="split" hidden>${sliderHtml(sliders.margin, v.margin)}</div>
      </div>
      <p class="sheet-sub">Seuil réglé automatiquement d’après le bruit de fond (${auto} dB).</p>
      <div class="sheet-foot">
        <div class="actions">
          <button type="button" class="btn primary" data-apply>Raccourcir les silences</button>
        </div>
      </div>`);

    const canvas = d.querySelector('[data-map]');
    const info = d.querySelector('[data-info]');
    const applyBtn = d.querySelector('[data-apply]');
    let result = null;

    const draw = () => {
      const dpr = window.devicePixelRatio || 1;
      const W = Math.max(1, Math.round(canvas.clientWidth * dpr));
      const H = Math.max(1, Math.round(canvas.clientHeight * dpr));
      canvas.width = W;
      canvas.height = H;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#10121a';
      ctx.fillRect(0, 0, W, H);
      const total = t.length;
      const x = (s) => (s / total) * W;
      if (v.mode === 'shorten') {
        ctx.fillStyle = 'rgba(255, 93, 93, 0.35)';
        for (const r of result.silences) ctx.fillRect(x(r.a), 0, Math.max(1, x(r.b) - x(r.a)), H);
      } else {
        result.pieces.forEach((p, i) => {
          ctx.fillStyle = i % 2 ? 'rgba(90, 209, 196, 0.16)' : 'rgba(255, 138, 61, 0.2)';
          ctx.fillRect(x(p.a), 0, Math.max(1, x(p.b) - x(p.a)), H);
        });
      }
      ctx.fillStyle = '#5ad1c4';
      const mid = H / 2;
      for (let px = 0; px < W; px++) {
        const [lo, hi] = t.minMax((px / W) * total, ((px + 1) / W) * total);
        ctx.fillRect(px, mid - hi * (mid - 2), 1, Math.max(1, (hi - lo) * (mid - 2)));
      }
      if (v.mode === 'split') {
        ctx.fillStyle = '#eef0f5';
        ctx.font = `${11 * dpr}px -apple-system, system-ui, sans-serif`;
        result.pieces.forEach((p, i) => {
          ctx.fillRect(x(p.a), 0, Math.max(1, dpr), H);
          if (x(p.b) - x(p.a) > 14 * dpr) ctx.fillText(String(i + 1), x(p.a) + 3 * dpr, 13 * dpr);
        });
      }
    };

    const update = () => {
      const silences = findSilences(lv, t.length, t.sampleRate, v.threshold, v.minSilence);
      if (v.mode === 'shorten') {
        const ranges = rangesWithoutSilences(silences, t.length, t.sampleRate, v.keep);
        const kept = ranges.reduce((a, r) => a + r.b - r.a, 0);
        result = { silences, ranges };
        const saved = (t.length - kept) / t.sampleRate;
        info.textContent = silences.length
          ? `${silences.length} silence${silences.length > 1 ? 's' : ''} trouvé${silences.length > 1 ? 's' : ''} · ${formatTime(saved)} gagnées · nouvelle durée ${formatTime(kept / t.sampleRate)}`
          : 'Aucun silence trouvé avec ces réglages';
        applyBtn.disabled = !silences.length || saved < 0.01;
        applyBtn.textContent = 'Raccourcir les silences';
      } else {
        const pieces = piecesBetweenSilences(silences, t.length, t.sampleRate, v.margin, Math.max(0.5, v.minSilence));
        result = { silences, pieces };
        info.textContent = `${pieces.length} morceau${pieces.length > 1 ? 'x' : ''}`;
        applyBtn.disabled = pieces.length < 2;
        applyBtn.textContent = pieces.length > 1 ? `Exporter ${pieces.length} fichiers…` : 'Un seul morceau';
      }
      draw();
    };

    d.querySelectorAll('input[name="silmode"]').forEach((r) => r.addEventListener('change', () => {
      v.mode = r.value;
      d.querySelectorAll('[data-only]').forEach((el) => { el.hidden = el.dataset.only !== v.mode; });
      update();
    }));
    d.querySelectorAll('.slider input').forEach((input) => input.addEventListener('input', () => {
      const id = input.closest('.slider').dataset.id;
      v[id] = Number(input.value);
      input.closest('.slider').querySelector('output').textContent = formatValue(sliders[id], v[id]);
      update();
    }));
    applyBtn.addEventListener('click', () => {
      this.dialog.close();
      if (v.mode === 'shorten') {
        this.host.keepRanges(result.ranges, 'Raccourcir les silences');
        this.host.toast('Silences raccourcis');
      } else {
        this.host.exportPieces(result.pieces);
      }
    });
    requestAnimationFrame(update);
  }

  // ---------- Panneau Effets ----------

  openEffects() {
    this._open(`
      <div class="sheet-head">
        <h2>Effets</h2>
        <button type="button" class="btn icon small" data-close aria-label="Fermer">✕</button>
      </div>
      <p class="sheet-sub">S’applique à ${esc(this._range().label)}</p>
      <div class="fx-grid">
        ${EFFECTS.map((e) => `
          <button type="button" class="fx-tile" data-fx="${e.id}">
            <span class="fx-icon">${e.icon}</span>
            <span class="fx-name">${esc(e.name)}</span>
            <span class="fx-hint">${esc(e.hint)}</span>
          </button>`).join('')}
      </div>`);
    this.dialog.querySelectorAll('[data-fx]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const effect = EFFECTS.find((e) => e.id === btn.dataset.fx);
        if (effect.instant) {
          this._apply(effect.name, (ch, sr, onp) => effect.process(ch, sr, {}, onp), effect);
        } else {
          this._openEffect(effect);
        }
      });
    });
  }

  _openEffect(effect) {
    const values = {};
    for (const p of effect.params || []) values[p.id] = p.value;
    for (const t of effect.toggles || []) values[t.id] = t.value;
    this._open(`
      <div class="sheet-head">
        <button type="button" class="btn icon small" data-back aria-label="Retour">‹</button>
        <h2>${esc(effect.name)}</h2>
        <button type="button" class="btn icon small" data-close aria-label="Fermer">✕</button>
      </div>
      <p class="sheet-sub">S’applique à ${esc(this._range(effect).label)}</p>
      ${effect.presets ? `<div class="chips fx-presets">${effect.presets.map((p) => `<button type="button" class="chip" data-fx-preset="${esc(p.name)}">${esc(p.name)}</button>`).join('')}</div>` : ''}
      ${effect.curve ? '<canvas class="eq-curve" data-curve></canvas>' : ''}
      <div class="sliders">${(effect.params || []).map((d) => sliderHtml(d, values[d.id])).join('')}</div>
      ${(effect.toggles || []).map((t) => `
        <label class="toggle"><input type="checkbox" data-toggle="${t.id}" ${values[t.id] ? 'checked' : ''}><span>${esc(t.label)}</span></label>`).join('')}
      ${effect.note ? `<p class="sheet-sub">${esc(effect.note)}</p>` : ''}
      <div class="sheet-foot">
      <div class="preview-bar">
        <button type="button" class="btn" data-preview>▶ Écouter un extrait</button>
        <div class="seg small"><label><input type="radio" name="ab" value="before" data-ab><span>Avant</span></label><label><input type="radio" name="ab" value="after" data-ab checked><span>Après</span></label></div>
        <span class="preview-status" data-preview-status></span>
      </div>
      <div class="actions">
        <button type="button" class="btn primary" data-apply>Appliquer</button>
      </div>
      </div>`);
    const d = this.dialog.firstElementChild;
    const process = (ch, sr, onp) => effect.process(ch, sr, values, onp);
    this._setupPreview(process);
    d.querySelector('[data-back]').addEventListener('click', () => this.openEffects());
    const curve = d.querySelector('[data-curve]');
    const drawCurve = () => curve && drawEqCurve(curve, values, this.host.track().sampleRate);
    drawCurve();
    const syncSliders = () => {
      for (const def of effect.params || []) {
        const row = d.querySelector(`.slider[data-id="${def.id}"]`);
        row.querySelector('input').value = values[def.id];
        row.querySelector('output').textContent = formatValue(def, values[def.id]);
      }
    };
    d.querySelectorAll('[data-fx-preset]').forEach((btn) => btn.addEventListener('click', () => {
      const preset = effect.presets.find((p) => p.name === btn.dataset.fxPreset);
      Object.assign(values, preset.values);
      d.querySelectorAll('[data-fx-preset]').forEach((b) => b.classList.toggle('on', b === btn));
      syncSliders();
      drawCurve();
      this._schedulePreview();
    }));
    d.querySelectorAll('.slider input').forEach((input) => {
      input.addEventListener('input', () => {
        const id = input.closest('.slider').dataset.id;
        const def = effect.params.find((x) => x.id === id);
        values[id] = Number(input.value);
        input.closest('.slider').querySelector('output').textContent = formatValue(def, values[id]);
        d.querySelectorAll('[data-fx-preset]').forEach((b) => b.classList.remove('on'));
        drawCurve();
        this._schedulePreview();
      });
    });
    d.querySelectorAll('[data-toggle]').forEach((el) => el.addEventListener('change', () => {
      values[el.dataset.toggle] = el.checked;
      this._schedulePreview();
    }));
    d.querySelector('[data-apply]').addEventListener('click', () => this._apply(effect.name, process, effect));
  }
}
