// Exercise the same tools and script bindings a client uses with an in-memory LUNA session.
import test from 'node:test';
import assert from 'node:assert/strict';
import { Luna } from '../src/sdk.js';
import { createLunaDevice } from '../src/devices/luna.js';
import { Studio } from '../src/devices/studio.js';
import { callTool } from '../src/local/tools.js';
import { ScriptRunner } from '../src/script/run.js';

test('list the session, change a track, read it back and undo through the public tools', async (t) => {
  const engine = new Luna.MockEngine();
  engine.addSession('s1', { name: 'Demo', tracks: ['Vocal', 'Keys'], focused: true });
  const luna = createLunaDevice({ openPort: async () => engine.port(), idleMs: 10 });
  const studio = new Studio({ devices: [luna] });
  studio.scripts = new ScriptRunner({ studio, lunaGraceMs: 200 });
  t.after(async () => {
    studio.scripts.close();
    await luna.close();
  });
  const call = async (name, args) => {
    const reply = await callTool(studio, name, args, 'test');
    assert.equal(reply.isError, false, JSON.stringify(reply.structuredContent));
    return reply.structuredContent;
  };
  const sheet = await call('studio_sheet', {});
  assert.match(JSON.stringify(sheet.result), /Vocal/i);
  const mutePath = '/sessions/s1/tracks/Vocal/outputs/main/controls/mute';
  const before = engine.value(mutePath, 'normalized_value');
  assert.equal(before, 0);
  const step = await call('studio_steps', { steps: ['set luna/vocal/mute on'] });
  assert.equal(step.result.complete, true);
  assert.equal(engine.value(mutePath, 'normalized_value'), 1);
  const run = await call('studio_run', { source: 'return (await context.session()).uid;' });
  assert.equal(run.result, 's1');
  const restored = await call('undo', { steps: 1 });
  assert.equal(restored.undone[0].complete, true);
  assert.equal(engine.value(mutePath, 'normalized_value'), before);
});
