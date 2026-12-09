// These tool calls use a test studio. No client installation or open LUNA session is required.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TOOLS, callTool } from '../src/local/tools.js';
import { IssueReports } from '../src/local/reports.js';

function fakeStudio(answer = async () => ({ status: 'ok', ms: 3, result: { done: true }, logs: ['x'], preflight: { ms: 1 } })) {
  const calls = [];
  return { calls, op: async (op, params, ctx) => { calls.push({ op, params, ctx }); return answer(op, params); } };
}

test('lists only the LUNA tools, none for unrelated devices or services', () => {
  assert.deepEqual(TOOLS.map((t) => t.name), ['studio_steps', 'studio_sheet', 'studio_run', 'reference', 'undo', 'report_issue']);
  for (const t of TOOLS) {
    assert.doesNotMatch(t.description, /placement|benchmark/i, t.name);
    assert.equal(t.inputSchema.type, 'object');
  }
});

test('studio_steps runs the step list as the connector script and unwraps its result', async () => {
  const studio = fakeStudio();
  const r = await callTool(studio, 'studio_steps', { steps: ['set luna/vocal/mute on'], requestId: 'r1' });
  assert.equal(r.isError, false);
  assert.deepEqual(studio.calls[0].op, 'run');
  assert.equal(studio.calls[0].params.source, 'return await studio.steps(args.steps);');
  assert.deepEqual(studio.calls[0].params.args, { steps: ['set luna/vocal/mute on'] });
  assert.equal(studio.calls[0].params.requestId, 'r1');
  assert.deepEqual(r.structuredContent, { ok: true, result: { done: true }, ms: 3 });
});

test('studio_steps rejects bad input before anything runs', async () => {
  const studio = fakeStudio();
  for (const args of [{}, { steps: [] }, { steps: [''] }, { steps: ['play'], devices: ['unexpected-device'] }, { steps: ['play'], timeoutMs: 50 }]) {
    const r = await callTool(studio, 'studio_steps', args);
    assert.equal(r.isError, true, JSON.stringify(args));
    assert.equal(r.structuredContent.error.code, 'invalid');
  }
  assert.equal(studio.calls.length, 0);
});

test('studio_sheet reads LUNA only and takes no arguments', async () => {
  const studio = fakeStudio();
  assert.equal((await callTool(studio, 'studio_sheet', {})).isError, false);
  assert.match(studio.calls[0].params.source, /studio\.sheet\(\{ only: \["luna"\] \}\)/);
  assert.equal((await callTool(studio, 'studio_sheet', { view: 'other-view' })).isError, true);
});

test('studio_run runs a script, or looks something up with api, never both', async () => {
  const studio = fakeStudio(async (op) => (op === 'api' ? { results: [] } : { status: 'ok', result: 7 }));
  const run = await callTool(studio, 'studio_run', { source: 'return 7', why: 'test', args: { a: 1 } });
  assert.deepEqual(run.structuredContent, { ok: true, status: 'ok', result: 7 });
  assert.deepEqual(studio.calls[0].params.args, { a: 1 });
  const api = await callTool(studio, 'studio_run', { api: { search: 'loop' } });
  assert.deepEqual(api.structuredContent, { ok: true, results: [] });
  assert.equal(studio.calls[1].op, 'api');
  assert.equal((await callTool(studio, 'studio_run', { source: 'return 1', api: { search: 'x' } })).isError, true);
  assert.equal((await callTool(studio, 'studio_run', { source: 'return 1', placement: 'cloud' })).isError, true);
  assert.equal((await callTool(studio, 'studio_run', {})).isError, true);
});

test('a failure comes back as an error result with its code', async () => {
  const err = Object.assign(new Error('LUNA is not reachable'), { toJSON: () => ({ code: 'unavailable', message: 'LUNA is not reachable' }) });
  const studio = fakeStudio(async () => { throw err; });
  const r = await callTool(studio, 'studio_steps', { steps: ['play'] });
  assert.equal(r.isError, true);
  assert.deepEqual(r.structuredContent, { ok: false, error: { code: 'unavailable', message: 'LUNA is not reachable' } });
});

test('report_issue saves and deduplicates a local report with recent failed calls attached', async (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'luna-reports-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const studio = fakeStudio();
  studio.reports = new IssueReports({ dir, version: '0.1.300', commit: 'abc1234' });
  const failedStep = { content: [], isError: false, structuredContent: { ok: true, result: { complete: false, steps: [
    { step: 'set luna/keys/volume -6 dB', status: 'applied', controls: [{ path: 'luna/keys/volume', status: 'failed', error: { code: 'invalid', message: 'unsupported_mapping: The control formatter did not return a display' } }] },
  ] } } };
  studio.reports.record('studio_steps', { steps: ['set luna/keys/volume -6 dB'] }, failedStep);
  studio.reports.record('studio_sheet', {}, { isError: false, structuredContent: { ok: true, result: 'sheet' } }); // a success is not logged

  const args = { summary: 'Volume step fails on every track', tried: 'set luna/keys/volume -6 dB', actual: 'unsupported_mapping', workaround: 'set it with a script' };
  const r = await callTool(studio, 'report_issue', args);
  assert.equal(r.isError, false);
  assert.equal(r.structuredContent.duplicate, false);
  assert.equal(r.structuredContent.waiting, 1);
  assert.match(r.structuredContent.note, /only|local/);
  const saved = JSON.parse(readFileSync(r.structuredContent.file, 'utf8'));
  assert.deepEqual(saved.server.version, '0.1.300');
  assert.equal(saved.kind, 'failure');
  assert.equal(saved.workaround, 'set it with a script');
  assert.equal(saved.recentFailures.length, 1);
  assert.deepEqual(saved.recentFailures[0].request, { steps: ['set luna/keys/volume -6 dB'] });
  assert.match(saved.recentFailures[0].failures[0].message, /unsupported_mapping/);

  const again = await callTool(studio, 'report_issue', { ...args, summary: '  volume step FAILS on every track ' });
  assert.equal(again.structuredContent.duplicate, true);
  assert.equal(readdirSync(dir).length, 1, 'the same problem is filed once');
  assert.equal(studio.calls.length, 0, 'filing touches nothing in LUNA');

  for (const bad of [{}, { summary: 'x', tried: 'y' }, { ...args, kind: 'bug' }, { ...args, extra: 1 }]) {
    assert.equal((await callTool(studio, 'report_issue', bad)).isError, true, JSON.stringify(bad));
  }
});
