import { requireValue } from './errors.mjs';
import { normalizeUsageTime } from './usage-time.mjs';
import { usageDigest, boundedUsagePage } from './usage-service.mjs';
import { sensitiveSourceRule } from './source-policy.mjs';

export const AGENT_EVIDENCE_SCHEMA = 'shift.agent-evidence.v1';
export const AGENT_CENSUS_SCHEMA = 'shift.agent-census.v1';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SOURCES = ['git', 'files', 'desktop-commander'];
const ALL_SOURCES = new Set([...SOURCES, 'usage']);
const KINDS = new Set(['agent_action', 'verified_result', 'heartbeat', 'file_indication', 'status_poll', 'unknown']);
const STRONG = new Set(['agent_action', 'verified_result']);
const TYPES = new Set(['mother', 'daughter', 'unknown']);
const WINDOWS = [60, 30, 15];
const MAX_INPUT_BYTES = 1048576;
const MAX_OUTPUT_BYTES = 2048;
const record = value => Boolean(value && typeof value === 'object' && !Array.isArray(value));
const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const bytes = value => Buffer.byteLength(JSON.stringify(value) + '\n', 'utf8');
const text = (value, limit = 2000) => typeof value === 'string' && value.trim().length > 0 &&
  value.length <= limit && !/[\u0000-\u001f\u007f]/.test(value) ? value : null;
const identifier = value => {
  const clean = text(value, 256);
  return clean && clean.trim() === clean ? (UUID.test(clean) ? clean.toLowerCase() : clean) : null;
};
const stamp = value => normalizeUsageTime(value);
const ms = value => { const clean = stamp(value); return clean === null ? null : Date.parse(clean); };
const iso = value => new Date(value).toISOString();
const unique = list => [...new Set(list)].sort(compare);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const evidence = row => text(row?.evidenceRef, 4000) || text(row?.provenance, 4000) ||
  text(row?.provenance?.evidenceRef, 4000) ||
  (identifier(row?.provenance?.sourceId) && identifier(row?.provenance?.eventId)
    ? row.provenance.sourceId + ':' + row.provenance.eventId : null);

function checkInput(input) {
  requireValue(record(input) && input.schema === AGENT_EVIDENCE_SCHEMA && identifier(input.projectId),
    'CENSUS_INPUT_INVALID', 'A versioned project-bound agent evidence document is required.');
  let encoded;
  try { encoded = JSON.stringify(input); }
  catch { requireValue(false, 'CENSUS_INPUT_INVALID', 'Agent evidence must be finite JSON data.'); }
  requireValue(Buffer.byteLength(encoded, 'utf8') <= MAX_INPUT_BYTES,
    'CENSUS_INPUT_LIMIT', 'The normalized agent evidence document exceeds its byte limit.');
  requireValue(!sensitiveSourceRule(encoded), 'CENSUS_SENSITIVE_INPUT',
    'A recognized credential value is protected; no census data was returned.');
  for (const [field, limit] of [['machines',64],['identities',10000],['events',100000],['coverage',4096],['roles',4096]]) {
    requireValue((input[field] === undefined && field !== 'machines') ||
      (Array.isArray(input[field]) && input[field].length <= limit &&
        Array.from({ length: input[field].length }, (_, index) => Object.hasOwn(input[field], index)).every(Boolean)),
    'CENSUS_INPUT_INVALID', 'Agent evidence arrays must be dense and within their configured bounds.');
  }
  requireValue(input.machines.every(value => identifier(value)) &&
    new Set(input.machines.map(identifier)).size === input.machines.length,
  'CENSUS_INPUT_INVALID', 'Declared machines must have distinct stable identifiers.');
}

function displayClock(timezone) {
  requireValue(typeof timezone === 'string' && timezone.length > 0 && timezone.length <= 100,
    'CENSUS_TIMEZONE_INVALID', 'Use an explicit supported time zone.');
  let formatter;
  try {
    formatter = new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit',
      day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      fractionalSecondDigits: 3, hourCycle: 'h23', timeZoneName: 'longOffset' });
    formatter.format(new Date(0));
  } catch { requireValue(false, 'CENSUS_TIMEZONE_INVALID', 'Use an explicit supported time zone.'); }
  return value => {
    const parts = Object.fromEntries(formatter.formatToParts(new Date(value)).map(part => [part.type, part.value]));
    const offset = parts.timeZoneName === 'GMT' ? '+00:00' : parts.timeZoneName.replace(/^GMT/, '');
    return parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' +
      parts.minute + ':' + parts.second + '.' + parts.fractionalSecond + offset;
  };
}

function exclusions() {
  const result = { total: 0, byReason: {}, items: [] };
  return { result, add(reason, { index = null, id = null, source = null, evidenceRef = null } = {}) {
    result.total++;
    result.byReason[reason] = (result.byReason[reason] || 0) + 1;
    result.items.push({ reason, index, id: identifier(id), source: ALL_SOURCES.has(source) ? source : null,
      evidenceRef: text(evidenceRef, 4000) });
  } };
}

