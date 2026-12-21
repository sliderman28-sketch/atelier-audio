import { Track } from './track.js';
import { WaveView, formatTime } from './waveform.js';
import { Player, getAudioContext } from './player.js';
import { encodeWav, encodeMp3 } from './encoders.js';
import { Panels } from './panels.js';
import { Recorder } from './recorder.js';
import { fade } from './fx.js';
import { canEncodeAac, encodeM4a, recordM4aRealtime } from './m4a.js';
import {
  storageAvailable, askPersistence, newProjectId, saveProject, listProjects, loadProject, deleteProject, renameProject,
} from './storage.js';
import { probeMp4, needsExtraction, extractAacAsAdts, leadingSkip } from './mp4audio.js';
import { SunoPage } from './suno-page.js';

const $ = (id) => document.getElementById(id);

const state = {
  track: new Track(48000),
  fileName: 'enregistrement',
  insertMode: false,
  dirty: false,
  projectId: null,
};

const view = new WaveView($('wave'), $('overview'), state.track);
const player = new Player(state.track);

// ---------- Messages ----------

let toastTimer = null;
function toast(msg) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2200);
}

function busy(text) {
  $('busy-text').textContent = text;
  $('busy').hidden = false;
}

function idle() {
  $('busy').hidden = true;
}

function progress(text, fraction) {
  busy(fraction == null ? text : `${text} ${Math.round(fraction * 100)} %`);
}

// ---------- Chargement ----------

function attachTrack(track, projectId = null) {
  player.stop(true);
  state.projectId = projectId || newProjectId();
  state.track = track;
  view.track = track;
  player.track = track;
  track.onchange = () => {
    state.dirty = true;
    refresh();
    scheduleSave();
  };
  view.cursor = 0;
  view.selection = null;
  $('welcome').hidden = true;
  $('editor').hidden = false;
  $('btn-export').disabled = false;
  view.resize();
  view.fit();
  refresh();
  if (!projectId) scheduleSave(100); // nouveau projet : premier enregistrement
}

// ---------- Projets (sauvegarde automatique) ----------

let saveTimer = null;
let saving = Promise.resolve();

function scheduleSave(delay = 1500) {
  if (!storageAvailable() || !state.projectId) return;
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, delay);
}

function saveNow() {
  clearTimeout(saveTimer);
  saveTimer = null;
  if (!storageAvailable() || !state.projectId || !state.track.length) return saving;
  const { projectId, fileName, track } = state;
  saving = saving
    .then(() => saveProject(projectId, fileName, track))
    .then(() => { state.dirty = false; })
    .catch((err) => {
      console.error(err);
      toast('Sauvegarde impossible (espace insuffisant ?)');
    });
  return saving;
}

function describeProject(p) {
  const d = new Date(p.updated);
  const date = d.toLocaleDateString('fr-FR', { day: 'numeric', month: 'short' });
  const time = d.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });
  return `${formatTime(p.duration, false)} · ${date} à ${time}`;
}

async function renderProjects() {
  if (!storageAvailable()) return;
  let list = [];
  try {
    list = await listProjects();
  } catch (err) {
    console.warn(err);
  }
  for (const ul of [$('projects-list'), $('menu-projects')]) {
    ul.replaceChildren();
    if (!list.length) {
      const li = document.createElement('li');
      li.className = 'empty';
      li.textContent = 'Aucun projet pour l’instant.';
      ul.append(li);
    }
    for (const p of list) {
      const li = document.createElement('li');
      const open = document.createElement('button');
      open.type = 'button';
      open.className = 'p-open';
      const name = document.createElement('span');
      name.className = 'p-name';
      name.textContent = p.id === state.projectId && !$('editor').hidden ? `${p.name} (ouvert)` : p.name;
      const meta = document.createElement('span');
      meta.className = 'p-meta';
      meta.textContent = describeProject(p);
      open.append(name, meta);
      open.onclick = () => openProject(p.id);
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'btn icon p-del';
      del.textContent = '🗑';
      del.setAttribute('aria-label', `Supprimer ${p.name}`);
      del.onclick = async () => {
        if (!confirm(`Supprimer le projet « ${p.name} » ? Cette action est définitive.`)) return;
        await deleteProject(p.id);
        if (p.id === state.projectId) closeProject(false);
        renderProjects();
      };
      li.append(open, del);
      ul.append(li);
    }
  }
  $('projects-box').hidden = list.length === 0;
}

