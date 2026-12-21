// Projets sauvegardés sur l'appareil (IndexedDB).
//
// Un projet = la liste de segments de la piste + les sources audio qu'elle
// utilise. Les sources ne changent jamais : chacune n'est écrite qu'une fois.
// L'historique d'annulation n'est pas sauvegardé.

import { Track } from './track.js';

const DB_NAME = 'atelier-audio';
const DB_VERSION = 1;

let dbPromise = null;

function db() {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains('projects')) d.createObjectStore('projects', { keyPath: 'id' });
        if (!d.objectStoreNames.contains('sources')) d.createObjectStore('sources');
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

function tx(stores, mode, fn) {
  return db().then((d) => new Promise((resolve, reject) => {
    const t = d.transaction(stores, mode);
    const result = fn(t);
    t.oncomplete = () => resolve(result);
    t.onerror = () => reject(t.error);
    t.onabort = () => reject(t.error || new Error('Transaction annulée'));
  }));
}

const reqValue = (req) => new Promise((resolve, reject) => {
  req.onsuccess = () => resolve(req.result);
  req.onerror = () => reject(req.error);
});

export function storageAvailable() {
  return typeof indexedDB !== 'undefined';
}

/** Demande au navigateur de ne pas effacer les projets en cas de manque de place. */
export async function askPersistence() {
  try {
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) await navigator.storage.persist();
  } catch { /* sans importance */ }
}

export function newProjectId() {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

/** Sauvegarde la piste sous l'identifiant id. */
export async function saveProject(id, name, track) {
  const used = new Set(track.segs.filter((s) => s.src >= 0).map((s) => s.src));
  const existing = await tx(['sources'], 'readonly', (t) => reqValue(t.objectStore('sources').getAllKeys(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`))));
  const have = new Set((await existing).map((k) => Number(String(k).split(':')[1])));
  await tx(['projects', 'sources'], 'readwrite', (t) => {
    const sources = t.objectStore('sources');
    for (const i of used) {
      if (!have.has(i)) sources.put({ channels: track.sources[i].channels }, `${id}:${i}`);
    }
    // Sources qui ne servent plus : on libère la place.
    for (const i of have) if (!used.has(i)) sources.delete(`${id}:${i}`);
    t.objectStore('projects').put({
      id,
      name,
      updated: Date.now(),
      duration: track.duration,
      sampleRate: track.sampleRate,
      channelCount: track.channelCount,
      sourceCount: track.sources.length,
      segs: track.segs,
    });
  });
}

export async function listProjects() {
  const all = await tx(['projects'], 'readonly', (t) => reqValue(t.objectStore('projects').getAll()));
  return (await all)
    .map(({ id, name, updated, duration }) => ({ id, name, updated, duration }))
    .sort((a, b) => b.updated - a.updated);
}

export async function loadProject(id) {
  const [project, sources] = await tx(['projects', 'sources'], 'readonly', (t) => Promise.all([
    reqValue(t.objectStore('projects').get(id)),
    reqValue(t.objectStore('sources').getAll(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`))),
  ]));
  const keys = await tx(['sources'], 'readonly', (t) => reqValue(t.objectStore('sources').getAllKeys(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`))));
  const p = await project;
  if (!p) throw new Error('Projet introuvable');
  const byIndex = new Map();
  (await keys).forEach((k, i) => byIndex.set(Number(String(k).split(':')[1]), sources[i]));
  const track = new Track(p.sampleRate);
  // On recrée les sources aux mêmes numéros (les absentes restent vides).
  for (let i = 0; i < p.sourceCount; i++) {
    const rec = byIndex.get(i);
    track.addSource(rec ? rec.channels : [new Float32Array(1)]);
  }
  track.load(p.segs);
  return { track, name: p.name };
}

export async function deleteProject(id) {
  await tx(['projects', 'sources'], 'readwrite', (t) => {
    t.objectStore('projects').delete(id);
    t.objectStore('sources').delete(IDBKeyRange.bound(`${id}:`, `${id}:\uffff`));
  });
}

export async function renameProject(id, name) {
  await tx(['projects'], 'readwrite', (t) => {
    const store = t.objectStore('projects');
    const req = store.get(id);
    req.onsuccess = () => {
      if (req.result) store.put({ ...req.result, name });
    };
  });
}
