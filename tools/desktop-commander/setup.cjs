'use strict';
// Create an exclusive, relocatable launcher. Run this once per project using Node 24+.
const fs=require('node:fs'), path=require('node:path');
const [output,project,selector,...other]=process.argv.slice(2);
if(!output || !project || !selector || other.length || +process.versions.node.split('.')[0]<24)
  throw Error('Node 24+: setup.cjs OUTPUT PROJECT CURRENT_JSON_OR_NATIVE_SHIFT');
const root=fs.realpathSync.native(project);
if(!fs.statSync(path.join(root,'.nomera-shift','profile.json')).isFile()) throw Error('Existing project required');
const target=path.resolve(selector);
const mode=path.basename(target)==='current.json'?'selector':'native';
if(mode==='native' && (process.platform==='win32'||path.basename(target)!=='nomera-shift')) throw Error('Use current.json or a POSIX nomera-shift launcher');
fs.accessSync(target,mode==='native'?fs.constants.X_OK:fs.constants.R_OK);
if(process.platform!=='win32' && (/\s/.test(process.execPath)||Buffer.byteLength(process.execPath)>120))
  throw Error('Use an absolute Node executable path without whitespace, up to 120 bytes');
const header=process.platform==='win32'?'':'#!'+process.execPath+'\n';
const body=fs.readFileSync(path.join(__dirname,'launch.cjs'),'utf8');
const config=JSON.stringify({project:root,target,mode});
const script=header+"'use strict';\nconst config="+config+";\n"+body;
fs.writeFileSync(output,script,{flag:'wx',mode:0o700});
console.log(JSON.stringify({output:path.resolve(output),project:root,target,mode}));
