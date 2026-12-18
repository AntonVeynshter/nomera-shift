import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createReadOnlyServer } from '../src/mcp-server.mjs';
import { runCLI } from '../src/cli.mjs';

async function nextFixture(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'shift-tolkoimya3-next-')));
  t.after(() => fs.rmSync(root, {recursive:true, force:true, maxRetries:3}));
  const actor = ['--agent-id','de623a57-ec1a-4a49-a6cc-5277d331beb2','--agent','Synthetic next fixture'];
  const cli = async args => {
    const result = await runCLI([...args,'--project',root], {cwd:root,env:{}});
    assert.equal(result.exitCode,0,result.output);
    assert.ok(Buffer.byteLength(result.output,'utf8') <= 2048);
    return JSON.parse(result.output);
  };
  await cli(['init','--id','isolated-task-next-readonly']);
  const id='synthetic-next-candidate';
  await cli(['task','create',...actor,'--request-id','synthetic-next-seed','--id',id,'--title','Synthetic next candidate','--acceptance','Keep the authority unchanged during task selection.']);
  const file=path.join(root,'.nomera-shift','coordination.sqlite');
  const writer=new DatabaseSync(file,{allowExtension:false});
  try {
    assert.equal(writer.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get().busy,0);
    assert.equal(writer.prepare('PRAGMA journal_mode = DELETE').get().journal_mode,'delete');
  } finally {writer.close();}
  return { root, id, file, before: fs.readFileSync(file), cli, actor };
}

test('ordinary task next preserves an existing DELETE-mode authority', async t => {
  const { id, file, before, cli, actor } = await nextFixture(t);
  const found=await cli(['task','next',...actor]);
  assert.equal(found.task.id,id);
  assert.equal(found.task.revision,1);
  const reader=new DatabaseSync(file,{readOnly:true,allowExtension:false});
  let journal;
  try {journal=reader.prepare('PRAGMA journal_mode').get().journal_mode;} finally {reader.close();}
  const after=fs.readFileSync(file);
  const sha=b=>createHash('sha256').update(b).digest('hex');
  t.diagnostic(JSON.stringify({command:'task next',selectedId:found.task.id,revision:found.task.revision,beforeJournal:'delete',afterJournal:journal,beforeSHA:sha(before),afterSHA:sha(after),sameBytes:before.equals(after),sidecars:['-wal','-shm','-journal'].filter(s=>fs.existsSync(file+s))}));
  assert.equal(journal,'delete');
  assert.deepEqual(after,before);
});

for (const era of ['legacy', 'modern']) {
  test('MCP task next keeps a closed DELETE authority unchanged: ' + era, { timeout: 30000 }, async t => {
    const { root, id, file, before } = await nextFixture(t);
    const server = createReadOnlyServer({ projectPath: root, env: {} });
    const [wire, serverWire] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'next-advisory', version: '1' }, {
      capabilities: {}, versionNegotiation: { mode: era === 'modern' ? { pin: '2026-07-28' } : 'legacy' },
    });
    let serving;
    try {
      serving = await serveStdio(() => server, { transport: serverWire });
      await client.connect(wire);
      assert.equal(client.getProtocolEra(), era);
      for (const [args, expected] of [[{}, id], [{ role: 'empty-role' }, null]]) {
        const result = await client.callTool({ name: 'shift_tasks_next', arguments: args });
        assert.equal(result.isError ?? false, false);
        const value = JSON.parse(result.content[0].text);
        assert.equal(value.advisory, true);
        assert.equal(value.task === null ? null : value.task.id, expected);
        assert.ok(fs.readFileSync(file).equals(before), 'Advisory reads must not persist WAL mode');
        for (const suffix of ['-wal', '-shm', '-journal']) assert.equal(fs.existsSync(file + suffix), false);
      }
    } finally {
      try { await client.close(); }
      finally {
        try { if (serving) await serving.close(); else await server.close(); }
        finally { try { await wire.close(); } finally { await serverWire.close(); } }
      }
    }
  });
}
