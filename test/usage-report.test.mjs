import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeUsage, briefUsage, usageSummaryCsv, usageReportPage, compareUsageReports, COMPARISON_KEYS } from '../src/usage-report.mjs';
const m = (value,quality='measured') => ({value:value===null?null:String(value),quality});
const event=(overrides={})=>({id:'r',provider:'openai',model:'fixture-model',taskId:'a',timestamp:'2026-12-06T10:00:00Z',granularity:'request',
  metrics:{inputTokens:m(1000),outputTokens:m(200),cacheReadTokens:m(600),cacheWriteTokens:m(0),reasoningTokens:m(80),modelCalls:m(1)},...overrides});
const view=records=>({projectId:'test',initialized:true,records,coverage:{complete:true,reasons:[]},sources:[],nextOffset:null});
const task=id=>({id,state:'completed',revision:2,acceptance:{requiresAuthorAcceptance:false},
 lastVerified:{verification:{ref:'proof-'+id},at:'2026-12-06T11:00:00Z'},evidence:'verification:proof-'+id});
const outcomes=ids=>({authority:'shift-task-store',projectId:'test',complete:true,snapshotId:'s',tasks:ids.map(task)});
test('totals preserve exact >2^53 and separate estimated/unknown; reasoning/cache subsets are not added',()=>{
 const r=summarizeUsage(view([event({id:'one',metrics:{inputTokens:m('9007199254740993'),outputTokens:m(200),reasoningTokens:m(80)}}),
 event({id:'two',metrics:{inputTokens:m(7,'estimated')}}),event({id:'three',metrics:{inputTokens:m(null,'unknown')}})]));
 assert.equal(r.totals.inputTokens.measured,'9007199254740993');assert.equal(r.totals.inputTokens.estimated,'7');
 assert.equal(r.totals.inputTokens.unknownRecords,1);assert.equal(r.totals.outputTokens.measured,'200');
 assert.equal(r.totals.cacheReadTokens.measured,null);assert.equal(r.totals.modelCalls.measured,null);
});
test('explicit zero survives, no observed fields never become zero',()=>{
 const r=summarizeUsage(view([event({metrics:{inputTokens:m(0)}})]));
 assert.equal(r.totals.inputTokens.measured,'0');assert.equal(r.totals.outputTokens.measured,null);
 assert.equal(summarizeUsage(view([])).totals.inputTokens.measured,null);
});
test('period is half open and timezone explicit; aggregate time flags prevent full coverage',()=>{
 const r=summarizeUsage(view([event(),event({id:'next',timestamp:'2026-12-07T10:00:00Z'})]),
 {filters:{from:'2026-12-06T10:00:00Z',to:'2026-12-07T10:00:00Z'}});
 assert.equal(r.records,1);
 assert.throws(()=>summarizeUsage(view([]),{filters:{from:'2026-12-06'}}),{code:'USAGE_FILTER_INVALID'});
 const coarse=summarizeUsage(view([event({granularity:'session'})]),{groupBy:'day'});
 assert.equal(coarse.coverage.complete,false);assert.ok(coarse.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'));
});
test('accepted denominator comes from task authority and includes successor usage once',()=>{
 const r=summarizeUsage(view([event({id:'pre',agentId:'pre'}),event({id:'successor',agentId:'next'})]),{outcomes:outcomes(['a'])});
 assert.equal(r.outcomes.acceptedTasks,1);assert.deepEqual(r.perAcceptedTask.inputTokens,{numerator:'2000',denominator:'1',unit:'inputTokens/accepted-task'});
 assert.equal(summarizeUsage(view([event()])).outcomes.acceptedTasks,null);
 const awaiting=outcomes(['a']);awaiting.tasks[0].state='awaiting_author';awaiting.tasks[0].acceptance={requiresAuthorAcceptance:true};
 assert.equal(summarizeUsage(view([event()]),{outcomes:awaiting}).perAcceptedTask.inputTokens,null);
});
test('incomplete scope, unassigned events and narrowed task window block cost-per-outcome ratios',()=>{
 for(const data of [{...view([event()]),coverage:{complete:false,reasons:['PARTIAL']}},
 view([event(),event({id:'x',taskId:null})]),{...view([event()]),nextOffset:1}]){
  assert.equal(summarizeUsage(data,{outcomes:outcomes(['a'])}).perAcceptedTask.inputTokens,null);
 }
 assert.equal(summarizeUsage(view([event()]),{filters:{role:'developer'},outcomes:outcomes(['a'])}).perAcceptedTask.inputTokens,null);
});
test('CSV protects formula dimensions and distinguishes absent count from explicit zero',()=>{
 const report=summarizeUsage(view([event({role:'=1+1',metrics:{inputTokens:m(0)}})]),{groupBy:'role'});
 const csv=usageSummaryCsv(report);assert.ok(csv.includes('"\'=1+1"'));assert.ok(csv.includes('"inputTokens","provider-native-tokens","0","","0"'));
 assert.ok(csv.includes('"outputTokens","provider-native-tokens","","","1"'));
});
test('JSON pages are UTF-8 safe, stable and require matching snapshots on continuation',()=>{
 const report={label:'Shift🚀'.repeat(60),secretFree:true};
 let offset=0,snapshot=null,text='';
 do{const page=usageReportPage(report,{offset,snapshot,limitBytes:65});text+=page.chunk;snapshot=page.snapshot;offset=page.nextOffset;}while(offset!==null);
 assert.deepEqual(JSON.parse(text),report);
 assert.throws(()=>usageReportPage({...report,changed:true},{offset:65,snapshot}),{code:'USAGE_SNAPSHOT_MISMATCH'});
 assert.throws(()=>usageReportPage(report,{offset:1}),{code:'USAGE_SNAPSHOT_MISMATCH'});
});
function comparison(){
 const left=summarizeUsage(view([event()]),{filters:{taskId:'a'},outcomes:outcomes(['a'])});
 const right=summarizeUsage(view([event({id:'r2',taskId:'b',metrics:{inputTokens:m(500),outputTokens:m(100),modelCalls:m(1)}})]),{filters:{taskId:'b'},outcomes:outcomes(['b'])});
 const common=Object.fromEntries(COMPARISON_KEYS.map(key=>[key,'same']));
 common.provider='openai';common.model='fixture-model';
 return {left,right,contract:{schemaVersion:1,left:{...common,taskId:'a'},right:{...common,taskId:'b'}},
 outcomes:{leftOutcome:{authority:'shift-task-store',projectId:'test',accepted:true,taskId:'a',snapshotId:'s',verificationRef:task('a').evidence},
 rightOutcome:{authority:'shift-task-store',projectId:'test',accepted:true,taskId:'b',snapshotId:'s',verificationRef:task('b').evidence}}};
}
test('same accepted declared workload reports conditional reduction only; zero denominator has no percent',()=>{
 const {left,right,contract,outcomes:o}=comparison();const result=compareUsageReports(left,right,contract,o);
 assert.equal(result.conditionsMatch,true);assert.equal(result.comparable,false);assert.equal(result.verifiedSavings,false);assert.equal(result.comparison.inputTokens.savingPercent,null);assert.deepEqual(result.comparison.inputTokens.conditionalObservedReductionPercent,{numerator:'50000',denominator:'1000'});
 left.totals.inputTokens.measured='0';assert.equal(compareUsageReports(left,right,contract,o).comparison.inputTokens.savingPercent,null);
});
test('mismatched settings, unknown tokens, missing outcome or narrowed attempts cannot assert saving',()=>{
 for(const change of [x=>x.contract.right.settingsDigest='different',x=>x.right.totals.inputTokens.unknownRecords=1,
 x=>x.outcomes.rightOutcome.accepted=false,x=>x.right.filters.runId='one',
 x=>x.right.coverage.complete=false]){
 const x=comparison();change(x);const result=compareUsageReports(x.left,x.right,x.contract,x.outcomes);
 assert.equal(result.comparable,false);assert.equal(result.comparison.inputTokens.savingPercent,null);
 }
});
test('ordinary brief contains no source path, raw payload or evidence text',()=>{
 const r=summarizeUsage({...view([event({rawUsage:{secretMarker:123}})]),sources:[{id:'one',path:'SECRET_PATH',adapter:'test',coverage:{complete:true}}]});
 const text=JSON.stringify(briefUsage(r));assert.equal(text.includes('SECRET'),false);assert.equal(text.includes('secretMarker'),false);
 assert.ok(Buffer.byteLength(text)<2048);
});

test('closed capture binding enables only a scoped measured reduction and still discloses declared assumptions',()=>{
 const make=(taskId,input)=>summarizeUsage({...view([event({id:taskId,projectId:'test',taskId,attemptId:'attempt-'+taskId,status:'final',
  metrics:{inputTokens:m(input),outputTokens:m(100),modelCalls:m(1)}})]),
  sources:[{id:'src-'+taskId,checkpoint:{sha256:'a'.repeat(64)},observedBytes:1000,coverage:{complete:true,reasons:[]}}]},
  {filters:{taskId},outcomes:outcomes([taskId])});
 const left=make('a',1000),right=make('b',500),common=Object.fromEntries(COMPARISON_KEYS.map(key=>[key,'same']));
 common.provider='openai';common.model='fixture-model';
 const contract={schemaVersion:1,left:{...common,taskId:'a'},right:{...common,taskId:'b'}};
 const a={authority:'shift-task-store',accepted:true,taskId:'a',snapshotId:'s',verificationRef:task('a').evidence};
 const b={...a,taskId:'b',verificationRef:task('b').evidence};
 const capture=(report,variant,outcome)=>({schemaVersion:1,id:'capture-'+variant,projectId:'test',taskId:outcome.taskId,variant,
  reportObservationDigest:report.observation.digest,sourceSnapshots:report.observation.sourceSnapshots,attemptIds:report.observation.attemptIds,
  openedAt:'2026-12-06T09:00:00Z',closedAt:'2026-12-06T11:00:00Z',observer:{name:'fixture',version:'1',scope:'single-closed-test'},
  outcome:{taskId:outcome.taskId,snapshotId:'s',verificationRef:outcome.verificationRef},
  scopeDeclaration:'all-recorded-attempts-in-closed-scope',scopeEvidenceRef:'fixture:closed'});
 const options={leftOutcome:a,rightOutcome:b,leftCapture:capture(left,'baseline',a),rightCapture:capture(right,'shift',b)};
 const result=compareUsageReports(left,right,contract,options);
 assert.equal(result.comparable,true);assert.equal(result.verifiedSavings,false);assert.equal(result.comparison.inputTokens.savingPercent,null);
 assert.deepEqual(result.comparison.inputTokens.measuredReductionWithinCapturePercent,{numerator:'50000',denominator:'1000'});
 assert.ok(result.capture.baseline.assumptions.includes('EXTERNAL_COMPLETENESS_DECLARED_NOT_PROVEN'));
 right.totals.inputTokens.measured='250';
 const changed=compareUsageReports(left,right,contract,options);
 assert.equal(changed.comparable,false);assert.equal(changed.comparison.inputTokens.measuredReductionWithinCapturePercent,null);
});


for (const granularity of ['session', 'turn']) {
 test('aggregate time coverage survives excluding a ' + granularity + ' timestamp', () => {
  const request = event({id:'request'});
  const aggregate = event({id:'aggregate',granularity,timestamp:'2026-12-06T12:00:00Z',
   metrics:{inputTokens:m(900),outputTokens:m(90)}});
  for (const filters of [
   {from:'2026-12-06T10:00:00Z',to:'2026-12-06T11:00:00Z'},
   {to:'2026-12-06T11:00:00Z'},
  ]) {
   const report = summarizeUsage(view([request,aggregate]),{filters});
   assert.equal(report.records,1);
   assert.equal(report.totals.inputTokens.measured,'1000');
   assert.equal(report.coverage.aggregateRecords,0,'only included rows are counted as aggregate records');
   assert.equal(report.coverage.complete,false);
   assert.ok(report.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'));
   const empty = summarizeUsage(view([aggregate]),{filters});
   assert.equal(empty.records,0);
   assert.equal(empty.totals.inputTokens.measured,null,'unplaced aggregate consumption is not a measured zero');
   assert.equal(empty.coverage.complete,false);
   assert.ok(empty.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'));
  }
  const earlier = {...aggregate,timestamp:'2026-12-06T09:00:00Z'};
  const lower = summarizeUsage(view([request,earlier]),{filters:{from:'2026-12-06T10:00:00Z'}});
  assert.equal(lower.records,1);
  assert.equal(lower.coverage.complete,false);
  assert.ok(lower.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'));
  const all = summarizeUsage(view([request,aggregate]));
  assert.equal(all.totals.inputTokens.measured,'1900');
  assert.equal(all.coverage.complete,true,'an unnarrowed aggregate retains its original accounting scope');
 });
}

test('aggregate time coverage respects non-time dimensions and measurement quality', () => {
 const filters={from:'2026-12-06T10:00:00Z',to:'2026-12-06T11:00:00Z'};
 const request=event({id:'request',machineId:'machine-a'});
 const aggregate=event({id:'aggregate',granularity:'session',timestamp:'2026-12-06T12:00:00Z'});
 for (const [scope,foreign] of [
  [{taskId:'a'},{...aggregate,taskId:'other'}],
  [{machineId:'machine-a'},{...aggregate,machineId:'other'}],
  [{model:'fixture-model'},{...aggregate,model:'other'}],
  [{quality:'measured'},{...aggregate,metrics:{inputTokens:m(900,'estimated'),outputTokens:m(90,'estimated')}}],
 ]) {
  const report=summarizeUsage(view([request,foreign]),{filters:{...filters,...scope}});
  assert.equal(report.records,1);
  assert.equal(report.coverage.complete,true);
  assert.equal(report.coverage.reasons.includes('AGGREGATE_TIME_NOT_REQUEST_TIME'),false);
 }
});

test('aggregate time fix preserves unknown-time evidence in its non-time scope', () => {
 const filters={taskId:'a',from:'2026-12-06T10:00:00Z',to:'2026-12-06T11:00:00Z'};
 const request=event({id:'request'}),unknown=event({id:'unknown',timestamp:null});
 const report=summarizeUsage(view([request,unknown]),{filters});
 assert.equal(report.records,1);
 assert.equal(report.totals.inputTokens.measured,'1000');
 assert.equal(report.coverage.complete,false);
 assert.equal(report.coverage.unplacedTimeRecords,1);
 assert.ok(report.coverage.reasons.includes('UNPLACED_TIME_RECORDS'));
 const foreign=summarizeUsage(view([request,{...unknown,taskId:'other'}]),{filters});
 assert.equal(foreign.coverage.unplacedTimeRecords,0);
 assert.equal(foreign.coverage.complete,true);
});
