// 使用独立磁盘库和合成向量，实际执行后台同步脚本。没有外部推理请求。
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { mock } from 'node:test'
import { EMBED_MODEL } from '../src/constants.mjs'

const root = await fs.mkdtemp(path.join(os.tmpdir(), 'kb2-sync-'))
try {
  process.env.MEM_VAULT = root
  delete process.env.MEM_INDEX
  delete process.env.MEM_INDEX_DIR
  const idx = await import('../src/index.mjs')
  const file = path.join(root, 'sample.md')
  const migration = path.join(root, 'migration.mjs')
  const marker = path.join(root, 'migration-ran')
  await fs.writeFile(migration, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'yes')`)
  const run = (...args) => execFileSync(process.execPath, [
    fileURLToPath(new URL('../vendor/embed/sync-index.mjs', import.meta.url)), ...args,
  ], { env: { PATH: process.env.PATH, HOME: root, USERPROFILE: root, MEM_VAULT: root,
    MEM_MIGRATE_SCRIPT: migration, EMBED_API_MODEL: EMBED_MODEL }, encoding: 'utf8' })

  await fs.writeFile(file, '---\ntitle: testneedle\nstatus: approved\n---\n')
  await idx.build()
  const original = fs.readFile
  const fault = mock.method(fs, 'readFile', async (name, ...rest) => {
    if (name === file) {
      assert.equal(idx.countCards(), 1, '重建期间旧索引仍可读')
      throw new Error('synthetic read error')
    }
    return original(name, ...rest)
  })
  try {
    await assert.rejects(idx.build(), /synthetic read error/)
    await assert.rejects(idx.sync({ force: true }), /synthetic read error/)
  } finally { fault.mock.restore() }
  assert.equal(idx.query('testneedle').ranked.length, 1, '读卡失败必须回滚')
  console.log('PASS  并发读、全量重建回滚与增量同步回滚')
  run('--check')
  assert.equal(await fs.stat(marker).then(() => true, () => false), false, '只读检查不能运行迁移脚本')
  const ids = idx.query('testneedle').ranked.map(x => x.atomId)
  assert.equal(ids.length, 1)
  const meta = path.join(root, '.index', 'vectors.json')
  await fs.writeFile(meta, JSON.stringify({ model: EMBED_MODEL, dim: 2, count: 1, ids }))
  await fs.writeFile(path.join(root, '.index', 'vectors.f32'), new Float32Array([1, 0]))
  await fs.unlink(file)
  run()
  assert.equal(idx.countCards(), 0, '仅删除也要同步')
  assert.deepEqual(JSON.parse(await fs.readFile(meta, 'utf8')).ids, [])
  console.log('PASS  只读检查、删除最后一张卡与向量回收')
} finally {
  await fs.rm(root, { recursive: true, force: true })
}