function identitiesFor(rows, asOfMs, excluded) {
  const byId = new Map(), aliasIds = new Map(), conflicts = [];
  for (const [index, raw] of rows.entries()) {
    const id = identifier(raw?.id);
    if (!record(raw) || !id) { excluded.add('IDENTITY_INVALID', { index }); continue; }
    if (!byId.has(id)) byId.set(id, { id, names: [], aliases: new Set(), types: new Set(),
      parentIds: new Set(), parentNames: new Set(), references: new Set(), metadataRows: 0 });
    const row = byId.get(id), ref = evidence(raw);
    const suppliedTimes = [raw.at, raw.observedAt].filter(value => value !== undefined && value !== null);
    if (suppliedTimes.some(value => ms(value) === null || ms(value) > asOfMs)) {
      excluded.add('IDENTITY_TIME_INVALID_OR_FUTURE', { index, id, evidenceRef: ref }); continue;
    }
    if (!ref) { excluded.add('IDENTITY_PROVENANCE_MISSING', { index, id }); continue; }
    row.metadataRows++; row.references.add(ref);
    const name = text(raw.name);
    if (name) row.names.push({ name, at: Math.max(0, ...suppliedTimes.map(ms)) });
    const aliases = Array.isArray(raw.aliases) ? raw.aliases : [];
    for (const alias of [name, ...aliases]) {
      const clean = text(alias, 2000);
      if (clean && (!UUID.test(clean) || clean.toLowerCase() === id)) row.aliases.add(clean);
    }
    if (TYPES.has(raw.sessionType) && raw.sessionType !== 'unknown') row.types.add(raw.sessionType);
    const parent = identifier(raw.parentId);
    if (parent) row.parentIds.add(parent);
    const parentName = text(raw.parentName);
    if (parentName) row.parentNames.add(parentName);
  }
  for (const row of byId.values()) {
    for (const alias of row.aliases) {
      if (!aliasIds.has(alias)) aliasIds.set(alias, new Set());
      aliasIds.get(alias).add(row.id);
    }
  }
  const resolve = (actorId, actorName) => {
    const explicit = identifier(actorId);
    if (explicit) {
      if (UUID.test(explicit) || byId.has(explicit)) return { id: explicit, basis: 'explicit-id' };
      const candidates = aliasIds.get(explicit);
      if (candidates?.size > 1) return { id: null, reason: 'AMBIGUOUS_ALIAS' };
      if (candidates?.size === 1) return { id: [...candidates][0], basis: 'confirmed-alias' };
      return { id: explicit, basis: 'explicit-id' };
    }
    const candidates = aliasIds.get(text(actorName));
    return candidates?.size === 1 ? { id: [...candidates][0], basis: 'confirmed-alias' } :
      { id: null, reason: candidates?.size > 1 ? 'AMBIGUOUS_ALIAS' : 'ACTOR_UNATTRIBUTED' };
  };
  const views = new Map();
  for (const row of byId.values()) {
    row.names.sort((a,b) => b.at-a.at || compare(a.name,b.name));
    const newestNames = unique(row.names.filter(item => item.at === row.names[0]?.at).map(item => item.name));
    const types = [...row.types], typeConflict = types.length > 1;
    const sessionType = types.length === 1 ? types[0] : 'unknown';
    const parentIds = unique([...row.parentIds].map(value => resolve(value,null).id).filter(Boolean));
    const parentConflict = parentIds.length > 1 || parentIds.includes(row.id);
    const parentId = sessionType === 'daughter' && !parentConflict && parentIds.length === 1 ? parentIds[0] : null;
    const parentNames = [...row.parentNames].sort(compare);
    const parentNameConflict = parentNames.length > 1;
    const parentNameClaim = sessionType === 'daughter' && !parentId && parentNames.length === 1 ? parentNames[0] : null;
    const parentage = typeConflict || parentConflict ? 'conflict' :
      sessionType === 'mother' ? 'not-applicable' : parentId ? 'confirmed' : 'unknown';
    if (typeConflict || parentConflict || parentNameConflict || newestNames.length > 1) conflicts.push({
      id: row.id, types: types.sort(compare), parentIds,
      names: newestNames, parentNameClaims: parentNames, evidenceRefs: [...row.references].sort(compare),
      reasons: [...(typeConflict ? ['SESSION_TYPE_CONFLICT'] : []),
        ...(parentConflict ? ['PARENTAGE_CONFLICT'] : []), ...(parentNameConflict ? ['PARENT_NAME_CLAIM_CONFLICT'] : []),
        ...(newestNames.length > 1 ? ['NAME_CONFLICT'] : [])] });
    views.set(row.id, { id: row.id, name: newestNames.length === 1 ? newestNames[0] : row.id,
      nameStatus: newestNames.length === 1 ? 'confirmed' : newestNames.length > 1 ? 'conflict' : 'unknown',
      sessionType: typeConflict ? 'unknown' : sessionType, parentId, parentName: null, parentNameClaim, parentage,
      aliases: [...row.aliases].sort(compare), identityEvidence: [...row.references].sort(compare) });
  }
  for (const row of views.values()) if (row.parentId) {
    const parent = views.get(row.parentId);
    row.parentName = parent?.nameStatus === 'confirmed' ? parent.name : null;
  }
  for (const [alias, ids] of aliasIds) if (ids.size > 1) conflicts.push({
    alias, ids: [...ids].sort(compare), reasons: ['AMBIGUOUS_ALIAS'] });
  return { views, resolve, conflicts };
}

function cleanEvent(raw, index, machines, asOfMs, excluded) {
  const row = record(raw) ? raw : {};
  const id = identifier(row.id), sourceId = identifier(row.sourceId), machineId = identifier(row.machineId);
  const reference = text(row.evidenceRef,4000), occurredAt = stamp(row.occurredAt);
  const issue = reason => { excluded.add(reason,{index,id,source:row.source,evidenceRef:reference}); return null; };
  if (!id || !sourceId || !ALL_SOURCES.has(row.source) || !KINDS.has(row.kind)) return issue('EVENT_INVALID');
  if (!machineId || !machines.has(machineId)) return issue('EVENT_MACHINE_UNDECLARED');
  if (!occurredAt) return issue('EVENT_TIME_INVALID');
  if (Date.parse(occurredAt) > asOfMs) return issue('EVENT_IN_FUTURE');
  if (Date.parse(occurredAt) < asOfMs - 3600000) return issue('EVENT_OUTSIDE_WINDOWS');
  return { id, source:row.source,sourceId,machineId,occurredAt,
    actorId:identifier(row.actorId),actorName:text(row.actorName),kind:row.kind,
    action:text(row.action,8000),role:text(row.role,200),task:text(row.task,2000),
    evidenceRef:reference,outcome:text(row.outcome,256),assignmentId:identifier(row.assignmentId) };
}

