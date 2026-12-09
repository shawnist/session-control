// `api: { search }`: find how to do something anywhere in the LUNA SDK and the script bindings in
// one call. Plain keyword ranking (BM25) over vendor/luna-builder-sdk/search-index.json, which
// scripts/build-sdk-index.mjs generates from the SDK's own declarations, doc comments, engine facts,
// QUICKSTART sections and example scripts. Small replies (≤ 4 KiB) with the best pieces first;
// page with offset. Needs no TypeScript, so it answers on every connector.

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeviceError } from '../devices/errors.js';

const INDEX_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../vendor/luna-builder-sdk/search-index.json');
const REPLY_BYTES = 4096;
const MAX_RESULTS = 6;
const STOP = new Set(['a', 'an', 'and', 'the', 'to', 'of', 'in', 'on', 'for', 'is', 'it', 'or', 'with', 'by', 'at', 'be', 'as',
  'this', 'that', 'from', 'how', 'do', 'i', 'my', 'me', 'can', 'set', 'get', 'luna', 'all', 'except', 'please',
  'change', 'adjust', 'alter', 'put', 'raise', 'lower']);

/** Words of an identifier or sentence: camelCase and snake_case split, lower case, plural s dropped. */
export function tokens(text) {
  return String(text ?? '')
    .replace(/\bplug-?ins?\b/gi, 'plugin') // "plug-in" in prose is the same word as "plugin" in code
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w && !STOP.has(w) && !/^\d+$/.test(w))
    .map((w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w));
}

let corpus = null;
function load() {
  if (corpus) return corpus;
  const { sdkVersion, units } = JSON.parse(readFileSync(INDEX_FILE, 'utf8'));
  const conversions = units.filter((u) => u.index?.callable && u.sig.endsWith(': number'));
  const docs = units.map((u) => {
    const name = tokens(u.name);
    const body = tokens([u.sig, u.text, u.example, u.code, (u.reach ?? []).join(' ')].filter(Boolean).join(' '));
    const tf = new Map();
    for (const w of name) tf.set(w, (tf.get(w) ?? 0) + 3); // a word in the name counts three times
    for (const w of body) tf.set(w, (tf.get(w) ?? 0) + 1);
    const argumentWords = (u.index?.parameters ?? []).filter((p) => p.type === 'number').flatMap((p) => tokens(p.name));
    const conversionInputs = conversions.filter((c) => tokens(c.index.member).some((w) => argumentWords.includes(w)))
      .flatMap((c) => c.index.parameters.flatMap((p) => tokens(p.name)));
    return { u, tf, len: name.length * 3 + body.length, lowerName: u.name.toLowerCase(),
      binding: /^(studio|context)\./.test(u.name), gated: /\bLuna\.Unsupported\b|needs a newer LUNA/.test(u.text ?? ''),
      core: new Set([...tokens([u.name, u.sig, u.text, ...(u.index?.aliases ?? [])].join(' ')), ...conversionInputs]),
      member: tokens(u.index?.member), aliases: (u.index?.aliases ?? []).map((n) => n.toLowerCase()) };
  });
  const df = new Map();
  for (const d of docs) for (const w of d.tf.keys()) df.set(w, (df.get(w) ?? 0) + 1);
  const avg = docs.reduce((s, d) => s + d.len, 0) / docs.length;
  corpus = { sdkVersion, docs, df, avg };
  return corpus;
}

