// Read one existing usage snapshot. The page never opens client logs, runs an
// import or adds up worker_attempts alongside the same responses in records.
import * as ledger from '../usage-ledger.mjs'
import * as costs from '../usage-cost.mjs'
import { holderUuid } from '../roles.mjs'
import type { Profile } from './core.mjs'

type Estimate = { currency: string; amount: string }
export type UsageRow = {
  key: string | null; input: string | null; output: string | null
  estimated: Estimate[]; records: number; partial: boolean
}
export type UsageRows = {
  total: UsageRow; task: UsageRow[]; agent: UsageRow[]; model: UsageRow[]; day: UsageRow[]; week: UsageRow[]
  configured: boolean; unavailable: boolean
}
type Count = { value: string | null; quality: string }
type Entry = {
  projectId: string; taskId: string | null; agentId: string | null; model: string | null; timestamp: string | null
  source: { adapter: string; estimator?: object }; granularity: string; status: string; metrics: Record<string, Count>
}
type Snapshot = { records: Entry[]; coverage: { complete: boolean }; excludedRecords: number; nextOffset: number | null }
// Narrow declarations for the two additional read-only functions on the existing ESM modules.
const { readUsage } = ledger as typeof ledger & { readUsage(p: Profile): Snapshot }
const { summarizeCost } = costs as typeof costs & {
  summarizeCost(entries: Entry[], prices: object[]): { apiEquivalent: Estimate[]; unpricedRecords: number }
}
const sources = new Set(['openai-api', 'anthropic-api', 'gemini-api', 'claude-code', 'claude-transcript', 'codex', 'worker'])
const measured = (m?: Count) => m?.quality === 'measured' && typeof m.value === 'string' &&
  /^(0|[1-9][0-9]{0,127})$/.test(m.value) ? BigInt(m.value) : null

function modelName(value: string | null) {
  if (!value || !/^[a-z0-9][a-z0-9._:/-]{0,255}$/i.test(value)) return null
  if (/^(unknown|none|null|undefined|unavailable|n\/a|not-set)$/i.test(value) || /^[A-Z0-9]+(?:_[A-Z0-9]+)+$/.test(value)) return null
  if (/(?:[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}|[a-f0-9]{32,}|:\/\/|^(?:look|ask|show|follow)-[a-f0-9]{8,}|^(?:session|request|chatcmpl|resp|msg|sk|ghp)[-_:])/i.test(value)) return null
  return value
}
function dateKey(r: Entry, week = false) {
  if (!r.timestamp) return null
  const d = new Date(r.timestamp)
  if (!Number.isFinite(d.getTime())) return null
  if (week) d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7)
  return d.toISOString().slice(0, 10)
}

function summary(key: string | null, entries: Entry[], prices: object[], partial: boolean): UsageRow {
  let input: bigint | null = null, output: bigint | null = null
  for (const e of entries) {
    // Cache and reasoning counters are already included by each provider's adapter.
    const given = measured(e.metrics.inputTokens), received = measured(e.metrics.outputTokens)
    if (given !== null) input = (input ?? 0n) + given
    if (received !== null) output = (output ?? 0n) + received
    if (given === null || received === null || e.status !== 'final') partial = true
  }
  let estimated: Estimate[] = []
  if (prices.length && entries.length) {
    try {
      const cost = summarizeCost(entries, prices)
      estimated = cost.apiEquivalent.map(({ currency, amount }) => ({ currency, amount }))
      if (estimated.length && cost.unpricedRecords) partial = true
    } catch { partial = true } // Invalid local prices must not hide measured counts.
  }
  return { key, input: input?.toString() ?? null, output: output?.toString() ?? null,
    estimated, records: entries.length, partial: partial || !entries.length }
}

// Task and agent keys stay on the server until mapped to project display names.
export function usageRows(p: Profile): UsageRows {
  const empty = (unavailable: boolean): UsageRows => ({
    configured: !!p.usage, unavailable, total: summary(null, [], [], true), task: [], agent: [], model: [], day: [], week: [],
  })
  if (!p.usage) return empty(false)
  try {
    // readUsage already excludes conflicts, mixed granularities and duplicate observations.
    const view = readUsage(p), prices = p.usage.prices ?? []
    const entries = view.records.filter(e => e.projectId === p.projectId && sources.has(e.source.adapter) && !e.source.estimator)
      .map(e => {
        // An inferred zero in a cache partition must not enable a split-cache rate.
        const metrics = prices.length && Object.values(e.metrics).some(m => m.quality === 'estimated')
          ? Object.fromEntries(Object.entries(e.metrics).filter(([, m]) => m.quality === 'measured')) : e.metrics
        return { ...e, model: modelName(e.model), metrics }
      })
    const group = (keyOf: (r: Entry) => string | null, calendar = false) => {
      const groups = new Map<string | null, Entry[]>()
      for (const r of entries) {
        const key = keyOf(r), list = groups.get(key)
        if (list) list.push(r)
        else groups.set(key, [r])
      }
      return [...groups].map(([key, rows]) => summary(key, rows, prices,
        key === null || (calendar && rows.some(r => r.granularity !== 'request'))))
        .sort((a, b) => a.key === null ? 1 : b.key === null ? -1 : (calendar ? -1 : 1) * a.key.localeCompare(b.key, 'en'))
    }
    const partial = !view.coverage.complete || !!view.excludedRecords || view.nextOffset !== null
    return {
      configured: true, unavailable: false, total: summary(null, entries, prices, partial),
      task: group(e => e.taskId || null),
      agent: group(e => holderUuid({ sessionUuid: e.agentId }) ?? (e.agentId || null)),
      model: group(e => e.model), day: group(e => dateKey(e), true), week: group(e => dateKey(e, true), true),
    }
  } catch { return empty(true) } // Busy or broken ledger. Do not send error details or paths to the page.
}
