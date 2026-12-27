import { pickupWire, nextPickup } from './workers/pickup.mjs';
import { gameAdvice } from './workers/game-diagnostics.mjs';
import { assignmentStatus, inlineAssignmentStatus, renewalConflict } from './workers/assignment-view.mjs';
import { compact as compactDirectives, withNotices } from './workers/directive-view.mjs';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { createHash } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { Server, ProtocolError, ProtocolErrorCode, fromJsonSchema } from '@modelcontextprotocol/server';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { ShiftError, fail, requireValue } from './errors.mjs';
import { canonicalJson } from './canonical-json.mjs';
import { createExecutionContext, isExecutionControlError, requireExecutionBudget } from './execution-context.mjs';
import { loadProject, taskStoreOptions } from './profile-composition.mjs';
import { noSymlinkPath } from './paths.mjs';
import { inspectProject } from './doctor.mjs';
import { readSourcePage, readValidatedSourceFile } from './source-read.mjs';
import { decodeAgentCensusObservation } from './agent-census-cli.mjs';
import { buildAgentCensus, censusSummary, censusPage } from './agent-census.mjs';
import { GAME_OPERATIONS, runGameCommand } from './game.mjs';
import { createGameTestCheckpoint } from './game-test-checkpoint.mjs';
import { initializeProjectState } from './project-initialization.mjs';
import { runGameImageOutput } from './game-image-output.mjs';
import { detailWriter, readDetailPage, formatBounded, MAX_OUTPUT_BYTES } from './format.mjs';
import { taskReceiptFacts as receiptFacts, formatTaskReceipt, projectCommittedRequest, projectMatchedTaskCommit, committedTaskFacts, compactTaskFailure } from './task-receipt.mjs';
import { TASK_OPERATION_REGISTRY, normalizeTaskOperationMCP, dispatchTaskOperation, taskOperationContext, authorizeTaskOperation, inspectFinalRelease, isDefiniteTaskRefusal, storedTextRefusal } from './task-operations.mjs';
import { inspectRun, inspectedResultValidator } from './runner.mjs';
import { ROLE_JOIN_MCP_DEFINITION, normalizeRoleJoinMCP, joinRole, readTaskReplay, replayResumeTask, replayWaitTask } from './role-join.mjs';
import { validateTaskVerification, inspectTaskReviewEvidence } from './verification.mjs';
import { TASK_VERIFICATION_TOOL, normalizeTaskVerificationInput, verifyTaskForCaller, taskVerificationFacts } from './task-verification.mjs';
import { createGameMcpAdapter, copyGameMcpActorInput, copyGameMcpExecutionRequest, measureGameMcpEnvelope, MCP_GAME_FRAME_BYTES, GAME_MCP_EXECUTION_SCHEMA, GAME_MCP_DETAILS_SCHEMA } from './mcp-game-adapter.mjs';
import { runDeliveryCommand } from './delivery.mjs';
import { createDeliveryMcpAdapter, DELIVERY_MCP_TOOLS, DELIVERY_MCP_DEFINITIONS, deliveryRecoveryFacts } from './mcp-delivery-adapter.mjs';
import { listSourcePage } from './source-list.mjs';
import { findSourcePage } from './source-find.mjs';
import { findSourcePathsPage } from './source-paths.mjs';
import { sourceRefusalDetails } from './source-policy.mjs';
import { VERSION } from './version.mjs';
import { canonicalJSON, StoreError, openStore, readRoleContext, readTaskInventory, readTaskSnapshot } from './store.mjs';
import { schema as inspectionSchema, validateSelection } from './inspection.mjs';
import { readBlockers } from './blockers.mjs';
import { readChanges } from './changes.mjs';
import { briefSchema, readBrief } from './brief.mjs';
import { compactTaskList, projectTaskList } from './task-list.mjs';
import { projectTaskMetadata, renewalObservation } from './task-metadata.mjs';
import { normalizeInventoryFilter } from './inventory.mjs';
import { projectTaskAcceptance } from './task-acceptance.mjs';
import { projectTaskText } from './task-text.mjs';
import { projectRequestMetadata } from './request-metadata.mjs';
import { projectHistoryMetadata } from './history-metadata.mjs';
import { checkProjectCommand } from './command-preflight.mjs';
import { relativeRef, checkId, runIdFor } from './lifecycle-internal.mjs';
import { buildLaunchOwnerIntent, launchTask } from './launch.mjs';
import { listDeployments, showDeployment, verifyDeployment } from './deployment.mjs';
import { listOutbox, sendOutbox, showOutbox } from './outbox.mjs';
import { RoleError, validateRoleRegistry, summarizeRoles, recommendRoleTask, roleJoinClaimInput, durableRoleSnapshot, assignmentConfirmationTimes } from './roles.mjs';
import { normalizeRolePolicyOperation, rolePolicyFailure, runRolePolicyCaller } from './role-policy-cli.mjs';
import { ROLE_RETIRE_MCP_ACTION, ROLE_RETIRE_MCP_DEFINITION } from './mcp-role-retire.mjs';
import { usageSummary, readUsageReport, boundedUsageBrief, boundedUsageStatus, boundedUsagePage, boundedComparison } from './usage-service.mjs';
import { createUsageExport, usageExportFailureValue } from './usage-export.mjs';
import { createUsageImport, usageImportFailureValue } from './usage-import.mjs';

// This cap includes JSON string escaping and the trailing newline. The pinned
// SDK's fixed modern result metadata has a separate 256-byte reserve, verified
// by transport tests. JSON-RPC envelopes and caller IDs are measured separately.
export const MCP_APPLICATION_RESULT_BYTES = 1792;
export const MCP_INPUT_BUFFER_BYTES = 65536;
const SERVER_INFO = Object.freeze({ name: 'nomera-shift-mcp', version: VERSION });
const encodedBytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const samePath = (a, b) => process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function retainRetirementFailure(primary, cleanup) {
  try {
    if (primary instanceof Error) primary.cleanupErrors = [...(primary.cleanupErrors ?? []), cleanup];
  } catch { /* Do not replace the actual primary close failure. */ }
}

// Preserve SDK transport identity and negotiation. Retirement owns no historical
// reference table and starts before the SDK aborts pending request handlers.
class BoundedRequestServer extends Server {
  #lifecycle;
  #retirement;
  constructor(info, options, lifecycle) {
    super(info, options);
    this.#lifecycle = lifecycle;
  }
  #beginRetirement() {
    if (!this.#retirement) {
      this.#lifecycle?.close();
      this.#retirement = Promise.resolve().then(() => this.#lifecycle?.retire());
      // Transport-originated closure has no awaiting application caller.
      this.#retirement.catch(error => {
        try { this.onerror?.(error); } catch { /* Explicit close still retains the failure. */ }
      });
    }
    return this.#retirement;
  }
  _onclose() {
    try { this.#beginRetirement(); }
    finally { super._onclose(); }
  }
  async close() {
    const retirement = this.#beginRetirement();
    let failure, failed = false;
    try { await super.close(); }
    catch (error) { failed = true; failure = error; }
    try { await retirement; }
    catch (error) {
      if (failed) retainRetirementFailure(failure, error);
      else { failed = true; failure = error; }
    }
    if (failed) throw failure;
  }
  async connect(transport) {
    const start = transport.start;
    transport.start = async () => {
      const dispatch = transport.onmessage;
      transport.onmessage = (message, extra) => {
        const id = message.id;
        if (typeof message.method === 'string' && typeof id === 'string'
          && Buffer.byteLength(JSON.stringify(id), 'utf8') > 512) {
          const refusal = { jsonrpc: '2.0', id, error: {
            code: ProtocolErrorCode.InvalidRequest,
            message: 'The JSON-RPC request ID exceeds 512 encoded bytes.',
          } };
          const refuse = async () => {
            // Keep the ID whole. If its complete control reply cannot fit,
            // close only this owned connection before dispatching anything.
            if (encodedBytes(refusal) > MCP_INPUT_BUFFER_BYTES) await this.close();
            else await transport.send(refusal, { relatedRequestId: id });
          };
          refuse().catch(error => transport.onerror?.(error));
          return;
        }
        return dispatch?.(message, extra);
      };
      return start.call(transport);
    };
    try { return await super.connect(transport); }
    finally { transport.start = start; }
  }
}

const MESSAGES = Object.freeze({
  MCP_PROJECT_REQUIRED: 'Select a project explicitly when starting the MCP server.',
  MCP_PROJECT_UNAVAILABLE: 'The selected project profile is unavailable or invalid.',
  MCP_PROJECT_CHANGED: 'The selected project identity changed. Restart the server for the intended project.',
  INSPECTION_STALE: 'Selection changed. Restart the overview or retry the last completed point.',
  INSPECTION_CURSOR: 'Wrong scope, caller, project or continuation. Restore original scope or start over.',
  INSPECTION_INPUT: 'Use one selector and one continuation at most.',
  INSPECTION_TASK: 'Task unavailable.',
  INSPECTION_SIZE: 'Narrow the scope or shorten the RPC ID.',
  CHANGES_HISTORY: 'Journal gap or reset. Inspect history and restart without after/page.',
  TASK_NOT_FOUND: 'Task not found.',
  ROLE_NOT_FOUND: 'Role not found.',
  BRIEF_INPUT_INVALID: 'Use one brief scope, plus offset and snapshot for continuation.',
  BRIEF_STALE: 'The task selection changed. Restart the brief.',
  BRIEF_TOO_LARGE: 'Identifiers exceed budget. Read task metadata and instructions before acting.',
  MCP_INPUT_INVALID: 'The tool arguments do not match its closed input schema.',
  MCP_TOOL_NOT_FOUND: 'This MCP server does not provide the requested tool.',
  MCP_OUTPUT_TOO_LARGE: 'A complete result item cannot fit the MCP output budget.',
  DETAIL_REF_INVALID: 'A details:<UUID> reference is required.',
  DETAIL_EXPIRED: 'The temporary detail has expired or was evicted.',
  DETAIL_QUOTA_EXCEEDED: 'The temporary detail cannot fit the project detail limit.',
  DETAIL_STORAGE_INVALID: 'Temporary detail storage is unavailable or invalid.',
  DETAIL_OFFSET_INVALID: 'The detail offset must be within the file at a UTF-8 character boundary.',
  GAME_CAPABILITIES_PAGE_INVALID: 'Use page-only options with the page view and a valid UTF-8 byte offset.',
  GAME_CAPABILITIES_SNAPSHOT_REQUIRED: 'Continue with the snapshot returned by the first capability page.',
  GAME_CAPABILITIES_SNAPSHOT_MISMATCH: 'The capability document changed. Restart from offset zero.',
  USAGE_FILTER_INVALID: 'Use documented bounded usage filters and explicit ISO timestamps.',
  USAGE_ROLE_INVALID: 'A usage role must match the native role ID domain.',
  USAGE_PROFILE_INVALID: 'The selected usage configuration is invalid.',
  USAGE_LEDGER_INVALID: 'The usage ledger is invalid or belongs to another project.',
  USAGE_LEDGER_BUSY: 'The usage ledger has pending sidecars; retry after the local import completes.',
  USAGE_PAGE_INVALID: 'Use a nonnegative UTF-8 byte offset and supported report format.',
  USAGE_SNAPSHOT_MISMATCH: 'The usage report changed. Restart from offset zero.',
  USAGE_COMPARISON_UNKNOWN: 'Select an explicitly configured usage comparison.',
  USAGE_COMPARISON_INVALID: 'A stable comparison identifier is required.',
  USAGE_PRICE_INVALID: 'The locally configured price scenario is invalid.',
  USAGE_REPORT_INVALID: 'Select a supported usage report.',
  USAGE_OUTPUT_TOO_LARGE: 'Use the bounded usage page tool.',
  RUN_DEADLINE_INVALID: 'The operation deadline configuration is invalid.',
  RUN_CONTEXT_INVALID: 'The operation context is invalid.',
  RUN_DEADLINE_EXCEEDED: 'The operation budget is exhausted. Inspect the same operation before starting more work.',
  MCP_INTERNAL_ERROR: 'The read-only operation could not be completed.',
  RUN_DEADLINE_INVALID: 'The operation deadline configuration is invalid.',
  RUN_CONTEXT_INVALID: 'The operation context is invalid.',
  RUN_DEADLINE_EXCEEDED: 'The operation budget is exhausted. Inspect the same operation before starting more work.',
  INVENTORY_PAGE_INVALID: 'Use a valid task inventory offset, limit and snapshotId.',
  INVENTORY_FILTER_INVALID: 'Use nonblank task filters of at most 200 UTF-8 bytes without control characters.',
  INVENTORY_SNAPSHOT_REQUIRED: 'Continue with the snapshotId returned by the first task page.',
  INVENTORY_SNAPSHOT_CHANGED: 'The task authority changed. Restart from the first page.',
  INVENTORY_SOURCE_INVALID: 'The existing task authority did not provide a valid inventory snapshot.',
  TASKS_STORE_UNAVAILABLE: 'The existing task authority could not be read; no empty inventory was inferred.',
  INVALID_ROLE_REGISTRY: 'The project role catalogue is invalid.',
  INVALID_ROLE_POLICY: 'The project role policy is invalid.',
  ROLES_NOT_CONFIGURED: 'The selected project has no configured role catalogue.',
  ROLES_STORE_UNAVAILABLE: 'The existing task authority could not be read; role coverage is unknown.',
  ROLES_NOT_FOUND: 'The requested role was not found in the catalogue or task assignments.',
  ROLES_INPUT_INVALID: 'The role view arguments are invalid.',
  ROLES_SNAPSHOT_REQUIRED: 'Continue with the snapshot returned by the first role page.',
  ROLES_SNAPSHOT_MISMATCH: 'The role catalogue, durable task state or holder membership changed; restart from the first page.',
  SOURCE_ONLY_PROFILE_INVALID: 'The source-only profile contains an unsupported field.',
  SOURCE_READ_NOT_CONFIGURED: 'Configure explicit source-read roots or files in the selected project.',
  SOURCE_READ_PROFILE_INVALID: 'The source-read configuration is invalid.',
  SOURCE_READ_PATH_INVALID: 'A bounded local source path without traversal is required.',
  SOURCE_READ_PATH_DENIED: 'This private or excluded path is outside the source view.',
  SOURCE_READ_OUTSIDE_ROOTS: 'The source path is outside the configured roots.',
  SOURCE_READ_SYMLINK_REFUSED: 'Symbolic links and junctions are outside the source view.',
  SOURCE_READ_NOT_FOUND: 'The configured source path was not found.',
  SOURCE_READ_NOT_FILE: 'The selected source path is not a regular file.',
  SOURCE_READ_TOO_LARGE: 'The source exceeds the configured byte limit.',
  SOURCE_READ_INVALID_UTF8: 'The source is not valid UTF-8 text.',
  SOURCE_READ_BINARY_REFUSED: 'Binary or unsupported control bytes are outside the source-text view.',
  SOURCE_READ_CREDENTIAL_CONTENT: 'A recognized credential value is protected. No source body was returned.',
  SOURCE_READ_OFFSET_INVALID: 'The offset must be within the source at a UTF-8 character boundary.',
  SOURCE_READ_LINE_INVALID: 'The line must be a positive safe integer.',
  SOURCE_READ_LINE_OUT_OF_RANGE: 'The requested source line does not exist.',
  SOURCE_READ_INPUT_INVALID: 'The source-read arguments are invalid.',
  SOURCE_READ_SNAPSHOT_REQUIRED: 'Continue with the snapshot returned by the first source page.',
  SOURCE_READ_SNAPSHOT_MISMATCH: 'The source or its policy changed. Restart from the first page.',
  SOURCE_READ_SHA256_MISMATCH: 'The source does not match the requested checksum.',
  SOURCE_READ_CHANGED: 'The source or its path changed during the read.',
  SOURCE_READ_IO_ERROR: 'The source could not be read with the existing filesystem permissions.',
  SOURCE_READ_OUTPUT_TOO_LARGE: 'A complete source page cannot fit the output budget.',
  SOURCE_LIST_PROFILE_INVALID: 'The selected source-list configuration is invalid.',
  SOURCE_LIST_PATH_INVALID: 'A bounded local directory path without traversal is required.',
  SOURCE_LIST_PATH_DENIED: 'This private or excluded directory is outside the source view.',
  SOURCE_LIST_OUTSIDE_ROOTS: 'The directory is outside the configured source roots.',
  SOURCE_LIST_SYMLINK_REFUSED: 'Symbolic links and junctions are outside the source view.',
  SOURCE_LIST_NOT_FOUND: 'The configured source directory was not found.',
  SOURCE_LIST_NOT_DIRECTORY: 'The selected source path is not a directory.',
  SOURCE_LIST_SCAN_LIMIT: 'The directory exceeds the bounded scan. Select a smaller directory.',
  SOURCE_LIST_OFFSET_INVALID: 'The offset must be within the visible directory entries.',
  SOURCE_LIST_LIMIT_INVALID: 'The listing limit must be between one and 100.',
  SOURCE_LIST_INPUT_INVALID: 'The source-list arguments are invalid.',
  SOURCE_LIST_COUNT_BEFORE_REQUIRED: 'Extension counts require a countBefore timestamp.',
  SOURCE_LIST_COUNT_BEFORE_INVALID: 'Provide a valid UTC timestamp with seconds and optional three-digit milliseconds.',
  SOURCE_LIST_COUNT_EXTENSIONS_INVALID: 'Provide one to 16 unique filename extensions, each a dot followed by one to 16 ASCII letters or digits.',
  SOURCE_LIST_SNAPSHOT_REQUIRED: 'Continue with the snapshot returned by the first listing page.',
  SOURCE_LIST_SNAPSHOT_MISMATCH: 'The directory or its policy changed. Restart from the first page.',
  SOURCE_LIST_CHANGED: 'A source directory or entry changed during inspection.',
  SOURCE_LIST_IO_ERROR: 'The source directory could not be inspected with the existing filesystem permissions.',
  SOURCE_LIST_OUTPUT_TOO_LARGE: 'A complete directory entry cannot fit the output budget.',
  SOURCE_FIND_INPUT_INVALID: 'The source-find arguments are invalid.',
  SOURCE_FIND_LITERAL_INVALID: 'Provide a nonempty Unicode literal of at most 1024 UTF-8 bytes.',
  SOURCE_FIND_OFFSET_INVALID: 'The search offset must be within the source at a UTF-8 character boundary.',
  SOURCE_FIND_LIMIT_INVALID: 'The search limit must be an integer from 1 through 100.',
  SOURCE_FIND_SNAPSHOT_REQUIRED: 'Continue with the search snapshot returned by the first result.',
  SOURCE_FIND_SNAPSHOT_MISMATCH: 'The source, its policy, or the literal changed. Restart the search from offset zero.',
  SOURCE_FIND_OUTPUT_TOO_LARGE: 'A complete source match cannot fit the output budget.',
  SOURCE_PATHS_PROFILE_INVALID: 'The selected source-paths configuration is invalid.',
  SOURCE_PATHS_INPUT_INVALID: 'The source-paths arguments are invalid.',
  SOURCE_PATHS_PATH_INVALID: 'A bounded local directory path without traversal is required.',
  SOURCE_PATHS_LITERAL_INVALID: 'Provide a nonempty Unicode literal of at most 1024 UTF-8 bytes without NUL.',
  SOURCE_PATHS_OFFSET_INVALID: 'The offset must be within the matching source paths.',
  SOURCE_PATHS_LIMIT_INVALID: 'The path lookup limit must be an integer from 1 through 100.',
  SOURCE_PATHS_SNAPSHOT_REQUIRED: 'Continue with the snapshot returned by the first path lookup page.',
  SOURCE_PATHS_SNAPSHOT_MISMATCH: 'The source paths, policy, or literal changed. Restart the lookup from offset zero.',
  SOURCE_PATHS_PATH_DENIED: 'This private or excluded directory is outside the source view.',
  SOURCE_PATHS_OUTSIDE_ROOTS: 'The directory is outside the configured source roots.',
  SOURCE_PATHS_NOT_DIRECTORY: 'The selected source path is not a directory.',
  SOURCE_PATHS_NOT_FOUND: 'The configured source directory was not found.',
  SOURCE_PATHS_SYMLINK_REFUSED: 'Symbolic links and junctions are outside the source view.',
  SOURCE_PATHS_CHANGED: 'A source directory or entry changed during inspection.',
  SOURCE_PATHS_IO_ERROR: 'The source paths could not be inspected with the existing filesystem permissions.',
  SOURCE_PATHS_SCAN_LIMIT: 'The recursive lookup exceeds its bounded scan. Select a smaller directory.',
  SOURCE_PATHS_OUTPUT_LIMIT: 'A complete source path cannot fit the output budget.',
  OUTBOX_PROFILE_INVALID: 'The optional OUTBOX configuration is invalid.',
  DOCTOR_PROFILE_INVALID: 'The selected project cannot be inspected.',
  DOCTOR_OUTPUT_TOO_LARGE: 'The complete diagnostic cannot fit the output budget.',
});

const TASK_METADATA_MESSAGES = Object.freeze({
  TASK_NOT_FOUND: 'The requested task was not found in the existing task authority.',
  TASK_METADATA_INVALID: 'The task authority did not provide valid stored task metadata.',
  TASKS_STORE_UNAVAILABLE: MESSAGES.TASKS_STORE_UNAVAILABLE,
});

const TASK_ACCEPTANCE_MESSAGES = Object.freeze({
  TASK_ACCEPTANCE_INVALID: 'The task authority did not provide valid stored task acceptance.',
  TASK_ACCEPTANCE_PAGE_INVALID: 'Use a complete UTF-8 byte offset within the task acceptance document.',
  TASK_ACCEPTANCE_SNAPSHOT_MISMATCH: 'The task acceptance document changed; restart from offset zero.',
  TASK_ACCEPTANCE_UNAVAILABLE: 'Task acceptance content could not be returned.',
  MCP_OUTPUT_TOO_LARGE: MESSAGES.MCP_OUTPUT_TOO_LARGE,
});

const TASK_TEXT_MESSAGES = Object.freeze({
  TASK_TEXT_INVALID: 'The task authority did not provide valid stored task text.',
  TASK_TEXT_PAGE_INVALID: 'Use a complete UTF-8 byte offset within the task text document.',
  TASK_TEXT_SNAPSHOT_MISMATCH: 'The task text document changed; restart from offset zero.',
  TASK_TEXT_UNAVAILABLE: 'Task text content could not be returned.',
  MCP_OUTPUT_TOO_LARGE: MESSAGES.MCP_OUTPUT_TOO_LARGE,
});

const REQUEST_METADATA_MESSAGES = Object.freeze({
  REQUEST_NOT_FOUND: 'No committed request with this ID was found. This does not authorize restarting an external operation.',
  REQUEST_METADATA_INVALID: 'The stored request metadata is invalid or inconsistent.',
  REQUESTS_STORE_UNAVAILABLE: 'The selected task authority could not provide the request receipt.',
});

const HISTORY_METADATA_MESSAGES = Object.freeze({
  HISTORY_STORE_UNAVAILABLE: 'The selected task authority could not provide the event history.',
  HISTORY_METADATA_INVALID: 'The stored event metadata is invalid or inconsistent.',
});

const COMMAND_CHECK_MESSAGES = Object.freeze({
  LAUNCH_NOT_CONFIGURED: "The project has no configured local runner for command checking.",
  COMMAND_NOT_APPROVED: "The project has not approved this exact command specification.",
  COMMAND_APPROVAL_CHANGED: "The selected command approval changed during the check.",
  COMMAND_CHANGED: "The command specification no longer matches its approved bytes.",
  COMMAND_INVALID: "The approved command specification is invalid.",
  COMMAND_RESOURCE_INVALID: "The command has an invalid resource declaration.",
  COMMAND_INPUT_INVALID: "The command has an invalid input declaration.",
  COMMAND_RESOURCE_MISMATCH: "The approved command is bound to a different project resource.",
  COMMAND_INPUT_NOT_FILE: "A declared command input is not a regular file.",
  COMMAND_INPUT_MISMATCH: "A declared command input no longer matches its approved pin.",
  COMMAND_INPUT_CHANGED: "A declared command input changed during the check.",
  RESULT_PREEXISTS: "A declared output already exists. Preserve it and reconcile the original operation.",
  COMMAND_CHECK_UNAVAILABLE: "The selected project command files could not be checked.",
});

const DEPLOYMENT_OBSERVATION_MESSAGES = Object.freeze({
  DEPLOYMENT_NOT_CONFIGURED: "The selected project has no configured deployment with that ID.",
  DEPLOYMENT_PROFILE_INVALID: "The selected deployment configuration is invalid.",
  DEPLOYMENT_ROOT_INVALID: "The configured deployment root is invalid.",
  DEPLOYMENT_MANIFEST_INVALID: "The configured deployment manifest is invalid.",
  DEPLOYMENT_MANIFEST_MISMATCH: "The deployment manifest no longer matches its project-pinned digest.",
  DEPLOYMENT_MEMBER_INVALID: "The selected manifest contains an invalid file path.",
  DEPLOYMENT_MEMBER_DUPLICATE: "The selected manifest contains duplicate or colliding file paths.",
  DEPLOYMENT_CHANGED: "The selected deployment files changed during the observation.",
  DEPLOYMENT_SOURCE_NOT_CONFIGURED: "The selected deployment has no configured source tree to compare.",
  DEPLOYMENT_UNAVAILABLE: "The configured deployment could not be inspected.",
});

const OUTBOX_LIST_MESSAGES = Object.freeze({
  OUTBOX_NOT_CONFIGURED: 'Configure an existing OUTBOX directory in the selected project.',
  OUTBOX_PROFILE_INVALID: MESSAGES.OUTBOX_PROFILE_INVALID,
  OUTBOX_NOT_DIRECTORY: 'The configured OUTBOX must be an existing plain directory.',
  OUTBOX_DIRECTORY_CHANGED: 'The configured OUTBOX directory changed during the read.',
  OUTBOX_MESSAGE_ID_INVALID: 'Use a complete OUTBOX message ID.',
  OUTBOX_ACCESS_DENIED: 'The cursor is outside the selected project or permitted sender view.',
  OUTBOX_LIMIT_INVALID: 'Use an OUTBOX list limit from 1 through 100.',
  OUTBOX_SCAN_LIMIT: 'The OUTBOX directory exceeds the producer scan limit; no empty result was inferred.',
  OUTBOX_MESSAGE_INVALID: 'An eligible OUTBOX message is invalid for this project and recipient.',
  OUTBOX_MESSAGE_CHANGED: 'An eligible OUTBOX message changed during the read.',
  OUTBOX_OUTPUT_TOO_LARGE: 'A complete OUTBOX metadata entry exceeds the producer output budget.',
  SYMLINK_PATH_REFUSED: 'Symbolic links and junctions are not accepted in the OUTBOX path.',
  PATH_NOT_DIRECTORY: 'An OUTBOX path component is not a directory.',
  PATH_CHANGED_DURING_READ: 'An OUTBOX path component changed during verification.',
  PATH_OUTSIDE_ROOT: 'The OUTBOX path is outside its configured root.',
  OUTBOX_READ_UNAVAILABLE: 'The configured OUTBOX metadata could not be read.',
});
const OUTBOX_MESSAGE_ID_PATTERN = '^om-([0-9a-f]{16})-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})-([0-9a-f]{64})$';
const OUTBOX_MESSAGE_ID = new RegExp(OUTBOX_MESSAGE_ID_PATTERN);
const OUTBOX_SHA256_PATTERN = '^[0-9a-f]{64}$';
const OUTBOX_SHA256 = new RegExp(OUTBOX_SHA256_PATTERN);
const OUTBOX_REQUEST_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$';

