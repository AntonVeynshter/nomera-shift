import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync, unlinkSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { example } from './address-fixture.mts'

async function open(f:Awaited<ReturnType<typeof example>>,cli:boolean) {
  const rpc=await f.mcp()
  return async (action:string,input:object)=>{
    const page=async (offset?:number,snapshot?:string)=>{
      const actual=cli?await f.cli(['files',action,'--input',JSON.stringify(input),
        ...(offset?['--offset',String(offset),'--snapshot',snapshot!]:[])])
        :await rpc('shift_files',{action,input:JSON.stringify(input),...(offset?{offset,snapshot}:{})})
      assert.ok(Buffer.byteLength(JSON.stringify(actual)+'\n')<=2048)
      return actual
    }
    let item=await page()
    if(!item.encoding)return item
    let body=item.text
    while(item.nextOffset!==null){
      item=await page(item.nextOffset,item.snapshot)
      assert.ok(item.ok,JSON.stringify(item))
      body+=item.text
    }
    return JSON.parse(body)
  }
}
const url='https://example.org/source'
const valid={author:'Jun',url,license:'Terms on file',sale:'yes'}
for(const mode of ['CLI','MCP']){
  test(mode+' existing inventories, grouped attribution, incomplete terms, byte changes and revoked grants',async t=>{
    const f=await example(t),run=await open(f,mode==='CLI')
    const lists=['source.csv','items.tsv','other.md','group.json']
    const dir=join(f.root,'vendor')
    mkdirSync(dir)
    f.config.sourceRead={roots:['vendor'],files:lists,deniedPaths:['vendor/hidden.wav']}
    f.update()
    const old=createHash('sha256').update('old').digest('hex')
    const write=(file:string,data:string)=>writeFileSync(join(f.root,file),data)
    write(lists[0],'File,Artist,Link,Licence,Commercial,Hash\r\nvendor/a.glb,"Wu, Mei",'+url+',Terms,yes,'+old)
    write(lists[1],['Path','Creator','Source','License','Sale'].join('\t')+'\nvendor/b.wav\tKai\t'+url+'\tCC BY-NC 4.0\tyes')
    write(lists[2],'| Path | Author | URL | License |\n|---|---|---|---|\n|vendor/c.ttf| Ash | '+url+' |Unclear|')
    write(lists[3],JSON.stringify({sources:[{paths:['vendor/tiles/*.png'],...valid,title:'Tiles',
      hashes:{'vendor/tiles/a.png':old}},{path:'vendor/lost.obj',...valid}]}))
    mkdirSync(join(dir,'tiles'))
    for(const file of ['a.glb','b.wav','c.ttf','unknown.png','tiles/a.png','tiles/b.png','hidden.wav','.env']){
      write('vendor/'+file,'old')
    }
    const start={lists,root:'vendor',request:randomUUID()}
    const first=await run('sources',start)
    assert.equal(first.observed,6,JSON.stringify(first))
    assert.equal(first.skipped,2)
    assert.equal(first.counts['noncommercial restriction stated'],1)
    assert.equal(first.counts['source not stated'],1)
    assert.equal(first.counts['sale unclear'],2)
    assert.equal(first.counts['listed file missing'],1)
    const result=await run('credits',{scan:start.request})
    assert.match(result.text,/Wu, Mei/)
    assert.equal(result.text.split('Tiles').length,2)
    assert.doesNotMatch(result.text,/hidden|\.env/)
    write('vendor/tiles/a.png','changed')
    write('vendor/a.glb','new')
    unlinkSync(join(dir,'b.wav'))
    const retry=await open(f,mode!=='CLI')
    assert.deepEqual(await retry('sources',start),{...first,replayed:true})
    assert.equal((await retry('sources',{...start,root:'elsewhere'})).error.code,'REQUEST_CONFLICT')
    const changed=await run('sources',{...start,baseline:start.request,request:randomUUID()})
    assert.equal(changed.counts['file changed'],2,JSON.stringify(changed))
    assert.equal(changed.counts['missing since baseline'],1)
    const updated=await run('credits',{scan:changed.scan})
    assert.equal(updated.text.split('Tiles').length,2)
    assert.equal(changed.counts['listed file missing'],1)
    const report=await run('findings',{scan:changed.scan,issue:'file changed'})
    assert.deepEqual(report.rows.map((r:{path:string})=>r.path),['vendor/a.glb','vendor/tiles/a.png'])
    assert.equal((await run('sources',{...start,request:randomUUID(),root:'../vendor'})).ok,false)
    f.config.sourceRead.deniedPaths.push('vendor/a.glb')
    f.update()
    assert.equal((await run('credits',{scan:first.scan})).ok,false)
    assert.equal((await run('sources',start)).ok,false)
  })
}

