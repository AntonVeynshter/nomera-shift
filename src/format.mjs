import { assignmentStatus, inlineAssignmentStatus } from './workers/assignment-view.mjs';
import { compact } from './workers/directive-view.mjs';
import fs from 'node:fs';
import { nextUpdate } from './next-update.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { requireValue } from './errors.mjs';
import { noSymlinkPath } from './paths.mjs';
import { assertDetailFresh, DETAIL_EXPIRED_MESSAGE, writeRetainedDetail } from './detail-retention.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';

export const MAX_OUTPUT_BYTES = 2048;
const byteLength = (value) => Buffer.byteLength(value, 'utf8');
const encode = (value) => JSON.stringify(value) + '\n';

export function shortenUtf8(text, maxBytes) {
  if (typeof text !== 'string' || byteLength(text) <= maxBytes) return text;
  if (maxBytes < 3) return '';
  let used = 3;
  let end = 0;
  for (const point of text) {
    const code = point.codePointAt(0);
    const bytes = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (used + bytes > maxBytes) break;
    end += point.length;
    used += bytes;
  }
  // Slice the original UTF-16 units, including any lone surrogate.
  return text.slice(0, end) + '…';
}

export function summarizeTask(task, actorId, previousProgress) {
  const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const questions = Array.isArray(task.comments) && task.comments.every((item) =>
    isRecord(item) && (item.kind === 'note' || item.kind === 'question'))
    ? task.comments.filter((item) => item.kind === 'question' && item.resolved !== true)
    : null;
  const questionCoverageKnown = questions !== null && questions.every((question) =>
    Array.isArray(question.readBy) && question.readBy.every((reader) =>
      isRecord(reader) && typeof reader.sessionUuid === 'string'
      && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reader.sessionUuid)));
  const readerId = typeof actorId === 'string' ? actorId.toLowerCase() : null;
  const hasRead = (question) => readerId !== null && Boolean(question.readBy?.some((reader) =>
    typeof reader.sessionUuid === 'string' && reader.sessionUuid.toLowerCase() === readerId));
  const inspection = task.run?.inspection;
  const update = nextUpdate(task, previousProgress);
  return {
    id: task.id,
    ...(task.addressed && { addressed: task.addressed }),
    ...(task.directives && { directives: task.directives }),
    revision: task.revision,
    state: task.state,
    role: task.role ?? null,
    resource: task.resource ?? null,
    ...(task.selectionReason ? { selectionReason: task.selectionReason } : {}),
    title: task.title,
    generation: task.assignmentGeneration,
    assignment: task.assignment ? {
      id: task.assignment.id,
      generation: task.assignment.generation,
      holderId: task.assignment.holder?.sessionUuid,
      holderName: task.assignment.holder?.name,
      ...(Object.hasOwn(task.assignment, 'renewalNumber') ? { renewalNumber: task.assignment.renewalNumber } : {}),
      ...(Object.hasOwn(task.assignment, 'expiresAt') ? { expiresAt: task.assignment.expiresAt } : {}),
      ...(task.assignment.preparation === true ? { preparation: true } : {}),
    } : null,
    run: task.run ? {
      id: task.run.runId,
      state: task.run.state,
      outcome: inspection?.outcome || task.run.outcome || null,
    } : null,
    blocker: task.blocker ?? null,
    next: task.nextAction ?? '',
    ...(update && { nextUpdate: update }),
    evidence: task.evidence ?? null,
    lastConfirmed: task.lastConfirmed ? {
      action: task.lastConfirmed.action,
      factualAt: task.lastConfirmed.factualAt ?? null,
      observedAt: task.lastConfirmed.observedAt ?? null,
      recordedAt: task.lastConfirmed.recordedAt,
      evidence: task.lastConfirmed.evidence ?? null,
      runId: task.lastConfirmed.runId ?? null,
      byId: task.lastConfirmed.by?.sessionUuid ?? null,
    } : null,
    technicalAcceptance: task.lastVerified ? { at: task.lastVerified.at, evidence: task.evidence } : null,
    authorAcceptance: task.authorAcceptance ? { decision: task.authorAcceptance.decision, at: task.authorAcceptance.at } : null,
    unresolvedQuestions: !questionCoverageKnown ? {
      count: null, readCount: null, items: null, omitted: null, coverage: 'unknown',
    } : {
      coverage: 'complete',
      count: questions.length,
      readCount: questions.filter(hasRead).length,
      items: questions.slice(0, 3).map((item) => ({
        id: item.id,
        text: item.text,
        read: hasRead(item),
      })),
      omitted: Math.max(0, questions.length - 3),
    },
  };
}

