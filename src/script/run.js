// Run trusted user-approved local scripts against the LUNA session. TypeScript preflight catches API errors before execution.
import { Luna } from '../sdk.js';
import { DeviceError, asDeviceError } from '../devices/errors.js';
import { propertyCalledHint } from './sdk-search.js';
import { stepsCover } from './steps-cover.js';
import { withGateOverride } from '../devices/gate.js';
import { localPorts } from './ports.js';
import { createBindings, scriptGate } from './bindings.js';
import { LunaLease, ScriptScope, scriptScopes } from './luna/runtime.js';
import { loadPreflight, SCRIPT_PARAMS } from './preflight.js';
import { searchSdk } from './sdk-search.js';

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const MAX_SOURCE = 64 * 1024;
const LEDGER_MAX = 200;

export class ScriptRunner {
  /**
   * @param {object} o
   * @param {Studio} o.studio
   * @param {boolean} [o.preflight]    type-check scripts before running them when TypeScript is
   *                                   installed (default true; a call can pass preflight: false)
   * @param {number} [o.lunaGraceMs]   how long LUNA's connection (and the references it issued)
   *                                   is kept after a script that used it (default 25 s)
   */
  constructor({ studio, defaultTimeoutMs = 20_000, maxTimeoutMs = 40_000, preflight = true, lunaGraceMs = 25_000 } = {}) {
    this.studio = studio;
    this.defaultTimeoutMs = defaultTimeoutMs;
    this.maxTimeoutMs = maxTimeoutMs;
    this.preflight = preflight;
    this._checked = new Map(); // source -> preflight verdict
    this.lunaGraceMs = lunaGraceMs;
    this.ledger = new Map(); // requestId -> Promise<result>
    this._lease = undefined;
  }

  /** The LUNA connection scripts share, or null when this connector carries no LUNA. */
  get lease() {
    if (this._lease === undefined) {
      const luna = this.studio.device('luna');
      this._lease = luna ? new LunaLease(luna, { graceMs: this.lunaGraceMs }) : null;
    }
    return this._lease;
  }

  /** Load TypeScript and warm the checker in the background (a cold check costs about a second). */
  prewarm() {
    if (!this.preflight) return Promise.resolve(null);
    return loadPreflight().then((p) => { p?.prewarm(); return p; }).catch(() => null);
  }

  run({ source, args = {}, requestId = null, timeoutMs, preflight, deadlineAt } = {}, { actor = null } = {}) {
    if (typeof source !== 'string' || !source.trim()) return Promise.reject(new DeviceError('invalid', 'run needs source: the body of an async function'));
    if (source.length > MAX_SOURCE) return Promise.reject(new DeviceError('invalid', `source is over ${MAX_SOURCE} bytes`));
    if (requestId != null && (typeof requestId !== 'string' || requestId.length > 200)) return Promise.reject(new DeviceError('invalid', 'requestId must be a short string'));
    if (preflight !== undefined && typeof preflight !== 'boolean') return Promise.reject(new DeviceError('invalid', 'preflight must be true or false'));
    if (deadlineAt !== undefined && (typeof deadlineAt !== 'number' || !Number.isFinite(deadlineAt))) return Promise.reject(new DeviceError('invalid', 'deadlineAt must be a finite timestamp'));
    if (requestId && this.ledger.has(requestId)) return this.ledger.get(requestId).then((r) => ({ ...r, replayed: true }));
    const p = this._run(source, args, timeoutMs, preflight ?? this.preflight, actor, deadlineAt);
    if (requestId) {
      this.ledger.set(requestId, p);
      if (this.ledger.size > LEDGER_MAX) this.ledger.delete(this.ledger.keys().next().value);
    }
    return p;
  }

  /** The `api` op: declaration lookup for an expression over the script bindings. */
  async api({ expression, filter, offset, search } = {}) {
    if (search !== undefined) {
      if (expression !== undefined || filter !== undefined) throw new DeviceError('invalid', 'invalid_api_query: use either search or expression (with filter), not both');
      return searchSdk({ search, ...(offset === undefined ? {} : { offset }) });
    }
    const checker = await loadPreflight();
    if (!checker) throw new DeviceError('unavailable', `api lookup is unavailable: ${loadPreflight.reason}`);
    const started = performance.now();
    const query = { expression, ...(filter === undefined ? {} : { filter }), ...(offset === undefined ? {} : { offset }) };
    return { ...checker.describe(query), ms: Math.round(performance.now() - started) };
  }