/** Rank every unit for the query; exact identifier hits (setLoop, Transport.seek) come first. */
function rank(query) {
  const { docs, df, avg } = load();
  const words = [...new Set(tokens(query))];
  const action = /\b(set|change|adjust|alter|put|raise|lower|add|new|create|remove|delete|move|duplicate|send|route|play|stop|mute)\b/i.test(query);
  const idents = (query.match(/[A-Za-z_$][\w$]*(?:\.[\w$]+)*/g) ?? []).filter((w) => /[A-Z.]/.test(w.slice(1))).map((w) => w.toLowerCase());
  const k1 = 1.2; const b = 0.75; const n = docs.length;
  const scored = [];
  for (const d of docs) {
    let score = 0;
    for (const w of words) {
      const f = d.tf.get(w);
      if (!f) continue;
      const idf = Math.log(1 + (n - df.get(w) + 0.5) / (df.get(w) + 0.5));
      score += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + (b * d.len) / avg)));
    }
    // Member matches carry intent; incidental prose (or a literal value such as 120) does not.
    // A whole member such as mute beats recordMute unless the query also asks about recording.
    const matches = d.member.filter((w) => words.includes(w)).length;
    if (matches) score += 12 * matches / d.member.length + 3 * matches;
    if (action && d.u.index?.callable && score > 0) score += 6;
    // A script helper (studio.*, context.*) is the checked path and works on every LUNA; when it
    // covers the same words as an SDK method, it leads. Explicit identifiers below still win.
    if (d.binding && d.u.index?.callable && matches && score > 0) score += 8;
    if (/^(new|delete|remove)[A-Z]/.test(d.u.index?.member ?? '') && !words.includes(d.member[0])) score *= 0.65;
    if (/^(onChange|watch|subscribe|emit|listeners|encode|decode)/.test(d.u.index?.member ?? '')) score *= 0.2;
    const known = words.filter((w) => df.has(w));
    if (known.length) score *= (known.filter((w) => d.core.has(w)).length / known.length) ** 2;
    for (const id of idents) if (d.lowerName === id || d.lowerName.endsWith(`.${id}`) || d.aliases.includes(id)) score += 100;
    if (/^fact\s+\d+$/i.test(query.trim()) && d.lowerName === query.trim().toLowerCase().replace(/\s+/g, ' ')) score += 100;
    if (score > 0) scored.push({ d, score: d.u.text || d.u.code || d.u.sig?.includes('(') ? score : score * 0.8 }); // undocumented properties rank a little lower
  }
  const sorted = scored.sort((x, y) => y.score - x.score);
  // Keep explicitly cited engine evidence beside the operation it qualifies. Reserve one slot,
  // rather than allowing method-name boosts to bury the warning behind pages of members.
  const cited = [...(sorted[0]?.d.u.text?.matchAll(/\bfact (\d+)\b/g) ?? [])].map((m) => `fact ${m[1]}`);
  const fact = sorted.findIndex((r, i) => i >= 3 && cited.includes(r.d.u.name));
  if (fact >= 3) sorted.splice(3, 0, sorted.splice(fact, 1)[0]);
  return sorted;
}

function publicUnit(u) {
  const { index: _index, ...unit } = u;
  return unit;
}

/** Small, declaration-derived support for the best operation: a named caveat's alternative,
 * or a synchronous numeric conversion connecting a query unit to an argument. No task recipes. */
function supportingUnits(unit, query) {
  const { docs } = load();
  const words = tokens(query);
  const params = (unit.index?.parameters ?? []).filter((p) => p.type === 'number').flatMap((p) => tokens(p.name));
  const referenced = new Set((unit.text?.match(/\b[a-z]+[A-Z][A-Za-z]*\b/g) ?? []));
  return docs.filter(({ u }) => u.name !== unit.name && u.index?.callable).map(({ u }) => {
    const direct = u.index.owner === unit.index?.owner && referenced.has(u.index.member);
    const member = tokens(u.index.member);
    // A synchronous number-returning method is a conversion candidate only when its named
    // output matches an operation argument and its input matches a unit in the query.
    const conversion = u.sig.endsWith(': number') && member.some((w) => params.includes(w))
      && u.index.parameters.some((p) => tokens(p.name).some((w) => words.includes(w) && !params.includes(w)));
    return { u, score: direct ? 100 : conversion ? 10 - u.index.parameters.length : 0 };
  }).filter((x) => x.score > 0).sort((a, b) => b.score - a.score).slice(0, 2).map(({ u }) => {
    const { name, sig, text, reach } = u;
    return { name, sig, ...(text ? { text } : {}), ...(reach ? { reach } : {}) };
  });
}

