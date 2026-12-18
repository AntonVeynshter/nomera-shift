import { requireValue } from './errors.mjs';

// A quality filter selects whole records; it never relabels their other fields.
export function validateUsageQuality(value) {
  requireValue(['measured', 'estimated', 'unknown'].includes(value),
    'USAGE_FILTER_INVALID', 'Unsupported measurement quality.');
}

export function matchesUsageQuality(record, quality) {
  return quality === undefined || Object.values(record.metrics || {}).some(field => field?.quality === quality);
}
