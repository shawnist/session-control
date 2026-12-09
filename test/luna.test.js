// LUNA as a device, against the SDK's own MockEngine (the model the LUNA builder SDK tests
// with): the focused session's tracks and buses as parts, controls from the channel and its
// outputs and sends, inserts, record arm as a switch, the approved write scope and undo.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Luna } from '../src/sdk.js';
import { createLunaDevice, isLunaWritable } from '../src/devices/luna.js';
import { Studio } from '../src/devices/studio.js';

function rig({ readOnly = false } = {}) {
  const engine = new Luna.MockEngine();
  engine.addSession('s1', { name: 'Song', tracks: ['Vocal', 'Guitar'], focused: true });
  engine.addBus('s1', 'b1', { name: 'Reverb' });
  // A plug-in on Vocal's first insert, with one live parameter and one left behind by an
  // earlier plug-in (initialized: null), which must not show.
  const slot = '/sessions/s1/tracks/Vocal/effects/effect_0';
  engine.setValue(slot, 'plugin_id', 'uaudio_1176');
  engine.setValue(slot, 'plugin_name', '1176 Classic');
  engine.addNode(`${slot}/controls/input`, { properties: { name: 'Input', normalized_value: 0.5, string_value: '5.0', initialized: true } });
  engine.addNode(`${slot}/controls/ghost`, { properties: { name: 'Ghost', normalized_value: 0, string_value: '0', initialized: null } });
  const luna = createLunaDevice({ openPort: async () => { const p = engine.port(); await p.open?.(); return p; }, idleMs: 5, readOnly });
  return { engine, luna, studio: new Studio({ devices: [luna] }) };
}

test('LUNA: session, tracks and buses by name, controls, sends, inserts, record arm', async () => {
  const { studio, luna } = rig();
  const dev = await studio.browse({ path: 'luna' });
  assert.equal(dev.session.name, 'Song');
  const paths = dev.parts.map((p) => p.path);
  for (const p of ['luna/vocal', 'luna/guitar', 'luna/reverb']) assert.ok(paths.includes(p), p);

  const vocal = await studio.browse({ path: 'luna/vocal' });
  assert.equal(vocal.state.record_enabled, false);
  assert.equal(vocal.state.track_type, 'audio');
  assert.ok('has_preamp' in vocal.state);
  const byPath = Object.fromEntries(vocal.controls.map((c) => [c.path.split('/').pop(), c]));
  for (const id of ['solo', 'gain', 'pan', 'mute', 'send-1-gain', 'send-8-gain', 'record-arm']) assert.ok(byPath[id], id);
  assert.equal(byPath.gain.display, '0.0');
  assert.equal(byPath['record-arm'].display, 'Off');
  assert.deepEqual(byPath['record-arm'].methods, ['setTo', 'toggle']);
  assert.equal(byPath['gain-trim'].writable, false); // trims are outside the approved scope
  assert.deepEqual(vocal.effects.map((e) => e.path), ['luna/vocal/1176-classic']); // empty slots hidden

  const fx = await studio.browse({ path: 'luna/vocal/1176-classic' });
  assert.deepEqual(fx.controls.map((c) => c.name), ['Input']); // the ghost parameter is left out
  await luna.close();
});

test('LUNA pan by display value: "L30" homes in and reads back as LUNA shows it', async () => {
  const { studio, luna } = rig();
  const before = await studio.call({ path: 'luna/vocal/pan', method: 'read' });
  assert.equal(before.display, 'C');
  const p = await studio.call({ path: 'luna/vocal/pan', method: 'setTo', args: { value: 'L30' } });
  assert.equal(p.reached, true);
  assert.equal(p.after.display, 'L30');
  const r = await studio.call({ path: 'luna/vocal/pan', method: 'setTo', args: { value: '15% right' } });
  assert.equal(r.after.display, 'R15');
  await luna.close();
});