function eventRows(rawEvents, identities, machines, asOfMs, excluded) {
  const groups = new Map();
  for (const [index, raw] of rawEvents.entries()) {
    const row = cleanEvent(raw,index,machines,asOfMs,excluded);
    if (!row) continue;
    const key = JSON.stringify([row.source,row.sourceId,row.machineId,row.id]);
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(row);
  }
  const strong = [], indications = [], unattributed = [];
  for (const values of groups.values()) {
    if (new Set(values.map(value => usageDigest(value))).size > 1) {
      for (const value of values) excluded.add('EVENT_ID_CONFLICT',value);
      continue;
    }
    const event=values[0];
    for (const duplicate of values.slice(1)) excluded.add('DUPLICATE_EVENT',duplicate);
    if (event.source==='usage') { indications.push({...event,reason:'USAGE_NOT_ACTIVITY'}); continue; }
    if (!STRONG.has(event.kind)) { indications.push(event); continue; }
    if (!event.evidenceRef) { indications.push({...event,reason:'ACTION_EVIDENCE_MISSING'}); continue; }
    const actor=identities.resolve(event.actorId,event.actorName);
    if (!actor.id) { unattributed.push({...event,reason:actor.reason}); continue; }
    strong.push({...event,actorId:actor.id,identityBasis:actor.basis});
  }
  const newest=(a,b)=>Date.parse(b.occurredAt)-Date.parse(a.occurredAt) ||
    compare(JSON.stringify([a.source,a.sourceId,a.id,a.machineId]),JSON.stringify([b.source,b.sourceId,b.id,b.machineId]));
  return {strong:strong.sort(newest),indications:indications.sort(newest),unattributed:unattributed.sort(newest)};
}

function actionView(event, timezone, localClock) {
  return event ? {...event,localTime:localClock(event.occurredAt),timeZone:timezone} : null;
}
function windowRows(roster, asOfMs, events = null) {
  return WINDOWS.map(minutes=>{
    const fromMs=asOfMs-minutes*60000;
    const ids=events ? new Set(events.filter(event=>Date.parse(event.occurredAt)>=fromMs).map(event=>event.actorId)) : null;
    const rows=roster.filter(row=>ids ? ids.has(row.id) : row.windows.includes(minutes));
    return {minutes,from:iso(fromMs),to:iso(asOfMs),mothers:rows.filter(row=>row.sessionType==='mother').length,
      daughters:rows.filter(row=>row.sessionType==='daughter').length,unknown:rows.filter(row=>row.sessionType==='unknown').length,total:rows.length};
  });
}
function rosterRows(events, identities, asOfMs, timezone, localClock) {
  const groups=new Map();
  for (const event of events) {
    if (!groups.has(event.actorId)) groups.set(event.actorId,[]);
    groups.get(event.actorId).push(event);
  }
  return [...groups].map(([id,own])=>{
    const known=identities.views.get(id);
    const base=known ?? {id,name:own[0].actorName ?? id,nameStatus:own[0].actorName?'event-label':'unknown',
      sessionType:'unknown',parentId:null,parentName:null,parentNameClaim:null,parentage:'unknown',aliases:[],identityEvidence:[]};
    return {...base,machines:unique(own.map(event=>event.machineId)),roles:unique(own.map(event=>event.role).filter(Boolean)),
      tasks:unique(own.map(event=>event.task).filter(Boolean)),
      lastAction:actionView(own[0],timezone,localClock),
      lastVerifiedResult:actionView(own.find(event=>event.kind==='verified_result'),timezone,localClock),
      windows:WINDOWS.filter(minutes=>Date.parse(own[0].occurredAt)>=asOfMs-minutes*60000),
      evidence:own.map(({id: eventId,source,sourceId,machineId,occurredAt,kind,evidenceRef})=>
        ({eventId,source,sourceId,machineId,occurredAt,kind,evidenceRef}))};
  }).sort((a,b)=>compare(a.id,b.id));
}

function retentionEvidence(raw, from, to) {
  if (!['retainedFrom','retainedTo','missingIntervals'].some(key=>Object.hasOwn(raw,key))) return null;
  const retainedFrom=ms(raw.retainedFrom),retainedTo=ms(raw.retainedTo);
  const noSpan=raw.retainedFrom===null&&raw.retainedTo===null;
  let invalid=!noSpan&&(retainedFrom===null||retainedTo===null||retainedTo<retainedFrom);
  const gaps=[];
  if (!Array.isArray(raw.missingIntervals)||raw.missingIntervals.length>256) invalid=true;
  else for (const gap of raw.missingIntervals) {
    const start=ms(gap?.from),end=ms(gap?.to);
    if (!record(gap)||start===null||end===null||start>end||start<from||end>to) {invalid=true;continue;}
    gaps.push({from:iso(start),to:iso(end),reason:text(gap.reason,2000)??'HISTORY_INTERVAL_UNVERIFIED',bounds:'inclusive'});
  }
  return {status:invalid?'invalid':'reported',retainedFrom:retainedFrom===null?null:iso(retainedFrom),
    retainedTo:retainedTo===null?null:iso(retainedTo),bounds:'inclusive',missingIntervals:gaps,
    completeHistoryProven:false};
}

