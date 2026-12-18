export class ShiftError extends Error {
  constructor(code, message, details = undefined) {
    super(message);
    this.name = 'ShiftError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function fail(code, message, details) {
  throw new ShiftError(code, message, details);
}

export function requireValue(condition, code, message, details) {
  if (!condition) fail(code, message, details);
}
