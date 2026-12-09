// Project steps for studio.steps (src/script/steps.js): saving, rendering and importing, playlists,
// presets, extra routing, automation mode, control reset and session open/close. Registered with the
// step runner like src/script/luna/edit-steps.js; every write is read back before it is reported.
//
//   save ["label"]                            bounce "Vox Lead", Drums [from bar 1 to bar 9] [as "Print"]
//   export [from bar 1 to bar 9] [as "Mix"]   import "/path/to/file.wav" [to Drums]
//   new-playlist Rhodes [duplicate]           playlist Rhodes 2
//   preset "Vox Lead" "LA-2A Gray Compressor" "Vocal Smooth"     (a plug-in's own preset, verified)
//   track-preset "Vox Lead" "Lead Vocal"      new-track-from-preset "Big Drums" [as "Drums 2"]
//   unroute "Gtr L" [-> Guitars]              (route "Gtr L" -> Guitars also   adds a destination)
//   unsend "Vox BV" -> Plate                  replace "Bass DI" "1176 Rev A Compressor" with "LA-3A Audio Leveler"
//   next-preset "Vox Lead" "LA-2A Gray Compressor" · previous-preset …
//   find-plugin [reverb | category Reverb] [page 2]   presets "Vox Lead" "LA-2A Gray Compressor" [vocal] [page 2]   (reads)
//   presets Opal [matching lead] [page 2]     a catalog plug-in's presets without loading it (reads)
//   automation-mode "Vox Lead" touch          reset luna/vox-lead/volume
//   new-session "Song" confirmed              close-session confirmed
//   multi-out "SD3 Drums" [all|3|1-6|1,4] [as Kick, Snare, …]   (tracks fed by an instrument's extra outputs)
//   new-folder "Drum Mics" [container|summing] [with "Kick In", "Snare Top", …]
//   move-to-folder "Drum Mics" "Kick In", "Snare Top"   ·   move-to-folder root "Kick In"   (folder tracks)
//
// Renders wait for LUNA's render to finish (up to the step's time limit). A very short offline
// export can be removed by LUNA before it is observed (SDK fact 44); then the file is reported with
// verification "render_removed_after_write". new-session and close-session end the open session,
// so they take `confirmed` like the delete verbs.
//
// multi-out reproduces LUNA's "Create Multi-Output Tracks": one `new_track` command whose entries
// have track_type "multi_output", src_multi_output (the instrument track) and multi_output_index
// (0-based extra output). Found 2026-11-21 in LUNA 3's own command docs; there is no SDK call for
// it. Output n of this step is index n-1, which LUNA labels with the plug-in's channel pair (on
// Superior Drummer 3 index 0 is "3-4"). A raw new_track without src_multi_output wires the track to
// a hardware input with monitoring on, so every created track is read back and, if any is not
// connected to the expected output node, all of them are deleted again.
//
// Folder tracks are aux buses with a folder mode (SDK fact 136): `container` only groups,
// `summing` is also the bus its tracks play through. LUNA's `move_to_folder` reroutes what it
// moves: into a container (or back to the root) a track's main output goes to the nearest summing
// folder above, else the main output, even if it fed another bus before (measured 2026-11-21: a
// track routed to "Drums" went to Main Output). So the folder steps record every output's
// destinations first and put them back afterwards, except the main output of a track moved into
// a summing folder, which is meant to play through it. Organising never changes the sound.

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { ActionError, requireCondition } from './errors.js';
import { registerSteps } from '../steps.js';
import { findTrack, findBus, findChannel, channelForPlugin } from './session-steps.js';
import { parsePosition } from './edit-steps.js';
import { loopSnapshot, restoreLoop } from './loop-safe.js';

const folded = (v) => String(v ?? '').trim().toLocaleLowerCase('en-US');
const RENDER_WAIT_MS = 30000;
const APPEAR_WAIT_MS = 15000;

/**
 * Poll `check` until it returns something truthy or the wait runs out. LUNA answers some commands
 * (loading a track preset, importing a file) only after the work is done, later than the SDK's
 * 4 s request timeout, and the result appears in the session a few seconds after the request.
 */
async function appears(check, waitMs = APPEAR_WAIT_MS) {
  const t0 = Date.now();
  for (;;) {
    const found = await check();
    if (found) return { found, waitedMs: Date.now() - t0 };
    if (Date.now() - t0 > waitMs) return { found: null, waitedMs: Date.now() - t0 };
    await new Promise((r) => setTimeout(r, 400));
  }
}
const isTimeout = (e) => /did not answer within|timeout/i.test(String(e?.message ?? e?.code ?? ''));

/**
 * What a rendered file really is, read with macOS afinfo: its container, channels, sample rate and
 * duration. LUNA has written MP3 data under a .wav name when its export settings said so (seen
 * 2026-11-07), so the receipt must say what is on disk, not what was asked. null where afinfo is
 * unavailable or the file is missing.
 */
export async function inspectAudioFile(file) {
  if (!file || !fs.existsSync(file)) return null;
  const size = fs.statSync(file).size;
  const text = await new Promise((resolve) => execFile('afinfo', [file], { timeout: 5000 }, (err, stdout) => resolve(err ? null : String(stdout))));
  if (text === null) return { file, bytes: size, inspected: false };
  const type = /File type ID:\s*(\S+)/.exec(text)?.[1] ?? null;
  const fmt = /Data format:\s*(\d+) ch,\s*(\d+) Hz,\s*(\S+)/.exec(text);
  const seconds = Number(/estimated duration:\s*([\d.]+)/.exec(text)?.[1] ?? NaN);
  return { file, bytes: size, inspected: true, type, channels: fmt ? Number(fmt[1]) : null, sampleRate: fmt ? Number(fmt[2]) : null, codec: fmt ? fmt[3] : null, seconds: Number.isFinite(seconds) ? Math.round(seconds * 10) / 10 : null };
}
export const parseAfinfo = inspectAudioFile;

const confirmed = (args, invalid, verb) => {
  if (folded(args[args.length - 1]) !== 'confirmed') throw invalid(`${verb} ends the open session; ask the musician, then end the step with "confirmed"`);
  return args.slice(0, -1);
};
/** "[from <pos> to <pos>] [as "name"]" trailing options, from the end of a token list. */
function tailOptions(tokens, invalid, usage) {
  let name; let range = null;
  let t = tokens;
  const asAt = t.findIndex((x) => folded(x) === 'as');
  if (asAt >= 0) { if (t.length !== asAt + 2) throw invalid(usage); name = t[asAt + 1]; t = t.slice(0, asAt); }
  const fromAt = t.findIndex((x) => folded(x) === 'from');
  if (fromAt >= 0) {
    const toAt = t.findIndex((x, k) => k > fromAt && folded(x) === 'to');
    if (toAt < 0) throw invalid(usage);
    const from = parsePosition(t.slice(fromAt + 1, toAt)); const to = parsePosition(t.slice(toAt + 1));
    if (!from || !to) throw invalid(usage);
    range = { from, to };
    t = t.slice(0, fromAt);
  }
  return { head: t, name, range };
}
const fmt = (p) => (p.beat === 1 ? `bar ${p.bar}` : `${p.bar}|${p.beat}`);

