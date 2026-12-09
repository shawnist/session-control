// Read and describe session MIDI data.

import { Luna } from '../../sdk.js';
import { requireCondition } from './errors.js';

const integer = (value) => typeof value === 'number' && Number.isSafeInteger(value);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const id = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256
  && !/[\s/\\\u0000-\u001f]/u.test(value) && value !== '.' && value !== '..';
const readOptions = Object.freeze({ properties: true, children: false, flatvalue: true, commands: false });
const collectionOptions = Object.freeze({ ...readOptions, children: true, levels: 2 });
const units = Object.freeze({ ticksPerQuarter: Luna.TICKS_PER_BEAT, noteTicks: 'clip_relative_engine_ticks', timelineTicks: 'absolute_engine_ticks', tickInBeat: 'engine_ticks' });

function node(value) {
  requireCondition(object(value) && (value.properties === undefined || object(value.properties))
    && (value.children === undefined || Array.isArray(value.children)), 'invalid_midi_data', 'LUNA returned malformed MIDI metadata');
  return { properties: value.properties ?? {}, children: value.children ?? [] };
}
function children(value) {
  const seen = new Set();
  return value.children.map((child) => {
    requireCondition(object(child) && typeof child.path === 'string', 'invalid_midi_data', 'LUNA returned an unnamed child');
    const childId = child.path.split('/').filter(Boolean).at(-1);
    requireCondition(id(childId) && !seen.has(childId), 'invalid_midi_data', 'LUNA returned an invalid or duplicate child ID');
    seen.add(childId); return { id: childId, properties: node(child).properties };
  });
}
function named(value, fallback) {
  const name = typeof value === 'string' ? value : fallback;
  return { name: name.slice(0, 256), nameTruncated: name.length > 256 };
}
function page(items, total, offset, limit) {
  const more = offset + items.length < total;
  return { items, total, offset, limit, more, nextOffset: more ? offset + items.length : null };
}
function validateOptions(options) {
  requireCondition(object(options) && Object.keys(options).every((key) => ['clipId', 'offset', 'limit', 'noteOffset', 'noteLimit'].includes(key)),
    'invalid_midi_options', 'Use clipId, offset, limit, noteOffset and noteLimit');
  requireCondition(options.clipId === undefined || id(options.clipId), 'invalid_midi_options', 'clipId must be an exact nonempty clip ID');
  const { offset = 0, limit = 8, noteOffset = 0, noteLimit = 32 } = options;
  requireCondition(integer(offset) && offset >= 0 && integer(limit) && limit >= 1 && limit <= 8
    && integer(noteOffset) && noteOffset >= 0 && integer(noteLimit) && noteLimit >= 1 && noteLimit <= 32,
  'invalid_midi_options', 'offsets must be nonnegative safe integers; limit is 1..8 and noteLimit is 1..32');
  requireCondition(noteOffset === 0 || options.clipId !== undefined, 'invalid_midi_options', 'A positive noteOffset requires clipId');
  return { ...(options.clipId === undefined ? {} : { clipId: options.clipId }), offset, limit, noteOffset, noteLimit };
}
function playlistId(properties) {
  const value = properties.playlist_uid;
  if (value === undefined || value === null || value === '') return null;
  requireCondition(id(value), 'invalid_midi_data', 'The active playlist ID is malformed');
  return value;
}
function clipMetadata(native) {
  return children(native).flatMap(({ id: clipId, properties: p }) => {
    const type = p.clip_type;
    if (type === 0 || type === 1 || type === 'audio' || type === 'video') return [];
    requireCondition(type === 2 || type === 'midi', 'invalid_midi_data', 'A clip has an unknown type');
    requireCondition(p.uid === clipId && integer(p.start) && integer(p.stop) && p.stop >= p.start
      && integer(p.stop - p.start) && integer(p.midi_source_start),
    'invalid_midi_data', 'A MIDI clip has missing or invalid identity, timeline ticks, or table origin');
    return [{ id: clipId, ...named(p.name, clipId), start: p.start, stop: p.stop, origin: p.midi_source_start }];
  }).sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
}
function signatures(native) {
  const result = [];
  for (const { properties: p } of children(native)) {
    if (!integer(p.tick) || p.tick < 0 || !integer(p.bar) || p.bar < 1
      || !integer(p.numerator) || p.numerator < 1 || !integer(p.denominator) || p.denominator < 1
      || !Number.isSafeInteger((4 * Luna.TICKS_PER_BEAT) / p.denominator)
      || !Number.isSafeInteger(p.numerator * (4 * Luna.TICKS_PER_BEAT / p.denominator))
      || (p.partial !== undefined && typeof p.partial !== 'boolean')) return null;
    result.push({ tick: p.tick, bar: p.bar, numerator: p.numerator, denominator: p.denominator, partial: p.partial === true });
  }
  result.sort((a, b) => a.tick - b.tick);
  return result.length && result.every((row, i) => i === 0 || row.tick > result[i - 1].tick) ? result : null;
}
function tempos(native) {
  const result = [];
  for (const { properties: p } of children(native)) {
    if (!integer(p.tick) || p.tick < 0 || typeof p.tempo !== 'number' || !Number.isFinite(p.tempo) || p.tempo <= 0) return null;
    result.push({ tick: p.tick, bpm: p.tempo });
  }
  result.sort((a, b) => a.tick - b.tick);
  return result.length && result.every((row, i) => i === 0 || row.tick > result[i - 1].tick) ? result : null;
}
function at(map, tick) {
  if (tick < 0 || !map) return undefined;
  for (let i = map.length - 1; i >= 0; i--) if (map[i].tick <= tick) return map[i];
  return undefined;
}
function position(tick, map) {
  requireCondition(integer(tick), 'invalid_midi_data', 'A derived timeline tick is not a safe integer');
  const signature = at(map, tick);
  if (!signature) return { tick, bar: null, beat: null, tickInBeat: null, display: null };
  const beatTicks = 4 * Luna.TICKS_PER_BEAT / signature.denominator;
  const barTicks = beatTicks * signature.numerator; const relative = tick - signature.tick;
  const bar = signature.bar + Math.floor(relative / barTicks);
  const beat = 1 + Math.floor((relative % barTicks) / beatTicks); const tickInBeat = relative % beatTicks;
  if (!integer(bar) || !integer(beat) || !integer(tickInBeat)) return { tick, bar: null, beat: null, tickInBeat: null, display: null };
  return { tick, bar, beat, tickInBeat, display: Luna.formatBarBeat({ bar, beat, tick: tickInBeat }) };
}
/** Exact count only for complete, ruler-aligned bars across known, consistent signatures. */
function wholeBars(start, stop, map) {
  if (start.bar === null || stop.bar === null || start.beat !== 1 || stop.beat !== 1
    || start.tickInBeat !== 0 || stop.tickInBeat !== 0 || !map) return null;
  let prior = at(map, start.tick);
  if (!prior || prior.partial) return null;
  for (const row of map.filter((r) => r.tick > start.tick && r.tick <= stop.tick)) {
    const bars = (row.tick - prior.tick) / (prior.numerator * 4 * Luna.TICKS_PER_BEAT / prior.denominator);
    if (row.partial || !Number.isSafeInteger(bars) || row.bar !== prior.bar + bars) return null;
    prior = row;
  }
  return stop.bar >= start.bar ? stop.bar - start.bar : null;
}
function notes(native, clip) {
  const data = native.properties.row_data;
  requireCondition(object(data) && data.operation === 'update' && Array.isArray(data.row_ids), 'invalid_midi_data', 'LUNA did not return a complete MIDI table');
  const count = data.row_ids.length;
  requireCondition((count === 0 || (Array.isArray(data.tick) && data.tick.length === count
    && Array.isArray(data.midi_data) && data.midi_data.length === count))
    && (data.enabled === undefined || (Array.isArray(data.enabled) && data.enabled.length === count)),
  'invalid_midi_data', 'LUNA returned incomplete MIDI table columns');
  const ticks = data.tick ?? []; const packed = data.midi_data ?? [];
  const enabled = data.enabled; const seen = new Set();
  const rows = data.row_ids.map((rowid, index) => {
    const tick = ticks[index]; const midi = packed[index]; const active = enabled?.[index];
    requireCondition(integer(rowid) && rowid >= 0 && !seen.has(rowid) && integer(tick) && integer(tick - clip.origin)
      && integer(midi) && midi >= 0 && midi <= 0xffffff && (active === undefined || typeof active === 'boolean'),
    'invalid_midi_data', 'LUNA returned an invalid MIDI row identity, tick or message');
    seen.add(rowid); const { status, data1, data2 } = Luna.decodeMidiData(midi);
    return { rowid, tick: tick - clip.origin, status, channel: status & 0x0f, data1, data2, enabled: active !== false };
  });
  return Luna.pairNotes(rows);
}

