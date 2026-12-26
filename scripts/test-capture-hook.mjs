// 自动沉淀 hook 入口回归：stdin JSON（transcript_path / transcriptPath / 文本字段）
// → runStandaloneCapture 写卡；source 写进卡片来源标签；静默失败退出 0。全程临时目录。
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kb2-hook-'))
const vault = path.join(tmp, 'vault')
const transcript = path.join(tmp, 'transcript.jsonl')
const env = {
  ...process.env, HOME: tmp, USERPROFILE: tmp, DSH_HOME: tmp, MEM_VAULT: vault,
  MEM_VECTOR: '0', MEM_RERANK: '0', MEM_ALIAS: '0', MEM_CASES: '0',
}
for (const k of Object.keys(env)) if (/^(MEMORY_LLM|OPENAI|DEEPSEEK|ALI_|DASHSCOPE)/.test(k)) delete env[k]

const listMd = async (dir) => {
  const out = []
  for (const e of await fs.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...await listMd(p))
    else if (e.name.endsWith('.md')) out.push(p)
  }
  return out
}

try {
  await fs.mkdir(vault, { recursive: true })
  const longText = '排查发现增量同步会在卡片改动之后把索引重建回来，结论是改了 frontmatter 的 change_state 字段之后需要重新同步索引；验证方式是用 memory_stats 与 memory_search 看状态标注是否正确，连续两次复测结果一致。'
  await fs.writeFile(transcript, [
    JSON.stringify({ message: { role: 'user', content: '我们排查了一个索引问题，请记录结论。' } }),
    JSON.stringify({ message: { role: 'assistant', content: longText } }),
  ].join('\n') + '\n')

  // 1) Claude Code / Codex 风格：transcript_path
  let r = spawnSync(process.execPath, [path.join(root, 'bin/memory-kb2.mjs'), 'hook', 'claude'], {
    input: JSON.stringify({ transcript_path: transcript, session_id: 's1' }), env, encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  let files = await listMd(vault)
  assert.equal(files.length >= 1, true, 'hook 应写出一张卡')
  const card = await fs.readFile(files[0], 'utf8')
  assert.match(card, /^source: claude$/m, 'source 标签应为 claude')
  assert.match(card, /^status: pending$/m, '默认待审核')
  assert.match(card, /增量同步/)

  // 2) Antigravity 风格：camelCase transcriptPath + 独立 bin
  r = spawnSync(process.execPath, [path.join(root, 'bin/memory-kb2-hook.mjs'), 'antigravity'], {
    input: JSON.stringify({ transcriptPath: transcript, conversationId: 'c1', lastUserInput: 'x' }),
    env: { ...env, MEM_VAULT: path.join(tmp, 'vault-agy') }, encoding: 'utf8',
  })
  assert.equal(r.status, 0, r.stderr)
  const agyFiles = await listMd(path.join(tmp, 'vault-agy'))
  assert.equal(agyFiles.length >= 1, true, 'camelCase transcriptPath 应写出卡片')
  assert.match(await fs.readFile(agyFiles[0], 'utf8'), /^source: antigravity$/m)

  // 3) 空输入/过短输入：静默跳过，退出 0，不写卡
  r = spawnSync(process.execPath, [path.join(root, 'bin/memory-kb2.mjs'), 'hook', 'claude'], { input: '', env, encoding: 'utf8' })
  assert.equal(r.status, 0)
  r = spawnSync(process.execPath, [path.join(root, 'bin/memory-kb2.mjs'), 'hook', 'claude'], {
    input: JSON.stringify({ text: '太短' }), env, encoding: 'utf8',
  })
  assert.equal(r.status, 0)
  assert.equal((await listMd(vault)).length, files.length, '过短输入不应写卡')

  console.log('PASS  自动沉淀 hook（transcript_path / transcriptPath / source 标签 / 静默跳过）')
} finally {
  await fs.rm(tmp, { recursive: true, force: true })
}
