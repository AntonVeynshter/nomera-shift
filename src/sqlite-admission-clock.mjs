import process from 'node:process';
import { performance } from 'node:perf_hooks';

// Advisory expiry only; never replaces the caller's original operation budget.
const NS_PER_MS = 1_000_000n;
const GUARD_NS = NS_PER_MS;
const MAX_AGE_MS = 60_001;
const MAX_U64 = (1n << 64n) - 1n;
// Exact observed runtime pairs whose implementation path was source-verified.
// Unknown pairs keep the local observation fallback; Linux is not enabled here.
const VERIFIED_COUNTERS = new Map([
  ['win32|x64|24.22.3|1.52.1', 'qpc'],
  ['darwin|arm64|24.22.0|1.53.0', 'mach-continuous'],
]);
const UINT = /^(?:0|[1-9][0-9]{0,19})$/;

export function createAdvisoryTickClock(host) {
  const key = [process.platform, process.arch, process.versions.node, process.versions.uv].join('|');
  const counter = VERIFIED_COUNTERS.get(key);
  const domain = counter
    ? 'node' + process.versions.node + '/uv' + process.versions.uv
      + '/' + process.platform + '/' + process.arch + '/' + counter + '/ns-v2'
    : null;
  let sharedHealthy = domain !== null;
  let lastTick = null;

  function sample() {
    const localMs = performance.now();
    let tick = null;
    if (sharedHealthy) {
      try {
        const value = process.hrtime.bigint();
        if (typeof value !== 'bigint' || value < 0n || value > MAX_U64
            || (lastTick !== null && value < lastTick)) {
          sharedHealthy = false; // Regression is uncertainty, never owner death.
        } else {
          lastTick = value;
          tick = value;
        }
      } catch {
        sharedHealthy = false;
      }
    }
    return { localMs, tick };
  }

  function fields(remainingMs) {
    // Caller first obtains this from its EXISTING requireExecutionBudget(context).
    // Sample afterwards; never recapture/reset the operation context here.
    if (!Number.isInteger(remainingMs) || remainingMs < 1 || remainingMs > 60000) {
      throw new RangeError('Expected the existing positive integer operation budget.');
    }
    const { tick } = sample();
    const expiry = tick === null ? null : tick + BigInt(remainingMs) * NS_PER_MS + GUARD_NS;
    if (expiry === null || expiry > MAX_U64) {
      return { clockDomain: null, registeredTick: null, expiryTick: null };
    }
    return { clockDomain: domain, registeredTick: tick.toString(), expiryTick: expiry.toString() };
  }

  function valid(ticket) {
    if (ticket.clockDomain === null && ticket.registeredTick === null && ticket.expiryTick === null) {
      return true; // No shared comparison; bounded local observation remains possible.
    }
    if (typeof ticket.clockDomain !== 'string' || ticket.clockDomain.length > 160
        || typeof ticket.registeredTick !== 'string' || !UINT.test(ticket.registeredTick)
        || typeof ticket.expiryTick !== 'string' || !UINT.test(ticket.expiryTick)) return false;
    const start = BigInt(ticket.registeredTick), end = BigInt(ticket.expiryTick);
    const span = end - start;
    return start <= MAX_U64 && end <= MAX_U64
      && span >= 2n * NS_PER_MS && span <= BigInt(MAX_AGE_MS) * NS_PER_MS;
  }

  function expiryEvidence(ticket, seen, observation) {
    // Invoke outside the writer. Never compare machines or infer a boot identity.
    if (!valid(ticket)) return null;
    const mono = observation.localMs;
    if (!Number.isFinite(mono)) return null;
    if (!Number.isFinite(seen.at) || mono < seen.at
        || (Number.isFinite(seen.lastMono) && mono < seen.lastMono)) {
      seen.at = mono;
      seen.lastMono = mono;
      return null;
    }
    seen.lastMono = mono;
    if (ticket.host === host && sharedHealthy && observation.tick !== null && ticket.clockDomain === domain) {
      const registered = BigInt(ticket.registeredTick);
      const expiry = BigInt(ticket.expiryTick);
      if (observation.tick >= registered && observation.tick >= expiry) {
        return 'same-host-shared-tick-expiry';
      }
      // A smaller counter may mean another boot/epoch. It is not proof of death.
    }
    // Foreign host/domain forbids shared comparison, not bounded local evidence.
    // This is advisory eligibility; it never certifies process death or ownership.
    if (mono - seen.at >= MAX_AGE_MS) {
      return ticket.host === host && ticket.clockDomain === domain
        ? 'locally-observed-maximum-duration'
        : 'locally-observed-maximum-duration-unshared-clock';
    }
    return null;
  }

  return { fields, valid, sample, expiryEvidence };
}
