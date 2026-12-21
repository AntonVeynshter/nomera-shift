import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { openLedger, validateUsageProfile, sanitizeEvent } from '../usage-ledger.mjs'
import { estimateEventCost } from '../usage-cost.mjs'
import { metric, normalizeUsage } from '../usage-normalize.mjs'
import { atomic, check, digest, execute, guard, now, row, rows, type DB, type Profile, type SemanticTrace } from './core.mjs'
import { budget, type Provider, type Policy, type Binding } from './policy.mjs'

type Budget = z.output<typeof budget>
export type Run = {
  id: string
  task: string
  role: string
  model: string
  trigger: string
  identity: string
  policy: string
  state: string
  created: number
  started: number | null
  until: number
  available: number
  cancelled: number
  step: number
  tries: number
  error: string | null
  result: string | null
  context: string | null
  fix: string | null
  revision: number
  writer: string | null
  checkTask: string | null
  author: string | null
}
export type Attempt = {
  id: string
  run: string
  model: string
  family: string
  role: string
  at: number
  hold: number
  spent: number | null
  state: string
  kind: string
}
const schema = `
CREATE TABLE IF NOT EXISTS worker_state(key TEXT PRIMARY KEY,value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS worker_runs(
 id TEXT PRIMARY KEY,task TEXT NOT NULL,role TEXT NOT NULL,model TEXT NOT NULL,trigger TEXT NOT NULL,
 identity TEXT UNIQUE NOT NULL,policy TEXT NOT NULL,state TEXT NOT NULL,created INTEGER NOT NULL,
 started INTEGER,until INTEGER NOT NULL DEFAULT 0,available INTEGER NOT NULL DEFAULT 0,
 cancelled INTEGER NOT NULL DEFAULT 0,step INTEGER NOT NULL DEFAULT 0,tries INTEGER NOT NULL DEFAULT 0,
 error TEXT,result TEXT,context TEXT,fix TEXT,revision INTEGER NOT NULL,writer TEXT,checkTask TEXT,author TEXT);
CREATE INDEX IF NOT EXISTS worker_queue ON worker_runs(state,available,created);
CREATE INDEX IF NOT EXISTS worker_fix ON worker_runs(fix);
CREATE TABLE IF NOT EXISTS worker_attempts(
 id TEXT PRIMARY KEY,run TEXT NOT NULL REFERENCES worker_runs(id),model TEXT NOT NULL,
 family TEXT NOT NULL,role TEXT NOT NULL,at INTEGER NOT NULL,hold INTEGER NOT NULL,
 spent INTEGER,state TEXT NOT NULL,kind TEXT NOT NULL,resolution TEXT);
CREATE INDEX IF NOT EXISTS worker_window ON worker_attempts(at);
CREATE INDEX IF NOT EXISTS worker_operation ON worker_attempts(run);
CREATE TABLE IF NOT EXISTS worker_errors(signature TEXT PRIMARY KEY,count INTEGER NOT NULL);
`
export function ledger(p: Profile, configure = false) {
  const cfg = validateUsageProfile(p, { required: true })
  const db = openLedger(cfg, { write: true })
  try {
    if (configure) atomic(db, () => db.exec(schema))
    check(row(db, "SELECT name FROM sqlite_schema WHERE name='worker_runs'"), 'CONFIGURE_FIRST')
    return db
  } catch (e) {
    db.close()
    throw e
  }
}
export const setting = (db: DB, key: string) =>
  row<{ value: string }>(db, 'SELECT value FROM worker_state WHERE key=?', key)?.value