test('Pre-labelled 320-file data set plus one record for 1000 additional textures',async t=>{
  const f=await example(t)
  const root='vendor', lists=['inventory.json']
  f.config.sourceRead={roots:[root],files:lists}
  f.update()
  const dir=join(f.root,root)
  mkdirSync(join(dir,'tiles'),{recursive:true})
  const labels=['author not stated','link not stated','license not stated','sale unclear',
    'noncommercial restriction stated','file changed','source not stated','control']
  const hash=createHash('sha256').update('original').digest('hex')
  const rows:object[]=[{path:'vendor/tiles/**',...valid,title:'Group'}]
  const expected=new Map<string,string[]>()
  for(let i=0;i<320;i++){
    const name='item-'+i+'.'+['glb','wav','png','ttf'][Math.floor(i/8)%4]
    const path='vendor/'+name, group=i%labels.length
    const problems=group===6?[labels[6],...labels.slice(0,4)]:group===2?[labels[2],labels[3]]:group===7?[]:[labels[group]]
    if(problems.length)expected.set(path,problems.sort())
    const entry={path,...valid,sha256:hash}
    if(group===0)entry.author=''
    if(group===1)entry.url=''
    if(group===2)entry.license=''
    if(group===3)entry.sale='unknown'
    if(group===4)entry.sale='no'
    if(group!==6)rows.push(entry)
    writeFileSync(join(dir,name),group===5?'replaced':'original')
  }
  for(let i=0;i<1000;i++)writeFileSync(join(dir,'tiles',i+'.png'),'texture')
  writeFileSync(join(f.root,lists[0]),JSON.stringify(rows))
  for(const cli of [true,false]){
    const run=await open(f,cli)
    const out=await run('sources',{request:randomUUID(),lists,root})
    assert.equal(out.observed,1320,JSON.stringify(out))
    assert.equal(out.decision,expected.size)
    const seen=new Map<string,string[]>()
    let start:number|null=0
    do{
      const data=await run('findings',{scan:out.scan,start,limit:40})
      for(const row of data.rows)seen.set(row.path,row.issues.sort())
      start=data.nextStart
    }while(start!==null)
    assert.deepEqual(seen,expected)
    t.diagnostic(JSON.stringify({cli,files:out.observed,expected:expected.size,found:seen.size,counts:out.counts}))
  }
})

for (const mode of ['CLI','MCP']) {
  test(mode+' explicit commercial bans override affirmative sale fields in findings and credits',async t=>{
    const f=await example(t),run=await open(f,mode==='CLI')
    const root='vendor',lists=['terms.csv','terms.json']
    f.config.sourceRead={roots:[root],files:lists}
    f.update()
    mkdirSync(join(f.root,root))
    for(const file of ['bell.wav','tile.jpg','ok.svg'])writeFileSync(join(f.root,root,file),'sample')
    writeFileSync(join(f.root,lists[0]),'path,author,url,license,sale\nvendor/*.wav,Studio,'+url+
      ',Commercial use prohibited,yes\n')
    writeFileSync(join(f.root,lists[1]),JSON.stringify([
      {...valid,path:'vendor/tile.jpg',license:'Commercial use is NOT allowed'},
      {...valid,path:'vendor/ok.svg',license:'Commercial use permitted'},
    ]))
    const scan=randomUUID(),out=await run('sources',{request:scan,root,lists})
    assert.equal(out.decision,2,JSON.stringify(out))
    assert.equal(out.counts['noncommercial restriction stated'],2)
    const details=await run('findings',{scan,all:true})
    for(const row of details.rows){
      const clear=row.path.endsWith('ok.svg')
      assert.equal(row.status,clear?'stated':'owner decision required')
      assert.deepEqual(row.issues,clear?[]:['noncommercial restriction stated'])
    }
    const credits=await run('credits',{scan})
    assert.match(credits.text,/Commercial use prohibited.*owner decision required/)
    assert.doesNotMatch(credits.text,/Commercial use permitted.*owner decision required/)
  })
}

