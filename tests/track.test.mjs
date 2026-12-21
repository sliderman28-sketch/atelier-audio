import test from 'node:test';
import assert from 'node:assert/strict';
import { Track, SILENCE, sliceSegs, normalize } from '../js/track.js';

// Une source dont l'échantillon i vaut i / 1000 : facile à vérifier.
function makeTrack(n = 1000, channels = 1) {
  const t = new Track(1000);
  const chans = [];
  for (let c = 0; c < channels; c++) {
    const a = new Float32Array(n);
    for (let i = 0; i < n; i++) a[i] = (i / 1000) * (c === 0 ? 1 : -1);
    chans.push(a);
  }
  const id = t.addSource(chans);
  t.load(t.sourceSegs(id));
  return t;
}

const values = (t, a = 0, b = t.length) => Array.from(t.render(a, b)[0], (v) => Math.round(v * 1000));

test('slice et normalize', () => {
  const segs = [{ src: 0, off: 0, len: 10 }, { src: 0, off: 10, len: 5 }, { src: 1, off: 0, len: 4 }];
  assert.deepEqual(normalize(segs), [{ src: 0, off: 0, len: 15 }, { src: 1, off: 0, len: 4 }]);
  assert.deepEqual(sliceSegs(segs, 8, 17), [
    { src: 0, off: 8, len: 2 },
    { src: 0, off: 10, len: 5 },
    { src: 1, off: 0, len: 2 },
  ]);
});

test('couper puis coller ailleurs', () => {
  const t = makeTrack(10);
  t.cut(2, 5);
  assert.deepEqual(values(t), [0, 1, 5, 6, 7, 8, 9]);
  t.paste(7);
  assert.deepEqual(values(t), [0, 1, 5, 6, 7, 8, 9, 2, 3, 4]);
});

test('coller à la place d’une sélection', () => {
  const t = makeTrack(10);
  t.copy(0, 2);
  t.paste(5, 8);
  assert.deepEqual(values(t), [0, 1, 2, 3, 4, 0, 1, 8, 9]);
});

test('rogner, silence, insérer un silence', () => {
  const t = makeTrack(10);
  t.trim(3, 8);
  assert.deepEqual(values(t), [3, 4, 5, 6, 7]);
  t.silence(1, 3);
  assert.deepEqual(values(t), [3, 0, 0, 6, 7]);
  t.insertSilence(0, 2);
  assert.deepEqual(values(t), [0, 0, 3, 0, 0, 6, 7]);
  assert.equal(t.segs[0].src, SILENCE);
});

test('annuler et rétablir', () => {
  const t = makeTrack(10);
  t.remove(0, 5);
  t.remove(0, 2);
  assert.deepEqual(values(t), [7, 8, 9]);
  assert.equal(t.undo(), 'Supprimer');
  assert.deepEqual(values(t), [5, 6, 7, 8, 9]);
  t.undo();
  assert.deepEqual(values(t), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(t.canUndo, false);
  t.redo();
  assert.deepEqual(values(t), [5, 6, 7, 8, 9]);
  t.remove(0, 1); // une nouvelle action vide le « rétablir »
  assert.equal(t.canRedo, false);
});

test('rendu partiel à cheval sur plusieurs segments', () => {
  const t = makeTrack(10);
  t.cut(3, 6);
  t.paste(0);
  // [3,4,5,0,1,2,6,7,8,9]
  assert.deepEqual(values(t, 2, 6), [5, 0, 1, 2]);
});

test('stéréo : une source mono collée dans une piste stéréo est dupliquée', () => {
  const t = makeTrack(4, 2);
  const id = t.addSource([new Float32Array([0.5, 0.5])]);
  t.insertSegments(4, t.sourceSegs(id));
  const [l, r] = t.render(0, t.length);
  assert.equal(l[5], 0.5);
  assert.equal(r[5], 0.5);
  assert.equal(r[1], Math.fround(-0.001));
});

test('minMax utilise les pics sur de longues plages', () => {
  const n = 200000;
  const a = new Float32Array(n);
  a[150000] = 0.9;
  a[160000] = -0.7;
  const t = new Track(48000);
  const id = t.addSource([a]);
  t.load(t.sourceSegs(id));
  const [lo, hi] = t.minMax(0, n);
  assert.equal(hi.toFixed(2), '0.90');
  assert.equal(lo.toFixed(2), '-0.70');
  assert.deepEqual(t.minMax(0, 1000), [0, 0]);
  t.silence(140000, 170000);
  assert.deepEqual(t.minMax(0, n), [0, 0]);
});

test('garder des plages (suppression des silences)', () => {
  const t = makeTrack(10);
  t.keepRanges([{ a: 1, b: 3 }, { a: 6, b: 8 }], 'Silences');
  assert.deepEqual(values(t), [1, 2, 6, 7]);
  t.undo();
  assert.equal(t.length, 10);
});
