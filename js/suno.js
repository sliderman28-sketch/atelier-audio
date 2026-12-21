// Construction du prompt Suno à partir de l'analyse du morceau.
// Les termes envoyés à Suno sont en anglais : c'est la langue qu'il comprend le mieux.

const clamp01 = (v) => Math.max(0, Math.min(1, v));

/**
 * Genres reconnaissables par des mesures simples. Chaque genre décrit ce qu'on attend :
 * bpm (plage), et des valeurs 0..1 pour perc (batterie marquée), vocal, bright (son brillant),
 * bass, dist (son saturé / bruité), dyn (nuances). null = indifférent.
 */
export const GENRES = [
  { id: 'techno', fr: 'Techno', bpm: [124, 142], perc: 1, vocal: 0, bass: 0.8, dyn: 0.1, family: 'electronic' },
  { id: 'house', fr: 'House', bpm: [118, 128], perc: 0.9, vocal: 0.3, bass: 0.7, dyn: 0.15, family: 'electronic' },
  { id: 'deep house', fr: 'Deep house', bpm: [115, 125], perc: 0.8, vocal: 0.2, bright: 0.25, bass: 0.7, dyn: 0.2, family: 'electronic' },
  { id: 'trance', fr: 'Trance', bpm: [130, 142], perc: 0.9, vocal: 0.2, bright: 0.6, dyn: 0.3, family: 'electronic' },
  { id: 'drum and bass', fr: 'Drum and bass', bpm: [165, 178], perc: 1, vocal: 0.2, bass: 0.8, family: 'electronic' },
  { id: 'dubstep', fr: 'Dubstep', bpm: [138, 150], perc: 0.9, bass: 1, dist: 0.6, dyn: 0.3, family: 'electronic' },
  { id: 'EDM', fr: 'EDM', bpm: [124, 132], perc: 0.9, vocal: 0.4, bright: 0.6, dyn: 0.4, family: 'electronic' },
  { id: 'synthwave', fr: 'Synthwave', bpm: [80, 118], perc: 0.7, vocal: 0.3, bright: 0.45, dyn: 0.2, family: 'electronic' },
  { id: 'ambient', fr: 'Ambient', bpm: null, perc: 0, vocal: 0, bright: 0.3, dyn: 0.6, family: 'electronic' },
  { id: 'trap', fr: 'Trap', bpm: [130, 150], perc: 0.8, vocal: 0.8, bass: 1, dyn: 0.1, family: 'urban' },
  { id: 'hip hop', fr: 'Hip-hop', bpm: [80, 100], perc: 0.9, vocal: 0.9, bass: 0.7, dyn: 0.2, family: 'urban' },
  { id: 'boom bap', fr: 'Boom bap', bpm: [84, 96], perc: 1, vocal: 0.9, bright: 0.35, dyn: 0.2, family: 'urban' },
  { id: 'lo-fi hip hop', fr: 'Lo-fi', bpm: [70, 92], perc: 0.6, vocal: 0.1, bright: 0.15, dyn: 0.25, family: 'urban' },
  { id: 'R&B', fr: 'R&B', bpm: [60, 100], perc: 0.6, vocal: 1, bass: 0.6, dyn: 0.35, family: 'urban' },
  { id: 'reggaeton', fr: 'Reggaeton', bpm: [88, 100], perc: 0.9, vocal: 0.9, bass: 0.8, dyn: 0.15, family: 'urban' },
  { id: 'afrobeats', fr: 'Afrobeats', bpm: [98, 115], perc: 0.8, vocal: 0.9, dyn: 0.25, family: 'urban' },
  { id: 'pop', fr: 'Pop', bpm: [95, 130], perc: 0.7, vocal: 1, bright: 0.55, dyn: 0.25, family: 'pop' },
  { id: 'dance pop', fr: 'Dance pop', bpm: [115, 130], perc: 0.9, vocal: 1, bright: 0.6, dyn: 0.15, family: 'pop' },
  { id: 'synthpop', fr: 'Synthpop', bpm: [100, 130], perc: 0.8, vocal: 0.9, bright: 0.55, dyn: 0.2, family: 'pop' },
  { id: 'pop ballad', fr: 'Ballade pop', bpm: [60, 85], perc: 0.3, vocal: 1, dyn: 0.6, family: 'pop' },
  { id: 'chanson française', fr: 'Chanson française', bpm: [70, 120], perc: 0.4, vocal: 1, dyn: 0.5, family: 'pop' },
  { id: 'rock', fr: 'Rock', bpm: [100, 150], perc: 0.8, vocal: 0.9, dist: 0.6, bright: 0.6, dyn: 0.3, family: 'rock' },
  { id: 'indie rock', fr: 'Rock indé', bpm: [100, 140], perc: 0.7, vocal: 0.9, dist: 0.45, dyn: 0.4, family: 'rock' },
  { id: 'punk rock', fr: 'Punk', bpm: [150, 200], perc: 0.9, vocal: 0.9, dist: 0.8, bright: 0.7, dyn: 0.1, family: 'rock' },
  { id: 'metal', fr: 'Metal', bpm: [100, 200], perc: 0.9, vocal: 0.8, dist: 1, bright: 0.6, dyn: 0.1, family: 'rock' },
  { id: 'funk', fr: 'Funk', bpm: [95, 120], perc: 0.9, vocal: 0.6, bass: 0.7, dyn: 0.4, family: 'groove' },
  { id: 'disco', fr: 'Disco', bpm: [110, 128], perc: 0.9, vocal: 0.8, bright: 0.6, dyn: 0.3, family: 'groove' },
  { id: 'reggae', fr: 'Reggae', bpm: [65, 90], perc: 0.7, vocal: 0.9, bass: 0.8, dyn: 0.35, family: 'groove' },
  { id: 'jazz', fr: 'Jazz', bpm: [80, 180], perc: 0.4, vocal: 0.4, bright: 0.4, dist: 0.1, dyn: 0.8, family: 'acoustic' },
  { id: 'soul', fr: 'Soul', bpm: [70, 110], perc: 0.6, vocal: 1, dyn: 0.5, family: 'acoustic' },
  { id: 'folk', fr: 'Folk', bpm: [80, 130], perc: 0.3, vocal: 0.9, bass: 0.3, dist: 0.1, dyn: 0.6, family: 'acoustic' },
  { id: 'acoustic', fr: 'Acoustique', bpm: [70, 130], perc: 0.2, vocal: 0.8, bass: 0.25, dist: 0.05, dyn: 0.7, family: 'acoustic' },
  { id: 'country', fr: 'Country', bpm: [90, 130], perc: 0.6, vocal: 1, bright: 0.55, dyn: 0.4, family: 'acoustic' },
  { id: 'cinematic', fr: 'Musique de film', bpm: null, perc: 0.3, vocal: 0, dyn: 1, family: 'orchestral' },
  { id: 'classical piano', fr: 'Piano classique', bpm: null, perc: 0, vocal: 0, bass: 0.3, dist: 0, dyn: 0.9, family: 'orchestral' },
];

