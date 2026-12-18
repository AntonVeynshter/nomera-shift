import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { requireValue } from './errors.mjs';
import { noSymlinkPath, checkPathIdentities } from './paths.mjs';
import { createSourceManifestVerifier } from './game-source-manifest.mjs';

const MAX_ENTRY_BYTES = 8 * 1024 * 1024;
const ENTRY_DEFAULTS = Object.freeze({
  module: 'game-session.mjs',
  argsModule: 'game-session-args.mjs',
  configModule: 'machine-config.mjs',
});
const plain = value => value !== null && typeof value === 'object' &&
  !Array.isArray(value) && [Object.prototype, null].includes(Object.getPrototypeOf(value));
const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);

function localAbsolute(value) {
  requireValue(typeof value === 'string' && value.length > 0 && value.length <= 32768 &&
    !/[\x00-\x1f\x7f]/.test(value) && path.isAbsolute(value) && !/^[\\/]{2}/.test(value),
  'GAME_TOOLBOX_PROFILE_INVALID', 'Configure an absolute local package or configuration path.');
  return path.resolve(value);
}

function relativeModule(value, comparison = false) {
  const pattern = comparison
    ? /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.(?:cjs|mjs)$/
    : /^(?:[A-Za-z0-9_-][A-Za-z0-9._-]*\/)*[A-Za-z0-9_-][A-Za-z0-9._-]*\.mjs$/;
  requireValue(typeof value === 'string' && value.length <= 256 &&
    pattern.test(value) && value.split('/').every(part => part !== '.' && part !== '..'),
  'GAME_TOOLBOX_PROFILE_INVALID', comparison
    ? 'Configure a relative .cjs or .mjs comparison entry inside the trusted package.'
    : 'Configure a relative .mjs entry inside the trusted package.');
  return value;
}

function sameFile(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs;
}

function pinnedEntry(root, relative, expected) {
  const file = path.resolve(root, ...relative.split('/'));
  const identities = noSymlinkPath(path.parse(root).root, file);
  const named = fs.lstatSync(file, { bigint: true });
  requireValue(named.isFile() && named.size > 0n && named.size <= BigInt(MAX_ENTRY_BYTES),
    'GAME_TOOLBOX_ENTRY_INVALID', 'The selected package entry must be a bounded regular file.');
  const descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const opened = fs.fstatSync(descriptor, { bigint: true });
    requireValue(sameFile(named, opened), 'GAME_TOOLBOX_ENTRY_CHANGED',
      'The selected package entry changed while opening it.');
    const bytes = Buffer.alloc(Number(named.size));
    let offset = 0;
    while (offset < bytes.length) {
      const count = fs.readSync(descriptor, bytes, offset, bytes.length - offset, offset);
      if (count === 0) break;
      offset += count;
    }
    requireValue(offset === bytes.length &&
      sameFile(named, fs.fstatSync(descriptor, { bigint: true })) &&
      sameFile(named, fs.lstatSync(file, { bigint: true })),
    'GAME_TOOLBOX_ENTRY_CHANGED', 'The selected package entry changed while checking it.');
    checkPathIdentities(identities);
    requireValue(createHash('sha256').update(bytes).digest('hex') === expected,
      'GAME_TOOLBOX_SHA256_MISMATCH', 'The selected package entry does not match its approved SHA-256.');
    return { file, identities };
  } finally {
    fs.closeSync(descriptor);
  }
}

const commonJS = createRequire(import.meta.url);
const CJS_VERSION_FENCE = Symbol.for('shift.game-toolbox.cjs-entry-versions.v1');
const PACKAGE_VERSION_FENCE = Symbol.for('shift.game-toolbox.package-versions.v1');