function observationFields(value) {
  return Object.fromEntries(['observationOnly', 'runId', 'runState', 'runnerState', 'receiptRef', 'observationRef', 'observedAt', 'next']
    .filter(key => Object.hasOwn(value, key) && value[key] !== undefined)
    .map(key => [key, value[key]]));
}

function projected(value, actorId) {
  if (value?.task) return {
    ok: value.ok !== false, requestId: value.requestId ?? null, eventSeq: value.eventSeq ?? null,
    ...observationFields(value),
    ...(value.kind ? { kind: value.kind } : {}), ...(value.asOf ? { asOf: value.asOf } : {}),
    ...(value.reviewRef ? { reviewRef: value.reviewRef } : {}),
    ...(value.reviewDecision ? { reviewDecision: value.reviewDecision } : {}),
    ...(value.selection ? { selection: structuredClone(value.selection) } : {}),
    ...(value.directives && { directives: value.directives }),
    ...(value.kind === 'role-next' && value.roleContext ? { roleContext: structuredClone(value.roleContext) } : {}),
    ...(value.replayed ? { replayed: true, note: 'Committed request result; use task show for current state.' } : {}),
    task: summarizeTask(value.task, actorId),
    ...(Object.hasOwn(value, 'cleanupFailed') ? { cleanupFailed: value.cleanupFailed } : {}),
    ...(value.error ? { error: structuredClone(value.error) } : {}),
  };
  return structuredClone(value);
}

function wholeReference(value, budget, detailRef, jsonPointer) {
  if (value == null) return value ?? null;
  if (value && typeof value === 'object' && value.detailRef === detailRef && value.jsonPointer === jsonPointer) return value;
  if (byteLength(JSON.stringify(value)) <= budget) return value;
  // A shortened link is not a usable link. Return an explicit address of the
  // complete original value instead; never disguise a preview as a reference.
  return { detailRef, jsonPointer };
}

function compactOutcome(outcome, budget, detailRef, outcomePointer) {
  if (!outcome || typeof outcome !== 'object') return outcome;
  const result = {
    exitCode: outcome.exitCode ?? null,
    signal: outcome.signal ?? null,
    resultRef: wholeReference(outcome.resultRef, Math.max(128, budget), detailRef, outcomePointer + '/resultRef'),
  };
  if (typeof result.signal === 'string') result.signal = shortenUtf8(result.signal, 32);
  if (Array.isArray(outcome.artifacts)) result.artifactCount = outcome.artifacts.length;
  else if (Number.isSafeInteger(outcome.artifactCount)) result.artifactCount = outcome.artifactCount;
  return result;
}

function compactConfirmed(confirmed, budget, detailRef) {
  if (!confirmed) return null;
  return {
    ...confirmed,
    evidence: wholeReference(confirmed.evidence, Math.max(128, budget), detailRef, '/task/lastConfirmed/evidence'),
    runId: wholeReference(confirmed.runId, Math.max(128, budget), detailRef, '/task/lastConfirmed/runId'),
  };
}

