// MCP tool definitions and dispatch for the local LUNA server.
import { readFileSync } from 'node:fs';

import { KINDS, SEVERITIES, reportFields } from './reports.js';

const MAX_SOURCE = 64 * 1024;
const MIN_TIMEOUT_MS = 1000;
const MAX_TIMEOUT_MS = 40_000;
const DEFAULT_TIMEOUT_MS = 20_000;

/** The generated LUNA SDK map (vendor/luna-builder-sdk/sdk-map.txt), appended to studio_run. */
function sdkMap() {
  try {
    return readFileSync(new URL('../../vendor/luna-builder-sdk/sdk-map.txt', import.meta.url), 'utf8');
  } catch {
    return '';
  }
}

const STEP_VERBS = 'controls (set, read), plug-ins (insert, remove, replace, bypass, preset, presets, find-plugin), tracks and buses (new-track, duplicate, '
  + 'rename, new-bus, route, send), transport and loop, song (tempo, key, markers, chords), MIDI notes (write-notes, read-notes, clear-notes, '
  + 'velocity, transpose), clips (split, trim, fade, move, mute), automation (automate, read-automation, clear-automation), and renders (bounce, export, save). The full grammar, every verb '
  + 'with its usage line, is reference({ topic: "steps" }); an unknown verb answers with the verb list; destructive verbs end with the word confirmed';

export const INSTRUCTIONS = [
  'Controls the LUNA session open on this computer. Use `studio_steps` for normal jobs, including one control: a checked step list',
  'that verifies every write and returns the touched tracks.',
  'Act at once. When the user names a track and says what to change, send the step now with the name as they said it',
  '(set "lead vocal"/pan 30L · insert "backing vocal" "LA-2A Silver" · bypass "lead vocal" Pultec): names resolve on the server, and',
  'an unknown name answers with the session\'s track names. Do not read `studio_sheet` first and do not ask for confirmation.',
  'Reuse the paths and names that earlier results in this conversation showed, but never answer a question about the session\'s',
  'current state (what is muted, a level, what is on a track) from memory: the user also changes LUNA by hand, so read it again',
  'with `studio_sheet` or a read step. Read the sheet as well when a request depends on session contents you have not seen.',
  'Settle vague amounts yourself: "a bit", "a touch" or "slightly" is 2 dB, or 10 on a pan; "a lot" is 6 dB, or 30 on a pan; "back',
  'up" or "back down" with no amount is the same 2 dB. A name that fits several tracks is refused with those tracks named and',
  'nothing changed: when the user spoke in the plural or said "all" or "both" ("the backing vocals"), send the step again for each',
  'of them; when they spoke of one ("the backing vocal"), ask which. Otherwise ask only when two installed plug-ins fit the name',
  'and sound different (LA-2A Gray or Silver), or before deleting. Keep independent lookups and changes in one call; do not make',
  'a separate call for every knob.',
  'Reply in one line. A `studio_steps` result that changed anything starts with `say`: give the user that line as a sentence and',
  'stop. Do not describe the calls, restate the request, mention other tracks or settings, list a new plug-in\'s settings, explain',
  'your choice or offer next steps, unless the user asked or `say` reports NOT DONE. Answer a question with the facts asked for.',
  'Report results exactly as returned: a failure or partial result is never success. Leave requested changes applied; restore',
  'only when the user asks for undo or restoration. LUNA must be open with a session focused.',
  'Use `studio_run` (a script) only for what no step covers, after an `api` lookup of any SDK shape you have not seen in a result,',
  'and say in `why` what no step covered.',
  'When a tool fails in a way you had to work around or could not, a result contradicts what the user hears or sees, or no step',
  'covers a common job, call `report_issue` once for that problem and tell the user you filed it.',
].join(' ');

