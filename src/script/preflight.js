// Type-check script bodies and inspect LUNA declarations.

import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DeviceError } from '../devices/errors.js';
import { searchSdk } from './sdk-search.js';

// How a script reaches an SDK type an agent names bare ("Session", "Track"): the lookup resolves
// the type's members and says where an instance comes from, instead of "Cannot find name".
const TYPE_REACH = {
  Session: 'await context.session()', Track: 'await context.track("Name")', Bus: 'await context.bus("Name")', Effect: 'await context.effect("Track", "Plug-in")',
  Transport: '(await context.session()).transport', Musical: '(await context.session()).musical', Timeline: '(await context.session()).musical.timeline',
  Markers: '(await context.session()).markers', Marker: '(await context.session()).markers.sorted[i]', Playlist: 'session.playlistFor(track) after await session.playlists.load()',
  Clip: 'playlist.clips.items[i]', MidiClip: 'clip.midi (await clip.midi.ready() before reading notes)', Control: '(await context.track("Name")).mute, or an effect\'s params[i]',
  Plugins: '(await context.session()).client.plugins', Presets: '(await context.session()).client.presets', Client: '(await context.session()).client',
};

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const moduleFolder = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(moduleFolder, '..', '..');
/** The script's parameters, in the order src/script/run.js passes them. */
export const SCRIPT_PARAMS = ['ports', 'Luna', 'args', 'log', 'studio', 'context'];

function stamp(file) {
  try { const s = statSync(file); return `${s.mtimeMs}:${s.ctimeMs}:${s.size}`; } catch { return 'missing'; }
}
function actualPath(file) {
  try { return realpathSync(file); } catch { return path.resolve(file); }
}
function requireQuery(condition, message) {
  if (!condition) throw new DeviceError('invalid', `invalid_api_query: ${message}`);
}

let loading = null;
/** The shared preflight, or null (with .reason) when TypeScript is not installed. */
export function loadPreflight() {
  if (!loading) {
    loading = import('typescript').then(
      (m) => new ScriptPreflight(m.default ?? m),
      (e) => { loadPreflight.reason = `TypeScript is not installed on this connector (npm install adds it): ${e.code || e.message}`; return null; },
    );
  }
  return loading;
}

/** General JS preflight, not a sandbox or proof of runtime correctness. Prewarm once:
 * a cold check costs about a second, warm checks a few tens of milliseconds. */
export class ScriptPreflight {
  constructor(ts) {
    this.ts = ts;
    this.virtualFile = path.join(moduleFolder, '__ua_script_preflight__.mjs');
    this.lookupFile = path.join(moduleFolder, '__ua_api_lookup__.mjs');
    this.snapshots = new Map();
    this.version = 0;
    this.lookupVersion = 0;
    this.disposed = false;
    this.declarations = path.join(moduleFolder, 'types', 'studio.d.ts');
    this.trustedFiles = new Set([actualPath(this.declarations)]);
    this.sdkRoot = actualPath(path.join(projectRoot, 'vendor', 'luna-builder-sdk'));
    this.prefix = [
      '/**',
      ' * @param {StudioPorts} ports',
      ' * @param {typeof import("../../vendor/luna-builder-sdk/index.js").Luna} Luna',
      ' * @param {any} args',
      ' * @param {StudioLog} log',
      ' * @param {Studio} studio',
      ' * @param {StudioContext} context',
      ' */',
      `async function __script__(${SCRIPT_PARAMS.join(', ')}) {`,
      '"use strict";',
      '',
    ].join('\n');
    this.prefixLines = this.prefix.split('\n').length - 1;
    this.source = `${this.prefix}\n}\n`;
    this.lookupSource = `${this.prefix}return null;\n}\n`;
    const options = {
      target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      allowJs: true, checkJs: true, noEmit: true, strict: true, noImplicitAny: false,
      noUncheckedIndexedAccess: false, skipLibCheck: true, types: [], lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
    };
    const host = {
      getCompilationSettings: () => options,
      getScriptFileNames: () => [this.virtualFile, this.lookupFile, this.declarations],
      getScriptVersion: (file) => (file === this.virtualFile ? String(this.version) : file === this.lookupFile ? String(this.lookupVersion) : stamp(file)),
      getScriptSnapshot: (file) => {
        if (file === this.virtualFile) return ts.ScriptSnapshot.fromString(this.source);
        if (file === this.lookupFile) return ts.ScriptSnapshot.fromString(this.lookupSource);
        const changed = stamp(file); const cached = this.snapshots.get(file);
        if (cached?.stamp === changed) return cached.snapshot;
        const text = ts.sys.readFile(file);
        const snapshot = text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
        this.snapshots.set(file, { stamp: changed, snapshot }); return snapshot;
      },
      getCurrentDirectory: () => projectRoot,
      getDefaultLibFileName: (settings) => ts.getDefaultLibFilePath(settings),
      fileExists: (file) => file === this.virtualFile || file === this.lookupFile || ts.sys.fileExists(file),
      readFile: (file) => (file === this.virtualFile ? this.source : file === this.lookupFile ? this.lookupSource : ts.sys.readFile(file)),
      readDirectory: ts.sys.readDirectory, directoryExists: ts.sys.directoryExists,
      getDirectories: ts.sys.getDirectories, ...(ts.sys.realpath ? { realpath: ts.sys.realpath } : {}),
    };
    this.service = ts.createLanguageService(host, ts.createDocumentRegistry());
  }

