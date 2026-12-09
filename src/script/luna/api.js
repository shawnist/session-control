// Verified track, plug-in and preset helpers for studio_run.

import { ActionError, requireCondition } from './errors.js';
import { isReference } from './references.js';
import { insertionControls } from './insertion-controls.js';

const folded = (value) => value.trim().toLocaleLowerCase('en-US');
/** Vendor prefixes are aliases; model/revision names and channel formats remain significant. */
const canonical = (value) => folded(value).replace(/^(?:universal\s+audio|uadx?|ua)\b[\s:._-]*/u, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
// "Pure Plate Reverb" and "UAD Pure Plate" differ only by this explicit category suffix.
const productName = (value) => canonical(value).replace(/ reverb$/u, '');
// Model punctuation is not identity: LA2A and LA-2A name the same family.
const compact = (value) => value.replace(/ /gu, '');
const productKey = (value) => compact(productName(value));
// Run-together matching ("la2a" for "LA-2A", "eqp1a") is for model names with digits only: for
// plain words it crosses word boundaries ("pultech" inside "Pultec HLF-3C") and picks the wrong one.
const modelish = (value) => /\d/.test(value);
function matchesPluginName(name, key) {
  const normalized = canonical(name);
  return normalized.includes(key) || (modelish(key) && compact(normalized).includes(compact(key))) || key.split(' ').every((word) => normalized.split(' ').includes(word));
}
const usable = (plugin) => plugin.installed && (plugin.authorized === true || plugin.authorized === null);

// ---- catalog search: words, abbreviations, categories and near misses, ranked -------------------
// An agent asks for "a compressor", "the LA2A", "pultec" or "plate verb", not the catalog's exact
// name. Each query word must match the plug-in somewhere: a name word (whole, prefix, or run
// together like "la2a"), a short name or manufacturer, a near miss (one letter off, two for long
// words), or a category word by way of the synonyms below. Scores add up; name beats category.
const CATEGORY_SYNONYMS = {
  compressor: ['compressors', 'dynamics'], compressors: ['compressors', 'dynamics'], comp: ['compressors', 'dynamics'], compression: ['compressors', 'dynamics'],
  limiter: ['limiters', 'dynamics'], limiters: ['limiters', 'dynamics'], limiting: ['limiters', 'dynamics'], dynamics: ['dynamics'], gate: ['dynamics'], expander: ['dynamics'],
  eq: ['equalization'], eqs: ['equalization'], equalizer: ['equalization'], equaliser: ['equalization'], equalization: ['equalization'], filter: ['equalization'], filters: ['equalization'],
  reverb: ['reverb'], reverbs: ['reverb'], verb: ['reverb'], room: ['room', 'reverb'], plate: ['reverb'], hall: ['reverb'], chamber: ['reverb'], chambers: ['reverb'], spring: ['reverb'], ambience: ['reverb'],
  delay: ['delay'], delays: ['delay'], echo: ['delay'], echoes: ['delay'],
  tape: ['tape'], saturation: ['saturation', 'harmonic'], saturator: ['saturation', 'harmonic'], distortion: ['saturation', 'harmonic'], drive: ['saturation', 'harmonic'], overdrive: ['saturation', 'guitar'], harmonic: ['harmonic'], harmonics: ['harmonic'], warmth: ['harmonic', 'tape'],
  preamp: ['preamp'], preamps: ['preamp'], pre: ['preamp'], channel: ['channel'], strip: ['strip'], console: ['channel'],
  modulation: ['modulation'], chorus: ['modulation'], flanger: ['modulation'], phaser: ['modulation'], tremolo: ['modulation'], vibrato: ['modulation'], doubler: ['modulation'],
  guitar: ['guitar'], guitars: ['guitar'], bass: ['bass'], amp: ['guitar', 'bass'], amps: ['guitar', 'bass'], amplifier: ['guitar', 'bass'], pedal: ['guitar', 'bass'], pedals: ['guitar', 'bass'], cab: ['guitar', 'bass'], cabinet: ['guitar', 'bass'],
  synth: ['synthesizer', 'instrument'], synths: ['synthesizer', 'instrument'], synthesizer: ['synthesizer', 'instrument'], instrument: ['instrument'], instruments: ['instrument'], piano: ['instrument'], keys: ['instrument'], drums: ['instrument'], sampler: ['instrument'],
  mastering: ['mastering'], master: ['mastering'], bus: ['compressors', 'mastering'], buss: ['compressors', 'mastering'],
  pitch: ['pitch'], tune: ['pitch', 'correction'], tuning: ['pitch', 'correction'], autotune: ['pitch', 'correction'], correction: ['correction'],
  deesser: ['special', 'dynamics'], esser: ['special', 'dynamics'], special: ['special'], enhancer: ['special'], exciter: ['special'],
  mic: ['microphone'], mics: ['microphone'], microphone: ['microphone'], microphones: ['microphone'],
};
const wordsOf = (value) => canonical(value ?? '').split(' ').filter(Boolean);
/** Edit distance with adjacent swaps counting once (optimal string alignment). */
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  }
  return d[a.length][b.length];
}
/** How one query word matches one plug-in: [score, kind] or null. */
function matchWord(word, plugin) {
  const name = wordsOf(plugin.name);
  const extra = [...(plugin.shortNames ?? []), plugin.manufacturer ?? ''].flatMap(wordsOf);
  if (name.includes(word)) return [10, 'name'];
  // "limiters" finds a Limiter, "compressor" a Compressors category: one plural rule, both ways.
  const plural = word.length > 3 && word.endsWith('s') ? word.slice(0, -1) : `${word}s`;
  if (name.includes(plural)) return [9, 'name'];
  if (word.length >= 2 && name.some((n) => n.startsWith(word))) return [7, 'name'];
  if (word.length >= 3 && modelish(word) && compact(name.join(' ')).includes(compact(word))) return [6, 'name'];
  if (extra.includes(word) || (word.length >= 2 && extra.some((n) => n.startsWith(word)))) return [5, 'name'];
  const tolerance = word.length >= 9 ? 2 : word.length >= 5 ? 1 : 0;
  if (tolerance && [...name, ...extra].some((n) => Math.abs(n.length - word.length) <= tolerance && distance(n, word) <= tolerance)) return [4, 'approximate'];
  const categories = (plugin.categories ?? []).flatMap(wordsOf);
  if (categories.length && (CATEGORY_SYNONYMS[word] ?? [word]).some((c) => categories.includes(c))) return [3, 'category'];
  return null;
}
/**
 * The catalog entries that match a search, best first, each with `match`: exact (the whole name
 * or product), name (every word found in the name, short names or manufacturer), category (some
 * word matched only a category) or approximate (some word matched a near miss). Usable plug-ins
 * before unlicensed or uninstalled ones; LUNA-native ones before UAD-2 twins of the same score.
 */
