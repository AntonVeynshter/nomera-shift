// Run once, immediately after init on the empty practice project in BUILD.md.
import fs from 'node:fs';
import { resolve, join } from 'node:path';
import { createHash } from 'node:crypto';

if (process.argv.length !== 3) throw new Error('Supply one new practice project path.');
const root = resolve(process.argv[2]);
const profileFile = join(root, '.nomera-shift/profile.json');
const profile = JSON.parse(fs.readFileSync(profileFile, 'utf8'));
if (profile.projectId !== 'practice-build' || profile.runner || profile.roles ||
    fs.readdirSync(root).some(name => name !== '.nomera-shift')) throw new Error('Use an empty practice-build project.');
const command = JSON.stringify({
  schemaVersion: 1, executable: process.execPath,
  args: ['-e', "setTimeout(() => require('node:fs').writeFileSync('title.txt','hello',{flag:'wx'}), 12000)"],
  cwd: '.', resourceId: 'build-slot', artifacts: ['title.txt'], resultRef: 'title.txt',
});
const digest = createHash('sha256').update(command).digest('hex');
fs.writeFileSync(join(root, 'title-build.json'), command, { flag: 'wx' });
profile.runner = { adapter: 'local', commands: { 'title-build.json': digest } };
fs.writeFileSync(profileFile, JSON.stringify(profile, null, 2) + '\n');
console.log(JSON.stringify({ projectId: profile.projectId, commandSha256: digest }));