/** Fresh read-only data. Pagination bounds returned JSON, not native table GETs. */
export async function readMidiSnapshot(client, session, track, trackRef, options, assertCurrent) {
  const selected = validateOptions(options);
  let lanePath = typeof track.playlistUid.value === 'string' && track.playlistUid.value ? `${session.playlists.path}/${track.playlistUid.value}` : undefined;
  let changed = false;
  const release = client.store.onEvent((event) => {
    const p = event.path.replace(/\/value$/, '');
    if ((p === track.path && event.operation !== undefined) || p === `${track.path}/playlist_uid`
      || p === `${track.path}/uid` || (lanePath && (p === lanePath || p.startsWith(`${lanePath}/`)))
      || p === session.musical.tempoMap.path || p.startsWith(`${session.musical.tempoMap.path}/`)
      || p === session.musical.timeSignatures.path || p.startsWith(`${session.musical.timeSignatures.path}/`)) changed = true;
  });
  try {
    await assertCurrent();
    const [trackData, playlistData, tempoData, signatureData] = await Promise.all([
      client.store.load(track.path, readOptions), client.store.load(session.playlists.path, collectionOptions),
      client.store.load(session.musical.tempoMap.path, collectionOptions),
      client.store.load(session.musical.timeSignatures.path, collectionOptions),
    ]);
    const tp = node(trackData).properties; const activeId = playlistId(tp);
    requireCondition(tp.uid === track.id && track.uid.value === track.id, 'stale_track', 'Track identity changed during MIDI inspection');
    requireCondition(playlistId({ playlist_uid: track.playlistUid.value }) === activeId, 'stale_midi_snapshot', 'The SDK active playlist differs from the fresh engine snapshot');
    const result = { track: { ref: trackRef, id: track.id, ...named(tp.name, track.id),
      type: typeof tp.track_type === 'string' ? tp.track_type.slice(0, 256) : null }, playlist: null, units: { ...units },
    clips: page([], 0, selected.offset, selected.limit), latestEnd: null };
    const checkTrack = async () => {
      const fresh = node(await client.raw.get(track.path, readOptions)).properties;
      requireCondition(fresh.uid === track.id && playlistId(fresh) === activeId, 'stale_midi_snapshot', 'Track or active playlist changed during MIDI inspection');
    };
    if (activeId === null) {
      requireCondition(selected.clipId === undefined, 'unknown_midi_clip', 'There is no active playlist containing this clip');
      await checkTrack(); await assertCurrent();
      requireCondition(!changed, 'stale_midi_snapshot', 'MIDI identity or musical maps changed during inspection');
      return result;
    }
    lanePath = `${session.playlists.path}/${activeId}`;
    const lane = session.playlistFor(track);
    const nativeLane = children(node(playlistData)).find((row) => row.id === activeId)?.properties;
    requireCondition(lane && lane.id === activeId && nativeLane?.uid === activeId && nativeLane.track_uid === track.id
      && lane.uid.value === activeId && lane.trackUid.value === track.id,
    'stale_midi_snapshot', 'The active playlist is missing, stale, or belongs to another track');
    result.playlist = { id: activeId, ...named(nativeLane.name, activeId), trackId: track.id };
    const allClips = clipMetadata(node(await client.store.load(lane.clips.path, collectionOptions)));
    const signatureMap = signatures(node(signatureData)); const tempoMap = tempos(node(tempoData));
    if (allClips.length) result.latestEnd = position(allClips.reduce((latest, clip) => Math.max(latest, clip.stop), -Infinity), signatureMap);
    const matches = selected.clipId === undefined ? allClips : allClips.filter((clip) => clip.id === selected.clipId);
    requireCondition(selected.clipId === undefined || matches.length === 1, 'unknown_midi_clip', 'The requested MIDI clip is not in the active playlist');
    const chosen = matches.slice(selected.offset, selected.offset + selected.limit);
    const items = await Promise.all(chosen.map(async (clip) => {
      const table = node(await client.raw.get(`${lane.clips.path}/${clip.id}/midi/table`, { ...readOptions, propfilter: 'row_data' }));
      const allNotes = notes(table, clip);
      const noteItems = allNotes.slice(selected.noteOffset, selected.noteOffset + selected.noteLimit).map((note) => ({
        rowid: note.rowid, offRowid: note.offRowid ?? null, pitch: note.pitch, channel: note.channel,
        velocity: note.velocity, offVelocity: note.offVelocity ?? null, muted: note.muted,
        startTick: note.startTick, stopTick: note.stopTick ?? null,
        timelineStart: position(clip.start + note.startTick, signatureMap),
        timelineStop: note.stopTick === undefined ? null : position(clip.start + note.stopTick, signatureMap),
      }));
      const start = position(clip.start, signatureMap); const stop = position(clip.stop, signatureMap);
      const tempo = at(tempoMap, clip.start); const signature = at(signatureMap, clip.start);
      const within = (map) => (map ?? []).filter((row) => row.tick > clip.start && row.tick < clip.stop);
      return { id: clip.id, name: clip.name, nameTruncated: clip.nameTruncated, start, stop,
        duration: { ticks: clip.stop - clip.start, quarterNotes: (clip.stop - clip.start) / Luna.TICKS_PER_BEAT, wholeBars: wholeBars(start, stop, signatureMap) },
        midiSourceStart: clip.origin,
        tempoAtStartBpm: tempo?.bpm ?? null,
        timeSignatureAtStart: signature ? { numerator: signature.numerator, denominator: signature.denominator } : null,
        tempoChangesWithinClip: tempo ? within(tempoMap).some((row) => row.bpm !== tempo.bpm) : null,
        signatureChangesWithinClip: signature ? within(signatureMap).some((row) => row.numerator !== signature.numerator || row.denominator !== signature.denominator) : null,
        notes: page(noteItems, allNotes.length, selected.noteOffset, selected.noteLimit) };
    }));
    result.clips = page(items, matches.length, selected.offset, selected.limit);
    const [, finalLane, finalClips] = await Promise.all([checkTrack(), client.raw.get(lane.path, readOptions), client.raw.get(lane.clips.path, collectionOptions)]);
    const lp = node(finalLane).properties;
    requireCondition(lp.uid === activeId && lp.track_uid === track.id && JSON.stringify(clipMetadata(node(finalClips))) === JSON.stringify(allClips),
      'stale_midi_snapshot', 'Playlist ownership or clip metadata changed during MIDI inspection');
    await assertCurrent();
    requireCondition(!changed && session.playlistFor(track) === lane, 'stale_midi_snapshot', 'MIDI identity or musical maps changed during inspection');
    requireCondition(Buffer.byteLength(JSON.stringify(result), 'utf8') <= 192 * 1024, 'midi_snapshot_too_large', 'MIDI snapshot exceeds 192 KiB; request fewer clips or notes');
    return result;
  } finally { release(); }
}
