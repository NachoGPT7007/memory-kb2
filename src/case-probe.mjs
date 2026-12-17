// 可信检查目录的加载与「下一项检查」选择。
// 检查只能来自宿主提供的只读目录（MEM_CASE_PROBES）；卡片正文里的命令永不执行，
// 也不从卡片里生成检查指令。
import { readFileSync } from 'node:fs'

const KEY_RE = /^[a-z][a-z0-9_-]{0,63}$/

/**
 * 读取可信探针目录。文件不存在由其调用方决定（没有目录=不生成检查），
 * 但文件被显式指定且损坏时必须报错，不能静默当作空目录。
 */
export function loadTrustedProbes(file) {
  if (!file) return new Map()
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  if (!Array.isArray(raw)) throw new Error('MEM_CASE_PROBES 必须是数组')
  const map = new Map()
  for (const [i, p] of raw.entries()) {
    if (!p || typeof p !== 'object') throw new Error(`探针[${i}] 不是对象`)
    if (typeof p.key !== 'string' || !KEY_RE.test(p.key)) throw new Error(`探针[${i}].key 非法`)
    if (typeof p.check !== 'string' || !p.check.length || p.check.length > 320) throw new Error(`探针[${i}].check 非法`)
    if (p.cost !== undefined && (!Number.isFinite(Number(p.cost)) || Number(p.cost) <= 0)) throw new Error(`探针[${i}].cost 必须为正数`)
    // 只有明确只读的条目才进入可信目录；其余条目保留在文件里也不使用。
    if (p.readOnly !== true) continue
    if (map.has(p.key)) throw new Error(`探针 key 重复：${p.key}`)
    map.set(p.key, { key: p.key, check: p.check, cost: p.cost === undefined ? 1 : Number(p.cost), readOnly: true })
  }
  return map
}

/**
 * 按 DESIGN.md §5 的区分分选择一项检查：
 *   对每个未知字段，统计「值已知且互不相同」的无序事件对，除以全部候选对数，再除以正的检查成本；
 *   缺失值不给分；得分相同优先更低成本，再按键名稳定排序。
 * 单例缺前提时退回一个直接验证该前提的只读检查。
 */
export function selectProbe(candidates, observed, probes) {
  const unique = []
  const seen = new Set()
  for (const c of candidates) {
    if (seen.has(c.eventId)) continue
    seen.add(c.eventId)
    unique.push(c)
  }
  if (!unique.length || !probes?.size) return null
  const n = unique.length
  const totalPairs = n * (n - 1) / 2
  const unknown = new Set()
  for (const c of unique) {
    for (const k of Object.keys(c.requires || {})) {
      if (!Object.prototype.hasOwnProperty.call(observed, k)) unknown.add(k)
    }
  }
  const scored = []
  const singlePremise = []
  for (const key of [...unknown].sort()) {
    const p = probes.get(key)
    if (!p || p.readOnly !== true) continue
    const known = unique.filter((c) => Object.prototype.hasOwnProperty.call(c.requires || {}, key))
    if (!known.length) continue
    let diff = 0
    if (n === 1) {
      // 只有一个候选时，检查用来验证它的缺失前提（不是分开多个候选）。
      scored.push({ key, p, score: 1 / p.cost })
      continue
    }
    for (let i = 0; i < known.length; i++) {
      for (let j = i + 1; j < known.length; j++) {
        if (known[i].requires[key] !== known[j].requires[key]) diff++
      }
    }
    if (diff === 0) {
      // 候选条件键互不相交时（每个键只被一个候选声明），没有检查能直接分开事件对；
      // 保留为「验证单个候选前提」的兜底项，仅在没有任何可区分检查时使用。
      if (known.length === 1) singlePremise.push({ key, p, score: 0 })
      continue
    }
    scored.push({ key, p, score: diff / totalPairs / p.cost })
  }
  if (!scored.length) scored.push(...singlePremise)
  if (!scored.length) return null
  scored.sort((a, b) => b.score - a.score || a.p.cost - b.p.cost || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
  const best = scored[0]
  // 分支：只列历史里已知的取值，当前现场未观测的取值保持未知，不编造。
  const byValue = new Map()
  for (const c of unique) {
    if (!Object.prototype.hasOwnProperty.call(c.requires || {}, best.key)) continue
    const v = c.requires[best.key]
    if (!byValue.has(v)) byValue.set(v, [])
    const arr = byValue.get(v)
    if (arr.length < 5) arr.push(c.eventId)
  }
  const branches = [...byValue.entries()].slice(0, 5).map(([value, ids]) => ({ value, ids }))
  return { key: best.key, check: best.p.check, branches }
}