export function rankPlugins(plugins, search) {
  const value = search.trim(); const words = wordsOf(value);
  if (!words.length) return [];
  const ranked = [];
  for (const p of plugins) {
    let score = 0; const kinds = new Set();
    if (p.id === value || folded(p.name) === folded(value)) { score += 50; kinds.add('exact'); }
    else if (productKey(p.name) === productKey(value)) { score += 40; kinds.add('exact'); }
    let all = true;
    for (const w of words) {
      const m = matchWord(w, p);
      if (!m) { all = false; break; }
      score += m[0]; kinds.add(m[1]);
    }
    if (!all) continue;
    if (p.id.startsWith('uaudio_')) score += 2;
    if (!usable(p)) score -= 100;
    const match = kinds.has('exact') ? 'exact' : kinds.has('approximate') ? 'approximate' : kinds.has('category') ? 'category' : 'name';
    ranked.push({ plugin: { ...p, match }, score });
  }
  return ranked.sort((a, b) => b.score - a.score || a.plugin.name.localeCompare(b.plugin.name)).map((r) => r.plugin);
}
const ordinary = (slot) => /^effect_\d+$/.test(slot.slotId);
const index = (slot) => Number(slot.slotId.slice(7));

function query(value, kind) {
  requireCondition(typeof value === 'string' && value.trim().length > 0, 'invalid_query', `${kind} must be a nonempty name or ID`);
  return value.trim();
}
function unique(items, kind, value) {
  if (items.length === 1) return items[0];
  const candidates = items.map(({ id, name }) => ({ id, name }));
  throw new ActionError(items.length ? `ambiguous_${kind}` : `unknown_${kind}`,
    items.length ? `Ambiguous ${kind} ${JSON.stringify(value)}; candidates: ${JSON.stringify(candidates)}. Nothing was written: ask the musician which one, unless they already said` : `No ${kind} matches ${JSON.stringify(value)}`);
}
function resolvePlugin(plugins, value) {
  const byId = plugins.find((p) => p.id === value);
  if (byId) {
    requireCondition(usable(byId), 'plugin_unavailable', `Plugin ${value} is not installed or authorized`);
    return byId;
  }
  const available = plugins.filter(usable);
  const exact = available.filter((p) => folded(p.name) === folded(value));
  if (exact.length === 1) return exact[0];
  const key = canonical(value);
  requireCondition(key.length > 0, 'invalid_query', 'Plugin name must include more than a vendor prefix');
  const normalized = available.filter((p) => productKey(p.name) === productKey(value));
  const matches = normalized.length ? normalized : available.filter((p) => matchesPluginName(p.name, key));
  // "Neve 1073" names the UAD-2 "UAD Neve 1073" exactly, but the one native plug-in it describes
  // ("Neve 1073 Preamp and EQ") is what LUNA should load: prefer it when it is the only native match.
  const natives = available.filter((p) => p.id.startsWith('uaudio_') && matchesPluginName(p.name, key));
  if (matches.length && !matches.some((p) => p.id.startsWith('uaudio_')) && natives.length === 1) return natives[0];
  // "LA-2A Silver" matches the native "LA-2A Silver Compressor" and the UAD-2 "UAD Teletronix LA-2A
  // Silver": the one native plug-in is what LUNA should load. Name the UAD-2 one by id to get it.
  const nativeMatches = matches.filter((p) => p.id.startsWith('uaudio_'));
  if (matches.length > 1 && nativeMatches.length === 1) return nativeMatches[0];
  if (!matches.length) {
    // Say so when the plug-in is installed but not licensed, rather than "no plugin matches".
    const unusable = plugins.filter((p) => !usable(p) && p.installed && (folded(p.name) === folded(value) || productKey(p.name) === productKey(value)));
    requireCondition(!unusable.length, 'plugin_unavailable', `${unusable[0]?.name} is installed but not licensed (authorized: false)`);
  }
  // All aliases of the same product before preferring native; different products stay ambiguous.
  if (matches.length > 1 && new Set(matches.map((p) => productKey(p.name))).size === 1) {
    const native = matches.filter((p) => p.id.startsWith('uaudio_'));
    if (native.length === 1) return native[0];
    // The plain insert over its console or extension variant (uaudio_oxide_tape, not _console;
    // uaudio_api_2500, not _ext); name one of those by id to get it.
    const plain = native.filter((p) => !/_(console|ext)$/.test(p.id));
    if (plain.length === 1) return plain[0];
  }
  if (!matches.length) {
    // The nearest names, so the next call needs no guess: a typo, an abbreviation or a category word.
    const closest = rankPlugins(available, value).slice(0, 5);
    throw new ActionError('unknown_plugin', `No plugin matches ${JSON.stringify(value)}${closest.length
      ? `; closest: ${closest.map((p) => `${p.name} (${p.id})`).join(', ')}. Use one of these names or ids`
      : '. studio.plugins("<words>") searches by name words, abbreviation or category'}`);
  }
  return unique(matches, 'plugin', value);
}
function resolvePreset(presets, value) {
  const matches = presets.filter((p) => p.uid === value);
  const candidates = (matches.length ? matches : presets.filter((p) => folded(p.name) === folded(value))).map((p) => ({ ...p, id: p.uid }));
  return unique(candidates, 'preset', value);
}
function identity(slot, expected) {
  requireCondition(slot.loaded && slot.pluginId && slot.instanceId !== null && !slot.pluginError && !slot.licenseError,
    'plugin_unavailable', `Plugin in ${slot.trackUid}/${slot.slotId} is not usable`);
  if (expected) {
    requireCondition(slot.trackUid === expected.trackUid && slot.slotId === expected.slotId
      && slot.pluginId === expected.pluginId && slot.instanceId === expected.instanceId, 'stale_plugin', 'Plugin instance changed');
  }
  return { trackUid: slot.trackUid, slotId: slot.slotId, pluginId: slot.pluginId, instanceId: slot.instanceId };
}
function afterMutation(error) {
  const code = error instanceof ActionError ? error.reason : 'unverified_mutation';
  const message = error instanceof ActionError ? error.message.slice(error.reason.length + 2) : error instanceof Error ? error.message : 'Mutation verification failed';
  throw new ActionError(code, message, 'unknown');
}
async function unknownOutcome(what, fn) {
  try { return await fn(); } catch (error) {
    if (error instanceof ActionError) throw error;
    throw new ActionError(typeof error?.code === 'string' ? error.code : 'unverified_command', `${error?.message ?? error}; whether ${what} happened is unknown, inspect the session`, 'unknown');
  }
}