  async _check(source, wanted) {
    if (!wanted) return { info: { skipped: 'preflight: false' } };
    // The same source checks the same way until the declarations change (a restart): remember
    // verdicts, so repeated scripts can reuse the same result.
    const hit = this._checked.get(source);
    if (hit) return { ...hit, info: { ...hit.info, cached: true } };
    const checker = await loadPreflight();
    if (!checker) return { info: { skipped: loadPreflight.reason } };
    const started = performance.now();
    const check = checker.check(source);
    const ms = Math.round(performance.now() - started);
    const diagnostics = check.diagnostics.slice(0, 8);
    const verdict = { info: { ms, ...(diagnostics.length ? { diagnostics } : {}) }, blocked: check.blocked, diagnostics };
    this._checked.set(source, verdict);
    if (this._checked.size > 500) this._checked.delete(this._checked.keys().next().value);
    return verdict;
  }

  async _run(source, args, timeoutMs, wantPreflight, actor, deadlineAt) {
    let fn;
    try {
      fn = new AsyncFunction(...SCRIPT_PARAMS, `"use strict";\n${source}`);
    } catch (e) {
      throw new DeviceError('invalid', `script does not compile: ${e.message}`);
    }
    // What steps would have done the same work, for the result either way: the cheaper, checked
    // path is learned in the same turn as the script.
    const cover = stepsCover(source) ?? {};
    const check = await this._check(source, wantPreflight);
    if (check.blocked) {
      const errors = check.diagnostics.filter((d) => d.severity === 'error');
      const lines = errors.slice(0, 4).map((d) => `line ${d.line}:${d.column} ${d.message}${d.api ? `\n  ${d.api.split('\n').join('\n  ')}` : ''}`);
      throw new DeviceError('invalid', `script_type_error: the type check rejected this script before any statement ran; nothing was sent to a device. Correct it and use a new requestId.\n${lines.join('\n')}${cover.stepsCoverThis ? `\nSteps cover ${cover.stepsCoverage === 'all' ? 'this' : 'part of this'}: ${cover.stepsCoverThis.join(' · ')}` : ''}`,
        { preflight: check.info, ...cover });
    }
    const logs = [];
    const log = (...v) => { if (logs.length < 200) logs.push(v.map((x) => (typeof x === 'string' ? x : safeJson(x))).join(' ')); };
    const limit = Math.min(Math.max(Number(timeoutMs) || this.defaultTimeoutMs, 1000), this.maxTimeoutMs, (deadlineAt ?? Infinity) - Date.now());
    if (limit <= 0) throw new DeviceError('timeout', 'script deadline expired before execution');
    const started = Date.now();
    const scope = new ScriptScope(this.lease);
    const { studio, context } = createBindings({ studio: this.studio, scope, actor });
    const ports = localPorts(this.studio);
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new DeviceError('timeout', `script ran past ${limit} ms; writes it already made stand`)), limit); });
    const extra = () => {
      const verification = scope.evidence();
      return { ...(check.info ? { preflight: check.info } : {}), ...(verification?.receipts.length ? { verification } : {}) };
    };
    try {
      const body = () => fn(ports, Luna, args ?? {}, log, studio, context);
      const value = await Promise.race([
        withGateOverride(scriptGate, () => scriptScopes.run(scope, body)),
        timeout,
      ]);
      return { status: 'ok', placement: 'connector', ms: Date.now() - started, result: jsonSafe(value), logs, ...extra(), ...cover };
    } catch (e) {
      const mapped = asDeviceError(e);
      const unsupported = e?.name === 'Unsupported' || e?.code === 'unsupported'
        ? ` This LUNA does not expose that SDK method; the studio helpers and steps work on every LUNA${/plugins[./]query/i.test(e?.message ?? '') ? ': studio.resolvePlugin(name) for one installed plug-in by name or id, studio.plugins(search) to list matches, or the find-plugin step' : ''}.`
        : '';
      const notCallable = e instanceof TypeError ? propertyCalledHint(e.message) ?? '' : '';
      const err = e instanceof DeviceError ? e : new DeviceError(mapped.code, `script threw: ${e?.message ?? String(e)}${unsupported}${notCallable}`,
        mapped.detail?.request ? { request: mapped.detail.request } : undefined);
      err.detail = { ...(err.detail && typeof err.detail === 'object' ? err.detail : {}), ms: Date.now() - started, logs, ...extra(), ...cover };
      throw err;
    } finally {
      clearTimeout(timer);
      scope.finish();
    }
  }

  close() { this._lease?.close(); }
}

function safeJson(x) { try { return JSON.stringify(x); } catch { return String(x); } }
function jsonSafe(v) {
  if (v === undefined) return null;
  try { return JSON.parse(JSON.stringify(v)); } catch { return String(v); }
}
