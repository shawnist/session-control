// "Steps cover this": after a script runs (or is refused), the step strings that would have done
// the same work, when the script's helper calls have step equivalents. Advice only, attached to
// the result, so an agent that reached for a script learns the cheaper, checked path in the same
// turn. Static and conservative: literal arguments become step text, anything dynamic becomes a
// placeholder in angle brackets, and raw SDK or port use means the list is a partial cover.

const STR = String.raw`(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|` + '`([^`$]*)`' + ')';
const lit = (m, i) => m[i] ?? m[i + 1] ?? m[i + 2];
const q = (v) => (v === undefined ? '<name>' : /[\s"]/.test(v) ? JSON.stringify(v) : v);
const num = String.raw`(-?\d+(?:\.\d+)?)`;
const slugOf = (v) => (v === undefined ? '<name>' : String(v).trim().toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-|-$/g, ''));

const RULES = [
  { re: new RegExp(String.raw`studio\.add\(\s*${STR}\s*,\s*${STR}\s*(?:,\s*\{[^}]*slot\s*:\s*['"]instrument['"][^}]*\})?`, 'g'), step: (m) => `insert ${q(lit(m, 1))} ${q(lit(m, 4))}${/slot\s*:\s*['"]instrument/.test(m[0]) ? ' instrument' : ''}` },
  { re: new RegExp(String.raw`studio\.removePlugin\(\s*${STR}\s*,\s*${STR}`, 'g'), step: (m) => `remove ${q(lit(m, 1))} ${q(lit(m, 4))}` },
  { re: new RegExp(String.raw`studio\.newTrack\(\s*${STR}`, 'g'), step: (m) => `new-track ${q(lit(m, 1))}` },
  { re: new RegExp(String.raw`studio\.plugin\(\s*${STR}\s*,\s*${STR}`, 'g'), step: (m) => `read luna/${slugOf(lit(m, 1))}/${slugOf(lit(m, 4))}  (a loaded plug-in; preset and set steps address it the same way)` },
  { re: new RegExp(String.raw`\.preset\(\s*${STR}`, 'g'), step: (m) => `preset <track> <plug-in> ${q(lit(m, 1))}` },
  { re: new RegExp(String.raw`\.parameter\(\s*${STR}\s*,\s*([^)]+)\)`, 'g'), step: (m) => `set luna/<track>/<plug-in>/${slugOf(lit(m, 1))} ${m[4].trim()}` },
  { re: new RegExp(String.raw`context\.describe\(`, 'g'), step: () => 'read luna/<track or plug-in path>' },
  { re: new RegExp(String.raw`studio\.set\(\s*${STR}\s*,\s*([^)]+)\)`, 'g'), step: (m) => `set ${lit(m, 1)} ${m[4].trim().replace(/^['"]|['"]$/g, '')}` },
  { re: /studio\.set\(\s*\{((?:[^{}]|\{[^{}]*\})*)\}\s*\)/g, step: (m) => `set {${m[1].replace(/['"]/g, '').replace(/\s+/g, ' ').trim()}}` },
  { re: new RegExp(String.raw`studio\.plugins\(\s*${STR}`, 'g'), step: (m) => `find-plugin ${lit(m, 1)}` },
  { re: new RegExp(String.raw`studio\.locate\(\s*${num}`, 'g'), step: (m) => `locate ${m[1]}` },
  { re: /studio\.(play|stop|record)\(\)/g, step: (m) => m[1] },
  { re: /\.setLoop\(/g, step: () => 'loop <from bar> <to bar>' },
  { re: /\.looping\.set\(\s*false/g, step: () => 'loop off' },
  { re: new RegExp(String.raw`\.(?:seek|setPlayStart)\(\s*(?:\{\s*bar\s*:\s*${num}\s*\}|${num})?`, 'g'), step: (m) => `locate ${m[1] ?? m[2] ?? '<bar>'}` },
  { re: /\b(?:t|transport|s\.transport|session\.transport)\.(play|stop|record)\(\)/g, step: (m) => m[1] },
  { re: new RegExp(String.raw`\.effects\.byId\([^)]*\)[^;]*\.setPlugin\(\s*${STR}`, 'g'), step: (m) => `insert <track> ${q(lit(m, 1))}  (or replace <track> <old> ${q(lit(m, 1))})` },
  { re: new RegExp(String.raw`\.mute\.(?:real\.)?set\(\s*(true|false)`, 'g'), step: (m) => `set luna/<track>/mute ${m[1] === 'true' ? 'on' : 'off'}` },
  { re: new RegExp(String.raw`\.solo\.(?:real\.)?set\(\s*(true|false)`, 'g'), step: (m) => `set luna/<track>/solo ${m[1] === 'true' ? 'on' : 'off'}` },
  { re: new RegExp(String.raw`\.(?:gain|volume)\.(?:real\.)?set\(\s*([^)]+)\)`, 'g'), step: (m) => `set luna/<track>/volume ${m[1].trim()}` },
  { re: new RegExp(String.raw`\.pan\.(?:real\.)?set\(\s*([^)]+)\)`, 'g'), step: (m) => `set luna/<track>/pan ${m[1].trim()}` },
  { re: /session\.addMarker\(|\.addMarker\(/g, step: () => 'marker <name> <bar>' },
  { re: /musical\.setTempo\(\s*([^)]+)\)/g, step: (m) => `tempo ${m[1].trim()}` },
  { re: /\.bounce\(/g, step: () => 'bounce <tracks> from bar <a> to bar <b> [to new track]' },
  { re: /\.deleteNotes\(/g, step: () => 'clear-notes <track> [from bar <a> to bar <b>]' },
  { re: /\.(?:addNotes|createNotes)\(/g, step: () => 'write-notes <track> {<pitches>} at bar <n> for <length>' },
  { re: /\.setVelocities\(/g, step: () => 'velocity <track> <value or percent>' },
  { re: /\.setMuted\(/g, step: () => 'mute-clip <track> [at <position>]' },
  { re: /\.exportMain\(/g, step: () => 'export from bar <a> to bar <b>' },
];

// Signs the script does something no step reaches: raw SDK objects beyond the mapped calls, ports,
// the SDK class itself, or a control loop over discovered data.
const BEYOND_STEPS = /\bports\.|\bLuna\.|client\.raw|context\.(?:describe|effect|track|tracks|session|midi|ref)\b|\.controls\.|\.params\b|for\s*\(|\.map\(|\.filter\(|Promise\.all/;

/** The step list a script could have been, or undefined when nothing in it maps to a step. */
export function stepsCover(source) {
  if (typeof source !== 'string' || !source.trim()) return undefined;
  if (/\bstudio\.steps\(/.test(source)) return undefined; // already steps
  const found = [];
  for (const { re, step } of RULES) {
    re.lastIndex = 0;
    for (const m of source.matchAll(re)) { const s = step(m); if (s && !found.includes(s)) found.push(s); }
  }
  if (!found.length) return undefined;
  const beyond = BEYOND_STEPS.test(source.replace(/\bstudio\.(?:add|removePlugin|newTrack|plugin|plugins|set|locate|play|stop|record)\(/g, 'x('));
  const coverage = beyond ? 'part' : 'all';
  return {
    stepsCoverage: coverage,
    stepsCoverThis: found.slice(0, 16),
    stepsNote: coverage === 'all'
      ? 'Every helper call here has a step: studio.steps([...]) (or the studio_steps tool) does the same with one checked list, verified writes and the touched tracks read back, no SDK shapes needed.'
      : 'Part of this script has steps: studio.steps([...]) covers the listed parts with verified writes; keep a script only for what remains.',
  };
}