export class ScriptApi {
  #tail = Promise.resolve();

  /** @param adapter SdkLunaAdapter; @param targets { track(ref) -> uid, effect(ref) -> LoadedSlot, forgetTrack?(uid) } */
  constructor(adapter, targets) {
    this.adapter = adapter;
    this.targets = targets;
  }

  async trackQuery(value) {
    const name = query(value, 'Track');
    if (!isReference(name)) return name;
    requireCondition(this.targets, 'unknown_reference', 'This runtime cannot resolve target references; rediscover the track');
    return this.targets.track(name);
  }

  /** Serializes helper mutations even when a script uses Promise.all. Never retries a write. */
  serial(operation) {
    const result = this.#tail.then(operation);
    this.#tail = result.then(() => undefined, () => undefined);
    return result;
  }

  async tracks() {
    return (await this.adapter.inspect()).tracks.map(({ uid, name, type }) => ({ uid, name, type }));
  }

  /** The catalog, or the entries matching a search by name words, abbreviation, manufacturer,
   * category or near miss, best first (see rankPlugins). */
  async plugins(search) {
    const all = await this.adapter.catalog();
    if (search === undefined) return all;
    const value = query(search, 'Plugin search'); const key = canonical(value);
    requireCondition(key.length > 0, 'invalid_query', 'Plugin search must include more than a vendor prefix');
    return rankPlugins(all, value);
  }

