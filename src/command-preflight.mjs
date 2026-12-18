import path from 'node:path';
import { requireValue } from './errors.mjs';
import { readJsonFile } from './paths.mjs';
import { createExecutionContext } from './execution-context.mjs';
import { SHA, checkId, projectRoot, relativeRef, readCommand,
  verifyCommandInputs, verifyCommandResource, requireAbsentOutputs } from './lifecycle-internal.mjs';

function approvedDigest(profile, commandRef, runtime) {
  const current = readJsonFile(path.join(profile.root, '.nomera-shift', 'profile.json'),
    { root: profile.root, maxBytes: 65536 }, runtime);
  requireValue(current?.schemaVersion === 1 && current.projectId === profile.projectId,
    'COMMAND_APPROVAL_CHANGED', 'The selected project identity changed during command preparation.');
  requireValue(current.runner?.adapter === 'local', 'LAUNCH_NOT_CONFIGURED',
    'The project must configure its existing local runner before command preparation.');
  const digest = current.runner.commands?.[commandRef];
  requireValue(typeof digest === 'string' && SHA.test(digest), 'COMMAND_NOT_APPROVED',
    'The project profile has not approved this exact command specification.');
  return digest;
}

/** Observe existing approved command files without task admission or reservation. */
export function checkProjectCommand(profile, commandRef, { resourceId, operationContext } = {}) {
  const runtime = { operationContext: createExecutionContext({ operationContext }) };
  const startedAt = new Date().toISOString();
  const root = projectRoot(profile.root, runtime);
  relativeRef(commandRef, 'commandRef');
  if (resourceId !== undefined) checkId(resourceId, 'resourceId');
  const expectedDigest = approvedDigest(profile, commandRef, runtime);
  const { command, commandDigest } = readCommand(root, commandRef, expectedDigest, runtime);
  if (resourceId !== undefined) verifyCommandResource(command, resourceId);
  const inputs = verifyCommandInputs(root, command, runtime);
  requireAbsentOutputs(root, command.artifacts, runtime);
  // A long input read cannot turn an edited command/policy into a successful
  // check of the old approval. These remain observations, not filesystem locks.
  readCommand(root, commandRef, expectedDigest, runtime);
  requireValue(approvedDigest(profile, commandRef, runtime) === expectedDigest,
    'COMMAND_APPROVAL_CHANGED', 'The approved command changed during preparation.');
  return {
    ok: true, kind: 'command-preflight', status: 'files-verified',
    projectId: profile.projectId,
    ...(Buffer.byteLength(JSON.stringify(commandRef)) <= 256 ? { commandRef } : { commandRefOmitted: true }),
    commandDigest,
    resourceId: resourceId ?? command.resourceId ?? null,
    resourceBoundByCommand: command.resourceId !== undefined,
    inputPinsDeclared: command.inputs !== undefined,
    inputFiles: inputs.length, inputBytes: inputs.reduce((total, item) => total + item.bytes, 0),
    outputFiles: command.artifacts.length, outputsAbsent: true,
    startedAt, observedAt: new Date().toISOString(),
    scope: 'declared-command-files', launchAuthorized: false, reservationCreated: false,
    taskStateChanged: false, filesFrozen: false, nativeCompatibilityChecked: false,
  };
}
