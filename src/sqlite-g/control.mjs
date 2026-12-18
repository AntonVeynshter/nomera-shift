// Private transport control shared only by the DB-owning thread and its IPC Worker.
export const CELL = Object.freeze({ STATE: 0, SETTLED: 1, ERROR: 2, ROUTE: 3, LOST: 4, ACK: 5, EXPIRED: 6 });
export const STATE = Object.freeze({ WAITING: 0, OFFERED: 1, OWNED: 2, TERMINAL: 3, CANCELLED: 4, FAILED: 5 });
export const ROUTE = Object.freeze({ NONE: 0, G: 1, D: 2, GD: 3 });
export const ERROR = Object.freeze({ NONE: 0, DEADLINE: 1, TRANSPORT: 2, TICKETS: 3, PROTOCOL: 4, WORKER: 5, CLEANUP: 6 });
export const LIFE = Object.freeze({ STARTING: 0, READY: 1, CLOSING: 2, RESOURCES_CLOSED: 3 });
export const CONTROL_BYTES = 8 * Int32Array.BYTES_PER_ELEMENT;
export const SETTLE_WAIT_MS = 250;
export function wake(view) { Atomics.notify(view, CELL.STATE); Atomics.notify(view, CELL.SETTLED); }
export function routeName(value) { return ['none', 'G', 'D', 'G+D'][value] ?? 'unknown'; }
