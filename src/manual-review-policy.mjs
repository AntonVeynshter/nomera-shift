import { isAbsolute } from 'node:path';
import { reviewSettings } from './workers/review-authority.mjs';
export { reviewSettings };
import { requireValue } from './errors.mjs';
import { isRoleId, assignmentState } from './roles.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const validUuid = value => typeof value === 'string' && value.length === 36 && UUID.test(value);

// This allowlist is scoped project authorization inside the trusted local client.
// Session attribution is not separate authentication and grants no other action.
export function normalizeManualReviewerSessionIds(raw) {
  if (raw === undefined) return [];
  requireValue(Array.isArray(raw) && raw.length <= 256 && raw.every(validUuid),
    'INVALID_MANUAL_REVIEW_POLICY',
    'acceptance.manualReviewerSessionIds must be an array of at most 256 session UUID strings.');
  const ids = raw.map(value => value.toLowerCase());
  requireValue(new Set(ids).size === ids.length, 'INVALID_MANUAL_REVIEW_POLICY',
    'Manual reviewer session UUIDs must be unique after case normalization.');
  return ids;
}

// An explicit role policy replaces the historical UUID grants. Omission
// preserves legacy projects. Neither the actor name nor actor.role is proof.
export function manualReviewerRoles(raw) {
  if (raw === undefined) return undefined;
  requireValue(Array.isArray(raw) && raw.length <= 256 && Array.from(raw).every(isRoleId)
    && new Set(raw).size === raw.length, 'INVALID_MANUAL_REVIEW_POLICY',
  'acceptance.manualReviewerRoleIds requires at most 256 distinct role IDs.');
  return [...raw];
}

export function liveReviewerSeat(task, role, now) {
  if (!role || role.id !== task.role || (role.scope === 'resource' && role.resource !== task.resource)
    || !['in_progress', 'open', 'waiting'].includes(task.state) || task.blocker
    || task.assignment?.preparation === true || !Number.isSafeInteger(task.assignmentGeneration)
    || task.assignmentGeneration < 1 || task.assignment?.generation !== task.assignmentGeneration
    || typeof task.assignment.id !== 'string' || !task.assignment.id.trim() || task.assignment.id.length > 200) return null;
  const lease = assignmentState(task, now);
  return lease.state === 'live' ? lease : null;
}

export function isManualReviewer(profile, sessionUuid, seat) {
  if (!validUuid(sessionUuid)) return false;
  try {
    if (reviewSettings(profile?.acceptance).includes(sessionUuid.toLowerCase())) return false;
    const roles = manualReviewerRoles(profile?.acceptance?.manualReviewerRoleIds);
    if (roles) return roles.includes(seat?.role) && seat.sessionUuid === sessionUuid.toLowerCase();
    return normalizeManualReviewerSessionIds(profile?.acceptance?.manualReviewerSessionIds)
      .includes(sessionUuid.toLowerCase());
  } catch {
    // Low-level callers may supply a profile without the ordinary loader.
    // Malformed or absent policy can never become an implicit review grant.
    return false;
  }
}

export function isManualCriterion(value) {
  return typeof value === 'string' ||
    (value !== null && typeof value === 'object' && !Array.isArray(value) && value.type === 'manual');
}

// Optional task-local separation and subject pins. These constrain an already
// admitted reviewer; they never grant review authority or rewrite agreed bytes.
export function independentReviewPolicy(criterion) {
  const value = criterion && typeof criterion === 'object' ? criterion.independentReview : undefined;
  if (value === undefined) return null;
  const record = item => item !== null && typeof item === 'object' && !Array.isArray(item);
  const exactKeys = (item, keys) => record(item) && Object.keys(item).length === keys.length &&
    keys.every(key => Object.hasOwn(item, key));
  requireValue(exactKeys(value, ['authors', 'subject']) &&
    Array.isArray(value.authors) && value.authors.length > 0 && value.authors.length <= 256 &&
    value.authors.every(validUuid),
  'INVALID_INDEPENDENT_REVIEW', 'independentReview requires 1–256 author session UUIDs and one subject.');
  const authors = value.authors.map(id => id.toLowerCase());
  requireValue(new Set(authors).size === authors.length,
    'INVALID_INDEPENDENT_REVIEW', 'Subject authors must be distinct after case normalization.');
  const subject = value.subject;
  const boundedText = (text, max) => typeof text === 'string' && text.trim().length > 0 &&
    text.length <= max && !text.includes('\0');
  requireValue(exactKeys(subject, ['ref', 'sha256', 'revision']) &&
    boundedText(subject.ref, 10000) && boundedText(subject.revision, 200) &&
    typeof subject.sha256 === 'string' && /^[a-f0-9]{64}$/.test(subject.sha256),
  'INVALID_INDEPENDENT_REVIEW', 'The review subject requires a local ref, lowercase SHA-256 and exact declared revision.');
  return { authors, subject: { ...subject } };
}

export function assertIndependentReviewer(criterion, sessionUuid) {
  const policy = independentReviewPolicy(criterion);
  if (policy) {
    requireValue(validUuid(sessionUuid), 'INVALID_REVIEWER_ID', 'A reviewer session UUID is required.');
    requireValue(!policy.authors.includes(sessionUuid.toLowerCase()),
      'REVIEW_AUTHOR_CONFLICT', 'A recorded subject author cannot technically review that subject.');
  }
  return policy;
}

export function pinIndependentReviewSubject(criterion, value) {
  const policy = independentReviewPolicy(criterion);
  if (!policy) return undefined;
  const expected = policy.subject;
  requireValue(value && typeof value === 'object' && !Array.isArray(value) &&
    value.ref === expected.ref && value.sha256 === expected.sha256 &&
    value.revision === expected.revision && typeof value.realPath === 'string' &&
    isAbsolute(value.realPath) && Number.isSafeInteger(value.bytes) && value.bytes >= 0,
  'REVIEW_SUBJECT_MISMATCH', 'The trusted review must pin the exact declared subject and revision.');
  return { ref: value.ref, revision: value.revision, realPath: value.realPath,
    sha256: value.sha256, bytes: value.bytes };
}

// Validate the supported manual shape without rewriting the agreed text.
export function assertManualCriterion(criterion) {
  const description = typeof criterion === 'string' ? criterion
    : isManualCriterion(criterion) ? criterion.description : null;
  requireValue(typeof description === 'string' && description.trim().length > 0,
    'INVALID_MANUAL_CRITERION',
    'A manual criterion must contain nonblank text, or type manual with a nonblank string description.');
  independentReviewPolicy(criterion);
  return criterion;
}
