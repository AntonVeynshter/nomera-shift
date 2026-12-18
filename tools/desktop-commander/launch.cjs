'use strict';
// Compiled into a project-local launch file by setup.cjs. No per-user state.
const fs = require('node:fs');
const path = require('node:path');
const {spawnSync} = require('node:child_process');

function stop(code, info) {
  console.error(JSON.stringify({ok:false,source:'shift-launch',code,info}));
  process.exit(2);
}
function exe() {
  if (config.mode === 'native') return config.target;
  const root = path.dirname(config.target);
  const c = JSON.parse(fs.readFileSync(config.target,'utf8').replace(/^\uFEFF/, ''));
  const r = c.current;
  if (c.schema !== 'shift.deployment.v1' || !Number.isSafeInteger(c.generation) ||
      c.generation < 1 || !/^[0-9a-f]{64}$/.test(r?.releaseId) ||
      typeof c.revision !== 'string' || !c.revision || c.revision !== r.revision ||
      !path.isAbsolute(c.entry)) stop('BAD_SELECTOR','Check current.json');
  const slot = path.join(root,'releases',r.releaseId);
  const expected = path.join(slot,'bin','nomera-shift.mjs');
  if (path.relative(slot,path.resolve(root,r.relativeDirectory)) ||
      path.relative(expected,c.entry) || path.relative(expected,fs.realpathSync.native(expected)))
    stop('BAD_ENTRY','Check selected release');
  return expected;
}

const [uuid,name,...args] = process.argv.slice(2);
if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(uuid) ||
    !name?.trim() || name.startsWith('-') || name.length>200 || !args.length)
  stop('USAGE','v UUID NAME <Shift arguments>');
const end = args.indexOf('--');
const options = end < 0 ? args : args.slice(0,end);
const literals = end < 0 ? [] : args.slice(end);
if (options.some(s=>/^--(?:project|agent-id|agent)(?:=|$)/i.test(s)))
  stop('OVERRIDE','Project and actor already specified');
try {
  if (Number(process.versions.node.split('.')[0]) < 24) stop('NODE','Need Node 24+');
  if (fs.realpathSync.native(config.project)!==config.project ||
      !fs.statSync(path.join(config.project,'.nomera-shift','profile.json')).isFile())
    stop('PROJECT','Check project root');
  const selected = exe();
  const env = {...process.env};
  for (const key of Object.keys(env))
    if (/^NOMERA_SHIFT_(SESSION_ID|AGENT)$/i.test(key)) delete env[key];
  const native = config.mode === 'native';
  const argv = [...(native ? [] : [selected]),...options,'--project',config.project,'--agent-id',uuid,'--agent',name,...literals];
  const p = spawnSync(native ? selected : process.execPath,argv,
    {env,stdio:'inherit',shell:false,windowsHide:true});
  if (p.error || p.signal || p.status===null)
    stop('UNKNOWN',p.error?.code || p.signal || 'Check request before retry');
  process.exitCode = p.status;
} catch(e) {
  stop('UNAVAILABLE',e.code || e.name);
}
