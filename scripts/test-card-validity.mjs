// T02 旧卡有效性回归：失效同文、独立事件同句、适用条件、更新遗漏、仅标题、待办、
// CRLF 与读后撤回（单元 + 真实 stdio 往返）。全部使用临时目录。
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kb2-validity-'))
const vault = path.join(tmp, 'vault')
const dir = path.join(vault, '03-Knowledge')
const client = new Client({ name: 'kb2-validity', version: '1.0' })
try {
  await fs.mkdir(dir, { recursive: true })
  const probe = [
    '---', 'title: titleprobe', 'status: pending',
    'atoms:',
    '  - id: demoa', '    nature: fact',
    '    text: oldprobe 历史失败归因为浏览器渲染错误，调整刷新频率之后当时恢复了显示。', '    active: false',
    '  - id: demob', '    nature: fact', '    text: unrelatedprobe 独立探针当前可用。', '    active: true',
    '  - id: democ', '    nature: plan', '    text: futureprobe 计划更换显示设备。', '    active: true',
    '---',
    '## 结论', 'oldprobe 历史失败归因为浏览器渲染错误，调整刷新频率之后当时恢复了显示。',
    '## 适用条件', 'conditionprobe 仅适用于早期测试环境，后续已更改路由，必须重新测量当前状态。',
    '## 更新记录', '- 2026-12-17：newprobe 原判断已撤回。', '',
  ].join('\n')
  await fs.writeFile(path.join(dir, 'demo.md'), probe)
  // 撤回的原子可能被重复抽取，正文也可能在原句外包裹说明或行内样式。
  await fs.writeFile(path.join(dir, 'wrapped.md'), [
    '---', 'title: wrapped demo', 'status: approved', 'atoms:',
    '  - id: wrap1', '    text: embeddedprobe 旧诊断是缓存损坏引起页面卡顿。', '    active: false',
    '  - id: wrap2', '    text: boldprobe 旧诊断是渲染器故障引起窗口冻结。', '    active: false',
    '  - id: wrap3', '    text: duplicateprobe 旧诊断是磁盘损坏。', '    active: false',
    '  - id: wrap4', '    text: duplicateprobe 旧诊断是磁盘损坏。', '    active: true',
    '  - id: wrap5', '    text: retainedprobe 独立检查仍然有效。', '    active: true',
    '---', '## 结论',
    '- 第一轮现场记录：embeddedprobe 旧诊断是缓存损坏引起页面卡顿。附上当时的采样数据。',
    '- 第二轮现场记录：boldprobe 旧诊断是**渲染器故障**引起窗口冻结。附上当时的采样数据。', '',
  ].join('\n'))
  // 另一张卡里的独立事件同句：不能被 demo 的撤回一起抹掉
  await fs.writeFile(path.join(dir, 'independent.md'), [
    '---', 'title: independent event', 'status: approved', 'scope: [domain:engineering]',
    'atoms:',
    '  - id: ind1', '    nature: fact',
    '    text: oldprobe 历史失败归因为浏览器渲染错误，调整刷新频率之后当时恢复了显示。', '    active: true',
    '---', '## 结论', 'oldprobe 历史失败归因为浏览器渲染错误，调整刷新频率之后当时恢复了显示。', '',
  ].join('\n'))
  // 同句独立的撤回热缓存测试卡
  await fs.writeFile(path.join(dir, 'live.md'), [
    '---', 'title: live card', 'status: approved', 'scope: [domain:engineering]',
    'atoms:',
    '  - id: live1', '    nature: fact', '    text: flareup 旧结论说缓存损坏。', '    active: true',
    '---', '## 结论', 'flareup 旧结论说缓存损坏。', '',
  ].join('\n'))
  await fs.writeFile(path.join(dir, 'live2.md'), [
    '---', 'title: live card other', 'status: approved', 'scope: [domain:engineering]',
    'atoms:',
    '  - id: live21', '    nature: fact', '    text: flareup 旧结论说缓存损坏。', '    active: true',
    '---', '## 结论', 'flareup 旧结论说缓存损坏。', '',
  ].join('\n'))
  await fs.writeFile(path.join(dir, 'crlf.md'),
    ['---', 'title: crlfcard', 'status: approved', 'atoms:',
      '  - id: c1', '    nature: fact', '    text: crlfprobe 已撤回的判断，这是一句长度足够的正文句子，用来核对失效原子与正文同文绑定是否生效。', '    active: false',
      '---', '## 结论', 'crlfprobe 已撤回的判断，这是一句长度足够的正文句子，用来核对失效原子与正文同文绑定是否生效。', '## 更新记录', '- crlfupdate 新记录。', ''].join('\r\n'))

  process.env.MEM_VAULT = vault
  delete process.env.MEM_INDEX
  delete process.env.MEM_INDEX_DIR
  process.env.MEM_VECTOR = '0'
  process.env.MEM_RERANK = '0'
  delete process.env.MEM_CASES
  const idx = await import('../src/index.mjs')
  await idx.build()

  // 单元断言：失效原子的同文正文不能是 active；独立卡同句必须仍有效
  const db = new DatabaseSync(path.join(vault, '.index', 'memory.sqlite'), { readOnly: true })
  const rows = db.prepare("SELECT card_id, active, text FROM atoms WHERE nature='body'").all()
  const demoId = rows.find((r) => r.text.includes('conditionprobe'))?.card_id
  const demoInactive = rows.find((r) => r.text.startsWith('oldprobe') && r.card_id === demoId)
  assert.equal(demoInactive.active, 0, '同卡同文正文必须随失效原子失效')
  const activeCopies = rows.filter((r) => r.text.startsWith('oldprobe') && r.active === 1)
  assert.equal(activeCopies.length, 1, '其他卡的独立同句事件必须保持有效')
  assert.equal(db.prepare("SELECT active FROM atoms WHERE id='c1'").get().active, 0)
  const crlfBody = rows.find((r) => r.text.includes('crlfprobe'))
  assert.equal(crlfBody?.active, 0, 'CRLF 下同文正文也必须失效')
  db.close()
  for (const includeDeleted of [false, true]) {
    const paths = (q) => idx.query(q, { includeDeleted }).ranked.map((r) => r.path)
    for (const q of ['embeddedprobe', 'boldprobe', 'duplicateprobe']) {
      assert.deepEqual(paths(q), [], `撤回内容不能复活：${q} includeDeleted=${includeDeleted}`)
    }
    assert.deepEqual(paths('retainedprobe'), ['03-Knowledge/wrapped.md'])
    assert.deepEqual(paths('oldprobe'), ['03-Knowledge/independent.md'])
  }
  assert.equal(idx.query('oldprobe').ranked.some((r) => r.path.includes('demo.md')), false)
  assert.equal(idx.query('oldprobe').ranked.some((r) => r.path.includes('independent.md')), true)
  assert.equal(idx.query('conditionprobe').ranked.some((r) => r.path.includes('demo.md')), true)
  assert.equal(idx.query('newprobe').ranked.some((r) => r.path.includes('demo.md')), true)
  assert.equal(idx.query('crlfupdate').ranked.some((r) => r.path.includes('crlf.md')), true)

  // The legacy memory_recall endpoint reads Markdown and caches the card list.
  const { search: legacy } = await import('../src/capture/store.js')
  const legacyFile = path.join(dir, 'legacy.md')
  const text = [
    '---', 'title: legacy card', 'status: approved', 'atoms:',
    '  - id: legacy1', '    text: legacyprobe old assertion', '    active: true',
    '  - id: legacy2', '    text: goodlegacy current evidence', '    active: true',
    '---', '## 结论', 'prefix legacyprobe **old** assertion suffix', 'goodlegacy current evidence',
  ].join('\n')
  await fs.writeFile(legacyFile, text)
  assert.equal((await legacy(vault, 'legacyprobe')).length, 1)
  const withdrawn = text.replace('active: true', 'active: false')
  await fs.writeFile(legacyFile, withdrawn)
  assert.equal((await legacy(vault, 'legacyprobe')).length, 0)
  const current = await legacy(vault, 'goodlegacy', { semantic: true })
  assert.equal(current.length, 1)
  assert.doesNotMatch(current[0].summary, /legacyprobe/)
  for (const state of ['historical', 'discarded']) {
    await fs.writeFile(legacyFile, text.replace('status: approved', 'status: approved\nchange_state: ' + state))
    assert.equal((await legacy(vault, 'goodlegacy')).length, 0)
  }
  await fs.unlink(legacyFile)
  // 真实 stdio 往返
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../src/server.mjs', import.meta.url))],
    env: {
      HOME: tmp, USERPROFILE: tmp, DSH_HOME: tmp, MEM_VAULT: vault,
      MEM_VECTOR: '0', MEM_RERANK: '0',
    },
  }))
  const search = async (query, extra = {}) => {
    const ans = await client.callTool({ name: 'memory_search', arguments: { query, limit: 5, ...extra } })
    assert.ok(!ans.isError)
    return ans.content[0].text
  }
  const oldText = await search('oldprobe')
  assert.doesNotMatch(oldText, /\n路径：03-Knowledge\/demo\.md/)
  assert.match(oldText, /\n路径：03-Knowledge\/independent\.md/)
  assert.doesNotMatch(await search('oldprobe', { include_deleted: true }), /\n路径：03-Knowledge\/demo\.md/)
  for (const q of ['embeddedprobe', 'boldprobe', 'duplicateprobe']) {
    assert.doesNotMatch(await search(q, { include_deleted: true }), /\n路径：03-Knowledge\/wrapped\.md/)
  }
  assert.match(await search('conditionprobe'), /conditionprobe 仅适用于早期测试环境/)
  assert.match(await search('newprobe'), /newprobe 原判断已撤回/)
  const titleText = await search('titleprobe')
  assert.match(titleText, /仅标题匹配/)
  assert.doesNotMatch(titleText, /依据（判断链）/)
  const planText = await search('futureprobe')
  assert.match(planText, /未执行/)
  assert.doesNotMatch(planText, /依据（判断链）/)

  // 读后撤回：同一进程先查一次建立热缓存，再关闭原子并追加更新，随即再查
  const before = await search('flareup')
  assert.match(before, /\n路径：03-Knowledge\/live\.md/)
  const upd = await client.callTool({ name: 'memory_update', arguments: {
    path: '03-Knowledge/live.md', close_atom: 'live1', text: '短更短更新XYZ',
  } })
  assert.ok(!upd.isError)
  const after = await search('flareup')
  assert.doesNotMatch(after, /\n路径：03-Knowledge\/live\.md/)
  assert.match(after, /\n路径：03-Knowledge\/live2\.md/)
  assert.match(await search('短更短更新XYZ'), /\n路径：03-Knowledge\/live\.md/)
  console.log('PASS  失效同文/独立事件同句/适用条件/更新遗漏/仅标题/待办/CRLF/读后撤回')
} finally {
  await client.close().catch(() => {})
  await fs.rm(tmp, { recursive: true, force: true })
}