const PAGE = 25;
/** A trailing "page N" (a whole number from 1); page 1 without one. */
function pageOf(args, invalid, numeric, usage) {
  if (args.length < 2 || folded(args.at(-2)) !== 'page') return { rest: args, page: 1 };
  const page = numeric(args.at(-1));
  if (!Number.isInteger(page) || page < 1) throw invalid(`page takes a whole number from 1; ${usage}`);
  return { rest: args.slice(0, -2), page };
}
/** One page of a list: its rows, the page count, and how to ask for the next one. */
function paged(rows, page, what) {
  const pages = Math.max(1, Math.ceil(rows.length / PAGE));
  requireCondition(page <= pages, 'invalid_page', `page ${page} is past the end: ${rows.length} ${what} make ${pages} page${pages === 1 ? '' : 's'} of ${PAGE}`);
  const items = rows.slice((page - 1) * PAGE, page * PAGE);
  const left = rows.length - page * PAGE;
  return { items, page, pages, ...(left > 0 ? { note: `${left} more on ${pages - page} more page${pages - page === 1 ? '' : 's'}; add "page ${page + 1}" to the step, or narrow the search` } : {}) };
}
/** A catalog plug-in as find-plugin reports it, flagged when it cannot be loaded. */
const pluginRow = (x) => ({ id: x.id, name: x.name, ...(x.categories?.length ? { categories: x.categories } : {}), ...(x.match ? { match: x.match } : {}), ...(x.authorized === false ? { unlicensed: true } : {}), ...(x.authorized === null && x.installed !== false ? { licence: 'unknown' } : {}), ...(x.installed === false ? { notInstalled: true } : {}) });
// LUNA reports authorized true, false, or null; null is common on UAD-2 builds ("UAD ..."), which
// need UAD hardware to run, so it is counted and flagged as unknown rather than as licensed.
const licensed = (x) => x.installed !== false && x.authorized === true;
const licenceUnknown = (x) => x.installed !== false && x.authorized === null;

/**
 * find-plugin: every installed plug-in, a search (best first, as studio.plugins ranks it), or one
 * catalog category; a page of 25 with the total, page count and licensed/unlicensed counts.
 */
async function findPlugin(p, d) {
  if (p.categories || p.category) {
    const installed = (await d.plugins()).filter((x) => x.installed !== false);
    const counts = new Map();
    for (const x of installed) for (const c of x.categories ?? []) counts.set(c, (counts.get(c) ?? 0) + 1);
    const names = [...counts.keys()].sort((a, b) => a.localeCompare(b));
    if (p.categories) return { status: 'read', categories: names.map((c) => `${c} (${counts.get(c)})`), found: names.length };
    // An exact name, else the one category that contains the words ("Reverb" -> "Reverb & Room").
    const partial = names.filter((c) => folded(c).includes(folded(p.category)));
    const category = names.find((c) => folded(c) === folded(p.category)) ?? (partial.length === 1 ? partial[0] : undefined);
    if (!category) throw new ActionError('unknown_category', `No plug-in category is named ${JSON.stringify(p.category)}; categories: ${names.map((c) => `${c} (${counts.get(c)})`).join(', ') || 'none'}`);
    const inCategory = (x) => (x.categories ?? []).includes(category);
    const rows = p.search ? (await d.plugins(p.search)).filter((x) => x.installed !== false && inCategory(x)) : installed.filter(inCategory).sort((a, b) => a.name.localeCompare(b.name));
    return pluginPage({ category, ...(p.search ? { search: p.search } : {}) }, rows, p.page);
  }
  const rows = p.search ? await d.plugins(p.search) : (await d.plugins()).filter((x) => x.installed !== false).sort((a, b) => a.name.localeCompare(b.name));
  return pluginPage(p.search ? { search: p.search } : { listing: 'all installed plug-ins' }, rows, p.page);
}
function pluginPage(what, rows, page) {
  const { items, pages, note } = paged(rows, page, 'plug-ins');
  const unlicensed = rows.filter((x) => x.installed !== false && x.authorized === false).length;
  const notInstalled = rows.filter((x) => x.installed === false).length;
  const unknown = rows.filter(licenceUnknown).length;
  return { status: 'read', ...what, found: rows.length, page, pages, licensed: rows.filter(licensed).length, unlicensed, ...(unknown ? { licenceUnknown: unknown } : {}), ...(notInstalled ? { notInstalled } : {}), plugins: items.map(pluginRow), ...(note ? { note } : {}) };
}

/** presets: a loaded plug-in's presets (track and plug-in), or a catalog plug-in's without loading it. */
async function listPresets(p, d) {
  if (p.track === undefined) {
    const r = await d.presets(p.plugin, p.search);
    const { items, pages, note } = paged(r.items, p.page, 'presets');
    return { status: 'read', plugin: r.plugin.name, pluginId: r.plugin.id, source: 'catalog', ...(p.search ? { search: p.search } : {}), found: r.items.length, page: p.page, pages, presets: items.map((x) => x.name), ...(note ? { note } : {}) };
  }
  const handle = await d.plugin(await d.resolveTrack(p.track), p.plugin);
  const rows = await handle.presets(p.search);
  const r = handle.toJSON ? handle.toJSON() : handle;
  const { items, pages, note } = paged(rows, p.page ?? 1, 'presets');
  return { status: 'read', track: r.trackName, plugin: r.pluginName, current: r.presetName ?? null, found: rows.length, page: p.page ?? 1, pages, presets: items.map((x) => x.name), ...(note ? { note } : {}) };
}

// A plug-in by the path the Track Sheet shows (luna/<track>/<plug-in>), pinned to its slot.
const PLUGIN_PATH = /^luna\/[^/]+\/[^/]+$/i;
async function pluginFor(p, d) {
  if (!p.path) return d.plugin(await d.resolveTrack(p.track), p.plugin);
  const fx = await d.describe(p.path);
  requireCondition(fx?.kind === 'effect' && fx.plugin, 'invalid', `${p.path} is not a loaded plug-in; give the plug-in path from the Track Sheet, e.g. luna/vox-lead/la-2a-gray-compressor`);
  return d.plugin(await d.resolveTrack(p.path.split('/').slice(0, 2).join('/')), fx.plugin, { slot: fx.slot });
}

