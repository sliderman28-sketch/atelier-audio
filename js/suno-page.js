// Page « Prompt Suno » : analyse le morceau ouvert et prépare les champs du mode Avancé de Suno.
import { formatTime } from './waveform.js';
import { GENRES, rankGenres, suggestDescriptors, buildSunoPrompt } from './suno.js';
import { allTags, loadUserTags, saveUserTags, LABEL_FR } from './suno-tags.js';
import { tessituraFor, noteName } from './dsp/analyze.js';

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const LANGUAGES = [
  ['', 'Non précisée'],
  ['French', 'Français'],
  ['English', 'Anglais'],
  ['Spanish', 'Espagnol'],
  ['Italian', 'Italien'],
  ['Portuguese', 'Portugais'],
  ['German', 'Allemand'],
];

/** Mélange mono du morceau, calculé par morceaux de 10 s pour ménager la mémoire. */
function renderMono(track) {
  const n = track.length;
  const out = new Float32Array(n);
  const step = track.sampleRate * 10;
  for (let a = 0; a < n; a += step) {
    const b = Math.min(n, a + step);
    const chans = track.render(a, b);
    const k = 1 / chans.length;
    for (const ch of chans) for (let i = 0; i < ch.length; i++) out[a + i] += ch[i] * k;
  }
  return out;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { /* ignoré */ }
    ta.remove();
    return ok;
  }
}

export class SunoPage {
  /** host : { track(), name(), toast(msg), playRange(a, b), stop() } */
  constructor(dialog, host) {
    this.dialog = dialog;
    this.host = host;
    this.cache = null; // { track, version, result }
    dialog.addEventListener('close', () => {
      this.worker?.terminate();
      this.worker = null;
      host.stop();
    });
  }

  open() {
    const t = this.host.track();
    if (!t || !t.length) return this.host.toast('Ouvrez d’abord un morceau');
    this.dialog.innerHTML = `
      <div class="sheet-body">
        <div class="sheet-head">
          <h2>Prompt Suno</h2>
          <button type="button" class="btn icon small" data-close aria-label="Fermer">✕</button>
        </div>
        <p class="sheet-sub">L’app écoute le morceau ouvert et prépare tous les champs du mode <b>Avancé</b> de Suno, à recopier.</p>
        <div data-start>
          <button type="button" class="btn primary big" data-analyze>Analyser le morceau</button>
          <div class="suno-progress" data-progress hidden><div></div></div>
          <p class="sheet-sub" data-status></p>
        </div>
        <div data-results hidden></div>
      </div>`;
    const d = this.dialog;
    d.querySelector('[data-close]').onclick = () => d.close();
    d.querySelector('[data-analyze]').onclick = () => this.analyze();
    if (!d.open) d.showModal();
    const version = t.undoStack?.length ?? 0;
    if (this.cache && this.cache.track === t && this.cache.version === version) this.showResults(this.cache.result);
  }

  analyze() {
    const t = this.host.track();
    const d = this.dialog;
    const btn = d.querySelector('[data-analyze]');
    const bar = d.querySelector('[data-progress]');
    const status = d.querySelector('[data-status]');
    btn.disabled = true;
    bar.hidden = false;
    status.textContent = 'Écoute du morceau… (quelques secondes par minute de musique)';
    const mono = renderMono(t);
    this.worker?.terminate();
    const w = new Worker(new URL('./analyze-worker.js', import.meta.url), { type: 'module' });
    this.worker = w;
    w.onmessage = (e) => {
      const m = e.data;
      if (m.type === 'progress') bar.firstElementChild.style.width = `${Math.round(m.value * 100)}%`;
      else if (m.type === 'done') {
        w.terminate();
        this.worker = null;
        this.cache = { track: t, version: t.undoStack?.length ?? 0, result: m.result };
        this.showResults(m.result);
      } else if (m.type === 'error') {
        w.terminate();
        btn.disabled = false;
        bar.hidden = true;
        status.textContent = `Analyse impossible : ${m.message}`;
      }
    };
    w.onerror = (e) => {
      btn.disabled = false;
      bar.hidden = true;
      status.textContent = `Analyse impossible : ${e.message || 'erreur'}`;
    };
    w.postMessage({ id: 1, mono, sampleRate: t.sampleRate }, [mono.buffer]);
  }