for(const mode of ['CLI','MCP']){
  test(mode+' gives explicit restrictions priority across spacing and wording in CSV and JSON',async t=>{
    const f=await example(t),run=await open(f,mode==='CLI')
    const root='stock',files=['terms.csv','terms.json']
    f.config.sourceRead={roots:[root],files}
    f.update()
    mkdirSync(join(f.root,root))
    const bans=['Commercial  use prohibited','Not for commercial use','No resale',
      'Commercial use is strictly prohibited','NO\u00a0COMMERCIAL USE','Resale is not permitted']
    const terms=[...bans,'Commercial use permitted','Commercial use is not prohibited','Resale allowed']
    const rows=terms.map((license,i)=>{
      const path=root+'/'+i+'.jpg'
      writeFileSync(join(f.root,path),'test')
      return {path,author:'Source'+i,url,license,sale:'yes'}
    })
    for(const file of files){
      const csv=['path,author,url,license,sale',...rows.map(row=>Object.values(row).join(','))].join('\n')
      writeFileSync(join(f.root,file),file.endsWith('.csv')?csv:JSON.stringify(rows))
      const scan=randomUUID(),q={request:scan,root,lists:[file]}
      const out=await run('sources',q)
      assert.equal(out.decision,bans.length,JSON.stringify(out))
      assert.equal(out.counts['noncommercial restriction stated'],bans.length)
      const details=await run('findings',{scan,all:true,limit:rows.length})
      const credits=await run('credits',{scan})
      assert.equal(details.rows.length,rows.length)
      for(const [i,row] of rows.entries()){
        const denied=i<bans.length
        const finding=details.rows.find((item:{path:string})=>item.path===row.path)
        assert.equal(finding.status,denied?'owner decision required':'stated')
        assert.deepEqual(finding.issues,denied?['noncommercial restriction stated']:[])
        const line=credits.text.split('\n').find((s:string)=>s.includes(row.author))
        assert.ok(line?.includes(row.license),JSON.stringify(credits))
        assert.equal(line.includes('owner decision required'),denied)
      }
      assert.equal((await run('sources',q)).replayed,true)
    }
  })
}

