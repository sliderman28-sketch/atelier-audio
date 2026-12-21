// Test de bout en bout dans Chromium, écran d'iPhone 14 Pro Max.
// Lancement : node tests/e2e.mjs   (Playwright doit être installé)
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium, devices } = require('playwright');

const PORT = 8123;
const shots = process.env.SHOTS_DIR || 'tests/screenshots';
mkdirSync(shots, { recursive: true });

const server = spawn(process.execPath, ['tools/serve.mjs', String(PORT)], { stdio: 'ignore' });
await new Promise((r) => setTimeout(r, 400));

const browser = await chromium.launch();
const errors = [];
try {
  const ctx = await browser.newContext({ ...devices['iPhone 14 Pro Max'], acceptDownloads: true });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && errors.push(m.text()));
  await page.goto(`http://localhost:${PORT}/`);
  await page.screenshot({ path: `${shots}/1-accueil.png` });

  // Démo
  await page.tap('#btn-demo');
  await page.waitForSelector('#editor:not([hidden])');
  const len0 = await page.evaluate(() => atelier.state.track.length);
  assert.ok(len0 > 0, 'la démo est chargée');

  // Sélection au doigt : on glisse de 20 % à 45 % de la largeur.
  const box = await page.locator('#wave').boundingBox();
  const y = box.y + box.height / 2;
  await page.mouse.move(box.x + box.width * 0.2, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.3, y, { steps: 4 });
  await page.mouse.move(box.x + box.width * 0.45, y, { steps: 4 });
  await page.mouse.up();
  const sel = await page.evaluate(() => atelier.view.selection);
  assert.ok(sel && sel.b > sel.a, 'une sélection existe');
  const ratio = (sel.b - sel.a) / len0;
  assert.ok(Math.abs(ratio - 0.25) < 0.03, `la sélection couvre ~25 % (${ratio.toFixed(3)})`);
  await page.screenshot({ path: `${shots}/2-selection.png` });

  // Déplacer le bord droit de la sélection.
  const xb = box.x + box.width * 0.45;
  await page.mouse.move(xb + 5, y);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.6, y, { steps: 5 });
  await page.mouse.up();
  const sel2 = await page.evaluate(() => atelier.view.selection);
  assert.equal(sel2.a, sel.a, 'le bord gauche ne bouge pas');
  assert.ok(sel2.b > sel.b, 'le bord droit a été agrandi');

  // Couper, annuler, rétablir
  await page.tap('#btn-cut');
  const len1 = await page.evaluate(() => atelier.state.track.length);
  assert.equal(len1, len0 - (sel2.b - sel2.a), 'couper raccourcit la piste');
  await page.tap('#btn-undo');
  assert.equal(await page.evaluate(() => atelier.state.track.length), len0, 'annuler restaure');
  await page.tap('#btn-redo');
  assert.equal(await page.evaluate(() => atelier.state.track.length), len1, 'rétablir refait');

  // Coller au début (toucher = placer le curseur)
  await page.tap('#btn-home');
  await page.tap('#btn-paste');
  assert.equal(await page.evaluate(() => atelier.state.track.length), len0, 'coller remet la longueur');

  // Zoom puis lecture brève
  await page.tap('#btn-zoom-in');
  await page.tap('#btn-zoom-in');
  const spp = await page.evaluate(() => atelier.view.spp);
  await page.tap('#btn-play');
  await page.waitForTimeout(600);
  const playing = await page.evaluate(() => [atelier.player.playing, atelier.player.position]);
  assert.ok(playing[0] && playing[1] > 0, 'la lecture avance');
  await page.screenshot({ path: `${shots}/3-lecture.png` });
  await page.tap('#btn-play');
  assert.ok(spp < (await page.evaluate(() => atelier.view.maxSpp)), 'le zoom a agi');

  // Pincement à deux doigts (événements tactiles réels via CDP)
  await page.tap('#btn-zoom-fit');
  const cdp = await ctx.newCDPSession(page);
  const cx = box.x + box.width / 2;
  const touch = (type, d) => cdp.send('Input.dispatchTouchEvent', {
    type,
    touchPoints: type === 'touchEnd' ? [] : [{ x: cx - d, y, id: 1 }, { x: cx + d, y, id: 2 }],
  });
  const sppBefore = await page.evaluate(() => atelier.view.spp);
  await touch('touchStart', 30);
  for (const d of [50, 80, 110, 140]) await touch('touchMove', d);
  await touch('touchEnd', 0);
  const sppAfter = await page.evaluate(() => atelier.view.spp);
  assert.ok(sppAfter < sppBefore * 0.4, `le pincement zoome (${sppBefore.toFixed(0)} → ${sppAfter.toFixed(0)})`);
  await page.screenshot({ path: `${shots}/4-pincement.png` });

  // Rogner une sélection, puis exporter WAV et MP3
  await page.evaluate(() => atelier.view.setSelection(0, atelier.state.track.sampleRate * 2));
  await page.tap('#btn-trim');
  const sr = await page.evaluate(() => atelier.state.track.sampleRate);
  assert.equal(await page.evaluate(() => atelier.state.track.length), sr * 2, 'rogner garde 2 s');

  await page.tap('#btn-export');
  await page.screenshot({ path: `${shots}/5-export.png` });
  await page.locator('input[name="fmt"][value="wav"] + span').tap();
  await page.tap('#exp-go');
  await page.waitForSelector('#exp-result:not([hidden])');
  const wavSize = await page.evaluate(() => fetch(document.getElementById('exp-download').href).then((r) => r.arrayBuffer()).then((b) => b.byteLength));
  assert.equal(wavSize, 44 + sr * 2 * 2 * 2, 'taille du WAV stéréo 16 bits');

  await page.locator('input[name="fmt"][value="mp3"] + span').tap();
  await page.tap('#exp-go');
  await page.waitForFunction(() => document.getElementById('exp-download').download.endsWith('.mp3'));
  const mp3 = await page.evaluate(() => fetch(document.getElementById('exp-download').href).then((r) => r.arrayBuffer()).then((b) => Array.from(new Uint8Array(b).slice(0, 4)).concat([b.byteLength])));
  assert.equal(mp3[0], 0xff, 'en-tête MP3');
  assert.ok((mp3[1] & 0xe0) === 0xe0, 'synchro de trame MP3');
  assert.ok(mp3[4] > 30000 && mp3[4] < 70000, `taille MP3 plausible pour 2 s à 192 kb/s (${mp3[4]})`);
  await page.screenshot({ path: `${shots}/6-export-fini.png` });

  // Ouvrir une vidéo à deux pistes audio (dont une illisible, comme sur iPhone)
  await page.keyboard.press('Escape');
  await page.setInputFiles('#file-input', 'tests/fixtures/video-deux-pistes.mov');
  await page.waitForFunction(() => atelier.state.fileName === 'video-deux-pistes', null, { timeout: 15000 });
  const secs = await page.evaluate(() => atelier.state.track.duration);
  assert.ok(Math.abs(secs - 1) < 0.1, `le son de la vidéo est extrait (${secs.toFixed(3)} s)`);

  // Paysage
  await page.setViewportSize({ width: 932, height: 430 });
  await page.waitForTimeout(200);
  await page.screenshot({ path: `${shots}/7-paysage.png` });

  assert.deepEqual(errors, [], 'aucune erreur dans la console');
  console.log('✔ Tous les scénarios de bout en bout passent');
} finally {
  await browser.close();
  server.kill();
}
