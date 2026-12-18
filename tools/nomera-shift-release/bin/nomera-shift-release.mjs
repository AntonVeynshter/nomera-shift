#!/usr/bin/env node
import path from 'node:path';
import { readJsonFile } from '../src/paths.mjs';
import { prepareRelease, prepareRuntimePayload, extractRelease } from '../src/release-prepare.mjs';
import { verifyPackage } from '../src/release-package.mjs';
import { prepareDeltaRelease, reconstructRelease } from '../src/release-delta.mjs';
import { launchCurrentMcp, mcpLaunchError, parseCurrentMcpArguments } from '../src/release-launch.mjs';
import * as deployment from '../src/release-install.mjs';
import { requireValue } from '../src/errors.mjs';

const HELP = [
  'Shift release tools',
  'node bin/nomera-shift-release.mjs COMMAND --config /absolute/request.json',
  'freeze-runtime  Freeze the committed production dependency closure from a qualified npm tree.',
  'prepare   Assemble SQLite-only Git blobs, pinned runtime inputs and optionally a verified ZIP.',
  'extract   Verify pinned ZIP/inventory, then extract into a fresh directory.',
  'prepare-delta  Freeze changed files from an already pinned complete target.',
  'reconstruct    Copy a verified base plus delta into a fresh complete target.',
  'launch-mcp     Foreground stdio connection to the verified current slot and existing project.',
  '               Optional caller pair: --agent-id UUID --agent NAME (launch-mcp only).',
  '               Omit both caller flags for the existing read-only connection.',
  'verify    Inspect an extracted package without writes or launches.',
  'stage     Verify and copy into an immutable installation slot; keep current unchanged.',
  'status    Read the current pointer and its exact digest.',
  'adopt     Explicit same-version migration of a verified legacy installation pointer.',
  'activate  Switch to a verified staged release if the current pointer digest still matches.',
  'rollback  Switch to the retained verified previous release under the same conditional check.',
  '',
  'All paths, versions, input hashes, disk reserves and project choices come from JSON.',
  'No command publishes a release, initializes a task store or edits a profile.',
  'launch-mcp owns only its foreground child; deployment commands do not stop existing processes.',
  'Keep original receipts after an unknown result. Inspect before issuing another mutation.',
  'See tools/nomera-shift-release/README.md for contracts and existing installation compatibility.',
].join('\n');

function summary(result) {
  const values = {
    status: result.status,
    version: result.version ?? result.current?.version,
    revision: result.revision ?? result.current?.revision,
    platform: result.platform ?? result.current?.platform,
    releaseId: result.releaseId ?? result.current?.releaseId,
    currentSha256: result.currentSha256,
    manifestSha256: result.manifestSha256 ?? result.current?.manifestSha256,
    inventorySha256: result.inventorySha256,
    packageLockSha256: result.packageLockSha256,
    payloadInventorySha256: result.payloadInventorySha256,
    archiveSha256: result.archiveSha256,
    deltaSha256: result.deltaSha256, deltaArchiveSha256: result.deltaArchiveSha256,
    deltaArchiveBytes: result.deltaArchiveBytes, deltaPath: result.deltaPath, deltaArchive: result.deltaArchive,
    fileCount: result.fileCount,
    unpackedBytes: result.unpackedBytes,
    directory: result.directory ?? result.releaseDirectory,
    archive: result.archive,
    inventoryPath: result.inventoryPath,
    receiptPath: result.receiptPath ?? result.adoptionReceiptPath,
    deliveryPath: result.deliveryPath,
    pointerPath: result.pointerPath,
    hostCompatible: result.hostCompatible,
  };
  if (Buffer.byteLength(JSON.stringify(values)) <= 2000) return values;
  return {
    status: values.status, version: values.version, revision: values.revision, platform: values.platform,
    releaseId: values.releaseId, currentSha256: values.currentSha256, manifestSha256: values.manifestSha256,
    archiveSha256: values.archiveSha256,
    deltaSha256: values.deltaSha256, deltaArchiveSha256: values.deltaArchiveSha256,
    details: 'Use the complete receipt or current.json under the configured output/install root.',
  };
}

const launchRequested = process.argv[2] === 'launch-mcp';
try {
  const args = process.argv.slice(2);
  if (!args.length || (args.length === 1 && (args[0] === '--help' || args[0] === 'help'))) {
    process.stdout.write(HELP + '\n');
  } else if (launchRequested) {
    const { configPath, startup } = parseCurrentMcpArguments(args.slice(1));
    const config = readJsonFile(configPath, { maxBytes: 1024 * 1024, root: path.parse(configPath).root });
    const result = await launchCurrentMcp(config, startup);
    process.exitCode = result.exitCode;
  } else {
    requireValue(args.length === 3 && args[1] === '--config' && path.isAbsolute(args[2]),
      'RELEASE_ARGUMENTS_INVALID', 'Expected COMMAND --config /absolute/request.json. Use --help.');
    const handlers = {
      'freeze-runtime': prepareRuntimePayload,
      prepare: prepareRelease, extract: extractRelease, verify: verifyPackage,
      'prepare-delta': prepareDeltaRelease, reconstruct: reconstructRelease,
      stage: deployment.stageRelease, status: deployment.readDeployment,
      adopt: deployment.adoptLegacyDeployment, activate: deployment.activateRelease, rollback: deployment.rollbackRelease,
    };
    requireValue(Object.hasOwn(handlers, args[0]) && typeof handlers[args[0]] === 'function',
      'RELEASE_COMMAND_UNKNOWN', 'Unknown release command. Use --help.');
    const config = readJsonFile(args[2], { maxBytes: 1024 * 1024, root: path.parse(args[2]).root });
    requireValue(config && typeof config === 'object' && !Array.isArray(config) &&
      (config.schemaVersion === undefined || config.schemaVersion === 1),
    'RELEASE_CONFIG_INVALID', 'Expected a release request object with schemaVersion 1.');
    const result = await handlers[args[0]](config);
    process.stdout.write(JSON.stringify(summary(result)) + '\n');
  }
} catch (error) {
  const response = launchRequested ? mcpLaunchError(error) : { status: 'failed', code: error.code || 'RELEASE_COMMAND_FAILED',
    message: error.name === 'ShiftError' ? error.message : 'The release operation failed; inspect retained attempt evidence.',
    ...(error.details ? { details: error.details } : {}) };
  if (Buffer.byteLength(JSON.stringify(response)) > 2000) delete response.details;
  process.stderr.write(JSON.stringify(response) + '\n');
  process.exitCode = 1;
}
