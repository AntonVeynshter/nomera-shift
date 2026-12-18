import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateEventCost, summarizeCost, validatePriceTable } from '../src/usage-cost.mjs';
const m=(value,quality='measured')=>({value:value===null?null:String(value),quality});
const e=(metrics={},more={})=>({id:'r',provider:'anthropic',model:'test',timestamp:'2026-12-06T10:00:00Z',status:'final',
 metrics:{inputTokens:m(1100),uncachedInputTokens:m(400),cacheReadTokens:m(600),cacheWriteTokens:m(100),outputTokens:m(200),
 reasoningTokens:m(80),cacheWrite5mTokens:m(100),cacheWrite1hTokens:m(0),...metrics},...more});
const price=(more={})=>({id:'p1',provider:'anthropic',model:'test',source:'fixture:rates-not-real',effectiveFrom:'2026-01-01T00:00:00Z',currency:'USD',
 mode:'split-cache',cacheWriteTtl:'5m',perMillion:{uncachedInputTokens:'3',cacheReadTokens:'0.3',cacheWriteTokens:'3.75',outputTokens:'15'},...more});
test('disjoint cache input and output cost with no second reasoning charge',()=>{
 const result=estimateEventCost(e(),[price()]);assert.equal(result.amount,'0.004755');assert.equal(result.basis,'api-equivalent');
 assert.equal(summarizeCost([e()],[price()]).actual.amount,null);
});
test('unknown zero distinction and exact large decimal arithmetic',()=>{
 assert.equal(estimateEventCost(e({cacheReadTokens:m(null,'unknown')}),[price()]).reason,'TOKEN_COMPONENT_UNKNOWN');
 const flat=price({mode:'flat',cacheTreatment:'uniform-input-rate',perMillion:{inputTokens:'1',outputTokens:'0'},cacheWriteTtl:undefined});
 assert.equal(estimateEventCost(e({inputTokens:m('9007199254740993')}),[flat]).amount,'9007199254.740993');
});
test('generic write rate cannot price missing or mixed TTL; explicit disjoint TTL rates can',()=>{
 const mixed=e({cacheWrite5mTokens:m(40),cacheWrite1hTokens:m(60)});
 assert.equal(estimateEventCost(mixed,[price()]).amount,null);
 const ttl=price({mode:'split-cache-ttl',cacheWriteTtl:undefined,perMillion:{uncachedInputTokens:'3',cacheReadTokens:'0.3',outputTokens:'15',cacheWrite5mTokens:'3.75',cacheWrite1hTokens:'6'}});
 assert.equal(estimateEventCost(mixed,[ttl]).amount,'0.00489');
 assert.equal(estimateEventCost(e({cacheWrite5mTokens:m(null,'unknown')}),[price()]).amount,null);
 assert.throws(()=>validatePriceTable([price({cacheWriteTtl:'anything'})]),{code:'USAGE_PRICE_INVALID'});
});
test('known zero total permits zero TTL cost, but nonzero mismatched partition is refused',()=>{
 const ttl=price({mode:'split-cache-ttl',cacheWriteTtl:undefined,perMillion:{uncachedInputTokens:'3',cacheReadTokens:'0.3',outputTokens:'15',cacheWrite5mTokens:'3.75',cacheWrite1hTokens:'6'}});
 assert.equal(estimateEventCost(e({inputTokens:m(1000),cacheWriteTokens:m(0),cacheWrite5mTokens:m(null,'unknown'),cacheWrite1hTokens:m(null,'unknown')}),[ttl]).amount,'0.00438');
 assert.equal(estimateEventCost(e({cacheWrite5mTokens:m(30)}),[ttl]).reason,'CACHE_TTL_PARTITION_UNVERIFIED');
});
test('cache writes plus reads cannot exceed canonical input, estimated cost stays labeled',()=>{
 assert.equal(estimateEventCost(e({inputTokens:m(900)}),[price()]).reason,'INPUT_PARTITION_UNVERIFIED');
 assert.equal(estimateEventCost(e({outputTokens:m(200,'estimated')}),[price()]).countQuality,'estimated');
});
test('price effective windows, tiers and ambiguous rates are explicit',()=>{
 assert.equal(estimateEventCost(e(),[price({effectiveFrom:'2027-01-01T00:00:00Z'})]).reason,'PRICE_UNAVAILABLE');
 assert.equal(estimateEventCost(e(),[price(),price({id:'p2'})]).reason,'AMBIGUOUS_PRICE');
 assert.equal(estimateEventCost(e({}, {serviceTier:'priority'}),[price()]).reason,'PRICE_TIER_UNVERIFIED');
 assert.equal(estimateEventCost(e(),[price({serviceTier:'priority'})]).reason,'PRICE_UNAVAILABLE');
 assert.throws(()=>validatePriceTable([price({effectiveFrom:'2026-01-01'})]),{code:'USAGE_PRICE_INVALID'});
});
test('different currencies never add; missing prices not free',()=>{
 const usd=price(),eur=price({id:'eur',model:'eur',currency:'EUR'});
 const report=summarizeCost([e(),e({}, {id:'e',model:'eur'}),e({}, {id:'u',model:'unknown'})],[usd,eur]);
 assert.equal(report.apiEquivalent.length,2);assert.equal(report.unpricedRecords,1);assert.equal(report.actual.amount,null);
});
test('only separately verified exact-record billing evidence establishes actual attributed charge',()=>{
 const report=summarizeCost([e()],[price()],{authority:'client',amount:'7',currency:'USD'});
 assert.equal(report.actual.amount,null);
 assert.equal(summarizeCost([e()],[price()],{authority:'verified-billing-receipt',evidenceRef:'invoice:1',currency:'USD',attribution:'exact-record-set'}).actual.amount,null);
 const good=summarizeCost([e()],[price()],{authority:'verified-billing-receipt',evidenceRef:'invoice:1',currency:'USD',amount:'2.50',attribution:'exact-record-set',eventIds:['r']});
 assert.equal(good.actual.amount,'2.5');assert.equal(good.subscriptionAllocation,null);
});
test('session client cost snapshots are not summed or silently treated as charge',()=>{
 const reported={amount:'0.5',currency:'USD',basis:'client-estimate',aggregation:'snapshot',scopeId:'s',sourceField:'total_cost_usd'};
 const report=summarizeCost([e({}, {reportedCost:reported}),e({}, {id:'r2',reportedCost:reported}),e({}, {id:'r3',reportedCost:{...reported,amount:'0.9'}})],[]);
 assert.equal(report.clientReported.length,2);assert.equal(report.actual.amount,null);assert.equal(report.unpricedRecords,3);
});
test('unsupported modality rates and partial provider records remain unpriced',()=>{
 assert.equal(estimateEventCost(e({audioInputTokens:m(1)}),[price()]).reason,'MODALITY_PRICE_REQUIRED');
 assert.equal(estimateEventCost(e({}, {status:'partial'}),[price()]).reason,'PARTIAL_USAGE');
});