  showResults(a) {
    const d = this.dialog;
    d.querySelector('[data-start]').hidden = true;
    const box = d.querySelector('[data-results]');
    box.hidden = false;

    const ranked = rankGenres(a);
    const top = ranked.slice(0, 6);
    const state = {
      genres: [top[0].id, top[1].id].filter((id, i) => i === 0 || top[1].score > top[0].score * 0.75),
      descriptors: null,
      vocals: a.vocals.present ? a.vocals.gender || 'female' : 'none',
      language: 'French',
      sections: a.sections.map((s) => ({ ...s })),
      title: this.host.name() || '',
      hints: true,
    };
    const descriptors = () => suggestDescriptors(a, GENRES.find((g) => g.id === state.genres[0]));
    state.descriptors = descriptors().filter((x) => x.on).map((x) => x.text);
    const portrait = a.vocals.portrait;
    const traits = portrait ? portrait.traits.map((t) => ({ ...t })) : [];
    const syncTessitura = () => {
      const t = traits.find((x) => x.id === 'tessitura');
      if (!t || state.vocals === 'none') return;
      const tess = tessituraFor(state.vocals, portrait.medianF0);
      t.text = tess.en;
      t.fr = tess.fr;
    };
    syncTessitura();
    const voiceTraits = () => (state.vocals === 'none' ? [] : traits.filter((t) => t.on).map((t) => t.text));
    let lyricsEdited = false;

    const voixTxt = a.vocals.present
      ? `${a.vocals.gender === 'male' ? 'Homme' : 'Femme'} (~${Math.round(a.vocals.medianF0)} Hz)`
      : 'Instrumental';
    const structureLabels = allTags().find((g) => g.group === 'Structure').tags.map((t) => t.tag);

    box.innerHTML = `
      <div class="suno-summary">
        <div><span>Tempo</span><b>${a.rhythmic ? `${a.bpm} BPM` : 'Libre'}</b></div>
        <div><span>Tonalité</span><b>${esc(a.key.nameFr)}</b><small>${esc(a.key.name)}</small></div>
        <div><span>Durée</span><b>${formatTime(a.duration).replace(/\.\d+$/, '')}</b></div>
        <div><span>Voix</span><b>${esc(voixTxt)}</b></div>
      </div>
      <p class="sheet-sub">Tout ce qui suit est modifiable : l’analyse donne une base, c’est votre oreille qui tranche.</p>

      <h3 class="suno-h">Genre <small>(3 au plus)</small></h3>
      <div class="chips wrap" data-genres></div>
      <select class="suno-select" data-genre-more aria-label="Autre genre">
        <option value="">+ Autre genre…</option>
        ${GENRES.map((g) => `<option value="${esc(g.id)}">${esc(g.fr)}</option>`).join('')}
      </select>

      <h3 class="suno-h">Son</h3>
      <div class="chips wrap" data-desc></div>

      <h3 class="suno-h">Voix</h3>
      <div class="seg" data-vocals>
        <label><input type="radio" name="sv" value="female"><span>Femme</span></label>
        <label><input type="radio" name="sv" value="male"><span>Homme</span></label>
        <label><input type="radio" name="sv" value="none"><span>Instrumental</span></label>
      </div>
      <div class="suno-portrait" data-portrait ${portrait ? '' : 'hidden'}>
        <h3 class="suno-h">Portrait de la voix</h3>
        <p class="sheet-sub" data-portrait-facts></p>
        <div class="chips wrap" data-traits></div>
        <p class="sheet-sub">Ces mots décrivent le type de voix pour que Suno en crée une du même genre — une voix originale, pas la copie d’une personne.</p>
      </div>
      <label class="suno-field" data-lang-row>Langue des paroles
        <select class="suno-select" data-lang>${LANGUAGES.map(([v, l]) => `<option value="${v}">${l}</option>`).join('')}</select>
      </label>

      <h3 class="suno-h">Structure détectée</h3>
      <p class="sheet-sub">Touchez ▶ pour écouter une section et corrigez son nom si besoin.</p>
      <ol class="suno-sections" data-sections></ol>
      <label class="toggle"><input type="checkbox" data-hints checked><span>Ajouter des indications d’énergie et de durée sous chaque balise</span></label>

      <h3 class="suno-h">À recopier dans Suno</h3>
      <div class="suno-out">
        <div class="suno-card">
          <div class="suno-card-head"><b>Paroles</b><button type="button" class="btn small" data-copy="lyrics">Copier</button></div>
          <textarea data-out="lyrics" rows="12" spellcheck="false"></textarea>
          <p class="sheet-sub" data-lyrics-note>Écrivez les paroles sous chaque balise de section chantée. Les lignes entre crochets ne sont pas chantées.</p>
          <button type="button" class="btn small" data-refresh-lyrics hidden>Remettre la trame détectée</button>
          <details class="suno-tags">
            <summary>Balises Suno — toucher pour insérer</summary>
            <div data-tags></div>
            <div class="suno-add">
              <input type="text" data-new-tag placeholder="Nouvelle balise (ex. Drum Break)" maxlength="40">
              <select class="suno-select" data-new-group>${allTags().map((g) => `<option>${esc(g.group)}</option>`).join('')}</select>
              <button type="button" class="btn small" data-add-tag>Ajouter</button>
            </div>
          </details>
        </div>
        <div class="suno-card">
          <div class="suno-card-head"><b>Styles</b><span class="suno-count" data-count></span><button type="button" class="btn small" data-copy="styles">Copier</button></div>
          <textarea data-out="styles" rows="7" spellcheck="false"></textarea>
        </div>
        <div class="suno-card">
          <div class="suno-card-head"><b>Exclure les styles</b><button type="button" class="btn small" data-copy="exclude">Copier</button></div>
          <input type="text" data-out="exclude" spellcheck="false">
        </div>
        <div class="suno-card suno-settings" data-settings></div>
        <div class="suno-card">
          <div class="suno-card-head"><b>Titre de la chanson</b><button type="button" class="btn small" data-copy="title">Copier</button></div>
          <input type="text" data-out="title" spellcheck="false">
        </div>
      </div>
      <p class="sheet-sub">Suno refuse les noms d’artistes dans les styles : décrivez le son, pas l’artiste. Le résultat sera proche dans l’esprit, pas une copie.</p>
      <div class="sheet-foot"><div class="actions">
        <button type="button" class="btn" data-reanalyze>Analyser à nouveau</button>
        <button type="button" class="btn primary" data-copy-all>Tout copier</button>
      </div></div>`;

    const q = (sel) => box.querySelector(sel);
    const out = (k) => q(`[data-out="${k}"]`);

    const renderGenres = () => {
      const ids = [...new Set([...top.map((g) => g.id), ...state.genres])];
      q('[data-genres]').innerHTML = ids.map((id) => {
        const g = GENRES.find((x) => x.id === id);
        const r = ranked.find((x) => x.id === id);
        const pct = r ? Math.round(r.score * 100) : 0;
        return `<button type="button" class="chip${state.genres.includes(id) ? ' on' : ''}" data-genre="${esc(id)}">${esc(g ? g.fr : id)}${pct ? ` <small>${pct} %</small>` : ''}</button>`;
      }).join('');
    };
    const renderDesc = () => {
      const list = descriptors();
      for (const t of state.descriptors) if (!list.some((x) => x.text === t)) list.push({ text: t, fr: t, on: true });
      q('[data-desc]').innerHTML = list.map((x) => `<button type="button" class="chip${state.descriptors.includes(x.text) ? ' on' : ''}" data-d="${esc(x.text)}" title="${esc(x.text)}">${esc(x.fr)}</button>`).join('');
    };
    const renderPortrait = () => {
      const box2 = q('[data-portrait]');
      box2.hidden = !portrait || state.vocals === 'none';
      if (box2.hidden) return;
      const facts = [
        `Hauteur moyenne ${Math.round(portrait.medianF0)} Hz (${noteName(portrait.medianF0)})`,
        `de ${noteName(portrait.lowF0)} à ${noteName(portrait.highF0)}`,
      ];
      if (portrait.vibratoShare > 0.3) facts.push(`vibrato ±${Math.round(portrait.vibratoDepth / 2)} cents`);
      q('[data-portrait-facts]').textContent = facts.join(' · ');
      q('[data-traits]').innerHTML = traits.map((t, i) => `<button type="button" class="chip${t.on ? ' on' : ''}" data-trait="${i}" title="${esc(t.text)}">${esc(t.fr)}</button>`).join('');
    };
    const renderSections = () => {
      const opts = [...new Set([...structureLabels, ...state.sections.map((s) => s.label)])];
      q('[data-sections]').innerHTML = state.sections.map((s, i) => `
        <li>
          <button type="button" class="btn icon small" data-play="${i}" aria-label="Écouter">▶</button>
          <span class="suno-time">${formatTime(s.start).replace(/\.\d+$/, '')} – ${formatTime(s.end).replace(/\.\d+$/, '')}</span>
          <select class="suno-select" data-label="${i}">${opts.map((o) => `<option value="${esc(o)}"${o === s.label ? ' selected' : ''}>${esc(LABEL_FR[o] || o)}</option>`).join('')}</select>
          <label class="suno-sung" ${state.vocals === 'none' ? 'hidden' : ''}><input type="checkbox" data-sung="${i}" ${s.sung ? 'checked' : ''}> chanté</label>
        </li>`).join('');
    };
    const renderTags = () => {
      q('[data-tags]').innerHTML = allTags().map((g) => `
        <div class="chip-group"><div class="chip-label">${esc(g.group)}</div>
          <div class="chips wrap">${g.tags.map((t) => `<button type="button" class="chip" data-tag="${esc(t.tag)}">[${esc(t.tag)}]${t.user ? `<span class="chip-x" data-del-tag="${esc(t.tag)}" aria-label="Supprimer">×</span>` : ''}</button>`).join('')}</div>
        </div>`).join('');
    };
    const settingRow = (label, value) => `<div class="suno-set"><span>${label}</span><b>${value}</b></div>`;

    const regenerate = () => {
      const r = ranked.find((x) => x.id === state.genres[0]);
      const p = buildSunoPrompt(a, { ...state, voiceTraits: voiceTraits(), genreConfidence: r ? r.score : 0.5 });
      this.prompt = p;
      if (!lyricsEdited) out('lyrics').value = p.lyrics;
      out('styles').value = p.styles;
      out('exclude').value = p.exclude;
      if (!out('title').value) out('title').value = p.title;
      q('[data-count]').textContent = `${p.styles.length} / 1000`;
      q('[data-settings]').innerHTML = `
        <div class="suno-card-head"><b>Plus d’options</b></div>
        ${settingRow('Instrumental', p.instrumental ? 'Activé' : 'Désactivé')}
        ${settingRow('Genre vocal', p.instrumental ? '—' : p.vocalGender === 'male' ? 'Mâle' : 'Femelle')}
        ${settingRow('Étrangeté', `${p.weirdness} %`)}
        ${settingRow('Influence du style', `${p.styleInfluence} %`)}
        ${settingRow('Variété', 'Désactivé')}
        <p class="sheet-sub">Étrangeté basse et influence du style forte : Suno reste au plus près de la description.</p>`;
      q('[data-lang-row]').hidden = state.vocals === 'none';
      q('[data-lyrics-note]').hidden = state.vocals === 'none';
    };

    renderGenres();
    renderDesc();
    renderPortrait();
    renderSections();
    renderTags();
    box.querySelector(`[data-vocals] input[value="${state.vocals}"]`).checked = true;
    q('[data-lang]').value = state.language;
    regenerate();

    box.addEventListener('click', async (e) => {
      const el = e.target.closest('button');
      if (!el) return;
      if (el.dataset.genre) {
        const id = el.dataset.genre;
        if (state.genres.includes(id)) state.genres = state.genres.filter((g) => g !== id);
        else state.genres = [...state.genres, id].slice(-3);
        renderGenres();
        regenerate();
      } else if (el.dataset.trait) {
        const t = traits[Number(el.dataset.trait)];
        // Un seul choix par famille (grain, vibrato, débit…) : cocher l'un décoche les autres.
        const fam = (x) => (['warm', 'bright'].includes(x.id) ? 'color' : x.id);
        if (!t.on) for (const o of traits) if (o !== t && fam(o) === fam(t)) o.on = false;
        t.on = !t.on;
        renderPortrait();
        regenerate();
      } else if (el.dataset.d) {
        const t = el.dataset.d;
        state.descriptors = state.descriptors.includes(t) ? state.descriptors.filter((x) => x !== t) : [...state.descriptors, t];
        el.classList.toggle('on');
        regenerate();
      } else if (el.dataset.play) {
        const s = state.sections[Number(el.dataset.play)];
        const sr = this.host.track().sampleRate;
        this.host.playRange(Math.round(s.start * sr), Math.round(s.end * sr));
      } else if (e.target.dataset.delTag) {
        e.stopPropagation();
        saveUserTags(loadUserTags().filter((t) => t.tag !== e.target.dataset.delTag));
        renderTags();
      } else if (el.dataset.tag) {
        const ta = out('lyrics');
        const ins = `[${el.dataset.tag}]`;
        const pos = ta.selectionStart ?? ta.value.length;
        const before = ta.value.slice(0, pos);
        const sep = before && !before.endsWith('\n') ? '\n' : '';
        ta.value = `${before}${sep}${ins}\n${ta.value.slice(ta.selectionEnd ?? pos)}`;
        const caret = before.length + sep.length + ins.length + 1;
        ta.focus();
        ta.setSelectionRange(caret, caret);
        lyricsEdited = true;
        q('[data-refresh-lyrics]').hidden = false;
      } else if ('addTag' in el.dataset) {
        const input = q('[data-new-tag]');
        const tag = input.value.replace(/[[\]]/g, '').trim();
        if (!tag) return;
        const list = loadUserTags();
        if (!list.some((t) => t.tag.toLowerCase() === tag.toLowerCase())) list.push({ group: q('[data-new-group]').value, tag });
        saveUserTags(list);
        input.value = '';
        renderTags();
        this.host.toast(`Balise [${tag}] ajoutée`);
      } else if ('refreshLyrics' in el.dataset) {
        lyricsEdited = false;
        el.hidden = true;
        regenerate();
      } else if (el.dataset.copy) {
        const ok = await copyText(out(el.dataset.copy).value);
        this.host.toast(ok ? 'Copié' : 'Copie impossible : sélectionnez le texte à la main');
      } else if ('copyAll' in el.dataset) {
        const p = this.prompt;
        const text = [
          `PAROLES\n${out('lyrics').value}`,
          `STYLES\n${out('styles').value}`,
          `EXCLURE LES STYLES\n${out('exclude').value}`,
          `INSTRUMENTAL : ${p.instrumental ? 'activé' : 'désactivé'}`,
          `GENRE VOCAL : ${p.instrumental ? '—' : p.vocalGender === 'male' ? 'Mâle' : 'Femelle'}`,
          `ÉTRANGETÉ : ${p.weirdness} %`,
          `INFLUENCE DU STYLE : ${p.styleInfluence} %`,
          `TITRE : ${out('title').value}`,
        ].join('\n\n');
        const ok = await copyText(text);
        this.host.toast(ok ? 'Tout est copié' : 'Copie impossible');
      } else if ('reanalyze' in el.dataset) {
        this.cache = null;
        this.open();
        this.analyze();
      }
    });
    box.addEventListener('change', (e) => {
      const el = e.target;
      if (el.name === 'sv') {
        state.vocals = el.value;
        syncTessitura();
        renderPortrait();
        renderSections();
        regenerate();
      } else if ('lang' in el.dataset) {
        state.language = el.value;
        regenerate();
      } else if (el.dataset.label) {
        state.sections[Number(el.dataset.label)].label = el.value;
        regenerate();
      } else if (el.dataset.sung) {
        state.sections[Number(el.dataset.sung)].sung = el.checked;
        regenerate();
      } else if ('hints' in el.dataset) {
        state.hints = el.checked;
        regenerate();
      } else if ('genreMore' in el.dataset && el.value) {
        if (!state.genres.includes(el.value)) state.genres = [...state.genres, el.value].slice(-3);
        el.value = '';
        renderGenres();
        regenerate();
      }
    });
    out('lyrics').addEventListener('input', () => {
      lyricsEdited = true;
      q('[data-refresh-lyrics]').hidden = false;
    });
    out('styles').addEventListener('input', () => {
      q('[data-count]').textContent = `${out('styles').value.length} / 1000`;
    });
  }
}