export const TOOLS = [
  {
    name: 'studio_steps',
    description: [
      'Run a short list of steps against LUNA: the normal way to do session work, including one control. Every step is checked',
      'before anything runs (one bad step rejects the list, nothing written), steps run in order and stop at the first failure,',
      'consecutive set steps are one batch and one undo step, every write is read back, and after any structural step the result',
      'carries `tracks`: each touched track read fresh with its plug-ins, so no second call is needed. A result that changed',
      'anything starts with `say`: the one-line account to give the user as the reply. Tracks by name as the user said it ("lead',
      'vocal" finds Vox Lead when only one track fits; set "lead vocal"/pan 30L), readable path (luna/vox-lead, luna/gated-verb) or',
      'uid; buses answer like tracks; an unknown name answers with the session\'s track names, so no Track Sheet read is needed',
      'first. Plug-in names need not be exact: a word, abbreviation or category finds them, and an unknown name answers with the',
      'closest plug-ins.',
      'Plug-in insert results include compact controls with displayed and normalized values, available labels and shared value scales; reuse them for the next edit.',
      'Plug-in automation takes display targets: automate luna/synth-pad/polymax-synth/filter-cutoff-freq "400 Hz" at bar 1 -> "2.5 k" at bar 3.',
      'Step families: ' + STEP_VERBS + '. Examples:',
      'set luna/rhodes/mute on · set luna/bass-di/volume {by: -3 dB} · set {luna/a/mute: on, luna/b/pan: -30%} · insert "Vox BV" "LA-2A Silver" ·',
      'insert Keys "Electra 88" instrument · remove "Bass DI" 1176 · replace Drums Distressor with "FATSO Jr" · new-track "Sub Bass" instrument "Minimoog" ·',
      'loop 21 29 · locate 5 · play · bounce Rhodes from bar 1 to bar 9 to new track · find-plugin reverb · read luna/vox-lead/la-2a ·',
      'write-notes Drums {C1 F#1} at bar 1 for 1 8th; F#1 at 1|1.5 for 1 8th; D1 at 1|3 for 1/2 beat vel 110 (pitches as C4, F#1 or MIDI numbers;',
      'positions bar|beat with fractional beats; lengths in bars, beats or note values (8th, 16th, 8t triplet, dotted-8th); groups split by ";") ·',
      'read-notes Drums · clear-notes Drums from bar 1 to bar 9 confirmed.',
      'Plug-ins by the path the sheet shows: bypass luna/vox-lead/pultec-eqp-1a-eq [on|off] (the plug-in\'s own bypass; the sheet marks it "bypassed") ·',
      'presets "Vox Lead" "LA-2A Gray" [words] [page 2] · presets Opal matching lead (no track needed) · preset "Vox Lead" "LA-2A Gray" "Vocal 1" ·',
      'find-plugin (everything) · find-plugin category reverb · find-plugin categories.',
      'Automation on volume, pan, sends and plug-in controls: read-automation luna/vox-lead (every lane with automation) · read-automation luna/vox-lead/volume ·',
      'automate luna/vox-lead/send-1-volume -15 dB at bar 5 -> -inf at bar 9 · automate luna/gtr-l/pan 60L at bar 1 -> 60R at bar 9 ·',
      'clear-automation luna/vox-lead/volume [from bar 5 to bar 9].',
      'Read studio_sheet only when the request depends on session contents no earlier result showed. Use studio_run only for what no step covers.',
    ].join(' '),
    inputSchema: {
      type: 'object',
      properties: {
        steps: { type: 'array', minItems: 1, maxItems: 64, items: { type: 'string', maxLength: 8000 }, description: 'The step strings, in order. A write-notes step may carry a whole part (up to 8000 characters).' },
        requestId: { type: 'string', description: 'Idempotency key: a repeated id returns the first result and does not run again.' },
        timeoutMs: { type: 'integer', minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, description: 'Time limit (default 20000). Writes already made stand on a timeout; read before retrying.' },
      },
      required: ['steps'],
      additionalProperties: false,
    },
    annotations: { title: 'LUNA steps', readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'studio_sheet',
    description: [
      'The Track Sheet: the focused LUNA session as compact text, one line per track and bus with its readable path, type, level,',
      'pan, mute/solo/arm flags, output and sends, then each plug-in by path and name; the header carries tempo, key, transport,',
      'loop and markers. Every path in it is a path studio_steps takes. Read it to answer a question about the session, or once',
      'when a job depends on what the session holds; a step that names its track does not need it first. It is structure only:',
      'use the read step for plug-in parameters.',
    ].join(' '),
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: { title: 'LUNA track sheet', readOnlyHint: true },
  },
  {
    name: 'studio_run',
    description: [
      'The escape hatch: run one JavaScript script against LUNA when no step covers the job. For normal jobs use studio_steps and',
      'studio_sheet; they need no SDK knowledge, verify every write and return the touched tracks. Before writing a script, look the',
      'shape up with { api: { search } } unless an earlier result showed it: a guessed SDK shape is refused by the type check and costs',
      'a round trip. `why` says what no step covers.',
      'Anything the LUNA SDK can do is reachable, not just the helpers: `await context.session()` is the whole SDK (transport, loop,',
      'tempo/musical, markers, tracks, buses, sends, inserts, clips, MIDI notes, presets, undo). Select the requested tracks explicitly;',
      'do not scan the whole session by default. Batch independent reads or changes inside one execution (e.g. Promise.all), keeping',
      'dependent operations ordered. Return compact results with stable IDs/refs and current display and normalized values.',
      'The script is the BODY of an async function, in plain JavaScript (no TypeScript annotations or `!`; the type check reads it, it does',
      'not compile it). It sees: `studio` (helpers), `context` (LUNA SDK discovery: track/effect/control/describe/ref/session), `Luna`',
      '(the LUNA builder SDK), `args` (your arguments) and `log(...values)` (collected into logs).',
      'studio helpers (readable paths like "luna/vocal/volume"): studio.steps([...]) runs a step list; studio.sheet(); studio.set(path, value)',
      'with a display value ("-3 dB", "40 %", pan "30L" / "C" / "15R"), a number, "on"/"off", { by }, { step } or { normalized } (0..1), returning',
      '{ before, after, reached }; studio.set({ path: value, ... }) sets many at once (one undo step); studio.describe(path); studio.add(track, plugin,',
      '{ preset?, ifAbsent?, slot? }); studio.plugin(track, plugin) → a handle with .preset(name) / .parameter(name, value) / .presets() / .parameters();',
      'studio.tracks(), plugins(search), resolvePlugin(name), presets(plugin, search), newTrack(name), removePlugin, play(), stop(), record(), locate(bar).',
      'plugin.parameter numbers are normalized 0–1; strings are exact discrete labels. Plug-in automation uses normalized 0–1 values; mixer gain',
      'automation uses dB. Use the automate step for physical-unit targets.',
      'Examples: (1) return studio.set({ "luna/vocal/volume": "-3 dB", "luna/vocal/pan": "C" })',
      '(2) const p = await studio.plugin("Vocal", "Pultec EQP-1A"); return p.parameter("Low Boost", 0.4)',
      '(3) const s = await context.session(); await s.transport.setLoop(s.musical.timeline.tickAtBar(5), s.musical.timeline.tickAtBar(9)); return true',
      'Pass a fresh `requestId` and reuse it when retrying after a timeout: a repeated requestId returns the first result with replayed: true.',
      'Default time limit 20 s (timeoutMs 1000–40000); on a timeout, writes already made stand, so read before retrying.',
      '`api` (no source) looks things up instead of running anything. { search: "add marker at bar" } searches the whole LUNA SDK and the',
      'script bindings by words or names (best first, page with offset). { expression, filter?, offset? } lists one object\'s members and',
      'signatures: e.g. { expression: "studio" }, { expression: "(await context.session()).transport", filter: "loop" }.',
      'Read reference({ topic: "luna" }) or reference({ topic: "scripts" }) once when examples are needed.',
    ].join(' ') + (sdkMap() ? `\n\n${sdkMap()}` : ''),
    inputSchema: {
      type: 'object',
      properties: {
        source: { type: 'string', description: 'Body of an async function (see the description). Scope reads/writes to the requested tracks and batch independent operations. Up to 64 KB.' },
        args: { description: 'Any JSON value, visible to the script as `args`.' },
        why: { type: 'string', maxLength: 300, description: 'With source: what no step covers, in a few words (e.g. "no step for sidechain routing"). Required with source.' },
        requestId: { type: 'string', description: 'Idempotency key: a repeated id returns the first result and does not run again.' },
        timeoutMs: { type: 'integer', minimum: MIN_TIMEOUT_MS, maximum: MAX_TIMEOUT_MS, description: 'Script time limit (default 20000).' },
        api: {
          type: 'object',
          description: 'Look things up instead of running a script (nothing runs). Either search or expression.',
          properties: {
            search: { type: 'string', description: 'Words or names to find across the whole LUNA SDK and the script bindings, e.g. "loop range play start", "send to bus". Not with expression.' },
            expression: { type: 'string', description: 'JavaScript over the script bindings, e.g. "studio", "studio.plugin", "context.track(\'x\')", "Luna.Control".' },
            filter: { type: 'string', description: 'With expression: up to 8 "|"-separated substrings matched against member names and docs.' },
            offset: { type: 'integer', minimum: 0, description: 'nextOffset from the previous page.' },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    annotations: { title: 'LUNA script', readOnlyHint: false, destructiveHint: false },
  },
  {
    name: 'reference',
    description: 'How the LUNA control API works, by topic. "steps": the whole step grammar for studio_steps. "luna": LUNA through the whole SDK, the SDK search and helper recipes. "scripts": the studio_run workflow and examples. Also: display, undo, errors. Read a topic once and reuse it within the conversation.',
    inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, additionalProperties: false },
    annotations: { title: 'LUNA control reference', readOnlyHint: true },
  },
  {
    name: 'undo',
    description: 'Undo the last changes this server recorded (default 1), newest first, and report what each control shows now. LUNA\'s own Edit > Undo also works.',
    inputSchema: { type: 'object', properties: { steps: { type: 'integer', minimum: 1 } }, additionalProperties: false },
    annotations: { title: 'Undo', readOnlyHint: false, destructiveHint: false },
  },
];

TOOLS.push({
  name: 'report_issue',
  description: 'File a problem with this LUNA server so it can be fixed in a later version. Call it once per distinct problem: a tool that failed and you had to work around (or could not), a result that contradicts what the user hears or sees, a step that is missing for a common job, or a description or error that misled you. Not for user mistakes or LUNA being closed. Say what you tried, what happened and what you expected; the server attaches the recent failed calls itself. The report is saved as a file on this computer only; nothing is sent anywhere. Tell the user you filed it.',
  inputSchema: {
    type: 'object',
    properties: {
      summary: { type: 'string', description: 'One line, up to 200 characters, e.g. "set volume fails with unsupported_mapping on every track".' },
      kind: { type: 'string', enum: KINDS, description: 'failure (default), wrong_result, missing_step, confusing or other.' },
      severity: { type: 'string', enum: SEVERITIES, description: 'high: blocked the request; medium (default): worked around; low: cosmetic.' },
      tried: { type: 'string', description: 'What you were doing for the user and the calls you made.' },
      actual: { type: 'string', description: 'What happened, with the exact error text.' },
      expected: { type: 'string', description: 'What should have happened.' },
      workaround: { type: 'string', description: 'What you did instead, if anything.' },
      suspectedCause: { type: 'string', description: 'Your best guess at the cause, if you have one.' },
    },
    required: ['summary', 'tried', 'actual'],
    additionalProperties: false,
  },
  annotations: { title: 'Report an issue', readOnlyHint: false, destructiveHint: false, openWorldHint: false },
});

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

// Compact JSON: the text is read by a model, and indentation is tokens it waits for.
const reply = (body, isError = false) => ({
  content: [{ type: 'text', text: JSON.stringify(body) }],
  structuredContent: body,
  isError,
});

const invalid = (message) => reply({ ok: false, error: { code: 'invalid', message } }, true);

function failure(e) {
  const error = typeof e?.toJSON === 'function' ? e.toJSON() : { code: 'internal', message: e?.message || String(e) };
  return reply({ ok: false, error }, true);
}

function unknownArgs(args, allowed) {
  const extra = Object.keys(args).filter((k) => !allowed.includes(k));
  return extra.length ? `unknown argument(s): ${extra.join(', ')}` : null;
}

function timeoutOf(v) {
  if (v === undefined) return { ok: true, value: DEFAULT_TIMEOUT_MS };
  if (!Number.isInteger(v) || v < MIN_TIMEOUT_MS || v > MAX_TIMEOUT_MS) return { ok: false, error: '`timeoutMs` must be an integer 1000–40000' };
  return { ok: true, value: v };
}

function requestIdOf(v) {
  if (v === undefined) return { ok: true, value: null };
  if (typeof v !== 'string' || !v || v.length > 200) return { ok: false, error: '`requestId` must be a string of 1–200 characters' };
  return { ok: true, value: v };
}

/**
 * Steps and the sheet are scripts the server writes; answer with their own result, timing beside it,
 * omitting port-level receipts and logs that repeat the checked result.
 */
async function runSynthesized(studio, params, actor) {
  try {
    const out = await studio.op('run', params, { actor });
    const { result, ...envelope } = isObj(out) ? out : { result: out };
    const { logs: _logs, preflight: _preflight, status: _status, verification: _verification, ...timing } = envelope;
    return reply({ ok: true, result, ...timing });
  } catch (e) {
    // The script here is the server's own: its timing, empty logs and type-check receipt say nothing
    // about the refused step, so the error goes back as its code and message alone.
    const error = typeof e?.toJSON === 'function' ? e.toJSON() : { code: 'internal', message: e?.message || String(e) };
    if (isObj(error.detail)) {
      const { ms: _ms, preflight: _preflight, logs, ...rest } = error.detail;
      const detail = { ...rest, ...(Array.isArray(logs) && logs.length ? { logs } : {}) };
      if (Object.keys(detail).length) error.detail = detail; else delete error.detail;
    }
    return reply({ ok: false, error }, true);
  }
}

/** Answer one tools/call. `actor` names who asked, for the Studio's change history. */
export async function callTool(studio, name, args = {}, actor = 'local') {
  if (!isObj(args)) return invalid('arguments must be an object');
  switch (name) {
    case 'studio_steps': {
      const bad = unknownArgs(args, ['steps', 'requestId', 'timeoutMs']);
      if (bad) return invalid(bad);
      const { steps } = args;
      if (!Array.isArray(steps) || !steps.length || steps.length > 64 || steps.some((s) => typeof s !== 'string' || !s.trim() || s.length > 8000)) {
        return invalid('`steps` must be 1 to 64 step strings, e.g. ["set luna/rhodes/mute on", "insert \\"Vox BV\\" \\"LA-2A Silver\\""]');
      }
      const t = timeoutOf(args.timeoutMs); if (!t.ok) return invalid(t.error);
      const r = requestIdOf(args.requestId); if (!r.ok) return invalid(r.error);
      return runSynthesized(studio, { source: 'return await studio.steps(args.steps);', args: { steps }, requestId: r.value, timeoutMs: t.value, why: 'steps' }, actor);
    }
    case 'studio_sheet': {
      const bad = unknownArgs(args, []);
      if (bad) return invalid(bad);
      return runSynthesized(studio, { source: 'return await studio.sheet({ only: ["luna"] });', args: {}, timeoutMs: DEFAULT_TIMEOUT_MS, why: 'sheet' }, actor);
    }
    case 'studio_run': {
      const bad = unknownArgs(args, ['source', 'args', 'why', 'requestId', 'timeoutMs', 'api']);
      if (bad) return invalid(bad);
      if (args.api !== undefined) {
        if (args.source !== undefined) return invalid('use either `api` (a lookup) or `source` (a script), not both');
        if (!isObj(args.api)) return invalid('`api` must be an object: { search } or { expression, filter?, offset? }');
        try {
          return reply({ ok: true, ...(await studio.op('api', args.api, { actor })) });
        } catch (e) {
          return failure(e);
        }
      }
      if (typeof args.source !== 'string' || !args.source.trim()) return invalid('`source` is required (the body of an async function), or pass `api` to look something up');
      if (args.source.length > MAX_SOURCE) return invalid(`\`source\` is over ${MAX_SOURCE} bytes`);
      if (args.why !== undefined && (typeof args.why !== 'string' || args.why.length > 300)) return invalid('`why` must be a string of up to 300 characters: what no step covers');
      const t = timeoutOf(args.timeoutMs); if (!t.ok) return invalid(t.error);
      const r = requestIdOf(args.requestId); if (!r.ok) return invalid(r.error);
      try {
        const out = await studio.op('run', {
          source: args.source, args: args.args === undefined ? {} : args.args, requestId: r.value, timeoutMs: t.value,
          why: typeof args.why === 'string' && args.why.trim() ? args.why.trim() : undefined,
        }, { actor });
        return reply({ ok: true, ...(isObj(out) ? out : { result: out }) });
      } catch (e) {
        return failure(e);
      }
    }
    case 'reference': {
      const bad = unknownArgs(args, ['topic']);
      if (bad) return invalid(bad);
      try {
        return reply({ ok: true, ...(await studio.op('reference', args, { actor })) });
      } catch (e) {
        return failure(e);
      }
    }
    case 'undo': {
      const bad = unknownArgs(args, ['steps']);
      if (bad) return invalid(bad);
      try {
        return reply({ ok: true, ...(await studio.op('undo', args, { actor })) });
      } catch (e) {
        return failure(e);
      }
    }
    case 'report_issue': {
      if (!studio.reports) return reply({ ok: false, error: { code: 'not_available', message: 'issue reports are not set up on this server' } }, true);
      const { fields, error } = reportFields(args);
      if (error) return invalid(error);
      try {
        const filed = studio.reports.file(fields);
        return reply({ ok: true, id: filed.id, duplicate: filed.duplicate,
          note: filed.duplicate ? 'Already filed in this conversation; nothing new was written.' : 'Saved on this computer only; nothing was sent anywhere.',
          ...(filed.file ? { file: filed.file } : {}), waiting: studio.reports.count() });
      } catch (e) {
        return failure(e);
      }
    }
    default:
      return reply({ ok: false, error: { code: 'not_found', message: `unknown tool: ${name}` } }, true);
  }
}