  /** Resolve a usable catalog identity without changing the session. Ambiguity fails with candidates. */
  async resolvePlugin(nameOrId) {
    return resolvePlugin(await this.adapter.catalog(), query(nameOrId, 'Plugin'));
  }

  /** A catalog plug-in's preset library without an inserted instance; never recalls. */
  async presets(nameOrId, search) {
    const plugin = await this.resolvePlugin(nameOrId);
    const value = search === undefined ? undefined : query(search, 'Preset search');
    return { plugin: { id: plugin.id, name: plugin.name }, discoveryOnly: true, items: await this.adapter.presets(plugin.id, value) };
  }

  /** An ALREADY LOADED plug-in on an existing track; never inserts or replaces. */
  async plugin(trackNameOrUidOrRef, pluginNameOrId, options = {}) {
    const targetQuery = query(trackNameOrUidOrRef, 'Track or effect reference');
    const namedPlugin = pluginNameOrId === undefined ? undefined : query(pluginNameOrId, 'Plugin');
    requireCondition(namedPlugin !== undefined || isReference(targetQuery), 'invalid_query', 'Use an effect reference, or a track plus plugin name');
    requireCondition(options !== null && typeof options === 'object' && !Array.isArray(options), 'invalid_options', 'Plugin options must be an object');
    requireCondition(Object.keys(options).every((key) => key === 'slot'), 'invalid_options', 'Supported plugin option is slot');
    const slotId = options.slot === undefined ? undefined : query(options.slot, 'Slot');
    return this.serial(async () => {
      let pinned;
      if (namedPlugin === undefined) {
        requireCondition(this.targets, 'unknown_reference', 'This runtime cannot resolve target references; rediscover the plugin');
        pinned = await this.targets.effect(targetQuery);
      }
      const trackQuery = pinned?.trackUid ?? await this.trackQuery(targetQuery);
      const pluginQuery = pinned?.pluginId ?? namedPlugin;
      const selectedSlot = pinned?.slotId ?? slotId;
      const snapshot = await this.adapter.inspectTrack(trackQuery);
      // inspectTrack already resolved and checked this channel (including bus/main-output aliases).
      // Re-matching its canonical name against the caller's alias loses that verified identity.
      const track = unique(snapshot.tracks.map((t) => ({ ...t, id: t.uid })), 'track', trackQuery);
      const slots = track.slots.filter((s) => selectedSlot === undefined || s.slotId === selectedSlot);
      const catalog = (await this.adapter.catalog()).filter((p) => slots.some((s) => s.pluginId === p.id));
      let plugin;
      try { plugin = resolvePlugin(catalog, pluginQuery); } catch (error) {
        if (error instanceof ActionError && error.reason === 'unknown_plugin') throw new ActionError('unknown_plugin_instance', `No loaded plugin matches ${JSON.stringify(pluginQuery)} on ${track.name}`);
        throw error;
      }
      const matches = slots.filter((s) => s.pluginId === plugin.id);
      const selected = unique(matches.map((s) => ({ ...s, id: s.slotId, name: `${plugin.name} (${s.slotId}, instance ${s.instanceId ?? 'unloaded'})` })), 'plugin_instance', pluginQuery);
      const expected = identity(selected, pinned);
      const verified = await this.adapter.readSlot(snapshot.token, expected); identity(verified, expected);
      return new ScriptPlugin(this, snapshot.token, { ...expected, trackName: track.name, pluginName: plugin.name,
        status: 'existing', presetUid: verified.presetUid, presetName: verified.presetName, ...insertionControls(verified.parameters, verified.enginePath) });
    });
  }