for(const mode of ['CLI','MCP']){
  test(mode+' distinguishes direct refusals from unrestricted resale without inferring sale permission',async t=>{
    const f=await example(t),run=await open(f,mode==='CLI')
    const root='stock',lists=['list.json']
    f.config.sourceRead={roots:[root],files:lists}
    f.update()
    mkdirSync(join(f.root,root))
    const ban='noncommercial restriction stated'
    const cases=[
      ['Commercial use prohibited','yes',ban],
      ['Commercial use: NO','yes',ban],
      ['Commercial use is expressly prohibited','yes',ban],
      ['Commercial use not permitted','yes',ban],
      ['Resale is not permitted','yes',ban],
      ['Commercial use permitted','yes',''],
      ['No restrictions on commercial use','yes',''],
      ['No resale restrictions','yes',''],
      ['Commercial use: denied','yes',ban],
      ['Commercial use: denied; No resale limits','yes',ban],
      ['No resale limits; Commercial use: denied','unknown',ban],
      ['Commercial use: disallowed','yes',ban],
      ['Commercial use: disallowed; No resale limits','unknown',ban],
      ['No resale limits; Commercial use: disallowed','yes',ban],
      ['Commercial use is not denied','yes',''],
      ['Commercial use is not disallowed','yes',''],
      ['Commercial use: prohibited','yes',ban],
      ['Commercial use is prohibited for resale','yes',ban],
      ['No resale restrictions','unknown','sale unclear'],
      ['No resale restrictions. Commercial use: NO','yes',ban],
      ['Commercial use: no restrictions','yes',''],
      ['No resale restrictions','no',ban],
      ['Commercial use is explicitly prohibited','yes',ban],
      ['Commercial use: NO worldwide','yes',ban],
      ['Commercial use: NO under any circumstances','yes',ban],
      ['Commercial use: NO under any circumstances; No resale limits','yes',ban],
      ['No resale limits; Commercial use: NO under any circumstances','unknown',ban],
      ['Commercial use: NO by any party','yes',ban],
      ['Commercial use: NO without written permission','yes',ban],
      ['Commercial use: NO at any time','yes',ban],
      ['Commercial use: no restrictions; Commercial use: NO worldwide','yes',ban],
      ['Commercial use: no limitations worldwide','yes',''],
      ['Commercial use: no attribution required','yes',''],
      ['Commercial use: no additional fees','yes',''],
      ['Commercial use: no resale limits','unknown','sale unclear'],
      ['Commercial use: No written permission required','yes',''],
      ['Commercial use: No prior permission required','yes',''],
      ['Commercial use: No additional fees required','yes',''],
      ['Commercial use: No royalties required','yes',''],
      ['Commercial use: No written permission required; Commercial sale: NO worldwide','yes',ban],
      ['Commercial use: No prior permission required','unknown','sale unclear'],
      ['Commercial use: No permission required','yes',''],
      ['Commercial use: No separate license required','yes',''],
      ['Commercial use: No restrictions apply','yes',''],
      ['Commercial use: No advance approval required','yes',''],
      ['Commercial use: NO prior  written\u00a0consent is necessary','yes',''],
      ['Resale: no additional licence needed','yes',''],
      ['Commercial distribution: no prior authorisation required','unknown','sale unclear'],
      ['Commercial use: No separate license required','no',ban],
      ['Commercial use: NO worldwide; No written permission required','yes',ban],
      ['Commercial use: NO. Written permission required','yes',ban],
      ['Commercial use: No written permission granted','yes',ban],
      ['Commercial use: NO without prior approval','yes',ban],
      ['Commercial use: No prior approval required; No resale','unknown',ban],
      ['Commercial use: No written permission required; Commercial use: NO for print','yes',ban],
      ['Commercial use: No registration required','yes',''],
      ['Commercial use: No written permission from the author is required','yes',''],
      ['Commercial use: No permission or separate licence needed','yes',''],
      ['Commercial use: No resale license required','yes',''],
      ['Commercial use: NO where written permission is required','yes',ban],
      ['Commercial use: NO for projects where a license is necessary','yes',ban],
      ['Commercial use: NO if approval is required','yes',ban],
      ['Commercial use: NO; written permission required','yes',ban],
      ['No resale and credit required','yes',ban],
      ['No commercial use permitted and approval required','yes',ban],
      ['Commercial use: NO without written permission but approval required','yes',ban],
      ['Commercial use: NO for all media','yes',ban],
      ['Commercial use: NO for all media; No resale limits','yes',ban],
      ['No resale limits; Commercial use: NO for all media','unknown',ban],
      ['Commercial use: NO in any medium','yes',ban],
      ['Commercial use: no  FOR  print','yes',ban],
      ['Commercial use: NO on television','yes',ban],
      ['Commercial use: NO across platforms','unknown',ban],
      ['Commercial use: no restrictions in any medium','yes',''],
      ['Commercial use: no-cost license for all media','yes',''],
      ['Commercial use: NO (all media)','yes',ban],
      ['Commercial use: NO - all media','yes',ban],
      ['Commercial use: NO- all media','yes',ban],
      ['Commercial use: NO- all media; No resale limits','yes',ban],
      ['Commercial use: NO\r\nDistribution: YES','yes',ban],
      ['Commercial use: NO\nDistribution: YES','yes',ban],
      ['Commercial use: NO - all media; No resale limits','yes',ban],
      ['Commercial use: NO \r\nDistribution: YES','yes',ban],
      ['Commercial use: NO / Distribution: YES','yes',ban],
      ['Commercial use is banned','yes',ban],
      ['Commercial use is not authorized','yes',ban],
      ['No resale limits','yes',''],
      ['No resale limits','unknown','sale unclear'],
      ['No resale limits','no',ban],
      ['No commercial use limitations','yes',''],
      ['Commercial use: no limits','yes',''],
      ['Commercial use: no-cost license','yes',''],
      ['Commercial use is not banned','yes',''],
      ['No resale limits. Commercial distribution is explicitly banned','yes',ban],
      ['Resale: NO / Commercial use: YES','yes',ban],
      ['Resale is not authorised','yes',ban],
    ] as const
    const path=root+'/a.jpg'
    writeFileSync(join(f.root,path),'test')
    for(const [license,sale,issue] of cases){
      writeFileSync(join(f.root,lists[0]),JSON.stringify([{...valid,path,license,sale}]))
      const scan=randomUUID()
      const summary=await run('sources',{request:scan,root,lists})
      const details=await run('findings',{scan,all:true})
      const credits=await run('credits',{scan})
      assert.equal(summary.decision,issue?1:0,license)
      assert.equal(details.rows.length,1)
      assert.deepEqual(details.rows[0].issues,issue?[issue]:[],license)
      assert.equal(details.rows[0].status,issue?'owner decision required':'stated',license)
      assert.ok(credits.text.includes(license),license)
      assert.equal(credits.text.includes('owner decision required'),Boolean(issue),license)
    }
  })
}

