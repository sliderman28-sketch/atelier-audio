import test from 'node:test';
import assert from 'node:assert/strict';
import { synthSong } from './helpers/song.mjs';
import { analyzeMusic } from '../js/dsp/analyze.js';
import { rankGenres, suggestDescriptors, buildSunoPrompt } from '../js/suno.js';

const instru = synthSong();
const sung = synthSong({ voice: true });
const aInstru = analyzeMusic(instru.mono, instru.sr);
const aSung = analyzeMusic(sung.mono, sung.sr);

test('tempo et tonalité', () => {
  for (const a of [aInstru, aSung]) {
    assert.ok(Math.abs(a.bpm - 128) <= 1, `${a.bpm} BPM`);
    assert.equal(a.key.name, 'A minor');
  }
});

test('structure : intro, couplet, refrain, couplet, refrain, outro', () => {
  assert.deepEqual(aSung.sections.map((s) => s.label), ['Intro', 'Verse', 'Chorus', 'Verse', 'Chorus', 'Outro']);
  // Limites à moins d'une mesure près
  const bar = sung.bar;
  const expected = [0, 8, 24, 40, 56, 72].map((b) => b * bar);
  aSung.sections.forEach((s, i) => assert.ok(Math.abs(s.start - expected[i]) < bar * 1.01, `section ${i} à ${s.start.toFixed(1)} s`));
  // Morceau électronique sans voix : refrains = drops
  assert.deepEqual(aInstru.sections.map((s) => s.label), ['Intro', 'Break', 'Drop', 'Break', 'Drop', 'Outro']);
});

test('voix détectée seulement quand il y en a une', () => {
  assert.equal(aInstru.vocals.present, false);
  assert.equal(aSung.vocals.present, true);
  assert.equal(aSung.vocals.gender, 'female'); // voix synthétique vers 220–350 Hz
});

test('genres proposés : électronique en tête', () => {
  const ids = rankGenres(aInstru).slice(0, 3).map((g) => g.id);
  assert.ok(ids.includes('techno'), ids.join(', '));
});

test('prompt Suno complet et cohérent', () => {
  const g = rankGenres(aSung);
  const d = suggestDescriptors(aSung, g[0]).filter((x) => x.on).map((x) => x.text);
  const p = buildSunoPrompt(aSung, { genres: ['pop'], descriptors: d, language: 'French', title: 'Essai' });
  assert.match(p.styles, /^pop, 128 BPM, A minor/);
  assert.match(p.styles, /female vocals, French lyrics/);
  assert.ok(p.styles.length <= 1000);
  assert.match(p.lyrics, /^\[Intro\]/);
  assert.match(p.lyrics, /\[Verse 1\][\s\S]*\[Chorus\][\s\S]*\[Verse 2\][\s\S]*\[Outro\][\s\S]*\[End\]$/);
  assert.match(p.exclude, /male vocals/);
  assert.equal(p.instrumental, false);
  assert.equal(p.vocalGender, 'female');
  const pi = buildSunoPrompt(aInstru, { genres: ['techno'], descriptors: [] });
  assert.equal(pi.instrumental, true);
  assert.match(pi.styles, /instrumental/);
  assert.match(pi.exclude, /vocals/);
  assert.match(pi.lyrics, /\[Drop\]/);
});

test('portrait de la voix : tessiture, vibrato, grain', () => {
  const p = aSung.vocals.portrait;
  assert.ok(p, 'portrait présent');
  assert.ok(Math.abs(p.vibratoDepth - 41) < 12, `vibrato ${p.vibratoDepth.toFixed(0)} cents crête à crête`);
  const on = p.traits.filter((t) => t.on).map((t) => t.id);
  assert.ok(on.includes('tessitura') && on.includes('vibrato'));
  assert.equal(p.traits.find((t) => t.id === 'texture').text, 'clear, smooth voice');
  const plan = [['intro', 4], ['verse', 8], ['chorus', 8], ['outro', 4]];
  const rasp = synthSong({ voice: true, plan, rasp: 1 });
  assert.match(analyzeMusic(rasp.mono, rasp.sr).vocals.portrait.traits.find((t) => t.id === 'texture').text, /raspy/);
  const breath = synthSong({ voice: true, plan, breath: 0.6 });
  assert.match(analyzeMusic(breath.mono, breath.sr).vocals.portrait.traits.find((t) => t.id === 'texture').text, /breathy/);
  // Les traits arrivent dans le champ Styles, juste après le genre vocal.
  const pr = buildSunoPrompt(aSung, { genres: ['pop'], voiceTraits: ['mezzo-soprano voice', 'subtle vibrato'] });
  assert.match(pr.styles, /female vocals, mezzo-soprano voice, subtle vibrato/);
  assert.equal(aInstru.vocals.portrait, null);
});