  prewarm() { this.check('return null;'); }

  nodeAt(file, position) {
    const { ts } = this;
    let found = file;
    const visit = (node) => {
      if (position < node.getFullStart() || position >= node.getEnd()) return;
      found = node; ts.forEachChild(node, visit);
    };
    visit(file); return found;
  }

  check(source) {
    if (this.disposed) throw new Error('Script preflight has been disposed');
    this.source = `${this.prefix}${source}\n}\n`; this.version++;
    const syntactic = this.service.getSyntacticDiagnostics(this.virtualFile);
    const diagnostics = syntactic.map((diagnostic) => this.format(diagnostic, 'error'));
    try {
      // Parse the strict AsyncFunction body without invoking it (TS accepts some module
      // constructs an AsyncFunction body cannot execute).
      new AsyncFunction(...SCRIPT_PARAMS, `"use strict";\n${source}`);
    } catch (error) {
      if (!diagnostics.length) diagnostics.push({ code: 0, line: 1, column: 1, message: error instanceof Error ? error.message : 'Invalid JavaScript syntax', severity: 'error' });
    }
    if (!diagnostics.length) {
      const program = this.service.getProgram();
      const checker = program?.getTypeChecker();
      for (const diagnostic of this.service.getSemanticDiagnostics(this.virtualFile)) {
        const item = this.format(diagnostic, checker && this.confidentApiError(diagnostic, checker) ? 'error' : 'advisory');
        if (item.severity === 'error' && checker) {
          const api = this.missingMemberApi(diagnostic, checker) ?? this.propertyValueApi(diagnostic, checker)
            ?? this.propertyComparisonApi(diagnostic, checker) ?? this.propertyCalledApi(diagnostic, checker);
          if (api) item.api = api;
        }
        diagnostics.push(item);
      }
    }
    return { blocked: diagnostics.some((diagnostic) => diagnostic.severity === 'error'), diagnostics };
  }