  /** Add a plug-in on an EXISTING track: trailing audio-effect append, or the empty dedicated
   * instrument slot with slot:'instrument'. Never creates a track, replaces a plug-in or falls back. */
  async add(trackNameOrUidOrRef, pluginNameOrId, options = {}) {
    const targetQuery = query(trackNameOrUidOrRef, 'Track'); const pluginQuery = query(pluginNameOrId, 'Plugin');
    requireCondition(options !== null && typeof options === 'object' && !Array.isArray(options), 'invalid_options', 'Add options must be an object');
    requireCondition(Object.keys(options).every((key) => key === 'ifAbsent' || key === 'preset' || key === 'slot'), 'invalid_options', 'Supported add options are ifAbsent, preset and slot');
    requireCondition(options.ifAbsent === undefined || typeof options.ifAbsent === 'boolean', 'invalid_options', 'ifAbsent must be boolean');
    requireCondition(options.slot === undefined || options.slot === 'instrument', 'invalid_options', 'slot must be instrument or omitted for audio-effect append');
    const presetQuery = options.preset === undefined ? undefined : query(options.preset, 'Preset');
    return this.serial(async () => {
      const trackQuery = await this.trackQuery(targetQuery);
      const snapshot = await this.adapter.inspectTrack(trackQuery);
      requireCondition(!snapshot.recording && !snapshot.readOnly, 'session_busy', 'Session is recording or read-only');
      // inspectTrack already resolved and checked this channel (including bus/main-output aliases).
      // Re-matching its canonical name against the caller's alias loses that verified identity.
      const track = unique(snapshot.tracks.map((t) => ({ ...t, id: t.uid })), 'track', trackQuery);
      const plugin = await this.resolvePlugin(pluginQuery);
      const preset = presetQuery === undefined ? undefined : resolvePreset(await this.adapter.presets(plugin.id), presetQuery);
      const instrument = options.slot === 'instrument';
      const effects = instrument ? track.slots.filter((s) => s.slotId === 'instrument') : track.slots.filter(ordinary);
      if (instrument) requireCondition(effects.length === 1, 'unknown_slot', `Track ${track.name} has no dedicated instrument slot; no audio-effect fallback was attempted`);
      const existing = options.ifAbsent ? effects.filter((s) => s.pluginId === plugin.id) : [];
      requireCondition(existing.length < 2, 'ambiguous_plugin_instance', `Track ${track.name} has multiple instances of ${plugin.name}; choose an explicit SDK slot`);
      let observed; let status; let slotId;
      if (existing.length) {
        const expected = identity(existing[0]);
        slotId = expected.slotId;
        observed = await this.adapter.readSlot(snapshot.token, expected); identity(observed, expected);
        status = 'existing';
        if (preset) observed = await this.adapter.recallPreset(snapshot.token, expected, preset.uid);
      } else {
        // LUNA refuses a plug-in whose channel format the track cannot carry (a stereo instrument on
        // a mono track): say which format the track is, so the fix is a different track, not a retry.
        const formatMismatch = (error) => {
          if (!(error instanceof ActionError) || error.reason !== 'plugin_error' || !/channel_format_mismatch/.test(error.message)) throw error;
          const other = track.stemFormat === 'mono' ? 'stereo' : track.stemFormat === 'stereo' ? 'mono' : 'the other format';
          throw new ActionError('plugin_error', `${error.message.slice(error.reason.length + 2)}: ${plugin.name} does not run on ${track.name}, which is ${track.stemFormat ?? 'of unknown stem format'}. ${instrument ? `Instruments load on a track of their own format: delete the track and create it ${other} (new-track ${JSON.stringify(track.name)} instrument ${other} ${JSON.stringify(plugin.name)}).` : `Use a ${track.stemFormat ?? 'matching'} version of the plug-in or a ${other} track.`}`, error.outcome);
        };
        if (instrument) {
          requireCondition(!effects[0].pluginId, 'slot_occupied', `Track ${track.name} already has an instrument; loading refuses to replace it`);
          slotId = 'instrument';
          observed = await this.adapter.loadInstrument(snapshot.token, { trackUid: track.uid, slotId }, plugin.id, preset?.uid).catch(formatMismatch);
        } else {
          const last = Math.max(-1, ...effects.filter((s) => s.pluginId).map(index));
          const free = effects.filter((s) => !s.pluginId && index(s) > last).sort((a, b) => index(a) - index(b))[0];
          requireCondition(free, 'chain_full', `Track ${track.name} has no trailing empty effect slot; existing holes and order are preserved`);
          slotId = free.slotId;
          observed = await this.adapter.append(snapshot.token, { trackUid: track.uid, slotId }, plugin.id, preset?.uid).catch(formatMismatch);
        }
        status = 'added';
      }
      try {
        const expected = identity(observed);
        requireCondition(expected.pluginId === plugin.id && expected.trackUid === track.uid && expected.slotId === slotId, 'unverified_mutation', 'Wrong plugin, track or slot in result');
        const verified = await this.adapter.readSlot(snapshot.token, expected); identity(verified, expected);
        if (preset) requireCondition(verified.presetUid === preset.uid && verified.presetDirty === false, 'unverified_preset', 'Requested preset was not verified');
        return new ScriptPlugin(this, snapshot.token, { ...expected, trackName: track.name, pluginName: plugin.name,
          status, presetUid: verified.presetUid, presetName: verified.presetName, ...insertionControls(verified.parameters, verified.enginePath) });
      } catch (error) {
        if (status === 'added' || preset) afterMutation(error);
        throw error;
      }
    });
  }