function shortenView(view, budget, outcomePointer) {
  const task = view.task;
  if (task) {
    for (const key of ['title', 'blocker', 'next']) task[key] = shortenUtf8(task[key], budget);
    if (task.nextUpdate) task.nextUpdate.excerpt = shortenUtf8(task.nextUpdate.excerpt, budget);
    if (task.assignment) task.assignment.holderName = shortenUtf8(task.assignment.holderName, budget);
    task.resource = wholeReference(task.resource, Math.max(128, budget), view.detail, '/task/resource');
    if (task.selectionReason) task.selectionReason = wholeReference(task.selectionReason, Math.max(128, budget), view.detail, '/task/selectionReason');
    if (task.run) task.run.outcome = compactOutcome(task.run.outcome, budget, view.detail, outcomePointer);
    task.evidence = wholeReference(task.evidence, Math.max(128, budget), view.detail, '/task/evidence');
    task.lastConfirmed = compactConfirmed(task.lastConfirmed, budget, view.detail);
    if (task.technicalAcceptance) task.technicalAcceptance.evidence = wholeReference(task.technicalAcceptance.evidence, Math.max(128, budget), view.detail, '/task/evidence');
    for (const item of task.unresolvedQuestions.items ?? []) item.text = shortenUtf8(item.text, budget);
  }
  if (view.selection?.basis && view.selection?.action) {
    // Preserve the difference between continuation and a new claim even
    // when the first skipped ID needs the full retained record.
    if (byteLength(encode(view.selection)) > Math.max(128, budget)) {
      delete view.selection.firstSkipped;
      view.selection.seeDetail = true;
    }
  } else if (view.selection) view.selection = wholeReference(view.selection, Math.max(128, budget), view.detail, '/selection');
  if (view.error) view.error.message = shortenUtf8(view.error.message, budget);
  for (const key of ['message', 'note', 'next', 'chunk']) if (typeof view[key] === 'string') view[key] = shortenUtf8(view[key], budget);
  view.shortened = true;
}

function essentialView(view, outcomePointer) {
  if (view.task) {
    const task = view.task;
    return {
      ok: view.ok,
      requestId: view.requestId,
      eventSeq: view.eventSeq,
      ...observationFields(view),
      ...(view.replayed ? { replayed: true } : {}),
      ...(view.kind ? { kind: view.kind } : {}),
      ...(view.asOf ? { asOf: view.asOf } : {}),
      ...(view.reviewRef ? { reviewRef: view.reviewRef } : {}),
      ...(view.directives && { directives: compact(view.directives) }),
      ...(view.selection?.basis && view.selection?.action &&
        { selection: { action: view.selection.action, basis: view.selection.basis, seeDetail: true } }),
      ...(view.reviewDecision ? { reviewDecision: view.reviewDecision } : {}),
      ...(view.kind === 'role-next' && view.roleContext ? { roleContext: view.roleContext } : {}),
      ...(Object.hasOwn(view, 'cleanupFailed') ? { cleanupFailed: view.cleanupFailed } : {}),
      ...(view.error ? { error: { code: view.error.code, message: shortenUtf8(view.error.message, 256),
        ...(view.error.causeCode === undefined ? {} : { causeCode: view.error.causeCode }) } } : {}),
      task: {
        id: task.id,
        ...(task.directives && { directives: compact(task.directives) }),
        ...(task.addressed && { addressed: { count: task.addressed.count, seq: task.addressed.seq, seeDetail: true } }),
        revision: task.revision,
        state: task.state,
        role: task.role,
        resource: wholeReference(task.resource, 128, view.detail, '/task/resource'),
        ...(task.selectionReason ? { selectionReason: wholeReference(task.selectionReason, 128, view.detail, '/task/selectionReason') } : {}),
        generation: task.generation,
        ...(task.assignmentStatus && { assignmentStatus: task.assignmentStatus }),
        assignment: task.assignment ? { id: task.assignment.id, generation: task.assignment.generation, holderId: task.assignment.holderId,
          ...(Object.hasOwn(task.assignment, 'renewalNumber') ? { renewalNumber: task.assignment.renewalNumber } : {}),
          ...(Object.hasOwn(task.assignment, 'expiresAt') ? { expiresAt: task.assignment.expiresAt } : {}),
          ...(task.assignment.preparation === true ? { preparation: true } : {}) } : null,
        run: task.run ? { id: task.run.id, state: task.run.state, outcome: compactOutcome(task.run.outcome, 96, view.detail, outcomePointer) } : null,
        blocker: shortenUtf8(task.blocker, 96),
        next: shortenUtf8(task.next, 96),
        ...(task.nextUpdate && { nextUpdate: { ...task.nextUpdate, seeDetail: true } }),
        evidence: wholeReference(task.evidence, 128, view.detail, '/task/evidence'),
        lastConfirmed: compactConfirmed(task.lastConfirmed, 128, view.detail),
        unresolvedQuestions: {
          count: task.unresolvedQuestions.count,
          readCount: task.unresolvedQuestions.readCount,
          ...(task.unresolvedQuestions.coverage === 'unknown' ? { items: null } : {}),
          omitted: task.unresolvedQuestions.count,
          coverage: task.unresolvedQuestions.coverage,
        },
        technicalAcceptance: task.technicalAcceptance ? { at: task.technicalAcceptance.at } : null,
        authorAcceptance: task.authorAcceptance,
      },
      shortened: true,
      detail: view.detail,
    };
  }
  if (view.error) {
    const initialization = view.initialization?.profile === 'published'
      && ['not-started', 'unconfirmed', 'initialized'].includes(view.initialization.storage)
      ? { profile: 'published', storage: view.initialization.storage } : null;
    return {
      ok: false, requestId: view.requestId ?? null,
      ...(initialization ? { initialization } : {}),
      ...(Object.hasOwn(view, 'cleanupFailed') ? { cleanupFailed: view.cleanupFailed } : {}),
      ...(view.kind === 'history' ? { kind: view.kind, count: view.count,
        nextSeq: view.nextSeq, hasMore: view.hasMore } : {}),
      ...observationFields(view),
      ...(Object.hasOwn(view, 'committed') ? { committed: view.committed } : {}),
      ...(Object.hasOwn(view, 'replayed') ? { replayed: view.replayed } : {}),
      ...(Object.hasOwn(view, 'taskId') ? { taskId: view.taskId } : {}),
      ...(Object.hasOwn(view, 'revision') ? { revision: view.revision } : {}),
      ...(Object.hasOwn(view, 'eventSeq') ? { eventSeq: view.eventSeq } : {}),
      error: { code: view.error.code, message: shortenUtf8(view.error.message, 256),
        ...(view.error.causeCode === undefined ? {} : { causeCode: view.error.causeCode }) },
      shortened: true, detail: view.detail,
    };
  }
  return {
    ok: view.ok !== false,
    requestId: view.requestId ?? null,
    kind: view.kind ?? 'details',
    count: view.count ?? view.items?.length ?? null,
    ...(view.kind === 'history' ? { nextSeq: view.nextSeq, hasMore: view.hasMore } : {}),
    shortened: true,
    detail: view.detail,
  };
}