function canonicalEntryKey(file) {
  const resolved = fs.realpathSync.native(file);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function reserveComparisonVersion(entry) {
  if (!entry || !entry.relative.endsWith('.cjs')) return;
  const key = canonicalEntryKey(entry.file);
  let versions = globalThis[CJS_VERSION_FENCE];
  if (versions === undefined) {
    versions = new Map();
    Object.defineProperty(globalThis, CJS_VERSION_FENCE, { value: versions });
  }
  requireValue(versions instanceof Map, 'GAME_TOOLBOX_VERSION_CHANGED',
    'The comparison module version cannot be verified in this process. Use a fresh process and immutable package path.');
  const known = versions.get(key);
  requireValue(known === undefined || known === entry.expected, 'GAME_TOOLBOX_VERSION_CHANGED',
    'This comparison entry path already selected a different version. Use a new immutable package path or fresh process.');
  if (known === undefined) {
    // CJS ignores the import URL query for its underlying require cache. An
    // untracked prior require cannot be certified from the file's current bytes.
    const alreadyCached = Object.keys(commonJS.cache).some(file => {
      try { return canonicalEntryKey(file) === key; }
      catch { return false; }
    });
    requireValue(!alreadyCached, 'GAME_TOOLBOX_VERSION_CHANGED',
      'The comparison entry was already loaded without this version pin. Use a fresh process or a new immutable package path.');
    // Reserve before any entry import, including concurrent provider creation.
    // A failed import keeps this conservative fence; no require cache is cleared.
    versions.set(key, entry.expected);
  }
}

function reservePackageVersion(selection, manifest) {
  const canonical = canonicalEntryKey(selection.root);
  // Darwin may use a case-insensitive volume. Conservatively share one root
  // reservation for casing aliases without changing the existing CJS fence.
  const key = process.platform === 'darwin' ? canonical.toLowerCase() : canonical;
  const version = manifest ? 'manifest:' + manifest.manifestSha256 : 'legacy';
  let versions = globalThis[PACKAGE_VERSION_FENCE];
  if (versions === undefined) {
    versions = new Map();
    Object.defineProperty(globalThis, PACKAGE_VERSION_FENCE, { value: versions });
  }
  requireValue(versions instanceof Map, 'GAME_TOOLBOX_VERSION_CHANGED',
    'The package version cannot be verified in this process. Use a fresh process and immutable package path.');
  const known = versions.get(key);
  requireValue(known === undefined || known === version, 'GAME_TOOLBOX_VERSION_CHANGED',
    'This package root already selected another manifest or loading mode. Use a new immutable package path or fresh process.');
  // Reserve legacy mode too: a later manifest must not certify dependencies
  // already loaded by Shift without that manifest. Failures keep the fence.
  // This registry does not observe unrelated prior ESM imports or seal files.
  if (known === undefined) versions.set(key, version);
}

function configured(profile) {
  const selected = profile?.game?.toolbox;
  requireValue(plain(selected), 'GAME_TOOLBOX_NOT_CONFIGURED',
    'Configure the project game Toolbox provider before selecting this compatibility adapter.');
  requireValue(Object.keys(selected).every(key =>
    ['root', 'module', 'argsModule', 'configModule', 'compareModule', 'activityModule', 'configFile', 'sha256', 'sourceManifest'].includes(key)),
  'GAME_TOOLBOX_PROFILE_INVALID', 'The Toolbox provider contains an unsupported setting.');
  const root = localAbsolute(selected.root);
  const configFile = localAbsolute(selected.configFile);
  const rootIdentities = noSymlinkPath(path.parse(root).root, root);
  requireValue(fs.lstatSync(root).isDirectory(), 'GAME_TOOLBOX_PROFILE_INVALID',
    'The trusted package root must be a directory.');
  requireValue(plain(selected.sha256), 'GAME_TOOLBOX_PROFILE_INVALID',
    'Pin each selected package entry with its SHA-256.');
  const selections = Object.entries(ENTRY_DEFAULTS);
  if (hasOwn(selected, 'compareModule')) selections.push(['compareModule', selected.compareModule]);
  if (hasOwn(selected, 'activityModule')) selections.push(['activityModule', selected.activityModule]);
  const entries = selections.map(([field, fallback]) => {
    const relative = relativeModule(selected[field] ?? fallback, field === 'compareModule');
    const expected = selected.sha256[relative];
    requireValue(typeof expected === 'string' && /^[a-fA-F0-9]{64}$/.test(expected),
      'GAME_TOOLBOX_PROFILE_INVALID', 'Every selected package entry needs an explicit SHA-256.');
    return { field, relative, expected: expected.toLowerCase() };
  });
  requireValue(new Set(entries.map(entry => process.platform === 'win32'
    ? entry.relative.toLowerCase() : entry.relative)).size === entries.length,
  'GAME_TOOLBOX_PROFILE_INVALID', 'Select distinct runtime, argument, configuration and optional capability entries.');
  return { root, configFile, rootIdentities, entries,
    manifestConfigured: hasOwn(selected, 'sourceManifest'), sourceManifest: selected.sourceManifest };
}

function operationCommand(operation) {
  requireValue(typeof operation === 'string' && /^[a-z][a-z0-9-]{0,63}$/.test(operation) &&
    !operation.startsWith('game-'),
  'GAME_TOOLBOX_OPERATION_INVALID', 'Select a game operation without the game- prefix.');
  return 'game-' + operation;
}

function storedRunOperand(value) {
  requireValue(typeof value === 'string' && value.trim().length > 0 &&
    value.length <= 2048 && Buffer.byteLength(value) <= 4096 &&
    !/\p{Cc}/u.test(value) && !value.split(/[\\/]/).includes('..') &&
    (value === 'last' || (path.isAbsolute(value) && !/^[\\/]{2}/.test(value) &&
      (process.platform !== 'win32' || /^[A-Za-z]:[\\/]/.test(value)))),
  'GAME_ARGUMENTS_INVALID',
  'Stored-run operands must be absolute local paths or last, without control characters or parent traversal, within 2048 characters and 4096 UTF-8 bytes.');
  return value;
}

function validateCompareArgs(args) {
  requireValue(plain(args) && Reflect.ownKeys(args).length === 2 &&
    hasOwn(args, 'left') && hasOwn(args, 'right'),
  'GAME_ARGUMENTS_INVALID', 'Comparison accepts only left and right.');
  return { left: storedRunOperand(args.left), right: storedRunOperand(args.right) };
}

function parseCompareArgs(argv) {
  requireValue(Array.isArray(argv) && argv.length === 4 && argv.every(value => typeof value === 'string'),
    'GAME_ARGUMENTS_INVALID', 'Use --left PATH_OR_LAST and --right PATH_OR_LAST exactly once each.');
  const args = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index] === '--left' ? 'left' : argv[index] === '--right' ? 'right' : null;
    requireValue(key !== null && !hasOwn(args, key), 'GAME_ARGUMENTS_INVALID',
      'Use --left PATH_OR_LAST and --right PATH_OR_LAST exactly once each.');
    args[key] = argv[index + 1];
  }
  return validateCompareArgs(args);
}

