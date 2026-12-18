// Imported cards remain readable for repair. Never turn malformed input
// into an empty (therefore satisfied) prerequisite list.
function validId(id) {
  return typeof id === 'string' && id.trim().length > 0 && id.length <= 200;
}

export function dependencyIds(value) {
  if (!Array.isArray(value) || !value.every(validId)) return null;
  return [...new Set(value)];
}

// Diagnostic traversal only. A partial set must never grant admission.
export function knownDependencyIds(value) {
  return Array.isArray(value) ? [...new Set(value.filter(validId))] : [];
}
