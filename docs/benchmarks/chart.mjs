import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'

const rows = readFileSync(process.argv[2] ?? 'results.csv', 'utf8').trim().split(/\r?\n/)
assert.equal(rows.shift(), 'trial,question,route,calls,bytes,tokens')
const cases = [
  ['dependencies', 'Dependency chain', 'brief-walk', 'brief per task', 'blockers', 'blockers'],
  ['active', 'Active checkpoint', 'show-detail', 'show + details', 'brief', 'brief'],
  ['released', 'Released checkpoint', 'show-history', 'show + history', 'brief', 'brief'],
  ['status', 'State and holder', 'show', 'task show', 'brief', 'brief']
]
const n = rows.length / (cases.length * 2)
assert(n > 0 && Number.isInteger(n))
const median = arr => (arr[Math.floor((n - 1) / 2)] + arr[Math.floor(n / 2)]) / 2
function stats(test, route) {
  const values = rows.map(x => x.split(',')).filter(r => r[1] === test && r[2] === route)
  assert.equal(values.length, n)
  assert.equal(new Set(values.map(r => r[0])).size, n)
  return [3, 4, 5].map(i => median(values.map(r => Number(r[i])).sort((a,b) => a - b)))
}
const bytes = process.argv[3] === 'bytes'
const metric = bytes ? 1 : 2
const units = bytes ? 'bytes' : 'tokens'
const max = Math.max(...rows.map(s => Number(s.split(',')[metric+3])))
const scale = Math.ceil(max / 200) * 200
const svg = ['<svg xmlns="http://www.w3.org/2000/svg" width="1160" height="644" viewBox="0 0 1160 644" role="img" aria-labelledby="title desc">',
  '<title id="title">Shift CLI response sizes</title>',
  '<desc id="desc">Paired response sizes and CLI calls for four questions. See the accompanying table for exact measurements and method.</desc>',
  '<rect width="1160" height="644" rx="18" fill="#F6F9FC"/>']
function text(x, y, label, size, weight=400, color='#15293E', anchor='start', mono=false) {
  const family = mono ? 'ui-monospace,Menlo,Consolas,monospace' : 'Inter,Arial,sans-serif'
  svg.push(`<text x="${x}" y="${y}" text-anchor="${anchor}" font-family="${family}" font-size="${size}" font-weight="${weight}" fill="${color}">${label}</text>`)
}
function rect(x,y,w,h,fill,r=0) {
  svg.push(`<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`)
}
text(38,51,'CLI response size',33,700)
text(1120,49,'NOMERA Shift',22,700,'#196A70','end')
text(39,87,`Median across ${n} fresh projects · ${bytes ? 'UTF-8 bytes including the final newline' : 'Output tokens only · o200k_base'}`,21,400,'#465970')
const cols = [[40,'QUESTION'],[315,'COMMANDS'],[553,units.toUpperCase()],[1062,'CALLS']]
for (const [x,v] of cols) text(x,139,v,16,700,'#516680')
for (const [i,[q,name,base,b,alt,a]] of cases.entries()) {
  const y = 157 + i * 119
  rect(38,y,1084,1,'#CAD6E0')
  const s = [stats(q,base),stats(q,alt)]
  const pct = 100*(s[1][metric]/s[0][metric]-1)
  text(40,y+49,name,22,700)
  text(40,y+83,(pct > 0 ? '+' : '')+pct.toFixed(1)+'% '+units,19,600,pct>0?'#9A510A':'#006E65')
  for (let j = 0; j < 2; j++) {
    const calls = s[j][0], size = s[j][metric]
    const yy = y+42+43*j
    text(315,yy,j?a:b,20,400,'#294258','start',true)
    const w=Number((size*383/scale).toFixed(2))
    rect(553,yy-18,383,20,'#E3EAF1',4)
    rect(553,yy-18,w,20,j?'#09877D':'#476CB5',4)
    text(1024,yy,size,21,700,'#162B44','end')
    text(1086,yy,calls,21,600,'#253E52','middle')
  }
}
svg.push('</svg>')
console.log(svg.join('\n'))
