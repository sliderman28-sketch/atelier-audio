// Morceau synthétique pour les tests : structure connue, tempo et tonalité connus.
export function synthSong({ sr = 44100, bpm = 128, plan, voice = false, breath = 0, rasp = 0, band = true } = {}) {
  const beat = (60 / bpm) * sr;
  const bar = beat * 4;
  // Accords de la mineur : Am, F, C, G (fondamentales en Hz)
  const prog = [[220, 261.63, 329.63], [174.61, 220, 261.63], [261.63, 329.63, 392], [196, 246.94, 293.66]];
  plan ??= [['intro', 8], ['verse', 16], ['chorus', 16], ['verse', 16], ['chorus', 16], ['outro', 8]];
  const totalBars = plan.reduce((t, p) => t + p[1], 0);
  const n = Math.round(totalBars * bar);
  const out = new Float32Array(n);
  let rand = 12345;
  const noise = () => ((rand = (rand * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) * 2 - 1;
  let barIndex = 0;
  for (const [kind, bars] of plan) {
    for (let b = 0; b < bars; b++, barIndex++) {
      const b0 = Math.round(barIndex * bar);
      const chord = prog[Math.floor(b / 2) % 4];
      for (let i = 0; i < Math.round(bar) && b0 + i < n; i++) {
        const t = i / sr;
        const posBeat = (i % beat) / sr;
        let v = 0;
        if (!band) continue;
        // grosse caisse sur chaque temps
        if (kind !== 'outro') v += 0.6 * Math.sin(2 * Math.PI * (50 + 80 * Math.exp(-posBeat * 30)) * posBeat) * Math.exp(-posBeat * 9);
        // charleston sur les contretemps
        const off = ((i + beat / 2) % beat) / sr;
        if (kind !== 'outro') v += 0.12 * noise() * Math.exp(-off * 60);
        // basse
        if (kind === 'verse' || kind === 'chorus') v += 0.25 * Math.sin(2 * Math.PI * (chord[0] / 2) * t);
        // nappe / accords
        const amp = kind === 'chorus' ? 0.22 : kind === 'intro' ? 0 : 0.07;
        if (amp) for (const f of chord) {
          v += amp * (Math.sin(2 * Math.PI * f * t) + (kind === 'chorus' ? 0.5 * Math.sin(4 * Math.PI * f * t) + 0.3 * Math.sin(6 * Math.PI * f * t) : 0));
        }
        if (kind === 'outro') v += 0.15 * (1 - b / bars) * chord.reduce((s, f) => s + Math.sin(2 * Math.PI * f * t), 0);
        out[b0 + i] += v * 0.5;
      }
    }
  }
  if (voice) {
    // voix chantée qui glisse (vibrato) dans couplets et refrains
    let ph = 0;
    let bi = 0;
    let jit = 0;
    for (const [kind, bars] of plan) {
      const s0 = Math.round(bi * bar), s1 = Math.round((bi + bars) * bar);
      bi += bars;
      if (kind !== 'verse' && kind !== 'chorus') continue;
      for (let i = s0; i < s1 && i < n; i++) {
        const t = i / sr;
        const note = 220 * 2 ** ((Math.floor(t * 2) % 5) * 2 / 12);
        // rauque : période irrégulière d'un cycle à l'autre
        if (rasp && Math.floor(ph / (2 * Math.PI)) !== Math.floor((ph + (2 * Math.PI * note) / sr) / (2 * Math.PI))) jit = (noise() * rasp * 0.03);
        const f0 = note * (1 + 0.012 * Math.sin(2 * Math.PI * 5.5 * t) + jit);
        ph += (2 * Math.PI * f0) / sr;
        let v = 0;
        for (let h = 1; h < 12; h++) v += (0.3 / h) * Math.sin(h * ph) * (1 + 2 * Math.exp(-(((h * f0 - 800) / 300) ** 2)));
        // souffle : bruit modulé par les impulsions de la voix
        if (breath) v = v * (1 - 0.5 * breath) + breath * 0.5 * noise() * (0.6 + 0.4 * Math.cos(ph));
        out[i] += 0.25 * v;
      }
    }
  }
  return { mono: out, sr, bar: bar / sr, totalBars };
}
