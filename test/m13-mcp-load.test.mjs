import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runMcpLoad } from './support/m13-load.mjs';

test('M13 retains bounded current state across 5000 measured MCP calls and 30 logical clients',
  { timeout: 600000 }, async t => {
    // The evidence location is optional; counts/workload are never skipped or
    // reduced by an environment switch. Evidence survives fixture cleanup.
    const base = process.env.NOMERA_SHIFT_M13_LOAD_EVIDENCE_DIR ?? os.tmpdir();
    const evidenceDirectory = fs.mkdtempSync(path.join(base, 'm13-mcp-load-'));
    const summary = await runMcpLoad({ applicationCalls: 5000, logicalClients: 30,
      concurrency: 5, completeReads: 100, evidenceDirectory, label: 'required-5000-30' });
    t.diagnostic(JSON.stringify({ evidenceDirectory, summary }));
    assert.equal(summary.unexpected, 0, 'All unexpected errors are retained in observations.jsonl');
    assert.equal(summary.transportErrors, 0);
    assert.equal(summary.cleanupFailures, 0);
    assert.equal(summary.logicalClientsStarted, 30);
    assert.equal(summary.application.attempted, 5000);
    assert.equal(summary.application.sent, 5000);
    assert.equal(summary.application.responses, 5000);
    assert.equal(summary.application.success + summary.application.expectedRefusals, 5000);
    assert.equal(summary.application.expectedRefusals, 1230);
    assert.equal(summary.application.success, 3770);
    assert.equal(summary.application.committedCreates, 30);
    assert.equal(summary.application.replays, 1230);
    assert.equal(summary.observerTimeouts, 0); assert.equal(summary.sdkTimeouts, 0);
    assert.equal(summary.clientSdkPeaks._responseHandlers, 1);
    assert.equal(summary.clientSdkPeaks._timeoutInfo, 1);
    assert.equal(summary.observerWirePendingPeak, 1);
    // Five data pages plus an explicit EOF per read keep the 600 page RPCs.
    assert.equal(summary.pages.completeReads, 100);
    assert.equal(summary.pages.sent, 600);
    assert.equal(summary.pages.sent, summary.pages.responses);
    assert.equal(summary.control.sent, summary.control.responses);
    assert.equal(summary.childExits, 30);
    assert.equal(summary.serverProcesses.length, 45, '30 sessions plus 15 actual modern discovery siblings');
    assert.equal(summary.allServerProcessesClosed, 45);
    for (const child of summary.serverProcesses) {
      assert.ok(child.sampledPeaks.sdk._requestHandlerAbortControllers <= 1);
      assert.ok(child.wire.peakPending <= 1);
    }
    assert.equal(summary.serverApplicationRpc, summary.totalApplicationRpc);
    assert.equal(summary.serverControlRpc, summary.control.sent + summary.negotiationSiblingRequestRpc);
    assert.equal(summary.finalDetails.payloads.files, 1,
      'Only the explicitly published pagination fixture is retained for native short responses');
    assert.equal(summary.finalDetails.payloads.bytes, 4369);
    assert.deepEqual(summary.finalDetails, summary.initialDetails,
      'The original explicit detail membership, bytes and digest remain unchanged');
    assert.equal(summary.finalDetails.index.files, 0);
    assert.equal(summary.activeConnections, 0);
    assert.equal(summary.peakConnections, 5);
    assert.ok(summary.maxFrameBytes.application <= 2048);
    assert.ok(summary.maxFrameBytes.page <= 2048);
    assert.ok(summary.maxFrameBytes.control <= 65536);
    assert.ok(summary.maxInputBytes <= 65536);
    assert.equal(summary.fixtureRemoved, true);
    // Evidence explains a failure. After a pass in the default temporary
    // location nothing is left behind; an explicit evidence directory is kept.
    if (process.env.NOMERA_SHIFT_M13_LOAD_EVIDENCE_DIR === undefined) {
      try { fs.rmSync(evidenceDirectory, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }); }
      catch { /* Cleanup never changes the verdict; the path is in the diagnostic above. */ }
    }
  });
