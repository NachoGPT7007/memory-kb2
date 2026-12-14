// 真实 stdio 往返。隔离卡库和命中账本，不连接向量或重排服务。
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kb2-mcp-'))
const vault = path.join(tmp, 'vault')
const dir = path.join(vault, '03-Knowledge')
const client = new Client({ name: 'kb2-test', version: '1.0' })
try {
  await fs.mkdir(dir, { recursive: true })
  process.env.MEM_VAULT = vault
  delete process.env.MEM_INDEX
  delete process.env.MEM_INDEX_DIR
  const idx = await import('../src/index.mjs')
  for (const [title, scope] of [['wanted', '"domain:code"'], ['outside', 'domain:codegen'], ['sibling', 'domain:code']]) {
    await fs.writeFile(path.join(dir, title + '.md'), [
      '---', 'title: ' + title, 'status: approved', 'scope: [' + scope + ']', 'atoms:',
      '  - id: ' + title, '    text: ' + (title === 'sibling' ? 'differentterm' : 'needle'),
      '    nature: fact', '    active: true', '---', '',
    ].join('\n'))
  }
  await idx.build()
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    env: { HOME: tmp, USERPROFILE: tmp, DSH_HOME: tmp, MEM_VAULT: vault, MEM_VECTOR: '0', MEM_RERANK: '0' },
  }))
  const search = async (scope) => {
    const answer = await client.callTool({ name: 'memory_search', arguments: { query: 'needle', scope } })
    assert.ok(!answer.isError)
    return answer.content[0].text
  }
  const first = await search(['domain:code'])
  assert.match(first, /wanted.md/)
  assert.match(first, /sibling.md/)
  assert.doesNotMatch(first, /outside/)
  assert.match(await search(['domain:codegen']), /outside.md/)
  const cached = await search(['domain:code'])
  assert.match(cached, /结果缓存命中/)
  assert.doesNotMatch(cached, /outside/)
  assert.equal(cached.slice(cached.indexOf('###')), first.slice(first.indexOf('###')))
  console.log('PASS  MCP stdio 范围过滤、同目录推荐与缓存隔离')
} finally {
  await client.close()
  await fs.rm(tmp, { recursive: true, force: true })
}