function coverageRows(rawRows, machineIds, asOfMs, excluded) {
  const fromMs=asOfMs-3600000, normalized=[], current=[];
  for (const [index,raw] of rawRows.entries()) {
    if (!record(raw) || !machineIds.includes(identifier(raw.machineId)) || !ALL_SOURCES.has(raw.source) ||
      !['complete','partial','unavailable'].includes(raw.status)) {
      excluded.add('COVERAGE_INVALID',{index,source:raw?.source}); continue;
    }
    const from=ms(raw.from),to=ms(raw.to),ref=evidence(raw);
    if (from===null || to===null || to<from) {
      const observation={machineId:identifier(raw.machineId),source:raw.source,status:'unavailable',
        from:null,to:null,reason:'COVERAGE_INTERVAL_INVALID',evidenceRef:ref};
      normalized.push(observation); current.push(observation); continue;
    }
    const retention=retentionEvidence(raw,from,to);
    const downgrade=!ref?'COVERAGE_EVIDENCE_MISSING':retention?.status==='invalid'?'RETENTION_METADATA_INVALID':
      count(raw.counts?.omittedEvents)>0?'NORMALIZED_EVENTS_OMITTED':
      count(raw.counts?.unknownTime)>0?'SOURCE_RECORD_TIMES_UNKNOWN':
      retention?.missingIntervals.length?'RETENTION_GAPS_REPORTED':null;
    const status=raw.status==='complete'&&downgrade?'partial':raw.status;
    const observation={machineId:identifier(raw.machineId),source:raw.source,status,from,to,
      reason:status!==raw.status?downgrade:text(raw.reason,2000),evidenceRef:ref,
      counts:record(raw.counts)?Object.fromEntries(['records','inWindow','strong','excluded','unattributed','omittedOutputs',
        'outsideWindow','unknownTime','missingOutputs','emittedEvents','omittedEvents']
        .map(key=>[key,count(raw.counts[key])])):null,
      retention};
    normalized.push(observation);
    if (to>=fromMs&&from<=asOfMs) {
      // Preserve whole-observation uncertainty while evaluating its retained contribution to this hour.
      const retainedCurrent=raw.status==='complete'&&downgrade==='RETENTION_GAPS_REPORTED'&&
        Date.parse(retention.retainedFrom)<=Math.max(from,fromMs)&&
        Date.parse(retention.retainedTo)>=Math.min(to,asOfMs)&&
        !retention.missingIntervals.some(gap=>Date.parse(gap.to)>=fromMs&&Date.parse(gap.from)<=asOfMs);
      current.push(retainedCurrent?{...observation,status:'complete'}:observation);
    }
  }
  const rows=[];
  for (const machineId of machineIds) for (const source of SOURCES) {
    const own=normalized.filter(row=>row.machineId===machineId&&row.source===source);
    const relevant=current.filter(row=>row.machineId===machineId&&row.source===source);
    const intervals=relevant.filter(row=>row.status==='complete')
      .map(row=>[Math.max(row.from,fromMs),Math.min(row.to,asOfMs)]).sort((a,b)=>a[0]-b[0]||a[1]-b[1]);
    const merged=[];
    for (const interval of intervals) {
      if (merged.length && interval[0]<=merged.at(-1)[1]+1) merged.at(-1)[1]=Math.max(merged.at(-1)[1],interval[1]);
      else merged.push([...interval]);
    }
    const reasons=unique(own.filter(row=>row.status!=='complete').map(row=>row.reason || 'SOURCE_'+row.status.toUpperCase()));
    const currentReasons=unique(relevant.filter(row=>row.status!=='complete').map(row=>row.reason || 'SOURCE_'+row.status.toUpperCase()));
    const missing=own.length===0?'SOURCE_NOT_OBSERVED':currentReasons[0]??'HISTORY_INTERVAL_NOT_COVERED';
    const gaps=[];let cursor=fromMs;
    for (const [start,end] of merged) {
      if (cursor<start) gaps.push({machineId,source,from:iso(cursor),to:iso(start-1),reason:missing,bounds:'inclusive'});
      cursor=Math.max(cursor,end+1);
    }
    if (cursor<=asOfMs) gaps.push({machineId,source,from:iso(cursor),to:iso(asOfMs),reason:missing,bounds:'inclusive'});
    const status=!gaps.length&&relevant.every(row=>row.status==='complete')?'complete':
      !relevant.length||relevant.every(row=>row.status==='unavailable')?'unavailable':'partial';
    rows.push({machineId,source,status,reasons:own.length?reasons:['SOURCE_NOT_OBSERVED'],
      coveredIntervals:merged.map(([from,to])=>({from:iso(from),to:iso(to),bounds:'inclusive'})),
      evidenceRefs:unique(own.map(row=>row.evidenceRef).filter(Boolean)),
      observations:own.map(row=>({from:row.from===null?null:iso(row.from),to:row.to===null?null:iso(row.to),
        status:row.status,reason:row.reason,evidenceRef:row.evidenceRef,counts:row.counts??null,retention:row.retention??null,
        countsScope:'producer-reported source records; observations may overlap, not agent counts'})),gaps});
  }
  return {complete:machineIds.length>0&&rows.every(row=>row.status==='complete'),observedMinimum:true,
    from:iso(fromMs),to:iso(asOfMs),bounds:'inclusive',requiredSources:[...SOURCES],
    expectedSources:rows.length,completeSources:rows.filter(row=>row.status==='complete').length,
    partialSources:rows.filter(row=>row.status==='partial').length,unavailableSources:rows.filter(row=>row.status==='unavailable').length,
    sources:rows,gaps:rows.flatMap(row=>row.gaps),
    auxiliary:normalized.filter(row=>row.source==='usage').map(row=>({...row,from:row.from===null?null:iso(row.from),to:row.to===null?null:iso(row.to)})),
    reasons:machineIds.length?[]:['MACHINES_NOT_DECLARED']};
}

const OPEN_TASK_STATES = new Set(['open','in_progress','waiting','blocked','awaiting_author','cancelled']);
const OPEN_WORK_SCOPE = 'non-completed tasks in the supplied authority snapshot';
const taskText = value => typeof value === 'string' && value.trim() && value.length <= 10000 ? value : null;
const declaredAction = value => typeof value === 'string' ? value : null;
const uncertainOpenTask = (id,refs,reason) => ({id,revision:null,state:null,title:null,declaredNextAction:null,
  assignmentState:'unknown',assignmentObservedAt:null,lastKnownAssignment:null,assignmentAtCutoff:'unknown',
  evidenceRef:null,evidenceRefs:unique(refs.filter(Boolean)),issues:[reason]});

