// A separate, short-lived OS client for lifecycle tests, not a model client.
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';

const [moduleFile, inputFile, label, mode] = process.argv.slice(2);
if (!moduleFile || !inputFile || !/^[a-z0-9-]+$/.test(label ?? '') || !['reply', 'drop'].includes(mode)) {
  process.exitCode = 64;
} else {
  try {
    const { startRun, inspectRun } = await import(pathToFileURL(moduleFile).href);
    const input = JSON.parse(fs.readFileSync(inputFile, 'utf8'));
    const root = input.projectRoot;
    const log = path.join(root, `client-${label}.jsonl`);
    const append = (event) => fs.appendFileSync(log, JSON.stringify({
      ...event, processId: process.pid, at: new Date().toISOString(),
    }) + '\n');
    append({ event: 'client-entry', mode });
    const grantFields = [
      'projectId', 'taskId', 'runId', 'attemptId', 'resourceId', 'assignmentId',
      'initiatingSessionId', 'taskRevision', 'commandRef', 'commandDigest', 'shiftVersion', 'receiptRef',
    ];
    async function authorizeStart(reservation) {
      // This is explicitly a test authority, not a Beads/store qualification.
      const grant = {
        authorized: true, reservationAttached: true,
        grantId: `test-grant-${reservation.runId}`,
        ...Object.fromEntries(grantFields.map((field) => [field, reservation[field]])),
      };
      const target = path.join(root, 'test-authority-grant.json');
      const temporary = path.join(root, `.test-grant-${randomUUID()}.tmp`);
      const fd = fs.openSync(temporary, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, JSON.stringify(grant) + '\n');
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      try { fs.linkSync(temporary, target); }
      catch (error) { if (error.code !== 'EEXIST') throw error; }
      finally { fs.unlinkSync(temporary); }
      const saved = JSON.parse(fs.readFileSync(target, 'utf8'));
      if (JSON.stringify(saved) !== JSON.stringify(grant)) throw new Error('TEST_GRANT_CONFLICT');
      return saved;
    }
    let receipt = await startRun({ ...input, authorizeStart });
    // Do not end the initiating actor until it has actually observed a live
    // payload, or a terminal result in the completion-before-pickup scenario.
    const deadline = Date.now() + 20000;
    while (!['running', 'succeeded', 'failed'].includes(receipt.state) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      receipt = await inspectRun(input);
    }
    // Retain the last observation before a guard can reject it. This is fixture
    // evidence only; drop mode still publishes no start acknowledgement.
    append({ event: 'start-observed', runId: receipt.runId, attemptId: receipt.attemptId,
      state: receipt.state, reason: receipt.reason ?? null, instance: receipt.instance ?? null,
      supervisorIdentity: receipt.supervisorIdentity ?? null, child: receipt.child ?? null,
      ...(receipt.processObservation ? { processObservation: receipt.processObservation } : {}) });
    if (mode === 'drop' && receipt.state !== 'running') throw new Error('NO_LIVE_OPERATION_AT_CLIENT_END');
    if (!['running', 'succeeded'].includes(receipt.state)) throw new Error('NO_CONFIRMED_OPERATION');
    append({ event: 'start-confirmed', state: receipt.state });
    if (mode === 'drop') {
      // Test setup only: OS spawn can precede the payload's first instruction.
      // Wait for its independent first entry so origin loss really occurs
      // during payload execution. No model client receives this counter.
      const counterDirectory = path.join(root, 'independent-counter');
      let observedEntry = null;
      // A completed inspection may return after the shared wait deadline.
      // Observe the existing counter once before deciding whether another wait is allowed.
      do {
        const records = fs.existsSync(counterDirectory) ? fs.readdirSync(counterDirectory)
          .filter((name) => name.endsWith('.jsonl'))
          .flatMap((name) => {
            const text = fs.readFileSync(path.join(counterDirectory, name), 'utf8');
            return text.slice(0, text.lastIndexOf('\n') + 1).split('\n').filter(Boolean).map(JSON.parse);
          }) : [];
        const entries = records.filter((record) => record.event === 'entry');
        if (entries.length > 1) throw new Error('TEST_DUPLICATE_PAYLOAD');
        if (records.some((record) => record.event === 'exit')) throw new Error('PAYLOAD_ENDED_BEFORE_ORIGIN');
        if (entries.length === 1) {
          const entry = entries[0];
          if (entry.processId !== receipt.child?.processId || entry.parentProcessId !== receipt.instance.processId) {
            throw new Error('TEST_PAYLOAD_LINEAGE_MISMATCH');
          }
          observedEntry = entry;
        } else if (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
      } while (!observedEntry && Date.now() < deadline);
      if (!observedEntry) throw new Error('PAYLOAD_ENTRY_NOT_OBSERVED');
      append({ event: 'payload-entry-observed', entry: observedEntry });
    }
    if (mode === 'reply') {
      fs.writeFileSync(path.join(root, `client-${label}-receipt.json`), JSON.stringify(receipt) + '\n', { flag: 'wx' });
    }
    // Deliberately no stdout. In drop mode the start receipt is not published.
    append({ event: 'client-end', replyWithheld: mode === 'drop' });
  } catch (error) {
    process.stderr.write(JSON.stringify({ code: error.code ?? 'TEST_CLIENT_FAILED', message: error.message }) + '\n');
    process.exitCode = 3;
  }
}
