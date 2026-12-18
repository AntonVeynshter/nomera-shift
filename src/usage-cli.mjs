import { requireValue } from './errors.mjs';
import { createExecutionContext, requireExecutionBudget } from './execution-context.mjs';
import { discoverProject } from './profile-composition.mjs';
import { readUsage } from './usage-ledger.mjs';
import { createUsageImport, usageImportFailureValue } from './usage-import.mjs';
import { createUsageExport, usageExportFailureValue } from './usage-export.mjs';
export { exportUsageReport } from './usage-export.mjs';
import { USAGE_DIMENSIONS } from './usage-report.mjs';
import { readUsageReport, boundedUsageBrief, boundedUsageStatus, boundedUsagePage, boundedComparison } from './usage-service.mjs';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const filterFlags={from:'from',to:'to',provider:'provider',model:'model',client:'client','agent-filter':'agentId',
  session:'sessionId',role:'role',task:'taskId',run:'runId',attempt:'attemptId',machine:'machineId',phase:'phase',quality:'quality'};
const common=['project','agent-id','agent','help'];
const selection=[...Object.keys(filterFlags),'group-by','outcomes'];
const options={status:[],summary:selection,import:['source'],page:[...selection,'offset','snapshot','format','report','comparison'],
  export:[...selection,'format'],compare:['outcomes']};
const output=value=>({output:JSON.stringify(value)+'\n',exitCode:0});
function actor(flags,env) {
 const id=flags['agent-id']||env.NOMERA_SHIFT_SESSION_ID;
 requireValue(typeof id==='string'&&UUID.test(id),'AGENT_ID_REQUIRED','Provide your own session UUID with --agent-id or NOMERA_SHIFT_SESSION_ID.');
 return id.toLowerCase();
}
function safeError(error) {
 const retained=usageImportFailureValue(error)||usageExportFailureValue(error);
 if(retained)return {output:JSON.stringify(retained)+'\n',exitCode:1};
 const code=typeof error?.code==='string'&&/^[A-Z][A-Z0-9_]{1,79}$/.test(error.code)?error.code:'USAGE_INTERNAL_ERROR';
 // Never pass driver stacks, source contents or raw filesystem paths to stdout.
 const message=error?.name==='ShiftError'&&typeof error.message==='string'&&Buffer.byteLength(error.message)<=512?error.message:'Usage operation failed; inspect the configured source and local permissions.';
 const result={ok:false,error:{code,message}};
 return {output:JSON.stringify(result)+'\n',exitCode:1};
}
export async function runUsageCLI({flags,positional},{cwd=process.cwd(),env=process.env,operationContext}={}) {
 try {
  if(flags.help||positional.length===1)return output({ok:true,schemaVersion:1,
   usage:['nomera-shift usage status --project PATH','nomera-shift usage import --source ID --project PATH --agent-id UUID',
    'nomera-shift usage summary [--from ISO --to ISO --task ID --group-by machineId] --project PATH',
    'nomera-shift usage page [--offset N --snapshot HASH --format json] --project PATH',
    'nomera-shift usage export --format json|csv --project PATH --agent-id UUID',
    'nomera-shift usage compare ID --outcomes yes --project PATH'],
   filters:Object.keys(filterFlags),readOnly:'status, summary, page and compare; --outcomes yes explicitly observes authoritative task inventory',
   accounting:'measured and estimated separate; unknown null; cost scenarios separate from bills'});
  const action=positional[1];
  requireValue(Object.hasOwn(options,action),'COMMAND_UNKNOWN','Unknown usage command. Run nomera-shift usage --help.');
  const allowed=new Set([...common,...options[action]]);
  for(const key of Object.keys(flags))requireValue(allowed.has(key),'OPTION_UNKNOWN','An option is not valid for this usage command.');
  requireValue(positional.length===(action==='compare'?3:2),'ARGUMENT_INVALID','Unexpected usage positional arguments.');
  requireValue(typeof flags.project==='string'&&flags.project.length>0,'PROJECT_REQUIRED','Usage commands require an explicit --project.');
  const context=createExecutionContext({operationContext});
  const runtime={operationContext:context};
  requireExecutionBudget(context);
  const profile=discoverProject(cwd,flags.project,{capability:'usage',resolveArtifactRoots:false,validateCapabilityProfiles:false},
   runtime);
  if(action==='status')return output(boundedUsageStatus(profile,{},runtime));
  if(action==='import'){
   const collectedBy=actor(flags,env);
   requireValue(typeof flags.source==='string'&&flags.source.length>0,'ARGUMENT_MISSING','Import requires a configured --source ID.');
   return output(createUsageImport(profile,{sourceId:flags.source},{actorId:collectedBy,operationContext:context}));
  }
  const filters=Object.fromEntries(Object.entries(filterFlags).filter(([key])=>flags[key]!==undefined).map(([key,field])=>[field,flags[key]]));
  if(flags['group-by'])requireValue([...USAGE_DIMENSIONS,'day'].includes(flags['group-by']),'USAGE_FILTER_INVALID','Unsupported grouping dimension.');
  requireValue(flags.outcomes===undefined||['yes','no'].includes(flags.outcomes),'ARGUMENT_INVALID','--outcomes accepts yes or no.');
  if(action==='export')return output(await createUsageExport(profile,{filters,groupBy:flags['group-by']||null,
   format:flags.format||'json',outcomes:flags.outcomes==='yes'},{actorId:actor(flags,env),operationContext:context}));
  let outcomes=null;
  if(flags.outcomes==='yes'){
   const {readUsageOutcomes}=await import('./usage-outcomes.mjs');
   const ids=[...new Set(readUsage(profile,{},runtime).records.map(r=>r.taskId).filter(Boolean))];
   outcomes=readUsageOutcomes(profile,ids,runtime);
  }
  const report=readUsageReport(profile,{report:action==='compare'?'compare':flags.report||'summary',
   comparisonId:action==='compare'?positional[2]:flags.comparison,filters,groupBy:flags['group-by']||null,outcomes},runtime);
  if(action==='summary')return output(boundedUsageBrief(report));
  if(action==='compare')return output(boundedComparison(report));
  const offset=flags.offset===undefined?0:Number(flags.offset);
  requireValue(Number.isSafeInteger(offset)&&offset>=0&&/^\d+$/.test(flags.offset||'0'),'USAGE_PAGE_INVALID','Offset must be a nonnegative integer.');
  requireValue(!flags.format||flags.format==='json'||(flags.format==='csv'&&(!flags.report||flags.report==='summary')),
   'USAGE_REPORT_INVALID','CSV is available for summary reports.');
  return output(boundedUsagePage(report,{offset,snapshot:flags.snapshot||null,format:flags.format||'json'}));
 }catch(error){return safeError(error);}
}