function compareDescriptor() {
  const operand = {
    type: 'string', minLength: 1, maxLength: 2048,
    description: 'Absolute local file path or last; at most 4096 UTF-8 bytes, without controls or parent traversal.',
  };
  return {
    operation: 'compare', command: 'run-compare',
    description: 'Compare two completed stored run files. Missing metrics remain unknown; recorded condition comparability does not verify source revision or build identity.',
    inputSchema: { type: 'object', properties: { left: { ...operand }, right: { ...operand } },
      required: ['left', 'right'], additionalProperties: false },
    writes: false,
    help: 'nomera-shift game compare --left ABSOLUTE_FILE_OR_LAST --right ABSOLUTE_FILE_OR_LAST. Uses only the current trusted runCompare scope; no native game operation.',
    example: { left: 'last', right: 'last' },
  };
}

function validateRunReportArgs(args) {
  requireValue(plain(args) && Reflect.ownKeys(args).length === 1 && hasOwn(args, 'run'),
    'GAME_ARGUMENTS_INVALID', 'A saved run report accepts only run.');
  return { run: storedRunOperand(args.run) };
}

function parseRunReportArgs(argv) {
  requireValue(Array.isArray(argv) && argv.length === 2 && argv[0] === '--run' &&
    typeof argv[1] === 'string',
  'GAME_ARGUMENTS_INVALID', 'Use --run ABSOLUTE_PATH_OR_LAST exactly once.');
  return validateRunReportArgs({ run: argv[1] });
}

function runReportDescriptor() {
  return {
    operation: 'run-report', command: 'run-report',
    description: 'Read one completed stored run through the existing report reader. Missing metrics remain unknown; saved evidence does not establish a current game or run acceptance.',
    inputSchema: { type: 'object', properties: { run: {
      type: 'string', minLength: 1, maxLength: 2048,
      description: 'Absolute local file path or last; at most 4096 UTF-8 bytes, without controls or parent traversal.',
    } }, required: ['run'], additionalProperties: false },
    writes: false,
    help: 'nomera-shift game run-report --run ABSOLUTE_FILE_OR_LAST. Uses only the current trusted runCompare scope; no native game operation.',
    example: { run: 'last' },
  };
}