const OPPOSITES = {
  electronic: ['acoustic', 'country', 'folk', 'orchestral'],
  urban: ['country', 'metal', 'orchestral'],
  pop: ['metal', 'death growl', 'noise'],
  rock: ['EDM', 'trap', 'autotune'],
  groove: ['metal', 'trap'],
  acoustic: ['EDM', 'dubstep', 'heavy synth', '808'],
  orchestral: ['trap', 'EDM', 'distorted guitar'],
};

/** Genres classés du plus probable au moins probable. */
export function rankGenres(a) {
  const f = a.features;
  const vals = { perc: f.perc, vocal: f.vocal, bright: f.bright, bass: f.bass, dist: f.dist, dyn: f.dyn };
  const weights = { perc: 1.5, vocal: 1.5, bright: 0.8, bass: 0.8, dist: 1, dyn: 0.8 };
  const scored = GENRES.map((g) => {
    let pen = 0;
    for (const k of Object.keys(weights)) if (g[k] != null) pen += weights[k] * (vals[k] - g[k]) ** 2;
    let bpmFit = 1;
    if (g.bpm) {
      if (!a.rhythmic) bpmFit = 0.35;
      else {
        const dist = (b) => (b < g.bpm[0] ? g.bpm[0] - b : b > g.bpm[1] ? b - g.bpm[1] : 0);
        // Un tempo mesuré peut être la moitié ou le double du tempo ressenti.
        const d = Math.min(dist(a.bpm), dist(a.bpm * 2) + 3, dist(a.bpm / 2) + 3);
        bpmFit = Math.exp(-d / 8);
      }
    } else if (a.rhythmic && f.perc > 0.5) bpmFit = 0.5;
    return { ...g, score: bpmFit * Math.exp(-pen) };
  });
  return scored.sort((x, y) => y.score - x.score);
}

