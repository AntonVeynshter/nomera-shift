// Legacy fixture names retained for integration; SQLite needs no helper or environment setup.
export function beadsOptions() {
  return {};
}

// Task integration tests always run against SQLite; there is no helper prerequisite.
export function beadsTestOptions() {
  return {};
}