test('LUNA writes: gain, record arm and a plug-in parameter, touch-bracketed, then undo', async () => {
  const { studio, engine, luna } = rig();
  const g = await studio.call({ path: 'luna/vocal/gain', method: 'nudge', args: { by: -3 } });
  assert.equal(g.before.display, '0.0');
  assert.ok(Math.abs(Number(g.after.display) + 3) <= 0.05, g.after.display);
  assert.ok(engine.touches.some((t) => t.startsWith('/sessions/s1/tracks/Vocal/outputs/main/controls/gain:on')), 'gain write was touch-bracketed (one LUNA undo step)');

  const arm = await studio.call({ path: 'luna/vocal/record-arm', method: 'toggle' });
  assert.deepEqual([arm.before.display, arm.after.display], ['Off', 'On']);
  assert.equal(engine.value('/sessions/s1/tracks/Vocal', 'record_enabled'), true);
  assert.equal((await studio.browse({ path: 'luna/vocal' })).state.record_enabled, true);

  const s = await studio.call({ path: 'luna/reverb/send-1-gain', method: 'read' });
  assert.equal(s.writable, true);

  const u = await studio.undo({ steps: 2 });
  assert.equal(u.remaining, 0);
  assert.ok(u.undone.every((x) => x.complete));
  assert.equal(engine.value('/sessions/s1/tracks/Vocal', 'record_enabled'), false);
  assert.equal(engine.value('/sessions/s1/tracks/Vocal/outputs/main/controls/gain', 'string_value'), '0.0');
  await luna.close();
});

test('LUNA gate: only the approved scope; read-only mode refuses everything', async () => {
  const S = '/sessions/s1';
  for (const ok of [`${S}/tracks/t/controls/solo`, `${S}/tracks/t/outputs/main/controls/gain`, `${S}/buses/b/outputs/send_3/controls/pan`,
    `${S}/tracks/t/effects/effect_0/controls/input`, `${S}/tracks/t/record_enabled`]) assert.equal(isLunaWritable(ok), true, ok);
  const { studio, engine, luna } = rig();
  for (const bad of [`${S}/tracks/t/controls/input_trim_mono`, `${S}/tracks/t/controls/latency_offset`, `${S}/tracks/t/outputs/main/controls/gain_trim`,
    `${S}/tracks/t/outputs/cue_0/controls/gain`, `${S}/playing`, `${S}/record`, `${S}/new_track`, `${S}/buses/b/record_enabled`,
    `${S}/tracks/t/name`, '/gui/main', '/preferences/x', `${S}/tracks/t/effects/effect_0/controls/x/../../../../record`]) {
    assert.equal(luna.gate.check(bad).allowed, false, bad);
  }
  await assert.rejects(studio.call({ path: 'luna/vocal/gain-trim', method: 'nudge', args: { by: 1 } }), { code: 'not_allowed' });
  await luna.close();

  const ro = rig({ readOnly: true });
  await assert.rejects(ro.studio.call({ path: 'luna/vocal/record-arm', method: 'toggle' }), { code: 'not_allowed' });
  assert.equal(ro.engine.value('/sessions/s1/tracks/Vocal', 'record_enabled'), false);
  await ro.luna.close();
});

test('LUNA with no session open is an empty device, not an error', async () => {
  const engine = new Luna.MockEngine();
  const luna = createLunaDevice({ openPort: async () => engine.port(), idleMs: 5 });
  const dev = await new Studio({ devices: [luna] }).browse({ path: 'luna' });
  assert.deepEqual(dev.parts, []);
  assert.equal(dev.session, null);
  await luna.close();
});

test('LUNA paths follow LUNA\'s labels; the engine id stays an alias; undo reports the same path', async () => {
  const { studio, engine, luna } = rig();
  // Real LUNA labels the main output's `gain` "Volume" and `gain_trim` "Volume Trim".
  engine.setValue('/sessions/s1/tracks/Vocal/outputs/main/controls/gain', 'name', 'Volume');
  engine.setValue('/sessions/s1/tracks/Vocal/outputs/main/controls/gain_trim', 'name', 'Volume Trim');
  engine.setValue('/sessions/s1/tracks/Vocal/outputs/send_0/controls/gain', 'name', 'Volume');
  const vocal = await studio.browse({ path: 'luna/vocal' });
  const paths = vocal.controls.map((c) => c.path);
  for (const p of ['luna/vocal/volume', 'luna/vocal/volume-trim', 'luna/vocal/send-1-volume']) assert.ok(paths.includes(p), p);
  assert.ok(!paths.includes('luna/vocal/gain'));

  const byAlias = await studio.call({ path: 'luna/vocal/gain', method: 'nudge', args: { by: -2 } });
  assert.equal(byAlias.path, 'luna/vocal/volume');
  assert.equal((await studio.call({ path: 'luna/vocal/send-1-gain', method: 'read' })).path, 'luna/vocal/send-1-volume');
  const u = await studio.undo();
  assert.equal(u.undone[0].label, 'nudge luna/vocal/volume');
  assert.equal(u.undone[0].restored[0].path, 'luna/vocal/volume');
  assert.equal(engine.value('/sessions/s1/tracks/Vocal/outputs/main/controls/gain', 'string_value'), '0.0');
  await luna.close();
});