  // ---- structural and transport (connector additions) -------------------------------------

  /** The focused session, refusing a read-only or recording one for edits. */
  async #writableSession() {
    const { session, properties, token } = await this.adapter.current();
    requireCondition(properties.read_only === false, 'session_read_only', 'Session is read-only or its writable state is unknown');
    return { session, properties, token };
  }

  async #read(path, props) {
    const reply = await this.adapter.client.raw.get(path, { properties: true, children: false, commands: false, flatvalue: true, propfilter: props });
    return reply?.properties ?? {};
  }

  /** Create a track (audio by default) and return its verified identity. LUNA may adjust the name
   * to keep it unique; nameAdjusted says so. Not undoable through the connector's undo. */
  newTrack(name, options = {}) {
    const wanted = query(name, 'Track name');
    requireCondition(options !== null && typeof options === 'object' && !Array.isArray(options)
      && Object.keys(options).every((key) => key === 'type' || key === 'stemFormat'), 'invalid_options', 'Supported newTrack options are type and stemFormat');
    requireCondition(options.type === undefined || ['audio', 'instrument', 'midi_matrix', 'video'].includes(options.type), 'invalid_options', 'type must be audio, instrument, midi_matrix or video');
    requireCondition(options.stemFormat === undefined || (typeof options.stemFormat === 'string' && options.stemFormat.trim()), 'invalid_options', 'stemFormat must be a string such as mono or stereo');
    return this.serial(async () => {
      const { session, properties } = await this.#writableSession();
      requireCondition(properties.record_enabled === false && properties.punched_in === false, 'session_busy', 'Session is recording; track creation is refused');
      await session.tracks.reload();
      const before = new Set(session.tracks.items.map((track) => track.id));
      const reply = await unknownOutcome('a track was created', () => session.newTrack({ name: wanted, makeNameUnique: true,
        ...(options.type ? { trackType: options.type } : {}), ...(options.stemFormat ? { stemFormat: options.stemFormat } : {}) }));
      await session.tracks.reload();
      const created = session.tracks.items.filter((track) => !before.has(track.id));
      const replied = reply !== null && typeof reply === 'object' && typeof reply.track_uid === 'string' ? reply.track_uid : undefined;
      const track = replied ? created.find((candidate) => candidate.id === replied) : created.length === 1 ? created[0] : undefined;
      if (!track) throw new ActionError('unverified_command', `Expected one new track${replied ? ` (${replied})` : ''}, found ${created.length}; inspect the session`, 'unknown');
      const p = await this.#read(track.path, ['name', 'track_type', 'stem_format']);
      const observedName = typeof p.name === 'string' ? p.name : track.name.value ?? null;
      requireCondition(typeof observedName === 'string', 'unverified_command', `New track ${track.id} has no readable name; inspect the session`);
      if (options.type && p.track_type !== undefined) requireCondition(p.track_type === options.type, 'unverified_command', `New track ${track.id} reads type ${String(p.track_type)}, not ${options.type}; inspect the session`);
      return { status: 'applied', uid: track.id, name: observedName, type: p.track_type ?? track.trackType.value ?? null, stemFormat: p.stem_format ?? null,
        requestedName: wanted, ...(observedName !== wanted ? { nameAdjusted: true } : {}), verification: 'independent_readback' };
    });
  }

  /** Remove a loaded plug-in (by track and name, or by effect reference) and verify the slot is empty. */
  async removePlugin(trackNameOrUidOrRef, pluginNameOrId, options = {}) {
    const handle = await this.plugin(trackNameOrUidOrRef, pluginNameOrId, options);
    const receipt = handle.toJSON();
    return this.serial(async () => {
      const { token } = await this.#writableSession();
      const slot = await this.adapter.slotModel(token, receipt, true);
      this.adapter.checkIdentity(await this.adapter.snapshotSlot(receipt.trackUid, slot), receipt);
      await unknownOutcome('the plug-in was removed', () => slot.clear());
      const after = await this.adapter.verified(() => this.adapter.readSlot(token, receipt), (s) => !s.pluginId, 'remove plugin');
      requireCondition(!after.pluginId, 'unverified_command', `${receipt.pluginName} is still in ${receipt.slotId}; inspect the session`);
      return { status: 'applied', trackUid: receipt.trackUid, trackName: receipt.trackName, slotId: receipt.slotId,
        removed: { pluginId: receipt.pluginId, pluginName: receipt.pluginName, instanceId: receipt.instanceId }, verification: 'independent_readback' };
    });
  }

  async #transportFlag(prop, desired, write) {
    return this.serial(async () => {
      const { session } = await this.adapter.current();
      const before = (await this.#read(session.path, [prop]))[prop];
      if (before === desired) return { status: 'already', [prop]: desired };
      await unknownOutcome(`${prop} changed`, () => write(session.transport));
      const observed = await this.adapter.verified(async () => (await this.#read(session.path, [prop]))[prop], (v) => v === desired, prop);
      requireCondition(observed === desired, 'unverified_write', `${prop} reads ${String(observed)} after requesting ${desired}; inspect before retrying`);
      return { status: 'applied', before: { [prop]: before }, [prop]: observed, verification: 'independent_readback' };
    });
  }

  /** Start playback from the play start. Returns after it starts; Stop is a separate request. */
  play() { return this.#transportFlag('playing', true, (t) => t.playing.set(true)); }

  /** Stop playback (and recording, if it was recording). */
  stop() { return this.#transportFlag('playing', false, (t) => t.playing.set(false)); }

  /** Arm the session and start recording on the armed tracks (LUNA's own record verb). */
  record() { return this.#transportFlag('record_enabled', true, (t) => t.record()); }

  /** Move the play start: a bar number, { bar, beat? }, or { tick }. The loop range is kept. */
  locate(target) {
    const to = typeof target === 'number' ? { bar: target } : target;
    requireCondition(to && typeof to === 'object' && !Array.isArray(to)
      && ((Number.isInteger(to.bar) && (to.beat === undefined || (Number.isInteger(to.beat) && to.beat >= 1)) && to.tick === undefined)
        || (Number.isSafeInteger(to.tick) && to.tick >= 0 && to.bar === undefined && to.beat === undefined)),
    'invalid_query', 'locate takes a bar number, { bar, beat? } or { tick }');
    return this.serial(async () => {
      const { session } = await this.adapter.current();
      await session.musical.ready();
      const props = ['play_start', 'loop_start', 'loop_stop', 'looping'];
      const before = await this.#read(session.path, props);
      await unknownOutcome('the play start moved', () => session.transport.setPlayStart(to.tick ?? { bar: to.bar, ...(to.beat ? { beat: to.beat } : {}) }));
      const after = await this.#read(session.path, props);
      requireCondition(typeof after.play_start === 'number', 'unverified_write', 'Play start is unreadable after locate; inspect the session');
      requireCondition(to.tick === undefined || after.play_start === to.tick, 'unverified_write', `Play start reads ${after.play_start} after locate to tick ${to.tick}`);
      requireCondition(after.loop_start === before.loop_start && after.loop_stop === before.loop_stop && after.looping === before.looping, 'unverified_write', 'Loop settings changed during locate; inspect the session');
      return { status: before.play_start === after.play_start ? 'already' : 'applied', before: { playStart: before.play_start }, playStart: after.play_start, target: to, verification: 'independent_readback' };
    });
  }
}

/** JSON returns only the compact receipt; methods remain usable within this script. */
export class ScriptPlugin {
  #api; #session; #receipt;
  constructor(api, session, receipt) {
    this.#api = api; this.#session = { ...session }; this.#receipt = { ...receipt };
  }
  toJSON() { return structuredClone(this.#receipt); }
  get controls() { return structuredClone(this.#receipt.controls ?? []); }
  get trackUid() { return this.#receipt.trackUid; }
  get trackName() { return this.#receipt.trackName; }
  get slotId() { return this.#receipt.slotId; }
  get pluginId() { return this.#receipt.pluginId; }
  get pluginName() { return this.#receipt.pluginName; }
  get instanceId() { return this.#receipt.instanceId; }
  get status() { return this.#receipt.status; }
  get presetUid() { return this.#receipt.presetUid; }
  get presetName() { return this.#receipt.presetName; }

  /** Actual preset names and UIDs for this plug-in; no change. */
  async presets(search) {
    const value = search === undefined ? undefined : query(search, 'Preset search');
    return this.#api.adapter.presets(this.#receipt.pluginId, value);
  }

  async parameters() {
    const current = await this.#api.adapter.readSlot(this.#session, this.#receipt); identity(current, this.#receipt);
    Object.assign(this.#receipt, insertionControls(current.parameters, current.enginePath));
    return current.parameters;
  }

  /** Recall an exact name/UID, or any available match for { search: 'pad' }; verified. */
  async preset(selection) {
    let value; let search;
    if (typeof selection === 'string') value = query(selection, 'Preset');
    else {
      requireCondition(selection !== null && typeof selection === 'object' && !Array.isArray(selection)
        && Object.keys(selection).every((key) => key === 'search'), 'invalid_options', 'Preset selection must be an exact name/UID or {search: string}');
      search = query(selection.search, 'Preset search');
    }
    return this.#api.serial(async () => {
      const presets = await this.#api.adapter.presets(this.#receipt.pluginId, search);
      const preset = value === undefined ? presets[0] : resolvePreset(presets, value);
      requireCondition(preset, 'unknown_preset', `No available preset matches ${JSON.stringify(search)}`);
      const observed = await this.#api.adapter.recallPreset(this.#session, this.#receipt, preset.uid);
      try {
        const expected = identity(observed);
        requireCondition(expected.pluginId === this.#receipt.pluginId && expected.trackUid === this.#receipt.trackUid
          && expected.slotId === this.#receipt.slotId, 'stale_plugin', 'Plugin location changed');
        const verified = await this.#api.adapter.readSlot(this.#session, expected); identity(verified, expected);
        requireCondition(verified.presetUid === preset.uid && verified.presetDirty === false, 'unverified_preset', 'Requested preset was not verified');
        this.#receipt = { ...this.#receipt, ...expected, presetUid: verified.presetUid, presetName: verified.presetName, ...insertionControls(verified.parameters, verified.enginePath) };
        return this;
      } catch (error) { return afterMutation(error); }
    });
  }

  /** Numbers are normalized 0..1. Strings must be exact engine-provided discrete labels. */
  async parameter(nameOrId, value) {
    const name = query(nameOrId, 'Parameter');
    requireCondition((typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1)
      || (typeof value === 'string' && value.trim().length > 0), 'invalid_value', 'Use a normalized number 0..1 or an exact discrete label');
    return this.#api.serial(async () => {
      const parameters = await this.parameters();
      const byId = parameters.filter((p) => p.id === name);
      const found = unique(byId.length ? byId : parameters.filter((p) => folded(p.name) === folded(name)), 'parameter', name);
      let write;
      if (typeof value === 'number') write = { parameterId: found.id, parameterUid: found.uid, value: { kind: 'normalized', value } };
      else {
        requireCondition(found.discrete, 'not_discrete', 'This parameter does not expose discrete labels');
        const matches = found.labels.flatMap((label, i) => (folded(label) === folded(value) ? [i] : []));
        requireCondition(matches.length === 1, 'unknown_label', 'Label must match exactly one engine-provided discrete step');
        const mapped = found.realValues[matches[0]];
        requireCondition(typeof mapped === 'boolean' || (typeof mapped === 'number' && Number.isFinite(mapped)), 'unknown_label', 'Engine did not provide the value for this label');
        write = { parameterId: found.id, parameterUid: found.uid, value: { kind: 'real', value: mapped } };
      }
      const verified = await this.#api.adapter.writeParameter(this.#session, this.#receipt, write);
      this.#receipt.controls = this.#receipt.controls.map((control) => control.id === verified.id
        ? { ...control, ...structuredClone(verified) } : control);
      return verified;
    });
  }
}