function openTaskRow(raw, {observedAt,ref,fresh,asOfMs,freshnessMinutes}) {
  const id=text(raw?.id,2000);
  if (!record(raw)||!id||id.trim()!==id) return null;
  const issues=[];
  const nullable=(value,clean,reason)=>{
    const result=clean(value);
    if (value!==undefined&&value!==null&&result===null) issues.push(reason);
    return result;
  };
  const revision=nullable(raw.revision,value=>Number.isSafeInteger(value)&&value>0?value:null,'TASK_REVISION_INVALID');
  const state=text(raw.state,100);
  if (!OPEN_TASK_STATES.has(state)) issues.push(state==='completed'?'COMPLETED_TASK_IN_OPEN_LIST':'TASK_STATE_UNKNOWN');
  const title=nullable(raw.title,taskText,'TASK_TITLE_INVALID');
  const declaredNextAction=nullable(raw.declaredNextAction,declaredAction,'TASK_NEXT_ACTION_INVALID');
  const assignmentObservedAt=stamp(raw.assignmentObservedAt);
  const observationValid=assignmentObservedAt!==null&&observedAt!==null&&
    ms(assignmentObservedAt)<=ms(observedAt)&&ms(assignmentObservedAt)<=asOfMs;
  if (!observationValid) issues.push('TASK_ASSIGNMENT_OBSERVATION_INVALID');
  else if (asOfMs-ms(assignmentObservedAt)>freshnessMinutes*60000) issues.push('TASK_ASSIGNMENT_OBSERVATION_STALE');
  let assignmentState=['live','expired','unassigned','unknown'].includes(raw.assignmentState)?raw.assignmentState:'unknown';
  if (!['live','expired','unassigned','unknown'].includes(raw.assignmentState)) issues.push('TASK_ASSIGNMENT_STATE_INVALID');
  let lastKnownAssignment=null;
  if (['live','expired'].includes(assignmentState)) {
    const value=raw.lastKnownAssignment,assignmentId=identifier(value?.id),sessionUuid=identifier(value?.sessionUuid);
    const expiresAt=stamp(value?.expiresAt);
    const unnamedExpired=assignmentState==='expired'&&value?.id===null&&observationValid&&
      expiresAt!==null&&ms(expiresAt)<=ms(assignmentObservedAt)&&Number.isSafeInteger(value.generation)&&
      value.generation>=0&&value.generation<Number.MAX_SAFE_INTEGER&&value.generation===raw.assignmentGeneration;
    if (!record(value)||(!assignmentId&&!unnamedExpired)||!sessionUuid||!UUID.test(sessionUuid)||!expiresAt) {
      issues.push('TASK_LAST_ASSIGNMENT_INVALID'); assignmentState='unknown';
    } else {
      const generation=unnamedExpired?value.generation:
        nullable(value.generation,v=>Number.isSafeInteger(v)&&v>0?v:null,'TASK_ASSIGNMENT_GENERATION_INVALID');
      lastKnownAssignment={id:assignmentId,generation,sessionUuid,name:nullable(value.name,v=>text(v,2000),'TASK_HOLDER_NAME_INVALID'),expiresAt,
        ...(value.preparation===true?{preparation:true}:{})};
      if (observationValid&&((assignmentState==='live')!==(ms(expiresAt)>ms(assignmentObservedAt)))) {
        issues.push('TASK_ASSIGNMENT_STATE_CONFLICT'); assignmentState='unknown';
      }
    }
  } else if (raw.lastKnownAssignment!==undefined&&raw.lastKnownAssignment!==null) {
    issues.push('TASK_UNEXPECTED_LAST_ASSIGNMENT'); assignmentState='unknown';
  }
  const taskRef=evidence(raw)??ref;
  const taskFresh=fresh&&observationValid&&asOfMs-ms(assignmentObservedAt)<=freshnessMinutes*60000&&Boolean(taskRef);
  const assignmentAtCutoff=!taskFresh||assignmentState==='unknown'?'unknown':
    assignmentState==='unassigned'?'unassigned':ms(lastKnownAssignment.expiresAt)>asOfMs?'live-lease':'expired-lease';
  return {id,revision,state,title,declaredNextAction,assignmentState,assignmentObservedAt,
    lastKnownAssignment,assignmentAtCutoff,evidenceRef:taskRef,evidenceRefs:taskRef?[taskRef]:[],issues};
}

