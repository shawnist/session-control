// A track or bus named the way a person says it ("the lead vocal", "backing vocals", "left guitar")
// matched to the one track it can only mean (Vox Lead, Vox BV, Gtr L). An agent that hears "pan the
// lead vocal" writes that name into its first step; refusing it costs a Track Sheet read and a
// second attempt. The match is by whole words, in any order, and only ever answers when exactly one
// track or bus fits: two candidates are no match, and the caller's own error names what exists.

const FILLER = new Set(['the', 'a', 'an', 'my', 'track', 'tracks', 'bus', 'channel', 'aux']);

// Studio shorthand and the words people say for it. Both sides fold to one token.
const SAME = new Map(Object.entries({
  vocal: 'vox', vocals: 'vox', voc: 'vox', vox: 'vox', voice: 'vox',
  guitar: 'gtr', guitars: 'gtr', gtr: 'gtr', gtrs: 'gtr', gt: 'gtr',
  drum: 'drums', drums: 'drums',
  keyboard: 'keys', keyboards: 'keys', keys: 'keys', key: 'keys',
  left: 'l', l: 'l', right: 'r', r: 'r',
  backing: 'bv', background: 'bv', bg: 'bv', bgv: 'bv', bgvs: 'bv', bv: 'bv', bvs: 'bv', harmony: 'bv', harmonies: 'bv',
  acoustic: 'ac', ac: 'ac', electric: 'el', el: 'el',
  overhead: 'oh', overheads: 'oh', oh: 'oh',
  reverb: 'verb', verb: 'verb',
}));

/** The folded word list of a name: lower case, shorthand unified, filler dropped. */
export function spokenWords(name) {
  const words = String(name ?? '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  // "backing vocal" is one idea (bv + vox); "bgv" alone already says both.
  const out = [];
  for (const w of words) {
    if (FILLER.has(w)) continue;
    const folded = SAME.get(w) ?? w;
    // A backing vocal is a vocal: "BV Hi" answers to "backing vocal", and "bgv" says both words.
    if (folded === 'bv') { out.push('bv', 'vox'); continue; }
    out.push(folded);
  }
  return [...new Set(out)];
}

/**
 * The one part (track or bus) a spoken name means, or null. `parts` carry `name`. A name that is
 * some part's exact name is left to the exact resolvers: this answers only for names that are not.
 */
export function spokenMatch(query, parts) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q || parts.some((p) => String(p.name).trim().toLowerCase() === q)) return null;
  const want = spokenWords(q);
  if (!want.length) return null;
  const sets = parts.map((p) => ({ part: p, words: spokenWords(p.name) }));
  const within = sets.filter(({ words }) => want.every((w) => words.includes(w)));
  if (within.length === 1) return within[0].part;
  // Several tracks contain the words ("Vox" in Vox Lead and Vox BV): one that is exactly those words wins.
  const equal = within.filter(({ words }) => words.length === want.length);
  return equal.length === 1 ? equal[0].part : null;
}

/**
 * Every part a spoken name fits, when it fits more than one and so matched none: "backing vocal"
 * with BV Hi, BV Mid and BV Low. Empty when the name fits one part (it resolved) or nothing.
 */
export function spokenCandidates(query, parts) {
  const q = String(query ?? '').trim().toLowerCase();
  const want = spokenWords(q);
  if (!want.length || spokenMatch(q, parts)) return [];
  const within = parts.filter((p) => { const words = spokenWords(p.name); return want.every((w) => words.includes(w)); });
  return within.length > 1 ? within : [];
}

/** LUNA's own click and count-in tracks and cue buses: never what a musician names, and not on the Track Sheet. */
export const systemPart = (part) => (part.state
  ? /^(click|count_in)$/.test(part.state.track_type ?? '') || /^cue_/.test(part.state.bus_type ?? '')
  : /^(CLICK|count_in|CUE \d+)$/.test(String(part.name)));

/** "tracks: Drums, Bass DI; buses: Plate", for an error that has to say what exists. */
export function partNames(parts, limit = 40) {
  const list = (kind) => parts.filter((p) => p.kind === kind).map((p) => p.name);
  const some = (names) => (names.length > limit ? `${names.slice(0, limit).join(', ')}, … (${names.length})` : names.join(', '));
  const tracks = list('track'); const buses = list('bus');
  return [tracks.length ? `tracks: ${some(tracks)}` : '', buses.length ? `buses: ${some(buses)}` : ''].filter(Boolean).join('; ');
}
