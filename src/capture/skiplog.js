// 记忆核心 · 拒绝留痕
//
// 机制来源：LMC-5 `hippocampus.py` 的「拒绝留痕」——入库被拒必须留下可回查的
// 记录，否则「这张卡为什么没进来」只能靠翻 console.log，而 console.log 会随
// 宿主重启消失。这里把每次 skip 追加成一行 JSONL，按大小轮转，永不阻塞主流程。
//
// 落点与 lastSeq 同目录：$DSH_HOME/.state/（DSH_HOME 不可用时退回 ~/.dsh）。
// 留痕失败绝不影响沉淀主流程——所有异常都被吞掉并返回 null。

import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'

/** 单文件上限；超过就把当前文件挪成 `.1`（只保留一代，够回查近期即可）。 */
const MAX_BYTES = 512 * 1024

export function skipLogPath() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
  return path.join(home, '.state', 'memory-kb2-skips.jsonl')
}

/**
 * 追加一条拒绝/跳过记录。
 * @param {{reason:string, detail?:string, session?:string, seq?:number, agent?:string, route?:string}} entry
 * @returns {Promise<object|null>} 实际写入的记录；失败返回 null
 */
export async function recordSkip(entry = {}) {
  try {
    const file = skipLogPath()
    await fs.mkdir(path.dirname(file), { recursive: true })
    const rec = {
      at: new Date().toISOString(),
      reason: String(entry.reason || 'unknown').slice(0, 200),
      ...(entry.detail ? { detail: String(entry.detail).slice(0, 500) } : {}),
      ...(entry.session ? { session: String(entry.session) } : {}),
      ...(entry.seq != null && Number.isFinite(Number(entry.seq)) ? { seq: Number(entry.seq) } : {}),
      ...(entry.agent ? { agent: String(entry.agent) } : {}),
      ...(entry.route ? { route: String(entry.route) } : {}),
    }
    try {
      const st = await fs.stat(file)
      if (st.size > MAX_BYTES) await fs.rename(file, `${file}.1`)
    } catch { /* 文件不存在 = 首次写入 */ }
    await fs.appendFile(file, `${JSON.stringify(rec)}\n`, 'utf8')
    return rec
  } catch {
    return null
  }
}

/**
 * 读最近若干条留痕（新的在前），供 stats / 排障用。
 * @param {{limit?:number}} opts
 */
export async function readSkips({ limit = 20 } = {}) {
  const all = []
  // 旧文件在前，保证按时间顺序累积；最后取尾部 limit 条再反转成「新的在前」。
  for (const file of [`${skipLogPath()}.1`, skipLogPath()]) {
    try {
      const text = await fs.readFile(file, 'utf8')
      for (const line of text.split('\n')) {
        if (!line.trim()) continue
        try { all.push(JSON.parse(line)) } catch { /* 半行/坏行忽略 */ }
      }
    } catch { /* 文件不存在 */ }
  }
  return all.slice(-Math.max(1, limit)).reverse()
}