const GRAMMAR = {
  save: { usage: 'save takes an optional label, e.g. save "before mix"', parse({ args, invalid }) { if (args.length > 1) throw invalid(this.usage); return { label: args[0] }; } },
  bounce: {
    usage: 'bounce takes tracks or buses (comma-separated), optionally from <position> to <position>, as "<name>", and to new track ["<track name>"], e.g. bounce Rhodes from bar 1 to bar 9 as "Rhodes print" to new track',
    parse({ args, rest, invalid }) {
      let a = args; let newTrack = null;
      const to = a.findIndex((x, k) => folded(x) === 'to' && folded(a[k + 1]) === 'new' && folded(a[k + 2]) === 'track');
      if (to >= 0) { newTrack = { name: a[to + 3] ?? null }; if (a.length > to + 4) throw invalid(this.usage); a = a.slice(0, to); }
      const { head, name, range } = tailOptions(a, invalid, this.usage);
      const channels = head.join(' ').split(',').map((x) => x.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
      if (!channels.length) throw invalid(this.usage);
      return { channels, name, range, newTrack };
    },
  },
  export: { usage: 'export takes optionally from <position> to <position> and as "<name>", e.g. export from bar 21 to bar 29 as "Chorus mix"', parse({ args, invalid }) { const { head, name, range } = tailOptions(args, invalid, this.usage); if (head.length) throw invalid(this.usage); return { name, range }; } },
  import: {
    usage: 'import takes a file path and optionally to <track>, e.g. import "/path/to/take.wav" to Drums',
    parse({ args, invalid }) {
      if (!args.length) throw invalid(this.usage);
      const [path, ...more] = args;
      if (more.length && (more.length !== 2 || folded(more[0]) !== 'to')) throw invalid(this.usage);
      return { path, track: more[1] };
    },
  },
  'new-playlist': { usage: 'new-playlist takes a track and optionally duplicate, e.g. new-playlist Rhodes duplicate', parse({ args, invalid }) { if (!args.length || args.length > 2 || (args[1] && folded(args[1]) !== 'duplicate')) throw invalid(this.usage); return { track: args[0], duplicate: args.length === 2 }; } },
  playlist: { usage: 'playlist takes a track and a version number, e.g. playlist Rhodes 2', parse({ args, invalid, numeric }) { const v = args.length === 2 ? numeric(args[1]) : null; if (!Number.isInteger(v) || v < 1) throw invalid(this.usage); return { track: args[0], version: v }; } },
  preset: { usage: 'preset takes a track, a plug-in and the preset name, e.g. preset "Vox Lead" "LA-2A Gray Compressor" "Vocal Smooth", or the plug-in path and the name, e.g. preset luna/vox-lead/la-2a-gray-compressor "Vocal Smooth"', parse({ args, invalid }) { if (args.length === 2 && PLUGIN_PATH.test(args[0])) return { path: args[0], preset: args[1] }; if (args.length !== 3) throw invalid(this.usage); return { track: args[0], plugin: args[1], preset: args[2] }; } },
  'track-preset': { usage: 'track-preset takes a track and a track preset name, e.g. track-preset "Vox Lead" "Lead Vocal"', parse({ args, invalid }) { if (args.length !== 2) throw invalid(this.usage); return { track: args[0], preset: args[1] }; } },
  'new-track-from-preset': {
    usage: 'new-track-from-preset takes a track preset name and optionally as "<track name>", e.g. new-track-from-preset "Big Drums" as "Drums 2"',
    parse({ args, invalid }) { if (!args.length || (args.length !== 1 && (args.length !== 3 || folded(args[1]) !== 'as'))) throw invalid(this.usage); return { preset: args[0], name: args[2] }; },
  },
  unroute: {
    usage: 'unroute takes a track and optionally -> <bus>, e.g. unroute "Gtr L" -> Guitars (without a bus: every destination)',
    parse({ args, invalid }) { const a = args.filter((x) => x !== '->' && folded(x) !== 'from'); if (!a.length || a.length > 2) throw invalid(this.usage); return { track: a[0], bus: a[1] }; },
  },
  'automation-mode': {
    usage: 'automation-mode takes a track or bus and off|read|write|touch|latch, e.g. automation-mode "Vox Lead" touch',
    parse({ args, invalid }) { const mode = folded(args[1]); if (args.length !== 2 || !['off', 'read', 'write', 'touch', 'latch'].includes(mode)) throw invalid(this.usage); return { channel: args[0], mode }; },
  },
  reset: { usage: 'reset takes a control path, e.g. reset luna/vox-lead/volume', parse({ args, invalid }) { if (args.length !== 1 || !args[0].includes('/')) throw invalid(this.usage); return { path: args[0] }; } },
  unsend: { usage: 'unsend takes a track and -> <bus>, e.g. unsend "Vox BV" -> Plate', parse({ args, invalid }) { const a = args.filter((x) => x !== '->' && folded(x) !== 'from'); if (a.length !== 2) throw invalid(this.usage); return { track: a[0], bus: a[1] }; } },
  replace: {
    usage: 'replace takes a track, the plug-in to replace and with <new plug-in>, e.g. replace "Bass DI" "1176 Rev A Compressor" with "LA-3A Audio Leveler"',
    // "with" is optional: replace Drums Distressor "FATSO Jr" reads naturally and was the documented example.
    // An unquoted two-word plug-in name on either side of "with" (replace master API 2500 with FATSO Jr) is read as one name.
    parse({ args, invalid }) {
      const at = args.findIndex((x, k) => k >= 2 && folded(x) === 'with');
      const a = at >= 2 ? [args[0], args.slice(1, at).join(' '), args.slice(at + 1).join(' ')] : args;
      if (a.length !== 3 || !a[1] || !a[2] || folded(a[2]) === 'with') throw invalid(this.usage);
      return { track: a[0], plugin: a[1], replacement: a[2] };
    },
  },
  'next-preset': { usage: 'next-preset takes a track and a plug-in, e.g. next-preset "Vox Lead" "LA-2A Gray Compressor", or a plug-in path, e.g. next-preset luna/vox-lead/la-2a-gray-compressor', parse({ args, invalid }) { if (args.length === 1 && PLUGIN_PATH.test(args[0])) return { path: args[0] }; if (args.length !== 2) throw invalid(this.usage); return { track: args[0], plugin: args[1] }; } },
  'previous-preset': { usage: 'previous-preset takes a track and a plug-in, or a plug-in path, e.g. previous-preset luna/vox-lead/la-2a-gray-compressor', parse({ args, invalid }) { if (args.length === 1 && PLUGIN_PATH.test(args[0])) return { path: args[0] }; if (args.length !== 2) throw invalid(this.usage); return { track: args[0], plugin: args[1] }; } },
  'find-plugin': {
    usage: 'find-plugin lists the installed plug-ins, 25 a page: with no words all of them; with words those matching by name, abbreviation or category; category <name> [words] one catalog category (category alone lists the categories); page N for page N. It reports the total, pages, licensed and unlicensed counts and flags each unlicensed plug-in, e.g. find-plugin reverb · find-plugin la2a · find-plugin category Reverb · find-plugin page 2',
    parse({ args, invalid, numeric }) {
      const { rest: a, page } = pageOf(args, invalid, numeric, this.usage);
      if (['category', 'categories'].includes(folded(a[0]))) {
        if (a.length === 1) { if (page !== 1) throw invalid(this.usage); return { categories: true }; }
        return { category: a[1], search: a.slice(2).join(' ') || undefined, page };
      }
      return { search: a.join(' ').trim() || undefined, page };
    },
  },
  presets: {
    usage: 'presets takes a track and a plug-in loaded on it, optionally search words, or just a plug-in name to list its presets from the catalog (optionally matching <words>); 25 a page, page N for page N, e.g. presets "Vox Lead" "LA-2A Gray Compressor" vocal · presets Opal matching lead · presets "LA-2A Gray Compressor" page 2',
    parse({ args, invalid, numeric }) {
      const { rest: a, page } = pageOf(args, invalid, numeric, this.usage);
      if (a.length === 1) return { plugin: a[0], page };
      if (a.length >= 3 && folded(a[1]) === 'matching') return { plugin: a[0], search: a.slice(2).join(' '), page };
      if (a.length < 2) throw invalid(this.usage);
      return { track: a[0], plugin: a[1], search: a.slice(2).join(' ') || undefined, page };
    },
  },
  'multi-out': {
    usage: 'multi-out takes an instrument track, optionally which extra outputs (all, 3, 1-6 or 1,4) and as "<name>", "<name>"…, e.g. multi-out "SD3 Drums" 1-4 as Kick, Snare, Toms, Overheads',
    parse({ args, invalid }) {
      if (!args.length) throw invalid(this.usage);
      const [track, ...more] = args;
      const asAt = more.findIndex((x) => folded(x) === 'as');
      const sel = (asAt >= 0 ? more.slice(0, asAt) : more).join('').trim();
      const names = asAt >= 0 ? more.slice(asAt + 1).join(' ').split(',').map((x) => x.trim()).filter(Boolean) : [];
      if (asAt >= 0 && !names.length) throw invalid(this.usage);
      let outputs = 'all';
      if (sel && folded(sel) !== 'all') {
        outputs = [];
        for (const part of sel.split(',').filter(Boolean)) {
          const m = /^(\d+)(?:-(\d+))?$/.exec(part);
          if (!m) throw invalid(this.usage);
          const a = Number(m[1]); const b = Number(m[2] ?? m[1]);
          if (a < 1 || b < a || b - a > 63) throw invalid(this.usage);
          for (let n = a; n <= b; n++) if (!outputs.includes(n)) outputs.push(n);
        }
      }
      if (outputs !== 'all' && names.length > outputs.length) throw invalid(`multi-out got ${names.length} names for ${outputs.length} outputs`);
      return { track, outputs, names };
    },
  },
  'new-folder': {
    usage: 'new-folder takes a name, optionally container (only groups, the default) or summing (also a bus its tracks play through), and with "<track>", "<track>"…, e.g. new-folder "Drum Mics" with "Kick In", "Snare Top"',
    parse({ args, invalid }) {
      if (!args.length) throw invalid(this.usage);
      const [name, ...more] = args;
      let mode = 'container'; let rest = more;
      if (rest.length && ['container', 'summing'].includes(folded(rest[0]))) { mode = folded(rest[0]); rest = rest.slice(1); }
      let members = [];
      if (rest.length) {
        if (folded(rest[0]) !== 'with' || rest.length < 2) throw invalid(this.usage);
        members = rest.slice(1).join(' ').split(',').map((x) => x.trim()).filter(Boolean);
      }
      return { name, mode, members };
    },
  },
  'move-to-folder': {
    usage: 'move-to-folder takes a folder (or root to take tracks out of folders) and tracks or buses, e.g. move-to-folder "Drum Mics" "Kick In", "Snare Top"',
    parse({ args, invalid }) {
      if (args.length < 2) throw invalid(this.usage);
      const [folder, ...more] = args;
      const members = more.join(' ').split(',').map((x) => x.trim()).filter(Boolean);
      if (!members.length) throw invalid(this.usage);
      return { folder: folded(folder) === 'root' ? null : folder, members };
    },
  },
  'new-session': { usage: 'new-session takes a name and confirmed, e.g. new-session "Song" confirmed', parse({ args, invalid }) { const a = confirmed(args, invalid, 'new-session'); if (a.length !== 1) throw invalid(this.usage); return { name: a[0] }; } },
  'close-session': { usage: 'close-session takes confirmed', parse({ args, invalid }) { const a = confirmed(args, invalid, 'close-session'); if (a.length) throw invalid(this.usage); return {}; } },
};

export function projectSteps({ session, client }) {
  const writable = async () => {
    const s = await session();
    await s.transport.reload({ flatvalue: true, children: false, commands: false });
    requireCondition(s.transport.recordEnabled.value === false && s.transport.punchedIn.value === false, 'session_busy', 'Session is recording; this change waits until it stops');
    await s.musical.ready();
    return s;
  };
  const channels = async (s) => { await s.tracks.reload(); await s.buses.reload(); };
  const tickAt = (s, pos) => { const tick = s.musical.timeline.tickAt({ bar: pos.bar, beat: pos.beat }); requireCondition(Number.isSafeInteger(tick), 'invalid_position', `${fmt(pos)} is not in the session`); return tick; };
  const rangeOf = (s, range) => {
    if (!range) return undefined;
    const startTick = tickAt(s, range.from); const stopTick = tickAt(s, range.to);
    requireCondition(startTick < stopTick, 'invalid_range', 'from must come before to');
    return { startTick, stopTick };
  };
  /** Wait for a render; a short offline render LUNA drops before we look is reported, not failed. */
  const finish = async (render) => {
    try { await render.done(RENDER_WAIT_MS); } catch (e) {
      if (/removed/i.test(String(e?.message ?? e?.code ?? ''))) return { state: 'removed', verification: 'render_removed_after_write' };
      throw e;
    }
    await render.reload({ flatvalue: true, children: false, commands: false }).catch(() => {});
    requireCondition(!render.errorMessage.value, 'render_failed', `LUNA's render failed: ${render.errorMessage.value}`);
    return { state: render.state.value, verification: 'render_terminal' };
  };
  const trackPreset = async (name) => {
    const rows = await (await client()).presets.query({ deviceTypeId: 'track', search: name, includeInstrumentPresets: true, limit: 50 });
    const exact = rows.filter((r) => folded(r.name) === folded(name));
    const hits = exact.length ? exact : rows;
    requireCondition(hits.length, 'unknown_preset', `No track preset matches ${JSON.stringify(name)}`);
    requireCondition(hits.length === 1, 'ambiguous_preset', `${hits.length} track presets match ${JSON.stringify(name)}: ${hits.slice(0, 8).map((r) => r.name).join(', ')}${hits.length > 8 ? ', …' : ''}`);
    return hits[0];
  };

  return {
    async save(label) {
      const s = await writable();
      await s.reload({ flatvalue: true, children: false, commands: false });
      const before = s.changeCount.value;
      await s.save(label ? { label } : undefined);
      await s.reload({ flatvalue: true, children: false, commands: false });
      return { status: 'applied', session: s.name.value, path: s.sessionPackagePath.value ?? null, ...(label ? { label } : {}), changesBefore: before, changesAfter: s.changeCount.value, verification: 'command_acknowledged' };
    },

    async bounce(channelQueries, range, name, newTrack = null) {
      const s = await writable();
      await channels(s);
      const chans = channelQueries.map((q) => findChannel(s, q));
      const before = new Set(s.tracks.items.map((t) => t.id));
      const ticks = range ? rangeOf(s, range) : undefined;
      const loopBefore = await loopSnapshot(s.transport);
      const { render, fileUids } = await s.bounce({ channelUids: chans.map((c) => c.id), ...(name ? { name } : {}), ...(ticks ? { range: ticks } : {}) });
      const done = await finish(render);
      // The render selects its range on the timeline, and LUNA can move the loop with it.
      const loop = await restoreLoop(s.transport, loopBefore);
      await s.tracks.reload();
      const added = s.tracks.items.filter((t) => !before.has(t.id)).map((t) => t.name.value);
      // What LUNA rendered: name, length, format and rate of each new source, read from the session.
      const rendered = [];
      if (Array.isArray(fileUids) && fileUids.length && s.sources) {
        await s.sources.reload();
        for (const uid of fileUids) {
          const src = s.sources.items.find((x) => x.id === uid);
          if (!src) { rendered.push({ uid, note: 'not in the session\'s audio yet' }); continue; }
          await src.reload({ flatvalue: true, children: false, commands: false });
          rendered.push({ name: src.name.value, seconds: Math.round(((src.length.value ?? 0) / 1e9) * 10) / 10, stemFormat: src.stemFormat.value ?? null, sampleRate: src.sampleRate.value ?? null });
        }
      }
      const placed = [];
      if (newTrack) {
        // LUNA's bounce adds the audio to the session as sources, not tracks; put each on a new audio
        // track as a clip at the bounced range's start, the length of the rendered file.
        requireCondition(Array.isArray(fileUids) && fileUids.length, 'unverified_command', 'the bounce finished but LUNA named no files to place on a track');
        const sources = s.sources;
        requireCondition(sources, 'unverified_command', 'the session names no audio sources yet; inspect the session');
        await sources.reload();
        const tl = s.musical.timeline;
        const startTick = ticks?.startTick ?? 0;
        for (const [i, uid] of fileUids.entries()) {
          const src = sources.items.find((x) => x.id === uid);
          requireCondition(src, 'unverified_command', `bounced source ${uid} is not in the session's audio; inspect the session`);
          await src.reload({ flatvalue: true, children: false, commands: false });
          const seconds = (src.length.value ?? 0) / 1e9;
          const trackName = newTrack.name ? (fileUids.length > 1 ? `${newTrack.name} ${i + 1}` : newTrack.name) : `${chans[i]?.name.value ?? 'Bounce'} Audio`;
          const made = await s.newTrack({ name: trackName, trackType: 'audio', stemFormat: src.stemFormat.value || 'stereo' });
          await s.tracks.reload();
          const t = s.tracks.items.find((x) => x.id === made?.id) ?? s.tracks.items.find((x) => x.name.value === trackName && !before.has(x.id));
          requireCondition(t, 'unverified_command', `the new track ${trackName} did not appear; inspect the session`);
          const stopTick = tl.tickAtSeconds(tl.seconds(startTick) + seconds);
          await s.insertClip({ trackUid: t.id, sourceUid: uid, startTick, stopTick, clipType: 'audio' });
          const pl = s.playlistFor(t); if (pl) await pl.clips.reload();
          const clip = pl?.clips.items.find((c) => c.start.value === startTick);
          requireCondition(clip, 'unverified_command', `no clip appeared on ${trackName} at the bounce start; inspect the session`);
          placed.push({ track: t.name.value, uid: t.id, from: fmt(s.musical.timeline.barBeat(startTick)), seconds: Math.round(seconds * 10) / 10 });
        }
      }
      const expected = ticks ? Math.round((s.musical.timeline.seconds(ticks.stopTick) - s.musical.timeline.seconds(ticks.startTick)) * 10) / 10 : null;
      const lengthOk = expected === null || rendered.every((r) => r.seconds === undefined || Math.abs(r.seconds - expected) <= Math.max(1, expected * 0.1));
      requireCondition(lengthOk, 'unverified_write', `the bounce rendered ${rendered.map((r) => `${r.name ?? r.uid}: ${r.seconds} s`).join(', ')} but ${expected} s from ${fmt(range.from)} to ${fmt(range.to)} was asked; inspect the session`);
      return { status: 'applied', ...(loop ?? {}), channels: chans.map((c) => c.name.value), ...(range ? { range: `${fmt(range.from)} to ${fmt(range.to)}`, expectedSeconds: expected } : { range: 'whole session' }), ...(name ? { name } : {}), render: done.state, files: rendered, newTracks: [...added, ...placed.map((p) => p.track)], ...(placed.length ? { placed } : {}), verification: rendered.length ? 'render_terminal_and_source_read' : done.verification };
    },

    async export(range, name) {
      const s = await writable();
      const ticks = range ? rangeOf(s, range) : undefined;
      const tl = s.musical.timeline;
      const loopBefore = await loopSnapshot(s.transport);
      const { render, file } = await s.exportMain({ ...(name ? { name } : {}), ...(ticks ? { range: ticks } : {}) });
      const done = await finish(render);
      const loop = await restoreLoop(s.transport, loopBefore);
      // What LUNA wrote, not what was asked: an export can be MP3 data under a .wav name when LUNA's
      // export settings say so, and a range can be ignored. Say so rather than report the chorus exported.
      const info = await inspectAudioFile(file);
      const expected = ticks ? Math.round((tl.seconds(ticks.stopTick) - tl.seconds(ticks.startTick)) * 10) / 10 : null;
      const base = { ...(loop ?? {}), ...(range ? { range: `${fmt(range.from)} to ${fmt(range.to)}` } : { range: 'whole session' }), ...(name ? { name } : {}), file: file ?? null, render: done.state, ...(info ? { onDisk: info } : {}), ...(expected !== null ? { expectedSeconds: expected } : {}) };
      if (info?.inspected) {
        const wav = /WAVE|AIFF|AIFC|CAF/i.test(info.type ?? '');
        const lengthOk = expected === null || info.seconds === null || Math.abs(info.seconds - expected) <= Math.max(1, expected * 0.1);
        requireCondition(wav && lengthOk, 'unverified_write', `LUNA wrote ${file}: ${info.type ?? 'unknown type'} (${info.codec ?? '?'}), ${info.seconds ?? '?'} s${expected !== null ? `, but ${expected} s of audio from ${fmt(range.from)} to ${fmt(range.to)} was asked` : ''}${!wav ? '; LUNA\'s export format is set to something other than WAV: change it in LUNA\'s export settings' : ''}${name ? `. The name ${JSON.stringify(name)} was not used: LUNA names export files itself and the step takes no path` : ''}. The file is there, but it is not the export that was asked for`);
        return { status: 'applied', ...base, verification: 'file_inspected' };
      }
      if (name && file && !file.includes(name)) base.note = `LUNA named the file itself; "${name}" was not used`;
      return { status: 'applied', ...base, verification: info ? `${done.verification} (file present, not inspected)` : done.verification };
    },

    async import(path, trackQuery) {
      const s = await writable();
      await channels(s);
      const t = trackQuery ? findTrack(s, trackQuery) : null;
      const lane = t ? s.playlistFor(t) : null;
      if (lane) await lane.clips.reload();
      const beforeClips = new Set(lane ? lane.clips.items.map((c) => c.id) : []);
      const beforeTracks = new Set(s.tracks.items.map((x) => x.id));
      let timedOut = false;
      try { await s.importFile(path, t?.id); } catch (e) { if (!isTimeout(e)) throw e; timedOut = true; }
      const { found, waitedMs } = await appears(async () => {
        await s.tracks.reload();
        const newTracks = s.tracks.items.filter((x) => !beforeTracks.has(x.id)).map((x) => x.name.value);
        let newClips = [];
        if (lane) { await lane.clips.reload(); newClips = lane.clips.items.filter((c) => !beforeClips.has(c.id)).map((c) => c.name.value); }
        return newTracks.length || newClips.length ? { newTracks, newClips } : null;
      });
      requireCondition(found, 'unverified_command', `nothing new appeared within ${Math.round(waitedMs / 1000)} s of importing ${path}${timedOut ? ' (LUNA did not answer the import either)' : ''}; inspect the session`);
      return { status: 'applied', path, ...(t ? { track: t.name.value } : {}), ...found, ...(waitedMs > 1000 ? { appearedAfterMs: waitedMs } : {}), verification: 'independent_readback' };
    },

    async newPlaylist(trackQuery, duplicate) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery);
      const before = t.playlistUid.value;
      await s.newPlaylists([t.id], { duplicate });
      await t.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(t.playlistUid.value && t.playlistUid.value !== before, 'unverified_command', `${t.name.value} still shows its previous playlist; inspect the session`);
      const pl = s.playlistFor(t);
      if (pl) await pl.reload({ flatvalue: true, children: false, commands: false });
      return { status: 'applied', track: t.name.value, playlist: pl?.name.value ?? null, version: pl?.version.value ?? null, duplicate, verification: 'independent_readback' };
    },

    async setPlaylist(trackQuery, version) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery);
      const current = s.playlistFor(t);
      if (current) await current.reload({ flatvalue: true, children: false, commands: false });
      if (current?.version.value === version) return { status: 'already', track: t.name.value, version };
      await s.setPlaylist(t.id, version);
      await t.reload({ flatvalue: true, children: false, commands: false });
      const pl = s.playlistFor(t);
      if (pl) await pl.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(pl && pl.version.value === version, 'unverified_write', `${t.name.value} shows playlist version ${pl?.version.value ?? 'none'} after choosing ${version}`);
      return { status: 'applied', track: t.name.value, playlist: pl.name.value, version, verification: 'independent_readback' };
    },

    async trackPreset(trackQuery, presetName) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery);
      const row = await trackPreset(presetName);
      let timedOut = false;
      try { await t.loadPreset(row); } catch (e) { if (!isTimeout(e)) throw e; timedOut = true; }
      const { found, waitedMs } = await appears(async () => { await t.reload({ flatvalue: true, children: false, commands: false }); return t.presetUid.value === row.uid || folded(t.presetName.value) === folded(row.name) ? true : null; });
      requireCondition(found, 'unverified_write', `${t.name.value} shows preset ${JSON.stringify(t.presetName.value)} ${Math.round(waitedMs / 1000)} s after loading ${row.name}${timedOut ? ' (LUNA did not answer the command either)' : ''}`);
      return { status: 'applied', track: t.name.value, preset: row.name, ...(timedOut ? { note: `LUNA answered late; the preset showed after ${Math.round(waitedMs / 100) / 10} s` } : {}), verification: 'independent_readback' };
    },

    async newTrackFromPreset(presetName, name) {
      const s = await writable();
      await channels(s);
      const row = await trackPreset(presetName);
      const before = new Set(s.tracks.items.map((x) => x.id));
      let made = null; let timedOut = false;
      try { made = await s.newTrackFromPreset(row, name ? { name } : undefined); } catch (e) { if (!isTimeout(e)) throw e; timedOut = true; }
      // Loading a preset's instrument can take longer than LUNA's reply window; the track still appears.
      const { found: fresh, waitedMs } = await appears(async () => { await s.tracks.reload(); const f = s.tracks.items.filter((x) => !before.has(x.id)); return f.length ? f : null; });
      requireCondition(fresh, 'unverified_command', `no track appeared within ${Math.round(waitedMs / 1000)} s of loading the preset ${row.name}${timedOut ? ' (LUNA did not answer the command either)' : ''}; inspect the session`);
      for (const x of fresh) await x.reload({ flatvalue: true, children: false, commands: false });
      return { status: 'applied', preset: row.name, tracks: fresh.map((x) => ({ name: x.name.value, uid: x.id })), ...(timedOut ? { note: `LUNA answered late; the track appeared after ${Math.round(waitedMs / 100) / 10} s` } : {}), verification: 'independent_readback', ...(Array.isArray(made) && made.length !== fresh.length ? { note: `LUNA replied with ${made.length} tracks; ${fresh.length} appeared` } : {}) };
    },

    async unroute(trackQuery, busQuery) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery);
      await t.outputs.load();
      const out = t.outputs.byId('main');
      requireCondition(out, 'unknown_output', `${t.name.value} has no main output`);
      await out.reload({ levels: 3, flatvalue: true, commands: false });
      const dests = out.destinations.value || [];
      if (busQuery) {
        const bus = findBus(s, busQuery);
        const d = dests.find((x) => x.busUid === bus.id);
        if (!d) return { status: 'already', track: t.name.value, bus: bus.name.value, note: 'was not routed there' };
        await out.unassign(d);
        await out.reload({ levels: 3, flatvalue: true, commands: false });
        requireCondition(!(out.destinations.value || []).some((x) => x.busUid === bus.id), 'unverified_write', `${t.name.value} still routes to ${bus.name.value}`);
        return { status: 'applied', track: t.name.value, removed: bus.name.value, remaining: (out.destinations.value || []).length, verification: 'independent_readback' };
      }
      if (!dests.length) return { status: 'already', track: t.name.value, note: 'had no destinations' };
      await out.unassign();
      await out.reload({ levels: 3, flatvalue: true, commands: false });
      requireCondition(!(out.destinations.value || []).length, 'unverified_write', `${t.name.value} still has ${out.destinations.value.length} destinations`);
      return { status: 'applied', track: t.name.value, removed: dests.length, verification: 'independent_readback' };
    },

    async automationMode(query, mode) {
      const s = await writable();
      await channels(s);
      const ch = findChannel(s, query);
      await ch.reload({ flatvalue: true, children: false, commands: false });
      const before = ch.automationMode.value;
      if (before === mode) return { status: 'already', channel: ch.name.value, mode };
      requireCondition(typeof ch.setAutomationMode === 'function', 'unsupported', `${ch.name.value} is a bus; the SDK sets automation mode on tracks only`);
      await ch.setAutomationMode(mode);
      await ch.reload({ flatvalue: true, children: false, commands: false });
      requireCondition(ch.automationMode.value === mode, 'unverified_write', `${ch.name.value} automation reads ${ch.automationMode.value} after setting ${mode}`);
      return { status: 'applied', channel: ch.name.value, before, mode, verification: 'independent_readback' };
    },

    async unsend(trackQuery, busQuery) {
      const s = await writable();
      await channels(s);
      const t = findTrack(s, trackQuery); const bus = findBus(s, busQuery);
      await t.outputs.load();
      const sends = t.outputs.items.filter((o) => /^send_\d+$/.test(o.id));
      for (const o of sends) await o.reload({ levels: 3, flatvalue: true, commands: false });
      const send = sends.find((o) => (o.destinations.value || []).some((d) => d.busUid === bus.id));
      if (!send) return { status: 'already', track: t.name.value, bus: bus.name.value, note: 'no send went there' };
      await send.unassign();
      await send.reload({ levels: 3, flatvalue: true, commands: false });
      requireCondition(!(send.destinations.value || []).length, 'unverified_write', `${send.id} on ${t.name.value} still has a destination`);
      return { status: 'applied', track: t.name.value, bus: bus.name.value, send: send.id, verification: 'independent_readback' };
    },

    /** Swap the plug-in in a slot for another, keeping the slot position; verified by the slot's plug-in id. */
    async replacePlugin(receipt, plugin) {
      const s = await writable();
      await channels(s);
      const t = channelForPlugin(s, receipt);
      await t.loadStrip();
      const slot = t.effects.byId(receipt.slotId);
      requireCondition(slot && slot.pluginId.value === receipt.pluginId, 'stale_plugin', 'The plug-in moved; rediscover it');
      if (plugin.id === receipt.pluginId) return { status: 'already', track: t.name.value, plugin: plugin.name };
      await slot.setPlugin(plugin.id);
      await slot.waitForPlugin(15000, plugin.id);
      // The id changes first and the name a moment later; the Track Sheet names slots, so wait for both.
      const { found } = await appears(async () => { await slot.reload({ flatvalue: true, children: false, commands: false }); return slot.pluginId.value === plugin.id && (!slot.pluginName.value || folded(slot.pluginName.value) === folded(plugin.name)) ? true : null; }, 5000);
      requireCondition(slot.pluginId.value === plugin.id, 'unverified_write', `the slot reads ${slot.pluginName.value ?? slot.pluginId.value} after loading ${plugin.name}`);
      requireCondition(found, 'unverified_write', `the slot holds ${plugin.id} but still names it ${JSON.stringify(slot.pluginName.value)} after 5 s; the Track Sheet would mislead. Inspect the session`);
      requireCondition(!slot.pluginError.value && !slot.pluginLicenseError.value, 'plugin_unavailable', `${plugin.name} loaded with an error: ${slot.pluginError.value || slot.pluginLicenseError.value}`);
      return { status: 'applied', track: t.name.value, slot: slot.id, replaced: receipt.pluginName, plugin: plugin.name, pluginId: plugin.id, verification: 'independent_readback' };
    },

    /** Step a plug-in's preset forward or back; verified by the preset name changing. */
    async stepPreset(receipt, direction) {
      const s = await writable();
      await channels(s);
      const t = channelForPlugin(s, receipt);
      await t.loadStrip();
      const slot = t.effects.byId(receipt.slotId);
      requireCondition(slot && slot.pluginId.value === receipt.pluginId, 'stale_plugin', 'The plug-in moved; rediscover it');
      await slot.reload({ flatvalue: true, children: false, commands: false });
      const before = slot.presetName.value ?? null;
      if (direction === 'next') await slot.nextPreset(); else await slot.previousPreset();
      await new Promise((r) => setTimeout(r, 150));
      await slot.reload({ flatvalue: true, children: false, commands: false });
      const after = slot.presetName.value ?? null;
      requireCondition(after && after !== before, 'unverified_write', `${receipt.pluginName} still shows preset ${JSON.stringify(after)} after stepping ${direction}`);
      return { status: 'applied', track: t.name.value, plugin: receipt.pluginName, before, preset: after, verification: 'independent_readback' };
    },

    /**
     * Tracks fed by an instrument's extra (aux) outputs, as LUNA's Create Multi-Output Tracks makes
     * them. Outputs already feeding a multi-output track are reported, not duplicated. Every new
     * track is read back: it must be a multi_output track whose input is the expected output node,
     * otherwise all tracks this step made are deleted again (a misconnected track listens to a
     * hardware input).
     */
    async multiOut(trackQuery, outputs, names = []) {
      const s = await writable();
      await channels(s);
      const src = findTrack(s, trackQuery);
      const c = await client();
      const base = s.path ?? `/sessions/${s.id}`;
      const props = async (uid, propfilter) => (await c.raw.get(`${base}/tracks/${uid}`, { children: false, commands: false, flatvalue: true, ...(propfilter ? { propfilter } : {}) }))?.properties ?? {};
      const chans = (await props(src.id, 'multi_outputs')).multi_outputs?.channels ?? [];
      requireCondition(chans.length, 'no_multi_outputs', `${src.name.value} has no extra outputs: its instrument offers only a main output (or it is not an instrument track)`);
      const wanted = outputs === 'all' ? chans.map((_, k) => k + 1) : outputs;
      for (const n of wanted) requireCondition(n >= 1 && n <= chans.length, 'unknown_output', `${src.name.value} has ${chans.length} extra outputs (1-${chans.length}); there is no output ${n}`);
      const feeding = new Map();
      for (const t of s.tracks.items.filter((x) => x.trackType.value === 'multi_output')) {
        const p = await props(t.id, 'input_node_uid');
        if (p.input_node_uid) feeding.set(p.input_node_uid, t.name.value);
      }
      const todo = []; const already = [];
      wanted.forEach((n, k) => {
        const ch = chans[n - 1];
        if (feeding.has(ch.node_uid)) already.push({ output: n, track: feeding.get(ch.node_uid) });
        else todo.push({ n, ch, name: names[k] });
      });
      if (!todo.length) return { status: 'already', source: src.name.value, already };
      const before = new Set(s.tracks.items.map((x) => x.id));
      await c.raw.post(`${base}/new_track`, todo.map(({ n, ch, name }) => ({
        session_uid: s.id, name: name ?? `${src.name.value} Out ${n}`, track_type: 'multi_output',
        stem_format: ch.stem_format ?? 'stereo', src_multi_output: src.id, multi_output_index: ch.multi_output_index, make_name_unique: true,
      })));
      const { found: fresh, waitedMs } = await appears(async () => { await s.tracks.reload(); const f = s.tracks.items.filter((x) => !before.has(x.id)); return f.length >= todo.length ? f : null; }, 10000);
      const made = fresh ?? s.tracks.items.filter((x) => !before.has(x.id));
      const reads = await Promise.all(made.map(async (t) => ({ t, p: await props(t.id, 'name,track_type,input_node_uid,input_desc,render_domain_type') })));
      const byNode = new Map(todo.map((x) => [x.ch.node_uid, x]));
      const good = reads.filter(({ p }) => p.track_type === 'multi_output' && byNode.has(p.input_node_uid));
      if (!fresh || good.length !== todo.length || good.length !== made.length) {
        if (made.length) await s.deleteTracks(made.map((x) => x.id)).catch(() => {});
        await s.tracks.reload();
        const left = s.tracks.items.filter((x) => made.some((m) => m.id === x.id)).map((x) => x.name.value);
        throw new ActionError('unverified_write', `LUNA made ${made.length} of ${todo.length} tracks within ${Math.round(waitedMs / 1000)} s and ${made.length - good.length} were not connected to ${src.name.value}'s outputs; ${left.length ? `could not delete ${left.join(', ')}: delete them by hand` : 'all of them were deleted again'}`, left.length ? 'unknown' : 'none');
      }
      const tracks = good
        .map(({ t, p }) => ({ output: byNode.get(p.input_node_uid).n, label: p.input_desc?.name ?? null, track: p.name ?? t.name.value, uid: t.id }))
        .sort((a, b) => a.output - b.output);
      return {
        status: 'applied', source: src.name.value, tracks, ...(already.length ? { already } : {}),
        note: 'These tracks carry whatever the instrument sends to those outputs. The instrument routes its own channels: Superior Drummer 3, for one, sends everything to its main output until its mixer assigns channels to other outputs, and until then these tracks are silent.',
        verification: 'independent_readback',
      };
    },

    /** A folder track: an aux bus with a folder mode, optionally with tracks moved in (routing kept). */
    async newFolder(name, mode = 'container', members = []) {
      requireCondition(['container', 'summing'].includes(mode), 'invalid_value', `folder mode must be container or summing, not ${JSON.stringify(mode)}`);
      const s = await writable();
      await channels(s);
      const c = await client();
      const before = new Set(s.buses.items.map((b) => b.id));
      const made = await s.newBus({ name, stemFormat: 'stereo' });
      await s.buses.reload();
      const bus = s.buses.items.find((b) => b.id === made?.id) ?? s.buses.items.find((b) => !before.has(b.id));
      requireCondition(bus, 'unverified_command', `no bus appeared for folder ${JSON.stringify(name)}; inspect the session`);
      await c.raw.post(`${s.path}/buses/set_folder_mode`, { session_uid: s.id, bus_uid: bus.id, folder_mode: mode });
      const { found } = await appears(async () => { await bus.reload({ flatvalue: true, children: false, commands: false }); return bus.folderMode.value === mode ? true : null; }, 5000);
      requireCondition(found, 'unverified_write', `${bus.name.value} reads folder mode ${JSON.stringify(bus.folderMode.value)} after setting ${mode}; inspect the session`);
      const folder = { status: 'applied', folder: bus.name.value, uid: bus.id, mode, verification: 'independent_readback' };
      if (!members.length) return folder;
      const moved = await this.moveToFolder(bus.id, members);
      return { ...folder, moved: moved.moved, ...(moved.restored?.length ? { restored: moved.restored } : {}), ...(moved.already?.length ? { already: moved.already } : {}) };
    },

    /**
     * Move tracks or buses into a folder (or back to the root with folder null) in one LUNA command.
     * Every output's destinations are recorded first and put back after the move, except the main
     * output of something moved into a summing folder, which LUNA sends through that folder on purpose.
     */
    async moveToFolder(folderQuery, memberQueries) {
      const s = await writable();
      await channels(s);
      const c = await client();
      let folder = null;
      if (folderQuery !== null && folderQuery !== undefined) {
        folder = findBus(s, folderQuery);
        await folder.reload({ flatvalue: true, children: false, commands: false });
        requireCondition(folder.folderMode.value && folder.folderMode.value !== 'none', 'not_a_folder', `${folder.name.value} is a bus, not a folder track; make one with new-folder`);
      }
      const members = memberQueries.map((q) => findChannel(s, q));
      requireCondition(new Set(members.map((m) => m.id)).size === members.length, 'invalid_value', 'a track is listed twice');
      requireCondition(!folder || !members.some((m) => m.id === folder.id), 'invalid_value', 'a folder cannot go inside itself');
      const snapshot = new Map();
      for (const m of members) {
        await m.reload({ flatvalue: true, children: false, commands: false });
        await m.outputs.load();
        const outs = {};
        for (const o of m.outputs.items) {
          await o.reload({ levels: 3, flatvalue: true, commands: false });
          outs[o.id] = (o.destinations.value || []).map((d) => d.busUid).filter(Boolean);
        }
        snapshot.set(m.id, { folder: m.folderUid.value ?? null, outs });
      }
      const target = folder ? folder.id : null;
      const toMove = members.filter((m) => (snapshot.get(m.id).folder ?? null) !== target);
      const already = members.filter((m) => !toMove.includes(m)).map((m) => m.name.value);
      if (!toMove.length) return { status: 'already', folder: folder ? folder.name.value : 'root', already };
      const kind = (m) => (s.tracks.items.some((t) => t.id === m.id) ? 'tracks' : 'buses');
      // One command per kind: LUNA takes tracks and buses through their own collections.
      for (const k of ['tracks', 'buses']) {
        const ids = toMove.filter((m) => kind(m) === k).map((m) => m.id);
        if (ids.length) await c.raw.post(`${s.path}/${k}/move_to_folder`, { session_uid: s.id, folder_uid: target ?? '', after_uids: ids });
      }
      const { found } = await appears(async () => {
        for (const m of toMove) await m.reload({ flatvalue: true, children: false, commands: false });
        return toMove.every((m) => (m.folderUid.value ?? null) === target) ? true : null;
      }, 5000);
      requireCondition(found, 'unverified_write', `${toMove.filter((m) => (m.folderUid.value ?? null) !== target).map((m) => m.name.value).join(', ')} did not land in ${folder ? folder.name.value : 'the root'}; inspect the session`);
      const summing = folder && folder.folderMode.value === 'summing';
      const restored = []; const failed = [];
      for (const m of toMove) {
        const before = snapshot.get(m.id).outs;
        await m.outputs.load();
        for (const o of m.outputs.items) {
          if (summing && o.id === 'main') continue;
          const want = before[o.id] ?? [];
          await o.reload({ levels: 3, flatvalue: true, commands: false });
          const now = (o.destinations.value || []).map((d) => d.busUid).filter(Boolean);
          if (now.length === want.length && now.every((b, i) => b === want[i])) continue;
          try {
            if (!want.length) await o.unassign();
            else { await o.retarget(want[0]); for (const b of want.slice(1)) await o.assign(b); }
            await o.reload({ levels: 3, flatvalue: true, commands: false });
            const after = (o.destinations.value || []).map((d) => d.busUid).filter(Boolean);
            if (after.length === want.length && after.every((b, i) => b === want[i])) restored.push(`${m.name.value} ${o.id}`);
            else failed.push(`${m.name.value} ${o.id}`);
          } catch { failed.push(`${m.name.value} ${o.id}`); }
        }
      }
      requireCondition(!failed.length, 'unverified_write', `moved, but could not put back the routing of ${failed.join(', ')}; LUNA rerouted them on the move. Re-route them (route / send steps) or undo`);
      return {
        status: 'applied', folder: folder ? folder.name.value : 'root', moved: toMove.map((m) => m.name.value),
        ...(already.length ? { already } : {}), ...(restored.length ? { restored, note: 'LUNA rerouted these on the move; their routing was put back as it was' } : {}),
        ...(summing ? { note: 'these now play through the summing folder' } : {}), verification: 'independent_readback',
      };
    },

    async newSession(name) {
      const c = await client();
      await c.sessions.ready();
      const open = c.sessions.current();
      const closing = open ? open.name.value : null;
      const made = await c.sessions.create({ name, timeoutMs: 30000 });
      await made.ready();
      await c.sessions.ready();
      const now = c.sessions.current();
      requireCondition(now && now.id === made.id, 'unverified_command', `the focused session is ${JSON.stringify(now?.name.value)} after creating ${name}; inspect LUNA`);
      return { status: 'applied', session: made.name.value, uid: made.id, ...(made.name.value !== name ? { nameAdjusted: true } : {}), ...(closing ? { closed: closing } : {}), verification: 'independent_readback' };
    },

    async closeSession() {
      const s = await session();
      const name = s.name.value; const uid = s.id;
      const c = await client();
      await c.sessions.close(uid);
      await c.sessions.ready();
      await c.sessions.items.reload();
      requireCondition(!c.sessions.items.items.some((x) => x.id === uid), 'unverified_command', `${name} is still open; inspect LUNA`);
      return { status: 'applied', closed: name, verification: 'independent_readback' };
    },
  };
}