const OUTBOX_SHOW_MESSAGES = Object.freeze({
  OUTBOX_NOT_CONFIGURED: "Configure an existing OUTBOX directory in the selected project.",
  OUTBOX_PROFILE_INVALID: "The optional OUTBOX configuration is invalid.",
  OUTBOX_NOT_DIRECTORY: "The configured OUTBOX must be an existing plain directory.",
  OUTBOX_DIRECTORY_CHANGED: "The configured OUTBOX directory changed during the read.",
  OUTBOX_MESSAGE_ID_INVALID: "Use a complete OUTBOX message ID.",
  OUTBOX_ACCESS_DENIED: "The message is outside the selected project or permitted sender view.",
  OUTBOX_MESSAGE_INVALID: "An eligible OUTBOX message is invalid for this project and recipient.",
  OUTBOX_MESSAGE_CHANGED: "The OUTBOX message content or file identity changed; restart from its first page.",
  OUTBOX_OUTPUT_TOO_LARGE: "The OUTBOX content page cannot fit a complete character within its output budget.",
  SYMLINK_PATH_REFUSED: "Symbolic links and junctions are not accepted in the OUTBOX path.",
  PATH_NOT_DIRECTORY: "An OUTBOX path component is not a directory.",
  PATH_CHANGED_DURING_READ: "An OUTBOX path component changed during verification.",
  PATH_OUTSIDE_ROOT: "The OUTBOX path is outside its configured root.",
  OUTBOX_READ_UNAVAILABLE: "The configured OUTBOX message could not be read.",
  OUTBOX_OFFSET_INVALID: "Use a byte offset at a complete UTF-8 character boundary within the message.",
  OUTBOX_SNAPSHOT_REQUIRED: "Continue with the snapshot returned by the first OUTBOX content page.",
  OUTBOX_SNAPSHOT_INVALID: "Use a complete lowercase SHA-256 snapshot token.",
  OUTBOX_HASH_INVALID: "Use a complete lowercase SHA-256 content hash.",
});

const GAME_CAPABILITY_MESSAGES = Object.freeze({
  GAME_PROFILE_MISSING: gameAdvice('GAME_PROFILE_MISSING').message,
  GAME_PROJECT_MISSING: gameAdvice('GAME_PROJECT_MISSING').message,
  GAME_PROVIDER_MISSING: gameAdvice('GAME_PROVIDER_MISSING').message,
  GAME_NOT_CONFIGURED: 'Configure a trusted game provider for the selected project.',
  GAME_PROFILE_INVALID: 'The selected project game configuration is invalid.',
  GAME_PROFILE_CHANGED: 'The project game policy changed during capability discovery.',
  GAME_PROJECT_CHANGED: 'The selected project identity changed during capability discovery.',
  GAME_PROVIDER_INVALID: 'The configured game provider cannot supply capability metadata.',
  GAME_PROVIDER_CHANGED: 'The configured game provider no longer matches its pinned entry.',
  GAME_PROVIDER_FAILED: gameAdvice('GAME_PROVIDER_FAILED').message,
  GAME_PROVIDER_RESULT_INVALID: 'The configured game provider returned invalid capability metadata.',
  GAME_ARGUMENTS_INVALID: 'The capability filter is invalid.',
  GAME_CAPABILITIES_UNAVAILABLE: 'Game capability metadata could not be obtained.',
});

const GAME_CAPABILITY_PAGE_ERRORS = Object.freeze({
  USAGE_PAGE_INVALID: 'GAME_CAPABILITIES_PAGE_INVALID',
  USAGE_SNAPSHOT_MISMATCH: 'GAME_CAPABILITIES_SNAPSHOT_MISMATCH',
  USAGE_OUTPUT_TOO_LARGE: 'MCP_OUTPUT_TOO_LARGE',
});

const CENSUS_MESSAGES = Object.freeze({
  CENSUS_INPUT_INVALID: 'Supply a valid normalized agent observation for the selected project.',
  CENSUS_INPUT_LIMIT: 'The normalized agent evidence document exceeds its byte limit.',
  CENSUS_INPUT_TOO_LARGE: 'Supply a nonempty normalized observation no larger than one MiB.',
  CENSUS_INPUT_CHANGED: 'The observation bytes changed; retain the intended snapshot before continuing.',
  CENSUS_INPUT_SENSITIVE: 'The observation contains sensitive material; supply only intentionally published normalized evidence.',
  CENSUS_SENSITIVE_INPUT: 'A recognized credential value is protected; no census data was returned.',
  CENSUS_PROJECT_MISMATCH: 'The selected project and normalized observation must match.',
  CENSUS_TIME_INVALID: 'A fixed explicit as-of time with time zone is required.',
  CENSUS_TIMEZONE_INVALID: 'Use an explicit supported time zone.',
  CENSUS_FRESHNESS_INVALID: 'Role activity freshness must be greater than zero and at most 60 minutes.',
  CENSUS_REPORT_INVALID: 'Use a complete agent census report.',
  CENSUS_SNAPSHOT_MISMATCH: 'The census changed. Restart from offset zero.',
  CENSUS_SECTION_INVALID: 'Select a census detail section.',
  CENSUS_PAGE_INVALID: 'Use page-only options with the page view and a valid UTF-8 byte offset.',
  CENSUS_SNAPSHOT_REQUIRED: 'Continue with the snapshot returned by the first census page.',
  CENSUS_OUTPUT_LIMIT: 'The complete census result cannot fit the MCP output budget.',
  CENSUS_UNAVAILABLE: 'The census could not be read from the permitted observation.',
});
const CENSUS_PAGE_ERRORS = Object.freeze({
  USAGE_PAGE_INVALID: 'CENSUS_PAGE_INVALID',
  USAGE_SNAPSHOT_MISMATCH: 'CENSUS_SNAPSHOT_MISMATCH',
  USAGE_OUTPUT_TOO_LARGE: 'CENSUS_OUTPUT_LIMIT',
});