test('derived zero TTL costs retain estimated quality and contradictory positive detail cannot be overwritten',()=>{
 const ttl=price({mode:'split-cache-ttl',cacheWriteTtl:undefined,perMillion:{uncachedInputTokens:'3',cacheReadTokens:'0.3',outputTokens:'15',cacheWrite5mTokens:'3.75',cacheWrite1hTokens:'6'}});
 const estimate=e({inputTokens:m(1000),cacheWriteTokens:m(0,'estimated'),cacheWrite5mTokens:m(null,'unknown'),cacheWrite1hTokens:m(null,'unknown')});
 assert.equal(estimateEventCost(estimate,[ttl]).countQuality,'estimated');
 assert.equal(estimateEventCost(e({inputTokens:m(1000),cacheWriteTokens:m(0),cacheWrite1hTokens:m(100)}),[ttl]).reason,'CACHE_TTL_PARTITION_UNVERIFIED');
});

test('invalid price rows retain the pricing error code',()=>{
 for (const row of [null, 0, false])
  assert.throws(()=>validatePriceTable([row]),{code:'USAGE_PRICE_INVALID'});
});

test('missing price components retain the pricing error code',()=>{
 for (const perMillion of [undefined, null])
  assert.throws(()=>validatePriceTable([price({perMillion})]),{code:'USAGE_PRICE_INVALID'});
});

test('unsupported provider TTL schemas retain the pricing error code',()=>{
 for (const row of [
  price({provider:'google',cacheWriteTtl:'5m'}),
  price({provider:'google',mode:'split-cache-ttl',cacheWriteTtl:undefined}),
 ])
  assert.throws(()=>validatePriceTable([row]),{code:'USAGE_PRICE_INVALID'});
});
