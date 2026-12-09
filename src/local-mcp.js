#!/usr/bin/env node
// Local MCP server. The host application launches it and exchanges JSON-RPC over stdio.
// LUNA is reached on its local engine WebSocket.
//
// Config from the environment:
//   LUNA_HOST            LUNA engine host (default 127.0.0.1)
//   UA_STUDIO_PREFLIGHT  0 skips type-checking scripts before they run (default on when TypeScript
//                        is installed)
//   UA_STUDIO_SNAPSHOTS  where the service keeps snapshots (default ~/.config/ua-studio-luna/snapshots.json)
//   UA_STUDIO_REPORTS    where report_issue saves reports (default ~/.config/ua-studio-luna/reports)

import './local/stdout-guard.js'; // first: stdout is reserved for JSON-RPC
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Studio } from './devices/studio.js';
import { createLunaDevice } from './devices/luna.js';
import { ScriptRunner } from './script/run.js';
import { INSTRUCTIONS, TOOLS, callTool } from './local/tools.js';
import { IssueReports } from './local/reports.js';
import { presence } from './local/presence.js';

const NAME = 'ua-luna-local';
// Both the release bundle and source checkout carry the package version.
const PKG = (() => {
  try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')); } catch { return {}; }
})();
const VERSION = [NAME, 'session-control'].includes(PKG.name) && PKG.version ? PKG.version : 'dev';
const PROTOCOLS = ['2025-06-18', '2025-03-26', '2024-11-05'];

const log = (line) => console.error(`${new Date().toISOString()} ${NAME} ${line}`);

// The LUNA SDK reaches the engine with Node's built-in WebSocket (Node 22.4 and later). Say so
// plainly instead of failing later with a confusing connection error.
if (typeof globalThis.WebSocket !== 'function') {
  log(`needs Node 22.4 or later (this is ${process.version}): LUNA is reached through Node's built-in WebSocket`);
  process.exit(1);
}

const studio = new Studio({
  devices: [createLunaDevice({ host: process.env.LUNA_HOST || '127.0.0.1', readOnly: false })],
  snapshotFile: process.env.UA_STUDIO_SNAPSHOTS || path.join(os.homedir(), '.config', 'ua-studio-luna', 'snapshots.json'),
  log: (line) => log(`studio ${line}`),
});
studio.scripts = new ScriptRunner({ studio, preflight: process.env.UA_STUDIO_PREFLIGHT !== '0' });
studio.scripts.prewarm();
// report_issue writes here (UA_STUDIO_REPORTS overrides); failed calls are remembered to attach.
studio.reports = new IssueReports({
  ...(process.env.UA_STUDIO_REPORTS ? { dir: process.env.UA_STUDIO_REPORTS } : {}),
  version: VERSION, commit: PKG.commit ?? null,
});

// Tell the "LUNA MCP" Add On which app is here (src/local/presence.js); best effort.
let clientName = null; // from initialize's clientInfo
const notePresence = process.env.UA_STUDIO_PRESENCE === '0' ? async () => {} : presence({ host: process.env.LUNA_HOST || '127.0.0.1', version: VERSION, client: () => clientName, log });

let queue = Promise.resolve();
const queued = (name, args) => name === 'studio_steps' || name === 'studio_sheet' || name === 'undo'
  || (name === 'studio_run' && args?.api === undefined);

const send = (message) => { process.stdout.write(`${JSON.stringify(message)}\n`); };

async function handle(msg) {
  const { id, method, params = {} } = msg ?? {};
  const isRequest = id !== undefined && id !== null;
  if (!isRequest) return; // notifications (initialized, cancelled) need no answer
  const ok = (result) => send({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });
  try {
    switch (method) {
      case 'initialize': {
        const asked = params?.protocolVersion;
        clientName = typeof params?.clientInfo?.name === 'string' ? params.clientInfo.name.slice(0, 80) : null;
        return ok({
          protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: NAME, version: VERSION },
          instructions: INSTRUCTIONS,
        });
      }
      case 'ping':
        return ok({});
      case 'tools/list':
        return ok({ tools: TOOLS });
      case 'tools/call': {
        const call = async () => {
          const result = await callTool(studio, params?.name, params?.arguments ?? {}, 'local');
          studio.reports.record(params?.name, params?.arguments ?? {}, result);
          notePresence().catch(() => {});
          return result;
        };
        // Anything that runs a script or undoes goes one at a time, as the bridge queues its writes;
        // lookups (reference, api) answer at once.
        if (!queued(params?.name, params?.arguments)) return ok(await call());
        const result = queue.then(call, call);
        queue = result.catch(() => {});
        return ok(await result);
      }
      case 'resources/list':
        return ok({ resources: [] });
      case 'prompts/list':
        return ok({ prompts: [] });
      default:
        return fail(-32601, `method not found: ${method}`);
    }
  } catch (e) {
    log(`error in ${method}: ${e?.stack || e}`);
    return fail(-32603, e?.message || String(e));
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  // Requests run concurrently; each answers by its own id.
  for (const m of Array.isArray(msg) ? msg : [msg]) void handle(m);
});
rl.on('close', () => process.exit(0));

log(`ready (LUNA at ${process.env.LUNA_HOST || '127.0.0.1'}:4718)`);