for(const mode of ['CLI','MCP']){
  test(mode+' separates prohibitions from coordinated obligations and waived prerequisites',async t=>{
    const f=await example(t),run=await open(f,mode==='CLI')
    const root='stock',lists=['terms.json'],path=root+'/a.jpg'
    f.config.sourceRead={roots:[root],files:lists}
    f.update()
    mkdirSync(join(f.root,root))
    writeFileSync(join(f.root,path),'test')
    const ban='noncommercial restriction stated',owner='owner decision required'
    const prohibitions=[
      'No resale of any kind and credit required',
      'No commercial use whatsoever and attribution required',
      'No resale of this asset and credit required',
      'No resale of source files and attribution is required',
      'No commercial use of this asset and attribution required',
      'Commercial use: NO whatsoever and credit required',
      'No resale of any kind and proper attribution is required; No permission required',
      'No commercial distribution of originals or approval required',
      'No sales of printed copies and a signed license is necessary',
      'No resale of the license and publication credit required',
      'Commercial use: NO whatsoever plus attribution required',
      'Commercial distribution: NO in print and a release form is needed',
      'Commercial use: NO where permission in writing is required',
      'Commercial use: NO without permission in writing and approval required',
      'Commercial use: No prior permission required; No resale of this asset and credit required',
      'Commercial use: No written permission needed; No resale of any kind and credit required',
      'No resale of any kind and credit required; No resale limits',
    ]
    const waivers=[
      'Commercial use: No permission in writing is required',
      'Commercial use: No permission in writing is required; No resale limits',
      'Commercial use: No written permission is required',
      'Commercial distribution: No prior consent in writing necessary',
      'Resale: No approval in advance needed',
      'Commercial use: No proof of purchase required',
      'Commercial use: No signature from the author is required',
      'Commercial sale: No permission in writing from the author is required',
      'Commercial use: No permission or separate licence is required',
      'Commercial use: No separate license needed for all media; No resale limits',
      'Commercial use: No permission is required from the author',
      'No resale license required',
    ]
    const checks:[string,boolean][]=[
      ...prohibitions.map((s):[string,boolean]=>[s,true]),
      ...waivers.flatMap((s):[string,boolean][]=>[[s,false],[s+'; Commercial sale: NO worldwide',true]]),
    ]
    for(const sale of ['yes','unknown']){
      const saved=[]
      for(const [license,denied] of checks){
        writeFileSync(join(f.root,lists[0]),JSON.stringify([{...valid,path,license,sale}]))
        const request=randomUUID(),input={request,root,lists},scan={scan:request}
        const summary=await run('sources',input)
        const details=await run('findings',{...scan,all:true})
        const credits=await run('credits',scan)
        const issues=denied?[ban]:sale==='unknown'?['sale unclear']:[]
        assert.equal(summary.decision,issues.length,license)
        assert.equal(details.rows.length,1)
        assert.deepEqual(details.rows[0].issues,issues,license)
        assert.equal(details.rows[0].status,issues.length?owner:'stated',license)
        assert.equal(credits.text,[path,valid.author,license,url,...(issues.length?[owner]:[])].join(' | '))
        saved.push({input,summary,scan,details,credits})
      }
      for(const {input,summary,scan,details,credits} of saved){
        assert.deepEqual(await run('sources',input),{...summary,replayed:true})
        assert.deepEqual(await run('findings',{...scan,all:true}),details)
        assert.deepEqual(await run('credits',scan),credits)
      }
    }
  })
}

