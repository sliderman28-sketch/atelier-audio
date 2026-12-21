import { Track } from './track.js';
import { WaveView, formatTime } from './waveform.js';
import { Player, getAudioContext } from './player.js';
import { encodeWav, encodeMp3 } from './encoders.js';
import { Panels } from './panels.js';
import { probeMp4, needsExtraction, extractAacAsAdts, leadingSkip } from './mp4audio.js';

const $ = (id) => document.getElementById(id);

const state = {
  track: new Track(48000),
  fileName: 'enregistrement',
  insertMode: false,
  dirty: false,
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

function attachTrack(track) {
  player.stop(true);
  state.track = track;
  view.track = track;
  player.track = track;
  track.onchange = () => {
    state.dirty = true;
    refresh();
  };
  view.cursor = 0;
  view.selection = null;
  $('welcome').hidden = true;
  $('editor').hidden = false;
  $('btn-export').disabled = false;
  view.resize();
  view.fit();
  refresh();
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

async function openFile(file) {
  busy('Ouverture…');
  try {
    const { channels, sampleRate } = await decodeFile(file);
    const track = new Track(sampleRate);
    const id = track.addSource(channels);
    track.load(track.sourceSegs(id));
    state.fileName = file.name.replace(/\.[^.]+$/, '') || 'enregistrement';
    state.dirty = false;
    attachTrack(track);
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
  const track = new Track(sr);
  const id = track.addSource([left, right]);
  track.load(track.sourceSegs(id));
  state.fileName = 'demo';
  state.dirty = false;
  attachTrack(track);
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
});

// ---------- Export ----------

let exportBlob = null;
let exportUrl = null;

function openExport() {
  player.stop(true);
  const dlg = $('export-dialog');
  $('exp-name').value = state.fileName;
  const hasSel = !!view.selection;
  const selRadio = document.querySelector('input[name="range"][value="sel"]');
  selRadio.disabled = !hasSel;
  document.querySelector(`input[name="range"][value="${hasSel ? 'sel' : 'all'}"]`).checked = true;
  $('exp-result').hidden = true;
  $('exp-progress').hidden = true;
  $('exp-go').disabled = false;
  updateExportForm();
  dlg.showModal();
}

function updateExportForm() {
  const fmt = document.querySelector('input[name="fmt"]:checked').value;
  $('exp-quality').hidden = fmt !== 'mp3';
}

async function doExport() {
  const fmt = document.querySelector('input[name="fmt"]:checked').value;
  const kbps = Number(document.querySelector('input[name="kbps"]:checked').value);
  const range = document.querySelector('input[name="range"]:checked').value;
  const t = state.track;
  const [a, b] = range === 'sel' && view.selection ? [view.selection.a, view.selection.b] : [0, t.length];
  if (b <= a) return toast('Rien à exporter');
  const name = ($('exp-name').value.trim() || 'enregistrement').replace(/[\\/:*?"<>|]/g, '-');
  $('exp-go').disabled = true;
  $('exp-result').hidden = true;
  const bar = $('exp-progress');
  bar.hidden = false;
  bar.firstElementChild.style.width = '5%';
  try {
    const channels = t.render(a, b);
    let blob;
    if (fmt === 'wav') {
      blob = encodeWav(channels, t.sampleRate);
    } else {
      blob = await encodeMp3(channels, t.sampleRate, kbps, (p) => {
        bar.firstElementChild.style.width = `${Math.round(5 + p * 95)}%`;
      });
    }
    bar.firstElementChild.style.width = '100%';
    const fileName = `${name}.${fmt}`;
    exportBlob = new File([blob], fileName, { type: blob.type });
    if (exportUrl) URL.revokeObjectURL(exportUrl);
    exportUrl = URL.createObjectURL(exportBlob);
    const dl = $('exp-download');
    dl.href = exportUrl;
    dl.download = fileName;
    const canShare = navigator.canShare && navigator.canShare({ files: [exportBlob] });
    $('exp-share').hidden = !canShare;
    $('exp-result-text').textContent = `${fileName} · ${(blob.size / 1024 / 1024).toFixed(2)} Mo · ${formatTime((b - a) / t.sampleRate)}`;
    $('exp-result').hidden = false;
    state.dirty = false;
  } catch (err) {
    console.error(err);
    toast('L’export a échoué');
  } finally {
    bar.hidden = true;
    $('exp-go').disabled = false;
  }
}

async function shareExport() {
  if (!exportBlob) return;
  try {
    await navigator.share({ files: [exportBlob], title: exportBlob.name });
  } catch (err) {
    if (err.name !== 'AbortError') toast('Partage impossible, utilisez Télécharger');
  }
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

$('btn-open').onclick = () => pickFile(false);
$('btn-open-big').onclick = () => pickFile(false);
$('btn-insert-file').onclick = () => pickFile(true);
$('btn-demo').onclick = loadDemo;
$('btn-export').onclick = openExport;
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
  if (state.dirty) e.preventDefault();
});

// Application installable et utilisable hors ligne.
if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  navigator.serviceWorker.register('sw.js').catch((err) => console.warn('Service worker :', err));
}

// Accès pour les tests automatisés.
window.atelier = { state, view, player, actions, loadDemo, panels };
