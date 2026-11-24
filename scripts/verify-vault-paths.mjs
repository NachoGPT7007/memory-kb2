#!/usr/bin/env node
/**
 * vault 路径解析一致性断言（2026-11-24）。
 *
 * 为什么需要：核心包（src/paths.mjs 的 resolveVault）与 DSH 插件
 * （dsh-memory-kb2/lib/constants.js 的 resolveDefaultVault）是两套独立实现，
 * 各自决定「库在哪」。任何一边的顺序漂移，都会变成「插件写 A 库、MCP 查 B 库」，
 * 表现为「刚沉淀的卡搜不到」——两边都不报错，排障要花很久。
 *
 * 本脚本只做路径断言，不碰检索、不碰索引、不跑评测集。
 * 插件的路径通过 DSH_MEMORY_KB2_DIR 传入；不传时只验证核心包一侧。
 *
 * 用法：
 *   node scripts/verify-vault-paths.mjs
 *   DSH_MEMORY_KB2_DIR=~/dsh-armory/packages/dsh-memory-kb2 node scripts/verify-vault-paths.mjs
 */

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CORE = path.join(HERE, '..', 'src', 'paths.mjs')
const PLUGIN_DIR = String(process.env.DSH_MEMORY_KB2_DIR || '').trim()
const PLUGIN = PLUGIN_DIR ? path.join(PLUGIN_DIR, 'lib', 'constants.js') : ''

const fail = []
const check = (name, got, want) => {
  const ok = String(got) === String(want)
  console.log(`${ok ? '✓' : '✗'} ${name}: ${got}${ok ? '' : `（期望 ${want}）`}`)
  if (!ok) fail.push(name)
}

/** 在给定的 env 下算出一侧的解析结果；env 里不该继承的变量要显式删掉。 */
function resolve(kind, env) {
  const target = kind === 'core' ? CORE : PLUGIN
  const fn = kind === 'core' ? 'resolveVault' : 'resolveDefaultVault'
  const base = { ...process.env, ...env }
  for (const k of ['MEM_VAULT', 'MEMORY_VAULT_DIR', 'DSH_HOME']) {
    if (!(k in env)) delete base[k]
  }
  const r = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    `import { ${fn} } from ${JSON.stringify('file://' + target)}; process.stdout.write(${fn}())`,
  ], { env: base, encoding: 'utf8' })
  if (r.status !== 0) throw new Error(`${kind} 解析失败：${r.stderr || r.status}`)
  return r.stdout.trim()
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb2-vault-paths-'))
const withVault = path.join(tmp, 'with-vault')
const withoutVault = path.join(tmp, 'without-vault')
fs.mkdirSync(path.join(withVault, 'memory-vault'), { recursive: true })
fs.mkdirSync(withoutVault, { recursive: true })
const home = os.homedir()

try {
  // 1. 显式 MEM_VAULT：两边都必须用它（跨宿主复用的前提）
  const explicit = path.join(tmp, 'explicit-vault')
  check('显式 MEM_VAULT（核心）', resolve('core', { MEM_VAULT: explicit }), explicit)
  if (PLUGIN) check('显式 MEM_VAULT（插件）', resolve('plugin', { MEM_VAULT: explicit }), explicit)

  // 2. 插件历史变量名：插件认，核心不认（核心只认 MEM_VAULT）
  if (PLUGIN) check('MEMORY_VAULT_DIR（插件兼容）', resolve('plugin', { MEMORY_VAULT_DIR: explicit }), explicit)

  // 3. DSH_HOME 下已有 memory-vault：两边都用它（DSH 用户可以零配置）
  check('DSH vault 存在（核心）', resolve('core', { DSH_HOME: withVault }), path.join(withVault, 'memory-vault'))
  if (PLUGIN) check('DSH vault 存在（插件）', resolve('plugin', { DSH_HOME: withVault }), path.join(withVault, 'memory-vault'))

  // 4. DSH_HOME 下没有 vault：兜底到 ~/.memory-vault，不再塞进 ~/.dsh
  const fallback = path.join(home, '.memory-vault')
  check('无 DSH vault 兜底（核心）', resolve('core', { DSH_HOME: withoutVault }), fallback)
  if (PLUGIN) check('无 DSH vault 兜底（插件）', resolve('plugin', { DSH_HOME: withoutVault }), fallback)

  // 5. 连 DSH_HOME 都没有（模拟一台纯净机器）：兜底到该 HOME 下的 ~/.memory-vault。
  //    注意不能只看本机当前状态：本机 ~/.dsh/memory-vault 真实存在，第 5 条会命中
  //    DSH 分支而不是兜底，所以这里换一个空的 HOME 来模拟新用户。
  const blankHome = path.join(tmp, 'blank-home')
  fs.mkdirSync(blankHome, { recursive: true })
  const blankFallback = path.join(blankHome, '.memory-vault')
  check('纯净机器兜底（核心）', resolve('core', { HOME: blankHome }), blankFallback)
  if (PLUGIN) check('纯净机器兜底（插件）', resolve('plugin', { HOME: blankHome }), blankFallback)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

if (!PLUGIN) {
  console.log('\n提示：未设 DSH_MEMORY_KB2_DIR，只验证了核心包一侧；插件侧断言已跳过。')
}
if (fail.length) {
  console.error(`\n✗ ${fail.length} 项不一致：${fail.join('、')}`)
  process.exitCode = 1
} else {
  console.log('\n✓ 全部一致')
}