function roleOpenWork(raw, context) {
  const {activeTasks,observedAt,ref,eligible,fresh,conflict}=context;
  const declared=record(raw.openTasksCoverage)?raw.openTasksCoverage:null;
  const supplied=Array.isArray(raw.openTasks)&&raw.openTasks.length<=10000;
  const reported=declared?{status:['complete','partial','unavailable'].includes(declared.status)?declared.status:'unavailable',
    expected:count(declared.expected),returned:count(declared.returned),omitted:count(declared.omitted),
    scope:text(declared.scope,2000)}:null;
  const reasons=[];
  if (!supplied) reasons.push(raw.openTasks===undefined?'OPEN_TASKS_NOT_SUPPLIED':'OPEN_TASKS_INVALID');
  if (!declared) reasons.push('OPEN_TASK_COVERAGE_NOT_DECLARED');
  if (!eligible) reasons.push('OPEN_TASK_OBSERVATION_UNVERIFIED');
  else if (!fresh&&!conflict) reasons.push('OPEN_TASK_OBSERVATION_STALE');
  if (conflict) reasons.push('ROLE_OBSERVATION_CONFLICT');
  if (activeTasks===null) reasons.push('OPEN_TASK_EXPECTED_COUNT_UNKNOWN');
  const grouped=new Map();
  if (supplied) for (const rawTask of raw.openTasks) {
    const task=openTaskRow(rawTask,context);
    if (!task) {reasons.push('OPEN_TASK_INVALID');continue;}
    if (task.state==='completed') {reasons.push('COMPLETED_TASK_IN_OPEN_LIST');continue;}
    if (task.issues.length) reasons.push('OPEN_TASK_METADATA_UNCERTAIN');
    if (!grouped.has(task.id)) grouped.set(task.id,[]);
    grouped.get(task.id).push(task);
  }
  let openTasks=[];
  for (const [id,rows] of grouped) {
    if (rows.length>1) reasons.push('DUPLICATE_OPEN_TASK_ID');
    if (new Set(rows.map(usageDigest)).size>1) {
      reasons.push('OPEN_TASK_ID_CONFLICT');
      openTasks.push(uncertainOpenTask(id,rows.flatMap(row=>row.evidenceRefs),'TASK_ID_CONFLICT'));
    } else openTasks.push(rows[0]);
  }
  const conflictingObservations=[];
  let anyList=supplied;
  if (conflict) {
    const alternatives=new Map();
    for (const observation of context.alternatives??[]) {
      const observationRef=evidence(observation);
      const hasList=Array.isArray(observation.openTasks)&&observation.openTasks.length<=10000;
      anyList=anyList||hasList;
      const taskIds=[];
      if (hasList) for (const task of observation.openTasks) {
        const id=text(task?.id,2000);
        if (!record(task)||!id||id.trim()!==id) {reasons.push('OPEN_TASK_INVALID');continue;}
        if (task.state==='completed') {reasons.push('COMPLETED_TASK_IN_OPEN_LIST');continue;}
        taskIds.push(id);
        if (!alternatives.has(id)) alternatives.set(id,[]);
        alternatives.get(id).push(evidence(task)??observationRef);
      }
      conflictingObservations.push({observedAt:stamp(observation.observedAt),evidenceRef:observationRef,
        activeTasks:count(observation.activeTasks),listSupplied:hasList,taskIds:unique(taskIds),
        reportedStatus:text(observation.openTasksCoverage?.status,100),
        reportedScope:text(observation.openTasksCoverage?.scope,2000)});
    }
    openTasks=[...alternatives].map(([id,refs])=>uncertainOpenTask(id,refs,'ROLE_OBSERVATION_CONFLICT'));
  }
  openTasks.sort((a,b)=>compare(a.id,b.id));
  if (supplied&&(activeTasks===null||activeTasks!==openTasks.length)) reasons.push('OPEN_TASK_COUNT_MISMATCH');
  if (reported) {
    if (reported.status!=='complete') reasons.push('OPEN_TASK_COVERAGE_'+reported.status.toUpperCase());
    if (reported.scope!==OPEN_WORK_SCOPE) reasons.push('OPEN_TASK_SCOPE_UNVERIFIED');
    if (!supplied||reported.expected!==activeTasks||reported.returned!==raw.openTasks.length||
      reported.returned!==openTasks.length||reported.omitted!==0) reasons.push('OPEN_TASK_REPORTED_COUNT_MISMATCH');
  }
  const status=!anyList?'unavailable':reasons.length?'partial':'complete';
  return {openTasks,openTasksCoverage:{status,expected:conflict?null:activeTasks,returned:openTasks.length,
    omitted:!conflict&&supplied&&activeTasks!==null&&activeTasks>=openTasks.length?activeTasks-openTasks.length:null,
    scope:OPEN_WORK_SCOPE,observedAt,evidenceRef:conflict?null:ref,reported,conflictingObservations,reasons:unique(reasons)}};
}