export function set(db: DB, key: string, value: string) {
  execute(db, 'INSERT OR REPLACE INTO worker_state VALUES(?,?)', key, value)
}
export function runById(db: DB, id: string) {
  const run = row<Run>(db, 'SELECT * FROM worker_runs WHERE id=?', id)
  check(run, 'RUN_NOT_FOUND')
  return run
}
export function tariff(p: Profile, m: Provider, at = Date.now(), configuration = false) {
  const prices = p.usage?.prices ?? []
  const item = prices.find((x) => 'id' in x && x.id === m.priceId) as
    | {
        provider: string
        model: string
        currency: string
        mode: string
        perMillion: Record<string, string>
        effectiveFrom: string
        effectiveTo?: string
      }
    | undefined
  check(
    item &&
      item.provider === m.family &&
      item.model === m.model &&
      item.currency === 'USD' &&
      Date.parse(item.effectiveFrom) <= at &&
      (!item.effectiveTo || Date.parse(item.effectiveTo) > at),
    'TARIFF_REQUIRED',
  )
  // Use the same event shape, clock and tariff set before sending and at settlement.
  // A tiered tariff may be stored, but a worker that cannot request that tier must not spend.
  const metrics = Object.fromEntries(
    ['inputTokens', 'outputTokens', 'uncachedInputTokens', 'cacheReadTokens', 'cacheWriteTokens'].map((k) => [
      k,
      metric(0),
    ]),
  )
  const quote = estimateEventCost(
    { provider: m.family, model: m.model, timestamp: new Date(at).toISOString(), status: 'final', metrics },
    prices,
  )
  if (!configuration) check(quote.amount !== null && quote.priceId === m.priceId, 'TARIFF_INAPPLICABLE')
  return item
}
const micro = (s: string) => {
  const [w, f = ''] = s.split('.')
  const n = BigInt(w!) * 1000000000000000n + BigInt(f.padEnd(15, '0'))
  const value = Number((n + 999999999n) / 1000000000n)
  check(Number.isSafeInteger(value), 'AMOUNT_LIMIT')
  return value
}
export function estimate(p: Profile, b: Binding, m: Provider, pictures: number) {
  const price = tariff(p, m)
  // Use exact decimal rates. Converting large rates through a binary float can under-reserve.
  const nano = (rate: string) => {
    const [whole, fraction = ''] = rate.split('.')
    return BigInt(whole!) * 1000000000n + BigInt(fraction.padEnd(9, '0'))
  }
  const maxInput = Object.entries(price.perMillion).reduce(
    (max, [k, v]) => (k !== 'outputTokens' && nano(v) > max ? nano(v) : max),
    0n,
  )
  const ceiling = (r: bigint, n: number) => Number((r * BigInt(n) + 999999999n) / 1000000000n)
  const value =
    ceiling(maxInput, b.context) +
    ceiling(nano(price.perMillion.outputTokens!), m.output) +
    pictures * m.imageFee +
    m.requestFee
  check(Number.isSafeInteger(value) && value >= 0, 'AMOUNT_LIMIT')
  return value
}
export function windowStart(nowMs: number, b: Budget, monthly: boolean) {
  const d = new Date(nowMs - b.resetHour * 3600000),
    y = d.getUTCFullYear(),
    m = d.getUTCMonth()
  if (!monthly) return Date.UTC(y, m, d.getUTCDate(), b.resetHour)
  const start = (month: number) =>
    Date.UTC(y, month, Math.min(b.resetDay, new Date(Date.UTC(y, month + 1, 0)).getUTCDate()), b.resetHour)
  return start(m) <= nowMs ? start(m) : start(m - 1)
}
function total(db: DB, since: number, category: 'run' | 'role' | 'family' | null, key?: string) {
  const filter = category ? ' AND ' + category + '=?' : ''
  const value = row<{ spent: number; held: number }>(
    db,
    `SELECT coalesce(sum(spent),0) spent,
    coalesce(sum(CASE WHEN spent IS NULL THEN hold ELSE 0 END),0) held
    FROM worker_attempts WHERE (at>=? OR spent IS NULL)` + filter,
    since,
    ...(category ? [key!] : []),
  )!
  return { spent: value.spent, held: value.held }
}
function limits(db: DB, c: Policy, b: Binding, m: Provider, instant: number) {
  const scopes = [
    { category: null, key: 'project', budget: c.budget },
    { category: 'role', key: b.role, budget: b.budget },
    { category: 'family', key: m.family, budget: c.pools.find((x) => x.family === m.family)!.budget },
  ] as const
  return scopes.flatMap((s) =>
    [false, true].map((monthly) => {
      const from = windowStart(instant, s.budget, monthly),
        period = monthly ? 'month' : 'day'
      const { spent, held } = total(db, from, s.category, s.key)
      const limit = s.budget[period]
      return {
        scope: s.category ?? 'project',
        id: s.key,
        period,
        from,
        spent,
        held,
        limit,
        remaining: limit - spent - held,
      }
    }),
  )
}
export function reserve(
  db: DB,
  p: Profile,
  c: Policy,
  b: Binding,
  m: Provider,
  r: Run,
  kind: 'model' | 'search',
  hold: number,
  memory?: { kind: 'embed' | 'extract'; keys: string[]; budget: Budget },
) {
  return atomic(db, () => {
    if (memory) {
      const instant = Date.now()
      for (const monthly of [true, false]) {
        const since = windowStart(instant, memory.budget, monthly)
        const sum = row<{ n: number }>(
          db,
          `SELECT coalesce(sum(coalesce(a.spent,a.hold)),0) n FROM worker_attempts a
          JOIN worker_runs r ON r.id=a.run WHERE r.trigger=? AND (a.at>=? OR a.spent IS NULL)`,
          r.trigger,
          since,
        )!.n
        check(sum + hold <= memory.budget[monthly ? 'month' : 'day'], 'MEMORY_BUDGET')
      }
      check(
        row<{ n: number }>(
          db,
          "SELECT count(*) n FROM worker_runs WHERE state IN ('preparing','sent','applying')",
        )!.n < c.parallel,
        'PARALLEL_LIMIT',
      )
      check(
        row<{ n: number }>(
          db,
          "SELECT count(*) n FROM worker_runs WHERE model=? AND state IN ('preparing','sent','applying')",
          m.id,
        )!.n < m.parallel,
        'PARALLEL_LIMIT',
      )
      check(
        row<{ n: number }>(
          db,
          "SELECT count(*) n FROM worker_runs WHERE role=? AND state IN ('preparing','sent','applying')",
          b.role,
        )!.n < b.parallel,
        'PARALLEL_LIMIT',
      )
      for (const k of memory.keys) {
        const prior = setting(db, k)
        check(
          !prior || !row(db, 'SELECT 1 FROM worker_attempts WHERE run=? AND spent IS NULL', prior),
          'UNRESOLVED_CHARGES',
        )
        set(db, k, r.id)
      }
      execute(
        db,
        `INSERT INTO worker_runs(id,task,role,model,trigger,identity,policy,state,created,started,until,revision,writer)
       VALUES(?,?,?,?,?,?,?,'preparing',?,?,?,?,?)`,
        r.id,
        r.task,
        r.role,
        m.id,
        r.trigger,
        r.id,
        r.policy,
        instant,
        instant,
        r.until,
        1,
        r.writer,
      )
    }
    const active = runById(db, r.id),
      at = Date.now()
    check(
      active.state === 'preparing' && active.writer === r.writer && !active.cancelled && active.until > at,
      'RUN_NOT_ACTIVE',
    )
    check(setting(db, 'policy') === r.policy && setting(db, 'disabled:' + b.role) !== '1', 'POLICY_CHANGED')
    check(setting(db, 'overrun') !== '1' && setting(db, 'stopped') !== '1', 'DISPATCH_STOPPED')
    const count = row<{ n: number }>(
      db,
      'SELECT count(*) n FROM worker_attempts WHERE family=? AND kind=? AND at>?',
      m.family,
      kind,
      at - 60000,
    )!.n
    check(count < m.rpm, 'REQUEST_RATE_LIMIT')
    const prev = total(db, 0, 'run', r.id)
    check(prev.spent + prev.held + hold <= b.maxCost, 'OPERATION_BUDGET')
    const cfg = validateUsageProfile(p, { required: true })
    check(
      row<{ n: number }>(
        db,
        'SELECT (SELECT count(*) FROM records)+(SELECT count(*) FROM worker_attempts WHERE spent IS NULL) n',
      )!.n < cfg.maxEvents,
      'USAGE_LEDGER_LIMIT',
    )
    const size = row<{ n: number }>(
      db,
      'SELECT page_count*page_size n FROM pragma_page_count,pragma_page_size',
    )!.n
    check(size + 131072 < cfg.maxLedgerBytes, 'USAGE_LEDGER_LIMIT')
    check(
      limits(db, c, b, m, at).every((x) => x.remaining >= hold),
      'BUDGET_EXHAUSTED',
    )
    const attempt = randomUUID()
    execute(
      db,
      `INSERT INTO worker_attempts(id,run,model,role,family,at,hold,state,kind)
      VALUES(?,?,?,?,?,?,?,'sent',?)`,
      attempt,
      r.id,
      m.id,
      b.role,
      m.family,
      at,
      hold,
      kind,
    )
    execute(db, "UPDATE worker_runs SET state='sent' WHERE id=?", r.id)
    return attempt
  })
}
function usage(p: Profile, a: Attempt, m: Provider, r: Run, raw: object, pictures: number) {
  const input = { ...raw } as Record<string, unknown>
  // Messages input excludes cache reads and creation. Absence cannot be priced as zero.
  if (m.wire === 'anthropic')
    check(
      input.cache_read_input_tokens != null && input.cache_creation_input_tokens != null,
      'USAGE_UNCERTAIN',
    )
  const normalized = normalizeUsage(m.wire === 'anthropic' ? 'anthropic' : 'openai', input)
  const { metrics } = normalized
  check(
    !normalized.warnings.length && metrics.inputTokens?.value != null && metrics.outputTokens?.value != null,
    'USAGE_UNCERTAIN',
  )
  if (m.wire !== 'anthropic') {
    if (metrics.cacheReadTokens?.value == null && !m.features.includes('cache'))
      metrics.cacheReadTokens = { ...metric(0), quality: 'estimated' }
    if (metrics.cacheWriteTokens?.value == null && !m.features.includes('cache'))
      metrics.cacheWriteTokens = { ...metric(0), quality: 'estimated' }
    if (metrics.cacheReadTokens?.value != null && metrics.cacheWriteTokens?.value != null) {
      const net =
        Number(metrics.inputTokens.value) -
        Number(metrics.cacheReadTokens.value) -
        Number(metrics.cacheWriteTokens.value)
      check(Number.isSafeInteger(net) && net >= 0, 'USAGE_UNCERTAIN')
      metrics.uncachedInputTokens =
        metrics.cacheReadTokens.quality === 'estimated' || metrics.cacheWriteTokens.quality === 'estimated'
          ? { ...metric(net), quality: 'estimated' }
          : metric(net)
    }
  }
  metrics.modelCalls = metric(1)
  metrics.serviceRequests = metric(1)
  metrics.durationMs = metric(Math.max(0, Date.now() - a.at))
  const source = {
    adapter: 'worker',
    id: 'worker',
    scopeId: 'worker',
    version: '1',
    requestId: a.id,
    schema: normalized.schema,
  }
  const cfg = validateUsageProfile(p, { required: true })
  const event = sanitizeEvent(
    {
      schemaVersion: 1,
      id: 'worker:' + a.id,
      projectId: p.projectId,
      client: 'worker',
      timestamp: new Date(a.at).toISOString(),
      observedAt: now(),
      provider: m.family,
      model: m.model,
      agentId: r.id,
      taskId: /^[a-z0-9][a-z0-9._:/-]{0,255}$/i.test(r.task) ? r.task : null,
      runId: r.id,
      role: r.role,
      phase: r.trigger,
      source,
      metrics,
      status: 'final',
      granularity: 'request',
    },
    cfg,
    source,
  )
  // A declared image grant prices the whole input at the configured token rates,
  // plus the explicit per-image fee. Preserve modality counts on the original record.
  const breakdown = Number(metrics.imageInputTokens?.value ?? 0)
  check(!breakdown || (pictures > 0 && m.features.includes('images')), 'IMAGE_PRICE_REQUIRED')
  const rated = breakdown ? { ...event, metrics: { ...metrics, imageInputTokens: metric(0) } } : event
  tariff(p, m, a.at)
  const estimate = estimateEventCost(rated, p.usage?.prices ?? [])
  check(estimate.amount !== null, 'USAGE_UNPRICED')
  guard(event)
  return { event, spent: micro(estimate.amount) + pictures * m.imageFee + m.requestFee }
}
// The existing side table keeps old ledgers readable without an ALTER or
// reconfiguration. Preserve reconciliation evidence in its own column.
export function recordTrace(db: DB, attempt: string, trace: SemanticTrace, error: string | null) {
  set(db, 'semantic:' + attempt, JSON.stringify({
    stage: error ? trace.stage : null,
    providerRequestId: trace.providerRequestId,
    error,
  }))
}
// Settle counters and save the validated continuation in one usage-ledger transaction.
export function settle(
  db: DB,
  p: Profile,
  aId: string,
  r: Run,
  m: Provider,
  raw: object | null,
  images: number,
  save: () => void,
  trace?: SemanticTrace,
) {
  atomic(db, () => {
    const a = row<Attempt>(db, 'SELECT * FROM worker_attempts WHERE id=?', aId)
    check(
      a?.state === 'sent' && a.run === r.id && runById(db, r.id).writer === r.writer,
      'ATTEMPT_NOT_ACTIVE',
    )
    let spent = a.hold
    if (a.kind === 'model') {
      check(raw, 'USAGE_UNCERTAIN')
      const result = usage(p, a, m, r, raw, images)
      spent = result.spent
      execute(
        db,
        'INSERT INTO records(id,json,fingerprint,source_id,generation) VALUES(?,?,?,?,?)',
        'worker:' + a.id,
        JSON.stringify(result.event),
        digest(result.event),
        'worker',
        '1',
      )
    }
    execute(db, "UPDATE worker_attempts SET state='measured',spent=? WHERE id=?", spent, a.id)
    if (trace) recordTrace(db, a.id, trace, spent > a.hold ? 'PRICE_OVERRUN' : null)
    if (spent > a.hold) {
      set(db, 'overrun', '1')
      execute(db, "UPDATE worker_runs SET state='failed',error='PRICE_OVERRUN' WHERE id=?", r.id)
    } else if (runById(db, r.id).cancelled)
      execute(db, "UPDATE worker_runs SET state='cancelled' WHERE id=?", r.id)
    else save()
  })
}
export function expenses(db: DB, c: Policy, b: Binding, m: Provider) {
  return {
    unit: 'USD micros',
    basis: 'estimated from configured tariffs',
    providerBalance: null,
    bonus: null,
    purchased: null,
    limits: limits(db, c, b, m, Date.now()),
    recent: history(db),
  }
}
export function history(db: DB, run?: string) {
  const events = rows<Attempt & { record: string | null; trace: string | null }>(
    db,
    `SELECT a.*,r.json AS record,t.value AS trace FROM worker_attempts a
    LEFT JOIN records r ON r.id='worker:'||a.id
    LEFT JOIN worker_state t ON t.key='semantic:'||a.id ` +
      (run ? 'WHERE a.run=? ORDER BY a.at' : 'ORDER BY a.at DESC LIMIT 50'),
    ...(run ? [run] : []),
  )
  return events.map(({ record, trace, ...attempt }) => {
    const a = { ...attempt }
    if (trace) {
      const { stage, providerRequestId, error } = JSON.parse(trace) as {
        stage: SemanticTrace['stage'] | null
        providerRequestId: string | null
        error: string | null
      }
      Object.assign(a, { stage, providerRequestId, error })
    }
    if (!record) return a
    const { metrics, model, provider } = JSON.parse(record) as {
      metrics: Record<string, { value: string | null; quality: string }>
      model: string
      provider: string
    }
    const counts = (quality: string) =>
      Object.fromEntries(
        Object.entries(metrics)
          .filter(([, v]) => v.value !== null && v.quality === quality)
          .map(([k, v]) => [k, v.value]),
      )
    return {
      ...a,
      provider,
      configuredModel: model,
      measured: counts('measured'),
      estimated: counts('estimated'),
    }
  })
}