for(const mode of ['CLI','MCP']){
  test(mode+' checks grouped sale clauses and immutable credits',async t=>{
    const f=await example(t),run=await open(f,mode==='CLI')
    const root='stock',lists=['terms.json'],owner='owner decision required'
    f.config.sourceRead={roots:[root],files:lists}
    f.update()
    mkdirSync(join(f.root,root))
    const names=Array.from({length:4},(_,i)=>root+'/Item'+i+'.JPG')
    for(const name of names)writeFileSync(join(f.root,name),'test')
    const bans=[
      'No commercial sales','No commercial resale','Not for resales','No re-sales',
      'Commercial use - NO','Commercial distribution - disallowed','Resale must not be allowed',
      'You must not resell this asset','This asset may not be sold','Commercial re-sales shall be forbidden',
      'Commercial use: NO without written permission','No commercial-use rights granted',
      'Sales\u2009\u2014\u00a0NO','No commercial sales\nWritten permission needed',
      'This item shall not be re-sold','Do not sell or distribute',
    ]
    const neutral=[
      'No commercial sales restrictions','Commercial use: No geographic restrictions',
      'Commercial use: No application or registration is required','Commercial use: No permit or license is required',
      'Commercial use: No registration or application is required','Commercial use: No license or permit is required',
      'Commercial use: No time limits','Sales are not prohibited',
      'Commercial re-sales are permitted','You may resell','Sales must not be prohibited','Commercial use: No-cost license',
    ]
    const pairs:[string,boolean][]=[]
    for(const text of bans)pairs.push([text,true],[text+' and credit required',true])
    for(const text of neutral)pairs.push([text,false],[text+'; No commercial resales',true],['Do not sell. '+text,true])
    for(const sale of ['yes','unknown']){
      const saved=[]
      for(let i=0;i<pairs.length;i+=names.length){
        const group=pairs.slice(i,i+names.length)
        const rows=group.map(([license,ban],j)=>({
          path:names[j]!,license,issues:ban?['noncommercial restriction stated']:sale==='unknown'?['sale unclear']:[],
        }))
        writeFileSync(join(f.root,lists[0]),JSON.stringify(rows.map(({path,license})=>({...valid,path,license,sale}))))
        const input={request:randomUUID(),root,lists},scan={scan:input.request}
        const summary=await run('sources',input),details=await run('findings',{...scan,all:true}),credits=await run('credits',scan)
        assert.equal(summary.decision,rows.filter(r=>r.issues.length).length,JSON.stringify(group))
        assert.equal(details.rows.length,rows.length)
        const lines=rows.map(({path,license,issues},j)=>{
          assert.equal(details.rows[j].path,path)
          assert.deepEqual(details.rows[j].issues,issues,license)
          assert.equal(details.rows[j].status,issues.length?owner:'stated')
          return [path,valid.author,license,url,...(issues.length?[owner]:[])].join(' | ')
        })
        assert.equal(credits.text,lines.sort().join('\n'))
        saved.push({input,summary,scan,details,credits})
      }
      for(const {input,summary,scan,details,credits} of saved){
        assert.deepEqual(await run('sources',input),{...summary,replayed:true})
        assert.deepEqual(await run('findings',{...scan,all:true}),details)
        assert.deepEqual(await run('credits',scan),credits)
      }
    }
  })
  test(mode+' preserves relative display spelling and validates simple tables',async t=>{
    const f=await example(t),run=await open(f,mode==='CLI')
    const root='stock',path='stock/Caf\u00e9Coat.JPG',missing='stock/MissingFile.JPG'
    const header=['Path','Creator','Link','Licence','Commercial'],divider=header.map(()=>':---')
    const row=[path,valid.author,url,valid.license,valid.sale]
    const lists=['terms.md','terms.tsv','terms.csv','terms.json']
    f.config.sourceRead={roots:[root],files:lists}
    f.update()
    mkdirSync(join(f.root,root))
    writeFileSync(join(f.root,path),'test')
    async function scan(list:string,text:string){
      writeFileSync(join(f.root,list),text)
      return run('sources',{request:randomUUID(),root,lists:[list]})
    }
    const md=[header,divider,row].map(r=>r.join(' | ')).join('\n')
    for(const [file,text,label] of [
      ['terms.md',md,path],['terms.md',md.split('\n').map(s=>'| '+s+' |').join('\n'),path],
      ['terms.tsv',[header,row].map(r=>r.join('\t')).join('\n'),path],
      ['terms.csv',[header,row].map(r=>r.join(',')).join('\r\n'),path],
      ['terms.json',JSON.stringify([{...valid,path:join(f.root,path)}]),path],
      ['terms.json',JSON.stringify([{...valid,paths:['stock/*.JPG']}]),'stock/*.JPG'],
      ['terms.json',JSON.stringify([{...valid,path,title:'My Coat'}]),'My Coat'],
    ] as const){
      const summary=await scan(file,text)
      assert.equal(summary.decision,0,JSON.stringify(summary))
      assert.equal((await run('credits',{scan:summary.scan})).text,[label,valid.author,valid.license,url].join(' | '))
    }
    const lost=await scan('terms.json',JSON.stringify([{...valid,path},{...valid,path:missing}]))
    const details=await run('findings',{scan:lost.scan,all:true})
    assert.equal(details.rows[1].path,missing)
    assert.deepEqual(details.rows[1].issues,['listed file missing'])
    for(const bad of [md+' | extra',md.replace(' | yes',''),md.replace('Creator','File'),md.replace(':--- | ',''),md+'\nstock/Bad.JPG']){
      assert.equal((await scan('terms.md',bad)).ok,false,bad)
    }
  })
}