function roleRows(rawRows, events, asOfMs, freshnessMinutes, timezone, localClock, excluded) {
  const groups=new Map();
  for (const [index,raw] of rawRows.entries()) {
    if (!record(raw)||(raw.id!==null&&!text(raw.id,200))) {excluded.add('ROLE_INVALID',{index});continue;}
    if (!groups.has(raw.id))groups.set(raw.id,[]);
    groups.get(raw.id).push(raw);
  }
  const result=[];
  for (const [id,rows] of groups) {
    const eligible=rows.filter(row=>ms(row.observedAt)!==null&&ms(row.observedAt)<=asOfMs&&evidence(row));
    eligible.sort((a,b)=>ms(b.observedAt)-ms(a.observedAt));
    const raw=eligible[0]??rows[0],observedAt=stamp(raw.observedAt),ref=evidence(raw);
    const ties=eligible.filter(row=>ms(row.observedAt)===ms(eligible[0]?.observedAt));
    const meaning=row=>({holders:row.holders,status:row.status,activeTasks:row.activeTasks,
      unassignedTasks:row.unassignedTasks,expiredAssignments:row.expiredAssignments,
      unknownAssignments:row.unknownAssignments,criticality:row.criticality,
      openTasks:row.openTasks,openTasksCoverage:row.openTasksCoverage,
      openTasksEvidenceRef:Array.isArray(row.openTasks)?evidence(row):null});
    const conflict=new Set(ties.map(row=>usageDigest(meaning(row)))).size>1;
    const fresh=!conflict&&eligible.length>0&&asOfMs-ms(observedAt)<=freshnessMinutes*60000;
    const holders=[];
    for (const h of Array.isArray(raw.holders)?raw.holders:[]) {
      const sessionUuid=identifier(h?.sessionUuid);
      if (!sessionUuid)continue;
      const taskIds=unique((Array.isArray(h.taskIds)?h.taskIds:[]).map(value=>text(value,2000)).filter(Boolean));
      const expiresAt=stamp(h.expiresAt);
      const assignmentId=identifier(h.assignmentId);
      const taskMatches=event=>event.actorId===sessionUuid&&
        (taskIds.length?taskIds.includes(event.task):(id!==null&&event.role===id));
      const recentTaskAction=events.find(taskMatches);
      const assignmentAction=assignmentId?events.find(event=>taskMatches(event)&&event.assignmentId===assignmentId):null;
      const isRecent=event=>Boolean(fresh&&expiresAt!==null&&ms(expiresAt)>asOfMs&&event&&
        asOfMs-ms(event.occurredAt)<=freshnessMinutes*60000);
      const recent=isRecent(recentTaskAction);
      holders.push({sessionUuid,name:text(h.name),taskIds,expiresAt,assignmentId,
        activityStatus:recent?'recent-action-observed':'unknown',
        activityBinding:recent?(taskIds.length?'actor-and-task':'actor-and-role'):null,
        assignmentActivityStatus:isRecent(assignmentAction)?'confirmed':'unknown',
        lastAction:actionView(recentTaskAction,timezone,localClock),
        lastAssignmentAction:actionView(assignmentAction,timezone,localClock)});
    }
    const activeTasks=count(raw.activeTasks),unassignedTasks=count(raw.unassignedTasks),
      expiredAssignments=count(raw.expiredAssignments),unknownAssignments=count(raw.unknownAssignments);
    const uncertain=conflict||!fresh||unknownAssignments===null||unknownAssignments>0||
      raw.status==='unknown'||activeTasks===null||unassignedTasks===null||expiredAssignments===null;
    let pickupRequired=null,pickupState='unknown';
    if (fresh&&activeTasks===0&&!uncertain) {pickupRequired=false;pickupState='closed-no-work';}
    else if (fresh&&unassignedTasks>0) {pickupRequired=true;pickupState='required';}
    else if (fresh&&expiredAssignments>0)pickupState='review-expired';
    else if (!uncertain&&holders.length) {
      if (holders.every(holder=>holder.assignmentActivityStatus==='confirmed')){pickupRequired=false;pickupState='covered';}
      else pickupState='verify-holder';
    }
    result.push({id,title:text(raw.title)??id??'Unclassified work',classification:id===null?'unclassified-work':'role',
      criticality:id!==null&&['critical','high','normal','low'].includes(raw.criticality)?raw.criticality:null,
      configured:id!==null&&raw.configured===true,status:text(raw.status,100)??'unknown',
      activeTasks,unassignedTasks,expiredAssignments,unknownAssignments,holders,
      ...roleOpenWork(raw,{activeTasks,observedAt,ref,eligible:eligible.length>0,fresh,conflict,alternatives:ties,asOfMs,freshnessMinutes}),
      observedAt,evidenceRef:ref,assignmentFresh:fresh,assignmentStatus:conflict?'conflict':eligible.length?'observed':'unknown',
      pickupRequired,pickupState,activityWindowMinutes:freshnessMinutes,
      note:'Recent actor/task actions do not verify a newer assignment without matching assignment IDs. No still-running session or reassignment is inferred.'});
  }
  const priority={critical:0,high:1,normal:2,low:3};
  return result.sort((a,b)=>(priority[a.criticality]??4)-(priority[b.criticality]??4)||compare(a.id??'',b.id??''));
}

function roleCatalogueCoverage(input, roles, asOfMs, freshnessMinutes) {
  const raw = record(input.roleCoverage) ? input.roleCoverage : null;
  const observedRoles = roles.filter(row=>row.id!==null).length;
  const observedRows = roles.length, unclassifiedWorkRows = observedRows-observedRoles;
  const unavailable = reason => ({ status: 'unavailable', expectedRoles: null, observedRoles, observedRows, unclassifiedWorkRows,
    observedAt: null, evidenceRef: null, reason, detail: null });
  if (!raw) return { ...unavailable(observedRoles ? 'ROLE_CATALOGUE_COVERAGE_NOT_DECLARED' : 'ROLE_CATALOGUE_NOT_SUPPLIED'),
    status: observedRoles ? 'partial' : 'unavailable' };
  const expectedRoles = count(raw.expectedRoles), observedAt = stamp(raw.observedAt), ref = evidence(raw);
  if (!observedAt || ms(observedAt) > asOfMs || !ref)
    return { ...unavailable('ROLE_CATALOGUE_OBSERVATION_UNVERIFIED'), expectedRoles, observedAt, evidenceRef: ref };
  let status = ['complete','partial','unavailable'].includes(raw.status) ? raw.status : 'unavailable';
  let reason = status === 'complete' ? null : 'ROLE_CATALOGUE_' + status.toUpperCase();
  if (status === 'complete' && (expectedRoles === null || expectedRoles !== observedRoles)) {
    status = 'partial'; reason = 'ROLE_CATALOGUE_COUNT_MISMATCH';
  }
  if (status === 'complete' && asOfMs - ms(observedAt) > freshnessMinutes * 60000) {
    status = 'partial'; reason = 'ROLE_CATALOGUE_STALE';
  }
  return { status, expectedRoles, observedRoles, observedRows, unclassifiedWorkRows, observedAt, evidenceRef: ref, reason, detail: text(raw.reason,2000) };
}