const RUN = {
  save: (p, d) => d.save(p.label),
  bounce: (p, d) => d.bounce(p.channels, p.range, p.name, p.newTrack),
  export: (p, d) => d.export(p.range, p.name),
  import: (p, d) => d.import(p.path, p.track),
  'new-playlist': (p, d) => d.newPlaylist(p.track, p.duplicate),
  playlist: (p, d) => d.setPlaylist(p.track, p.version),
  // A plug-in's own preset, through the verified plug-in handle (src/script/luna/api.js).
  preset: async (p, d) => { const handle = await pluginFor(p, d); const after = await handle.preset(p.preset); const r = after.toJSON ? after.toJSON() : after; return { status: 'applied', track: r.trackName, plugin: r.pluginName, preset: r.presetName, presetUid: r.presetUid, verification: 'independent_readback' }; },
  'track-preset': (p, d) => d.trackPreset(p.track, p.preset),
  'new-track-from-preset': (p, d) => d.newTrackFromPreset(p.preset, p.name),
  unroute: (p, d) => d.unroute(p.track, p.bus),
  'automation-mode': (p, d) => d.automationMode(p.channel, p.mode),
  reset: async (p, d) => { const r = await d.resetControl(p.path); return { status: r?.before && r?.after && r.before.display === r.after.display ? 'already' : 'applied', path: r?.path ?? p.path, before: r?.before?.display ?? null, after: r?.after?.display ?? null, verification: 'independent_readback' }; },
  unsend: (p, d) => d.unsend(p.track, p.bus),
  replace: async (p, d) => { const handle = await d.plugin(await d.resolveTrack(p.track), p.plugin); const plugin = await d.resolvePlugin(p.replacement); return d.replacePlugin(handle.toJSON ? handle.toJSON() : handle, plugin); },
  'next-preset': async (p, d) => { const handle = await pluginFor(p, d); return d.stepPreset(handle.toJSON ? handle.toJSON() : handle, 'next'); },
  'previous-preset': async (p, d) => { const handle = await pluginFor(p, d); return d.stepPreset(handle.toJSON ? handle.toJSON() : handle, 'previous'); },
  'find-plugin': findPlugin,
  presets: listPresets,
  'multi-out': (p, d) => d.multiOut(p.track, p.outputs, p.names),
  'new-folder': (p, d) => d.newFolder(p.name, p.mode, p.members),
  'move-to-folder': (p, d) => d.moveToFolder(p.folder, p.members),
  'new-session': (p, d) => d.newSession(p.name),
  'close-session': (p, d) => d.closeSession(),
};
const STRUCTURAL = new Set(['multi-out', 'new-folder', 'move-to-folder', 'bounce', 'import', 'new-track-from-preset', 'track-preset', 'new-session', 'close-session', 'new-playlist', 'playlist', 'replace']);
export const PROJECT_STEPS = Object.fromEntries(Object.entries(GRAMMAR).map(([verb, g]) => [verb, { usage: g.usage, parse: g.parse.bind(g), run: RUN[verb], ...(STRUCTURAL.has(verb) ? { structural: true } : {}) }]));
registerSteps(PROJECT_STEPS);