async function openProject(id) {
  $('menu-dialog').close();
  await saveNow();
  busy('Ouverture du projet…');
  try {
    const { track, name } = await loadProject(id);
    state.fileName = name;
    attachTrack(track, id);
    state.dirty = false;
    toast('Projet ouvert');
  } catch (err) {
    console.error(err);
    toast('Impossible d’ouvrir ce projet');
  } finally {
    idle();
  }
}

async function closeProject(save = true) {
  player.stop(true);
  if (save) await saveNow();
  state.projectId = null;
  state.track = new Track(48000);
  view.track = state.track;
  player.track = state.track;
  $('editor').hidden = true;
  $('welcome').hidden = false;
  $('btn-export').disabled = true;
  $('file-name').textContent = 'Atelier Audio';
  $('file-info').textContent = '';
  renderProjects();
}

function toChannels(audio, skipSeconds = 0) {
  const skip = Math.min(Math.round(skipSeconds * audio.sampleRate), Math.max(0, audio.length - 1));
  const channels = [];
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const data = audio.getChannelData(c);
    channels.push(skip ? data.slice(skip) : data);
  }
  return { channels, sampleRate: audio.sampleRate };
}

/**
 * Décode un fichier audio, ou le son d'une vidéo.
 * Les vidéos de l'iPhone (MOV/MP4) ont souvent une piste « audio spatial »
 * illisible par le navigateur : on en extrait alors nous-mêmes la piste AAC.
 */
async function decodeFile(file) {
  const ctx = getAudioContext();
  let info = null;
  try {
    info = await probeMp4(file);
  } catch (err) {
    console.warn('Analyse MP4 impossible :', err);
  }
  const extract = async () => {
    busy('Extraction du son…');
    const adts = await extractAacAsAdts(file, info);
    return toChannels(await ctx.decodeAudioData(adts), leadingSkip(info));
  };
  if (needsExtraction(info)) return extract();
  try {
    return toChannels(await ctx.decodeAudioData(await file.arrayBuffer()));
  } catch (err) {
    // Dernier recours : extraire la piste AAC si le fichier en contient une.
    if (info && info.tracks.some((t) => t.config)) return extract();
    throw err;
  }
}

function newProjectFrom(channels, sampleRate, name) {
  const track = new Track(sampleRate);
  const id = track.addSource(channels);
  track.load(track.sourceSegs(id));
  state.fileName = name;
  state.dirty = false;
  attachTrack(track);
}

async function openFile(file) {
  busy('Ouverture…');
  try {
    await saveNow();
    const { channels, sampleRate } = await decodeFile(file);
    newProjectFrom(channels, sampleRate, file.name.replace(/\.[^.]+$/, '') || 'enregistrement');
    toast('Fichier ouvert');
  } catch (err) {
    console.error(err);
    toast('Impossible de lire ce fichier : format audio non pris en charge');
  } finally {
    idle();
  }
}

async function insertFile(file) {
  busy('Insertion…');
  try {
    const { channels } = await decodeFile(file);
    const t = state.track;
    const pos = view.selection ? view.selection.a : view.cursor;
    const id = t.addSource(channels);
    t.insertSegments(pos, t.sourceSegs(id), 'Insérer un fichier');
    view.setSelection(pos, pos + channels[0].length);
    toast('Fichier inséré');
  } catch (err) {
    console.error(err);
    toast('Impossible de lire ce fichier audio');
  } finally {
    idle();
  }
}

