import test from 'node:test'
import assert from 'node:assert/strict'
import { example } from './address-fixture.mts'

for (const mode of ['CLI', 'MCP']) {
  test(mode + ' short notes use assignments, exact tickets and full delivery', async t => {
    const f = await example(t)
    f.config.resourceQueue = { names: ['studio'] }
    f.update()
    const owner = await f.mcp(), other = await f.mcp(f.agent)
    const note = async (input: string, peer = false) => {
      const row = mode === 'CLI' ? await f.cli(['session','note','--input',input],peer ? f.agent : f.owner)
        : await (peer ? other : owner)('shift_session', {action:'note',input})
      assert.ok(Buffer.byteLength(JSON.stringify(row)+'\n') <= 2048)
      return row
    }
    const take = await note('take r1 studio export')
    assert.equal(take.state, 'owned', JSON.stringify(take))
    assert.equal((await note('take r1 studio export')).replayed, true)
    assert.equal((await note('take r1 studio changed')).error.code,'REQUEST_CONFLICT')
    assert.equal((await note('free r1', true)).ok, false)
    assert.equal((await note('free r1')).released, true)
    assert.equal((await note('take r2 studio export')).state,'owned')
    assert.equal((await note('free r1')).replayed,true)
    assert.equal((await note('take r3 studio test',true)).position,1)
    assert.equal((await note('free r2')).released,true)
    const edit = 'edit e1 build draft art/logo.svg'
    const give = 'give e1 report.log Exported logo | Review colors'
    assert.equal((await note(edit,true)).ok,false)
    const start = await note(edit)
    assert.ok(start.claim,JSON.stringify(start))
    assert.equal((await note('give e1')).ok,false)
    assert.equal((await note(give,true)).ok,false)
    const end = await note(give)
    assert.equal(end.state,'released',JSON.stringify(end))
    assert.equal(f.store.getTask('build').nextAction,'Review colors')
    assert.equal(f.store.getTask('build').assignment,null)
    assert.deepEqual((await f.call('files','list',{})).claims,[])
    f.claim('build')
    assert.equal((await note(edit)).replayed,true)
    assert.equal((await note(give)).replayed,true)
    assert.ok(f.store.getTask('build').assignment)
    assert.ok((await note('edit e2 build draft file.svg')).claim)
    assert.ok((await note('edit e3 build draft file2.svg')).claim)
    assert.equal((await note('give e2 report OK | Read')).ok,false)
    assert.ok(f.store.getTask('build').assignment)
    assert.equal((await note('tell m1 Keep the blue cover')).ok,true)
    assert.equal((await note('done m1',true)).ok,false)
    assert.match(JSON.stringify(await note('read m1',true)),/Keep the blue cover/)
    assert.equal((await note('blocked m1 Waiting for approval',true)).ok,true)
    assert.equal((await note('done m1',true)).ok,true)
    assert.equal((await note('done m1',true)).replayed,true)
  })
}