const hashSchema = { type: 'string', pattern: '^[a-fA-F0-9]{64}$', minLength: 64, maxLength: 64 };
const offsetSchema = { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const lineSchema = { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER };
const pathSchema = { type: 'string', minLength: 1, maxLength: 4096 };
const roleIdSchema = { type: ['string', 'null'], minLength: 1, maxLength: 200 };
const actorSchema = {
  type: 'object', properties: {
    sessionUuid: { type: 'string', pattern: '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$' },
    name: { type: 'string', minLength: 1, maxLength: 200 },
  }, required: ['sessionUuid', 'name'], additionalProperties: false,
};
const annotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
// Source-only profiles expose a closed set with no task-authority readers.
const SOURCE_ONLY_TOOLS = new Set([
  'shift_doctor', 'shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths',
]);
const DEFINITIONS = [
  {
    name: 'shift_doctor',
    description: 'Inspect the launch-selected project capabilities without running helpers or opening its task store.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations,
  },
  {
    name: 'shift_source_read',
    description: 'Read bounded UTF-8 source from a byte offset or a one-based line; supply only one selector. Continue with nextOffset as offset and snapshot, omitting line.',
    inputSchema: {
      type: 'object', properties: { path: pathSchema, line: lineSchema, offset: offsetSchema, snapshot: hashSchema, sha256: hashSchema },
      required: ['path'], additionalProperties: false,
    },
    annotations,
  },
  {
    name: 'shift_source_list',
    description: 'List one nonrecursive page of complete source names. Optional countBefore and countExtensions add regular-file age counts across the permitted directory. Continue with the same count options, nextOffset and snapshot.',
    inputSchema: {
      type: 'object', properties: {
        path: pathSchema, offset: offsetSchema, snapshot: hashSchema,
        limit: { type: 'integer', minimum: 1, maximum: 100 },
        countBefore: { type: 'string', minLength: 20, maxLength: 24,
          pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d{3})?Z$' },
        countExtensions: { type: 'array', minItems: 1, maxItems: 16, uniqueItems: true,
          items: { type: 'string', minLength: 2, maxLength: 17, pattern: '^\\.[a-zA-Z0-9]{1,16}$' } },
      },
      required: ['path'], additionalProperties: false,
    },
    annotations,
  },
  {
    name: 'shift_source_find',
    description: 'Find exact literal byte spans, including overlaps, in one authorized source file. Continue with nextOffset and snapshot; open a hit with source_read and sourceSnapshot.',
    inputSchema: {
      type: 'object', properties: {
        path: pathSchema, literal: { type: 'string', minLength: 1, maxLength: 1024 },
        offset: offsetSchema, snapshot: hashSchema, sha256: hashSchema,
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['path', 'literal'], additionalProperties: false,
    },
    annotations,
  },
  {
    name: 'shift_source_paths',
    description: 'Find complete descendant paths containing an exact literal within a required source directory. Paths are relative to that directory. Continue with the same literal, nextOffset and snapshot.',
    inputSchema: {
      type: 'object', properties: {
        path: pathSchema, literal: { type: 'string', minLength: 1, maxLength: 1024 },
        offset: offsetSchema, snapshot: hashSchema,
        limit: { type: 'integer', minimum: 1, maximum: 100 },
      },
      required: ['path', 'literal'], additionalProperties: false,
    },
    annotations,
  },
  {
    name: 'shift_roles_list',
    description: 'Read role coverage and criticality from the selected project. No claim or renewal. Continue with nextOffset and snapshot; unknown coverage is never a vacancy.',
    inputSchema: {
      type: 'object', properties: {
        offset: offsetSchema, snapshot: hashSchema, limit: { type: 'integer', minimum: 1, maximum: 100 },
      }, additionalProperties: false,
    }, annotations,
  },
  {
    name: 'shift_roles_show',
    description: 'Read one role summary, complete holder assignments, or a Unicode text page. limit applies to holders. Text offsets count Unicode scalars. No task mutation.',
    inputSchema: {
      type: 'object', properties: {
        roleId: roleIdSchema, view: { type: 'string', enum: ['summary', 'holders', 'title', 'description', 'instructions'] },
        offset: offsetSchema, snapshot: hashSchema, limit: { type: 'integer', minimum: 1, maximum: 100 },
      }, required: ['roleId'], additionalProperties: false,
    }, annotations,
  },
  {
    name: 'shift_roles_next',
    description: 'Recommend current or eligible role work with same-snapshot role context. No role ID needed and no claim. Expired work requires explicit project policy; a supplied identity grants no authority.',
    inputSchema: {
      type: 'object', properties: { actor: actorSchema, includeExpired: { type: 'boolean' } },
      additionalProperties: false,
    }, annotations,
  },

{"name":"shift_usage_status","description":"Read local usage source freshness, coverage and ledger status. No collection, helper, network or file creation.","inputSchema":{"type":"object","properties":{},"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}},
{"name":"shift_usage_summary","description":"Read measured/estimated counts separately. Filters: from,to,provider,model,client,agentId,sessionId,role,taskId,runId,attemptId,machineId,phase,quality. Missing values remain null.","inputSchema":{"type":"object","properties":{"filters":{"type":"object","maxProperties":14,"additionalProperties":{"type":"string","minLength":1,"maxLength":256}},"groupBy":{"type":"string","minLength":1,"maxLength":32}},"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}},
{"name":"shift_usage_page","description":"Read JSON or summary CSV in UTF-8 byte pages. Continue with nextOffset and snapshot. Filters match usage_summary. No files are created.","inputSchema":{"type":"object","properties":{"report":{"enum":["summary","status","compare"]},"comparisonId":{"type":"string","minLength":1,"maxLength":128},"filters":{"type":"object","maxProperties":14,"additionalProperties":{"type":"string","minLength":1,"maxLength":256}},"groupBy":{"type":"string","minLength":1,"maxLength":32},"format":{"enum":["json","csv"]},"offset":{"type":"integer","minimum":0,"maximum":9007199254740991},"snapshot":{"type":"string","pattern":"^[a-fA-F0-9]{64}$","minLength":64,"maxLength":64}},"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}},
{"name":"shift_usage_compare","description":"Inspect an owner-configured comparison. Unverified capture or accepted outcomes block a savings claim; this tool never runs the task helper.","inputSchema":{"type":"object","properties":{"id":{"type":"string","minLength":1,"maxLength":128}},"required":["id"],"additionalProperties":false},"annotations":{"readOnlyHint":true,"destructiveHint":false,"idempotentHint":true,"openWorldHint":false}},
  {
    name: 'shift_tasks_list',
    description: 'List tasks by state, role, resource, literal ID/title and runId (AND). Use compact for ID/state/revision tuples. Repeat filters with nextOffset and snapshotId. Byte limits apply.',
    inputSchema: {
      type: 'object', properties: {
        offset: { ...offsetSchema, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 100, default: 25 },
        compact: { type: 'boolean' },
        snapshotId: { type: 'string', minLength: 1 },
        literal: { type: 'string', minLength: 1, maxLength: 200 },
        runId: { type: 'string', minLength: 1, maxLength: 200 },
        state: { type: 'string', enum: ['open', 'in_progress', 'waiting', 'blocked', 'awaiting_author', 'completed', 'cancelled'] },
        role: { type: 'string', minLength: 1, maxLength: 200 },
        resource: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' },
      }, additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_agents_census',
    description: 'Project an admitted observation into a fixed-time agent census. Read a complete summary or UTF-8 section pages. No collector, task helper or automatic role action.',
    inputSchema: {
      type: 'object', properties: {
        source: pathSchema,
        view: { type: 'string', enum: ['summary', 'page'] },
        sha256: { ...hashSchema, pattern: '^[a-f0-9]{64}$' },
        asOf: { type: 'string', minLength: 1, maxLength: 100 },
        timezone: { type: 'string', minLength: 1, maxLength: 100 },
        freshnessMinutes: { type: 'integer', minimum: 1, maximum: 60 },
        section: { type: 'string', enum: ['names', 'roster', 'roles', 'coverage', 'excluded', 'unknownActivity', 'byMachine', 'byWorkstream'] },
        offset: offsetSchema,
        snapshot: { ...hashSchema, pattern: '^[a-f0-9]{64}$' },
        limitBytes: { type: 'integer', minimum: 64, maximum: 1200 },
      }, required: ['source'], additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_game_capabilities',
    description: 'Inspect complete capability metadata from the trusted game provider. Default full view returns the whole value; page view returns UTF-8 JSON pages with a snapshot. Imports, constructs and describes provider code; does not execute a game operation.',
    inputSchema: {
      type: 'object', properties: {
        operation: { type: 'string', enum: [...GAME_OPERATIONS] },
        view: { type: 'string', enum: ['full', 'page'] },
        offset: offsetSchema,
        snapshot: { ...hashSchema, pattern: '^[a-f0-9]{64}$' },
        limitBytes: { type: 'integer', minimum: 64, maximum: 900 },
      }, additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_tasks_show',
    description: 'Read stored identity, state, assignment and linked-run metadata for one task. Explicit null is preserved. This does not inspect a live process or change the task.',
    inputSchema: {
      type: 'object', properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 200 },
      }, required: ['taskId'], additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_requests_show',
    description: 'Read selected metadata of one original committed task request. The saved revision and time are historical. A missing receipt never authorizes restarting an operation.',
    inputSchema: {
      type: 'object', properties: {
        requestId: { type: 'string', minLength: 1, maxLength: 200 },
      }, required: ['requestId'], additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_history',
    description: 'Read complete historical event metadata rows. Continue with nextSeq as afterSeq and the same taskId filter. No frozen snapshot or permission to retry an operation; the row limit does not bound the backend receipt scan.',
    inputSchema: {
      type: 'object', properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 200 },
        afterSeq: { ...offsetSchema, default: 0 },
        limit: { type: 'integer', minimum: 1, maximum: 1000, default: 20 },
      }, additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_command_check',
    description: 'Check an existing approved command and its declared files. This may read complete inputs; it does not start, reserve or authorize an operation.',
    inputSchema: {
      type: 'object', properties: {
        commandRef: { type: 'string', minLength: 1, maxLength: 512,
          description: 'Original portable project-relative command reference, at most 512 UTF-8 bytes.' },
        resourceId: { type: 'string', minLength: 1, maxLength: 128,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' },
      }, required: ['commandRef'], additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_deployments',
    description: 'Inspect configured deployments: list IDs, show a pinned manifest, verify installed files or compare source files. Verification may read all declared files; no install or launch.',
    inputSchema: {
      type: 'object', properties: {
        view: { enum: ['list', 'show', 'verify', 'compare'] },
        deploymentId: { type: 'string', minLength: 1, maxLength: 96,
          pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$',
          description: 'Required for show, verify and compare; forbidden for list.' },
      }, required: ['view'], additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_tasks_next',
    description: 'Bound callers get their own ready work first, then eligible work by role and priority. Unbound reads return unassigned work only. Skip one task for this read. No claim or launch.',
    inputSchema: {
      type: 'object', properties: {
        skip: { type: 'string', minLength: 1, maxLength: 200 },
        role: { type: 'string', minLength: 1, maxLength: 200 },
        resource: { type: 'string', minLength: 1, maxLength: 200 },
      }, additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_tasks_acceptance',
    description: 'Read complete stored task acceptance as JSON content pages bound to the project, task and revision. Continue with the snapshot and byte offset. This does not verify an artifact or authorize an action.',
    inputSchema: {
      type: 'object', properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 200 },
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        snapshot: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      }, required: ['taskId'], additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_tasks_text',
    description: 'Read the complete stored task title and next action as JSON content pages bound to the project, task and revision. Continue with the snapshot and byte offset. This content does not assign work or authorize an action.',
    inputSchema: {
      type: 'object', properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 200 },
        offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
        snapshot: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      }, required: ['taskId'], additionalProperties: false,
    }, annotations,
  },

  {
    name: 'shift_details_show',
    description: 'Read an existing immutable task detail in UTF-8 byte pages. A brief with nextUpdate.noteOffset zero puts lastNote first. Continue with nextOffset until null for the full snapshot. This does not repeat the original operation or publish a new detail.',
    inputSchema: {
      type: 'object', properties: {
        detail: { type: 'string', pattern: '^[dD][eE][tT][aA][iI][lL][sS]:[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' },
        offset: offsetSchema,
      }, required: ['detail'], additionalProperties: false,
    }, annotations,
  },

];

function directoryIdentity(stat) {
  return { dev: String(stat.dev), ino: String(stat.ino), birthtimeNs: String(stat.birthtimeNs) };
}
function directoryChain(root, operationContext) {
  return noSymlinkPath(path.parse(root).root, root,
    operationContext === undefined ? undefined : { operationContext }).map(record => {
    if (operationContext !== undefined) requireExecutionBudget(operationContext);
    const stat = fs.lstatSync(record.path, { bigint: true });
    if (operationContext !== undefined) requireExecutionBudget(operationContext);
    requireValue(stat.isDirectory() && !stat.isSymbolicLink() &&
      String(stat.dev) === record.dev && String(stat.ino) === record.ino,
    'MCP_PROJECT_CHANGED', MESSAGES.MCP_PROJECT_CHANGED);
    return { path: record.path, identity: directoryIdentity(stat) };
  });
}
function assertScope(scope, operationContext) {
  try {
    if (operationContext !== undefined) requireExecutionBudget(operationContext);
    const currentRoot = fs.realpathSync.native(scope.root);
    if (operationContext !== undefined) requireExecutionBudget(operationContext);
    requireValue(samePath(currentRoot, scope.root),
      'MCP_PROJECT_CHANGED', MESSAGES.MCP_PROJECT_CHANGED);
    // Compare fresh observations directly with the captured chain. Building a
    // second temporary chain would lstat every ancestor twice on each request.
    for (const record of scope.chain) {
      if (operationContext !== undefined) requireExecutionBudget(operationContext);
      const stat = fs.lstatSync(record.path, { bigint: true });
      if (operationContext !== undefined) requireExecutionBudget(operationContext);
      requireValue(stat.isDirectory() && !stat.isSymbolicLink() &&
        String(stat.dev) === record.identity.dev &&
        String(stat.ino) === record.identity.ino &&
        String(stat.birthtimeNs) === record.identity.birthtimeNs,
      'MCP_PROJECT_CHANGED', MESSAGES.MCP_PROJECT_CHANGED);
    }
  } catch (error) {
    if (operationContext !== undefined && isExecutionControlError(error)) throw error;
    fail('MCP_PROJECT_CHANGED', MESSAGES.MCP_PROJECT_CHANGED);
  }
}
function assertPostDispatchScope(scope, operationContext, observation) {
  try { assertScope(scope, operationContext); }
  catch (error) {
    // Expiry stops additional scope I/O, including expiry during the check.
    // Keep the actual result already received from this request's dispatch.
    if ((observation.dispatchResultReceived === true || observation.detailResultReceived === true) &&
        isExecutionControlError(error) && error.code === 'RUN_DEADLINE_EXCEEDED') return;
    throw error;
  }
}
function captureScope(projectPath) {
  // Startup validation owns its budget; it is never reused for tool requests.
  const operationContext = createExecutionContext();
  requireValue(typeof projectPath === 'string' && projectPath.trim().length > 0 &&
    !projectPath.includes('\0') && Buffer.byteLength(projectPath, 'utf8') <= 4096,
  'MCP_PROJECT_REQUIRED', MESSAGES.MCP_PROJECT_REQUIRED);
  try {
    requireExecutionBudget(operationContext);
    const root = fs.realpathSync.native(path.resolve(projectPath));
    requireExecutionBudget(operationContext);
    const chain = directoryChain(root, operationContext);
    const profile = loadProject(root, {
      purpose: 'source', resolveArtifactRoots: false, validateCapabilityProfiles: false,
    }, { operationContext });
    const scope = { root, projectId: profile.projectId, kind: profile.kind === 'source-only' ? 'source-only' : 'task', chain };
    requireValue(samePath(profile.root, root), 'MCP_PROJECT_CHANGED', MESSAGES.MCP_PROJECT_CHANGED);
    assertScope(scope, operationContext);
    return scope;
  } catch (error) {
    if (isExecutionControlError(error) ||
        (error instanceof ShiftError && error.code === 'MCP_PROJECT_CHANGED')) throw error;
    fail('MCP_PROJECT_UNAVAILABLE', MESSAGES.MCP_PROJECT_UNAVAILABLE);
  }
}
function currentProfile(scope, diagnostic, purpose = 'source', capability = purpose, operationContext, resolveArtifactRoots = false, policyReplay = false) {
  assertScope(scope, operationContext);
  let profile;
  try {
    // Current local-owner policy is reloaded for every call. Atomic profile
    // updates are allowed; caller arguments never choose or rewrite a profile.
    profile = loadProject(scope.root, {
      purpose: diagnostic ? 'doctor' : purpose, capability: diagnostic ? 'doctor' : capability, expectedKind: scope.kind,
      resolveArtifactRoots: resolveArtifactRoots || policyReplay,
      validateCapabilityProfiles: !diagnostic && !policyReplay,
    }, operationContext === undefined ? undefined : { operationContext });
  } catch (error) {
    if (operationContext !== undefined && isExecutionControlError(error)) throw error;
    if (capability === 'game' && error instanceof ShiftError && error.code === 'GAME_PROFILE_MISSING') throw error;
    if (error instanceof ShiftError && error.code === 'PROFILE_KIND_CHANGED')
      fail('MCP_PROJECT_CHANGED', MESSAGES.MCP_PROJECT_CHANGED);
    if (error instanceof ShiftError &&
        ['SOURCE_READ_PROFILE_INVALID', 'OUTBOX_PROFILE_INVALID', 'INVALID_ROLE_POLICY', 'SOURCE_ONLY_PROFILE_INVALID'].includes(error.code)) throw error;
    if (error instanceof RoleError && error.code === 'INVALID_ROLE_REGISTRY') throw error;
    fail('MCP_PROJECT_UNAVAILABLE', MESSAGES.MCP_PROJECT_UNAVAILABLE);
  }
  requireValue(samePath(profile.root, scope.root) && profile.projectId === scope.projectId,
    'MCP_PROJECT_CHANGED', MESSAGES.MCP_PROJECT_CHANGED);
  assertScope(scope, operationContext);
  return profile;
}

function textResult(payload, isError = false) {
  return { content: [{ type: 'text', text: JSON.stringify(payload) }], ...(isError ? { isError: true } : {}) };
}
function fits(result) {
  return encodedBytes(result) <= MCP_APPLICATION_RESULT_BYTES;
}
function requireBudget(result) {
  requireValue(fits(result), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}
function safeToolError(error) {
  const code = (error instanceof ShiftError || error instanceof RoleError) && Object.hasOwn(MESSAGES, error.code)
    ? error.code : 'MCP_INTERNAL_ERROR';
  const projected = { code, message: MESSAGES[code] };
  if (code === 'ROLES_NOT_CONFIGURED') {
    const revision = error.details?.policyRevision;
    if (revision === null || (Number.isSafeInteger(revision) && revision > 0)) {
      projected.details = { policyRevision: revision };
    }
  }
  if (code === 'SOURCE_READ_PATH_DENIED' || code === 'SOURCE_READ_CREDENTIAL_CONTENT') {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'details');
      if (descriptor && Object.hasOwn(descriptor, 'value')) {
        const details = sourceRefusalDetails(code, descriptor.value);
        if (details !== undefined) projected.details = details;
      }
    } catch { /* Omit faulting metadata without invoking or exposing it. */ }
  }
  return requireBudget(textResult({ ok: false, error: projected }, true));
}
const TASK_INVENTORY_ERROR_CODES = new Set([
  'INVENTORY_PAGE_INVALID', 'INVENTORY_SNAPSHOT_REQUIRED',
  'INVENTORY_SNAPSHOT_CHANGED', 'INVENTORY_SOURCE_INVALID', 'INVENTORY_FILTER_INVALID',
]);

function taskInventoryError(error) {
  let code = 'TASKS_STORE_UNAVAILABLE';
  // Only a nominal error with an own data code may select a fixed public message.
  try {
    if (error instanceof ShiftError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string') {
        if (TASK_INVENTORY_ERROR_CODES.has(descriptor.value)) code = descriptor.value;
        else if (descriptor.value === 'OUTPUT_ID_BUDGET_EXCEEDED') code = 'MCP_OUTPUT_TOO_LARGE';
      }
    }
  } catch { /* Foreign or faulting error metadata selects only the fixed fallback. */ }
  fail(code, MESSAGES[code]);
}

function taskResultFits(result, requestId) {
  if (!fits(result)) return false;
  // The pinned modern codec adds these fields for tools/call. Building them from
  // SERVER_INFO keeps the reserve in sync with the actual fixed identity and is
  // conservative for legacy replies. No request ID is rewritten or truncated.
  const modern = { ...result, resultType: 'complete',
    _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } };
  return encodedBytes({ jsonrpc: '2.0', id: requestId, result: modern }) <= 2048;
}

function taskMetadataError(code) {
  return requireBudget(textResult({ ok: false, error: {
    code, message: TASK_METADATA_MESSAGES[code],
  } }, true));
}

function taskMetadataReadError(error) {
  let code = 'TASKS_STORE_UNAVAILABLE';
  try {
    if (error instanceof StoreError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') && descriptor.value === 'TASK_NOT_FOUND')
        code = 'TASK_NOT_FOUND';
    }
  } catch { /* Foreign or faulting metadata selects only the fixed fallback. */ }
  return taskMetadataError(code);
}

async function taskMetadataResult(profile, input, taskReader, requestId, operationContext, directiveActor) {
  let task;
  try {
    // Metadata reads share the caller budget and exclude write-side maintenance.
    const { cleanupDetails: _cleanupDetails, ...helper } = taskStoreOptions(profile);
    task = await taskReader({
      kind: profile.kind, dbPath: profile.dbPath, projectId: profile.projectId,
      ...helper, operationContext, ...(directiveActor && { directiveActor }),
    }, input.taskId, { section: 'metadata' });
  } catch (error) {
    return taskMetadataReadError(error);
  }
  let payload;
  try {
    payload = projectTaskMetadata(task, { projectId: profile.projectId, taskId: input.taskId });
    const status = assignmentStatus(task);
    const fits = candidate => taskResultFits(textResult(candidate), requestId);
    const decorate = value => taskReader === readTaskSnapshot
      ? withNotices(value, task.directives, task.addressed, fits) : value;
    let complete = decorate({ ...payload, assignmentStatus: status });
    if (!fits(complete) && payload.assignment) {
      complete = decorate({ ...payload, assignment: inlineAssignmentStatus(payload.assignment, status) });
    }
    // Preserve the original wire boundary and all mandatory notices even
    // when the complete identifiers leave no room for extra observations.
    payload = fits(complete) ? complete : decorate(payload);
  } catch {
    return taskMetadataError('TASK_METADATA_INVALID');
  }
  const result = textResult(payload);
  requireValue(taskResultFits(result, requestId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}

function taskAcceptanceError(code) {
  return requireBudget(textResult({ ok: false, error: {
    code, message: TASK_ACCEPTANCE_MESSAGES[code],
  } }, true));
}

function taskAcceptancePageError(error) {
  let code = 'TASK_ACCEPTANCE_UNAVAILABLE';
  try {
    if (error instanceof ShiftError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string') {
        switch (descriptor.value) {
          case 'USAGE_PAGE_INVALID': code = 'TASK_ACCEPTANCE_PAGE_INVALID'; break;
          case 'USAGE_SNAPSHOT_MISMATCH': code = 'TASK_ACCEPTANCE_SNAPSHOT_MISMATCH'; break;
          case 'USAGE_OUTPUT_TOO_LARGE': code = 'MCP_OUTPUT_TOO_LARGE'; break;
        }
      }
    }
  } catch { /* Foreign or faulting metadata selects only the fixed fallback. */ }
  return taskAcceptanceError(code);
}

async function taskAcceptanceResult(profile, input, taskReader, requestId) {
  let task;
  try {
    const { cleanupDetails: _cleanupDetails, ...helper } = taskStoreOptions(profile);
    task = await taskReader({
      kind: profile.kind, dbPath: profile.dbPath, projectId: profile.projectId,
      ...helper,
    }, input.taskId, { section: 'acceptance' });
  } catch (error) {
    return taskMetadataReadError(error);
  }
  let document;
  try {
    document = projectTaskAcceptance(task, { projectId: profile.projectId, taskId: input.taskId });
  } catch {
    return taskAcceptanceError('TASK_ACCEPTANCE_INVALID');
  }
  try {
    const options = { offset: input.offset, format: 'json' };
    if (Object.hasOwn(input, 'snapshot')) options.snapshot = input.snapshot;
    const page = boundedUsagePage(document, options, {
      maxBytes: 2048,
      fits: candidate => taskResultFits(textResult(candidate), requestId),
    });
    return textResult(page);
  } catch (error) {
    return taskAcceptancePageError(error);
  }
}

function taskTextError(code) {
  return requireBudget(textResult({ ok: false, error: {
    code, message: TASK_TEXT_MESSAGES[code],
  } }, true));
}

function taskTextPageError(error) {
  let code = 'TASK_TEXT_UNAVAILABLE';
  try {
    if (error instanceof ShiftError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string') {
        switch (descriptor.value) {
          case 'USAGE_PAGE_INVALID': code = 'TASK_TEXT_PAGE_INVALID'; break;
          case 'USAGE_SNAPSHOT_MISMATCH': code = 'TASK_TEXT_SNAPSHOT_MISMATCH'; break;
          case 'USAGE_OUTPUT_TOO_LARGE': code = 'MCP_OUTPUT_TOO_LARGE'; break;
        }
      }
    }
  } catch { /* Foreign or faulting metadata selects only the fixed fallback. */ }
  return taskTextError(code);
}

async function taskTextResult(profile, input, taskReader, requestId) {
  let task;
  try {
    const { cleanupDetails: _cleanupDetails, ...helper } = taskStoreOptions(profile);
    task = await taskReader({
      kind: profile.kind, dbPath: profile.dbPath, projectId: profile.projectId,
      ...helper,
    }, input.taskId, { section: 'text' });
  } catch (error) {
    return taskMetadataReadError(error);
  }
  let document;
  try {
    document = projectTaskText(task, { projectId: profile.projectId, taskId: input.taskId });
  } catch {
    return taskTextError('TASK_TEXT_INVALID');
  }
  try {
    const options = { offset: input.offset, format: 'json' };
    if (Object.hasOwn(input, 'snapshot')) options.snapshot = input.snapshot;
    const page = boundedUsagePage(document, options, {
      maxBytes: 2048,
      fits: candidate => taskResultFits(textResult(candidate), requestId),
    });
    return textResult(page);
  } catch (error) {
    return taskTextPageError(error);
  }
}

function taskNextResult(profile, input, requestId, actor, pickup) {
  let selected, selection, directives;
  try {
    const helper = taskStoreOptions(profile);
    const store = openStore({
      kind: profile.kind, dbPath: profile.dbPath, projectId: profile.projectId,
      ...helper,
      initialize: false,
      readOnly: true,
      ...(actor && { authorize: argument => authorizeTaskOperation(profile, argument) }),
      rolePolicies: Object.fromEntries((profile.roles ?? []).map(role =>
        [role.id, { capacity: role.capacity, criticality: role.criticality, scope: role.scope, resource: role.resource,
          ...(role.leaseMs === undefined ? {} : { leaseMs: role.leaseMs }) }])),
    });
    try {
      const filters = actor ? { ...input, actor, personal: true, includeExpired: true, focusTaskIds: profile.policy?.focusTaskIds } : input;
      const read = () => store.nextTask(filters, true);
      ({ task: selected, selection, directives } = pickup ? pickup.select(filters, read) : read());
    } finally {
      store.close();
    }
  } catch {
    // Acquisition and close faults cannot imply that no eligible work exists.
    return taskMetadataError('TASKS_STORE_UNAVAILABLE');
  }
  let task = null;
  if (selected !== null) {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(selected, 'id');
      const taskId = descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
      task = projectTaskMetadata(selected, { projectId: profile.projectId, taskId });
    } catch {
      return taskMetadataError('TASK_METADATA_INVALID');
    }
  }
  const payload = { ok: true, schema: 'shift.task-next-metadata.v1', projectId: profile.projectId,
    advisory: true, task, ...(selection && { selection }), ...(directives && { directives }) };
  if (directives && !taskResultFits(textResult(payload), requestId)) payload.directives = compactDirectives(directives);
  let result = textResult(payload);
  if (selection && !taskResultFits(result, requestId)) {
    const { action, basis, skipped } = selection;
    result = textResult({ ...payload, selection: { action, basis, skipped } });
    if (!taskResultFits(result, requestId)) result = textResult({ ...payload, selection: { action, basis } });
  }
  requireValue(taskResultFits(result, requestId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}

function requestMetadataError(code) {
  return requireBudget(textResult({ ok: false, error: {
    code, message: REQUEST_METADATA_MESSAGES[code],
  } }, true));
}

function requestMetadataResult(profile, input, requestId) {
  let receipt;
  try {
    const helper = taskStoreOptions(profile);
    const store = openStore({
      kind: profile.kind, dbPath: profile.dbPath, projectId: profile.projectId,
      ...helper,
      initialize: false,
      readOnly: true,
    });
    try {
      const evidence = store.getRequestEvidence(input.requestId);
      receipt = evidence.receipt ?? evidence.committed;
    } finally {
      store.close();
    }
  } catch {
    // Resolution, acquisition and close faults are never receipt absence.
    // Do not inspect foreign error properties or expose helper diagnostics.
    return requestMetadataError('REQUESTS_STORE_UNAVAILABLE');
  }
  if (receipt === null) return requestMetadataError('REQUEST_NOT_FOUND');
  let payload;
  try {
    payload = projectRequestMetadata(receipt, {
      projectId: profile.projectId, requestId: input.requestId,
    });
  } catch {
    return requestMetadataError('REQUEST_METADATA_INVALID');
  }
  const result = textResult(payload);
  requireValue(taskResultFits(result, requestId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}

function historyMetadataError(code) {
  return requireBudget(textResult({ ok: false, error: {
    code, message: HISTORY_METADATA_MESSAGES[code],
  } }, true));
}

function historyMetadataResult(profile, input, requestId) {
  let page;
  try {
    const helper = taskStoreOptions(profile);
    const store = openStore({
      kind: profile.kind, dbPath: profile.dbPath, projectId: profile.projectId,
      ...helper,
      initialize: false,
      readOnly: true,
    });
    try {
      page = store.events(input);
    } finally {
      store.close();
    }
  } catch {
    return historyMetadataError('HISTORY_STORE_UNAVAILABLE');
  }
  let payload;
  try {
    payload = projectHistoryMetadata(page, { projectId: profile.projectId, ...input });
  } catch {
    return historyMetadataError('HISTORY_METADATA_INVALID');
  }
  if (payload.items.length === 0) {
    const result = textResult(payload);
    requireValue(taskResultFits(result, requestId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    return result;
  }
  // Fit only an initial whole-row prefix from this single acquisition. Advance
  // by the final exposed sequence, never by the larger acquired page's cursor.
  let result;
  for (let count = 1; count <= payload.items.length; count++) {
    const items = payload.items.slice(0, count);
    const candidate = textResult({
      ...payload, items, nextSeq: items.at(-1).seq,
      hasMore: payload.hasMore || count < payload.items.length,
    });
    if (!taskResultFits(candidate, requestId)) break;
    result = candidate;
  }
  requireValue(result !== undefined, 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}

function commandCheckError(error) {
  let code = 'COMMAND_CHECK_UNAVAILABLE';
  // Only a nominal own data code selects one fixed local public message.
  try {
    if (error instanceof ShiftError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') &&
          typeof descriptor.value === 'string' && Object.hasOwn(COMMAND_CHECK_MESSAGES, descriptor.value))
        code = descriptor.value;
    }
  } catch { /* Foreign or faulting diagnostics select only the fixed fallback. */ }
  return requireBudget(textResult({ ok: false, error: {
    code, message: COMMAND_CHECK_MESSAGES[code],
  } }, true));
}

function commandCheckResult(profile, input, requestId, { operationContext } = {}) {
  let value;
  try {
    const options = { operationContext, ...(Object.hasOwn(input, 'resourceId') ? { resourceId: input.resourceId } : {}) };
    value = checkProjectCommand(profile, input.commandRef, options);
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    return commandCheckError(error);
  }
  // Preserve the producer's entire observed scope, including explicit long-ref
  // omission and no-launch flags. A too-large MCP frame does not trigger a reread.
  const result = textResult(value);
  requireValue(taskResultFits(result, requestId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}

function deploymentObservationError(error) {
  let code = 'DEPLOYMENT_UNAVAILABLE';
  try {
    if (error instanceof ShiftError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') &&
          typeof descriptor.value === 'string' && Object.hasOwn(DEPLOYMENT_OBSERVATION_MESSAGES, descriptor.value))
        code = descriptor.value;
    }
  } catch { /* Foreign diagnostics select only the fixed local fallback. */ }
  return requireBudget(textResult({ ok: false, error: {
    code, message: DEPLOYMENT_OBSERVATION_MESSAGES[code],
  } }, true));
}

function deploymentObservationResult(profile, input, requestId, { operationContext } = {}) {
  let value;
  try {
    value = input.view === 'list' ? listDeployments(profile)
      : input.view === 'show' ? showDeployment(profile, input.deploymentId, { operationContext })
        : verifyDeployment(profile, input.deploymentId, { compareSource: input.view === 'compare', operationContext });
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    return deploymentObservationError(error);
  }
  // A stable mismatch is a complete negative observation, with its counts and
  // discrepancy intact. Fitting never repeats the producer or writes details.
  const result = textResult(value, value.ok === false);
  requireValue(taskResultFits(result, requestId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}

function outboxListError(error) {
  let code = 'OUTBOX_READ_UNAVAILABLE', controlError = false;
  try {
    if (error instanceof ShiftError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string') {
        controlError = ['RUN_DEADLINE_INVALID', 'RUN_CONTEXT_INVALID', 'RUN_DEADLINE_EXCEEDED'].includes(descriptor.value);
        if (Object.hasOwn(OUTBOX_LIST_MESSAGES, descriptor.value)) code = descriptor.value;
      }
    }
  } catch { /* Foreign diagnostics select only the fixed local fallback. */ }
  // Preserve a nominal control refusal without evaluating an error accessor.
  if (controlError) throw error;
  return requireBudget(textResult({ ok: false, error: {
    code, message: OUTBOX_LIST_MESSAGES[code],
  } }, true));
}

function outboxListResult(profile, input, actor, requestId, operationContext) {
  let value;
  try {
    value = listOutbox(profile, input, { actor, operationContext });
  } catch (error) {
    return outboxListError(error);
  }
  // A terminal full page can fit when the same rows with a continuation cursor
  // would not. Preserve that result before trying shorter complete prefixes.
  const full = textResult(value);
  if (taskResultFits(full, requestId)) return full;
  for (let count = value.items.length - 1; count >= 1; count -= 1) {
    const items = value.items.slice(0, count);
    const candidate = textResult({ ...value, items,
      nextAfter: items.at(-1).messageId, hasMore: true });
    if (taskResultFits(candidate, requestId)) return candidate;
  }
  // Empty results also need the complete envelope to fit. Never turn a
  // nonempty acquisition into empty success or repeat the live directory read.
  fail('MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
}

function outboxShowError(error) {
  let code = 'OUTBOX_READ_UNAVAILABLE', controlError = false;
  try {
    if (error instanceof ShiftError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string') {
        controlError = ['RUN_DEADLINE_INVALID', 'RUN_CONTEXT_INVALID', 'RUN_DEADLINE_EXCEEDED'].includes(descriptor.value);
        if (Object.hasOwn(OUTBOX_SHOW_MESSAGES, descriptor.value)) code = descriptor.value;
      }
    }
  } catch { /* Foreign diagnostics select only the fixed local fallback. */ }
  // Preserve a nominal control refusal without evaluating an error accessor.
  if (controlError) throw error;
  return requireBudget(textResult({ ok: false, error: {
    code, message: OUTBOX_SHOW_MESSAGES[code],
  } }, true));
}

function outboxShowResult(profile, input, actor, requestId, operationContext) {
  const { messageId, ...pageInput } = input;
  let value;
  try {
    value = showOutbox(profile, messageId, { ...pageInput, maxOutputBytes: 2048 }, { actor, operationContext });
  } catch (error) {
    return outboxShowError(error);
  }
  // A full EOF page can fit better than a shortened page with a numeric cursor.
  const full = textResult(value);
  if (taskResultFits(full, requestId)) return full;
  const points = Array.from(value.chunk);
  const candidate = count => {
    const chunk = points.slice(0, count).join('');
    return textResult({ ...value, chunk,
      nextOffset: value.offset + Buffer.byteLength(chunk, 'utf8') });
  };
  // Every proper prefix continues; encoded chunk and cursor sizes are monotone.
  let lower = 0;
  let upper = points.length - 1;
  while (lower < upper) {
    const middle = Math.ceil((lower + upper) / 2);
    if (taskResultFits(candidate(middle), requestId)) lower = middle;
    else upper = middle - 1;
  }
  // A nonempty acquisition cannot become empty progress. A genuine empty EOF
  // page also refused above if its complete identity envelope did not fit.
  requireValue(lower > 0, 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return candidate(lower);
}

function gameCapabilitiesError(error) {
  let code = 'GAME_CAPABILITIES_UNAVAILABLE';
  // Provider codes may be arbitrary; only nominal own-data codes select messages.
  try {
    if (error instanceof ShiftError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') &&
          typeof descriptor.value === 'string' &&
          Object.hasOwn(GAME_CAPABILITY_MESSAGES, descriptor.value)) code = descriptor.value;
    }
  } catch { /* Faulting or foreign metadata selects the fixed capability fallback. */ }
  return requireBudget(textResult({ ok: false, error: {
    code, message: GAME_CAPABILITY_MESSAGES[code],
    ...(gameAdvice(code) && { next: gameAdvice(code).next }),
    // This API flag refers to execute, not trusted import/factory/describe effects.
    details: { operation: 'capabilities', providerCalled: false, retryOperation: false },
  } }, true));
}

async function gameCapabilitiesResult(profile, input, requestId, { operationContext } = {}) {
  let data;
  try {
    data = await runGameCommand(profile, 'capabilities',
      input.operation === undefined ? {} : { operation: input.operation }, { operationContext });
  } catch (error) {
    if (isExecutionControlError(error)) throw error;
    return gameCapabilitiesError(error);
  }
  if (input.view === 'page') {
    // Bind the complete public value and requested filter, even when the
    // provider returns identical definitions for two different operations.
    const document = { projectId: profile.projectId,
      operation: input.operation ?? null, value: data.value };
    try {
      // All finite fitting attempts use this one acquired value. The shared
      // helper chooses candidate sizes; limitBytes remains a caller maximum.
      const page = boundedUsagePage(document, {
        offset: input.offset ?? 0, snapshot: input.snapshot ?? null, format: 'json',
      }, { fits: value => Buffer.byteLength(value.chunk, 'utf8') <= (input.limitBytes ?? 900) &&
        taskResultFits(textResult(value), requestId) });
      return textResult(page);
    } catch (error) {
      let code = 'MCP_INTERNAL_ERROR';
      try {
        if (error instanceof ShiftError) {
          const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
          if (descriptor && Object.hasOwn(descriptor, 'value') &&
              typeof descriptor.value === 'string' &&
              Object.hasOwn(GAME_CAPABILITY_PAGE_ERRORS, descriptor.value))
            code = GAME_CAPABILITY_PAGE_ERRORS[descriptor.value];
        }
      } catch { /* Faulting metadata selects the fixed internal error. */ }
      fail(code, MESSAGES[code]);
    }
  }
  const result = textResult(data.value);
  // Fit the whole public value once; do not shorten, spill or repeat discovery.
  requireValue(taskResultFits(result, requestId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}

async function taskInventoryResult(profile, input, inventoryReader, requestId) {
  try {
    const helper = taskStoreOptions(profile);
    const inventory = await inventoryReader({
      kind: profile.kind, dbPath: profile.dbPath, projectId: profile.projectId,
      ...helper,
    }, { offset: input.offset ?? 0, limit: input.limit ?? 25,
      ...(input.snapshotId === undefined ? {} : { snapshotId: input.snapshotId }),
      ...normalizeInventoryFilter(input) }, { metadataOnly: true });
    const projectPage = input.compact ? compactTaskList : projectTaskList;
    const page = projectPage(inventory, payload => taskResultFits(textResult(payload), requestId));
    return textResult(page);
  } catch (error) {
    taskInventoryError(error);
  }
}

function censusToolError(error) {
  let code = 'CENSUS_UNAVAILABLE';
  try {
    if (error instanceof ShiftError || error instanceof RoleError) {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'code');
      if (descriptor && Object.hasOwn(descriptor, 'value') && typeof descriptor.value === 'string') {
        const original = descriptor.value;
        const mapped = Object.hasOwn(CENSUS_PAGE_ERRORS, original) ? CENSUS_PAGE_ERRORS[original] : original;
        if (Object.hasOwn(CENSUS_MESSAGES, mapped) || Object.hasOwn(MESSAGES, mapped)) code = mapped;
      }
    }
  } catch { /* Foreign or faulting metadata selects the fixed census fallback. */ }
  const projected = { code, message: Object.hasOwn(CENSUS_MESSAGES, code) ? CENSUS_MESSAGES[code] : MESSAGES[code] };
  if (code === 'SOURCE_READ_PATH_DENIED' || code === 'SOURCE_READ_CREDENTIAL_CONTENT') {
    try {
      const descriptor = Object.getOwnPropertyDescriptor(error, 'details');
      if (descriptor && Object.hasOwn(descriptor, 'value')) {
        const details = sourceRefusalDetails(code, descriptor.value);
        if (details !== undefined) projected.details = details;
      }
    } catch { /* Preserve the fixed source refusal without faulting metadata. */ }
  }
  return requireBudget(textResult({ ok: false, error: projected }, true));
}

function agentCensusResult(profile, input, requestId, runtime = {}) {
  const source = readValidatedSourceFile(profile, { path: input.source,
    ...(input.sha256 === undefined ? {} : { sha256: input.sha256 }) }, runtime);
  const { data } = decodeAgentCensusObservation(source.bytes, input.sha256);
  requireValue(data.projectId === profile.projectId,
    'CENSUS_PROJECT_MISMATCH', CENSUS_MESSAGES.CENSUS_PROJECT_MISMATCH);
  const report = buildAgentCensus(data, {
    asOf: input.asOf ?? data.asOf,
    timezone: input.timezone ?? data.timezone ?? 'UTC',
    freshnessMinutes: input.freshnessMinutes ?? 30,
  });
  const fitsCensus = payload => taskResultFits(textResult(payload), requestId);
  if ((input.view ?? 'summary') === 'summary') {
    const summary = censusSummary(report);
    requireValue(fitsCensus(summary), 'CENSUS_OUTPUT_LIMIT', CENSUS_MESSAGES.CENSUS_OUTPUT_LIMIT);
    return textResult(summary);
  }
  return textResult(censusPage(report, {
    section: input.section ?? 'roster', offset: input.offset ?? 0,
    snapshot: input.snapshot ?? null, limitBytes: input.limitBytes ?? 900,
  }, fitsCensus));
}

function repackageTextPage(page, requestId, present = textResult) {
  const complete = present(page);
  if (taskResultFits(complete, requestId)) return complete;
  // String indices are collected only at Unicode scalar boundaries. The byte
  // offset advances by the exact returned UTF-8 prefix, including BOM and CRLF.
  const boundaries = [0];
  for (const scalar of page.chunk) boundaries.push(boundaries.at(-1) + scalar.length);
  let low = 1;
  let high = boundaries.length - 1;
  let best;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const chunk = page.chunk.slice(0, boundaries[count]);
    const next = page.offset + Buffer.byteLength(chunk, 'utf8');
    const result = present({ ...page, chunk, nextOffset: next < page.totalBytes ? next : null });
    if (taskResultFits(result, requestId)) { best = result; low = count + 1; }
    else high = count - 1;
  }
  requireValue(best !== undefined, 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return best;
}
function repackageSourceList(page, requestId) {
  const complete = textResult(page);
  if (taskResultFits(complete, requestId)) return complete;
  let low = 1;
  let high = page.entries.length;
  let best;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const next = page.offset + count;
    const result = textResult({ ...page, entries: page.entries.slice(0, count),
      nextOffset: next < page.totalEntries ? next : null });
    if (taskResultFits(result, requestId)) { best = result; low = count + 1; }
    else high = count - 1;
  }
  requireValue(best !== undefined, 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return best;
}

function repackageSourceFind(page, requestId) {
  const complete = textResult(page);
  if (taskResultFits(complete, requestId)) return complete;
  let low = 1;
  let high = page.matches.length;
  let best;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    // The first removed hit remains inclusive, including overlapping matches.
    const nextOffset = count < page.matches.length ? page.matches[count].start : page.nextOffset;
    const result = textResult({ ...page, matches: page.matches.slice(0, count), nextOffset });
    if (taskResultFits(result, requestId)) { best = result; low = count + 1; }
    else high = count - 1;
  }
  requireValue(best !== undefined, 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return best;
}


function usageToolResult(profile,name,args,operationContext,requestId) {
  if(name==='shift_usage_page') {
    requireValue(args.format!=='csv'||!args.report||args.report==='summary','USAGE_REPORT_INVALID',MESSAGES.USAGE_REPORT_INVALID);
    const report=readUsageReport(profile,args,{operationContext});
    return textResult(boundedUsagePage(report,args,{fits:value=>taskResultFits(textResult(value),requestId)}));
  }
  if(name==='shift_usage_status') {
    const value=boundedUsageStatus(profile,{maxBytes:1280},{operationContext});
    for (;;) {
      const result=textResult(value);
      if(taskResultFits(result,requestId)) return result;
      if(!value.sources.length) break;
      value.sources.pop(); value.omittedSources++;
    }
    fail('MCP_OUTPUT_TOO_LARGE',MESSAGES.MCP_OUTPUT_TOO_LARGE);
  }
  const summary=name==='shift_usage_summary'?usageSummary(profile,args,{operationContext}):null;
  const comparison=name==='shift_usage_compare'?readUsageReport(profile,{report:'compare',comparisonId:args.id},{operationContext}):null;
  for(const maxBytes of [1280,1050,850]) {
    const value=summary?boundedUsageBrief(summary,{maxBytes}):boundedComparison(comparison,{maxBytes});
    const result=textResult(value);
    if(taskResultFits(result,requestId)) return result;
  }
  fail('MCP_OUTPUT_TOO_LARGE',MESSAGES.MCP_OUTPUT_TOO_LARGE);
}

// Application error guarantees concern Shift tool results. The SDK owns invalid
// protocol envelopes, negotiation, correlation IDs and modern wire-only fields.

function readRoles(profile, input = {}, includeCandidates = false, allowUnconfigured = false) {
  const unconfigured = policyRevision => {
    requireValue(allowUnconfigured, 'ROLES_NOT_CONFIGURED', MESSAGES.ROLES_NOT_CONFIGURED, { policyRevision });
    return { configured: false, policyRevision };
  };
  const profileRegistry = validateRoleRegistry(profile.roles ?? []);
  if (profile.storage?.adapter !== 'sqlite' && profileRegistry.length === 0) return unconfigured(null);
  requireValue(input.includeExpired !== true || input.actor !== undefined,
    'ROLES_INPUT_INVALID', MESSAGES.ROLES_INPUT_INVALID);
  const candidateRoleIds = includeCandidates && profile.storage?.adapter === 'sqlite' && profileRegistry.length > 1000
    ? undefined : includeCandidates ? profileRegistry.map(role => role.id) : [];
  let context;
  // The native backend can create its empty metrics cache on a first read.
  // This route never initializes an authority or changes tasks/assignments/receipts.
  try {
    context = readRoleContext({
      ...profile, ...taskStoreOptions(profile),
      rolePolicies: Object.fromEntries(profileRegistry.map(role => [role.id, { capacity: role.capacity, criticality: role.criticality, scope: role.scope, resource: role.resource,
          ...(role.leaseMs === undefined ? {} : { leaseMs: role.leaseMs }) }])),
      authorize: ({ action }) => action === 'takeover'
        ? profile.policy?.allowExpiredAssignmentTakeover !== false : undefined,
    }, candidateRoleIds, {
      ...(input.actor ? { actor: input.actor } : {}),
      includeExpired: input.includeExpired === true,
      ...(includeCandidates ? { continuationInput: roleJoinClaimInput() } : {}),
      useEffectiveRoleIds: includeCandidates,
    });
  } catch (error) {
    if (profileRegistry.length === 0 && error.code === 'NOT_INITIALIZED') return unconfigured(null);
    fail('ROLES_STORE_UNAVAILABLE', MESSAGES.ROLES_STORE_UNAVAILABLE);
  }
  const policyRevision = context.rolePolicy?.header?.revision ?? null;
  const registry = context.rolePolicy?.header != null
    ? validateRoleRegistry(context.rolePolicy.roles) : profileRegistry;
  if (registry.length === 0) return unconfigured(policyRevision);
  const now = Date.parse(context.observedAt);
  requireValue(Number.isSafeInteger(now), 'ROLES_STORE_UNAVAILABLE', MESSAGES.ROLES_STORE_UNAVAILABLE);
  const rows = summarizeRoles(context.tasks, registry, { now, actor: input.actor });
  // Catalogue and text pages bind durable data. Holder pages also bind their
  // live assignment membership below; advancing time alone does not invalidate them.
  const durable = { projectId: profile.projectId, policyRevision, roles: registry, tasks: context.tasks };
  return { registry, context, policyRevision, now, rows, durable };
}
function roleCursor(input, snapshot, length) {
  const offset = input.offset ?? 0;
  requireValue(Number.isSafeInteger(offset) && offset >= 0,
    'ROLES_INPUT_INVALID', MESSAGES.ROLES_INPUT_INVALID);
  requireValue(input.snapshot === undefined || input.snapshot.toLowerCase() === snapshot,
    'ROLES_SNAPSHOT_MISMATCH', MESSAGES.ROLES_SNAPSHOT_MISMATCH);
  requireValue(offset <= length, 'ROLES_INPUT_INVALID', MESSAGES.ROLES_INPUT_INVALID);
  requireValue(offset === 0 || input.snapshot !== undefined,
    'ROLES_SNAPSHOT_REQUIRED', MESSAGES.ROLES_SNAPSHOT_REQUIRED);
  return offset;
}
function roleSummary(row) {
  const holder = row.holders[0];
  return {
    id: row.id, title: row.title, criticality: row.criticality, status: row.status,
    scope: row.scope, resource: row.resource, capacity: row.capacity,
    ...(row.leaseMs === undefined ? {} : { leaseMs: row.leaseMs }),
    ...(row.confirmationIntervalMs === undefined ? {} : { confirmationIntervalMs: row.confirmationIntervalMs }),
    holders: row.holders.length,
    holder: holder ? { sessionUuid: holder.sessionUuid, name: holder.name,
      ...(holder.nextConfirmationAt === undefined ? {} : {
        lastConfirmationAt: holder.lastConfirmationAt, nextConfirmationAt: holder.nextConfirmationAt,
      }) } : null,
    moreHolders: Math.max(0, row.holders.length - 1), slots: row.availableSlots,
    tasks: row.activeTasks, expired: row.expiredAssignments,
    unknown: row.unknownAssignments + row.unknownTasks + row.resourceMismatches,
    configured: row.configured,
  };
}
function compactRoleRecord(record, accept) {
  const value = structuredClone(record), omitted = [];
  if (accept(value)) return value;
  for (const field of ['title', 'name', 'holder.name']) {
    const parts = field.split('.'), object = parts.length === 2 ? value[parts[0]] : value;
    const key = parts.at(-1);
    if (!object || !Object.hasOwn(object, key)) continue;
    delete object[key]; omitted.push(field); value.omittedFields = [...omitted];
    if (accept(value)) return value;
  }
  fail('MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
}
function roleItems(data, input, view, records, requestId, roleId = undefined) {
  const snapshot = durableRoleSnapshot(data.durable, view, canonicalJSON, roleId, records);
  const offset = roleCursor(input, snapshot, records.length), items = [];
  const limit = input.limit ?? 20;
  const envelope = values => {
    const next = offset + values.length;
    return {
      ok: true, source: 'shift_assignments', view,
      ...(roleId === undefined ? {} : { roleId }),
      coverageAt: data.context.observedAt, policyRevision: data.policyRevision,
      snapshotScope: view === 'holders' ? 'durable_and_holders' : 'durable', atomic: false,
      snapshot, offset, total: records.length, items: values, shown: values.length,
      omitted: records.length - next, nextOffset: next < records.length ? next : null,
    };
  };
  for (let index = offset; index < records.length && items.length < limit; index += 1) {
    const item = compactRoleRecord(records[index], value => taskResultFits(textResult(envelope([value])), requestId));
    if (!taskResultFits(textResult(envelope([...items, item])), requestId)) break;
    items.push(item);
  }
  requireValue(offset === records.length || items.length > 0,
    'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return requireBudget(textResult(envelope(items)));
}
function roleText(data, input, role, view, requestId) {
  requireValue(input.limit === undefined, 'ROLES_INPUT_INVALID', MESSAGES.ROLES_INPUT_INVALID);
  const scalars = [...(role?.[view] ?? '')], snapshot = durableRoleSnapshot(data.durable, view, canonicalJSON, input.roleId);
  const offset = roleCursor(input, snapshot, scalars.length);
  const envelope = count => ({
    ok: true, roleId: input.roleId, view, policyRevision: data.policyRevision, snapshot, offset, offsetUnit: 'unicode_scalar',
    chunk: scalars.slice(offset, offset + count).join(''),
    complete: offset + count === scalars.length,
    omitted: scalars.length - offset - count,
    nextOffset: offset + count < scalars.length ? offset + count : null,
  });
  const remaining = scalars.length - offset;
  if (taskResultFits(textResult(envelope(remaining)), requestId)) return textResult(envelope(remaining));
  let low = 1, high = remaining, best = 0;
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    if (taskResultFits(textResult(envelope(mid)), requestId)) { best = mid; low = mid + 1; }
    else high = mid - 1;
  }
  requireValue(best > 0, 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return requireBudget(textResult(envelope(best)));
}
function roleShow(data, input, requestId) {
  const row = data.rows.find(value => value.id === input.roleId);
  requireValue(row !== undefined, 'ROLES_NOT_FOUND', MESSAGES.ROLES_NOT_FOUND);
  const view = input.view ?? 'summary';
  if (['title', 'description', 'instructions'].includes(view)) {
    // Only the title has an observed-only fallback. Never revive retired instructions.
    const source = view === 'title' ? row : data.registry.find(role => role.id === input.roleId);
    return roleText(data, input, source, view, requestId);
  }
  if (view === 'holders') {
    const byId = new Map(data.context.tasks.map(task => [task.id, task]));
    const items = row.holders.flatMap(holder => holder.taskIds.map(id => {
      const task = byId.get(id);
      return {
        sessionUuid: holder.sessionUuid, name: holder.name,
        taskId: task.id, assignmentId: task.assignment.id, expiresAt: task.assignment.expiresAt,
        ...assignmentConfirmationTimes(task.assignment, row.confirmationIntervalMs),
        expectedRevision: Number.isSafeInteger(task.revision) && task.revision > 0 ? task.revision : null,
        assignmentGeneration: Number.isSafeInteger(task.assignmentGeneration) && task.assignmentGeneration >= 0
          ? task.assignmentGeneration : null,
        ...renewalObservation(task.assignment),
        ...(task.assignment.preparation === true ? { preparation: true } : {}),
      };
    })).sort((a, b) => Buffer.compare(Buffer.from(a.sessionUuid), Buffer.from(b.sessionUuid))
      || Buffer.compare(Buffer.from(a.taskId), Buffer.from(b.taskId)));
    return roleItems(data, input, view, items, requestId, input.roleId);
  }
  const snapshot = durableRoleSnapshot(data.durable, view, canonicalJSON, input.roleId);
  roleCursor(input, snapshot, 0);
  requireValue(input.limit === undefined, 'ROLES_INPUT_INVALID', MESSAGES.ROLES_INPUT_INVALID);
  const payload = {
    ok: true, source: 'shift_assignments', coverageAt: data.context.observedAt,
    policyRevision: data.policyRevision, snapshotScope: 'durable', atomic: false, snapshot,
    role: roleSummary(row), views: ['holders', 'title', 'description', 'instructions'],
  };
  payload.role = compactRoleRecord(payload.role, role => taskResultFits(textResult({ ...payload, role }), requestId));
  return requireBudget(textResult(payload));
}
function roleNext(data, input, requestId) {
  const recommendation = recommendRoleTask(data.context.tasks, data.registry, {
    now: data.now, actor: input.actor, candidates: data.context.candidates,
    continuationAdmission: data.context.continuationAdmission,
  });
  const counts = {};
  for (const row of data.rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  if (!recommendation) return requireBudget(textResult({
    ok: true, readOnly: true, coverageAt: data.context.observedAt, selection: null, counts,
    reason: 'No eligible recommendation in this snapshot. Blockers, unknown coverage and existing assignments remain visible in role views.',
  }));
  const role = data.registry.find(value => value.id === recommendation.roleId);
  const task = recommendation.task;
  const coverage = data.rows.find(row => row.id === recommendation.roleId);
  const payload = {
    ok: true, readOnly: true, coverageAt: data.context.observedAt,
    selection: {
      action: recommendation.action, roleId: recommendation.roleId, taskId: task.id,
      expectedRevision: task.revision, assignmentId: task.assignment?.id ?? null,
      assignmentGeneration: recommendation.assignmentGeneration,
      ...(task.assignment ? renewalObservation(task.assignment) : {}),
      ...(task.assignment?.preparation === true ? { preparation: true } : {}),
      resource: task.resource, claimRequired: recommendation.action === 'claim',
      ...(task.run ? { run: { runId: task.run.runId, state: task.run.state } } : {}),
    },
    roleContext: {
      criticality: coverage?.criticality ?? null, scope: coverage?.scope ?? null,
      ...(coverage?.confirmationIntervalMs === undefined ? {} : {
        confirmationIntervalMs: coverage.confirmationIntervalMs,
        ...assignmentConfirmationTimes(task.assignment, coverage.confirmationIntervalMs),
      }),
      coverage: { source: 'shift_assignments', status: coverage?.status ?? 'unknown' },
    },
    reason: recommendation.reason, taskTitle: task.title ?? null,
    roleTitle: role?.title ?? null, instructions: role?.instructions ?? null,
  };
  if (taskResultFits(textResult(payload), requestId)) return textResult(payload);
  const omitted = [];
  for (const field of ['instructions', 'taskTitle', 'roleTitle']) {
    delete payload[field]; omitted.push(field); payload.omittedFields = [...omitted];
    if (taskResultFits(textResult(payload), requestId)) return textResult(payload);
  }
  const result = textResult(payload);
  requireValue(taskResultFits(result, requestId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
  return result;
}


// Only launch-selected caller mode constructs this adapter. Each request gets an
// independent observation; a concurrent call cannot borrow another call's facts.
const GAME_EXECUTION_OBSERVATION_CODES = new Set([
  ...Object.keys(GAME_CAPABILITY_MESSAGES),
  'GAME_NATIVE_BUSY', 'LIVE_GAME_SESSION_OWNED', 'GAME_PROCESS_CHANGED',
  'MUTATION_COMPLETION_UNKNOWN', 'GAME_COMMAND_TIMEOUT', 'MAC_OWNER_CHANGED',
  'GAME_ARGUMENTS_INVALID', 'GAME_ACTOR_MISMATCH', 'GAME_PROFILE_CHANGED',
  'GAME_PROJECT_CHANGED', 'GAME_PROVIDER_CHANGED', 'GAME_OPERATION_NOT_ALLOWED',
  'GAME_RESULT_OUTPUT_FAILED', 'GAME_RESULT_INVALID',
]);
const GAME_BOUNDARY_MESSAGES = Object.freeze({
  MCP_INPUT_INVALID: MESSAGES.MCP_INPUT_INVALID,
  MCP_PROJECT_CHANGED: MESSAGES.MCP_PROJECT_CHANGED,
  MCP_PROJECT_UNAVAILABLE: MESSAGES.MCP_PROJECT_UNAVAILABLE,
  MCP_GAME_EXECUTION_FAILED: 'The Game request could not be completed; inspect the same operation.',
  MCP_GAME_DETAILS_UNAVAILABLE: 'The immutable Game output page could not be delivered.',
});
function gameOwnData(value, key) {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  } catch { return undefined; }
}
function gameDiagnosticIdentifiers(target, source) {
  for (const key of ['sessionId', 'runId']) {
    const value = gameOwnData(source, key);
    if (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(value))
      target[key] = value;
  }
}
function gameNominalFacts(error) {
  const facts = {};
  try {
    if (!(error instanceof ShiftError)) return facts;
    const code = gameOwnData(error, 'code'), details = gameOwnData(error, 'details');
    if (GAME_EXECUTION_OBSERVATION_CODES.has(code)) facts.apiErrorCode = code;
    for (const key of ['providerCalled', 'dispatchResultReceived']) {
      const value = gameOwnData(details, key);
      if (typeof value === 'boolean') facts[key] = value;
    }
    const outcome = gameOwnData(details, 'operationOutcome');
    if (outcome === 'unknown' || outcome === 'unavailable') facts.operationOutcome = outcome;
    if (gameOwnData(details, 'phase') === 'post-observation') facts.phase = 'post-observation';
    if (gameOwnData(details, 'originalCode') === 'GAME_COMMAND_TIMEOUT')
      facts.originalCode = 'GAME_COMMAND_TIMEOUT';
    gameDiagnosticIdentifiers(facts, details);
  } catch { /* No private messages, getters, inherited fields or arbitrary codes. */ }
  return facts;
}
function gameBoundaryError(error, observation, detailsOnly = false) {
  let code = detailsOnly ? 'MCP_GAME_DETAILS_UNAVAILABLE' : 'MCP_GAME_EXECUTION_FAILED';
  try {
    if (error instanceof ShiftError) {
      const candidate = gameOwnData(error, 'code');
      if (typeof candidate === 'string' && Object.hasOwn(GAME_BOUNDARY_MESSAGES, candidate)) code = candidate;
    }
  } catch { /* Keep the fixed boundary fallback. */ }
  // An API return is observed before adapter formatting/writing and before the
  // final directory fence. A later failure must not turn it into "not called".
  const details = detailsOnly
    ? { operation: 'details', providerCalled: false, retryOperation: false }
    : { ...observation, retryOperation: false };
  delete details.apiEntered;
  return requireBudget(textResult({ ok: false, error: {
    code, message: GAME_BOUNDARY_MESSAGES[code], details,
  } }, true));
}
function callerBindings(caller, observations) {
  requireValue(typeof caller.gameCommand === 'function', 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
  const copiedActor = copyGameMcpActorInput(caller.actor);
  const contextForCall = () => {
    const runtime = observations.getStore();
    requireValue(runtime?.operationContext !== undefined && runtime.observation !== undefined,
      'RUN_CONTEXT_INVALID', MESSAGES.RUN_CONTEXT_INVALID);
    return runtime.operationContext;
  };
  const gameAdapter = createGameMcpAdapter({
    actor: copiedActor, serverInfo: SERVER_INFO,
    detailWriter(profile) {
      return caller.gameDetailWriter(profile, { operationContext: contextForCall() });
    },
    async readDetailPage(profile, reference, options) {
      const observation = observations.getStore()?.observation;
      const page = await caller.gameDetailReader(profile, reference, {
        ...options, operationContext: contextForCall(),
      });
      observation.detailResultReceived = true;
      return page;
    },
    isGameError: error => error instanceof ShiftError,
    async runGameCommand(profile, operation, input, options) {
      const observation = observations.getStore()?.observation;
      if (observation) {
        observation.apiEntered = true;
        observation.operation = operation;
        observation.providerCalled = null;
        observation.operationOutcome = 'unknown';
      }
      try {
        const data = await caller.gameCommand(profile, operation, input, {
          ...options, operationContext: contextForCall(),
        });
        if (observation) {
          observation.providerCalled = true;
          observation.dispatchResultReceived = true;
          observation.operationOutcome = 'unavailable';
          const value = gameOwnData(data, 'value');
          gameDiagnosticIdentifiers(observation, value);
          gameDiagnosticIdentifiers(observation, gameOwnData(value, 'result'));
        }
        return data;
      } catch (error) {
        if (observation) {
          const facts = gameNominalFacts(error);
          Object.assign(observation, facts);
          if (facts.providerCalled === false && facts.operationOutcome === undefined)
            delete observation.operationOutcome;
        }
        throw error;
      }
    },
  });
  // The unchanged Game constructor has now validated the complete actor.
  // Both consumers retain the same launch identity, never the mutable input.
  return { gameAdapter, actor: Object.freeze({
    ...copiedActor, sessionUuid: copiedActor.sessionUuid.toLowerCase(),
  }) };
}
const USAGE_EXPORT_SCHEMA = {
  type: 'object', properties: {
    format: { enum: ['json', 'csv'] },
    filters: { type: 'object', maxProperties: 14,
      additionalProperties: { type: 'string', minLength: 1, maxLength: 256 } },
    groupBy: { type: 'string', minLength: 1, maxLength: 32 },
    outcomes: { type: 'boolean' },
  }, additionalProperties: false,
};
const USAGE_EXPORT_MESSAGES = {
  USAGE_EXPORT_TOO_LARGE: 'Narrow the report before exporting; the export limit is 16 MiB.',
  USAGE_OUTPUT_TOO_LARGE: 'The complete export receipt cannot fit the output budget. No export file was created.',
  SYMLINK_PATH_REFUSED: 'The usage export path is not a permitted regular directory.',
  PATH_NOT_DIRECTORY: 'A usage export path component is not a directory.',
  PATH_OUTSIDE_ROOT: 'The usage export path is outside its configured project root.',
  PATH_CHANGED_DURING_READ: 'The usage export path changed during verification.',
  MCP_USAGE_EXPORT_FAILED: 'The usage export could not be completed. Inspect existing output before requesting another export.',
};
async function boundUsageExport(scope, caller, actor, request, rpcId, operationContext, validator) {
  try {
    const original = request.params.arguments === undefined ? {} : request.params.arguments;
    requireValue(original !== null && typeof original === 'object' && !Array.isArray(original) &&
      Object.keys(original).every(key => ['format', 'filters', 'groupBy', 'outcomes'].includes(key)),
    'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    const parsed = await validator['~standard'].validate(original);
    requireValue(!parsed.issues, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    const profile = currentProfile(scope, false, 'task', 'usage', operationContext);
    const completed = await caller.usageExporter(profile, parsed.value, {
      actorId: actor.sessionUuid, operationContext,
      // Native admission reserves complete success and partial-write receipts
      // before creation. The error envelope also bounds the shorter success.
      outputFits: value => taskResultFits(textResult(value, true), rpcId),
    });
    const result = textResult(completed);
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    // Native close completed. Formatting performs no new filesystem operation
    // or late budget check that could erase the known completed write.
    return result;
  } catch (error) {
    const retained = usageExportFailureValue(error);
    const code = error instanceof ShiftError &&
      (Object.hasOwn(USAGE_EXPORT_MESSAGES, error.code) || Object.hasOwn(MESSAGES, error.code))
      ? error.code : 'MCP_USAGE_EXPORT_FAILED';
    const result = textResult(retained ?? { ok: false, error: {
      code, message: USAGE_EXPORT_MESSAGES[code] ?? MESSAGES[code],
    } }, true);
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    return result;
  }
}

const USAGE_IMPORT_SCHEMA = {
  type: 'object', properties: {
    sourceId: { type: 'string', minLength: 1, maxLength: 256 },
  }, required: ['sourceId'], additionalProperties: false,
};
const USAGE_IMPORT_MESSAGES = {
  USAGE_NOT_CONFIGURED: 'Configure local usage sources explicitly in the selected project.',
  USAGE_SOURCE_UNKNOWN: 'Choose one explicitly configured usage source ID.',
  USAGE_SOURCE_OUTSIDE_ROOTS: 'The source is outside the configured usage roots.',
  USAGE_SOURCE_ROOT_INVALID: 'A usage source root must be an existing directory.',
  USAGE_SOURCE_TOO_LARGE: 'The usage source must be a bounded regular file.',
  USAGE_SOURCE_CHANGED: 'The configured source changed during observation; inspect it before importing again.',
  USAGE_SOURCE_ENCODING: 'Usage sources must contain valid UTF-8 bytes.',
  USAGE_SOURCE_REFUSED: 'The configured source is outside the permitted usage source policy.',
  USAGE_ADAPTER_REIMPORT_REQUIRED: 'The saved source uses a different adapter version; preserve the existing ledger.',
  USAGE_STORAGE_BUSY: 'The usage ledger has pending sidecars; retry after the local writer closes.',
  USAGE_STORAGE_REFUSED: 'The usage ledger does not meet the existing private storage requirements.',
  USAGE_STORAGE_IDENTITY: 'The usage ledger has a different project identity or unsupported schema.',
  USAGE_PARSE_FAILED: 'The configured usage adapter could not parse this source.',
  USAGE_PARSE_INVALID: 'The parser exceeded its bounded event contract.',
  USAGE_CHECKPOINT_INVALID: 'The parser returned an invalid source checkpoint.',
  USAGE_EVENT_INVALID: 'A normalized usage event is invalid.',
  USAGE_LEDGER_LIMIT: 'The usage ledger reached its configured bound; no import checkpoint was committed.',
  USAGE_IMPORT_INVALID: 'The usage import runtime is invalid.',
  USAGE_OUTPUT_TOO_LARGE: 'Import events and checkpoint were not committed because the complete receipt cannot fit the output budget.',
  SYMLINK_PATH_REFUSED: 'A usage source or private storage path is not permitted.',
  PATH_NOT_DIRECTORY: 'A usage source or private storage path component is not a directory.',
  PATH_OUTSIDE_ROOT: 'A usage source or storage path is outside its configured root.',
  PATH_CHANGED_DURING_READ: 'A usage source or storage path changed during verification.',
  MCP_USAGE_IMPORT_FAILED: 'The usage import did not return a confirmed result. Inspect the configured source and usage status before importing again.',
};
async function boundUsageImport(scope, caller, actor, request, rpcId, operationContext, validator) {
  try {
    const original = request.params.arguments;
    requireValue(original !== null && typeof original === 'object' && !Array.isArray(original) &&
      Object.hasOwn(original, 'sourceId') && Object.keys(original).every(key => key === 'sourceId'),
    'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    const parsed = await validator['~standard'].validate(original);
    requireValue(!parsed.issues, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    const profile = currentProfile(scope, false, 'task', 'usage', operationContext);
    const completed = await caller.usageImporter(profile, parsed.value, {
      actorId: actor.sessionUuid, operationContext,
      // The common service reserves success and known-COMMIT close failure
      // before either native COMMIT, including this actual RPC ID.
      outputFits: value => taskResultFits(textResult(value, true), rpcId),
    });
    const result = textResult(completed);
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    return result;
  } catch (error) {
    const retained = usageImportFailureValue(error);
    const code = error instanceof ShiftError &&
      (Object.hasOwn(USAGE_IMPORT_MESSAGES, error.code) || Object.hasOwn(MESSAGES, error.code))
      ? error.code : 'MCP_USAGE_IMPORT_FAILED';
    const result = textResult(retained ?? { ok: false, error: {
      code, message: USAGE_IMPORT_MESSAGES[code] ?? MESSAGES[code],
    } }, true);
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    // Native owns transaction/cleanup facts. No post-write readback or retry.
    return result;
  }
}

const IMAGE_OUTPUT_SCHEMA = {
  type: 'object', properties: {
    operation: { type: 'string', enum: ['capture', 'observe'] },
    input: { type: 'object' },
    file: { type: 'string', minLength: 1, maxLength: 2048 },
  }, required: ['operation', 'input', 'file'], additionalProperties: false,
};
const IMAGE_OUTPUT_MESSAGES = {
  MCP_GAME_INPUT_INVALID: 'Use the closed Game request and provider input schema.',
  MCP_GAME_ACTOR_MISMATCH: 'Use the caller identity fixed by this server launcher.',
  MCP_GAME_IMAGE_OUTPUT_FAILED: 'Image delivery did not return a usable receipt. Inspect the same capture and output file.',
};
async function boundGameImageOutput(scope, caller, actor, request, rpcId, operationContext, validator) {
  let imageOutputInvoked = false;
  try {
    const original = request.params.arguments;
    requireValue(original !== null && typeof original === 'object' && !Array.isArray(original) &&
      Object.keys(original).every(key => ['operation', 'input', 'file'].includes(key)) &&
      ['operation', 'input', 'file'].every(key => Object.hasOwn(original, key)),
    'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    const parsed = await validator['~standard'].validate(original);
    requireValue(!parsed.issues, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    const selected = copyGameMcpExecutionRequest({ operation: original.operation, input: original.input }, actor);
    const profile = currentProfile(scope, false, 'task', 'game', operationContext);
    imageOutputInvoked = true;
    const completed = await caller.gameImageOutput(profile, selected.operation, selected.input, {
      actor, file: original.file, operationContext,
      // Native admission reserves the largest complete receipt before capture.
      // The error envelope is longer than the success envelope; IDs stay whole.
      outputFits: receipt => taskResultFits(textResult(receipt, true), rpcId),
    });
    const result = textResult(completed.receipt, completed.receipt.ok !== true);
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    // The exporter has already performed its final policy/path check. Formatting
    // preserves that receipt without another filesystem action or image request.
    return result;
  } catch (error) {
    const code = error instanceof ShiftError &&
      (Object.hasOwn(MESSAGES, error.code) || Object.hasOwn(IMAGE_OUTPUT_MESSAGES, error.code))
      ? error.code : 'MCP_GAME_IMAGE_OUTPUT_FAILED';
    const result = textResult({ ok: false, error: { code,
      message: IMAGE_OUTPUT_MESSAGES[code] ?? MESSAGES[code],
      details: { imageOutputInvoked, providerCalled: imageOutputInvoked ? null : false, retryOperation: false },
    } }, true);
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    return result;
  }
}

const CHECKPOINT_UUID_PATTERN = '^[a-fA-F0-9]{8}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{4}-[a-fA-F0-9]{12}$';
const CHECKPOINT_UUID = new RegExp(CHECKPOINT_UUID_PATTERN);
const CHECKPOINT_REFERENCE = /^game-checkpoint:[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}:[a-f0-9]{64}$/;
const CHECKPOINT_CONTEXT_FIELDS = ['taskId', 'sessionId', 'lastStep', 'nextAction', 'notes', 'claimedBuild', 'evidence'];
const CHECKPOINT_CREATE_SCHEMA = {
  type: 'object', properties: {
    requestId: { type: 'string', pattern: CHECKPOINT_UUID_PATTERN },
    context: {
      type: 'object', properties: {
        taskId: { type: 'string', minLength: 1, maxLength: 128 },
        sessionId: { type: 'string', minLength: 1, maxLength: 128 },
        lastStep: { type: 'string', minLength: 1, maxLength: 4096 },
        nextAction: { type: 'string', minLength: 1, maxLength: 4096 },
        notes: { type: ['string', 'null'], maxLength: 8192 },
        claimedBuild: { type: ['string', 'null'], maxLength: 1024 },
        evidence: {
          type: ['array', 'null'], maxItems: 32, items: {
            type: 'object', properties: {
              ref: { type: 'string', minLength: 1, maxLength: 2048 },
              sha256: { type: 'string', pattern: '^[a-fA-F0-9]{64}$' },
            }, required: ['ref'], additionalProperties: false,
          },
        },
      }, required: ['taskId', 'sessionId', 'lastStep', 'nextAction'], additionalProperties: false,
    },
  }, required: ['requestId', 'context'], additionalProperties: false,
};
const CHECKPOINT_MESSAGES = {
  GAME_CHECKPOINT_ARGUMENTS_INVALID: 'The reported checkpoint context exceeds its documented field or UTF-8 limits.',
  GAME_CHECKPOINT_REQUEST_ID_REQUIRED: 'Retain a UUID request ID before creating a checkpoint.',
  GAME_CHECKPOINT_CONFLICT: 'This request ID already retains a different checkpoint. The record was not replaced.',
  GAME_CHECKPOINT_RECORD_INVALID: 'The existing checkpoint is invalid or incomplete; it was not replaced.',
  GAME_CHECKPOINT_CHANGED: 'The checkpoint bytes no longer match the retained digest.',
  GAME_CHECKPOINT_NOT_FOUND: 'The checkpoint could not be found in this project.',
  GAME_CHECKPOINT_SAVE_UNVERIFIED: 'Checkpoint verification is unavailable. Inspect the same retained request.',
  GAME_PROJECT_CHANGED: 'The selected project identity changed during the checkpoint request.',
  GAME_PROFILE_CHANGED: 'The selected game profile changed during the checkpoint request.',
  GAME_PROFILE_INVALID: 'The selected game profile is unavailable or invalid.',
  MCP_GAME_CHECKPOINT_RESULT_INVALID: 'The checkpoint service did not return its complete native result.',
  MCP_GAME_CHECKPOINT_FAILED: 'The checkpoint request did not return a usable result. Inspect the same request.',
};

async function boundGameCheckpointCreate(scope, caller, actor, request, rpcId, operationContext, validator) {
  let requestId, completed, createInvoked = false;
  try {
    const original = request.params.arguments;
    const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
    requireValue(record(original) && Object.keys(original).every(key => ['requestId', 'context'].includes(key)) &&
      typeof original.requestId === 'string' && CHECKPOINT_UUID.test(original.requestId) &&
      record(original.context) && Object.keys(original.context).every(key => CHECKPOINT_CONTEXT_FIELDS.includes(key)) &&
      (original.context.evidence == null || (Array.isArray(original.context.evidence) &&
        original.context.evidence.every(item => record(item) && Object.keys(item).every(key => ['ref', 'sha256'].includes(key))))),
    'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    requestId = original.requestId.toLowerCase();
    const parsed = await validator['~standard'].validate(original);
    requireValue(!parsed.issues, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    const profile = currentProfile(scope, false, 'task', 'game', operationContext);
    createInvoked = true;
    const received = await caller.gameCheckpointCreator(profile, original.context,
      { actor, requestId, operationContext });
    requireValue(received?.ok === true && received.kind === 'game-test-checkpoint-created' &&
      typeof received.reference === 'string' && CHECKPOINT_REFERENCE.test(received.reference) &&
      received.reference.startsWith('game-checkpoint:' + requestId + ':') &&
      typeof received.replayed === 'boolean' && received.checkpoint?.id === requestId,
    'MCP_GAME_CHECKPOINT_RESULT_INVALID', CHECKPOINT_MESSAGES.MCP_GAME_CHECKPOINT_RESULT_INVALID);
    completed = received;
    assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true });
    const full = textResult({ ...completed, requestId });
    if (taskResultFits(full, rpcId)) return full;
    // The native immutable checkpoint already retains the complete value.
    // Its reference is sufficient; formatting must not publish another artifact.
    const brief = textResult({
      ok: true, kind: completed.kind, requestId, reference: completed.reference,
      replayed: completed.replayed, shortened: true,
      nativeControlTransferred: false, taskAssignmentVerified: false,
      next: 'Use game checkpoint show with this reference for the complete historical record.',
    });
    requireValue(taskResultFits(brief, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    return brief;
  } catch (error) {
    const known = error instanceof ShiftError &&
      (Object.hasOwn(CHECKPOINT_MESSAGES, error.code) || Object.hasOwn(MESSAGES, error.code));
    const code = known ? error.code : 'MCP_GAME_CHECKPOINT_FAILED';
    const details = { ...(requestId ? { requestId } : {}), createInvoked,
      saveOutcome: completed ? 'recorded' : createInvoked ? 'unknown' : 'not-requested',
      retryOperation: false };
    if (completed) Object.assign(details, {
      reference: completed.reference, replayed: completed.replayed,
      checkpointPublished: true, checkpointVerified: true,
    });
    else if (error instanceof ShiftError && error.code === 'GAME_CHECKPOINT_SAVE_UNVERIFIED') {
      const publication = error.details;
      if (publication?.checkpointPublished === true && publication.requestId === requestId &&
          typeof publication.reference === 'string' && CHECKPOINT_REFERENCE.test(publication.reference) &&
          publication.reference.startsWith('game-checkpoint:' + requestId + ':')) {
        Object.assign(details, { checkpointPublished: true, reference: publication.reference,
          saveOutcome: 'published-unverified' });
        if (['RUN_DEADLINE_EXCEEDED', 'RUN_CONTEXT_INVALID', 'RUN_DEADLINE_INVALID'].includes(publication.causeCode))
          details.causeCode = publication.causeCode;
      }
    }
    const projected = { ok: false, error: { code,
      message: CHECKPOINT_MESSAGES[code] ?? MESSAGES[code], details } };
    let result = textResult(projected, true);
    if (!taskResultFits(result, rpcId)) {
      projected.error.message = 'Checkpoint output is unavailable. Inspect the same request.';
      result = textResult(projected, true);
    }
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    return result;
  }
}

function callerToolDefinitions() {
  return [
    { name: 'shift_blockers', inputSchema: inspectionSchema(false), annotations,
      description: 'Read project, task, role or me. Distinct impact and last dependency relief are advisory. Follow page with same scope. No claim or restart. Read omissions via shift_details_show.' },
    { name: 'shift_changes', inputSchema: inspectionSchema(true), annotations,
      description: 'Read project, task, role or me. No after sets baseline. Follow page in same scope. Save final point as after for next check. Current risks are separate. Read omissions via shift_details_show.' },
    { name: 'shift_brief', inputSchema: briefSchema, annotations,
      description: 'Read project (null goal/currentPriority means unset), role, task, me or takeovers as the bound caller. Continue with nextOffset as offset and snapshot. Use shift_details_show for omissions. No claim or process inspection.' },
    {
      name: 'shift_game_execute',
      description: 'Execute one project-allowed Game operation as the caller fixed at server startup. Inspect an uncertain outcome; do not retry it automatically.',
      inputSchema: GAME_MCP_EXECUTION_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    },
    {
      name: 'shift_game_details',
      description: 'Read an immutable UTF-8 output page issued by this caller-bound Game adapter. This does not execute or repeat the Game operation.',
      inputSchema: GAME_MCP_DETAILS_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: 'shift_game_checkpoint_create',
      description: 'Retain reported testing context and one permitted status observation. Reuse the request UUID to recover the same checkpoint; this grants no game control.',
      inputSchema: CHECKPOINT_CREATE_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: 'shift_game_image_output',
      description: 'Save one capture or observe image to a new file under the current artifact roots. Returns the complete native receipt and detail reference; inspect uncertain outcomes before another capture.',
      inputSchema: IMAGE_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    {
      name: 'shift_outbox_list',
      description: 'List generated OUTBOX metadata visible to the fixed caller. Continue with the complete nextAfter ID; pages are live and do not prove delivery or recipient reading.',
      inputSchema: {
        type: 'object', properties: {
          after: { type: ['string', 'null'], pattern: OUTBOX_MESSAGE_ID_PATTERN },
          limit: { type: 'integer', minimum: 1, maximum: 100 },
        }, additionalProperties: false,
      }, annotations,
    },
    {
      name: 'shift_outbox_show',
      description: 'Read a caller-permitted generated OUTBOX record as exact UTF-8 content pages. Use nextOffset and snapshot to continue; current visibility is checked again.',
      inputSchema: {
        type: 'object', properties: {
          messageId: { type: 'string', pattern: OUTBOX_MESSAGE_ID_PATTERN },
          offset: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
          snapshot: { type: 'string', pattern: OUTBOX_SHA256_PATTERN },
          sha256: { type: 'string', pattern: OUTBOX_SHA256_PATTERN },
        }, required: ['messageId'], additionalProperties: false,
      }, annotations,
    },
    {
      name: 'shift_outbox_send',
      description: 'Store one message in the configured OUTBOX as the fixed caller. Retain the same requestId for replay or reconciliation; the receipt records local publication.',
      inputSchema: {
        type: 'object', properties: {
          title: { type: 'string', minLength: 1, maxLength: 512 },
          text: { type: 'string', minLength: 1, maxLength: 32768 },
          requestId: { type: 'string', pattern: OUTBOX_REQUEST_ID_PATTERN },
        }, required: ['title', 'text', 'requestId'], additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: 'shift_usage_export',
      description: 'Export the selected local usage summary to one new private JSON or CSV file. Uses the fixed caller and native filters; outcomes is an explicit task-inventory read. Inspect any retained partial-file receipt before another export.',
      inputSchema: USAGE_EXPORT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    {
      name: 'shift_usage_import',
      description: 'Import one explicitly configured local usage source through the native ledger transaction as the fixed caller. Returns the complete native receipt; inspect usage status after an unconfirmed result before another import.',
      inputSchema: USAGE_IMPORT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
  ];
}

function boundOutboxSend(scope, actor, request, rpcId, operationContext) {
  let input, outcome, dispatched = false;
  try {
    requireValue(encodedBytes({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: request.params }) <= MCP_INPUT_BUFFER_BYTES,
      'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    const original = request.params.arguments;
    requireValue(original !== null && typeof original === 'object' && !Array.isArray(original) &&
      Object.keys(original).length === 3 && ['title', 'text', 'requestId'].every(key => Object.hasOwn(original, key)) &&
      typeof original.title === 'string' && typeof original.text === 'string' && typeof original.requestId === 'string',
    'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
    requireValue(new RegExp(OUTBOX_REQUEST_ID_PATTERN).test(original.requestId),
      'OUTBOX_REQUEST_ID_REQUIRED', 'Choose and retain a stable request ID before sending an OUTBOX message.');
    input = { title: original.title, text: original.text, requestId: original.requestId };
    const refusal = storedTextRefusal(input, actor.name);
    if (refusal) return textResult(refusal, true);
    for (const [field, limit] of [['title', 512], ['text', 32768]])
      requireValue(input[field].trim().length > 0 && Buffer.byteLength(input[field], 'utf8') <= limit,
        'OUTBOX_INPUT_INVALID', field + ' must be nonempty and fit its UTF-8 byte limit.');
    // Admit the largest minimal recovery reply before entering the service.
    // These placeholders reserve complete IDs; they are never returned as facts.
    const recovery = textResult({ ok: false, requestId: input.requestId, messageId: 'X'.repeat(121),
      requestDigest: 'X'.repeat(64), written: true, replayed: false, delivery: 'local-file',
      cleanupPending: true, mayHavePublished: true,
      error: { code: 'X'.repeat(96), causeCode: 'X'.repeat(96) } }, true);
    requireValue(taskResultFits(recovery, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    const profile = currentProfile(scope, false, 'task', 'outbox', operationContext);
    requireExecutionBudget(operationContext);
    dispatched = true;
    outcome = sendOutbox(profile, { title: input.title, text: input.text }, { actor, requestId: input.requestId, operationContext });
    assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true });
    const result = textResult(outcome);
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    return result;
  } catch (error) {
    const code = (error instanceof ShiftError || isExecutionControlError(error)) &&
      typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
      ? error.code : 'MCP_OUTBOX_OPERATION_FAILED';
    const unknown = code === 'OUTBOX_PUBLICATION_UNKNOWN' && error instanceof ShiftError;
    const details = unknown ? error.details : undefined;
    const payload = {
      ...(input ? { requestId: input.requestId } : {}),
      ...(unknown ? { mayHavePublished: true,
        ...(typeof details?.messageId === 'string' && OUTBOX_MESSAGE_ID.test(details.messageId)
          ? { messageId: details.messageId } : {}) } : {}),
      ...(outcome ?? {}),
      ok: false,
      ...(!dispatched ? { effect: 'absent' } : {}),
      error: { code, ...(unknown && typeof details?.causeCode === 'string' &&
        /^[A-Z0-9_]{1,96}$/.test(details.causeCode) ? { causeCode: details.causeCode } : {}) },
    };
    let result = textResult(payload, true);
    if (!taskResultFits(result, rpcId)) {
      if (outcome) {
        // Keep the actual publication identity even if a larger response fails.
        result = textResult({ ok: false, requestId: outcome.requestId, messageId: outcome.messageId,
          requestDigest: outcome.requestDigest, written: outcome.written, replayed: outcome.replayed,
          delivery: outcome.delivery, ...(outcome.cleanupPending ? { cleanupPending: true } : {}),
          error: payload.error }, true);
      } else if (!dispatched) {
        // No service was entered when the input/recovery envelope was refused.
        result = textResult({ ok: false, effect: 'absent', error: { code } }, true);
      }
    }
    requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
    return result;
  }
}

function deliveryBoundaryError(error, observation, detailsOnly = false) {
  let code = detailsOnly ? 'MCP_DELIVERY_DETAILS_UNAVAILABLE' : 'MCP_DELIVERY_EXECUTION_FAILED';
  let message = detailsOnly
    ? 'The selected project scope could not deliver this immutable delivery page.'
    : 'The selected project scope did not deliver a usable delivery response; inspect the original operation.';
  try {
    if (isExecutionControlError(error)) {
      code = gameOwnData(error, 'code'); message = MESSAGES[code];
    } else if (error instanceof ShiftError && gameOwnData(error, 'code') === 'MCP_INPUT_INVALID') {
      code = 'MCP_INPUT_INVALID'; message = MESSAGES.MCP_INPUT_INVALID;
    }
  } catch { /* Keep fixed source messages. */ }
  const details = detailsOnly
    ? { providerCalled: false, retryOperation: false }
    : { ...observation, retryOperation: false };
  delete details.apiEntered;
  return requireBudget(textResult({ ok: false, error: { code, message, details } }, true));
}
function callerDeliveryAdapter(caller, observations, actor) {
  requireValue(typeof caller.deliveryCommand === 'function', 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
  const knownCodes = new Set([
    'DELIVERY_INPUT_INVALID', 'DELIVERY_ACTOR_INVALID', 'DELIVERY_PROJECT_INVALID',
    'DELIVERY_NOT_CONFIGURED', 'DELIVERY_BINDING_INVALID', 'DELIVERY_OPERATION_NOT_ALLOWED',
    'DELIVERY_MODULE_UNAVAILABLE', 'DELIVERY_MODULE_CHANGED', 'DELIVERY_PROVIDER_INVALID',
    'DELIVERY_PROFILE_CHANGED', 'DELIVERY_OPERATION_OUTCOME_UNKNOWN', 'DELIVERY_RESULT_INVALID',
  ]);
  const contextForCall = () => {
    const runtime = observations.getStore();
    requireValue(runtime?.operationContext !== undefined && runtime.observation !== undefined,
      'RUN_CONTEXT_INVALID', MESSAGES.RUN_CONTEXT_INVALID);
    return runtime.operationContext;
  };
  return createDeliveryMcpAdapter({
    actor, serverInfo: SERVER_INFO,
    detailWriter(profile) {
      return caller.deliveryDetailWriter(profile, { operationContext: contextForCall() });
    },
    async readDetailPage(profile, reference, options) {
      const observation = observations.getStore()?.observation;
      const page = await caller.deliveryDetailReader(profile, reference, {
        ...options, operationContext: contextForCall(),
      });
      observation.detailResultReceived = true;
      return page;
    },
    isDeliveryError: error => error instanceof ShiftError,
    async runDeliveryCommand(profile, operation, input, options) {
      const observation = observations.getStore()?.observation;
      if (observation) {
        Object.assign(observation, {
          apiEntered: true, operation, providerCalled: null,
          operationOutcome: 'unknown', ...deliveryRecoveryFacts(operation, input),
        });
        delete observation.moduleImportEntered;
      }
      try {
        const data = await caller.deliveryCommand(profile, operation, input, { ...options, operationContext: contextForCall() });
        if (observation) {
          Object.assign(observation, { providerCalled: true, moduleImportEntered: true,
            dispatchResultReceived: true, operationOutcome: 'unavailable' });
          const bindingId = gameOwnData(data, 'bindingId');
          if (typeof bindingId === 'string' && /^[0-9a-f]{64}$/.test(bindingId))
            observation.bindingId = bindingId;
        }
        return data;
      } catch (error) {
        if (observation && error instanceof ShiftError) {
          const code = gameOwnData(error, 'code'), details = gameOwnData(error, 'details');
          if (knownCodes.has(code)) observation.apiErrorCode = code;
          for (const key of ['providerCalled', 'moduleImportEntered', 'dispatchResultReceived']) {
            const value = gameOwnData(details, key);
            if (typeof value === 'boolean') observation[key] = value;
          }
          const outcome = gameOwnData(details, 'operationOutcome'), bindingId = gameOwnData(details, 'bindingId');
          if (outcome === 'unknown' || outcome === 'unavailable') observation.operationOutcome = outcome;
          else if (gameOwnData(details, 'providerCalled') === false) delete observation.operationOutcome;
          if (typeof bindingId === 'string' && /^[0-9a-f]{64}$/.test(bindingId)) observation.bindingId = bindingId;
        }
        throw error;
      }
    },
  });
}

const TASK_START_TOOL = Object.freeze({
  name: 'shift_tasks_start',
  description: 'Start one approved task command, or prepare its complete unsigned owner intent with intentOnly=true and explicit generation and policy revision. Keep the original request, attempt, proof and fences. Repeating an existing attempt observes it and never starts a replacement.',
  inputSchema: {
    type: 'object', additionalProperties: false,
    properties: {
      taskId: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
      requestId: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
      attemptId: { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$' },
      commandRef: { type: 'string', minLength: 1, maxLength: 512 },
      expectedRevision: { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      assignmentId: { anyOf: [{ type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' }, { type: 'null' }] },
      assignmentGeneration: { type: 'integer', minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      intentOnly: { type: 'boolean', description: 'Read-only signing input; requires explicit generation and policy revision, and cannot be combined with ownerProof.' },
      ownerProof: { type: 'object', additionalProperties: true,
        description: 'Optional original owner proof. The launcher and Store verify authority; preserve the exact JSON for replay.' },
      expectedPolicyRevision: { anyOf: [
        { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, { type: 'null' },
      ], description: 'Original observed policy revision. Never replace it with the current revision on retry.' },
    },
    required: ['taskId', 'requestId', 'attemptId', 'commandRef', 'expectedRevision', 'assignmentId'],
    'x-shift-maxEncodedBytes': MCP_INPUT_BUFFER_BYTES,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
});

function normalizeTaskStart(input) {
  const properties = TASK_START_TOOL.inputSchema.properties;
  requireValue(input !== null && typeof input === 'object' && !Array.isArray(input) &&
    Object.keys(input).every(key => Object.hasOwn(properties, key)) &&
    TASK_START_TOOL.inputSchema.required.every(key => Object.hasOwn(input, key)),
  'MCP_INPUT_INVALID', 'Use the closed task-start operand without project or actor overrides.');
  const nonblank = value => typeof value === 'string' && value.length <= 200 && value.trim().length > 0;
  requireValue(nonblank(input.taskId) && nonblank(input.requestId) &&
    (input.assignmentId === null || nonblank(input.assignmentId)) &&
    Number.isSafeInteger(input.expectedRevision) && input.expectedRevision > 0 &&
    (!Object.hasOwn(input, 'assignmentGeneration') ||
      Number.isSafeInteger(input.assignmentGeneration) && input.assignmentGeneration >= 0),
  'MCP_INPUT_INVALID', 'Task start requires request identity and the supplied observation fences.');
  requireValue(typeof input.commandRef === 'string' && input.commandRef.length <= 512,
    'MCP_INPUT_INVALID', 'The approved command reference exceeds its input budget.');
  checkId(input.attemptId, 'attemptId');
  relativeRef(input.commandRef, 'approved command reference');
  requireValue(!Object.hasOwn(input, 'expectedPolicyRevision') || input.expectedPolicyRevision === null ||
    (Number.isSafeInteger(input.expectedPolicyRevision) && input.expectedPolicyRevision > 0),
  'MCP_INPUT_INVALID', 'The original policy revision must be null or a positive safe integer.');
  requireValue(!Object.hasOwn(input, 'intentOnly') || typeof input.intentOnly === 'boolean',
    'MCP_INPUT_INVALID', 'intentOnly must be a boolean.');
  if (input.intentOnly === true) requireValue(
    !Object.hasOwn(input, 'ownerProof') && Object.hasOwn(input, 'expectedPolicyRevision') &&
      Object.hasOwn(input, 'assignmentGeneration'),
    'MCP_INPUT_INVALID', 'Preparing an unsigned intent requires original generation and policy revision, without ownerProof.');
  const normalized = { ...input };
  if (Object.hasOwn(input, 'ownerProof')) {
    requireValue(input.ownerProof !== null && typeof input.ownerProof === 'object' && !Array.isArray(input.ownerProof),
      'MCP_INPUT_INVALID', 'The owner proof must be a JSON object.');
    try { normalized.ownerProof = JSON.parse(canonicalJson(input.ownerProof, { maxBytes: MCP_INPUT_BUFFER_BYTES })); }
    catch { fail('MCP_INPUT_INVALID', 'The owner proof must contain JSON data within the input budget.'); }
  }
  requireValue(encodedBytes(normalized) <= MCP_INPUT_BUFFER_BYTES,
    'MCP_INPUT_INVALID', 'The task-start input exceeds its control-input budget.');
  return normalized;
}

function taskStartFacts(input, { committed, replayed, reservation, observation, observationOnly }) {
  const facts = input ? { requestId: input.requestId, taskId: input.taskId, attemptId: input.attemptId } : {};
  if (committed) Object.assign(facts, {
    revision: committed.task?.revision ?? committed.revision, eventSeq: committed.eventSeq,
    committed: true, replayed,
  });
  // A known admission retains its durable run coordinates even when a later
  // inspection expires before producing any observation. Do not invent state
  // or observation time from the task row's historical launch snapshot.
  if (committed?.task?.run) {
    facts.runId = committed.task.run.runId;
    facts.receiptRef = committed.task.run.receiptRef;
  } else if (committed?.result?.runId !== undefined) {
    facts.runId = committed.result.runId;
  }
  const known = observation ?? reservation;
  if (known) {
    for (const [field, target] of [['runId', 'runId'], ['state', 'runState'], ['receiptRef', 'receiptRef'],
      ['detailsRef', 'observationRef'], ['observedAt', 'observedAt'], ['reason', 'runReason']]) {
      if (known[field] !== undefined) facts[target] = known[field];
    }
  }
  if (observationOnly !== undefined) facts.observationOnly = observationOnly;
  return facts;
}

function admitTaskStart(profile, input, task, rpcId) {
  // Reserve framing before admission, using M05's existing deterministic local
  // run path. These size candidates are never returned as observed evidence.
  const runId = task.run?.runId ?? runIdFor(profile.projectId, input.attemptId);
  const base = '.nomera-shift/operations/' + runId;
  const receipts = [base + '/reservation.json'];
  if (typeof task.run?.receiptRef === 'string') receipts.push(task.run.receiptRef);
  for (const receiptRef of receipts) {
    const candidate = textResult({
      ok: false, requestId: input.requestId, taskId: input.taskId, attemptId: input.attemptId,
      revision: Number.MAX_SAFE_INTEGER, eventSeq: Number.MAX_SAFE_INTEGER, committed: true, replayed: false,
      runId, runState: 'succeeded', receiptRef, observationRef: base + '/runner-entry.json',
      observedAt: '9999-12-31T23:59:59.999Z', runReason: 'X'.repeat(96), observationOnly: false,
      cleanupFailed: true, error: { code: 'X'.repeat(96), causeCode: 'X'.repeat(96) },
    }, true);
    requireValue(taskMutationResultFits(candidate, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
      'The complete task, attempt and run recovery identities cannot fit this transport frame.');
  }
}

function taskStartError(error, state, rpcId) {
  const code = taskErrorCode(error);
  const outputFailure = state.completed && state.committed && !state.closeOnly;
  const payload = {
    ok: false, ...taskStartFacts(state.input, state),
    ...(!state.dispatched ? { effect: 'absent' }
      : !state.committed && !state.completed && state.observationOnly !== true
        ? { dispatched: true, effect: !state.reservation && !state.observation && isNominalTaskRefusal(error)
          ? 'absent' : 'unknown' } : {}),
    ...(state.closeFailed && !state.closeOnly ? { cleanupFailed: true } : {}),
    error: { code: state.closeOnly ? 'STORE_CLOSE_FAILED' : outputFailure ? 'RESULT_COMMITTED_OUTPUT_FAILED' : code,
      ...(outputFailure ? { causeCode: code } : {}) },
  };
  let result = textResult(payload, true);
  if (!taskMutationResultFits(result, rpcId) && !state.dispatched && !state.committed && !state.reservation && !state.observation) {
    // A refusal before the producer cannot echo the oversized rejected operand.
    for (const field of ['requestId', 'taskId', 'attemptId']) delete payload[field];
    result = textResult(payload, true);
  }
  requireValue(taskMutationResultFits(result, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
    'The task-start reply cannot preserve its complete known recovery facts.');
  return result;
}

function taskStartOutput(profile, state, caller, actor, operationContext, rpcId) {
  requireExecutionBudget(operationContext);
  const facts = taskStartFacts(state.input, state);
  const writer = caller.taskDetailWriter(profile, { operationContext });
  let detail;
  const writeDetail = value => {
    if (detail !== undefined) return detail;
    requireExecutionBudget(operationContext);
    detail = writer(value);
    return detail;
  };
  const value = { ok: true, kind: 'task-launch', task: state.completed.task, ...facts };
  for (const maxBytes of [1792, 1536, 1280, 1024]) {
    let projected;
    try { projected = JSON.parse(formatBounded(value, { actorId: actor.sessionUuid, maxBytes, writeDetail })); }
    catch (error) {
      if (error instanceof ShiftError && error.code === 'OUTPUT_ID_BUDGET_EXCEEDED') continue;
      throw error;
    }
    // This is the current task projection. Admission facts come only from
    // the retained Store result, never the generic formatter's placeholders.
    for (const key of ['committed', 'replayed', 'revision', 'eventSeq', 'note']) delete projected[key];
    const result = textResult({ ...projected, ...facts });
    if (taskMutationResultFits(result, rpcId)) return result;
  }
  // The generic task projection has its own 1 KiB floor. When RPC framing
  // leaves less room, retain every recovery fact and the already published
  // complete detail instead of misreporting a successful observation as failed.
  if (typeof detail === 'string') {
    const compact = textResult({ ok: true, kind: 'task-launch', ...facts, shortened: true, detail });
    if (taskMutationResultFits(compact, rpcId)) return compact;
  }
  fail('MCP_TASK_OUTPUT_UNAVAILABLE', 'The completed start observation could not fit the transport envelope.');
}

function taskStartIntentOutput(profile, value, caller, operationContext, rpcId) {
  requireExecutionBudget(operationContext);
  const complete = textResult(value, value.ok === false);
  if (taskMutationResultFits(complete, rpcId)) return complete;
  // Never shorten a signing operand. The private document retains the whole value.
  const detail = caller.taskDetailWriter(profile, { operationContext })(value);
  const compact = textResult({
    ok: value.ok !== false, kind: 'task-launch-intent', shortened: true, detail,
    ...(value.cleanupFailed ? { cleanupFailed: true } : {}),
    ...(value.error ? { error: value.error } : {}),
    next: 'Read the complete intent from detail before signing.',
  }, value.ok === false);
  requireValue(taskMutationResultFits(compact, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
    'The complete launch intent reference exceeds the transport frame.');
  return compact;
}

async function boundTaskStart(scope, caller, actor, request, rpcId, operationContext) {
  const state = { dispatched: false, closeFailed: false, closeOnly: false };
  let store, profile, result, failure, trustedLaunch = null;
  try {
    requireValue(encodedBytes({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: request.params }) <= MCP_INPUT_BUFFER_BYTES,
      'MCP_INPUT_INVALID', 'The complete tool input exceeds its control-input budget.');
    state.input = normalizeTaskStart(request.params.arguments);
    const refusal = storedTextRefusal(state.input, actor.name);
    if (refusal) return textResult(refusal, true);
    profile = currentProfile(scope, false, 'task', 'task', operationContext);
    requireExecutionBudget(operationContext);
    if (state.input.intentOnly === true) {
      store = await caller.taskStore({
        ...taskStoreOptions(profile), readOnly: true, initialize: false, operationContext,
      });
      requireExecutionBudget(operationContext);
      const input = state.input;
      const intent = caller.taskLaunchIntent({
        profile, task: store.getTask(input.taskId), actor,
        requestId: input.requestId, attemptId: input.attemptId, commandRef: input.commandRef,
        expectedRevision: input.expectedRevision, assignmentId: input.assignmentId,
        assignmentGeneration: input.assignmentGeneration,
        expectedPolicyRevision: input.expectedPolicyRevision, operationContext,
      });
      assertScope(scope, operationContext);
      state.intent = intent;
    } else {
      store = await caller.taskStore({
        ...taskStoreOptions(profile), initialize: false, operationContext,
        rolePolicies: Object.fromEntries((profile.roles ?? []).map(role =>
          [role.id, { capacity: role.capacity, criticality: role.criticality, scope: role.scope, resource: role.resource,
            ...(role.leaseMs === undefined ? {} : { leaseMs: role.leaseMs }) }])),
        authorize: ({ action, input }) => action === 'launch' &&
          profile.runner?.adapter === 'local' &&
          profile.runner.commands?.[input.reservation?.commandRef] === input.reservation?.commandDigest,
        verifyLaunch: ({ reservation }) => Boolean(trustedLaunch && isDeepStrictEqual(trustedLaunch, reservation)),
      });
      requireExecutionBudget(operationContext);
      const task = store.getTask(state.input.taskId);
      admitTaskStart(profile, state.input, task, rpcId);
      requireExecutionBudget(operationContext);
      state.dispatched = true;
      const input = state.input;
      state.completed = await caller.taskLaunch({
        profile, store, task, actor, requestId: input.requestId,
        attemptId: input.attemptId, commandRef: input.commandRef,
        expectedRevision: input.expectedRevision, assignmentId: input.assignmentId,
        ...(Object.hasOwn(input, 'assignmentGeneration') ? { assignmentGeneration: input.assignmentGeneration } : {}),
        ...(Object.hasOwn(input, 'ownerProof') ? { ownerProof: input.ownerProof } : {}),
        ...(Object.hasOwn(input, 'expectedPolicyRevision') ? { expectedPolicyRevision: input.expectedPolicyRevision } : {}),
        operationContext,
        onReservation(reservation) { trustedLaunch = reservation; state.reservation = reservation; },
        onCommitted(committed, { replayed = false } = {}) { state.committed = committed; state.replayed = replayed; },
        onObserved(observation, { observationOnly } = {}) { state.observation = observation; state.observationOnly = observationOnly; },
        onRecovery(observation, { observationOnly } = {}) { state.observation = observation; state.observationOnly = observationOnly; },
      });
      state.observation = state.completed.observation;
      state.observationOnly = state.completed.observationOnly;
      assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true });
      result = taskStartOutput(profile, state, caller, actor, operationContext, rpcId);
    }
  } catch (error) { failure = error; }
  finally {
    // An admitted M05 operation survives the caller. Only this Store handle closes.
    try { store?.close(); }
    catch (error) {
      state.closeFailed = true;
      if (!failure) { failure = error; state.closeOnly = true; }
    }
  }
  if (state.intent !== undefined) {
    const value = {
      ok: !failure, kind: 'task-launch-intent', intent: state.intent,
      ...(failure ? { cleanupFailed: state.closeFailed,
        error: { code: state.closeOnly ? 'STORE_CLOSE_FAILED' : taskErrorCode(failure) } } : {}),
    };
    try { return taskStartIntentOutput(profile, value, caller, operationContext, rpcId); }
    catch (error) { return taskStartError(error, state, rpcId); }
  }
  return failure ? taskStartError(failure, state, rpcId) : result;
}

function taskOperationDefinitions() {
  return [...Object.values(TASK_OPERATION_REGISTRY).map(definition => ({
    name: definition.mcp.name, description: definition.mcp.description,
    inputSchema: definition.inputSchema, annotations: definition.mcp.annotations,
  })), ROLE_JOIN_MCP_DEFINITION];
}
function taskMutationResultFits(result, rpcId) {
  // Every caller supplies local textResult: no images or reserved SDK fields.
  const neutralBytes = encodedBytes(result);
  if (neutralBytes > MCP_APPLICATION_RESULT_BYTES) return false;
  const frameBaseBytes = encodedBytes({ jsonrpc: '2.0', id: rpcId,
    result: { resultType: 'complete',
      _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } } });
  // Both encodings include LF; inserting the neutral object adds N - 2 bytes.
  return neutralBytes + frameBaseBytes - 2 <= MCP_GAME_FRAME_BYTES;
}
function taskReceiptFacts(outcome) {
  return { ...receiptFacts(outcome.result), committed: true, replayed: outcome.replayed };
}
function isNominalTaskRefusal(error) {
  // A renamed ordinary error cannot establish an absent effect after dispatch.
  return (error instanceof StoreError || error instanceof ShiftError || error instanceof RoleError) &&
    isDefiniteTaskRefusal(error);
}
function taskErrorCode(error) {
  return (error instanceof StoreError || error instanceof ShiftError || error instanceof RoleError) &&
    typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,95}$/.test(error.code)
    ? error.code : 'MCP_TASK_OPERATION_FAILED';
}
function taskObservationFacts(observation) {
  const facts = {};
  for (const [from, to] of [['runId', 'runId'], ['state', 'runState'],
    ['runnerState', 'runnerState'], ['receiptRef', 'receiptRef'],
    ['detailsRef', 'observationRef'], ['observationRef', 'observationRef'], ['observedAt', 'observedAt']]) {
    if (observation?.[from] !== undefined) facts[to] = observation[from];
  }
  return facts;
}
function admitTaskReceipt(input, rpcId, observation = {}) {
  // Reserve complete canonical IDs and the largest legal counters before Store.
  // Optional diagnostics may be dropped; these recovery facts may not.
  // Store generates vt-UUID inside its transaction. Reserve its 39 ASCII bytes
  // without adding a fabricated ID to the request, dispatch or response.
  const targetId = input.operation === 'create'
    ? input.id ?? 'vt-00000000-0000-0000-0000-000000000000' : input.taskId;
  const candidate = textResult({ ok: false, requestId: input.requestId, taskId: targetId,
    revision: Number.MAX_SAFE_INTEGER, eventSeq: Number.MAX_SAFE_INTEGER,
    committed: true, replayed: false, cleanupFailed: true, resultOmitted: true, ...observation,
    error: { code: 'RESULT_COMMITTED_OUTPUT_FAILED', causeCode: 'X'.repeat(96) } }, true);
  requireValue(taskMutationResultFits(candidate, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
    'The complete task and request identities cannot fit the bounded recovery reply.');
}
function admitTaskInspection(profile, input, rpcId, known) {
  if (profile.runner?.adapter !== 'local') return admitTaskReceipt(input, rpcId, known);
  // Reserve the built-in inspector's complete normalized recovery facts before
  // observing the run. These are size candidates, never returned observations.
  // Native loadReservation fixes the receipt path; Date.toISOString is at most
  // 27 ASCII bytes, including extended years. External-driver bounds are unknown.
  admitTaskReceipt(input, rpcId, {
    ...known, runState: 'completed', runnerState: 'succeeded',
    receiptRef: known.receiptRef ?? '.nomera-shift/operations/' + known.runId + '/reservation.json',
    observedAt: '+275760-09-13T00:00:00.000Z',
  });
}
function taskOperationError(error, { input, outcome, dispatched, intentCompared, matchedCommit, closeFailed, closeOnly,
  observation = {}, profile, actor, writerFactory, operationContext }, rpcId) {
  const code = taskErrorCode(error);
  const nativeJournal = !outcome && (dispatched || intentCompared) && input && profile ? projectCommittedRequest(error, {
    requestId: input.requestId, projectId: profile.projectId, actorId: actor?.sessionUuid, targetKind: 'task',
    targetId: input.operation === 'create' ? input.id : input.taskId,
    operation: input.operation }, StoreError) : null;
  const journal = !outcome && matchedCommit
    ? nativeJournal && isDeepStrictEqual(nativeJournal.committed, matchedCommit.committed)
      ? nativeJournal : matchedCommit
    : nativeJournal;
  const payload = {
    ok: false,
    ...(outcome ? taskReceiptFacts(outcome) : journal ? committedTaskFacts(journal) : input ? { requestId: input.requestId,
      taskId: input.operation === 'create' ? input.id : input.taskId } : {}),
    ...observation,
    ...(!outcome && !dispatched && !journal ? { effect: 'absent' } : !outcome && !journal
      ? { dispatched: true, effect: isNominalTaskRefusal(error) ? 'absent' : 'unknown' } : {}),
    ...(closeFailed && !closeOnly ? { cleanupFailed: true } : {}),
    error: { code: outcome || journal && code !== 'ALREADY_COMMITTED'
        ? closeOnly ? 'STORE_CLOSE_FAILED' : 'RESULT_COMMITTED_OUTPUT_FAILED' : code,
      ...((outcome || journal && code !== 'ALREADY_COMMITTED') && !closeOnly ? { causeCode: code } : {}),
      ...(journal ? { details: journal } : {}),
      ...(!outcome && code === 'TASK_OPERATION_INPUT_INVALID' && typeof error.details?.field === 'string'
        ? { field: error.details.field } : {}) },
  };
  if (!outcome && !journal && dispatched && input?.operation === 'renew' &&
      code === 'RENEWAL_CONFLICT' && error instanceof StoreError) {
    // Limit this hint to validated counters. Never forward a raw backend error
    // or drop recovery identifiers to make the explanation fit.
    const hint = renewalConflict(error.details);
    const detailed = textResult({ ...payload, error: { code, ...hint } }, true);
    if (taskMutationResultFits(detailed, rpcId)) return detailed;
  }
  let result = textResult(payload, true);
  if (taskMutationResultFits(result, rpcId)) return result;
  if (journal || outcome?.result && Object.hasOwn(outcome.result, 'target')) {
    const retained = textResult(compactTaskFailure(payload, { receipt: outcome?.result, committed: journal }), true);
    requireValue(taskMutationResultFits(retained, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
      'The committed task receipt exceeds its complete framing budget.');
    return retained;
  }
  if (Object.keys(observation).length > 0) {
    let detail;
    try {
      requireExecutionBudget(operationContext);
      const writer = writerFactory(profile, { operationContext });
      const writeDetail = value => {
        if (detail !== undefined) return detail;
        requireExecutionBudget(operationContext);
        detail = writer(value);
        return detail;
      };
      for (const maxBytes of [1792, 1536, 1280, 1024]) {
        let projected;
        try { projected = JSON.parse(formatTaskReceipt(payload, {
          receipt: outcome?.result, committed: journal, maxBytes, writeDetail })); }
        catch (formatError) {
          if (formatError instanceof ShiftError && formatError.code === 'OUTPUT_ID_BUDGET_EXCEEDED') continue;
          throw formatError;
        }
        const bounded = textResult(projected, true);
        if (taskMutationResultFits(bounded, rpcId)) return bounded;
      }
    } catch { /* No new deadline, inspection or replacement mutation for an output failure. */ }
    // As in CLI recovery, unavailable details plus a newly observed unbounded
    // reference/time remain an open output-cap boundary. Never erase known facts.
    if (detail !== undefined) payload.detail = detail;
    const retained = textResult(payload, true);
    return retained;
  }
  if (!dispatched) {
    // A pre-dispatch refusal cannot repeat the very IDs it refused to admit.
    delete payload.requestId; delete payload.taskId;
    result = textResult(payload, true);
  }
  requireValue(taskMutationResultFits(result, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
    'The task operation reply exceeds its complete framing budget.');
  return result;
}
function taskOperationOutput(profile, outcome, actor, writerFactory, operationContext, rpcId, presentation = {}) {
  requireExecutionBudget(operationContext);
  const writer = writerFactory(profile, { operationContext });
  let detail;
  const writeDetail = value => {
    if (detail !== undefined) return detail;
    requireExecutionBudget(operationContext);
    detail = writer(value);
    return detail;
  };
  const value = { ok: true, kind: 'task-mutation', ...outcome.result, ...presentation, replayed: outcome.replayed,
    ...(outcome.queue && { queue: outcome.queue }), ...(outcome.directives && { directives: outcome.directives }) };
  for (const maxBytes of [1792, 1536, 1280, 1024]) {
    let projected;
    try {
      projected = JSON.parse(formatTaskReceipt(value, {
        receipt: outcome.result, actorId: actor.sessionUuid, maxBytes, writeDetail }));
    } catch (error) {
      if (error instanceof ShiftError && error.code === 'OUTPUT_ID_BUDGET_EXCEEDED') continue;
      throw error;
    }
    const result = textResult({ ...projected, committed: true, replayed: outcome.replayed });
    if (taskMutationResultFits(result, rpcId)) return pickupWire(profile, actor, result, v => taskMutationResultFits(v, rpcId));
  }
  fail('MCP_TASK_OUTPUT_UNAVAILABLE', 'The committed task summary could not fit the transport envelope.');
}
async function boundTaskOperation(scope, caller, actor, request, rpcId, operationContext) {
  let input, profile, store, outcome, result, failure, dispatched = false, closeFailed = false, closeOnly = false;
  let joined, intentCompared = false, matchedCommit = null;
  let trustedInspection = null, recoveryObservation = null, resumeInput, resumeReplay, waitInput, waitReplay;
  const onReplayMatch = history => {
    const expected = { requestId: input.requestId, projectId: profile.projectId,
      actorId: actor.sessionUuid, operation: input.operation,
      ...(input.operation === 'role-join' ? {} : { taskId: input.taskId, targetId: input.taskId }) };
    if (history.committed) {
      matchedCommit = projectMatchedTaskCommit(history.fingerprint, expected);
      requireValue(matchedCommit, 'MCP_TASK_RESULT_INVALID', 'Matched history did not retain a valid native fingerprint.');
    } else {
      requireValue(receiptFacts(history.receipt?.result, expected), 'MCP_TASK_RESULT_INVALID',
        'Matched history did not retain its original short result.');
      outcome = { result: history.receipt.result, replayed: true };
    }
    intentCompared = true;
    if (input.operation === 'wait' || input.operation === 'resume')
      recoveryObservation = history.observation ?? null;
    if (input.operation === 'role-join')
      input.taskId = matchedCommit?.committed.target.id ?? outcome.result.target.id;
    // Reserve the complete known-history failure and its actual original observation.
    // A historical tuple too large for the frame remains a framing limitation.
    admitTaskReceipt(input, rpcId, {
      ...(matchedCommit ? { currentRevision: Number.MAX_SAFE_INTEGER, effect: 'committed',
        retryable: false, evidenceOmitted: true } : {}),
      ...taskObservationFacts(recoveryObservation),
    });
  };
  try {
    requireValue(encodedBytes({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: request.params }) <= MCP_INPUT_BUFFER_BYTES,
      'TASK_OPERATION_INPUT_INVALID', 'The complete tool input exceeds its control-input budget.');
    // Normalize the original closed operand, never a schema-stripped replacement.
    input = request.params.name === ROLE_JOIN_MCP_DEFINITION.name
      ? { operation: 'role-join', ...normalizeRoleJoinMCP(request.params.arguments) }
      : normalizeTaskOperationMCP(request.params.name, request.params.arguments);
    const refusal = storedTextRefusal(input, actor.name);
    if (refusal) return textResult(refusal, true);
    // Role join discovers its target from a retained receipt or one role snapshot.
    if (input.operation !== 'role-join') admitTaskReceipt(input, rpcId);
    profile = currentProfile(scope, false, 'task', 'task', operationContext);
    requireExecutionBudget(operationContext);
    store = await caller.taskStore({
      ...taskStoreOptions(profile), initialize: false, operationContext,
      rolePolicies: Object.fromEntries((profile.roles ?? []).map(role =>
        [role.id, { capacity: role.capacity, criticality: role.criticality, scope: role.scope, resource: role.resource,
          ...(role.leaseMs === undefined ? {} : { leaseMs: role.leaseMs }) }])),
      authorize: argument => {
        // Native role policy is read inside the mutation hook, after receipt replay.
        // Create artifact grants are resolved only after historical receipt replay.
        let admissionProfile = argument.action === 'create'
          ? currentProfile(scope, false, 'task', 'task', operationContext, true) : profile;
        if ((argument.action === 'claim' || argument.action === 'prepare_claim') &&
            typeof argument.task?.role === 'string') {
          const selected = store.getRolePolicy({ roleIds: [argument.task.role] });
          if (selected.header !== null) admissionProfile = { ...profile, roles: selected.roles };
        }
        return authorizeTaskOperation(admissionProfile, argument, { directTaskClaim: input.operation !== 'role-join' });
      },
      verifyEvidence: argument => {
        requireExecutionBudget(operationContext);
        // Resolve evidence roots only after Store has ruled out a historical replay.
        const evidenceProfile = currentProfile(scope, false, 'task', 'task', operationContext, true);
        const verified = validateTaskVerification(evidenceProfile, argument, { operationContext });
        requireExecutionBudget(operationContext);
        return verified;
      },
      inspectReviewEvidence: argument => inspectTaskReviewEvidence(
        currentProfile(scope, false, 'task', 'task', operationContext, true), argument),
      ...(['wait', 'resume', 'release'].includes(input.operation) ? {
        verifyInspection: argument => inspectedResultValidator(trustedInspection)(argument),
      } : {}),
    });
    requireExecutionBudget(operationContext);
    const dispatchOptions = { includeOutcome: true };
    if (input.operation === 'release') {
      trustedInspection = await inspectFinalRelease(profile, store, input.taskId,
        taskOperationContext(input, actor), caller.taskInspector, operationContext);
      requireExecutionBudget(operationContext);
      if (trustedInspection) dispatchOptions.releaseInspection = trustedInspection;
    }
    if (input.operation === 'wait') {
      // Resolve original intent before any current task or run observation.
      const history = readTaskReplay(store, input.requestId, profile.projectId);
      requireExecutionBudget(operationContext);
      if (history && !history.legacy) {
        waitReplay = replayWaitTask(history, input.taskId, input, taskOperationContext(input, actor), { onReplayMatch });
        outcome = waitReplay;
      } else {
        const previous = history?.legacy;
        const retained = previous?.operation === 'wait' && previous.request?.targetId === input.taskId
          ? previous.request.input : null;
        const run = retained ? { ...structuredClone(retained.run), runId: input.runId } : { runId: input.runId };
        if (input.receiptRef !== undefined) run.receiptRef = input.receiptRef;
        waitInput = { run, nextAction: input.next };
        // Fresh CLI waits include release:false; an older native receipt may not.
        if (!retained || Object.hasOwn(retained, 'release') || Object.hasOwn(input, 'release'))
          waitInput.release = Boolean(input.release);
        if (retained?.inspection !== undefined) waitInput.inspection = structuredClone(retained.inspection);
        if (!previous) {
          const task = store.getTask(input.taskId);
          requireExecutionBudget(operationContext);
          const storedReceipt = task.run?.runId === input.runId ? task.run.receiptRef : undefined;
          const receiptRef = input.receiptRef ?? storedReceipt;
          admitTaskInspection(profile, input, rpcId, { runId: input.runId,
            ...(receiptRef !== undefined ? { receiptRef } : {}) });
          trustedInspection = await caller.taskInspector(profile, task, {
            runId: input.runId, receiptRef: input.receiptRef, operationContext,
            onRecovery: known => { recoveryObservation = known; },
          });
          recoveryObservation = trustedInspection;
          waitInput.run = { runId: input.runId, attemptId: trustedInspection.attemptId,
            resourceId: trustedInspection.resourceId, receiptRef: trustedInspection.receiptRef,
            instance: trustedInspection.instance, shiftVersion: trustedInspection.shiftVersion ?? VERSION };
          for (const key of Object.keys(waitInput.run)) if (waitInput.run[key] === undefined) delete waitInput.run[key];
          if (trustedInspection !== undefined) waitInput.inspection = trustedInspection;
          requireExecutionBudget(operationContext);
          admitTaskReceipt(input, rpcId, taskObservationFacts(recoveryObservation));
        }
      }
    }
    if (input.operation === 'resume') {
      const history = readTaskReplay(store, input.requestId, profile.projectId);
      requireExecutionBudget(operationContext);
      if (history && !history.legacy) {
        resumeReplay = replayResumeTask(history, input.taskId, taskOperationContext(input, actor), { onReplayMatch });
        // Retain the confirmed result before later budget/output/close checks.
        outcome = resumeReplay;
      } else if (history?.legacy) {
        const previous = history.legacy;
        resumeInput = previous.operation === 'resume' && previous.request?.input !== undefined
          ? structuredClone(previous.request.input) : {};
      } else {
        const task = store.getTask(input.taskId);
        requireExecutionBudget(operationContext);
        resumeInput = {};
        // Native resume owns RUN_REQUIRED and holder/fence validation.
        if (task.run) {
          const known = {};
          for (const key of ['runId', 'receiptRef']) if (task.run[key] !== undefined) known[key] = task.run[key];
          admitTaskInspection(profile, input, rpcId, known);
          trustedInspection = await caller.taskInspector(profile, task, {
            operationContext, onRecovery: known => { recoveryObservation = known; },
          });
          recoveryObservation = trustedInspection;
          requireExecutionBudget(operationContext);
          admitTaskReceipt(input, rpcId, taskObservationFacts(recoveryObservation));
          resumeInput = { inspection: trustedInspection };
        }
      }
    }
    if (input.operation === 'wait' || input.operation === 'resume') requireExecutionBudget(operationContext);
    if (input.operation === 'role-join') {
      joined = joinRole(store, profile, input, actor, {
        operationContext, onReplayMatch,
        beforeDispatch: ({ taskId }) => {
          input.taskId = taskId;
          admitTaskReceipt(input, rpcId);
          requireExecutionBudget(operationContext);
          dispatched = true;
        },
      });
      if (joined.value) {
        requireExecutionBudget(operationContext);
        result = textResult(joined.value);
        requireValue(taskMutationResultFits(result, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
          'The role selection result exceeds the bounded reply.');
      }
    }
    if (!joined?.value) {
      if (!waitReplay && !resumeReplay) dispatched = true;
      const received = waitReplay ?? resumeReplay ?? (input.operation === 'role-join'
        ? joined.outcome
        : input.operation === 'wait'
          ? store.waitTask(input.taskId, waitInput, taskOperationContext(input, actor), { includeOutcome: true })
          : input.operation === 'resume'
            ? store.resumeTask(input.taskId, resumeInput, taskOperationContext(input, actor), { includeOutcome: true })
            : dispatchTaskOperation(store, input, actor, dispatchOptions));
      const facts = receiptFacts(received?.result, { requestId: input.requestId,
        operation: input.operation, projectId: profile.projectId, actorId: actor.sessionUuid });
      const returnedId = facts?.taskId;
      const targetMatches = input.operation === 'create'
        ? input.id === undefined
          ? typeof returnedId === 'string' && returnedId.length === 39 &&
            /^vt-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(returnedId)
          : returnedId === input.id
        : returnedId === input.taskId;
      requireValue(facts && targetMatches && typeof received.replayed === 'boolean',
      'MCP_TASK_RESULT_INVALID', 'Store did not return a complete task receipt.');
      outcome = received;
      if (input.operation === 'wait' && received.replayed && !waitReplay) {
        recoveryObservation = waitInput.inspection ?? {
          runId: waitInput.run.runId, receiptRef: waitInput.run.receiptRef,
        };
      }
      if (input.operation === 'resume' && received.replayed && !resumeReplay) {
        // Legacy inspection becomes evidence only after the Store confirms that replay.
        recoveryObservation = resumeInput?.inspection ?? null;
      }
      assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true });
      result = taskOperationOutput(profile, outcome, actor, caller.taskDetailWriter, operationContext, rpcId,
        { ...(joined?.presentation ?? {}), ...taskObservationFacts(recoveryObservation) });
    }
  } catch (error) { failure = error; }
  finally {
    // Closing an acquired SQLite handle is cleanup, including after expiry.
    try { store?.close(); }
    catch (error) {
      closeFailed = true;
      if (!failure) { failure = error; closeOnly = true; }
    }
  }
  return failure ? taskOperationError(failure, { input, outcome, dispatched, intentCompared, matchedCommit, closeFailed, closeOnly,
    observation: taskObservationFacts(recoveryObservation), profile, actor,
    writerFactory: caller.taskDetailWriter, operationContext }, rpcId) : result;
}

function admitTaskVerification(input, task, rpcId) {
  const candidate = textResult({ ok: false, ...taskVerificationFacts({ ...input,
    revision: task.revision, assignmentId: task.assignment?.id,
    verificationRef: 'verification:00000000-0000-4000-8000-000000000000' }),
    cleanupFailed: true, error: { code: 'X'.repeat(96) } }, true);
  requireValue(taskMutationResultFits(candidate, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
    'The complete verification identities cannot fit the bounded recovery reply.');
}
function taskVerificationError(error, { input, completed, dispatched, closeFailed, closeOnly }, rpcId) {
  const payload = { ok: false,
    ...(completed ? taskVerificationFacts(completed) : input ? { requestId: input.requestId, taskId: input.taskId, requestRecorded: false } : {}),
    ...(!dispatched ? { effect: 'absent' } : !completed
      ? { dispatched: true, effect: isNominalTaskRefusal(error) ? 'absent' : 'unknown' } : {}),
    ...(closeFailed && !closeOnly ? { cleanupFailed: true } : {}),
    error: { code: closeOnly ? 'STORE_CLOSE_FAILED' : taskErrorCode(error) } };
  let result = textResult(payload, true);
  if (!taskMutationResultFits(result, rpcId) && !dispatched) {
    delete payload.requestId; delete payload.taskId;
    result = textResult(payload, true);
  }
  requireValue(taskMutationResultFits(result, rpcId), 'MCP_TASK_OUTPUT_TOO_LARGE',
    'The verification reply exceeds its complete framing budget.');
  return result;
}
function taskVerificationOutput(profile, completed, actor, caller, operationContext, rpcId) {
  requireExecutionBudget(operationContext);
  const writer = caller.taskDetailWriter(profile, { operationContext });
  let detail;
  const writeDetail = value => {
    if (detail !== undefined) return detail;
    requireExecutionBudget(operationContext);
    detail = writer(value);
    return detail;
  };
  for (const maxBytes of [1792, 1536, 1280, 1024]) {
    let projected;
    try { projected = JSON.parse(formatBounded(completed, { actorId: actor.sessionUuid, maxBytes, writeDetail })); }
    catch (error) {
      if (error instanceof ShiftError && error.code === 'OUTPUT_ID_BUDGET_EXCEEDED') continue;
      throw error;
    }
    const result = textResult({ ...projected, ...taskVerificationFacts(completed) });
    if (taskMutationResultFits(result, rpcId)) return result;
  }
  fail('MCP_TASK_OUTPUT_UNAVAILABLE', 'The completed verification could not fit the transport envelope.');
}
async function boundTaskVerification(scope, caller, actor, request, rpcId, operationContext) {
  let input, store, completed, result, failure, dispatched = false, closeFailed = false, closeOnly = false;
  try {
    requireValue(encodedBytes({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: request.params }) <= MCP_INPUT_BUFFER_BYTES,
      'MCP_INPUT_INVALID', 'The complete tool input exceeds its control-input budget.');
    input = normalizeTaskVerificationInput(request.params.arguments);
    const refusal = storedTextRefusal(input, actor.name);
    if (refusal) return textResult(refusal, true);
    const profile = currentProfile(scope, false, 'task', 'task', operationContext, true);
    requireExecutionBudget(operationContext);
    store = await caller.taskStore({ ...taskStoreOptions(profile), initialize: false, readOnly: true, operationContext });
    requireExecutionBudget(operationContext);
    const task = store.getTask(input.taskId);
    admitTaskVerification(input, task, rpcId);
    requireExecutionBudget(operationContext);
    dispatched = true;
    completed = verifyTaskForCaller(profile, task, actor, input, { operationContext });
    assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true });
    result = taskVerificationOutput(profile, completed, actor, caller, operationContext, rpcId);
  } catch (error) { failure = error; }
  finally {
    try { store?.close(); }
    catch (error) {
      closeFailed = true;
      if (!failure) { failure = error; closeOnly = true; }
    }
  }
  return failure ? taskVerificationError(failure, { input, completed, dispatched, closeFailed, closeOnly }, rpcId) : result;
}

const ROLE_POLICY_MCP_ACTIONS = Object.freeze({
  shift_roles_policy_update: 'policy-update',
  shift_roles_policy_seed: 'policy-seed',
  shift_roles_update: 'update',
  shift_roles_create: 'create',
  [ROLE_RETIRE_MCP_DEFINITION.name]: ROLE_RETIRE_MCP_ACTION,
});
function rolePolicyToolDefinitions() {
  return [
  {
    name: 'shift_roles_policy_update',
    description: 'Apply one complete role-policy delta through native policy authority. Retain the original requestId, observed policy revision, full delta and optional ownerProof for replay.',
    inputSchema: {
      type: 'object', properties: {
        requestId: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
        expectedPolicyRevision: { anyOf: [
          { type: 'null' }, { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
        ] },
        delta: { type: 'object', additionalProperties: true },
      }, required: ['requestId', 'expectedPolicyRevision', 'delta'], additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
    {
      name: 'shift_roles_policy_seed',
      description: 'Seed the absent role policy from the complete selected project catalogue as the fixed startup caller. Supply explicit null revision and retain requestId for exact replay.',
      inputSchema: {
        type: 'object', properties: {
          requestId: { type: 'string', minLength: 1, maxLength: 200 },
          expectedPolicyRevision: { type: 'null' },
        }, required: ['requestId', 'expectedPolicyRevision'], additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    {
      name: 'shift_roles_update',
      description: 'Replace one complete role definition as the fixed startup caller through native policy authority. Supply the current policy revision and retain the original requestId, role and optional ownerProof for exact receipt replay.',
      inputSchema: {
        type: 'object', properties: {
          requestId: { type: 'string', minLength: 1, maxLength: 200 },
          expectedPolicyRevision: { type: ['integer', 'null'], minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          role: { type: 'object', description: 'Complete native role definition, including its id and all intended fields.' },
        }, required: ['requestId', 'expectedPolicyRevision', 'role'], additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    {
      name: 'shift_roles_create',
      description: 'Upsert one complete role definition as the fixed startup caller holding policy authority. Supply the original policy revision and retain requestId for exact replay.',
      inputSchema: {
        type: 'object', properties: {
          requestId: { type: 'string', minLength: 1, maxLength: 200 },
          expectedPolicyRevision: { type: ['integer', 'null'], minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
          role: { type: 'object', description: 'Complete native role definition, including its id and all intended fields.' },
        }, required: ['requestId', 'expectedPolicyRevision', 'role'], additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    { ...ROLE_RETIRE_MCP_DEFINITION,
      description: 'Retire one role through native policy authority as the fixed caller. Supply the observed policy revision and retain the exact request for replay.' },
  ].map(definition => ({
    ...definition,
    inputSchema: {
      ...definition.inputSchema,
      properties: {
        ...definition.inputSchema.properties,
        ownerProof: { type: 'object', additionalProperties: true,
          description: 'Optional owner proof JSON object, at most 65536 canonical UTF-8 bytes. Passed unchanged to Store authorization; retain it for exact replay.' },
      },
    },
  }));
}
async function boundRolePolicyOperation(scope, caller, actor, action, request, rpcId, operationContext) {
  const fits = value => taskResultFits(textResult(value, value.ok === false), rpcId);
  let input, profile;
  try {
    requireValue(encodedBytes({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: request.params }) <= MCP_INPUT_BUFFER_BYTES,
      'ROLE_POLICY_INPUT_INVALID', 'The complete tool input exceeds its control-input budget.');
    input = normalizeRolePolicyOperation(action, request.params.arguments);
    const refusal = storedTextRefusal(input, actor.name);
    if (refusal) return textResult(refusal, true);
    // Scope and foundational profile validation stay active; only policy replay
    // may precede validation of today's optional catalogue/capability settings.
    profile = currentProfile(scope, false, 'task', 'roles', operationContext, true, true);
    const value = await runRolePolicyCaller(profile, input, actor, {
      operationContext, openStore: caller.taskStore, writerFactory: caller.taskDetailWriter, fits,
      afterResult: () => assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true }),
    });
    return textResult(value, value.ok === false);
  } catch (error) {
    return textResult(rolePolicyFailure(error, { profile, input }, fits), true);
  }
}

function buildReadOnlyServer(scope, env, inventoryReader = readTaskInventory, taskReader = readTaskSnapshot,
  caller = undefined, createOperationContext = createExecutionContext) {
  requireValue(typeof createOperationContext === 'function', 'RUN_CONTEXT_INVALID', MESSAGES.RUN_CONTEXT_INVALID);
  const observations = caller && scope.kind !== 'source-only' ? new AsyncLocalStorage() : null;
  const binding = observations ? callerBindings(caller, observations) : null;
  if (binding) for (const port of ['taskStore', 'taskDetailWriter', 'taskInspector', 'taskLaunch', 'taskLaunchIntent', 'gameCheckpointCreator']) {
    requireValue(typeof caller[port] === 'function', 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
  }
  if (binding) requireValue(typeof caller.usageExporter === 'function' &&
    typeof caller.usageImporter === 'function' && typeof caller.gameImageOutput === 'function',
    'RUN_CONTEXT_INVALID', MESSAGES.RUN_CONTEXT_INVALID);
  const gameAdapter = binding ? binding.gameAdapter : null;
  const deliveryObservations = caller && scope.kind !== 'source-only' ? new AsyncLocalStorage() : null;
  const deliveryAdapter = deliveryObservations ? callerDeliveryAdapter(caller, deliveryObservations, binding.actor) : null;
  const extensionTools = binding && process.env.SHIFT_EXTENSIONS === '1'
    ? createRequire(import.meta.url)('./workers/gateway.mjs').toolsForCaller() : [];
  const definitions = scope.kind === 'source-only'
    ? DEFINITIONS.filter(tool => SOURCE_ONLY_TOOLS.has(tool.name))
    : [...DEFINITIONS, ...(binding ? [...extensionTools, ...callerToolDefinitions(), ...taskOperationDefinitions(), TASK_START_TOOL, TASK_VERIFICATION_TOOL, ...rolePolicyToolDefinitions()] : []),
      ...(deliveryAdapter ? DELIVERY_MCP_DEFINITIONS : [])];
  const validators = new Map(definitions.map(tool => [tool.name, fromJsonSchema(tool.inputSchema)]));
  const server = new BoundedRequestServer(SERVER_INFO, { capabilities: { tools: {} } });

  server.setRequestHandler('tools/list', async (request, context) => {
    const cursor = request.params?.cursor;
    if (cursor !== undefined && !Array.from({ length: definitions.length + 1 }, (_, index) => String(index)).includes(cursor))
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid tool catalogue cursor.');
    const index = cursor === undefined ? 0 : Number(cursor);
    let result = { tools: [] };
    for (let end = index; end < definitions.length; end++) {
      const candidate = { tools: [...result.tools, definitions[end]],
        ...(end + 1 < definitions.length ? { nextCursor: String(end + 1) } : {}) };
      // The pinned modern catalogue codec adds cache fields and server metadata.
      // Measure that complete reply with the exact ID; legacy has less overhead.
      const modern = { ...candidate, resultType: 'complete', ttlMs: 0, cacheScope: 'private',
        _meta: { 'io.modelcontextprotocol/serverInfo': SERVER_INFO } };
      if (encodedBytes({ jsonrpc: '2.0', id: context.mcpReq.id, result: modern }) > MCP_INPUT_BUFFER_BYTES) break;
      result = candidate;
    }
    if (index < definitions.length && result.tools.length === 0)
      throw new ProtocolError(ProtocolErrorCode.InternalError, 'The tool catalogue exceeds its control-output budget.');
    return result;
  });

  server.setRequestHandler('tools/call', async (request, context) => {
    // One trusted context is shared by the admitted native writer or detail read.
    let operationContext;
    try {
      operationContext = createOperationContext();
      requireExecutionBudget(operationContext);
    } catch (error) {
      if (binding && Object.hasOwn(ROLE_POLICY_MCP_ACTIONS, request.params.name) &&
          isExecutionControlError(error)) {
        const fits = value => taskResultFits(textResult(value, value.ok === false), context.mcpReq.id);
        return textResult(rolePolicyFailure(error, { dispatched: false }, fits), true);
      }
      return safeToolError(error);
    }
    if (binding && extensionTools.some(t => t.name === request.params.name)) {
      try {
        const { invoke, requiresArtifactRoots } = await import('./workers/gateway.mjs');
        const group = request.params.name.split('_').at(-1);
        const profile = currentProfile(scope, false, 'task', 'task', operationContext,
          requiresArtifactRoots(group, request.params.arguments?.action));
        const result = await invoke(profile, binding.actor, group,
          request.params.arguments, v => taskResultFits(textResult(v), context.mcpReq.id), true, operationContext);
        return textResult(result, result.ok === false);
      } catch (error) { return safeToolError(error); }
    }
    if (binding && request.params.name === TASK_START_TOOL.name) {
      return boundTaskStart(scope, caller, binding.actor, request, context.mcpReq.id, operationContext);
    }
    if (binding && request.params.name === TASK_VERIFICATION_TOOL.name) {
      return boundTaskVerification(scope, caller, binding.actor, request, context.mcpReq.id, operationContext);
    }
    if (binding && request.params.name === 'shift_game_checkpoint_create') {
      return boundGameCheckpointCreate(scope, caller, binding.actor, request, context.mcpReq.id,
        operationContext, validators.get(request.params.name));
    }
    const policyAction = binding && Object.hasOwn(ROLE_POLICY_MCP_ACTIONS, request.params.name)
      ? ROLE_POLICY_MCP_ACTIONS[request.params.name] : undefined;
    const taskOperation = binding && (request.params.name === ROLE_JOIN_MCP_DEFINITION.name ||
      Object.values(TASK_OPERATION_REGISTRY).some(definition => definition.mcp.name === request.params.name));
    if (binding && (taskOperation || ['shift_outbox_send', 'shift_usage_export', 'shift_usage_import'].includes(request.params.name) || policyAction !== undefined)) {
      if (taskOperation)
        return boundTaskOperation(scope, caller, binding.actor, request, context.mcpReq.id, operationContext);
      if (policyAction !== undefined)
        return boundRolePolicyOperation(scope, caller, binding.actor, policyAction, request, context.mcpReq.id, operationContext);
      if (request.params.name === 'shift_usage_export')
        return boundUsageExport(scope, caller, binding.actor, request, context.mcpReq.id,
          operationContext, validators.get(request.params.name));
      if (request.params.name === 'shift_usage_import')
        return boundUsageImport(scope, caller, binding.actor, request, context.mcpReq.id,
          operationContext, validators.get(request.params.name));
      return boundOutboxSend(scope, binding.actor, request, context.mcpReq.id, operationContext);
    }
    if (binding && request.params.name === 'shift_game_image_output') {
      return boundGameImageOutput(scope, caller, binding.actor, request, context.mcpReq.id,
        operationContext, validators.get(request.params.name));
    }
    const deliveryOperation = deliveryAdapter && Object.hasOwn(DELIVERY_MCP_TOOLS, request.params.name)
      ? DELIVERY_MCP_TOOLS[request.params.name] : undefined;
    const deliveryDetails = deliveryAdapter && request.params.name === 'shift_delivery_details';
    if (deliveryOperation || deliveryDetails) {
      const observation = { apiEntered: false, providerCalled: false, moduleImportEntered: false,
        ...(deliveryOperation ? { operation: deliveryOperation,
          ...deliveryRecoveryFacts(deliveryOperation, request.params.arguments) } : {}) };
      const dispatch = async () => {
        try {
          const argumentsValue = request.params.arguments;
          requireValue(argumentsValue !== null && typeof argumentsValue === 'object' &&
            !Array.isArray(argumentsValue), 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
          const validator = validators.get(request.params.name);
          const parsed = await validator['~standard'].validate(argumentsValue);
          requireValue(!parsed.issues, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
          const profile = currentProfile(scope, false, 'task', 'delivery', operationContext);
          const result = deliveryDetails
            ? await deliveryAdapter.details(profile, argumentsValue, context.mcpReq.id)
            : await deliveryAdapter.execute(profile, deliveryOperation, argumentsValue, context.mcpReq.id);
          assertPostDispatchScope(scope, operationContext, observation);
          return result;
        } catch (error) {
          return deliveryBoundaryError(error, observation, Boolean(deliveryDetails));
        }
      };
      return deliveryObservations.run({ observation, operationContext }, dispatch);
    }
    const executeGame = gameAdapter && request.params.name === 'shift_game_execute';
    const gameDetails = gameAdapter && request.params.name === 'shift_game_details';
    if (executeGame || gameDetails) {
      const observation = { apiEntered: false, providerCalled: false };
      const dispatch = async () => {
        try {
          const argumentsValue = request.params.arguments;
          requireValue(argumentsValue !== null && typeof argumentsValue === 'object' &&
            !Array.isArray(argumentsValue), 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
          const validator = validators.get(request.params.name);
          const parsed = await validator['~standard'].validate(argumentsValue);
          requireValue(!parsed.issues, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
          if (executeGame) observation.operation = parsed.value.operation;
          const profile = currentProfile(scope, false, 'task', 'game', operationContext);
          // Preserve the adapter's own closed-copy admission even if a schema
          // implementation normalizes away an unrecognized authority field.
          const result = executeGame
            ? await gameAdapter.execute(profile, argumentsValue, context.mcpReq.id)
            : await gameAdapter.details(profile, argumentsValue, context.mcpReq.id);
          assertPostDispatchScope(scope, operationContext, observation);
          return result;
        } catch (error) {
          return gameBoundaryError(error, observation, Boolean(gameDetails));
        }
      };
      return observations.run({ observation, operationContext }, dispatch);
    }
    let census = false;
    try {
      census = request.params.name === 'shift_agents_census';
      const validator = validators.get(request.params.name);
      requireValue(validator !== undefined, 'MCP_TOOL_NOT_FOUND', MESSAGES.MCP_TOOL_NOT_FOUND);
      const inspection = request.params.name === 'shift_changes' ? readChanges
        : request.params.name === 'shift_blockers' ? readBlockers : null;
      const brief = request.params.name === 'shift_brief';
      const taskInventory = request.params.name === 'shift_tasks_list';
      const gameCapabilities = request.params.name === 'shift_game_capabilities';
      const taskMetadata = request.params.name === 'shift_tasks_show';
      const taskAcceptance = request.params.name === 'shift_tasks_acceptance';
      const taskText = request.params.name === 'shift_tasks_text';
      const taskDetails = request.params.name === 'shift_details_show';
      const requestMetadata = request.params.name === 'shift_requests_show';
      const historyMetadata = request.params.name === 'shift_history';
      const commandCheck = request.params.name === 'shift_command_check';
      const deploymentObservations = request.params.name === 'shift_deployments';
      const taskNext = request.params.name === 'shift_tasks_next';
      const outboxList = request.params.name === 'shift_outbox_list';
      const outboxShow = request.params.name === 'shift_outbox_show';
      let taskAcceptanceInput;
      let taskTextInput;
      let taskDetailsInput;
      let requestMetadataInput;
      let historyMetadataInput;
      let commandCheckInput;
      let deploymentObservationsInput;
      let taskNextInput;
      let outboxListInput;
      let outboxShowInput;
      if ((inspection || brief || taskInventory || census || gameCapabilities || taskMetadata || taskAcceptance || taskText || taskDetails || requestMetadata || historyMetadata || commandCheck || deploymentObservations || taskNext || outboxList || outboxShow) && request.params.arguments !== undefined) {
        requireValue(request.params.arguments !== null && typeof request.params.arguments === 'object' &&
          !Array.isArray(request.params.arguments), 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
      }
      const parsed = await validator['~standard'].validate(request.params.arguments ?? {});
      requireValue(!parsed.issues, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
      if (inspection) {
        const keys = inspectionSchema(inspection === readChanges).properties;
        requireValue(Object.keys(request.params.arguments ?? {}).every(k => Object.hasOwn(keys, k)),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        validateSelection(parsed.value, binding.actor);
      }
      if (taskDetails) {
        const original = request.params.arguments ?? {};
        const offset = Object.hasOwn(original, 'offset') ? original.offset : 0;
        requireValue(Object.keys(original).every(key => ['detail', 'offset'].includes(key)) &&
          typeof original.detail === 'string' &&
          /^details:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(original.detail) &&
          Number.isSafeInteger(offset) && offset >= 0, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        taskDetailsInput = { detail: original.detail, offset };
      }
      if (taskMetadata) {
        requireValue(typeof parsed.value.taskId === 'string' && parsed.value.taskId.trim().length > 0 &&
          parsed.value.taskId.length <= 200, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
      }
      if (taskAcceptance) {
        const original = request.params.arguments ?? {};
        requireValue(Object.keys(original).every(key => ['taskId', 'offset', 'snapshot'].includes(key)),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const taskId = original.taskId;
        const offset = Object.hasOwn(original, 'offset') ? original.offset : 0;
        requireValue(Object.hasOwn(original, 'taskId') && typeof taskId === 'string'
          && taskId.trim().length > 0 && taskId.length <= 200
          && Number.isSafeInteger(offset) && offset >= 0,
        'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        taskAcceptanceInput = { taskId, offset };
        if (Object.hasOwn(original, 'snapshot')) {
          const snapshot = original.snapshot;
          requireValue(typeof snapshot === 'string' && snapshot.length === 64 && /^[0-9a-f]{64}$/.test(snapshot),
            'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
          taskAcceptanceInput.snapshot = snapshot;
        }
        requireValue(offset === 0 || Object.hasOwn(taskAcceptanceInput, 'snapshot'),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
      }
      if (taskText) {
        const original = request.params.arguments ?? {};
        requireValue(Object.keys(original).every(key => ['taskId', 'offset', 'snapshot'].includes(key)),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const taskId = original.taskId;
        const offset = Object.hasOwn(original, 'offset') ? original.offset : 0;
        requireValue(Object.hasOwn(original, 'taskId') && typeof taskId === 'string'
          && taskId.trim().length > 0 && taskId.length <= 200
          && Number.isSafeInteger(offset) && offset >= 0,
        'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        taskTextInput = { taskId, offset };
        if (Object.hasOwn(original, 'snapshot')) {
          const snapshot = original.snapshot;
          requireValue(typeof snapshot === 'string' && snapshot.length === 64 && /^[0-9a-f]{64}$/.test(snapshot),
            'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
          taskTextInput.snapshot = snapshot;
        }
        requireValue(offset === 0 || Object.hasOwn(taskTextInput, 'snapshot'),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
      }
      if (requestMetadata) {
        const original = request.params.arguments;
        requireValue(Object.keys(original).length === 1 && Object.hasOwn(original, 'requestId'),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const id = original.requestId;
        requireValue(typeof id === 'string' && id.trim().length > 0 && id.length <= 200,
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        requestMetadataInput = { requestId: id };
      }
      if (historyMetadata) {
        const original = request.params.arguments ?? {};
        requireValue(Object.keys(original).every(key => ['taskId', 'afterSeq', 'limit'].includes(key)),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const hasTaskId = Object.hasOwn(original, 'taskId');
        const taskId = hasTaskId ? original.taskId : null;
        requireValue(!hasTaskId || (typeof taskId === 'string' && taskId.trim().length > 0 &&
          taskId.length <= 200), 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const afterSeq = Object.hasOwn(original, 'afterSeq') ? original.afterSeq : 0;
        const limit = Object.hasOwn(original, 'limit') ? original.limit : 20;
        requireValue(Number.isSafeInteger(afterSeq) && afterSeq >= 0 &&
          Number.isInteger(limit) && limit >= 1 && limit <= 1000,
        'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        historyMetadataInput = { taskId, afterSeq, limit };
      }
      if (commandCheck) {
        const original = request.params.arguments ?? {};
        requireValue(Object.hasOwn(original, 'commandRef') &&
          Object.keys(original).every(key => ['commandRef', 'resourceId'].includes(key)),
        'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const commandRef = original.commandRef;
        const hasResource = Object.hasOwn(original, 'resourceId');
        const resourceId = hasResource ? original.resourceId : undefined;
        try {
          relativeRef(commandRef, 'commandRef');
          if (hasResource) checkId(resourceId, 'resourceId');
        } catch {
          fail('MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        }
        commandCheckInput = { commandRef, ...(hasResource ? { resourceId } : {}) };
      }
      if (deploymentObservations) {
        const original = request.params.arguments ?? {};
        requireValue(Object.hasOwn(original, 'view') &&
          Object.keys(original).every(key => ['view', 'deploymentId'].includes(key)),
        'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const view = original.view;
        const hasId = Object.hasOwn(original, 'deploymentId');
        const deploymentId = hasId ? original.deploymentId : undefined;
        requireValue(['list', 'show', 'verify', 'compare'].includes(view) &&
          (view === 'list' ? !hasId : hasId && typeof deploymentId === 'string' &&
            /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}$/.test(deploymentId)),
        'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        deploymentObservationsInput = { view, ...(hasId ? { deploymentId } : {}) };
      }
      if (taskNext) {
        const original = request.params.arguments ?? {};
        requireValue(Object.keys(original).every(key => ['role', 'resource', 'skip'].includes(key)),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        taskNextInput = {};
        for (const key of ['role', 'resource', 'skip']) {
          if (!Object.hasOwn(original, key)) continue;
          const value = original[key];
          requireValue(typeof value === 'string' && value.trim().length > 0 && value.length <= 200,
            'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
          taskNextInput[key] = value;
        }
      }
      if (outboxList) {
        const original = request.params.arguments ?? {};
        requireValue(Object.keys(original).every(key => ['after', 'limit'].includes(key)),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const after = Object.hasOwn(original, 'after') ? original.after : null;
        const limit = Object.hasOwn(original, 'limit') ? original.limit : 20;
        requireValue((after === null || (typeof after === 'string' && OUTBOX_MESSAGE_ID.test(after))) &&
          Number.isSafeInteger(limit) && limit >= 1 && limit <= 100,
        'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        outboxListInput = { after, limit };
      }
      if (outboxShow) {
        const original = request.params.arguments ?? {};
        requireValue(Object.keys(original).every(key => ['messageId', 'offset', 'snapshot', 'sha256'].includes(key)),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        const messageId = original.messageId;
        const offset = Object.hasOwn(original, 'offset') ? original.offset : 0;
        requireValue(Object.hasOwn(original, 'messageId') && typeof messageId === 'string' &&
          OUTBOX_MESSAGE_ID.test(messageId) && Number.isSafeInteger(offset) && offset >= 0,
        'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
        outboxShowInput = { messageId, offset };
        for (const key of ['snapshot', 'sha256']) {
          if (!Object.hasOwn(original, key)) continue;
          const value = original[key];
          requireValue(typeof value === 'string' && OUTBOX_SHA256.test(value),
            'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
          outboxShowInput[key] = value;
        }
        requireValue(offset === 0 || Object.hasOwn(outboxShowInput, 'snapshot'),
          'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
      }
      if (taskInventory) {
        normalizeInventoryFilter(parsed.value);
        requireValue((parsed.value.offset ?? 0) === 0 || parsed.value.snapshotId !== undefined,
          'INVENTORY_SNAPSHOT_REQUIRED', MESSAGES.INVENTORY_SNAPSHOT_REQUIRED);
      }
      if (gameCapabilities) {
        const page = parsed.value.view === 'page';
        requireValue(page || ['offset', 'snapshot', 'limitBytes']
          .every(key => !Object.hasOwn(parsed.value, key)),
        'GAME_CAPABILITIES_PAGE_INVALID', MESSAGES.GAME_CAPABILITIES_PAGE_INVALID);
        requireValue(!page || (parsed.value.offset ?? 0) === 0 || parsed.value.snapshot !== undefined,
          'GAME_CAPABILITIES_SNAPSHOT_REQUIRED', MESSAGES.GAME_CAPABILITIES_SNAPSHOT_REQUIRED);
      }
      if (census) {
        const view = parsed.value.view ?? 'summary';
        requireValue(view === 'page' || ['section', 'offset', 'snapshot', 'limitBytes']
          .every(key => !Object.hasOwn(parsed.value, key)),
        'CENSUS_PAGE_INVALID', CENSUS_MESSAGES.CENSUS_PAGE_INVALID);
        requireValue(view !== 'page' || (parsed.value.offset ?? 0) === 0 || parsed.value.snapshot !== undefined,
          'CENSUS_SNAPSHOT_REQUIRED', CENSUS_MESSAGES.CENSUS_SNAPSHOT_REQUIRED);
      }
      if (request.params.name === 'shift_roles_show') {
        const view = parsed.value.view ?? 'summary';
        requireValue(view === 'holders' || parsed.value.limit === undefined,
          'ROLES_INPUT_INVALID', MESSAGES.ROLES_INPUT_INVALID);
        requireValue(view !== 'summary' || (parsed.value.offset ?? 0) === 0,
          'ROLES_INPUT_INVALID', MESSAGES.ROLES_INPUT_INVALID);
      }
      if (request.params.name === 'shift_roles_next') {
        requireValue(parsed.value.includeExpired !== true || parsed.value.actor !== undefined,
          'ROLES_INPUT_INVALID', MESSAGES.ROLES_INPUT_INVALID);
      }
      const diagnostic = request.params.name === 'shift_doctor';
      const capability = diagnostic ? 'doctor' : taskDetails ? 'artifacts' : outboxList || outboxShow ? 'outbox'
        : census ? 'census' : gameCapabilities ? 'game' : commandCheck ? 'command'
          : deploymentObservations ? 'deployment' : request.params.name.startsWith('shift_usage_') ? 'usage'
            : request.params.name.startsWith('shift_roles_') ? 'roles'
              : inspection || brief || taskInventory || taskMetadata || taskAcceptance || taskText || requestMetadata || historyMetadata || taskNext ? 'task' : 'source';
      const profile = currentProfile(scope, diagnostic, capability === 'source' ? 'source' : 'task', capability,
        operationContext);
      const pickup = taskNext && binding ? nextPickup(profile, binding.actor) : undefined;
      let result, commandCheckCompleted = false;
      if (diagnostic) result = requireBudget(textResult(inspectProject(profile, { operationContext })));
      else if (inspection) {
        const accepts = value => taskResultFits(textResult(value), context.mcpReq.id);
        result = textResult(inspection(profile, parsed.value, binding.actor, operationContext, accepts));
      }
      else if (brief) {
        const accepts = value => taskResultFits(textResult(value), context.mcpReq.id);
        result = textResult(readBrief(profile, parsed.value, binding.actor, operationContext, accepts));
        requireValue(taskResultFits(result, context.mcpReq.id), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
      }
      else if (taskInventory)
        result = await taskInventoryResult(profile, parsed.value, inventoryReader, context.mcpReq.id);
      else if (taskMetadata)
        result = await taskMetadataResult(profile, parsed.value, taskReader, context.mcpReq.id, operationContext, binding?.actor);
      else if (taskAcceptance)
        result = await taskAcceptanceResult(profile, taskAcceptanceInput, taskReader, context.mcpReq.id);
      else if (taskText)
        result = await taskTextResult(profile, taskTextInput, taskReader, context.mcpReq.id);
      else if (taskDetails) {
        let page, present = textResult;
        try {
          page = readDetailPage(profile, taskDetailsInput.detail, {
            // Read a bounded candidate once. Repackage against the real RPC
            // envelope below, including escapes and the caller's request ID.
            offset: taskDetailsInput.offset, operationContext, maxOutputBytes: MAX_OUTPUT_BYTES,
          });
        } catch (error) {
          // Only this native reader's completed page can accompany its close failure.
          // Project the fixed page fields; never forward arbitrary error.result data.
          const observed = error instanceof Error
            ? Object.getOwnPropertyDescriptor(error, 'result')?.value : undefined;
          const count = typeof observed?.chunk === 'string' && observed.chunk.length <= MAX_OUTPUT_BYTES
            ? Buffer.byteLength(observed.chunk, 'utf8') : -1;
          const offset = taskDetailsInput.offset, end = offset + count;
          if (observed?.ok !== true || observed.kind !== 'detail-page' ||
              observed.detail !== taskDetailsInput.detail || observed.offset !== offset ||
              !Number.isSafeInteger(observed.totalBytes) || observed.totalBytes < end ||
              count < 0 || count > MAX_OUTPUT_BYTES || (count === 0 && offset !== observed.totalBytes) ||
              observed.nextOffset !== (end < observed.totalBytes ? end : null)) throw error;
          page = { ok: true, kind: 'detail-page', detail: taskDetailsInput.detail, offset,
            nextOffset: observed.nextOffset, totalBytes: observed.totalBytes, chunk: observed.chunk };
          const failure = JSON.parse(safeToolError(error).content[0].text);
          present = result => textResult({
            ...failure, error: { ...failure.error, phase: 'close' }, result,
          }, true);
        }
        result = repackageTextPage(page, context.mcpReq.id, present);
      }
      else if (requestMetadata)
        result = requestMetadataResult(profile, requestMetadataInput, context.mcpReq.id);
      else if (historyMetadata)
        result = historyMetadataResult(profile, historyMetadataInput, context.mcpReq.id);
      else if (commandCheck) {
        result = commandCheckResult(profile, commandCheckInput, context.mcpReq.id, { operationContext });
        commandCheckCompleted = result.isError !== true;
      }
      else if (deploymentObservations)
        result = deploymentObservationResult(profile, deploymentObservationsInput, context.mcpReq.id, { operationContext });
      else if (taskNext)
        result = taskNextResult(profile, taskNextInput, context.mcpReq.id, binding?.actor, pickup);
      else if (outboxList)
        result = outboxListResult(profile, outboxListInput, binding.actor, context.mcpReq.id, operationContext);
      else if (outboxShow)
        result = outboxShowResult(profile, outboxShowInput, binding.actor, context.mcpReq.id, operationContext);
      else if (census) result = agentCensusResult(profile, parsed.value, context.mcpReq.id, { operationContext });
      else if (gameCapabilities)
        result = await gameCapabilitiesResult(profile, parsed.value, context.mcpReq.id, { operationContext });
      else if (request.params.name === 'shift_source_read')
        result = repackageTextPage(readSourcePage(profile, parsed.value, { operationContext }), context.mcpReq.id);
      else if (request.params.name === 'shift_source_list')
        result = repackageSourceList(listSourcePage(profile, parsed.value, { operationContext }), context.mcpReq.id);
      else if (request.params.name === 'shift_source_find')
        result = repackageSourceFind(findSourcePage(profile, parsed.value, { operationContext }), context.mcpReq.id);
      else if (request.params.name === 'shift_source_paths')
        result = repackageSourceList(findSourcePathsPage(profile, parsed.value, { operationContext }), context.mcpReq.id);
      else if (request.params.name.startsWith('shift_usage_'))
        result = usageToolResult(profile, request.params.name, parsed.value, operationContext, context.mcpReq.id);
      else if (['shift_roles_list', 'shift_roles_show', 'shift_roles_next'].includes(request.params.name)) {
        const data = readRoles(profile, parsed.value, request.params.name === 'shift_roles_next',
          request.params.name === 'shift_roles_list');
        if (data.configured === false)
          result = requireBudget(textResult({ ok: true, view: 'list', ...data,
            total: 0, items: [], shown: 0, omitted: 0, nextOffset: null }));
        else if (request.params.name === 'shift_roles_list')
          result = roleItems(data, parsed.value, 'list', data.rows.map(roleSummary), context.mcpReq.id);
        else if (request.params.name === 'shift_roles_show') result = roleShow(data, parsed.value, context.mcpReq.id);
        else result = pickupWire(profile, binding?.actor, roleNext(data, parsed.value, context.mcpReq.id), v => taskResultFits(v, context.mcpReq.id));
        requireValue(taskResultFits(result, context.mcpReq.id), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
      }
      else fail('MCP_TOOL_NOT_FOUND', MESSAGES.MCP_TOOL_NOT_FOUND);
      if (taskDetails)
        assertPostDispatchScope(scope, operationContext, { detailResultReceived: true });
      else if (census || ['shift_source_read', 'shift_source_list', 'shift_source_find', 'shift_source_paths'].includes(request.params.name)) {
        requireValue(taskResultFits(result, context.mcpReq.id), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
        assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true });
      }
      else if (commandCheckCompleted)
        assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true });
      else assertScope(scope, operationContext);
      if (pickup) return pickup.present(result, v => taskResultFits(v, context.mcpReq.id));
      if (binding && (taskMetadata || brief || inspection))
        return pickupWire(profile, binding.actor, result, v => taskResultFits(v, context.mcpReq.id), true);
      return result;
    } catch (error) {
      if (request.params.name === 'shift_game_capabilities' && error instanceof ShiftError &&
        error.code === 'GAME_PROFILE_MISSING') return gameCapabilitiesError(error);
      return census ? censusToolError(error) : safeToolError(error);
    }
  });
  return server;
}

const INITIALIZATION_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}(?![\\s\\S])';
const INITIALIZATION_ID = new RegExp(INITIALIZATION_ID_PATTERN);
const INITIALIZATION_MESSAGES = {
  INVALID_PROJECT_ID: 'Use the native project ID format: 1 to 96 ASCII letters, digits, dot, underscore, colon or dash.',
  ARTIFACT_ROOTS_INVALID: 'The selected artifact root must be an existing directory.',
  PROJECT_ALREADY_INITIALIZED: 'The selected project namespace already exists. Inspect it; initialization will not replace it.',
  PROJECT_NOT_DIRECTORY: 'The launch-selected project must be an existing directory.',
  SOURCE_ONLY_INIT_INPUT_INVALID: 'Source-only initialization accepts only an optional project ID.',
  SOURCE_ONLY_INIT_CHANGED: 'The newly published source-only profile changed. Preserve it for reconciliation.',
  PROFILE_INITIALIZED_WITH_WARNING: 'The profile was published, but later cleanup needs reconciliation.',
  PROFILE_POST_PUBLICATION_FAILED: 'The profile was published before a later phase failed.',
  STORE_CLOSE_FAILED: 'The storage initialized, but its connection did not close cleanly.',
  BACKEND_ERROR: 'The coordination storage did not return a usable result.',
  MCP_INITIALIZATION_RESULT_INVALID: 'Initialization did not return its complete native result.',
  MCP_INITIALIZATION_FAILED: 'Initialization did not return a usable result. Inspect the same selected directory.',
};
function initializationDefinition(mode) {
  return {
    name: mode === 'source-only' ? 'shift_init_source_only' : 'shift_init',
    description: mode === 'source-only'
      ? 'Explicitly initialize the launch-selected directory as a source-only project. Existing namespaces are refused. Restart normally to use the project.'
      : 'Explicitly initialize the launch-selected directory and its native SQLite task authority. Existing profiles are refused. Restart normally to use the project.',
    inputSchema: {
      type: 'object', properties: {
        id: { type: 'string', pattern: INITIALIZATION_ID_PATTERN },
        ...(mode === 'source-only' ? {} : {
          team: { type: 'string', enum: ['standard'], description: 'Optional six-role catalogue. Lets live reviewer holders review work held by others.' },
          artifactRoot: { type: 'string' }, runnerModule: { type: 'string', pattern: '\\S' },
        }),
      }, additionalProperties: false,
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  };
}
function captureInitializationScope(projectPath, initializationMode) {
  requireValue(['task', 'source-only'].includes(initializationMode), 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
  requireValue(typeof projectPath === 'string' && projectPath.trim().length > 0 &&
    !projectPath.includes('\0') && Buffer.byteLength(projectPath, 'utf8') <= 4096,
  'MCP_PROJECT_REQUIRED', MESSAGES.MCP_PROJECT_REQUIRED);
  const operationContext = createExecutionContext();
  try {
    requireExecutionBudget(operationContext);
    const root = fs.realpathSync.native(path.resolve(projectPath));
    requireExecutionBudget(operationContext);
    const scope = { root, chain: directoryChain(root, operationContext), initializationMode };
    assertScope(scope, operationContext);
    return scope;
  } catch (error) {
    if (isExecutionControlError(error) ||
        (error instanceof ShiftError && error.code === 'MCP_PROJECT_CHANGED')) throw error;
    fail('MCP_PROJECT_UNAVAILABLE', MESSAGES.MCP_PROJECT_UNAVAILABLE);
  }
}
function initializationFacts(outcome) {
  const value = outcome?.initialization;
  if (value?.profile !== 'published' || !['not-started', 'unconfirmed', 'initialized'].includes(value.storage))
    return {};
  const projectId = outcome.profile?.projectId ?? outcome.error?.result?.projectId;
  return {
    initialization: { profile: 'published', storage: value.storage },
    profile: '.nomera-shift/profile.json',
    ...(typeof projectId === 'string' && INITIALIZATION_ID.test(projectId) ? { projectId } : {}),
  };
}
function buildInitializationServer(scope, projectInitializer, createOperationContext) {
  requireValue(typeof projectInitializer === 'function' && typeof createOperationContext === 'function',
    'RUN_CONTEXT_INVALID', MESSAGES.RUN_CONTEXT_INVALID);
  const definition = initializationDefinition(scope.initializationMode);
  const validator = fromJsonSchema(definition.inputSchema);
  const server = new BoundedRequestServer(SERVER_INFO, { capabilities: { tools: {} } });
  server.setRequestHandler('tools/list', async request => {
    const cursor = request.params?.cursor;
    if (cursor !== undefined && cursor !== '0' && cursor !== '1')
      throw new ProtocolError(ProtocolErrorCode.InvalidParams, 'Invalid tool catalogue cursor.');
    return { tools: cursor === '1' ? [] : [definition] };
  });
  server.setRequestHandler('tools/call', async (request, context) => {
    let outcome, initializationStarted = false;
    const rpcId = context.mcpReq.id;
    try {
      const operationContext = createOperationContext();
      requireExecutionBudget(operationContext);
      requireValue(request.params.name === definition.name, 'MCP_TOOL_NOT_FOUND', MESSAGES.MCP_TOOL_NOT_FOUND);
      const original = request.params.arguments === undefined ? {} : request.params.arguments;
      const fields = Object.keys(definition.inputSchema.properties);
      requireValue(original !== null && typeof original === 'object' && !Array.isArray(original) &&
        Object.keys(original).every(key => fields.includes(key)) &&
        encodedBytes({ jsonrpc: '2.0', id: rpcId, method: 'tools/call', params: request.params }) <= MCP_INPUT_BUFFER_BYTES,
      'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
      const parsed = await validator['~standard'].validate(original);
      requireValue(!parsed.issues, 'MCP_INPUT_INVALID', MESSAGES.MCP_INPUT_INVALID);
      assertScope(scope, operationContext);
      initializationStarted = true;
      outcome = await projectInitializer(scope.root, {
        ...(original.id === undefined ? {} : { id: original.id }),
        ...(original.artifactRoot === undefined ? {} : { artifactRoots: [original.artifactRoot] }),
        ...(original.runnerModule === undefined ? {} : { runnerModule: original.runnerModule }),
        ...(original.team === undefined ? {} : { team: original.team }),
      }, { sourceOnly: scope.initializationMode === 'source-only', operationContext });
      requireValue(outcome?.ok === true || outcome?.ok === false,
        'MCP_INITIALIZATION_RESULT_INVALID', INITIALIZATION_MESSAGES.MCP_INITIALIZATION_RESULT_INVALID);
      if (!outcome.ok) throw outcome.error;
      requireValue(outcome.value?.ok === true && typeof outcome.value.projectId === 'string' &&
        INITIALIZATION_ID.test(outcome.value.projectId) &&
        samePath(outcome.profile?.root ?? '', scope.root) && outcome.value.profile === '.nomera-shift/profile.json',
      'MCP_INITIALIZATION_RESULT_INVALID', INITIALIZATION_MESSAGES.MCP_INITIALIZATION_RESULT_INVALID);
      assertPostDispatchScope(scope, operationContext, { dispatchResultReceived: true });
      const result = textResult(outcome.value);
      requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
      return result;
    } catch (error) {
      const known = (error instanceof ShiftError || error instanceof StoreError) &&
        (Object.hasOwn(INITIALIZATION_MESSAGES, error.code) || Object.hasOwn(MESSAGES, error.code));
      const code = known ? error.code : 'MCP_INITIALIZATION_FAILED';
      const result = textResult({
        ok: false, ...initializationFacts(outcome), initializationStarted, retryOperation: false,
        error: { code, message: INITIALIZATION_MESSAGES[code] ?? MESSAGES[code] },
      }, true);
      requireValue(taskResultFits(result, rpcId), 'MCP_OUTPUT_TOO_LARGE', MESSAGES.MCP_OUTPUT_TOO_LARGE);
      return result;
    }
  });
  return server;
}

// Explicit bootstrap never loads an existing profile or changes the ordinary
// project tool catalogue. A successful init still needs a normal server restart.
export function createInitializationServer({ projectPath, initializationMode,
  projectInitializer = initializeProjectState, createOperationContext = createExecutionContext } = {}) {
  return buildInitializationServer(captureInitializationScope(projectPath, initializationMode),
    projectInitializer, createOperationContext);
}
export function startInitializationStdio({ projectPath, initializationMode,
  projectInitializer = initializeProjectState, createOperationContext = createExecutionContext } = {}) {
  const scope = captureInitializationScope(projectPath, initializationMode);
  const transport = new StdioServerTransport(process.stdin, process.stdout, {
    maxBufferSize: MCP_INPUT_BUFFER_BYTES,
  });
  return serveStdio(() => buildInitializationServer(scope, projectInitializer, createOperationContext), {
    transport,
    onerror: () => {
      process.stderr.write(JSON.stringify({
        ok: false, error: { code: 'MCP_TRANSPORT_ERROR', message: 'The MCP transport reported an error.' },
      }) + '\n');
    },
  });
}

export function createReadOnlyServer({ projectPath, env = process.env, inventoryReader = readTaskInventory,
  taskReader = readTaskSnapshot, createOperationContext = createExecutionContext } = {}) {
  return buildReadOnlyServer(captureScope(projectPath), env, inventoryReader, taskReader,
    undefined, createOperationContext);
}

// No HTTP listener, discovery, detail writer, source cache, or task mutation.
// Task and role views inspect the existing task authority through its read-only helper;
// doctor/source calls do not resolve or execute it. The launch-selected project
// remains fixed and no client-supplied identity creates authority.
// Game capabilities import the pinned trusted provider and call describe only.
// Provider code is not sandboxed; this is not a universal no-side-effects promise.
export function startReadOnlyStdio({ projectPath, env = process.env,
  createOperationContext = createExecutionContext } = {}) {
  const scope = captureScope(projectPath);
  const transport = new StdioServerTransport(process.stdin, process.stdout, {
    maxBufferSize: MCP_INPUT_BUFFER_BYTES,
  });
  return serveStdio(() => buildReadOnlyServer(scope, env, undefined, undefined, undefined, createOperationContext), {
    transport,
    onerror: () => {
      process.stderr.write(JSON.stringify({
        ok: false, error: { code: 'MCP_TRANSPORT_ERROR', message: 'The MCP transport reported an error.' },
      }) + '\n');
    },
  });
}


// Optional caller mode keeps the existing project scope and metadata catalogue.
// These dependencies are trusted launch options, never tool-call arguments.
export function createCallerBoundServer({ projectPath, env = process.env,
  inventoryReader = readTaskInventory, taskReader = readTaskSnapshot, actor,
  taskStore = openStore, taskDetailWriter = detailWriter, taskInspector = inspectRun, taskLaunch = launchTask,
  taskLaunchIntent = buildLaunchOwnerIntent,
  gameCommand = runGameCommand, gameDetailWriter = detailWriter, gameDetailReader = readDetailPage,
  gameImageOutput = runGameImageOutput,
  gameCheckpointCreator = createGameTestCheckpoint,
  deliveryCommand = runDeliveryCommand, deliveryDetailWriter = detailWriter, deliveryDetailReader = readDetailPage,
  usageExporter = createUsageExport, usageImporter = createUsageImport,
  createOperationContext = createExecutionContext } = {}) {
  return buildReadOnlyServer(captureScope(projectPath), env, inventoryReader, taskReader,
    { actor, taskStore, taskDetailWriter, taskInspector, taskLaunch, taskLaunchIntent, gameCommand, gameDetailWriter, gameDetailReader, gameImageOutput,
      deliveryCommand, deliveryDetailWriter, deliveryDetailReader, usageExporter, usageImporter, gameCheckpointCreator }, createOperationContext);
}

// Construct the caller-bound instance before opening stdio. Closing the SDK
// transport does not stop, cancel or release any native Game operation.
export function startCallerBoundStdio({ projectPath, env = process.env,
  inventoryReader = readTaskInventory, taskReader = readTaskSnapshot, actor,
  taskStore = openStore, taskDetailWriter = detailWriter, taskInspector = inspectRun, taskLaunch = launchTask,
  taskLaunchIntent = buildLaunchOwnerIntent,
  gameCommand = runGameCommand, gameDetailWriter = detailWriter, gameDetailReader = readDetailPage,
  gameImageOutput = runGameImageOutput,
  gameCheckpointCreator = createGameTestCheckpoint,
  deliveryCommand = runDeliveryCommand, deliveryDetailWriter = detailWriter, deliveryDetailReader = readDetailPage,
  usageExporter = createUsageExport, usageImporter = createUsageImport,
  createOperationContext = createExecutionContext } = {}) {
  const server = createCallerBoundServer({ projectPath, env, inventoryReader, taskReader, actor,
    taskStore, taskDetailWriter, taskInspector, taskLaunch, taskLaunchIntent, gameCommand, gameDetailWriter, gameDetailReader, gameImageOutput,
    deliveryCommand, deliveryDetailWriter, deliveryDetailReader, usageExporter, usageImporter, gameCheckpointCreator, createOperationContext });
  const transport = new StdioServerTransport(process.stdin, process.stdout, {
    maxBufferSize: MCP_INPUT_BUFFER_BYTES,
  });
  return serveStdio(() => server, {
    transport,
    onerror: () => {
      process.stderr.write(JSON.stringify({
        ok: false, error: { code: 'MCP_TRANSPORT_ERROR', message: 'The MCP transport reported an error.' },
      }) + '\n');
    },
  });
}