/** Son de démonstration : une petite mélodie suivie d'un silence et d'un bruit. */
function loadDemo() {
  const ctx = getAudioContext();
  const sr = ctx.sampleRate;
  const notes = [261.6, 329.6, 392.0, 523.3, 392.0, 329.6, 261.6];
  const noteLen = Math.round(sr * 0.45);
  const gap = Math.round(sr * 1.2);
  const noise = Math.round(sr * 1.5);
  const n = notes.length * noteLen + gap + noise;
  const left = new Float32Array(n);
  const right = new Float32Array(n);
  notes.forEach((f, k) => {
    for (let i = 0; i < noteLen; i++) {
      const env = Math.min(1, i / (sr * 0.01)) * Math.exp(-i / (sr * 0.25));
      const v = 0.6 * env * (Math.sin((2 * Math.PI * f * i) / sr) + 0.3 * Math.sin((4 * Math.PI * f * i) / sr));
      left[k * noteLen + i] = v;
      right[k * noteLen + i] = v * 0.8;
    }
  });
  const start = notes.length * noteLen + gap;
  for (let i = 0; i < noise; i++) {
    const v = (Math.random() * 2 - 1) * 0.25 * Math.sin((Math.PI * i) / noise);
    left[start + i] = v;
    right[start + i] = v;
  }
  newProjectFrom([left, right], sr, 'demo');
}

// ---------- Rafraîchissement de l'interface ----------

function refresh() {
  const t = state.track;
  const sr = t.sampleRate;
  const sel = view.selection;
  $('file-name').textContent = state.fileName;
  $('file-info').textContent = t.length
    ? `${formatTime(t.duration)} · ${t.channelCount > 1 ? 'stéréo' : 'mono'} · ${(sr / 1000).toFixed(1)} kHz`
    : '';
  $('t-start').textContent = sel ? formatTime(sel.a / sr) : '–';
  $('t-end').textContent = sel ? formatTime(sel.b / sr) : '–';
  $('t-len').textContent = sel ? formatTime((sel.b - sel.a) / sr) : '–';
  if (!player.playing) $('t-pos').textContent = formatTime(view.cursor / sr);
  for (const b of document.querySelectorAll('[data-needs-sel]')) b.disabled = !sel;
  $('btn-undo').disabled = !t.canUndo;
  $('btn-redo').disabled = !t.canRedo;
  $('btn-paste').disabled = !t.clipboard || t.clipboard.length === 0;
  $('btn-zoom-sel').disabled = !sel;
  view.invalidate();
}

view.onchange = refresh;

// ---------- Lecture ----------

function startPlayback() {
  const t = state.track;
  if (!t.length) return;
  const sel = view.selection;
  const loop = $('btn-loop').getAttribute('aria-pressed') === 'true';
  if (sel) player.play(sel.a, sel.b, loop);
  else player.play(view.cursor >= t.length ? 0 : view.cursor, t.length, loop);
  $('btn-play').textContent = '⏸';
  $('btn-play').setAttribute('aria-label', 'Pause');
  animatePlayhead();
}

function stopPlayback() {
  const pos = player.position;
  player.stop();
  // Sans sélection, on reprendra là où on s'est arrêté.
  if (pos != null && !view.selection) view.setCursor(Math.round(pos));
}

player.onstop = () => {
  $('btn-play').textContent = '▶';
  $('btn-play').setAttribute('aria-label', 'Lire');
  view.playhead = null;
  view.invalidate();
  refresh();
};

function animatePlayhead() {
  if (!player.playing) return;
  const pos = player.position;
  view.playhead = pos;
  // Suivre la lecture quand elle sort de l'écran.
  const visible = view.width * view.spp;
  if (pos > view.viewStart + visible || pos < view.viewStart) {
    view.viewStart = pos - visible * 0.05;
    view._clampView();
  }
  $('t-pos').textContent = formatTime(pos / state.track.sampleRate);
  view.invalidate();
  requestAnimationFrame(animatePlayhead);
}