export function formatBounded(value, { actorId, maxBytes = MAX_OUTPUT_BYTES, writeDetail, includeAcceptance = false, includeAssignmentStatus = false } = {}) {
  requireValue(Number.isInteger(maxBytes) && maxBytes >= 1024 && maxBytes <= MAX_OUTPUT_BYTES,
    'OUTPUT_BUDGET_INVALID', 'The output budget must be between 1024 and 2048 UTF-8 bytes.');
  let view = projected(value, actorId);
  if (includeAssignmentStatus && view.task) view.task.assignmentStatus = assignmentStatus(value.task);
  const projectionChanged = Boolean(value?.task);
  const outcomePointer = value?.task?.run?.inspection?.outcome ? '/task/run/inspection/outcome' : '/task/run/outcome';
  const encodeFinal = (baseline = encode(view)) => {
    if (!includeAcceptance || !projectionChanged || value.task.acceptance === undefined) return baseline;
    // Keep the chosen baseline intact. Acceptance is useful only as a complete
    // stored value, so it never participates in shortening or displaces fields.
    const complete = encode({ ...view, task: { ...view.task, acceptance: value.task.acceptance } });
    return byteLength(complete) <= maxBytes ? complete : baseline;
  };
  // Discovery has no selected project in which to publish a detail record.
  // Keep every returned path whole and account for all omitted candidates.
  const ambiguity = !projectionChanged && view.error?.code === 'AMBIGUOUS_PROJECT'
    ? view.error.details : undefined;
  if (Array.isArray(ambiguity?.candidates) &&
      ambiguity.candidates.every(candidate => typeof candidate === 'string') &&
      Number.isSafeInteger(ambiguity.totalCandidates) &&
      ambiguity.totalCandidates >= ambiguity.candidates.length &&
      ambiguity.omittedCandidates === ambiguity.totalCandidates - ambiguity.candidates.length) {
    if (byteLength(encode(view)) <= maxBytes) return encodeFinal();
    const candidates = ambiguity.candidates;
    ambiguity.candidates = [];
    ambiguity.omittedCandidates = ambiguity.totalCandidates;
    view.error.message = shortenUtf8(view.error.message, 128);
    view.shortened = true;
    for (const candidate of candidates) {
      ambiguity.candidates.push(candidate);
      ambiguity.omittedCandidates -= 1;
      if (byteLength(encode(view)) > maxBytes) {
        ambiguity.candidates.pop();
        ambiguity.omittedCandidates += 1;
      }
    }
    if (byteLength(encode(view)) <= maxBytes) return encodeFinal();
  }
  if (projectionChanged || byteLength(encode(view)) > maxBytes) {
    requireValue(typeof writeDetail === 'function', 'DETAIL_WRITER_REQUIRED', 'A detail writer is required before shortening an answer.');
    view.detail = writeDetail(value);
  }
  if (projectionChanged && view.task.unresolvedQuestions.omitted > 0) view.shortened = true;
  let encoded = encode(view);
  if (byteLength(encoded) <= maxBytes) return encodeFinal(encoded);
  for (const budget of [256, 128, 64, 32, 8]) {
    shortenView(view, budget, outcomePointer);
    encoded = encode(view);
    if (byteLength(encoded) <= maxBytes) return encodeFinal(encoded);
  }
  view = essentialView(view, outcomePointer);
  encoded = encode(view);
  if (byteLength(encoded) > maxBytes && view.task?.nextUpdate) {
    // Never leave an instruction visible without the warning that qualified it.
    view.task.next = '';
    view.task.nextUpdate = { seeDetail: true };
    encoded = encode(view);
    if (byteLength(encoded) > maxBytes) {
      delete view.task.nextUpdate;
      encoded = encode(view);
    }
  }
  if (byteLength(encoded) > maxBytes && view.task?.unresolvedQuestions.coverage === 'unknown') {
    // Omit only the null list placeholder; all unknown counters remain null.
    delete view.task.unresolvedQuestions.items;
    encoded = encode(view);
    if (byteLength(encoded) > maxBytes) {
      // The complete instruction remains in the existing detail record.
      view.task.next = shortenUtf8(view.task.next, 0);
      encoded = encode(view);
    }
  }
  if (byteLength(encoded) > maxBytes && view.kind === 'role-next'
    && view.task?.technicalAcceptance === null && view.task.authorAcceptance === null) {
    // No acceptance fact is present in these null summary placeholders.
    // The unmodified task remains in the already-published detail record.
    delete view.task.technicalAcceptance;
    delete view.task.authorAcceptance;
    encoded = encode(view);
  }
  if (byteLength(encoded) > maxBytes && view.task?.assignmentStatus) {
    const { assignmentStatus: status, ...task } = view.task;
    const compact = { ...task, assignment: inlineAssignmentStatus(task.assignment, status) };
    view.task = byteLength(encode({ ...view, task: compact })) <= maxBytes ? compact : task;
    encoded = encode(view);
  }
  requireValue(byteLength(encoded) <= maxBytes, 'OUTPUT_ID_BUDGET_EXCEEDED', 'The complete identifiers exceed the output budget. Use shorter configured identifiers.');
  return encodeFinal(encoded);
}

