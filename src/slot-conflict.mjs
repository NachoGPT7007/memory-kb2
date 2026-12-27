import { RETIRED_STATES_SQL } from './validity.mjs'
import { scopeFilter } from './scope.mjs'

// 同槽位（fact_key）冲突提示（2026-11-24）。
//
// 要解决的问题：LLM 拿到一张 2026-11-20 的卡，看到「端口是 7999」就当作依据，
// 但库里可能已有更新的卡写了别的值。卡片本身没有失效标记，fact_key 也只是个
// 写入时埋下的槽位标识——召回时完全没用上。
//
// 本函数只做「提示」：找出同一 fact_key、来自**别的卡**、mtime **更新**、
// 且文本**不同**的原子，交给展示层加一行标注。它不改排序、不改索引、不改卡片。
//
// 措辞为什么不写「已过期」：实测本库两个跨卡槽位里，
//   arch:dsh-parallel          —— 真替换（两端对等 → 主机为中心）
//   version:ds-harness-remote  —— 同值不同表述（两条都是 npm latest 0.6.7）
// 文本不同不等于值不同。所以只如实报告「同槽位另有更新表述」，由读者判断。

const norm = (s) => String(s ?? '').replace(/\s+/g, ' ').trim()

/**
 * @param {{ prepare: (sql: string) => { all: (...p: any[]) => any[] } }} db 只读连接
 * @param {Array<{ key?: string, text?: string, path?: string, mtime?: number, i?: number, j?: number }>} entries
 *   待检查的原子；只有带 key 的会被查。i/j 是调用方的定位序号，原样回传。
 * @returns {Map<string, { path: string, date: string, text: string }>} 键为 `${i}:${j}`
 */
export function findSlotConflicts(db, entries, scope = null) {
  const out = new Map()
  const wanted = (entries || []).filter((e) => e && e.key && e.path)
  if (!wanted.length) return out

  const keys = [...new Set(wanted.map((e) => e.key))]
  const ph = keys.map(() => '?').join(',')
  const { clause, args } = scopeFilter(db, scope)
  const rows = db.prepare(`
    SELECT a.fact_key, a.text, c.path, c.mtime
    FROM atoms a JOIN cards c ON c.id = a.card_id
    WHERE a.fact_key IN (${ph}) AND a.active = 1 AND COALESCE(c.status, '') != 'deleted' AND COALESCE(c.change_state,'') NOT IN ${RETIRED_STATES_SQL}${clause}
    ORDER BY c.mtime DESC
  `).all(...keys, ...args)

  const byKey = new Map()
  for (const r of rows) {
    if (!byKey.has(r.fact_key)) byKey.set(r.fact_key, [])
    byKey.get(r.fact_key).push(r)
  }

  for (const e of wanted) {
    const list = byKey.get(e.key) || []
    const curM = Number(e.mtime) || 0
    // 按 mtime 降序排过：第一条满足「别的卡 + 比当前卡新 + 文本不同」的就是最新表述。
    // 没有当前卡 mtime 时（单测或旧索引）退化为「别的卡里最新的」。
    const hit = list.find((r) => r.path !== e.path
      && (curM ? Number(r.mtime) > curM : true)
      && norm(r.text) !== norm(e.text))
    if (!hit) continue
    out.set(`${e.i}:${e.j}`, {
      path: hit.path,
      date: hit.mtime ? new Date(Number(hit.mtime)).toISOString().slice(0, 10) : '',
      text: norm(hit.text),
    })
  }
  return out
}
