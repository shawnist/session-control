// Issue reports for the LUNA-only local MCP. Everything stays on this computer: a report is a JSON file in
// the reports folder (default ~/.config/ua-studio-luna/reports), written when Claude calls
// `report_issue`. Nothing is uploaded; an opt-in upload is a separate, later step.
//
// While the server runs it also keeps the last few failed tool calls in memory (the failure log), and
// attaches them to each report, so a report carries the exact errors without Claude retyping them.
// The log is never written on its own.

import { mkdirSync, writeFileSync, readdirSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

export const KINDS = ['failure', 'wrong_result', 'missing_step', 'confusing', 'other'];
export const SEVERITIES = ['low', 'medium', 'high'];
const MAX_LOG = 50;
const MAX_ATTACHED = 20;
const MAX_TEXT = 4000;
const clip = (v, n = 600) => (typeof v === 'string' ? (v.length > n ? `${v.slice(0, n)}…` : v) : v);

/** What a tool call asked for, in a few hundred characters: enough to replay it, not the whole script. */
function requestOf(tool, args) {
  if (tool === 'studio_steps') return { steps: (args.steps ?? []).map((s) => clip(String(s), 300)).slice(0, 16) };
  if (tool === 'studio_run') return args.api !== undefined ? { api: args.api } : { why: clip(args.why, 300), source: clip(args.source, 1200) };
  return Object.keys(args).length ? { args: JSON.parse(clip(JSON.stringify(args), 600).replace(/…$/, '') || '{}') } : {};
}

/** The failures in one tool result: a refused call, or the failed steps inside a step list. */
export function failuresIn(result) {
  const body = result?.structuredContent;
  if (!body) return [];
  if (result.isError || body.ok === false) return [{ code: body.error?.code ?? 'error', message: clip(body.error?.message ?? 'failed') }];
  const steps = body.result?.steps;
  if (!Array.isArray(steps)) return [];
  const out = [];
  for (const s of steps) {
    if (s?.status === 'failed') out.push({ step: clip(s.step, 300), code: s.error?.code ?? 'failed', message: clip(s.error?.message ?? '') });
    for (const c of s?.controls ?? []) {
      if (c?.status === 'failed') out.push({ step: clip(s.step, 300), control: c.path, code: c.error?.code ?? 'failed', message: clip(c.error?.message ?? '') });
    }
  }
  return out;
}

export class IssueReports {
  constructor({ dir = path.join(os.homedir(), '.config', 'ua-studio-luna', 'reports'), version = 'dev', commit = null, now = () => new Date() } = {}) {
    this.dir = dir;
    this.version = version;
    this.commit = commit;
    this.now = now;
    this.log = [];
    this.filed = new Map(); // summary (normalized) -> report id, so one problem is filed once per run
  }

  /** Remember a tool call that failed, or whose step list had failures. */
  record(tool, args, result) {
    if (tool === 'report_issue') return;
    const failures = failuresIn(result);
    if (!failures.length) return;
    this.log.push({ at: this.now().toISOString(), tool, request: requestOf(tool, args ?? {}), failures });
    if (this.log.length > MAX_LOG) this.log.splice(0, this.log.length - MAX_LOG);
  }

  /** Write one report file; returns { id, file, duplicate }. */
  file(fields) {
    const key = fields.summary.trim().toLowerCase().replace(/\s+/g, ' ');
    if (this.filed.has(key)) return { id: this.filed.get(key), file: null, duplicate: true };
    const at = this.now();
    const id = `${at.toISOString().slice(0, 10)}-${randomUUID().slice(0, 8)}`;
    const report = {
      id, at: at.toISOString(),
      server: { name: 'ua-luna-local', version: this.version, commit: this.commit, node: process.version, platform: `${process.platform} ${os.release()}` },
      ...fields,
      recentFailures: this.log.slice(-MAX_ATTACHED),
    };
    mkdirSync(this.dir, { recursive: true });
    const file = path.join(this.dir, `${id}.json`);
    writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    this.filed.set(key, id);
    return { id, file, duplicate: false };
  }

  /** How many reports are waiting in the folder. */
  count() {
    try { return readdirSync(this.dir).filter((f) => f.endsWith('.json')).length; } catch { return 0; }
  }
}

/** Check report_issue arguments; returns { fields } or { error }. */
export function reportFields(args) {
  const text = (v, name, { required = false, max = MAX_TEXT } = {}) => {
    if (v === undefined || v === null || v === '') return required ? `\`${name}\` is required` : null;
    if (typeof v !== 'string') return `\`${name}\` must be a string`;
    if (v.length > max) return `\`${name}\` is over ${max} characters`;
    return null;
  };
  const known = ['summary', 'kind', 'severity', 'tried', 'actual', 'expected', 'workaround', 'suspectedCause'];
  const extra = Object.keys(args).filter((k) => !known.includes(k));
  const errors = [
    extra.length ? `unknown argument(s): ${extra.join(', ')}` : null,
    text(args.summary, 'summary', { required: true, max: 200 }),
    text(args.tried, 'tried', { required: true }),
    text(args.actual, 'actual', { required: true }),
    text(args.expected, 'expected'),
    text(args.workaround, 'workaround'),
    text(args.suspectedCause, 'suspectedCause'),
    args.kind !== undefined && !KINDS.includes(args.kind) ? `\`kind\` must be one of ${KINDS.join(', ')}` : null,
    args.severity !== undefined && !SEVERITIES.includes(args.severity) ? `\`severity\` must be one of ${SEVERITIES.join(', ')}` : null,
  ].filter(Boolean);
  if (errors.length) return { error: errors.join('; ') };
  const fields = { summary: args.summary.trim(), kind: args.kind ?? 'failure', severity: args.severity ?? 'medium', tried: args.tried, actual: args.actual };
  for (const k of ['expected', 'workaround', 'suspectedCause']) if (args[k]) fields[k] = args[k];
  return { fields };
}
