// Native role IDs use JavaScript string length and preserve Unicode verbatim.
// Contract: src/roles.mjs:isRoleId.
// This attribution validator grants no catalogue membership or task authority.
export function normalizeUsageRole(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 200 && value.trim() === value
    ? value : null;
}