/** Descripteurs de son proposés (anglais), avec ceux cochés d'office. */
export function suggestDescriptors(a, genre) {
  const f = a.features;
  const family = genre?.family;
  const out = [];
  const add = (text, fr, on) => out.push({ text, fr, on: !!on });
  add(a.key.mode === 'minor' ? 'dark, melancholic mood' : 'uplifting, bright mood', a.key.mode === 'minor' ? 'Ambiance sombre' : 'Ambiance lumineuse', a.key.confidence > 0.4);
  if (a.rhythmic) {
    if (a.bpm >= 125 || f.perc > 0.75) add('driving, energetic', 'Énergique', true);
    else if (a.bpm < 90) add('laid-back groove', 'Posé', true);
  } else add('free tempo, atmospheric', 'Sans rythme marqué', true);
  if (f.perc > 0.7) add(family === 'electronic' ? 'four-on-the-floor kick, punchy drums' : 'punchy drums', 'Batterie percutante', true);
  else if (f.perc < 0.2) add('minimal percussion', 'Peu de percussions', true);
  if (f.bass > 0.65) add(family === 'electronic' || family === 'urban' ? 'deep sub-bass' : 'heavy bass', 'Basses lourdes', true);
  if (f.bright < 0.25) add('warm, dark tone', 'Son chaud et sombre', true);
  else if (f.bright > 0.65) add('bright, crisp production', 'Son brillant', true);
  if (f.dist > 0.6) add(family === 'rock' ? 'distorted guitars' : 'gritty, distorted texture', 'Son saturé', true);
  if (f.dyn < 0.2) add('loud, polished mix', 'Mixage compact et fort', false);
  else if (f.dyn > 0.65) add('dynamic, wide range', 'Nuances marquées', true);
  const levels = a.sections.map((s) => s.level);
  if (levels.length > 2 && Math.max(...levels) - Math.min(...levels) > 8) {
    add(family === 'electronic' ? 'big build-ups and drops' : 'strong contrast between quiet and loud parts', 'Gros contrastes', true);
  }
  add('lush reverb', 'Beaucoup de réverbération', false);
  add('lo-fi texture', 'Grain lo-fi', false);
  add('live band feel', 'Son de groupe live', false);
  add('cinematic', 'Cinématique', false);
  return out;
}

/** Description courte d'une section pour la balise (anglais). */
function sectionHint(s, a, prev) {
  const bits = [];
  if (s.level > -2) bits.push('full energy');
  else if (s.level < -9) bits.push('soft, sparse');
  else if (s.level < -5) bits.push('lower energy');
  if (s.trend > 4) bits.push('rising');
  if (s.trend < -6) bits.push('fading');
  if (prev && prev.level < s.level - 6 && (s.label === 'Drop' || s.label === 'Chorus')) bits.push('big impact');
  if (s.bars) bits.push(`${s.bars} bars`);
  return bits.join(', ');
}

/**
 * Construit tous les champs Suno.
 * choices : { genres: [id], descriptors: [texte], voiceTraits: [texte], vocals: 'male'|'female'|'none'|'auto',
 *             sections (éditées), language, title, hints (bool), genreConfidence (0..1) }
 */
export function buildSunoPrompt(a, choices) {
  const sections = choices.sections || a.sections;
  const vocals = choices.vocals && choices.vocals !== 'auto' ? choices.vocals : a.vocals.present ? a.vocals.gender || 'female' : 'none';
  const instrumental = vocals === 'none';
  const genreList = (choices.genres || []).map((id) => GENRES.find((g) => g.id === id)?.id || id);
  const main = GENRES.find((g) => g.id === genreList[0]);

  // ----- Styles -----
  const style = [];
  style.push(...genreList);
  if (a.rhythmic) style.push(`${Math.round(a.bpm)} BPM`);
  if (a.key.confidence > 0.25) style.push(a.key.name);
  style.push(...(choices.descriptors || []));
  if (instrumental) style.push('instrumental');
  else {
    style.push(vocals === 'male' ? 'male vocals' : 'female vocals');
    style.push(...(choices.voiceTraits || []));
    if (choices.language) style.push(`${choices.language} lyrics`);
  }
  let styles = [...new Set(style.filter(Boolean))].join(', ');
  if (styles.length > 1000) styles = styles.slice(0, 997) + '...';

  // ----- Paroles : la trame des sections -----
  const lines = [];
  const counts = {};
  const total = {};
  for (const s of sections) total[s.label] = (total[s.label] || 0) + 1;
  let prev = null;
  for (const s of sections) {
    counts[s.label] = (counts[s.label] || 0) + 1;
    const numbered = s.label === 'Verse' && total.Verse > 1 ? `Verse ${counts.Verse}` : s.label;
    const hint = choices.hints === false ? '' : sectionHint(s, a, prev);
    lines.push(`[${numbered}]`);
    if (hint) lines.push(`[${hint}]`);
    if (!instrumental && s.sung) lines.push('');
    lines.push('');
    prev = s;
  }
  if (a.fadeOut) lines.push('[Fade Out]');
  lines.push('[End]');
  const lyrics = lines.join('\n').replace(/\n{3,}/g, '\n\n');

  // ----- Exclure -----
  const exclude = new Set(main ? OPPOSITES[main.family] || [] : []);
  if (instrumental) exclude.add('vocals');
  else exclude.add(vocals === 'male' ? 'female vocals' : 'male vocals');
  for (const g of genreList) exclude.delete(g);

  // ----- Réglages -----
  // Pour coller au morceau : peu d'étrangeté, forte influence du style.
  const weirdness = Math.round(25 + 20 * clamp01(1 - (choices.genreConfidence ?? 0.5)));
  const styleInfluence = 75;

  return {
    lyrics,
    styles,
    exclude: [...exclude].join(', '),
    vocalGender: instrumental ? null : vocals,
    instrumental,
    weirdness,
    styleInfluence,
    title: choices.title || '',
  };
}
