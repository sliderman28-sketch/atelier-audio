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

const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] });
const errors = [];
try {
  const ctx = await browser.newContext({ ...devices['iPhone 14 Pro Max'], acceptDownloads: true, permissions: ['microphone', 'clipboard-read', 'clipboard-write'] });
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

  // ----- Étape 2 : panneau Voix -----
  await page.keyboard.press('Escape');
  await page.evaluate(() => atelier.loadDemo());
  const demoLen = await page.evaluate(() => atelier.state.track.length);
  const before = await page.evaluate(() => Array.from(atelier.state.track.render(20000, 20010)[0]));
  await page.tap('#btn-voice');
  await page.waitForSelector('#fx-dialog[open] .chip');
  await page.tap('.chip[data-preset="Homme"]');
  assert.equal(await page.inputValue('.slider[data-id="pitch"] input'), '-5', 'le préréglage règle la hauteur');
  await page.tap('[data-preview]');
  await page.waitForFunction(() => atelier.panels.preview.playing, null, { timeout: 15000 });
  // Bouger un curseur pendant l'écoute : l'aperçu se recalcule sans s'arrêter.
  await page.locator('.slider[data-id="grain"] input').fill('0.5');
  await page.waitForTimeout(1200);
  assert.ok(await page.evaluate(() => atelier.panels.preview.playing), 'l’aperçu continue');
  assert.equal(await page.evaluate(() => document.querySelector('.chip.on')), null, 'plus de préréglage actif après réglage manuel');
  await page.screenshot({ path: `${shots}/8-voix.png` });
  // Enregistrer un réglage perso
  await page.tap('[data-save]');
  await page.fill('[data-save-name]', 'Ma voix');
  await page.tap('[data-save-ok]');
  assert.ok(await page.isVisible('.chip[data-preset="Ma voix"]'), 'réglage perso affiché');
  await page.tap('[data-apply]');
  await page.waitForFunction(() => atelier.state.track.undoStack.at(-1)?.label === 'Voix', null, { timeout: 30000 });
  await page.waitForSelector('#busy', { state: 'hidden' });
  assert.equal(await page.evaluate(() => atelier.state.track.length), demoLen, 'la voix garde la durée');
  const after = await page.evaluate(() => Array.from(atelier.state.track.render(20000, 20010)[0]));
  assert.notDeepEqual(after, before, 'le son a changé');
  await page.tap('#btn-undo');
  assert.deepEqual(await page.evaluate(() => Array.from(atelier.state.track.render(20000, 20010)[0])), before, 'annuler la voix');
  // Le réglage perso survit à un rechargement.
  assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('atelier.voicePresets')).map((p) => p.name)), ['Ma voix']);

  // ----- Étape 2 : effets -----
  const sr2 = await page.evaluate(() => atelier.state.track.sampleRate);
  await page.tap('#btn-fx');
  await page.waitForSelector('#fx-dialog[open] .fx-tile');
  await page.screenshot({ path: `${shots}/9-effets.png` });
  await page.tap('[data-fx="fadein"]');
  await page.waitForSelector('#busy', { state: 'hidden' });
  const faded = await page.evaluate(() => atelier.state.track.render(0, 200)[0].reduce((a, b) => Math.max(a, Math.abs(b)), 0));
  assert.ok(faded < 0.02, `le début est en fondu (${faded})`);
  assert.equal(await page.evaluate(() => atelier.view.selection.b), 3 * sr2, 'fondu sur les 3 premières secondes');

  await page.evaluate(() => atelier.view.setSelection(0, atelier.state.track.length));
  await page.tap('#btn-fx');
  await page.tap('[data-fx="speed"]');
  await page.locator('.slider[data-id="pct"] input').fill('200');
  await page.tap('[data-preview]');
  await page.waitForFunction(() => atelier.panels.preview.playing, null, { timeout: 15000 });
  await page.screenshot({ path: `${shots}/10-vitesse.png` });
  await page.tap('[data-apply]');
  await page.waitForFunction((n) => Math.abs(atelier.state.track.length - n / 2) < 2, demoLen, { timeout: 30000 });

  await page.tap('#btn-fx');
  await page.tap('[data-fx="eq"]');
  await page.locator('[data-fx-preset="Voix plus claire"]').tap();
  assert.equal(await page.locator('.slider[data-id="presence"] input').inputValue(), '5', 'le préréglage règle les curseurs');
  await page.locator('.slider[data-id="bass"] input').fill('6');
  await page.screenshot({ path: `${shots}/18-egaliseur.png` });
  await page.tap('[data-apply]');
  await page.waitForFunction(() => atelier.state.track.undoStack.at(-1)?.label === 'Égaliseur', null, { timeout: 15000 });

  await page.tap('#btn-fx');
  await page.tap('[data-fx="reverse"]');
  await page.waitForFunction(() => atelier.state.track.undoStack.at(-1)?.label === 'Inverser', null, { timeout: 15000 });
  await page.waitForSelector('#busy', { state: 'hidden' });

  // ----- Prompt Suno -----
  await page.evaluate(async () => {
    const { synthSong } = await import('/tests/helpers/song.mjs');
    const { mono, sr } = synthSong({ voice: true, sr: 48000 });
    atelier.newProjectFrom([mono], sr, 'Morceau test');
  });
  await page.tap('#btn-suno');
  await page.waitForSelector('#suno-dialog[open] [data-analyze]');
  await page.screenshot({ path: `${shots}/19-suno-debut.png` });
  await page.tap('#suno-dialog [data-analyze]');
  await page.waitForSelector('#suno-dialog [data-results]:not([hidden])', { timeout: 60000 });
  const styles = await page.inputValue('#suno-dialog [data-out="styles"]');
  assert.match(styles, /128 BPM, A minor/, styles);
  assert.match(styles, /female vocals, .*French lyrics$/);
  const lyrics = await page.inputValue('#suno-dialog [data-out="lyrics"]');
  assert.match(lyrics, /^\[Intro\][\s\S]*\[Verse 1\][\s\S]*\[Chorus\]/);
  assert.equal(await page.locator('#suno-dialog .suno-sections li').count(), 6);
  // Portrait de la voix
  assert.ok(await page.isVisible('#suno-dialog [data-portrait]'), 'portrait affiché');
  assert.match(await page.textContent('#suno-dialog [data-portrait-facts]'), /Hauteur moyenne \d+ Hz/);
  assert.match(styles, /female vocals, mezzo-soprano voice/);
  await page.locator('#suno-dialog [data-portrait]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/22-portrait.png` });
  await page.locator('#suno-dialog [data-trait]', { hasText: 'Voix puissante' }).tap();
  assert.match(await page.inputValue('#suno-dialog [data-out="styles"]'), /powerful, belting voice/);
  await page.screenshot({ path: `${shots}/20-suno-analyse.png` });
  // Changer de genre et de voix met à jour les champs
  await page.locator('#suno-dialog input[name="sv"][value="none"] + span').tap();
  assert.match(await page.inputValue('#suno-dialog [data-out="styles"]'), /instrumental/);
  await page.locator('#suno-dialog input[name="sv"][value="female"] + span').tap();
  // Renommer une section
  await page.selectOption('#suno-dialog [data-label="2"]', 'Hook');
  assert.match(await page.inputValue('#suno-dialog [data-out="lyrics"]'), /\[Hook\]/);
  // Balises : en ajouter une et l'insérer
  await page.locator('#suno-dialog .suno-tags summary').tap();
  await page.fill('#suno-dialog [data-new-tag]', 'Drum Break');
  await page.tap('#suno-dialog [data-add-tag]');
  await page.locator('#suno-dialog [data-tag="Drum Break"]').tap();
  assert.match(await page.inputValue('#suno-dialog [data-out="lyrics"]'), /\[Drum Break\]/);
  await page.locator('#suno-dialog [data-out="styles"]').scrollIntoViewIfNeeded();
  await page.screenshot({ path: `${shots}/21-suno-champs.png` });
  await page.tap('#suno-dialog [data-copy-all]');
  await page.waitForSelector('#toast:not([hidden])');
  await page.tap('#suno-dialog [data-close]');

  // ----- Étape 3 : silences -----
  await page.evaluate(() => atelier.loadDemo()); // la démo contient un silence de 1,2 s
  const len3 = await page.evaluate(() => atelier.state.track.length);
  await page.tap('#btn-silences');
  await page.waitForSelector('#fx-dialog[open] [data-map]');
  await page.waitForFunction(() => /silence/.test(document.querySelector('[data-info]').textContent));
  await page.screenshot({ path: `${shots}/11-silences.png` });
  await page.tap('#fx-dialog [data-apply]');
  const len3b = await page.evaluate(() => atelier.state.track.length);
  assert.ok(len3b < len3 - 0.5 * 44100, `silence raccourci (${len3} → ${len3b})`);
  await page.tap('#btn-undo');

  // Découper en fichiers
  await page.tap('#btn-silences');
  await page.locator('input[name="silmode"][value="split"] + span').tap();
  await page.waitForFunction(() => /morceaux/.test(document.querySelector('[data-info]').textContent));
  await page.screenshot({ path: `${shots}/12-decouper.png` });
  const pieces = await page.evaluate(() => parseInt(document.querySelector('[data-info]').textContent, 10));
  assert.ok(pieces >= 2, `${pieces} morceaux`);
  await page.tap('#fx-dialog [data-apply]');
  await page.waitForSelector('#export-dialog[open]');
  await page.locator('input[name="fmt"][value="wav"] + span').tap();
  await page.tap('#exp-go');
  await page.waitForSelector('#exp-result:not([hidden])', { timeout: 20000 });
  assert.equal(await page.locator('#exp-files li').count(), pieces, 'un fichier par morceau');
  await page.screenshot({ path: `${shots}/13-fichiers.png` });
  await page.keyboard.press('Escape');

  // ----- Étape 3 : réduction de bruit -----
  await page.tap('#btn-fx');
  await page.tap('[data-fx="denoise"]');
  await page.tap('[data-apply]');
  await page.waitForFunction(() => atelier.state.track.undoStack.at(-1)?.label === 'Réduire le bruit', null, { timeout: 30000 });
  await page.waitForSelector('#busy', { state: 'hidden' });

  // ----- Étape 3 : sonnerie (refusée au-delà de 40 s, acceptée en dessous) -----
  await page.evaluate(() => atelier.view.setSelection(0, atelier.state.track.sampleRate * 2));
  await page.tap('#btn-export');
  await page.locator('input[name="fmt"][value="m4r"] + span').tap();
  assert.equal(await page.isDisabled('#exp-go'), false);
  await page.tap('#exp-go');
  await page.waitForSelector('#exp-result:not([hidden])', { timeout: 30000 });
  assert.match(await page.textContent('#exp-result-text'), /\.m4r/);
  assert.ok(await page.isVisible('#exp-ringtone-help'), 'mode d’emploi sonnerie affiché');
  await page.screenshot({ path: `${shots}/14-sonnerie.png` });
  await page.keyboard.press('Escape');

  // ----- Étape 3 : enregistrement au micro (micro simulé) -----
  await page.tap('#btn-open');
  await page.waitForSelector('#menu-dialog[open]');
  await page.screenshot({ path: `${shots}/15-menu.png` });
  await page.tap('#menu-record');
  await page.waitForSelector('#rec-dialog[open]');
  const recT0 = Date.now();
  await page.tap('#rec-toggle');
  await page.waitForTimeout(1600);
  await page.screenshot({ path: `${shots}/16-micro.png` });
  await page.tap('#rec-toggle');
  const recWall = (Date.now() - recT0) / 1000;
  await page.waitForSelector('#rec-after:not([hidden])');
  const oldId = await page.evaluate(() => atelier.state.projectId);
  await page.tap('#rec-new');
  await page.waitForFunction((id) => atelier.state.projectId !== id, oldId);
  const recSecs = await page.evaluate(() => atelier.state.track.duration);
  assert.ok(recSecs > 1 && recSecs <= recWall + 0.1, `enregistrement de ${recSecs.toFixed(2)} s pour ${recWall.toFixed(2)} s réelles`);
  const recPeak = await page.evaluate(() => atelier.state.track.minMax(0, atelier.state.track.length)[1]);
  assert.ok(recPeak > 0.01, 'le micro a capté du son');

  // ----- Étape 3 : projets sauvegardés, retrouvés après rechargement -----
  await page.evaluate(() => atelier.saveNow());
  const recId = await page.evaluate(() => atelier.state.projectId);
  await page.reload();
  await page.waitForSelector('#projects-box:not([hidden])');
  const names = await page.locator('#projects-list .p-name').allTextContents();
  assert.ok(names.some((n) => n.startsWith('Enregistrement')), `projets : ${names.join(', ')}`);
  assert.ok(names.includes('demo'), 'la démo modifiée est aussi sauvegardée');
  await page.screenshot({ path: `${shots}/17-projets.png` });
  await page.evaluate((id) => atelier.openProject(id), recId);
  const reopened = await page.evaluate(() => atelier.state.track.duration);
  assert.ok(Math.abs(reopened - recSecs) < 0.01, 'le projet rouvert a la même durée');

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
