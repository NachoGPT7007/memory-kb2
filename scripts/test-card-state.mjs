// 卡片状态接入检索：change_state / replaced_by 解析入库；
// historical/discarded 默认不召回（include_deleted 可查），transformed/modified 照常返回但带状态标注。
// 全部使用临时目录，不碰真实 vault。
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kb2-cardstate-'))
const vault = path.join(tmp, 'vault')
const dir = path.join(vault, '03-Knowledge')
const client = new Client({ name: 'kb2-cardstate', version: '1.0' })
const card = (title, state, extra, atoms) => [
  '---', `title: ${title}`, 'status: approved',
  ...(state ? [`change_state: ${state}`] : []),
  ...(extra ? [extra] : []),
  'atoms:',
  ...atoms.flatMap(([id, text, active = true]) => [
    `  - id: ${id}`, '    nature: fact', `    text: ${text}`, `    active: ${active}`, '',
  ]),
  '---', `# ${title}`, '',
].join('\n')
try {
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'hist.md'), card('历史卡', 'historical', '', [['h1', 'histprobe 旧结论说缓存损坏，已被新方案替代。']]))
  await fs.writeFile(path.join(dir, 'disc.md'), card('已放弃方案卡', 'discarded', '', [['d1', 'discprobe 已放弃的迁移方案。']]))
  await fs.writeFile(path.join(dir, 'trans.md'), card('前提变化卡', 'transformed', 'replaced_by: 03-Knowledge/newer.md', [['t1', 'transprobe 前提已经变化，核对适用条件。']]))
  await fs.writeFile(path.join(dir, 'mod.md'), card('直接变更卡', 'modified', '', [['m1', 'modprobe 实现已经变更。']]))
  await fs.writeFile(path.join(dir, 'cur.md'), card('当前卡', 'current', '', [['c1', 'curprobe 当前有效。']]))
  await fs.writeFile(path.join(dir, 'plain.md'), card('未标注卡', '', '', [['p1', 'plainprobe 尚未标注状态。']]))
  await fs.writeFile(path.join(dir, 'newer.md'), card('新方案卡', 'current', '', [['n1', 'newerprobe 新方案。']]))
  // 固定历史卡在同目录候选前列，避免恰好掉出最近三张而假通过。
  const recent = new Date(Date.now() + 10000)
  for (const file of ['hist.md', 'disc.md']) await fs.utimes(path.join(dir, file), recent, recent)

  process.env.MEM_VAULT = vault
  delete process.env.MEM_INDEX
  delete process.env.MEM_INDEX_DIR
  process.env.MEM_VECTOR = '0'
  process.env.MEM_RERANK = '0'
  delete process.env.MEM_CASES
  const idx = await import('../src/index.mjs')
  await idx.build()

  // 单元断言：索引层
  const histDefault = idx.query('histprobe').ranked
  assert.equal(histDefault.some((r) => r.path === '03-Knowledge/hist.md'), false, 'historical 默认不召回')
  const histIncluded = idx.query('histprobe', { includeDeleted: true }).ranked
  const histHit = histIncluded.find((r) => r.path === '03-Knowledge/hist.md')
  assert.ok(histHit, 'include_deleted 时 historical 可见')
  assert.equal(histHit.change_state, 'historical', 'query 结果带 change_state')
  assert.equal(idx.query('discprobe').ranked.some((r) => r.path === '03-Knowledge/disc.md'), false, 'discarded 默认不召回')
  assert.equal(idx.query('discprobe', { includeDeleted: true }).ranked.some((r) => r.path === '03-Knowledge/disc.md'), true)
  const transHit = idx.query('transprobe').ranked.find((r) => r.path === '03-Knowledge/trans.md')
  assert.ok(transHit && transHit.change_state === 'transformed', 'transformed 照常召回并带状态')
  assert.equal(transHit.replaced_by, '03-Knowledge/newer.md', 'replaced_by 解析入库')
  assert.equal(idx.query('modprobe').ranked.find((r) => r.path === '03-Knowledge/mod.md')?.change_state, 'modified')
  assert.equal(idx.query('curprobe').ranked.some((r) => r.path === '03-Knowledge/cur.md'), true, 'current 照常召回')
  assert.equal(idx.query('plainprobe').ranked.some((r) => r.path === '03-Knowledge/plain.md'), true, '未标注照常召回')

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
  const histText = await search('histprobe')
  assert.doesNotMatch(histText, /路径：03-Knowledge\/hist\.md/)
  assert.match(histText, /已归档\/已历史化匹配卡默认未返回/)
  const histAll = await search('histprobe', { include_deleted: true })
  assert.match(histAll, /路径：03-Knowledge\/hist\.md/)
  assert.match(histAll, /变更状态：historical（历史参考，非当前依据）/)
  const transText = await search('transprobe')
  assert.match(transText, /变更状态：transformed（前提变化，核对适用条件）/)
  assert.match(transText, /已被取代：03-Knowledge\/newer\.md/)
  assert.match(await search('modprobe'), /变更状态：modified（直接变更，核对现状）/)
  const current = await search('curprobe')
  assert.match(current, /路径：03-Knowledge\/cur\.md/)
  assert.doesNotMatch(current, /历史卡|已放弃方案卡|03-Knowledge\/(?:hist|disc)\.md/, '同目录提示不得泄漏退役卡')
  const map = async (include_deleted) => {
    const ans = await client.callTool({ name: 'memory_map', arguments: { dir: '03-Knowledge', include_deleted } })
    assert.ok(!ans.isError)
    return ans.content[0].text
  }
  const visible = await map(false)
  assert.match(visible, /当前卡/)
  assert.doesNotMatch(visible, /历史卡|已放弃方案卡|03-Knowledge\/(?:hist|disc)\.md/)
  const history = await map(true)
  assert.match(history, /历史卡/)
  assert.match(history, /已放弃方案卡/)
  console.log('PASS  卡片状态接入检索（historical/discarded 隐藏、state/replaced_by 标注）')
} finally {
  await client.close().catch(() => {})
  await fs.rm(tmp, { recursive: true, force: true })
}