/** Pure projection of explicitly supplied, normalized evidence; no file, store, lease or process access. */
export function buildAgentCensus(input, {asOf,timezone='UTC',freshnessMinutes=30}={}) {
  checkInput(input);
  const normalized=stamp(asOf);
  requireValue(normalized!==null,'CENSUS_TIME_INVALID','A fixed explicit as-of time with time zone is required.');
  requireValue(Number.isFinite(freshnessMinutes)&&freshnessMinutes>0&&freshnessMinutes<=60,
    'CENSUS_FRESHNESS_INVALID','Role activity freshness must be greater than zero and at most 60 minutes.');
  const asOfMs=Date.parse(normalized),localClock=displayClock(timezone),excluded=exclusions();
  const machines=input.machines.map(identifier).sort(compare);
  const identities=identitiesFor(input.identities??[],asOfMs,excluded);
  const activity=eventRows(input.events??[],identities,new Set(machines),asOfMs,excluded);
  const roster=rosterRows(activity.strong,identities,asOfMs,timezone,localClock);
  const coverage=coverageRows(input.coverage??[],machines,asOfMs,excluded);
  const roles=roleRows(input.roles??[],activity.strong,asOfMs,freshnessMinutes,timezone,localClock,excluded);
  const report={schema:AGENT_CENSUS_SCHEMA,projectId:input.projectId,asOf:normalized,timezone,freshnessMinutes,
    windows:windowRows(roster,asOfMs),roster,roles,roleCoverage:roleCatalogueCoverage(input,roles,asOfMs,freshnessMinutes),coverage,excluded:excluded.result,
    unknownActivity:{unattributedEvents:activity.unattributed,indications:activity.indications,
      counts:{unattributed:activity.unattributed.length,indications:activity.indications.length,
        heartbeat:activity.indications.filter(row=>row.kind==='heartbeat').length,
        statusPoll:activity.indications.filter(row=>row.kind==='status_poll').length,
        fileIndication:activity.indications.filter(row=>row.kind==='file_indication').length},
      identityConflicts:identities.conflicts},
    byMachine:machines.map(machineId=>({machineId,windows:windowRows(roster,asOfMs,activity.strong.filter(row=>row.machineId===machineId))})),
    byWorkstream:unique(activity.strong.map(row=>row.role).filter(Boolean)).map(role=>({role,windows:windowRows(roster,asOfMs,activity.strong.filter(row=>row.role===role))})),
    limits:{observedActivityIsLiveSession:false,heartbeatIsAction:false,fileTimeIsAction:false,
      overlappingSubtotals:true,automaticActions:false,inputScope:'declared-machines-and-evidence'}};
  return {...report,snapshot:usageDigest(report)};
}

function verifyReport(report) {
  requireValue(record(report)&&report.schema===AGENT_CENSUS_SCHEMA&&typeof report.snapshot==='string',
    'CENSUS_REPORT_INVALID','Use a complete agent census report.');
  const {snapshot,...body}=report;
  requireValue(usageDigest(body)===snapshot,'CENSUS_SNAPSHOT_MISMATCH','The census changed; recompute one complete observation.');
}

export function censusSummary(report) {
  verifyReport(report);
  const result={ok:true,schema:AGENT_CENSUS_SCHEMA,projectId:report.projectId,asOf:report.asOf,timezone:report.timezone,
    snapshot:report.snapshot,windows:report.windows,rosterCount:report.roster.length,
    coverage:{complete:report.coverage.complete,observedMinimum:true,expectedSources:report.coverage.expectedSources,
      completeSources:report.coverage.completeSources,gaps:report.coverage.gaps.length},
    roles:{coverage:report.roleCoverage.status,coverageReason:report.roleCoverage.reason,expectedRoles:report.roleCoverage.expectedRoles,
      total:report.roles.length,configured:report.roles.filter(row=>row.configured).length,
      unclassifiedWork:report.roles.filter(row=>row.id===null).length,pickupRequired:report.roles.filter(row=>row.pickupRequired===true).length,
      uncertain:report.roles.filter(row=>row.pickupRequired===null).length},
    unknownActivity:{scope:'supplied-normalized-events',...report.unknownActivity.counts,identityConflicts:report.unknownActivity.identityConflicts.length},
    excluded:report.excluded.total,
    pages:{sections:['names','roster','roles','coverage','excluded','unknownActivity','byMachine','byWorkstream'],
      offsetUnit:'UTF-8-bytes',snapshotRequiredAfterFirstPage:true}};
  requireValue(bytes(result)<=MAX_OUTPUT_BYTES,'CENSUS_OUTPUT_LIMIT','The summary exceeds its output budget; use bounded detail pages.');
  return result;
}

function namedRosterRows(rows) {
  return rows.map(({aliases,identityEvidence,evidence,...named})=>({...named,evidenceCount:evidence.length}));
}

/** Reuse Usage's stable UTF-8 byte pages; the section document also pins the complete report. */
export function censusPage(report,{section='roster',offset=0,snapshot=null,limitBytes=900}={},fits=()=>true) {
  verifyReport(report);
  requireValue(typeof fits==='function','CENSUS_PAGE_INVALID','Use a callable census page fit predicate.');
  requireValue(['names','roster','roles','coverage','excluded','unknownActivity','byMachine','byWorkstream'].includes(section),
    'CENSUS_SECTION_INVALID','Select a census detail section.');
  requireValue(Number.isSafeInteger(limitBytes)&&limitBytes>=64&&limitBytes<=1200,
    'CENSUS_PAGE_INVALID','The page byte limit must be between 64 and 1200.');
  const selected=section==='names'?namedRosterRows(report.roster):report[section];
  const body={schema:'shift.agent-census-section.v1',projectId:report.projectId,asOf:report.asOf,
    reportSnapshot:report.snapshot,section,[section]:selected,
    ...(section==='names'?{timezone:report.timezone,fullEvidenceSection:'roster'}:{}),
    ...(section==='roles'?{roleCoverage:report.roleCoverage}:{})};
  const header={schema:'shift.agent-census-page.v1',projectId:report.projectId,asOf:report.asOf,
    reportSnapshot:report.snapshot,section,offsetUnit:'UTF-8-bytes'};
  const page=boundedUsagePage(body,{offset,snapshot},{maxBytes:MAX_OUTPUT_BYTES,
    fits:value=>Buffer.byteLength(value.chunk,'utf8')<=limitBytes&&bytes({...header,...value})<=MAX_OUTPUT_BYTES&&fits({...header,...value})});
  return {...header,...page};
}
