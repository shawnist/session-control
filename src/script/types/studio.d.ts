import type { Luna } from '../../../vendor/luna-builder-sdk/index.js';

declare global {
  // ---- ports, log --------------------------------------------------------------------------------

  /** UANet get options, as the SDK Port takes them. */
  interface PortGetOptions {
    properties?: boolean; children?: boolean; commands?: boolean; levels?: number; recursive?: boolean;
    flatvalue?: boolean; propfilter?: string | string[];
  }
  interface DevicePort {
    get(path: string, options?: PortGetOptions): Promise<any>;
    set(path: string, data: unknown): Promise<any>;
    post(path: string, data?: unknown): Promise<any>;
    observe(path: string, ms?: number, options?: { recursive?: boolean }): Promise<{ path: string; ms: number; samples: { t: number; path: string; data: unknown }[] }>;
  }
  interface StudioPorts { readonly luna: DevicePort }
  /** Collected into the result's `logs`. */
  type StudioLog = (...values: unknown[]) => void;
  /**
   * A value for studio.set: a display value in the control's units ("40 %", "-3 dB", "DUAL", 2.5),
   * "on"/"off" (or true/false) for a two-state control, { by } to move relative to now ("+2 dB",
   * -5, or whole steps on a stepped control), { step } for whole steps, or { normalized } 0..1.
   */
  type SetValue = string | number | boolean | { by: string | number } | { step: number } | { normalized: number } | { value: number | string };
  /** What one control write did: before and after as the control displays them. */
  interface SetChange {
    path: string; method: string;
    before?: { display: string | null; normalized: number | null; value?: number | null };
    after?: { display: string | null; normalized: number | null; value?: number | null };
    reached?: boolean; unchanged?: boolean; device?: string; enginePath?: string;
    targetKind?: 'normalized' | 'display';
    observed?: { normalized: number | null; display: string | null };
    normalizedAcceptance?: { policy: 'engine_real_value_equivalence'; requested: number; observed: number; absoluteDifference: number; realValue: number; endpointRealValues: [number, number] };
    /** Conversion route used; feedback_search can require bounded write/read iterations. */
    mapping?: 'engine_formatter' | 'feedback_search';
    /** Number of normalized-position writes used by this operation. */
    writes?: number;
    status?: 'failed'; requested?: unknown; landed?: string | null;
    error?: { code: string; message: string };
    /**
     * Any device: the write should have moved the control, but the device still shows exactly what it
     * showed before; it overrode or ignored the write (reached is false and `note` says so).
     */
    overridden?: boolean;
    note?: string;
    verified?: string | false;
    [key: string]: unknown;
  }
  interface SetManyResult {
    /** Every path applied. */
    complete: boolean;
    /** Includes returned write receipts even for unmet targets, so recovery remains possible. */
    changes: SetChange[];
    /** changeIndex identifies the corresponding receipt in changes, when one exists. */
    failed: { path: string; changeIndex?: number; requested?: unknown; targetKind?: 'normalized' | 'display'; reached?: false; landed?: string | null; error: { code: string; message: string; detail?: {
      reason?: 'unsupported_mapping'; effect?: 'none';
      mappingFailure?: 'constant_response' | 'non_monotonic';
      /** Existing read-only samples, at most 8; displays truncated to 96 characters. */
      samples?: { normalized: number; display: string }[]; samplesTruncated?: boolean;
      normalized_available?: boolean; normalizedRange?: [number, number];
    } } }[];
  }
  /** A studio.describe node: device, part, effect or control, as the `browse` op returns it. */
  interface StudioNode { kind: string; path: string; name?: string; [key: string]: unknown }
  interface DeviceSummary {
    path: string; name: string; product: string; available: boolean | null; checkedAt: string | null;
    error?: string; parts: { path: string; name: string }[];
  }
  // ---- studio: LUNA ------------------------------------------------------------------------------

  interface AddOptions {
    /** Reuse the same healthy plug-in already in that destination instead of adding another. */
    ifAbsent?: boolean;
    /** Exact preset name or UID, recalled and verified after the load. */
    preset?: string;
    /** Load into the track's empty dedicated instrument slot; default is a trailing audio-effect append. */
    slot?: 'instrument';
  }
  interface PluginLookupOptions { slot?: string }
  type PresetSelection = string | { search: string };
  interface PluginInfo {
    id: string; name: string; installed: boolean; authorized: boolean | null | undefined;
    categories: string[]; effectType: string | null;
    manufacturer?: string; shortNames?: string[];
    /** Present on search results: how this entry matched the search. */
    match?: 'exact' | 'name' | 'category' | 'approximate';
  }
  interface PresetInfo { uid: string; name: string; factory: boolean; favorite: boolean }
  interface NormalizedAcceptance { policy: 'normalized_control_tolerance'; absoluteTolerance: number; absoluteDifference: number; quantization: 'unproven' }
  interface ParameterInfo {
    enginePath?: string;
    id: string; uid: string; name: string; automatable: boolean; discrete: boolean;
    normalized: number | null; real: number | boolean | null; native: number | null;
    display: string; labels: string[]; realValues: (number | boolean)[];
    controlType?: string; numSteps?: number; initialized?: boolean; acceptance?: NormalizedAcceptance;
  }
  interface PluginReceipt {
    trackUid: string; slotId: string; pluginId: string; instanceId: number;
    trackName: string; pluginName: string; status: 'added' | 'existing';
    presetUid: string | null; presetName: string | null;
    /** Live control metadata from the insertion/lookup verification read; no inferred display ranges. */
    controls: ParameterInfo[];
    enginePath?: string;
    controlValueScales: { normalized: '0..1'; automation: '0..1'; display: string; real: string; native: string };
    normalizedRange: { min: 0; max: 1 };
  }
  /** A verified handle to a loaded plug-in. Returned from a script, it reports its PluginReceipt. */
  interface ScriptPlugin {
    readonly trackUid: string; readonly trackName: string; readonly slotId: string;
    readonly pluginId: string; readonly pluginName: string; readonly instanceId: number;
    readonly status: 'added' | 'existing'; readonly presetUid: string | null; readonly presetName: string | null;
    /** Controls captured by the latest verified receipt; parameters() refreshes them. */
    readonly controls: ParameterInfo[];
    toJSON(): PluginReceipt;
    /** Actual preset names and UIDs; no change. */
    presets(search?: string): Promise<PresetInfo[]>;
    /** Live parameters, freshly read. */
    parameters(): Promise<ParameterInfo[]>;
    /** Recall an exact preset name/UID, or any match for { search: "pad" }; verified preset UID and clean state. */
    preset(selection: PresetSelection): Promise<ScriptPlugin>;
    /** A number is normalized 0..1; a string must be an exact discrete label the engine reports. */
    parameter(nameOrId: string, value: number | string): Promise<ParameterInfo>;
  }
  interface TrackRecord { uid: string; name: string; type: string }
  interface NewTrackOptions { type?: 'audio' | 'instrument' | 'midi_matrix' | 'video'; stemFormat?: string }
  interface NewTrackResult {
    status: 'applied'; uid: string; name: string; type: string | null; stemFormat: string | null;
    requestedName: string; nameAdjusted?: true; verification: 'independent_readback';
  }
  interface RemovePluginResult {
    status: 'applied'; trackUid: string; trackName: string; slotId: string;
    removed: { pluginId: string; pluginName: string; instanceId: number }; verification: 'independent_readback';
  }
  interface TransportResult { status: 'applied' | 'already'; before?: Record<string, unknown>; playing?: boolean; record_enabled?: boolean; verification?: string }
  type LocateTarget = number | { bar: number; beat?: number } | { tick: number };
  interface LocateResult { status: 'applied' | 'already'; before: { playStart: number }; playStart: number; target: { bar?: number; beat?: number; tick?: number }; verification: 'independent_readback' }

  interface Studio {
    set(path: string, value: SetValue): Promise<SetChange>;
    set(values: Record<string, SetValue>): Promise<SetManyResult>;
    /** A device, part, effect or control, read fresh (the `browse` op); "" lists the devices. */
    describe(path?: string, options?: { range?: boolean }): Promise<StudioNode>;
    /** The devices on this connector and whether each is reachable. */
    devices(): Promise<DeviceSummary[]>;
    call(path: string, method: string, args?: Record<string, unknown>): Promise<SetChange>;

    // LUNA helpers (verified; resolve names freshly; never retried)
    /** Add a plug-in on an EXISTING track: trailing audio-effect append, or { slot: "instrument" }. Returns a verified handle. */
    add(trackNameOrUidOrRef: string, pluginNameOrId: string, options?: AddOptions): Promise<ScriptPlugin>;
    /** A plug-in ALREADY loaded on a track (duplicates need { slot }); never inserts. */
    plugin(trackNameOrUidOrRef: string, pluginNameOrId: string, options?: PluginLookupOptions): Promise<ScriptPlugin>;
    /** A plug-in by effect reference from context.ref / context.describe. */
    plugin(effectReference: string): Promise<ScriptPlugin>;
    /** The focused session's user tracks as plain records. */
    tracks(): Promise<TrackRecord[]>;
    /** The plug-in catalog; with a search, the matches best first. Search by name words in any
     * order, an abbreviation ("la2a", "1176"), a manufacturer, a category word ("compressor",
     * "reverb", "eq", "delay", "tape", "synth") or a near miss ("pultech"); each result says how it
     * matched. No exact name needed. */
    plugins(search?: string): Promise<PluginInfo[]>;
    /** Find one installed, usable catalog plug-in by name or id without loading it: "1176", "la2a silver",
     * "Pure Plate". Ambiguity fails with the candidates; an unknown name fails with the closest
     * plug-ins and their ids. Works on every LUNA. */
    resolvePlugin(nameOrId: string): Promise<PluginInfo>;
    /** A catalog plug-in's preset library without inserting it; discoveryOnly: nothing is recalled. */
    presets(pluginNameOrId: string, search?: string): Promise<{ plugin: { id: string; name: string }; discoveryOnly: true; items: PresetInfo[] }>;
    /** Create a track (audio by default); LUNA may adjust the name to keep it unique. */
    newTrack(name: string, options?: NewTrackOptions): Promise<NewTrackResult>;
    /** Remove a loaded plug-in and verify the slot is empty. */
    removePlugin(trackNameOrUidOrRef: string, pluginNameOrId: string, options?: PluginLookupOptions): Promise<RemovePluginResult>;
    removePlugin(effectReference: string): Promise<RemovePluginResult>;
    /** Start playback; returns once LUNA reports it playing. */
    play(): Promise<TransportResult>;
    /** Stop playback (and recording). */
    stop(): Promise<TransportResult>;
    /** Arm the session and start recording on the armed tracks. */
    record(): Promise<TransportResult>;
    /** Move the play start to a bar (number), { bar, beat } or { tick }; the loop range is kept. */
    locate(target: LocateTarget): Promise<LocateResult>;

    /**
     * Run a short step list instead of writing a script. The whole list's syntax is checked first;
     * malformed syntax writes nothing. Runtime execution is not atomic: earlier writes remain,
     * and other controls in a concurrent set batch may apply even if one fails. Later steps are
     * skipped after failure, without automatic rollback. Consecutive sets run in batches of up
     * to 64 controls and are read back after the grouped writes. Supported changes share one undo entry
     * per batch; recovery is bounded and in-memory, may be partial, and is not a durable snapshot.
     *   set luna/rhodes/mute on · set luna/bass-di/volume {by: -3 dB} · set {luna/a/mute: on, luna/b/pan: -30%}
     *   insert "Vox BV" "LA-2A Silver Compressor" [instrument] · remove "Bass DI" "1176 Rev A Compressor"
     *   new-track "Sub Bass" instrument stereo "Moog Minimoog Synth" · play · stop · record · locate 5 · locate Verse
     *   loop 21 29 · new-bus Guitars · route "Gtr L" -> Guitars · send "Vox BV" -> Plate -18 dB
     *   tempo 120 · key Bb major · time-signature 3/4 [at bar 9] · marker Bridge 37
     *   rename "Synth Pad" "Strings Pad" · bypass "Vox Lead" "Pultec EQP-1A EQ" [on|off] · bypass luna/vox-lead/pultec-eqp-1a [on|off]
     *   read luna/vox-lead/volume
     *   duplicate "Vox Lead" as "Vox Double" [with content] · automate luna/main-output/volume 0 dB at bar 25 -> -inf at bar 29
     *   automate luna/vox/pan 30L at bar 5 -> C at bar 9 · automate luna/vox/send-1-volume -12 dB at bar 1 -> -inf at bar 2   (also left-pan/right-pan, plug-in controls)
     *   read-automation luna/vox/send-1-volume [from bar 9 to bar 17]   (breakpoints at bar|beat as LUNA shows them, and the automation mode)
     *   tempo 104 at bar 21 · chord Bb at bar 1, Gm at bar 3 · color "Synth Pad" purple · comment "Vox Lead" "text"
     *   write-notes Rhodes {Bb3 D4 F4} at bar 1 for 2 bars; G3 at 3|1 for 1 beat vel 90 · read-notes Rhodes
     *   clear-notes Drums [from bar 1 to bar 9] confirmed   (loads the notes first; then write-notes the new part)
     *   split Rhodes at bar 5 · move-clip Rhodes [at bar 1] to bar 9 · trim-clip Rhodes from bar 2 to bar 7
     *   fade Drums [at bar 1] in|out 2 bars (audio only) · mute-clip Rhodes [at bar 1] [on|off] · clip-gain Drums -3 dB
     *   duplicate-clip Rhodes [at bar 1] · rename-marker Verse "Verse 1" · move-marker Verse to bar 6
     *   delete-clip Rhodes at bar 9 confirmed · delete-marker Bridge confirmed · delete-track "Tom 9" confirmed
     *   save ["label"] · bounce "Vox Lead", Drums [from bar 1 to bar 9] [as "Print"] · export [from … to …] [as "Mix"]
     *   import "/path/file.wav" [to Drums] · new-playlist Rhodes [duplicate] · playlist Rhodes 2
     *   preset "Vox Lead" "LA-2A Gray Compressor" "Vocal Smooth" · track-preset "Vox Lead" "Lead Vocal"
     *   new-track-from-preset "Big Drums" [as "Drums 2"] · route "Gtr L" -> Guitars also · unroute "Gtr L" [-> Guitars]
     *   loop off · automation-mode "Vox Lead" touch · reset luna/vox-lead/volume · set luna/vox-lead/input-monitor on
     *   new-session "Song" confirmed · close-session confirmed
     *   multi-out "SD3 Drums" [all|1-6|1,4] [as Kick, Snare]   (tracks fed by an instrument's extra outputs)
     *   new-folder "Drum Mics" [container|summing] [with "Kick In", "Snare Top"] · move-to-folder "Drum Mics" "Kick In" · move-to-folder root "Kick In"
     *   crossfade Drums at bar 5 1 beat · slip-clip Drums [at bar 1] by -10 ms · velocity Rhodes [at bar 1] 90 | 120%
     *   transpose Rhodes [at bar 1] -12 · clear-chords confirmed · clear-automation <volume|pan|send-N-volume|plug-in control path> [from … to …]
     *   unsend "Vox BV" -> Plate · replace "Bass DI" "1176 Rev A Compressor" with "LA-3A Audio Leveler"
     *   next-preset | previous-preset "Vox Lead" "LA-2A Gray Compressor" · find-plugin [reverb | category Reverb | categories] [page N]
     *   presets "Vox Lead" "LA-2A Gray Compressor" [words] [page N] · presets Opal [matching lead] [page N]   (25 a page; a catalog plug-in needs no track)
     * Positions: bar N, N|B (bar|beat) or N. Lengths: N bars or N beats. Destructive verbs (delete-*, new-session,
     * close-session) need the word confirmed at the end: ask the musician first.
     * Tracks: a name (quote names with spaces), luna/<slug>, <slug> or a uid. Buses: a name or slug; "master".
     */
    steps(list: string[]): Promise<StepsResult>;
    /** LUNA's focused session, transport, tracks, sends and inserts as a compact Track Sheet. */
    sheet(options?: { only?: string[] }): Promise<string>;
    /** LUNA's own commands matching every word (name or description), with LUNA's description and arguments. */
    commands(search?: string): Promise<{ name: string; scope: string; description: string; args: Record<string, string> | null; required: string[] }[]>;
    /**
     * Run one LUNA command by name, checked against LUNA's published schema before anything is sent.
     * Prefer studio.steps for anything steps cover (levels, inserts, tracks, buses, routing, sends,
     * transport, tempo, key, markers): do is the escape hatch for the rest, slower and less checked.
     * session_uid is filled in; a track or bus name where a uid is expected becomes the uid; "bar N" where a
     * tick is expected becomes the tick. Destructive commands need { confirm: true }. The receipt is built
     * from LUNA's change events: objects added and removed, properties changed on the objects the command
     * named; changes to everything else are folded into `others`. status "unconfirmed" means LUNA accepted
     * the command but reported no change.
     */
    do(command: string, args?: Record<string, unknown>, options?: { confirm?: boolean }): Promise<{
      status: 'applied' | 'unconfirmed' | 'failed'; command: string; sent: Record<string, unknown>; reply?: unknown;
      receipt: { added: { object: string; name?: string; properties?: string }[]; removed: string[]; changed: Record<string, unknown>[]; reordered?: number; moreChanged?: number;
        others?: { objects: number; properties: string[] } };
      error?: { code: string; message: string }; note?: string; ms: number;
    }>;
  }

  type StepStatus = 'applied' | 'already' | 'read' | 'partial' | 'did_not_hold' | 'failed' | 'skipped';
  interface StepControl {
    path: string; status: StepStatus; before?: string | null; after?: string | null; now?: string | null;
    /** Unmet target: the requested and actual values, with optional range context. */
    requested?: unknown; landed?: string | null; range?: string;
    targetKind?: 'normalized' | 'display'; observed?: { normalized: number | null; display: string | null }; reached?: boolean;
    normalizedAcceptance?: SetChange['normalizedAcceptance'];
    mapping?: 'engine_formatter' | 'feedback_search'; writes?: number;
    error?: { code: string; message: string; outcome?: string };
  }
  interface StepReceipt {
    step: string; verb: string; status: StepStatus;
    /** set steps: one entry per control. */
    controls?: StepControl[];
    /** Other steps: the helper's own verified receipt (or the read value). */
    result?: unknown;
    error?: { code: string; message: string; outcome?: string };
  }
  interface StepsResult {
    /** The one-line account of what changed, every failure in it as NOT DONE; absent when the list only read. */
    say?: string;
    /** applied: every step done exactly. partial: some steps or controls succeeded. */
    status: 'applied' | 'partial' | 'failed';
    /** Every step applied, already so, or read; nothing failed or skipped. */
    complete: boolean;
    summary: string;
    steps: StepReceipt[];
    /** After a structural step (insert, remove, replace, new-track, duplicate, preset, bypass, routing):
     * each touched LUNA track or bus read fresh once all steps ran, with the plug-ins it carries now. */
    tracks?: TrackAfterSteps[];
    tracksVerification?: 'independent_readback';
    /** Touched names the session no longer lists under that name (renamed, removed). */
    tracksNotFound?: string[];
    tracksError?: string;
  }
  interface TrackAfterSteps {
    path: string; name: string; type?: string;
    volume?: string; gain?: string; pan?: string; muted?: boolean; solo?: boolean; armed?: boolean;
    inserts: { path: string; plugin: string; slot?: 'instrument' }[];
    unreadable?: string;
  }

  // ---- context (LUNA SDK discovery) --------------------------------------------------------------

  type ReferenceTarget = Luna.Track | Luna.Effect | Luna.Control;
  interface DescribeOptions {
    /** Case-insensitive substring of a control's name or ID; not a regex. */
    filter?: string;
    offset?: number;
    /** 1..64, default 64. */
    limit?: number;
  }
  /** Plain data from a freshly resolved target. `real` is engine-native, not a unit promise. */
  interface ReferenceDescription {
    ref: string; kind: 'track' | 'effect' | 'control'; name: string; track: string;
    trackType?: string; slot?: string; pluginId?: string;
    normalized?: number; real?: number | boolean; display?: string; discrete?: boolean;
    realValues?: (number | boolean)[]; displayValues?: string[]; realUnits?: 'engine_native_unspecified';
    id?: string;
    controls?: ReferenceDescription[]; total?: number; offset?: number; limit?: number; more?: boolean; nextOffset?: number | null;
  }
  interface TrackSnapshot {
    session: { uid: string; packageUid: string }; name: string | undefined;
    tracks: { uid: string; name: string; type: string; role: 'user' | 'click' | 'count_in' | 'unknown'; ref: string }[];
    systemTrackCount: number; selectedTrackUids: string[]; focusedTrackUid: string | null;
  }
  interface MidiOptions { clipId?: string; offset?: number; limit?: number; noteOffset?: number; noteLimit?: number }
  interface MidiPosition { tick: number; bar: number | null; beat: number | null; tickInBeat: number | null; display: string | null }
  interface MidiPage<T> { items: T[]; total: number; offset: number; limit: number; more: boolean; nextOffset: number | null }
  interface MidiNoteSnapshot {
    rowid: number; offRowid: number | null; pitch: number; channel: number; velocity: number; offVelocity: number | null;
    muted: boolean; startTick: number; stopTick: number | null; timelineStart: MidiPosition; timelineStop: MidiPosition | null;
  }
  interface MidiClipSnapshot {
    id: string; name: string; nameTruncated: boolean; start: MidiPosition; stop: MidiPosition;
    duration: { ticks: number; quarterNotes: number; wholeBars: number | null }; midiSourceStart: number;
    tempoAtStartBpm: number | null; timeSignatureAtStart: { numerator: number; denominator: number } | null;
    tempoChangesWithinClip: boolean | null; signatureChangesWithinClip: boolean | null; notes: MidiPage<MidiNoteSnapshot>;
  }
  interface MidiSnapshot {
    track: { ref: string; id: string; name: string; nameTruncated: boolean; type: string | null };
    playlist: { id: string; name: string; nameTruncated: boolean; trackId: string } | null;
    units: { ticksPerQuarter: number; noteTicks: 'clip_relative_engine_ticks'; timelineTicks: 'absolute_engine_ticks'; tickInBeat: 'engine_ticks' };
    clips: MidiPage<MidiClipSnapshot>; latestEnd: MidiPosition | null;
  }

  interface StudioContext {
    /** The focused, loaded SDK session: the full LUNA SDK from here (transport, tracks, buses, undo...). */
    session(): Promise<Luna.Session>;
    /** Fresh SDK tracks in engine order; system click/count-in tracks only with includeSystem. */
    tracks(options?: { includeSystem?: boolean }): Promise<Luna.Track[]>;
    /** Plain track listing with refs, the user selection and focus. */
    trackSnapshot(options?: { includeSystem?: boolean }): Promise<TrackSnapshot>;
    /** Exactly one selected user track, or ambiguous_selection. */
    selectedTrack(): Promise<Luna.Track>;
    /** Count-in state and what the SDK can (not) set. */
    countIn(): Promise<Record<string, unknown>>;
    /** A track by exact UID, unique name (case-insensitive, never fuzzy) or track ref. An aux bus or
     * the main output answers too, by name, readable path (luna/gated-verb) or "master", typed as a
     * Track: channel members apply, track-only ones read undefined on a bus. Cue buses are not targets. */
    track(nameOrUidOrRef: string): Promise<Luna.Track>;
    /** An aux bus or the main output only, by uid, exact name, readable path (luna/plate) or "master". */
    bus(nameOrPath: string): Promise<Luna.Bus>;
    /** A loaded plug-in by effect ref. */
    effect(effectReference: string): Promise<Luna.Effect>;
    /** A loaded plug-in on a track by catalog name, plugin ID, slot ID or effect ref. */
    effect(track: string | Luna.Track, plugin: string): Promise<Luna.Effect>;
    /** A control by control ref. */
    control(controlReference: string): Promise<Luna.Control>;
    /** A control by exact name or ID on a track (strip and main output) or plug-in. */
    control(parent: string | Luna.Track | Luna.Effect, name: string): Promise<Luna.Control>;
    /** The short reference for an object this script resolved; valid in later scripts while the target and connection stay the same. */
    ref(target: ReferenceTarget): string;
    /** One read-only snapshot of the track's active MIDI playlist: clips (≤ 8) and notes (≤ 32 per clip), paged. */
    midi(trackNameOrUidOrRef: string, options?: MidiOptions): Promise<MidiSnapshot>;
    /** Fresh detached values; a track or plug-in lists its controls with refs (≤ 64 per page). */
    describe(target: ReferenceTarget | string, options?: DescribeOptions): Promise<ReferenceDescription>;
    /** Re-check focus, package and every identity this script resolved (runs before each write anyway). */
    assertCurrent(): Promise<void>;
    /** assertCurrent plus a writable session. */
    assertWritable(): Promise<void>;
  }
}

export {};
