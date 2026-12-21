// Catalogue des balises Suno (méta-tags entre crochets dans le champ Paroles).
// Suno en ajoute régulièrement : l'utilisateur peut compléter cette liste dans l'app,
// ses ajouts sont gardés sur l'appareil.

export const SUNO_TAGS = [
  {
    group: 'Structure',
    tags: ['Intro', 'Verse', 'Pre-Chorus', 'Chorus', 'Post-Chorus', 'Hook', 'Bridge', 'Interlude',
      'Break', 'Breakdown', 'Build-Up', 'Drop', 'Instrumental', 'Solo', 'Outro', 'Fade Out', 'End'],
  },
  {
    group: 'Voix',
    tags: ['Male Vocal', 'Female Vocal', 'Duet', 'Choir', 'Harmonies', 'Backing Vocals', 'Spoken Word',
      'Whisper', 'Rap', 'Ad-libs', 'Falsetto', 'Belting', 'Vocal Chop', 'Humming'],
  },
  {
    group: 'Énergie',
    tags: ['Soft', 'Quiet', 'Calm', 'Building', 'Rising Tension', 'Powerful', 'Explosive', 'Climax',
      'Half-Time', 'Double-Time', 'Stop', 'Silence'],
  },
  {
    group: 'Instruments',
    tags: ['Guitar Solo', 'Piano Solo', 'Sax Solo', 'Synth Solo', 'Drum Fill', 'Drum Solo', 'Bass Drop',
      'Riser', 'Strings', 'Acoustic Guitar', 'Electric Guitar', 'Piano', 'Synth Pad', '808'],
  },
];

const STORE_KEY = 'atelier.sunoTags';

/** Balises ajoutées par l'utilisateur : [{ group, tag }]. */
export function loadUserTags() {
  try {
    const v = JSON.parse(localStorage.getItem(STORE_KEY) || '[]');
    return Array.isArray(v) ? v.filter((t) => t && typeof t.tag === 'string') : [];
  } catch {
    return [];
  }
}

export function saveUserTags(list) {
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(list));
  } catch { /* stockage plein ou interdit */ }
}

/** Catalogue complet (intégré + ajouts), groupé. */
export function allTags(user = loadUserTags()) {
  const groups = SUNO_TAGS.map((g) => ({ group: g.group, tags: g.tags.map((t) => ({ tag: t, user: false })) }));
  for (const u of user) {
    let g = groups.find((x) => x.group === u.group);
    if (!g) groups.push((g = { group: u.group, tags: [] }));
    if (!g.tags.some((t) => t.tag.toLowerCase() === u.tag.toLowerCase())) g.tags.push({ tag: u.tag, user: true });
  }
  return groups;
}

/** Nom français d'une balise de structure, pour l'affichage. */
export const LABEL_FR = {
  Intro: 'Intro',
  Verse: 'Couplet',
  'Pre-Chorus': 'Pré-refrain',
  Chorus: 'Refrain',
  'Post-Chorus': 'Post-refrain',
  Hook: 'Accroche',
  Bridge: 'Pont',
  Interlude: 'Interlude',
  Break: 'Pause',
  Breakdown: 'Breakdown (creux)',
  'Build-Up': 'Montée',
  Drop: 'Drop',
  Instrumental: 'Instrumental',
  Solo: 'Solo',
  Outro: 'Outro',
  'Fade Out': 'Fondu final',
  End: 'Fin',
};
