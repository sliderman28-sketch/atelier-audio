import test from 'node:test';
import assert from 'node:assert/strict';
import { levels, autoThreshold, findSilences, rangesWithoutSilences, piecesBetweenSilences } from '../js/dsp/silence.js';
import { denoiseChannel } from '../js/dsp/denoise.js';

const SR = 44100;

// 1 s de son, 2 s de silence, 1 s de son, 0,3 s de silence, 1 s de son.
function talk() {
  const parts = [[1, true], [2, false], [1, true], [0.3, false], [1, true]];
  const total = parts.reduce((a, [s]) => a + Math.round(s * SR), 0);
  const x = new Float32Array(total);
  let pos = 0;
  for (const [s, loud] of parts) {
    const n = Math.round(s * SR);
    for (let i = 0; i < n; i++) x[pos + i] = loud ? 0.4 * Math.sin((2 * Math.PI * 220 * i) / SR) : 0.001 * (Math.random() * 2 - 1);
    pos += n;
  }
  return x;
}

const reader = (x) => (a, b) => [x.subarray(a, b)];

test('détecte les silences au-dessus d’une durée minimale', () => {
  const x = talk();
  const lv = levels(reader(x), x.length, SR);
  const thr = autoThreshold(lv.db);
  assert.ok(thr > -60 && thr < -15, `seuil ${thr}`);
  const long = findSilences(lv, x.length, SR, thr, 0.5);
  assert.equal(long.length, 1, 'seul le silence de 2 s dépasse 0,5 s');
  assert.ok(Math.abs(long[0].a / SR - 1) < 0.02 && Math.abs(long[0].b / SR - 3) < 0.02);
  const all = findSilences(lv, x.length, SR, thr, 0.2);
  assert.equal(all.length, 2);
});

test('raccourcir les silences', () => {
  const x = talk();
  const lv = levels(reader(x), x.length, SR);
  const sil = findSilences(lv, x.length, SR, autoThreshold(lv.db), 0.5);
  const keep = rangesWithoutSilences(sil, x.length, SR, 0.4);
  const total = keep.reduce((a, r) => a + r.b - r.a, 0) / SR;
  // 5,3 s au départ, le silence de 2 s passe à 0,4 s.
  assert.ok(Math.abs(total - 3.7) < 0.03, `${total.toFixed(3)} s`);
});

test('découper en morceaux', () => {
  const x = talk();
  const lv = levels(reader(x), x.length, SR);
  const sil = findSilences(lv, x.length, SR, autoThreshold(lv.db), 0.25);
  const pieces = piecesBetweenSilences(sil, x.length, SR, 0.1, 0.5);
  assert.equal(pieces.length, 3);
  assert.ok(Math.abs(pieces[1].a / SR - 2.9) < 0.03, `début du 2e morceau ${pieces[1].a / SR}`);
});

test('réduction de bruit : le souffle baisse, le son reste', () => {
  const n = SR * 3;
  const noisy = new Float32Array(n);
  const clean = new Float32Array(n);
  let seed = 1;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  for (let i = 0; i < n; i++) {
    const tone = i > SR && i < 2 * SR ? 0.4 * Math.sin((2 * Math.PI * 330 * i) / SR) : 0;
    clean[i] = tone;
    noisy[i] = tone + 0.02 * rnd();
  }
  const out = denoiseChannel(noisy, SR, 0.6);
  const rms = (x, a, b) => Math.sqrt(x.subarray(a, b).reduce((s, v) => s + v * v, 0) / (b - a));
  const noiseBefore = rms(noisy, 2000, SR - 2000);
  const noiseAfter = rms(out, 2000, SR - 2000);
  const reduction = 20 * Math.log10(noiseBefore / noiseAfter);
  assert.ok(reduction > 12, `bruit réduit de ${reduction.toFixed(1)} dB`);
  const toneKept = rms(out, SR + 4000, 2 * SR - 4000) / rms(clean, SR + 4000, 2 * SR - 4000);
  assert.ok(toneKept > 0.9 && toneKept < 1.1, `son gardé à ${(toneKept * 100).toFixed(0)} %`);
});

// ----- Rangement M4A : validé par ffmpeg s'il est installé -----
import { muxM4a, defaultAsc } from '../js/m4a.js';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let hasFfmpeg = true;
try { execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' }); } catch { hasFfmpeg = false; }

test('M4A : fichier valide, lu par ffmpeg comme l’AAC d’origine', { skip: !hasFfmpeg && 'ffmpeg absent' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'm4a-'));
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2:sample_rate=44100', '-ac', '2', '-c:a', 'aac', '-b:a', '128k', '-f', 'adts', join(dir, 'a.aac')]);
  const adts = readFileSync(join(dir, 'a.aac'));
  const frames = [];
  for (let p = 0; p < adts.length;) {
    const len = ((adts[p + 3] & 3) << 11) | (adts[p + 4] << 3) | (adts[p + 5] >> 5);
    const header = adts[p + 1] & 1 ? 7 : 9;
    frames.push(new Uint8Array(adts.subarray(p + header, p + len)));
    p += len;
  }
  const blob = muxM4a({ frames, asc: defaultAsc(44100, 2), sampleRate: 44100, channels: 2, bitrate: 128000 });
  writeFileSync(join(dir, 'b.m4a'), Buffer.from(await blob.arrayBuffer()));
  const probe = execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_name,sample_rate,channels:format=format_name', '-of', 'default=nw=1', join(dir, 'b.m4a')]).toString();
  assert.match(probe, /codec_name=aac/);
  assert.match(probe, /sample_rate=44100/);
  assert.match(probe, /channels=2/);
  const pcm = (f) => execFileSync('ffmpeg', ['-v', 'error', '-i', join(dir, f), '-f', 's16le', '-']);
  // Le M4A n'a pas d'amorce déclarée ici : même décodage que l'ADTS.
  assert.equal(Buffer.compare(pcm('a.aac'), pcm('b.m4a')), 0, 'mêmes échantillons');
  // Décodage complet sans erreur
  execFileSync('ffmpeg', ['-v', 'error', '-xerror', '-i', join(dir, 'b.m4a'), '-f', 'null', '-']);
});