export function detailWriter(profile, { operationContext, onPublication } = {}) {
  return (value) => {
    requireValue(onPublication === undefined || typeof onPublication === 'function',
      'RUN_CONTEXT_INVALID', 'The publication callback must be a function.');
    // A reusable writer captures its default budget when invoked, not when created.
    const context = createExecutionContext({ operationContext });
    const written = writeRetainedDetail(profile, value, { id: randomUUID(), operationContext: context });
    // Each successful invocation retains the immutable file it just published.
    onPublication?.(written);
    return 'details:' + written.id;
  };
}

export function readDetailPage(profile, reference, { offset = 0, maxOutputBytes, operationContext } = {}) {
  requireValue(/^details:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference),
    'DETAIL_REF_INVALID', 'A details:<UUID> reference is required.');
  requireValue(Number.isSafeInteger(offset) && offset >= 0, 'DETAIL_OFFSET_INVALID', 'The detail byte offset must be a nonnegative safe integer.');
  if (maxOutputBytes !== undefined) requireValue(Number.isInteger(maxOutputBytes) && maxOutputBytes >= 1024 && maxOutputBytes <= MAX_OUTPUT_BYTES,
    'OUTPUT_BUDGET_INVALID', 'The output budget must be between 1024 and 2048 UTF-8 bytes.');
  const file = path.join(profile.privateRoot, 'details', reference.slice('details:'.length) + '.json');
  const context = createExecutionContext({ operationContext });
  let descriptor;
  try {
    noSymlinkPath(profile.root, file, {}, { operationContext: context });
    requireExecutionBudget(context);
    descriptor = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (error) {
    requireValue(error.code !== 'ENOENT', 'DETAIL_EXPIRED', DETAIL_EXPIRED_MESSAGE);
    throw error;
  }
  let result, primaryError, primaryFailed = false;
  try {
    requireExecutionBudget(context);
    const stat = fs.fstatSync(descriptor);
    requireExecutionBudget(context);
    assertDetailFresh(stat);
    requireValue(stat.isFile() && offset <= stat.size, 'DETAIL_OFFSET_INVALID', 'The requested detail offset is outside the file.');
    const buffer = Buffer.alloc(Math.min(maxOutputBytes ?? 512, stat.size - offset));
    requireExecutionBudget(context);
    const count = fs.readSync(descriptor, buffer, 0, buffer.length, offset);
    // The page bytes are now observed. Finish pure projection and required close
    // even if the budget expired during that final read; start no further I/O.
    let used = count;
    let chunk = '';
    for (let removed = 0; removed <= 3 && used >= 0; removed += 1, used -= 1) {
      try { chunk = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(buffer.subarray(0, used)); break; }
      catch { if (removed === 3) requireValue(false, 'DETAIL_OFFSET_INVALID', 'The detail offset must be at a UTF-8 character boundary.'); }
    }
    requireValue(used > 0 || offset === stat.size,
      'DETAIL_OFFSET_INVALID', 'The detail offset must be at a UTF-8 character boundary.');
    const page = (text, bytes = byteLength(text)) => ({
      ok: true, kind: 'detail-page', detail: reference, offset,
      nextOffset: offset + bytes < stat.size ? offset + bytes : null, totalBytes: stat.size, chunk: text,
    });
    const complete = page(chunk, used);
    if (maxOutputBytes === undefined || byteLength(encode(complete)) <= maxOutputBytes) {
      result = complete;
      return result;
    }
    // Try the full candidate first: EOF replaces the next byte offset with null.
    // Every proper prefix still continues, so its encoded size is monotonic.
    const points = Array.from(chunk);
    let lower = 0;
    let upper = points.length - 1;
    while (lower < upper) {
      const middle = Math.ceil((lower + upper) / 2);
      const candidate = page(points.slice(0, middle).join(''));
      if (byteLength(encode(candidate)) <= maxOutputBytes) lower = middle;
      else upper = middle - 1;
    }
    result = page(points.slice(0, lower).join(''));
    return result;
  } catch (error) {
    primaryFailed = true;
    primaryError = error;
    throw error;
  } finally {
    try { fs.closeSync(descriptor); }
    catch (error) {
      if (!primaryFailed) {
        // Preserve the completed page alongside the original close failure.
        if (error instanceof Error) error.result = result;
        throw error;
      }
      try {
        if (primaryError instanceof Error) primaryError.cleanupErrors = [
          ...(primaryError.cleanupErrors ?? []),
          { phase: 'close', code: error?.code ?? 'IO_ERROR', message: error?.message ?? String(error) },
        ];
      } catch { /* Retain the exact primary failure even if annotation is unavailable. */ }
    }
  }
}