// ---------- Édition ----------

function withSelection(fn) {
  return () => {
    const sel = view.selection;
    if (!sel) return toast('Sélectionnez d’abord une partie');
    player.stop(true);
    fn(sel.a, sel.b);
  };
}

const actions = {
  undo() {
    player.stop(true);
    const label = state.track.undo();
    if (label) toast(`Annulé : ${label}`);
    view._clampView();
    view.setCursor(Math.min(view.cursor, state.track.length));
  },
  redo() {
    player.stop(true);
    const label = state.track.redo();
    if (label) toast(`Rétabli : ${label}`);
    view._clampView();
    view.setCursor(Math.min(view.cursor, state.track.length));
  },
  cut: withSelection((a, b) => {
    state.track.cut(a, b);
    view._clampView();
    view.setCursor(a);
    toast('Coupé');
  }),
  copy: withSelection((a, b) => {
    state.track.copy(a, b);
    refresh();
    toast('Copié');
  }),
  paste() {
    player.stop(true);
    const sel = view.selection;
    const a = sel ? sel.a : view.cursor;
    const b = sel ? sel.b : view.cursor;
    const len = state.track.paste(a, b);
    if (!len) return;
    view._clampView();
    view.setSelection(a, a + len);
    toast('Collé');
  },
  remove: withSelection((a, b) => {
    state.track.remove(a, b);
    view._clampView();
    view.setCursor(a);
  }),
  trim: withSelection((a, b) => {
    state.track.trim(a, b);
    view.fit();
    view.setCursor(0);
    toast('Rogné');
  }),
  silence: withSelection((a, b) => {
    state.track.silence(a, b);
    view.setSelection(a, b);
  }),
  selectAll() {
    view.setSelection(0, state.track.length);
  },
};

// ---------- Voix et effets ----------

const panels = new Panels($('fx-dialog'), {
  track: () => state.track,
  selection: () => view.selection,
  cursor: () => view.cursor,
  apply(a, b, channels, label) {
    state.track.replaceWithAudio(a, b, channels, label);
    view._clampView();
    view.setSelection(a, a + channels[0].length);
  },
  stopMain: () => player.stop(true),
  toast,
  progress,
  idle,
  keepRanges(ranges, label) {
    state.track.keepRanges(ranges, label);
    view.fit();
    view.setCursor(0);
  },
  exportPieces(pieces) {
    openExport(pieces);
  },
});

const suno = new SunoPage($('suno-dialog'), {
  track: () => state.track,
  name: () => state.fileName,
  toast,
  playRange(a, b) {
    player.stop(true);
    view.setSelection(a, b);
    player.play(a, b, false);
  },
  stop: () => player.stop(true),
});

// ---------- Export ----------

