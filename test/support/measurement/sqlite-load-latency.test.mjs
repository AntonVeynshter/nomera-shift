// Latency is report-only in `npm test`.
// `npm run test:measurement` runs the same storage
// load test with its latency, throughput and list thresholds enforced.
process.env.NOMERA_SHIFT_SQLITE_LOAD_ENFORCE_LATENCY = '1';
await import('../../sqlite-load.test.mjs');