function validateOwnerStatusArgs(args) {
  requireValue(plain(args) && Reflect.ownKeys(args).length === 0,
    'GAME_ARGUMENTS_INVALID', 'Owner status accepts no provider arguments.');
  return {};
}

function parseOwnerStatusArgs(argv) {
  requireValue(Array.isArray(argv) && argv.length === 0,
    'GAME_ARGUMENTS_INVALID', 'Owner status accepts no provider options.');
  return {};
}

function ownerStatusDescriptor() {
  return {
    operation: 'owner-status', command: 'run-owner',
    description: 'Observe machine-wide game/build ownership and activity through the existing read-only inspector. Its classification does not grant native control.',
    inputSchema: { type: 'object', properties: {}, required: [], additionalProperties: false },
    writes: false,
    help: 'nomera-shift game owner-status --project PATH. Uses the selected machine activity namespace with readOnly:true; does not claim, launch, attach or close a game.',
    example: {},
  };
}

function preparePackage(profile) {
  const selection = configured(profile);
  const manifest = selection.manifestConfigured ? createSourceManifestVerifier({
    root: selection.root, specification: selection.sourceManifest,
    entries: selection.entries, configFile: selection.configFile,
  }) : null;
  const assertPackage = () => {
    checkPathIdentities(selection.rootIdentities);
    if (manifest) manifest.check();
    return selection.entries.map(entry => ({
      ...entry, ...pinnedEntry(selection.root, entry.relative, entry.expected),
    }));
  };
  return { selection, manifest, assertPackage };
}

/**
 * Content-only preflight of a trusted profile's selected source package.
 * No package import, configuration loader or execution/cache reservation occurs.
 * A successful report cannot establish dynamic dependency coverage or loadability.
 */
export function inspectToolboxGameSource(profile) {
  const { manifest, assertPackage } = preparePackage(profile);
  const entries = assertPackage();
  return {
    ok: true, kind: 'game-toolbox-source-report',
    mode: manifest ? 'declared-file-manifest' : 'entry-pins-only',
    manifestSha256: manifest?.manifestSha256 ?? null,
    declaredFileCount: manifest?.fileCount ?? null,
    declaredBytes: manifest?.totalBytes ?? null,
    directEntryCount: entries.length, declaredInventoryVerified: manifest !== null,
    dependencyClosureVerified: false, moduleImportsPerformed: false,
    configurationLoaded: false, executionFenceReserved: false, nativeAcceptance: false,
  };
}

/**
 * Compatibility bridge to an immutable, project-selected Toolbox installation.
 * The three required entries and optional comparison/activity entries are SHA-pinned.
 * An optional source manifest additionally checks its explicitly declared files;
 * dynamic dependency coverage and immutable deployment remain publisher duties.
 * The adapter does not call loadMachine or executeGame during creation or
 * description; imports still evaluate the trusted modules' initialization.
 */