// Real LUNA lists get_string_for_normalized_value on mixer controls but answers it with
// { error: 'uasrv.invalid_object' } as the reply's data (read live, 2026-11). The mock has no
// such command, so give the node one that answers the same way.
function lunaFormatterAnswersError(engine, path) {
  engine.nodes.get(path).commands.set('get_string_for_normalized_value', () => ({ error: 'uasrv.invalid_object' }));
}

test('LUNA fader by dB: written once as the dB itself, even though LUNA has no formatter for it', async () => {
  const { studio, engine, luna } = rig();
  const GAIN = '/sessions/s1/tracks/Vocal/outputs/main/controls/gain';
  const SEND = '/sessions/s1/tracks/Vocal/outputs/send_0/controls/gain';
  lunaFormatterAnswersError(engine, GAIN);
  lunaFormatterAnswersError(engine, SEND);

  const v = await studio.call({ path: 'luna/vocal/gain', method: 'setTo', args: { value: '-6.5 dB' } });
  assert.equal(v.reached, true);
  assert.equal(v.after.display, '-6.5');
  assert.equal(v.mapping, 'engine_real_value');
  assert.equal(v.writes, 1);
  assert.equal(engine.value(GAIN, 'real_value'), -6.5);
  assert.deepEqual(engine.touches.filter((t) => t.startsWith(`${GAIN}:`)), [`${GAIN}:on`, `${GAIN}:off`], 'one touch-bracketed write: one LUNA undo step');

  const n = await studio.call({ path: 'luna/vocal/gain', method: 'nudge', args: { by: '+2 dB' } });
  assert.deepEqual([n.before.display, n.after.display, n.reached], ['-6.5', '-4.5', true]);

  const bare = await studio.call({ path: 'luna/vocal/send-1-gain', method: 'setTo', args: { value: -12 } });
  assert.deepEqual([bare.after.display, bare.reached, bare.mapping], ['-12.0', true, 'engine_real_value']);

  await assert.rejects(studio.call({ path: 'luna/vocal/gain', method: 'setTo', args: { value: '40 %' } }), { code: 'invalid' });
  assert.equal(engine.value(GAIN, 'real_value'), -4.5);

  const u = await studio.undo({ steps: 3 });
  assert.ok(u.undone.every((x) => x.complete));
  assert.equal(engine.value(GAIN, 'string_value'), '0.0');
  await luna.close();
});

test('LUNA fader past its travel: the engine clamps, the old level is put back and the set fails', async () => {
  const { studio, engine, luna } = rig();
  const GAIN = '/sessions/s1/tracks/Vocal/outputs/main/controls/gain';
  lunaFormatterAnswersError(engine, GAIN);
  // As LUNA does (read live): past the top, real_value keeps what was written, while the fader's
  // position and display stop at +12.0.
  const write = engine.writeControl.bind(engine);
  engine.writeControl = (path, node, written, data, from) => {
    write(path, node, written, written === 'real_value' && path === GAIN ? Math.min(12, data) : data, from);
    if (written === 'real_value' && path === GAIN) node.properties.set('real_value', data);
  };
  await studio.call({ path: 'luna/vocal/gain', method: 'setTo', args: { value: '-3 dB' } });

  await assert.rejects(studio.call({ path: 'luna/vocal/gain', method: 'setTo', args: { value: '+20 dB' } }),
    (e) => e.code === 'invalid' && e.detail.reason === 'out_of_range' && e.detail.restored === true && /showed "12\.0"/.test(e.message));
  assert.equal(engine.value(GAIN, 'string_value'), '-3.0');
  await luna.close();
});

test('LUNA pan with LUNA\'s error-answering formatter falls back to the feedback search', async () => {
  const { studio, engine, luna } = rig();
  lunaFormatterAnswersError(engine, '/sessions/s1/tracks/Vocal/outputs/main/controls/pan');
  const p = await studio.call({ path: 'luna/vocal/pan', method: 'setTo', args: { value: 'L30' } });
  assert.equal(p.reached, true);
  assert.equal(p.after.display, 'L30');
  assert.equal(p.mapping, 'feedback_search');
  await luna.close();
});
