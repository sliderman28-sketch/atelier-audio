// Panneaux « Voix » et « Effets » : réglages, aperçu en boucle, application.
import {
  EFFECTS, VOICE_SLIDERS, VOICE_SLIDERS_MORE, VOICE_PRESETS,
  loadUserPresets, saveUserPresets, voiceProcess,
} from './fx.js';
import { DEFAULT_VOICE } from './dsp/voice.js';
import { getAudioContext } from './player.js';
import { formatTime } from './waveform.js';

const PREVIEW_SECONDS = 8;
const FADE_DEFAULT_SECONDS = 3;

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function formatValue(def, v) {
  if (def.pct) {
    const n = Math.round(v * 100);
    return `${def.signed && n > 0 ? '+' : ''}${n} %`;
  }
  const n = Number(v).toFixed(def.step < 1 ? 1 : 0).replace(/\.0$/, '');
  return `${def.signed && v > 0 ? '+' : ''}${n}${def.unit ? ` ${def.unit.trim()}` : ''}`;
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
   *   stopMain(), toast(msg), progress(text, fraction|null), idle()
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
      <div class="sliders">${(effect.params || []).map((d) => sliderHtml(d, values[d.id])).join('')}</div>
      ${(effect.toggles || []).map((t) => `
        <label class="toggle"><input type="checkbox" data-toggle="${t.id}" ${values[t.id] ? 'checked' : ''}><span>${esc(t.label)}</span></label>`).join('')}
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
    d.querySelectorAll('.slider input').forEach((input) => {
      input.addEventListener('input', () => {
        const id = input.closest('.slider').dataset.id;
        const def = effect.params.find((x) => x.id === id);
        values[id] = Number(input.value);
        input.closest('.slider').querySelector('output').textContent = formatValue(def, values[id]);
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
