// 新目录、增量、分词切换、BM25F 证据与统计量。始终使用临时目录。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'kb2-init-'))
try {
  const vault = path.join(home, '工程 示例')
  const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home, MEM_VAULT: vault,
    MEM_VECTOR: '0', MEM_RERANK: '0', MEM_BM25F: '1' }
  const cli = fileURLToPath(new URL('../bin/memory-kb2.mjs', import.meta.url))
  const command = (...args) => execFileSync(process.execPath, [cli, ...args],
    { env, cwd: home, encoding: 'utf8', stdio: 'pipe' })
  assert.throws(() => command('init'), /用法/)
  command('init', vault)
  assert.match(command('index'), /总计：1 卡/)
  assert.match(command('search', '增量同步'), /工程卡修改后/)
  const file = path.join(vault, '03-Knowledge', 'first-card.md')
  const first = await fs.readFile(file, 'utf8')
  await fs.appendFile(file, '\n## 结论\n\n使用 FOO_PORT=8123.\n')
  assert.throws(() => command('init', vault), /EEXIST/)
  assert.ok((await fs.readFile(file, 'utf8')).length > first.length)
  assert.match(command('index'), /更新 1/)
  assert.match(command('search', '8123'), /无命中/)
  env.MEM_BODY_MIN = '2'
  assert.match(command('index'), /bodyMin/)
  assert.match(command('search', 'FOO_PORT'), /FOO_PORT=8123/)
  env.MEM_TOKENIZER = 'engineering'
  assert.match(command('index'), /tokenizer/)
  assert.match(command('search', '8123'), /FOO_PORT=8123/)
  assert.match(command('index'), /跳过 1/)
  for (const name of Object.keys(process.env)) if (name.startsWith('MEM_')) delete process.env[name]
  Object.assign(process.env, env)
  const idx = await import('../src/index.mjs')
  assert.deepEqual([...idx.tokenize('42 503 8123 23505 123456 api.yml.').keys()], ['503', '8123', '23505', 'api.yml'])
  const hit = idx.hybridQuery('工程卡 8123').ranked[0]
  assert.equal(hit.hitAtoms[0]?.text, '使用 FOO_PORT=8123.')
  assert.equal(hit.hitAtoms[0]?.nature, 'body')
  const extra = path.join(vault, 'other.md')
  await fs.writeFile(extra, '---\ntitle: example\n---\n\nshort answer.\n')
  assert.equal((await idx.sync()).added, 1)
  await fs.appendFile(file, '\n## 验证\n\nAPI 用默认配置。\n\nZULU_FLAG=1 才会重试。\n')
  await fs.appendFile(extra, '\n\n另一种 API 配置。\n')
  await idx.sync({ force: true })
  assert.match(idx.query('ZULU_FLAG API').ranked[0].text, /ZULU_FLAG=1/)
  const compare = () => {
    const db = new DatabaseSync(path.join(vault, '.index', 'memory.sqlite'))
    const cached = idx.query('工程卡 8123 short').ranked
    db.exec("DELETE FROM meta WHERE k='field_averages'")
    db.close()
    assert.deepEqual(idx.query('工程卡 8123 short').ranked, cached)
  }
  compare()
  await fs.unlink(extra)
  assert.equal((await idx.sync()).deleted, 1)
  compare()
  console.log('PASS  init 防覆盖、短卡、数字与文件名、BM25F 真实依据和增删后统计一致')
} finally {
  await fs.rm(home, { recursive: true, force: true })
}