/** For an SDK method that only newer LUNAs expose, the script helpers that do the same job on every LUNA. */
function alternatives(unit) {
  const { docs } = load();
  const words = new Set([...tokens(unit.index?.owner), ...tokens(unit.index?.member)]);
  const about = new Set(tokens(unit.text));
  const seen = new Set();
  return docs.filter((d) => d.binding && d.u.index?.callable && [...words].some((w) => d.member.includes(w))
      && !/^(remove|delete|new)[A-Z]/.test(d.u.index.member)) // a lookup's alternative is never a destructive helper
    // The helper whose doc says most of what the gated method's doc says comes first, the simpler
    // signature on a tie; one entry per name.
    .map((d) => ({ d, overlap: [...new Set(tokens(d.u.text))].filter((w) => about.has(w)).length, params: (d.u.index.parameters ?? []).length }))
    .sort((a, b) => b.overlap - a.overlap || a.params - b.params || a.d.u.name.localeCompare(b.d.u.name))
    .filter(({ d }) => !seen.has(d.u.name) && seen.add(d.u.name)).slice(0, 3)
    .map(({ d: { u } }) => ({ name: u.name, sig: u.sig, ...(u.text ? { text: u.text } : {}) }));
}

/** The `api: { search, offset? }` reply. */
export function searchSdk({ search, offset = 0 } = {}) {
  if (typeof search !== 'string' || !search.trim() || search.length > 200) {
    throw new DeviceError('invalid', 'invalid_api_query: search must be 1–200 characters of words or names, e.g. "loop range play start" or "Transport.setLoop"');
  }
  if (!Number.isSafeInteger(offset) || offset < 0) throw new DeviceError('invalid', 'invalid_api_query: offset must be a nonnegative safe integer');
  const started = performance.now();
  const ranked = rank(search);
  const results = [];
  let next = offset;
  const reply = () => ({
    search, sdkVersion: load().sdkVersion, total: ranked.length, offset, results,
    ...(next < ranked.length ? { nextOffset: next } : {}),
    hint: 'reach locates the object; await context.session() is Session. types and related supply argument shapes, conversions or documented alternatives. api { expression } lists members. Facts: status is evidence quality.',
  });
  for (let i = offset; i < ranked.length && results.length < MAX_RESULTS; i += 1) {
    const unit = publicUnit(ranked[i].d.u);
    if (ranked[i].d.gated) {
      unit.caveat = 'Version-gated: a LUNA without it rejects with Luna.Unsupported (code "unsupported"); the helpers under alternatives work on every LUNA.';
      const alt = alternatives(ranked[i].d.u);
      if (alt.length) unit.alternatives = alt;
    }
    if (i === 0 || (i < 3 && ranked[i].d.u.index?.callable && !ranked.slice(0, i).some((r) => r.d.u.index?.callable))) {
      const related = supportingUnits(ranked[i].d.u, search);
      if (related.length) unit.related = related;
    }
    results.push(unit);
    if (Buffer.byteLength(JSON.stringify({ ...reply(), ms: 999999 })) > REPLY_BYTES) { results.pop(); break; }
    next = i + 1;
  }
  if (!results.length && offset < ranked.length) { // one oversized unit: send it shortened rather than nothing
    const u = publicUnit(ranked[offset].d.u);
    const shortened = { ...u, ...(u.text ? { text: `${u.text.slice(0, 800)}…` } : {}), ...(u.code ? { code: `${u.code.slice(0, 600)}…` } : {}) };
    delete shortened.types;
    results.push(shortened);
    next = offset + 1;
  }
  return { ...reply(), ms: Math.round(performance.now() - started) };
}

/** For a runtime "x.y is not a function": when y is a declared SDK property, say so and how to read it. */
export function propertyCalledHint(message) {
  const m = /([\w$.\[\]'"]+)\.([\w$]+) is not a function/.exec(String(message ?? ''));
  if (!m) return undefined;
  const [, object, name] = m;
  const { docs } = load();
  const props = docs.filter((d) => d.u.index?.member === name && d.u.index?.callable === false && d.u.index?.owner)
    .map((d) => `${d.u.index.owner}.${name}: ${d.u.sig}`);
  if (!props.length) return undefined;
  return ` ${name} is a property, not a method (${[...new Set(props)].slice(0, 3).join('; ')}): read it without parentheses, ${object}.${name}.`;
}
