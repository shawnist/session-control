// Reference topics served by the six local MCP tools.
const TOPICS = {
  overview: `Use studio_sheet for a fresh view of the focused LUNA session and studio_steps to work on it.
The steps topic lists the supported operations and examples. Use studio_run when a job needs the underlying LUNA SDK.`,
  scripts: `Use studio_run with source containing an async function body. Return the result you want to inspect.
For example, return await studio.steps(['read "Lead Vocal"/volume']), or return await studio.tracks().
studio.set, studio.describe, studio.call, studio.sheet and studio.steps address the current session.
context.session() exposes the SDK. Look up an unfamiliar API with studio_run({ api: { search: "loop range" } })
or inspect an object's members with api.expression. Use args for user-provided values.
Scripts run with the permissions of the local process. Only run code you trust. A repeated requestId reuses the first result.`,
  methods: `Describe a path with studio.describe(path) before writing. Use studio.set(path, value) or studio.call(path, method, args).
Set display values such as "-3 dB" directly. A normalized position must be explicit, e.g. { normalized: 0.5 }.
To move a control by an amount, use { by: "-2 dB" }. An undo entry records supported changes.`,
  presets: `Use the presets step to list presets for a loaded or catalog plug-in. Consult the steps topic for the preset and next-preset verbs.
studio.plugin(track, name) resolves an insert that already exists. The returned handle can list and apply presets with readback.`,
  display: `Read the value that LUNA displays. For a continuous control, ask for studio.describe(path, {range:true}) to see its display range when available.
Normalized 0–1 values describe knob travel and can differ from the units on the control. Check the returned value before reporting a change.`,
  undo: `undo({ steps: 1 }) restores the last change recorded by this server and reports readback. History belongs to the running server.
LUNA's own Edit > Undo covers operations recorded in the session's undo history.`,
  safety: `Request confirmation for destructive steps marked confirmed. The session and track identities and supported writes are checked as the operation runs.
studio_run executes trusted JavaScript in the local MCP process. A script timeout does not revert previously applied changes.`,
  luna: `LUNA from studio_run: placement "connector", devices ["luna"]. A script can do anything the LUNA
SDK can do; nothing is limited to the helpers below.
  const session = await context.session()   the focused session: the WHOLE LUNA SDK from here
    session.transport (play, loop, play start, tempo readout), session.musical (tempo map, time
    signatures, bar <-> tick), session.markers / addMarker, session.tracks / buses, track.main
    (gain, pan, mute), track.outputs (sends), track.insert(...), clips and MIDI notes
    (session.playlistFor(track).clips, clip.midi), presets, undo (session.transaction), ...
  Luna                                        the SDK namespace (Luna.WHOLE_NOTE, Luna.formatBarBeat, ...)
When the SDK map or earlier discovery already supplies the needed API and semantics, resolve,
write and verify directly in one script. For an unknown API: studio_run({ api: { search: "loop range play start" } })
searches every SDK class, method and doc comment, the SDK's numbered engine facts, its public binding declarations, and answers with signatures, access paths, argument types, supporting conversions
and relevant engine caveats. Only if a shape is still missing, api { expression: "(await context.session()).transport", filter: "loop" }
lists one object's members. Reuse discoveries within the conversation. Scripts are plain JavaScript (no TypeScript syntax). Signals read with .value and write with
await .set(value); there is no .get().
Verified helpers for common jobs (copy, put in names):
  const t = await context.track("Bass"); await t.mute.real.set(false); return await context.describe(t, { filter: "mute" })
  return await studio.add("Vocal", "1176")                      append an effect ({ slot: "instrument" }, { preset }, { ifAbsent: true })
  return await (await studio.plugin("Vocal", "1176")).preset("Vocal Smash")   or .preset({ search: "pad" })
  return await context.describe(await context.effect("Vocal", "1176"), { filter: "attack" })
  return await (await studio.plugin("Vocal", "1176")).parameter("Attack", 0.4)   numbers 0..1; strings = exact labels
  const t = await studio.newTrack("Bass"); return [t, await studio.add(t.uid, "1176")]
                                                (LUNA's default track is mono; give { stemFormat: "stereo" } for an
                                                instrument track, or the new-track step, which defaults instruments to stereo)
  return await studio.removePlugin("Vocal", "1176")
  return await studio.resolvePlugin("FATSO Jr")   one installed plug-in by name or id; ambiguity returns candidates
                                                studio.plugins("bus compressor") ranks matches by name, abbreviation,
                                                category or near miss. Steps (insert, replace) resolve names
                                                themselves. Do not search the SDK for this: luna.plugins.query needs a
                                                newer LUNA than many installs and fails with Unsupported there.
  return await studio.play()   (stop, record);   return await studio.locate(17)   keeps the loop range
                                                (through this connector transport.seek keeps a drawn loop too: it moves
                                                the play start only. LUNA's own locate would drag both loop marks to the
                                                target. To clear a loop: looping.set(false) or setLoop(tick, tick))
  return await studio.set({ "luna/vocal/volume": "-6.0", "luna/guitar/record-arm": "on" })
  return await studio.steps(["set {luna/keys/mute: on, luna/bass/volume: {by: -3 dB}}", 'insert "Vox BV" "LA-2A Silver"', "locate 5", "play"])
                                                a checked step list instead of a script: set, insert, remove, new-track,
                                                play, stop, record, locate, read; one receipt per step (see the type).
                                                After insert/remove/replace/new-track/preset/bypass/routing steps the
                                                result also carries tracks: each touched track read fresh with its
                                                plug-ins, so no second call is needed to confirm the set-up
  return await studio.set("luna/lead-guitar/pan", "30L")   pan as LUNA shows it: "30L", "C", "15R"

Apollo preamp gain, when discovered: luna/<track>/preamp-gain. Use the same helpers and steps:
  await studio.set("luna/vocal/preamp-gain", "35 dB")
  await studio.steps(['set luna/vocal/preamp-gain "35 dB"'])
Read the track first. This is physical input gain, shared by every track using that input,
not track volume or plug-in gain. Studio follows input_node_uid to the active input node's
io_desc (the track's saved input_desc may be stale), then matches it to the exact online
Apollo hardware input and reads/writes Gain in dB through UA Mixer Engine TCP 4710.
This is a Studio adapter control, not a LUNA SDK control node; use the helpers above.
Record arm and input monitoring are not required for hardware gain. Studio never changes
input selection, phantom power, bypass, input mode or arm to make gain work. Offline or
ambiguous inputs remain unavailable; no fallback unit is used. Unison-loaded, linked and
stereo-track input writes are not yet qualified. Use a mono unlinked input with no Unison.
Use dB strings or numbers (including nudge deltas), not normalized positions. Out-of-range
requests fail instead of clamping. Routing, hardware identity, mode and range are checked
before writing; actual gain is read back. Unmet targets fail; uncertain outcomes must be read
before retrying. Hardware gain is excluded from tone snapshots and undo/reset. Restore with
an explicit gain set after checking the input. Live gain-write qualification remains pending.
                                                (paths follow track names: "Lead Guitar" -> lead-guitar)
  return await context.midi("Keys");   return await context.trackSnapshot()
  MIDI notes: clip.midi.notes is EMPTY until await clip.midi.ready(); the SDK's own transaction example omits
  it. Through this connector deleteNotes/setMuted/setVelocities load the list first and refuse an empty
  list from a caller that never loaded it. To replace a part: clear-notes <track> [from .. to ..],
  then write-notes; both read back.
Track names match exactly, ignoring case; for a partial name filter await context.tracks() and require
one match. An aux bus or the main output answers the same lookups (context.track, context.effect,
studio.plugin, studio.add) by name, readable path (luna/gated-verb) or "master"; cue buses do not. Return plain data (context.describe(x), .value), not live SDK objects. Writes through SDK
properties and the helpers are read back and listed in the result's verification. A script that fails
the type check ran nothing: fix it and send it with a new requestId.`,

  errors: `Failures carry a code: not_found (no such path), not_allowed (safety gate), unavailable
(device offline), invalid (bad method or value), timeout, internal.`,
};

let stepGrammar = null;
/** The step grammar is registered by the step modules; read it lazily so this module stays import-light. */
export function registerStepGrammar(fn) { stepGrammar = fn; }

export function reference(topic, devices = []) {
  const deviceText = devices.length
    ? devices.map((d) => {
        const desc = d.descriptor();
        return `${desc.id}: ${desc.name}\n  parts: ${desc.parts.map((p) => p.path).join(', ')}\n  safety: ${desc.safety}\n  undo: ${desc.undo}${desc.notes?.length ? `\n  notes: ${desc.notes.join(' ')}` : ''}`;
      }).join('\n')
    : 'No devices enrolled.';
  const all = { ...TOPICS, steps: stepGrammar ? stepGrammar() : 'The step grammar has not loaded.', devices: deviceText };
  if (!topic) {
    return { topics: Object.keys(all), text: `${TOPICS.overview}\n\nTopics: ${Object.keys(all).join(', ')}.` };
  }
  if (!(topic in all)) return { topics: Object.keys(all), text: `Unknown topic "${topic}". Topics: ${Object.keys(all).join(', ')}.` };
  return { topic, text: typeof all[topic] === 'function' ? all[topic]() : all[topic] };
}
