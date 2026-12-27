import type { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { canonicalJson } from '../canonical-json.mjs'
import { fail } from '../errors.mjs'
import { readClaim } from './file-state.mjs'

type Policy = { retainReviewerDecision?: unknown; revokedReviewerSessionIds?: unknown }
type Role = { id: string; scope: string; resource?: string | null }
type Reviewer = { sessionUuid: string }
type Basis = {
  role: string
  sessionUuid: string
  expiresMs: number
  task: string
  assignment: string
  generation: number
  scope: string
  resource: string | null
}
type Grant = { sessionUuid: string; seat: Basis | null; record: string; manifest: string | null }
type RecordPin = {
  ref: string
  reviewedAt: string
  reviewer: Reviewer
  holderSessionUuid: string
  taskId: string
  decision: string
}
type Write = { operation:'record'; seat:Basis | null; manifest:string|null; retain:boolean } |
  { operation:'consume'; proof?:Grant }

function denied():never {
  fail('NOT_AUTHORIZED','No current grant matches the authority recorded at decision time. Request a fresh review.')
}
export function reviewSettings(policy?:Policy) {
  if(policy?.retainReviewerDecision!==undefined && typeof policy.retainReviewerDecision!=='boolean')
    fail('INVALID_MANUAL_REVIEW_POLICY','retainReviewerDecision must be a boolean.')
  const list=policy?.revokedReviewerSessionIds
  if(list===undefined)return []
  if(!Array.isArray(list) || list.length>256 ||
    !Array.from(list).every((id:unknown)=>typeof id==='string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)))
    fail('INVALID_MANUAL_REVIEW_POLICY','revokedReviewerSessionIds requires at most 256 session UUIDs.')
  return (list as string[]).map(id=>id.toLowerCase())
}
export function reviewerPoolPolicy(roles:string[]|undefined,eligible:string[],active:Set<string>,policy?:Policy) {
  const revoked=reviewSettings(policy)
  const retain=policy?.retainReviewerDecision===true
  const base=roles??eligible
  return {eligible:eligible.filter(id=>!revoked.includes(id)),active,roleBased:roles!==undefined,
    separate:retain || roles!==undefined,policy:retain || revoked.length?{base,revoked,retain}:base}
}
export function assertSeparate(holder:string|null, actor:Reviewer) {
  if (!holder || holder.toLowerCase()===actor.sessionUuid.toLowerCase())
    fail('NOT_AUTHORIZED','The task holder cannot review it. A known holder and a separate reviewer are required.')
}
export function liveBasis(role:Role, task:{id:string; assignment:{id:string; generation:number}},
  lease:{sessionUuid:string; expiresMs:number}, retain:boolean) {
  return {role:role.id,sessionUuid:lease.sessionUuid,expiresMs:lease.expiresMs,
    ...(retain && {task:task.id,assignment:task.assignment.id,generation:task.assignment.generation,
      scope:role.scope,resource:role.resource??null})}
}

const key=(ref:string)=>'shift.reviewGrant.'+ref
const binding=(task:string)=>'shift.reviewManifest.'+task
const pin=(value:object)=>createHash('sha256').update(canonicalJson(value)).digest('hex')
export function manifest(db:DatabaseSync,task:string) {
  const submitted=readClaim(db,task,true)
  return submitted?pin(submitted):null
}
function available(db:DatabaseSync,record:RecordPin):Grant|null {
  if(!record || record.decision!=='accepted')return null
  const row=db.prepare('SELECT value FROM meta WHERE key=?').get(key(record.ref))
  if(!row)return null
  const proof=JSON.parse(String(row.value)) as Grant
  const pending=manifest(db,record.taskId)
  if(proof.record!==pin(record) || proof.sessionUuid!==record.reviewer.sessionUuid ||
      record.holderSessionUuid.toLowerCase()===proof.sessionUuid.toLowerCase() ||
      (pending!==null && pending!==proof.manifest))return null
  return proof
}
// The default policy checks a live reviewer. It still needs evidence that
// the reviewer saw this submission. A content pin cannot grant a role.
export function matchesSubmission(db:DatabaseSync,record:RecordPin) {
  const pending=manifest(db,record.taskId)
  if(pending===null)return true
  const row=db.prepare('SELECT value FROM meta WHERE key=?').get(binding(record.taskId))
  if(row?.value===pin({record,manifest:pending}))return true
  // A project may have switched back to live review after the decision.
  return available(db,record)!==null
}
export function readProof(db:DatabaseSync,record:RecordPin) {
  const proof=available(db,record)
  if(!proof)return null
  if(proof.seat!==null) {
    const s=proof.seat
    if(!s?.task || !s.assignment || !Number.isSafeInteger(s.generation) || s.generation<1 ||
      s.sessionUuid!==proof.sessionUuid || !Number.isSafeInteger(s.expiresMs) ||
      !(Date.parse(record.reviewedAt)<s.expiresMs)) return null
  }
  return proof
}
export function authorizedGrant(proof:Grant|null,roles:string[]|undefined,resolve:(id:string)=>Role|null) {
  if(!proof)return null
  const seat=proof.seat
  if(!roles)return seat===null?proof:null
  if(!seat || !roles.includes(seat.role))return null
  const role=resolve(seat.role)
  return role && role.id===seat.role && role.scope===seat.scope &&
    (role.resource??null)===seat.resource?proof:null
}
export function consumeGrant(proof:Grant|null) {
  if(!proof)denied()
  const seat=proof.seat
  return {proof,reviewerSeat:seat?{role:seat.role,sessionUuid:seat.sessionUuid,atDecision:true}:null}
}

// No caller-supplied evidence can create this proof. The native commit has
// already pinned the assignment row, deadline, policy and the permanent event.
export function commitReview(db:DatabaseSync, write:Write, record:RecordPin) {
  if(write.operation==='consume'){
    if(write.proof){
      const current=readProof(db,record)
      if(!current || pin(write.proof)!==pin(current))denied()
    }else if(!matchesSubmission(db,record)){
      fail('VERIFICATION_STALE','The submitted set changed. Request a fresh review.')
    }
    return
  }
  if(manifest(db,record.taskId)!==write.manifest)
    fail('VERIFICATION_STALE','The submitted set changed while reviewing.')
  if(record.decision!=='accepted')return
  if(!write.retain){
    if(write.manifest!==null)
      db.prepare('INSERT INTO meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
        .run(binding(record.taskId),pin({record,manifest:write.manifest}))
    return
  }
  const proof:Grant={sessionUuid:record.reviewer.sessionUuid,seat:write.seat,record:pin(record),manifest:write.manifest}
  db.prepare('INSERT INTO meta(key,value) VALUES (?,?)').run(key(record.ref),JSON.stringify(proof))
}

export function reviewAdvice(proof:Grant|null, roles:Map<string,Role>, policy:string[]|undefined,
  admitted:(id:string,seat:Basis|null)=>boolean) {
  const grant=authorizedGrant(proof,policy,id=>roles.get(id)??null)
  return !!grant && admitted(grant.sessionUuid,grant.seat)
}