const RINGTONE_MAX_SECONDS = 40;
const MIME = { mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', m4r: 'audio/mp4' };

let exportFiles = [];
let exportUrls = [];
let exportPiecesList = null;

function openExport(pieces = null) {
  player.stop(true);
  exportPiecesList = pieces;
  const dlg = $('export-dialog');
  $('exp-name').value = state.fileName;
  const hasSel = !!view.selection;
  document.querySelector('input[name="range"][value="sel"]').disabled = !hasSel;
  document.querySelector(`input[name="range"][value="${hasSel ? 'sel' : 'all'}"]`).checked = true;
  $('exp-range-field').hidden = !!pieces;
  $('exp-result').hidden = true;
  $('exp-progress').hidden = true;
  $('exp-go').disabled = false;
  if (pieces && document.querySelector('input[name="fmt"]:checked').value === 'm4r') {
    document.querySelector('input[name="fmt"][value="mp3"]').checked = true;
  }
  document.querySelector('input[name="fmt"][value="m4r"]').disabled = !!pieces;
  updateExportForm();
  if (!dlg.open) dlg.showModal();
}

function exportRange() {
  const range = document.querySelector('input[name="range"]:checked').value;
  const t = state.track;
  return range === 'sel' && view.selection ? [view.selection.a, view.selection.b] : [0, t.length];
}

function updateExportForm() {
  const fmt = document.querySelector('input[name="fmt"]:checked').value;
  $('exp-quality').hidden = fmt === 'wav' || fmt === 'm4r';
  const note = $('exp-note');
  note.classList.remove('warn');
  note.hidden = true;
  $('exp-go').disabled = false;
  if (exportPiecesList) {
    note.hidden = false;
    note.textContent = `${exportPiecesList.length} fichiers seront créés : « ${$('exp-name').value || 'morceau'} 01 », « 02 »…`;
  } else if (fmt === 'm4r') {
    const [a, b] = exportRange();
    const secs = (b - a) / state.track.sampleRate;
    note.hidden = false;
    if (secs > RINGTONE_MAX_SECONDS) {
      note.classList.add('warn');
      note.textContent = `Une sonnerie dure au maximum ${RINGTONE_MAX_SECONDS} s (ici ${formatTime(secs, false)}). Sélectionnez d’abord un passage plus court.`;
      $('exp-go').disabled = true;
    } else {
      note.textContent = 'Fichier .m4r pour iPhone, avec un léger fondu au début et à la fin.';
    }
  }
}

/** Encode [a, b) au format demandé. */
async function encodeRange(fmt, a, b, kbps, onprogress) {
  const t = state.track;
  let channels = t.render(a, b);
  if (fmt === 'wav') return encodeWav(channels, t.sampleRate);
  if (fmt === 'mp3') return encodeMp3(channels, t.sampleRate, kbps, onprogress);
  if (fmt === 'm4r') {
    // Petits fondus pour éviter un « clic » au début et à la fin de la sonnerie.
    const n = channels[0].length;
    const fin = Math.min(n, Math.round(0.02 * t.sampleRate));
    const fout = Math.min(n, Math.round(1 * t.sampleRate));
    const head = fade(channels.map((ch) => ch.subarray(0, fin)), 'in');
    const tail = fade(channels.map((ch) => ch.subarray(n - fout)), 'out');
    channels = channels.map((ch, c) => {
      const out = Float32Array.from(ch);
      out.set(head[c], 0);
      out.set(tail[c], n - fout);
      return out;
    });
    kbps = 256;
  }
  if (await canEncodeAac(t.sampleRate, Math.min(2, channels.length))) {
    return encodeM4a(channels, t.sampleRate, kbps, onprogress);
  }
  toast('Encodage en temps réel : patientez pendant la durée du son');
  return recordM4aRealtime(channels, t.sampleRate, onprogress);
}

function clearExportUrls() {
  exportUrls.forEach((u) => URL.revokeObjectURL(u));
  exportUrls = [];
}

async function doExport() {
  const fmt = document.querySelector('input[name="fmt"]:checked').value;
  const kbps = Number(document.querySelector('input[name="kbps"]:checked').value);
  const t = state.track;
  const base = ($('exp-name').value.trim() || 'enregistrement').replace(/[\\/:*?"<>|]/g, '-');
  const jobs = exportPiecesList
    ? exportPiecesList.map((p, i) => ({ a: p.a, b: p.b, name: `${base} ${String(i + 1).padStart(2, '0')}` }))
    : [{ a: exportRange()[0], b: exportRange()[1], name: base }];
  if (jobs.some((j) => j.b <= j.a)) return toast('Rien à exporter');
  $('exp-go').disabled = true;
  $('exp-result').hidden = true;
  const bar = $('exp-progress');
  bar.hidden = false;
  bar.firstElementChild.style.width = '3%';
  try {
    clearExportUrls();
    exportFiles = [];
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      const blob = await encodeRange(fmt, j.a, j.b, kbps, (p) => {
        bar.firstElementChild.style.width = `${Math.round(3 + ((i + p) / jobs.length) * 97)}%`;
      });
      exportFiles.push(new File([blob], `${j.name}.${fmt}`, { type: MIME[fmt] }));
    }
    bar.firstElementChild.style.width = '100%';
    exportUrls = exportFiles.map((f) => URL.createObjectURL(f));
    const single = exportFiles.length === 1;
    const dl = $('exp-download');
    dl.hidden = !single;
    if (single) {
      dl.href = exportUrls[0];
      dl.download = exportFiles[0].name;
    }
    const list = $('exp-files');
    list.hidden = single;
    list.replaceChildren(...(single ? [] : exportFiles.map((f, i) => {
      const li = document.createElement('li');
      const a = document.createElement('a');
      a.href = exportUrls[i];
      a.download = f.name;
      a.textContent = `⤓ ${f.name}`;
      li.append(a);
      return li;
    })));
    const canShare = navigator.canShare && navigator.canShare({ files: exportFiles });
    $('exp-share').hidden = !canShare;
    $('exp-share').textContent = single ? 'Partager ou enregistrer…' : `Partager les ${exportFiles.length} fichiers…`;
    $('exp-ringtone-help').hidden = fmt !== 'm4r';
    const size = exportFiles.reduce((acc, f) => acc + f.size, 0);
    const secs = jobs.reduce((acc, j) => acc + j.b - j.a, 0) / t.sampleRate;
    $('exp-result-text').textContent = single
      ? `${exportFiles[0].name} · ${(size / 1024 / 1024).toFixed(2)} Mo · ${formatTime(secs)}`
      : `${exportFiles.length} fichiers · ${(size / 1024 / 1024).toFixed(2)} Mo au total`;
    $('exp-result').hidden = false;
  } catch (err) {
    console.error(err);
    toast(err.message?.includes('pris en charge') ? err.message : 'L’export a échoué');
  } finally {
    bar.hidden = true;
    $('exp-go').disabled = false;
  }
}

async function shareExport() {
  if (!exportFiles.length) return;
  try {
    await navigator.share({ files: exportFiles });
  } catch (err) {
    if (err.name !== 'AbortError') toast('Partage impossible, utilisez Télécharger');
  }
}

// ---------- Enregistrement au micro ----------

const recorder = new Recorder();
let recChannels = null;
let recTimer = null;

function openRecorder() {
  $('menu-dialog').close();
  player.stop(true);
  recChannels = null;
  $('rec-after').hidden = true;
  $('rec-toggle').hidden = false;
  $('rec-toggle').classList.remove('on');
  $('rec-time').textContent = '0:00.0';
  $('rec-level').style.width = '0';
  $('rec-hint').textContent = 'Touchez le bouton rouge pour commencer.';
  $('rec-insert').hidden = $('editor').hidden;
  $('rec-dialog').showModal();
}

async function toggleRecording() {
  if (recorder.recording) {
    clearInterval(recTimer);
    recChannels = recorder.stop();
    $('rec-toggle').classList.remove('on');
    $('rec-toggle').hidden = true;
    $('rec-level').style.width = '0';
    $('rec-hint').textContent = `Enregistrement terminé : ${formatTime(recChannels[0].length / recorder.sampleRate)}.`;
    $('rec-after').hidden = false;
    return;
  }
  try {
    await recorder.start();
  } catch (err) {
    console.error(err);
    $('rec-hint').textContent = err.name === 'NotAllowedError'
      ? 'Accès au micro refusé. Autorisez-le dans Réglages → Safari → Micro (ou dans les réglages du site).'
      : 'Impossible d’utiliser le micro sur cet appareil.';
    return;
  }
  $('rec-toggle').classList.add('on');
  $('rec-toggle').setAttribute('aria-label', 'Arrêter l’enregistrement');
  $('rec-hint').textContent = 'Enregistrement en cours… Touchez le carré pour arrêter.';
  recTimer = setInterval(() => {
    const secs = recorder.seconds;
    const m = Math.floor(secs / 60);
    $('rec-time').textContent = `${m}:${(secs - m * 60).toFixed(1).padStart(4, '0')}`;
    $('rec-level').style.width = `${Math.min(100, Math.round(Math.sqrt(recorder.level) * 100))}%`;
  }, 80);
}

function closeRecorder() {
  if (recorder.recording) {
    clearInterval(recTimer);
    recorder.stop();
  }
  $('rec-dialog').close();
}

async function recordingAsNewProject() {
  if (!recChannels) return;
  $('rec-dialog').close();
  await saveNow();
  const now = new Date();
  const name = `Enregistrement ${now.toLocaleDateString('fr-FR')} ${now.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}`;
  newProjectFrom(recChannels, recorder.sampleRate, name);
  recChannels = null;
  toast('Enregistrement ouvert');
}

function recordingInsert() {
  if (!recChannels) return;
  $('rec-dialog').close();
  const t = state.track;
  const pos = view.selection ? view.selection.a : view.cursor;
  let chans = recChannels;
  // Même fréquence d'échantillonnage que la piste : sinon on rééchantillonne.
  if (recorder.sampleRate !== t.sampleRate) {
    const ratio = recorder.sampleRate / t.sampleRate;
    chans = chans.map((ch) => {
      const out = new Float32Array(Math.round(ch.length / ratio));
      for (let i = 0; i < out.length; i++) {
        const x = i * ratio;
        const k = Math.floor(x);
        out[i] = ch[k] + ((ch[Math.min(k + 1, ch.length - 1)] - ch[k]) * (x - k));
      }
      return out;
    });
  }
  const id = t.addSource(chans);
  t.insertSegments(pos, t.sourceSegs(id), 'Enregistrement');
  view.setSelection(pos, pos + chans[0].length);
  recChannels = null;
  toast('Enregistrement inséré');
}

// ---------- Menu ----------

function openMenu() {
  player.stop(true);
  const inProject = !$('editor').hidden;
  $('menu-rename').hidden = !inProject;
  $('menu-suno').hidden = !inProject;
  $('menu-close').hidden = !inProject;
  renderProjects();
  $('menu-dialog').showModal();
}

// ---------- Branchements ----------

const fileInput = $('file-input');
function pickFile(insert) {
  state.insertMode = insert;
  fileInput.value = '';
  getAudioContext(); // débloque l'audio pendant le geste
  fileInput.click();
}
fileInput.addEventListener('change', () => {
  const file = fileInput.files[0];
  if (!file) return;
  if (state.insertMode) insertFile(file);
  else openFile(file);
});

$('btn-open').onclick = openMenu;
$('menu-open').onclick = () => { $('menu-dialog').close(); pickFile(false); };
$('menu-record').onclick = openRecorder;
$('menu-suno').onclick = () => { $('menu-dialog').close(); suno.open(); };
$('btn-suno').onclick = () => { player.stop(true); suno.open(); };
$('menu-close').onclick = () => { $('menu-dialog').close(); closeProject(); };
$('menu-rename').onclick = () => {
  const name = prompt('Nouveau nom du projet', state.fileName);
  if (!name || !name.trim()) return;
  state.fileName = name.trim();
  refresh();
  if (state.projectId) renameProject(state.projectId, state.fileName).then(renderProjects);
};
document.querySelector('[data-close-menu]').onclick = () => $('menu-dialog').close();
$('btn-record-big').onclick = openRecorder;
$('btn-rec-insert').onclick = openRecorder;
$('rec-toggle').onclick = toggleRecording;
$('rec-x').onclick = closeRecorder;
$('rec-dialog').addEventListener('cancel', () => recorder.recording && closeRecorder());
$('rec-retry').onclick = openRecorder;
$('rec-new').onclick = recordingAsNewProject;
$('rec-insert').onclick = recordingInsert;
$('btn-silences').onclick = () => panels.openSilences();
document.querySelectorAll('input[name="range"]').forEach((r) => { r.onchange = updateExportForm; });
$('exp-name').addEventListener('input', () => exportPiecesList && updateExportForm());
$('btn-open-big').onclick = () => pickFile(false);
$('btn-insert-file').onclick = () => pickFile(true);
$('btn-demo').onclick = loadDemo;
$('btn-export').onclick = () => openExport();
$('exp-go').onclick = doExport;
$('exp-share').onclick = shareExport;
for (const r of document.querySelectorAll('input[name="fmt"]')) r.onchange = updateExportForm;

$('btn-play').onclick = () => (player.playing ? stopPlayback() : startPlayback());
$('btn-loop').onclick = () => {
  const b = $('btn-loop');
  const on = b.getAttribute('aria-pressed') !== 'true';
  b.setAttribute('aria-pressed', String(on));
  toast(on ? 'Boucle activée' : 'Boucle désactivée');
  if (player.playing) startPlayback();
};
$('btn-home').onclick = () => {
  view.setCursor(0);
  view.reveal(0);
  if (player.playing) startPlayback();
};
$('btn-endpos').onclick = () => {
  player.stop();
  view.setCursor(state.track.length);
  view.reveal(state.track.length);
};
$('btn-zoom-in').onclick = () => view.zoomAt(2);
$('btn-zoom-out').onclick = () => view.zoomAt(0.5);
$('btn-zoom-fit').onclick = () => view.fit();
$('btn-zoom-sel').onclick = () => view.zoomToSelection();

$('btn-undo').onclick = actions.undo;
$('btn-redo').onclick = actions.redo;
$('btn-cut').onclick = actions.cut;
$('btn-copy').onclick = actions.copy;
$('btn-paste').onclick = actions.paste;
$('btn-delete').onclick = actions.remove;
$('btn-trim').onclick = actions.trim;
$('btn-silence').onclick = actions.silence;
$('btn-select-all').onclick = actions.selectAll;
$('btn-voice').onclick = () => panels.openVoice();
$('btn-fx').onclick = () => panels.openEffects();

// Raccourcis clavier (iPad avec clavier, ordinateur).
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea') || $('editor').hidden || document.querySelector('dialog[open]')) return;
  const mod = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  if (e.key === ' ') { e.preventDefault(); $('btn-play').click(); }
  else if (mod && k === 'z' && e.shiftKey) { e.preventDefault(); actions.redo(); }
  else if (mod && k === 'z') { e.preventDefault(); actions.undo(); }
  else if (mod && k === 'y') { e.preventDefault(); actions.redo(); }
  else if (mod && k === 'x') { e.preventDefault(); actions.cut(); }
  else if (mod && k === 'c') { e.preventDefault(); actions.copy(); }
  else if (mod && k === 'v') { e.preventDefault(); actions.paste(); }
  else if (mod && k === 'a') { e.preventDefault(); actions.selectAll(); }
  else if (mod && k === 't') { e.preventDefault(); actions.trim(); }
  else if (e.key === 'Delete' || e.key === 'Backspace') { e.preventDefault(); actions.remove(); }
});

window.addEventListener('beforeunload', (e) => {
  if (state.dirty && !storageAvailable()) e.preventDefault();
});
// iOS ferme souvent les apps en arrière-plan : on sauvegarde dès qu'on quitte l'écran.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'hidden' && saveTimer) saveNow();
});
window.addEventListener('pagehide', () => { if (saveTimer) saveNow(); });

if (storageAvailable()) {
  askPersistence();
  renderProjects();
}

// Application installable et utilisable hors ligne.
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service worker :', err));
}

// Accès pour les tests automatisés.
window.atelier = { state, view, player, actions, loadDemo, panels, saveNow, openProject, recorder, suno, newProjectFrom };