  /** Inspect an expression using declarations only. Nothing in it is evaluated. filter is a
   * case-insensitive substring; up to 8 `|`-separated terms are OR'd, never regular expressions. */
  describe(query) {
    if (this.disposed) throw new Error('Script preflight has been disposed');
    const { ts } = this;
    // A bare SDK type name is a documentation name, not a script variable: resolve the type and
    // say how a script reaches an instance. Script parameters (Luna, studio, context) stay as they are.
    const bare = typeof query?.expression === 'string' ? /^\s*(?:Luna\.)?([A-Z][A-Za-z0-9]*)\s*$/.exec(query.expression) : null;
    if (bare && !SCRIPT_PARAMS.includes(bare[1])) {
      const name = bare[1];
      // The SDK's types reach the lookup file through its module; a cast from null needs the any hop.
      const typed = this.describe({ ...query, expression: `/** @type {import("../sdk.js").Luna.${name}} */ (/** @type {any} */ (null))` });
      if (typed.resolved) {
        const unit = searchSdk({ search: name }).results.find((u) => u.name === name);
        const reach = TYPE_REACH[name] ?? (unit?.reach?.length ? unit.reach.join(' or ') : null);
        return { ...typed, expression: query.expression, typeName: `Luna.${name}`,
          ...(reach ? { reach } : {}),
          guidance: [`${name} is an SDK type, not a script variable; in a script an instance comes from ${reach ?? 'the SDK object that owns it (see reach in api { search })'}.`, ...(typed.guidance ?? [])] };
      }
    }
    requireQuery(query !== null && typeof query === 'object' && !Array.isArray(query)
      && Object.keys(query).every((key) => ['expression', 'filter', 'offset'].includes(key)), 'Use expression, optional filter, and optional offset');
    requireQuery(typeof query.expression === 'string' && query.expression.trim().length > 0
      && Buffer.byteLength(query.expression) <= 8192, 'expression must contain nonempty JavaScript up to 8 KiB UTF-8');
    requireQuery(query.filter === undefined || (typeof query.filter === 'string' && query.filter.length <= 120), 'filter must be a string of at most 120 characters');
    const filterText = query.filter?.trim().toLocaleLowerCase('en-US') ?? '';
    const filterTerms = filterText ? filterText.split('|').map((term) => term.trim()) : [];
    requireQuery(filterTerms.length <= 8 && filterTerms.every(Boolean), 'filter supports up to 8 nonempty | separated OR substrings, not regex');
    const matchesFilter = (text) => !filterTerms.length || filterTerms.some((term) => text.toLocaleLowerCase('en-US').includes(term));
    const nameRank = (name) => {
      const f = name.toLocaleLowerCase('en-US');
      return !filterTerms.length || filterTerms.includes(f) ? 0 : filterTerms.some((term) => f.includes(term)) ? 1 : 2;
    };
    requireQuery(query.offset === undefined || (Number.isSafeInteger(query.offset) && query.offset >= 0), 'offset must be a nonnegative safe integer');
    const offset = query.offset ?? 0;
    let truncated = false;
    const cap = (value, bytes) => {
      if (Buffer.byteLength(JSON.stringify(value)) <= bytes) return value;
      truncated = true;
      let low = 0; let high = value.length;
      while (low < high) {
        const middle = Math.ceil((low + high) / 2);
        if (Buffer.byteLength(JSON.stringify(`${value.slice(0, middle)}…`)) <= bytes) low = middle;
        else high = middle - 1;
      }
      return `${value.slice(0, low).replace(/[\uD800-\uDBFF]$/u, '')}…`;
    };
    const result = { expression: cap(query.expression, 768), resolved: false, type: null, members: [], totalMembers: 0, offset };
    this.lookupSource = `${this.prefix}return (\n${query.expression}\n);\n}\n`; this.lookupVersion++;
    const syntax = this.service.getSyntacticDiagnostics(this.lookupFile);
    const program = this.service.getProgram(); const checker = program?.getTypeChecker();
    const file = program?.getSourceFile(this.lookupFile);
    const wrapper = file?.statements.find(ts.isFunctionDeclaration);
    const returned = wrapper?.body?.statements[1];
    const expression = returned && ts.isReturnStatement(returned) && returned.expression
      && ts.isParenthesizedExpression(returned.expression) ? returned.expression.expression : undefined;
    const validShape = file?.statements.length === 1 && wrapper?.body?.statements.length === 2 && expression;
    let rawDiagnostics = syntax;
    if (!syntax.length && validShape) rawDiagnostics = this.service.getSemanticDiagnostics(this.lookupFile);
    const optionalDiagnostics = new Set([2531, 2532, 2533, 18047, 18048, 18049, 2721, 2722]);
    // An optional receiver must not erase a type the checker already knows.
    const optionalOnly = Boolean(!syntax.length && validShape && checker && expression
      && rawDiagnostics.length && rawDiagnostics.every((item) => optionalDiagnostics.has(item.code))
      && !(checker.getTypeAtLocation(expression).flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)));
    if (optionalOnly) {
      result.guardRequired = true;
      result.guidance = ['This is type-only discovery. Guard optional/null receivers before executing; do not silently skip a requested write with optional chaining.'];
    }
    if (rawDiagnostics.some((item) => item.code === 8013)) {
      result.guidance = ['The runtime accepts JavaScript. TypeScript non-null (!) assertions are unsupported; use optional chaining for type lookup and an explicit presence guard before a requested write.'];
    }
    if (!syntax.length && !validShape) result.diagnostics = [{ code: 0, line: 1, column: 1, message: 'Expected one JavaScript expression, not a script body', severity: 'error' }];
    if (rawDiagnostics.length) {
      result.diagnostics = rawDiagnostics.slice(0, 4).map((diagnostic) => {
        const item = this.format(diagnostic, optionalOnly ? 'advisory' : 'error');
        return { ...item, line: Math.max(1, item.line - 1), message: cap(item.message, 320) };
      });
      if (rawDiagnostics.length > 4) truncated = true;
    }
    let target;
    if (checker && file && validShape && expression && !syntax.length) {
      if (!rawDiagnostics.length || optionalOnly) { result.resolved = true; target = expression; } else {
        // A missing member can still expose its known receiver; no name is corrected.
        const missing = rawDiagnostics.find((diagnostic) => [2339, 2551].includes(diagnostic.code) && diagnostic.start !== undefined);
        let node = missing?.start === undefined ? undefined : this.nodeAt(file, missing.start);
        while (node && !ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) node = node.parent;
        const receiverType = node && checker.getTypeAtLocation(node.expression);
        const awaitedReceiver = receiverType && checker.getAwaitedType(receiverType);
        if (node && receiverType && (this.trustedType(receiverType, checker) || (awaitedReceiver && this.trustedType(awaitedReceiver, checker)))) {
          target = node.expression;
          result.receiver = { expression: cap(target.getText(file), 512), type: cap(checker.typeToString(checker.getTypeAtLocation(target), target, ts.TypeFormatFlags.NoTruncation), 320) };
        }
      }
      if (target) {
        const originalType = checker.getTypeAtLocation(target);
        const concreteType = checker.getNonNullableType(originalType);
        const awaitedType = checker.getAwaitedType(originalType);
        const awaitedConcrete = awaitedType && checker.getNonNullableType(awaitedType);
        const isAwaited = Boolean(awaitedConcrete && awaitedConcrete !== concreteType && !(awaitedConcrete.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)));
        const type = isAwaited ? awaitedConcrete : concreteType;
        if (!result.guardRequired && (originalType !== concreteType || (isAwaited && awaitedType !== awaitedConcrete))) {
          result.guardRequired = true;
          (result.guidance ??= []).push('This value may be absent. Guard its presence before executing a requested write.');
        }
        if (result.resolved) result.type = cap(checker.typeToString(originalType, target, ts.TypeFormatFlags.NoTruncation), 320);
        if (isAwaited) {
          result.inspection = { mode: 'awaited', expression: cap(`(await (${target.getText(file)}))`, 768), type: cap(checker.typeToString(awaitedType, target, ts.TypeFormatFlags.NoTruncation), 320) };
          (result.guidance ??= []).push('Members, signals and callables below describe the awaited value. Await this expression in executable scripts.');
        }
        const symbol = (isAwaited ? undefined : checker.getSymbolAtLocation(target)) ?? type.getSymbol() ?? type.aliasSymbol;
        const documentation = symbol && ts.displayPartsToString(symbol.getDocumentationComment(checker));
        if (documentation) result.documentation = cap(documentation, 512);
        const declaredSignatures = [
          ...checker.getSignaturesOfType(type, ts.SignatureKind.Call).map((signature) => ({ signature, kind: 'call' })),
          ...checker.getSignaturesOfType(type, ts.SignatureKind.Construct).map((signature) => ({ signature, kind: 'construct' })),
        ];
        const signatures = declaredSignatures.map(({ signature, kind }) => `${kind === 'construct' ? 'new ' : ''}${checker.signatureToString(signature, target, ts.TypeFormatFlags.NoTruncation)}`);
        if (signatures.length) result.signatures = signatures.slice(0, 4).map((signature) => cap(signature, 240));
        if (signatures.length > 4) truncated = true;
        if (offset === 0 && declaredSignatures.length) {
          const budget = { remaining: 24, truncated: false };
          result.callables = declaredSignatures.slice(0, 4).map(({ signature, kind }, i) => {
            const parameters = signature.getParameters();
            return { kind, signature: cap(signatures[i], 240), totalParameters: parameters.length,
              parameters: parameters.slice(0, 6).map((parameter) => this.parameterShape(parameter, target, checker, cap, budget)),
              omittedParameters: Math.max(0, parameters.length - 6) };
          });
          if (budget.truncated) truncated = true;
          while (Buffer.byteLength(JSON.stringify(result.callables)) > 3072) {
            const callable = [...result.callables].reverse().find((item) => item.parameters.length);
            if (!callable) break;
            callable.parameters.pop(); callable.omittedParameters++; truncated = true;
          }
          result.totalCallables = declaredSignatures.length;
          result.omittedCallables = declaredSignatures.length - result.callables.length;
          if (result.omittedCallables || result.callables.some((item) => item.omittedParameters)) truncated = true;
        }
        const publicMembers = this.publicMembers(type, checker);
        if (offset === 0) {
          const signals = publicMembers.flatMap((member) => {
            const declared = checker.getTypeOfSymbolAtLocation(member, target);
            const signalType = checker.getNonNullableType(declared);
            if (signalType.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return [];
            const nested = this.publicMembers(signalType, checker);
            const value = nested.find((item) => item.getName() === 'value');
            const change = nested.find((item) => item.getName() === 'onChange');
            if (!value || !change || !checker.getSignaturesOfType(checker.getTypeOfSymbolAtLocation(change, target), ts.SignatureKind.Call).length) return [];
            const set = nested.find((item) => item.getName() === 'set');
            const setType = set && checker.getTypeOfSymbolAtLocation(set, target);
            const writable = setType && checker.getSignaturesOfType(setType, ts.SignatureKind.Call).length > 0;
            const name = member.getName();
            const item = {
              name, type: checker.typeToString(declared, target, ts.TypeFormatFlags.NoTruncation),
              read: `${name}.value: ${checker.typeToString(checker.getTypeOfSymbolAtLocation(value, target), target, ts.TypeFormatFlags.NoTruncation)}`,
              ...(writable ? { write: `${name}.set: ${checker.typeToString(setType, target, ts.TypeFormatFlags.NoTruncation)}` } : {}),
              ...(declared !== signalType ? { nullable: true } : {}),
            };
            return matchesFilter(`${item.name}\n${item.type}\n${item.read}\n${item.write ?? ''}`) ? [item] : [];
          }).sort((left, right) => Number(Boolean(right.write)) - Number(Boolean(left.write)) || left.name.localeCompare(right.name));
          if (signals.length) {
            result.totalSignals = signals.length;
            result.signals = signals.slice(0, 12).map((item) => ({ name: cap(item.name, 96), type: cap(item.type, 160), read: cap(item.read, 192),
              ...(item.write ? { write: cap(item.write, 192) } : {}), ...(item.nullable ? { nullable: true } : {}) }));
            while (Buffer.byteLength(JSON.stringify(result.signals)) > 2048 && result.signals.length) result.signals.pop();
            result.omittedSignals = signals.length - result.signals.length;
            if (result.omittedSignals) truncated = true;
          }
        }
        const members = publicMembers.map((member) => {
          const optional = member.flags & ts.SymbolFlags.Optional ? '?' : '';
          const signature = `${member.getName()}${optional}: ${checker.typeToString(checker.getTypeOfSymbolAtLocation(member, target), target, ts.TypeFormatFlags.NoTruncation)}`;
          const doc = ts.displayPartsToString(member.getDocumentationComment(checker));
          return { name: member.getName(), signature, documentation: doc };
        }).filter((member) => matchesFilter(`${member.name}\n${member.signature}\n${member.documentation}`))
          .sort((a, b) => nameRank(a.name) - nameRank(b.name) || a.name.localeCompare(b.name));
        result.totalMembers = members.length;
        result.members = members.slice(offset, offset + 12).map((member) => ({ name: cap(member.name, 96), signature: cap(member.signature, 240),
          ...(member.documentation ? { documentation: cap(member.documentation, 240) } : {}) }));
      }
    }
    if (offset + result.members.length < result.totalMembers) result.nextOffset = offset + result.members.length;
    if (truncated) result.truncated = true;
    // JSON escaping also consumes bytes, so enforce the final envelope budget.
    for (const member of [...result.members].reverse()) {
      if (Buffer.byteLength(JSON.stringify(result)) <= 8192) break;
      delete member.documentation; result.truncated = true;
    }
    // A nonempty remaining page must make progress; nextOffset never equals offset.
    while (Buffer.byteLength(JSON.stringify(result)) > 8192 && result.members.length > 1) {
      result.members.pop(); result.truncated = true;
      result.nextOffset = offset + result.members.length;
    }
    while (Buffer.byteLength(JSON.stringify(result)) > 8192 && result.signals?.length) {
      result.signals.pop(); result.omittedSignals = result.totalSignals - result.signals.length; result.truncated = true;
    }
    while (Buffer.byteLength(JSON.stringify(result)) > 8192) {
      const callable = [...(result.callables ?? [])].reverse().find((item) => item.parameters.length);
      if (!callable) break;
      callable.parameters.pop(); callable.omittedParameters++; result.truncated = true;
    }
    if (Buffer.byteLength(JSON.stringify(result)) > 8192) throw new DeviceError('invalid', 'api_response_too_large: API metadata cannot fit the bounded response; use a shorter expression or a narrower lookup');
    if (result.nextOffset !== undefined && result.nextOffset <= offset) throw new DeviceError('internal', 'api_pagination_stalled: API metadata could not produce a progressing member page; use a narrower lookup');
    return result;
  }

  parameterShape(symbol, target, checker, cap, budget, depth = 0) {
    const { ts } = this;
    const declared = checker.getTypeOfSymbolAtLocation(symbol, target);
    const declaration = symbol.valueDeclaration;
    const parameter = declaration && ts.isParameter(declaration) ? declaration : undefined;
    const item = { name: cap(symbol.getName(), 96), type: cap(checker.typeToString(declared, target, ts.TypeFormatFlags.NoTruncation), 160),
      optional: Boolean(symbol.flags & ts.SymbolFlags.Optional) || Boolean(parameter?.questionToken || parameter?.initializer),
      ...(parameter?.dotDotDotToken ? { rest: true } : {}) };
    return this.expandShape(item, declared, target, checker, cap, budget, depth);
  }

  expandShape(item, declared, target, checker, cap, budget, depth) {
    const { ts } = this;
    const type = checker.getNonNullableType(declared);
    if (type.isUnion()) { item.expansion = 'union'; return item; }
    const tuple = checker.isTupleType(type) ? type : undefined;
    if (tuple || checker.isArrayType(type)) {
      item.expansion = tuple ? 'tuple' : 'array';
      const elements = checker.getTypeArguments(type);
      item.totalElements = elements.length;
      if (depth >= 2 || !budget.remaining) {
        item.omittedElements = elements.length; item.expansion = depth >= 2 ? 'depth-limit' : 'field-budget';
        if (elements.length) budget.truncated = true;
        return item;
      }
      item.elements = [];
      for (const [i, element] of elements.slice(0, 8).entries()) {
        if (!budget.remaining) break;
        budget.remaining--;
        const label = tuple?.target.labeledElementDeclarations?.[i];
        const flags = tuple?.target.elementFlags[i] ?? ts.ElementFlags.Required;
        const shape = {
          name: cap(tuple ? label && ts.isIdentifier(label.name) ? label.name.text : String(i) : 'element', 96),
          type: cap(checker.typeToString(element, target, ts.TypeFormatFlags.NoTruncation), 160),
          optional: Boolean(flags & ts.ElementFlags.Optional),
          ...(flags & ts.ElementFlags.Variable ? { rest: true } : {}),
        };
        item.elements.push(this.expandShape(shape, element, target, checker, cap, budget, depth + 1));
      }
      item.omittedElements = elements.length - item.elements.length;
      if (item.omittedElements) budget.truncated = true;
      return item;
    }
    if (!(type.flags & ts.TypeFlags.Object) || checker.getSignaturesOfType(type, ts.SignatureKind.Call).length) return item;
    if (type.getSymbol()?.declarations?.some(ts.isClassDeclaration)) { item.expansion = 'class'; return item; }
    const properties = this.publicMembers(type, checker);
    item.totalProperties = properties.length;
    if (depth >= 2 || !budget.remaining) {
      item.omittedProperties = properties.length; item.expansion = depth >= 2 ? 'depth-limit' : 'field-budget';
      if (properties.length) budget.truncated = true;
      return item;
    }
    item.properties = [];
    for (const property of properties.slice(0, 8)) {
      if (!budget.remaining) break;
      budget.remaining--;
      item.properties.push(this.parameterShape(property, target, checker, cap, budget, depth + 1));
    }
    item.omittedProperties = properties.length - item.properties.length;
    if (item.omittedProperties) budget.truncated = true;
    return item;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true; this.service.dispose(); this.snapshots.clear();
  }

  format(diagnostic, severity) {
    const location = diagnostic.file && diagnostic.start !== undefined ? diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start) : undefined;
    return { code: diagnostic.code, line: Math.max(1, (location?.line ?? this.prefixLines) + 1 - this.prefixLines),
      column: (location?.character ?? 0) + 1, message: this.ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'), severity };
  }

  trustedDeclaration(declaration) {
    if (!declaration) return false;
    const file = actualPath(declaration.getSourceFile().fileName);
    return this.trustedFiles.has(file) || file.startsWith(this.sdkRoot + path.sep);
  }

  trustedType(type, checker) {
    const { ts } = this;
    const concrete = checker.getNonNullableType(type);
    if (concrete.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown)) return false;
    if (concrete.isUnionOrIntersection()) return concrete.types.every((part) => this.trustedType(part, checker));
    const symbol = concrete.getSymbol() ?? concrete.aliasSymbol;
    return symbol?.declarations?.some((declaration) => this.trustedDeclaration(declaration)) ?? false;
  }

  publicMembers(type, checker) {
    const { ts } = this;
    return checker.getPropertiesOfType(type).filter((member) => {
      const name = member.getName();
      if (name.startsWith('#') || name.startsWith('__@')) return false;
      return !member.declarations?.some((declaration) => Boolean(ts.getCombinedModifierFlags(declaration) & (ts.ModifierFlags.Private | ts.ModifierFlags.Protected)));
    }).sort((left, right) => left.getName().localeCompare(right.getName()));
  }

  missingMemberApi(diagnostic, checker) {
    const { ts } = this;
    if (![2339, 2551].includes(diagnostic.code) || !diagnostic.file || diagnostic.start === undefined) return undefined;
    let node = this.nodeAt(diagnostic.file, diagnostic.start);
    while (node && !ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) node = node.parent;
    if (!node) return undefined;
    const receiver = node.expression;
    const type = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
    if (!this.trustedType(type, checker)) return undefined;
    const members = this.publicMembers(type, checker);
    const lines = [`${checker.typeToString(type, receiver)} public API:`];
    for (const member of members.slice(0, 12)) {
      const value = checker.getTypeOfSymbolAtLocation(member, receiver);
      const optional = member.flags & ts.SymbolFlags.Optional ? '?' : '';
      lines.push(`${member.getName()}${optional}: ${checker.typeToString(value, receiver)}`);
    }
    if (members.length > 12) lines.push(`… ${members.length - 12} more public members`);
    const api = lines.join('\n');
    return api.length <= 1200 ? api : `${api.slice(0, 1199)}…`;
  }

  /** For a call whose callee is a declared, non-callable member of a trusted API object: the
   * member symbol and its receiver type. Undefined for anything dynamic or user-defined. */
  calledProperty(call, checker) {
    const { ts } = this;
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee) && !ts.isElementAccessExpression(callee)) return undefined;
    const receiver = checker.getNonNullableType(checker.getTypeAtLocation(callee.expression));
    if (!this.trustedType(receiver, checker)) return undefined;
    const name = ts.isPropertyAccessExpression(callee) ? callee.name.text
      : ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : undefined;
    if (!name) return undefined;
    const member = checker.getPropertyOfType(receiver, name);
    if (!member?.declarations?.some((declaration) => this.trustedDeclaration(declaration))) return undefined;
    const type = checker.getTypeOfSymbolAtLocation(member, callee);
    if (type.getCallSignatures().length) return undefined;
    return { member, receiver, type, name, callee };
  }

  /** `tracksInOrder()` on a Session: say it is a property and how to read it, before anything runs. */
  propertyCalledApi(diagnostic, checker) {
    const { ts } = this;
    if (![2349, 6234].includes(diagnostic.code) || !diagnostic.file || diagnostic.start === undefined) return undefined;
    let node = this.nodeAt(diagnostic.file, diagnostic.start);
    while (node && !ts.isCallExpression(node)) node = node.parent;
    if (!node) return undefined;
    const found = this.calledProperty(node, checker);
    if (!found) return undefined;
    const owner = checker.typeToString(found.receiver, found.callee.expression);
    const value = checker.typeToString(found.type, found.callee);
    const read = ts.isPropertyAccessExpression(found.callee) ? found.callee.getText() : `${found.callee.expression.getText()}.${found.name}`;
    const methods = this.publicMembers(found.receiver, checker)
      .filter((m) => checker.getTypeOfSymbolAtLocation(m, found.callee).getCallSignatures().length).map((m) => m.getName());
    return `${found.name} is a property of ${owner} (${value}), not a method: read it without parentheses, ${read}.`
      + (methods.length ? ` ${owner} methods: ${methods.slice(0, 14).join(', ')}${methods.length > 14 ? ', …' : ''}.` : '');
  }

  /** Suggest a read only when a real SDK Prop's declared value fits the primitive argument. */
  propertyValueApi(diagnostic, checker) {
    const { ts } = this;
    if (![2345, 2769].includes(diagnostic.code) || !diagnostic.file || diagnostic.start === undefined) return undefined;
    let node = this.nodeAt(diagnostic.file, diagnostic.start);
    while (node && !ts.isCallExpression(node)) node = node.parent;
    if (!node) return undefined;
    const i = node.arguments.findIndex((argument) => diagnostic.start >= argument.getStart() && diagnostic.start < argument.getEnd());
    const argument = node.arguments[i];
    if (!argument || ts.isSpreadElement(argument)) return undefined;
    const parameter = checker.getResolvedSignature(node)?.getParameters()[i];
    const expected = checker.getContextualType(argument) ?? (parameter && checker.getTypeOfSymbolAtLocation(parameter, argument));
    const primitive = (type) => (type.isUnion() ? type.types.every(primitive)
      : Boolean(type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike
        | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike | ts.TypeFlags.Null | ts.TypeFlags.Undefined)));
    if (!expected || !primitive(expected)) return undefined;
    const type = checker.getNonNullableType(checker.getTypeAtLocation(argument));
    const value = checker.getPropertyOfType(type, 'value');
    if (!value?.declarations?.some((declaration) => this.trustedDeclaration(declaration)
      && actualPath(declaration.getSourceFile().fileName).startsWith(this.sdkRoot + path.sep)
      && ts.isInterfaceDeclaration(declaration.parent) && declaration.parent.name.text === 'Prop')) return undefined;
    const valueType = checker.getTypeOfSymbolAtLocation(value, argument);
    if (!checker.isTypeAssignableTo(checker.getNonNullableType(valueType), expected)) return undefined;
    const expression = argument.getText(diagnostic.file);
    const read = expression.length <= 160 ? `(${expression}).value` : 'the property’s .value';
    const lines = [
      `${checker.typeToString(type, argument)} is an SDK live property, not its current value.`,
      `Read ${read} (${checker.typeToString(valueType, argument)}); it may be undefined until loaded. Validate presence before calling the API, and require a nonempty string when an ID is needed.`,
    ];
    if (ts.isPropertyAccessExpression(argument) || ts.isElementAccessExpression(argument)) {
      const receiver = argument.expression;
      const receiverType = checker.getNonNullableType(checker.getTypeAtLocation(receiver));
      const channel = (candidate) => candidate.isClassOrInterface() && (
        candidate.getSymbol()?.declarations?.some((declaration) => actualPath(declaration.getSourceFile().fileName).startsWith(this.sdkRoot + path.sep)
          && ts.isClassDeclaration(declaration) && declaration.name?.text === 'Channel') === true
        || (checker.getBaseTypes(candidate) ?? []).some(channel));
      const id = this.publicMembers(receiverType, checker).find((member) => member.getName() === 'id');
      const nodeId = id?.declarations?.some((declaration) => actualPath(declaration.getSourceFile().fileName).startsWith(this.sdkRoot + path.sep)
        && ts.isClassDeclaration(declaration.parent) && declaration.parent.name?.text === 'Node');
      const receiverText = receiver.getText(diagnostic.file);
      if (id && nodeId && channel(receiverType) && checker.getTypeOfSymbolAtLocation(id, receiver).flags === ts.TypeFlags.String && receiverText.length <= 160) {
        lines.push(`For re-resolving this channel by identity, prefer (${receiverText}).id (declared string, the channel's engine path identifier). Do not substitute it for other property values.`);
      }
    }
    const api = lines.join('\n');
    return api.length <= 1200 ? api : `${api.slice(0, 1199)}…`;
  }

  locallyExtended(access, checker) {
    const { ts } = this;
    const member = (node) => (ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : undefined);
    const name = member(access); if (!name) return false;
    const symbol = checker.getSymbolAtLocation(access.expression);
    const sameReceiver = (node) => node.getText() === access.expression.getText() || (symbol !== undefined && checker.getSymbolAtLocation(node) === symbol);
    let extended = false;
    const visit = (node) => {
      if (extended || node.getStart() >= access.getStart()) return;
      if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken
        && (ts.isPropertyAccessExpression(node.left) || ts.isElementAccessExpression(node.left))
        && member(node.left) === name && sameReceiver(node.left.expression)) extended = true;
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.expression.getText() === 'Object' && node.arguments[0] && sameReceiver(node.arguments[0])) {
        const data = node.arguments[1];
        if (node.expression.name.text === 'defineProperty' && data && ts.isStringLiteralLike(data) && data.text === name) extended = true;
        if (node.expression.name.text === 'assign' && node.arguments.slice(1).some((argument) => ts.isObjectLiteralExpression(argument)
          && argument.properties.some((property) => property.name && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))
            && property.name.text === name))) extended = true;
      }
      ts.forEachChild(node, visit);
    };
    visit(access.getSourceFile()); return extended;
  }

  /** Only promote a proven impossible equality involving the SDK's real property types.
   * The TS diagnostic supplies the no-overlap proof (including flow analysis in callbacks).
   * Unknown/any operands, presence tests, property identity, and general JS comparisons keep
   * their existing behavior. In particular, do not assume args.uid is a primitive.
   */
  propertyComparisonApi(diagnostic, checker) {
    const { ts } = this;
    if (diagnostic.code !== 2367 || !diagnostic.file || diagnostic.start === undefined) return undefined;
    let node = this.nodeAt(diagnostic.file, diagnostic.start);
    while (node && !ts.isBinaryExpression(node)) node = node.parent;
    // Loose equality can intentionally coerce objects; its TS diagnostic stays advisory.
    if (!node || ![ts.SyntaxKind.EqualsEqualsEqualsToken,
      ts.SyntaxKind.ExclamationEqualsEqualsToken].includes(node.operatorToken.kind)) return undefined;
    const isProperty = (type) => {
      if (type.isUnion()) return type.types.length > 0 && type.types.every(isProperty);
      if (!(type.flags & ts.TypeFlags.Object)) return false;
      return type.getSymbol()?.declarations?.some((declaration) =>
        actualPath(declaration.getSourceFile().fileName).startsWith(this.sdkRoot + path.sep)
        && ts.isInterfaceDeclaration(declaration)
        && ['Prop', 'WritableProp'].includes(declaration.name.text)) === true;
    };
    const isPrimitive = (type) => type.isUnion() ? type.types.every(isPrimitive)
      : Boolean(type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike
        | ts.TypeFlags.BigIntLike | ts.TypeFlags.ESSymbolLike));
    const left = checker.getTypeAtLocation(node.left);
    const right = checker.getTypeAtLocation(node.right);
    const property = isProperty(checker.getNonNullableType(left)) && isPrimitive(right) ? node.left
      : isProperty(checker.getNonNullableType(right)) && isPrimitive(left) ? node.right : undefined;
    if (!property) return undefined;
    return 'This SDK live property is an object, not its current value. Compare property.value instead; its value may be undefined until loaded.';
  }

  typesMayOverlap(actual, expected, checker) {
    const { ts } = this;
    const uncertain = ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.TypeParameter;
    if ((actual.flags | expected.flags) & uncertain) return true;
    if (actual.isUnion()) return actual.types.some((part) => this.typesMayOverlap(part, expected, checker));
    if (expected.isUnion()) return expected.types.some((part) => this.typesMayOverlap(actual, part, checker));
    if (checker.isTypeAssignableTo(actual, expected) || checker.isTypeAssignableTo(expected, actual)) return true;
    // A promise where a value is expected is a forgotten await, not a structural object that may
    // grow fields: context.track("x") without await handed to playlistFor() crashes every time.
    const promised = (type) => type.getSymbol()?.getName() === 'Promise';
    if (promised(actual) !== promised(expected)) return false;
    // Structural objects can acquire fields through general JS code.
    return Boolean((actual.flags & ts.TypeFlags.Object) && (expected.flags & ts.TypeFlags.Object));
  }

  argumentMayMatch(diagnostic, call, checker) {
    const { ts } = this;
    const position = diagnostic.start;
    const argumentIndex = call.arguments.findIndex((argument) => position >= argument.getStart() && position < argument.getEnd());
    if (argumentIndex < 0) return true; // Ambiguous overload/error location remains advisory.
    const argument = call.arguments[argumentIndex];
    if (ts.isSpreadElement(argument)) return true;
    if (diagnostic.code === 2322 && diagnostic.file) {
      let property = this.nodeAt(diagnostic.file, position);
      while (property && property !== argument && !ts.isPropertyAssignment(property) && !ts.isShorthandPropertyAssignment(property)) property = property.parent;
      if (property && (ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property))
        && ts.isObjectLiteralExpression(property.parent) && (ts.isIdentifier(property.name) || ts.isStringLiteralLike(property.name))) {
        const contextual = checker.getContextualType(property.parent);
        const member = contextual && checker.getPropertyOfType(checker.getNonNullableType(contextual), property.name.text);
        if (member) {
          const actual = checker.getTypeAtLocation(ts.isPropertyAssignment(property) ? property.initializer : property.name);
          return this.typesMayOverlap(actual, checker.getTypeOfSymbolAtLocation(member, property), checker);
        }
      }
    }
    let expected = checker.getContextualType(argument);
    if (!expected) {
      const parameter = checker.getResolvedSignature(call)?.getParameters()[argumentIndex];
      if (parameter) expected = checker.getTypeOfSymbolAtLocation(parameter, argument);
    }
    return !expected || this.typesMayOverlap(checker.getTypeAtLocation(argument), expected, checker);
  }

  confidentApiError(diagnostic, checker) {
    const { ts } = this;
    if (!diagnostic.file || diagnostic.start === undefined || diagnostic.start < this.prefix.length) return false;
    const token = this.nodeAt(diagnostic.file, diagnostic.start);
    if (diagnostic.code === 2367) return this.propertyComparisonApi(diagnostic, checker) !== undefined;
    if (diagnostic.code === 2339 || diagnostic.code === 2551) {
      // A member that does not exist on a proven API object is a hard failure whether it is called
      // or read: a guessed method crashes, a guessed property reads undefined and the script goes
      // on with nothing. Extending a dynamic object is JS; an optional access (`s.plugins?.query`)
      // can intentionally probe a capability and stays advisory.
      let node = token;
      while (node && !ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) node = node.parent;
      if (!node) return false;
      for (let p = node; p && (ts.isPropertyAccessExpression(p) || ts.isElementAccessExpression(p) || ts.isCallExpression(p)); p = p.parent) {
        if (p.questionDotToken) return false; // `s.plugins?.query`: a probe, by design
      }
      if (this.locallyExtended(node, checker)) return false;
      return this.trustedType(checker.getTypeAtLocation(node.expression), checker);
    }
    // TS2353/2561 identify an excess object-literal property at the declared API boundary.
    // Ignoring it can silently select an SDK default; user functions remain advisory.
    if (![2322, 2345, 2349, 2353, 2554, 2555, 2561, 2769, 6234].includes(diagnostic.code)) return false;
    let node = token;
    while (node && !ts.isCallExpression(node)) {
      if (ts.isFunctionLike(node)) return false; // a user callback's own body is not an API argument failure
      node = node.parent;
    }
    if (!node || !ts.isCallExpression(node)) return false;
    if ((ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression)) && this.locallyExtended(node.expression, checker)) return false;
    if (diagnostic.code === 2349 || diagnostic.code === 6234) {
      // `s.tracksInOrder()` on an SDK object: the property is declared, just not callable (6234 is
      // TypeScript's code for a called getter). The callee's own type (Track[]) is a plain array,
      // so judge the receiver and the declaration.
      return this.trustedType(checker.getTypeAtLocation(node.expression), checker) || this.calledProperty(node, checker) !== undefined;
    }
    if ([2322, 2345, 2769].includes(diagnostic.code) && this.argumentMayMatch(diagnostic, node, checker)) return false;
    return this.trustedDeclaration(checker.getResolvedSignature(node)?.declaration);
  }
}
