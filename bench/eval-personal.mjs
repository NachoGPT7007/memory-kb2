// 每组都从空目录开始，通过 CLI 建库、MCP stdio 搜索。只报告题号和排名，不打印卡片或问题。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const file = process.argv[2] || new URL('./personal-engineering.json', import.meta.url)
const { cards, cases } = JSON.parse(await fs.readFile(file, 'utf8'))
const ids = new Set(cards.map(c => c.id))
assert.ok(ids.size > 0 && ids.size === cards.length, '卡片 id 必须唯一')
for (const c of cards) {
  assert.ok(/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(c.id) && typeof c.id === 'string')
  assert.ok(typeof c.title === 'string' && c.title.trim() && !/[\r\n]/.test(c.title))
  assert.ok(typeof c.text === 'string' && c.text.trim())
}
for (const c of cases) {
  assert.ok(typeof c.q === 'string' && c.q.trim() && typeof c.group === 'string' && c.group.trim())
  assert.ok(c.want === null || ids.has(c.want), '标准答案必须对应卡片 id 或 null')
}
assert.ok(cases.some(c => c.want === null) && cases.some(c => c.want !== null), '需要正例和负例')
const cli = fileURLToPath(new URL('../bin/memory-kb2.mjs', import.meta.url))

async function evaluate(settings) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kb2-personal-'))
  const client = new Client({ name: 'personal-bench', version: '1' })
  try {
    const vault = path.join(home, 'vault')
    const dir = path.join(vault, '03-Knowledge')
    await fs.mkdir(dir, { recursive: true })
    for (const c of cards) {
      const lines = ['---', 'title: ' + c.title, 'status: approved', '---', '', '## 结论', '', c.text, '']
      await fs.writeFile(path.join(dir, c.id + '.md'), lines.join('\n'), { flag: 'wx' })
    }
    const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, DSH_HOME: home,
      MEM_VAULT: vault, MEM_VECTOR: '0', MEM_RERANK: '0', MEM_FEEDBACK_BOOST: '0', MEM_RESULT_CACHE: '0', ...settings }
    execFileSync(process.execPath, [cli, 'index'], { env, cwd: home })
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'serve'], cwd: home, env }))
    const rows = []
    for (const [i, c] of cases.entries()) {
      const result = await client.callTool({ name: 'memory_search', arguments: { query: c.q, limit: 5 } })
      assert.ok(!result.isError, 'MCP 调用失败，题号 ' + (i + 1))
      const text = result.content[0].text
      const hits = [...text.matchAll(/^### \d+\. .+\r?\n路径：03-Knowledge[\\/]([a-z0-9-]+)\.md(?=\s|$)/gm)].map(m => m[1])
      const expected = text.startsWith('记忆库中没有') ? 0 : Number(/^检索到 (\d+) 条/.exec(text)?.[1])
      assert.equal(hits.length, expected, '结果格式变化或路径解析失败')
      assert.ok(hits.length <= 5 && hits.every(id => ids.has(id)))
      rows.push({ n: i + 1, group: c.group, rank: c.want === null ? null : hits.indexOf(c.want) + 1, returned: hits.length })
    }
    return rows
  } finally {
    try { await client.close() } finally { await fs.rm(home, { recursive: true, force: true }) }
  }
}

function metrics(rows) {
  const positives = rows.filter(r => r.rank !== null)
  const negatives = rows.filter(r => r.rank === null)
  const hits = k => positives.filter(r => r.rank > 0 && r.rank <= k).length
  return { positives: positives.length, hit1: hits(1), hit3: hits(3), hit5: hits(5),
    mrr5: positives.length ? +(positives.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / positives.length).toFixed(4) : null,
    negatives: negatives.length, falseReturns: negatives.filter(r => r.returned > 0).length }
}

const variants = {
  baseline: {},
  engineering: { MEM_TOKENIZER: 'engineering' },
  lowerTitle: { MEM_TOKENIZER: 'engineering', MEM_TITLE_W: '1.3' },
  fielded: { MEM_TOKENIZER: 'engineering', MEM_BM25F: '1' },
}
const report = { cards: cards.length, cases: cases.length, variants: {} }
for (const [name, settings] of Object.entries(variants)) {
  const rows = await evaluate(settings)
  const groups = Object.entries(Object.groupBy(rows, r => r.group))
  report.variants[name] = { settings, ...metrics(rows),
    groups: Object.fromEntries(groups.map(([group, subset]) => [group, metrics(subset)])),
    missedTop1: rows.filter(r => r.rank !== null && r.rank !== 1).map(r => r.n),
    falseReturnIds: rows.filter(r => r.rank === null && r.returned).map(r => r.n) }
}
console.log(JSON.stringify(report, null, 2))
