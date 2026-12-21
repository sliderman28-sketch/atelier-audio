import test from 'node:test';
import assert from 'node:assert/strict';
import { openAsBlob } from 'node:fs';
import { probeMp4, needsExtraction, extractAacAsAdts, leadingSkip } from '../js/mp4audio.js';

// Vidéo MOV avec une première piste audio non AAC (comme l'audio spatial de l'iPhone)
// et une seconde piste AAC stéréo.
const fixture = new URL('./fixtures/video-deux-pistes.mov', import.meta.url);

test('repère la piste AAC derrière une piste audio illisible', async () => {
  const info = await probeMp4(await openAsBlob(fixture));
  const kinds = info.tracks.map((t) => t.handler);
  assert.deepEqual(kinds, ['vide', 'soun', 'soun']);
  assert.equal(info.tracks[1].config, undefined);
  assert.deepEqual(info.tracks[2].config, { aot: 2, freqIndex: 3, channels: 2 });
  assert.equal(needsExtraction(info), true);
  assert.ok(leadingSkip(info) >= 0 && leadingSkip(info) < 0.1);
});

test('produit un flux ADTS valide, trame par trame', async () => {
  const blob = await openAsBlob(fixture);
  const info = await probeMp4(blob);
  const bytes = new Uint8Array(await extractAacAsAdts(blob, info));
  let pos = 0;
  let frames = 0;
  while (pos < bytes.length) {
    assert.equal(bytes[pos], 0xff, `synchro à l'octet ${pos}`);
    assert.equal(bytes[pos + 1] & 0xf6, 0xf0);
    const len = ((bytes[pos + 3] & 3) << 11) | (bytes[pos + 4] << 3) | (bytes[pos + 5] >> 5);
    assert.ok(len > 7);
    pos += len;
    frames++;
  }
  assert.equal(pos, bytes.length);
  // 1 s à 48 kHz, 1024 échantillons par trame : environ 47 trames.
  assert.ok(frames >= 47 && frames <= 50, `${frames} trames`);
});

test('ignore les fichiers qui ne sont pas des MP4', async () => {
  const blob = new Blob([new Uint8Array([0x49, 0x44, 0x33, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])]);
  assert.equal(await probeMp4(blob), null);
  assert.equal(needsExtraction(null), false);
});