export async function createToolboxGameProvider(profile) {
  const { selection, manifest, assertPackage } = preparePackage(profile);
  const entries = assertPackage();
  reservePackageVersion(selection, manifest);
  reserveComparisonVersion(entries.find(entry => entry.field === 'compareModule'));
  // Check every direct entry before importing any of them. Versioned immutable
  // package roots are required because Node caches relative transitive imports.
  const modules = {};
  for (const entry of entries) {
    const url = pathToFileURL(entry.file);
    url.searchParams.set('shift-sha256', entry.expected);
    modules[entry.field] = await import(url.href);
  }
  assertPackage();
  const runtime = modules.module;
  const argumentsModule = modules.argsModule;
  const configurationModule = modules.configModule;
  const comparisonNamespace = modules.compareModule;
  const comparisonModule = comparisonNamespace &&
    (typeof comparisonNamespace.execute === 'function' && typeof comparisonNamespace.render === 'function'
      ? comparisonNamespace : comparisonNamespace.default);
  if (comparisonNamespace) requireValue(typeof comparisonModule?.execute === 'function' &&
    typeof comparisonModule?.render === 'function', 'GAME_TOOLBOX_CONTRACT_INVALID',
  'The configured comparison module must export execute and render.');
  // Existing compare-only modules remain valid. Single-run reading is an
  // additional capability, advertised only when both source exports exist.
  const runReportSupported = typeof comparisonModule?.makeReader === 'function' &&
    typeof comparisonModule?.readRun === 'function';
  const activityModule = modules.activityModule;
  if (activityModule) requireValue(typeof activityModule.inspectMachineActivity === 'function' &&
    typeof activityModule.activityText === 'function', 'GAME_TOOLBOX_CONTRACT_INVALID',
  'The configured activity module must export inspectMachineActivity and activityText.');
  requireValue(typeof runtime.executeGame === 'function' &&
    typeof argumentsModule.parseGameArgs === 'function' &&
    typeof argumentsModule.validateGameArgs === 'function' &&
    typeof configurationModule.loadMachine === 'function' &&
    Array.isArray(argumentsModule.GAME_TOOLS) && argumentsModule.GAME_TOOLS.length > 0 &&
    argumentsModule.GAME_TOOLS.length <= 64,
  'GAME_TOOLBOX_CONTRACT_INVALID', 'The trusted package does not expose the supported game contract.');
  const definitions = new Map();
  for (const definition of argumentsModule.GAME_TOOLS) {
    requireValue(plain(definition) && /^game-[a-z][a-z0-9-]{0,63}$/.test(definition.command) &&
      typeof definition.description === 'string' && plain(definition.properties) &&
      Array.isArray(definition.required) && !definitions.has(definition.command),
    'GAME_TOOLBOX_CONTRACT_INVALID', 'The trusted package game catalogue is invalid.');
    definitions.set(definition.command, definition);
  }
  requireValue(!definitions.has('game-compare'), 'GAME_TOOLBOX_CONTRACT_INVALID',
    'The game catalogue conflicts with the separately configured comparison capability.');
  requireValue(!definitions.has('game-run-report'), 'GAME_TOOLBOX_CONTRACT_INVALID',
    'The game catalogue conflicts with the separately configured saved-run report capability.');
  requireValue(!definitions.has('game-owner-status'), 'GAME_TOOLBOX_CONTRACT_INVALID',
    'The game catalogue conflicts with the separately configured owner-status capability.');
  function selectedCommand(operation) {
    if (operation === 'run-report') {
      requireValue(runReportSupported, 'GAME_TOOLBOX_OPERATION_UNSUPPORTED',
        'Configure and pin a comparison module with makeReader and readRun before requesting a saved run report.');
      return 'run-report';
    }
    if (operation === 'owner-status') {
      requireValue(activityModule, 'GAME_TOOLBOX_OPERATION_UNSUPPORTED',
        'Configure and pin an activity module before requesting owner status.');
      return 'run-owner';
    }
    if (operation === 'compare') {
      requireValue(comparisonModule, 'GAME_TOOLBOX_OPERATION_UNSUPPORTED',
        'Configure and pin a comparison module before requesting compare.');
      return 'run-compare';
    }
    const command = operationCommand(operation);
    requireValue(definitions.has(command), 'GAME_TOOLBOX_OPERATION_UNSUPPORTED',
      'The selected game operation is absent from the trusted package.');
    return command;
  }
  function descriptor(definition) {
    return structuredClone({
      operation: definition.command.slice(5),
      command: definition.command,
      description: definition.description,
      inputSchema: {
        type: 'object',
        properties: definition.properties,
        required: definition.required,
        additionalProperties: false,
      },
      writes: definition.writes !== false,
      help: definition.help ?? '',
      example: definition.example ?? {},
    });
  }
  return Object.freeze({
    parse(operation, argv) {
      assertPackage();
      const command = selectedCommand(operation);
      return operation === 'run-report' ? parseRunReportArgs(argv) :
        operation === 'owner-status' ? parseOwnerStatusArgs(argv) :
        operation === 'compare' ? parseCompareArgs(argv) : argumentsModule.parseGameArgs(command, argv);
    },
    validate(operation, args) {
      assertPackage();
      const command = selectedCommand(operation);
      return operation === 'run-report' ? validateRunReportArgs(args) :
        operation === 'owner-status' ? validateOwnerStatusArgs(args) :
        operation === 'compare' ? validateCompareArgs(args) : argumentsModule.validateGameArgs(command, args);
    },
    async execute(operation, args) {
      assertPackage();
      const command = selectedCommand(operation);
      const normalized = operation === 'run-report' ? validateRunReportArgs(args) :
        operation === 'owner-status' ? validateOwnerStatusArgs(args) :
        operation === 'compare' ? validateCompareArgs(args) : argumentsModule.validateGameArgs(command, args);
      // Reload the exact project-selected config on every execution, including
      // legitimate atomic updates. Never merge caller values into it.
      const identities = noSymlinkPath(path.parse(selection.configFile).root, selection.configFile);
      const config = await configurationModule.loadMachine(selection.configFile);
      checkPathIdentities(identities);
      assertPackage();
      if (operation === 'owner-status') {
        // Reuse the read-only collector, never the shell route whose default
        // inspection can remember observed builds. No caller options are merged.
        const observation = await activityModule.inspectMachineActivity(config, { readOnly: true });
        requireValue(plain(observation), 'GAME_TOOLBOX_RESPONSE_INVALID',
          'The activity module returned an invalid structured observation.');
        assertPackage();
        const text = await activityModule.activityText(observation);
        requireValue(typeof text === 'string', 'GAME_TOOLBOX_RESPONSE_INVALID',
          'The activity module returned an invalid text observation.');
        return { text, code: 0, structuredContent: observation };
      }
      if (operation === 'run-report') {
        requireValue(plain(config?.runCompare), 'RUN_COMPARE_NOT_CONFIGURED',
          'Configure an explicit trusted runCompare scope before reading a stored run.');
        const reader = await comparisonModule.makeReader(config);
        assertPackage();
        const report = await comparisonModule.readRun(reader, normalized.run);
        requireValue(plain(report), 'GAME_TOOLBOX_RESPONSE_INVALID',
          'The stored-run reader returned an invalid structured report.');
        assertPackage();
        return {
          text: 'Saved run report. Missing metrics remain unknown; this read does not establish a live game or accept a run.',
          code: 0, structuredContent: report,
        };
      }
      if (operation === 'compare') {
        requireValue(plain(config?.runCompare), 'RUN_COMPARE_NOT_CONFIGURED',
          'Configure an explicit trusted runCompare scope before comparing stored runs.');
        // Execute/render are the existing source core, not its CLI or usage
        // wrapper. Original failures and the structured comparison are retained.
        const comparison = await comparisonModule.execute(normalized.left, normalized.right, config);
        requireValue(plain(comparison), 'GAME_TOOLBOX_RESPONSE_INVALID',
          'The comparison module returned an invalid structured result.');
        assertPackage();
        const text = await comparisonModule.render(comparison);
        requireValue(typeof text === 'string', 'GAME_TOOLBOX_RESPONSE_INVALID',
          'The comparison module returned an invalid text result.');
        // A completed comparison is not verification or acceptance of either run.
        return { text, code: 0, structuredContent: comparison };
      }
      // Leave backend errors intact, including unknown-mutation outcome fields.
      // The public Shift formatter owns their bounded safe projection.
      const result = await runtime.executeGame(command, normalized, { config });
      requireValue(plain(result) && typeof result.text === 'string' && Number.isInteger(result.code),
        'GAME_TOOLBOX_RESPONSE_INVALID', 'The game provider returned an invalid response.');
      return {
        text: result.text,
        code: result.code,
        ...(hasOwn(result, 'structuredContent') ? { structuredContent: result.structuredContent } : {}),
        ...(hasOwn(result, 'content') ? { content: result.content } : {}),
      };
    },
    describe(operation) {
      assertPackage();
      if (operation === undefined) {
        const catalogue = [...definitions.values()].map(descriptor);
        if (comparisonModule) catalogue.push(compareDescriptor());
        if (runReportSupported) catalogue.push(runReportDescriptor());
        if (activityModule) catalogue.push(ownerStatusDescriptor());
        return catalogue;
      }
      const command = selectedCommand(operation);
      return operation === 'run-report' ? runReportDescriptor() :
        operation === 'owner-status' ? ownerStatusDescriptor() :
        operation === 'compare' ? compareDescriptor() : descriptor(definitions.get(command));
    },
  });
}
