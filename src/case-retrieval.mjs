// 只读案例对照：条件三态比较、决策、证据组装。纯函数，不读写磁盘/数据库。
import { tokenize } from './index.mjs'
import { selectProbe } from './case-probe.mjs'
import { validateResponse } from './case-codec.mjs'

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)

function tokenSet(text) {
  return new Set(tokenize(text).keys())
}
function charSet(text) {
  const out = new Set()
  for (const ch of String(text || '').toLowerCase()) {
    if (/[\u4e00-\u9fff]/.test(ch) || /[a-z0-9]/.test(ch)) out.add(ch)
  }
  return out
}
function coverRatio(need, hay) {
  if (!need.size) return 0
  let hit = 0
  for (const t of need) if (hay.has(t)) hit++
  return hit / need.size
}

/** 症状相关性：不要求字符串完全相等，但要达到词面覆盖门槛，避免同组件无关问题被装上。 */
export function symptomRelevant(inputSymptom, caseSymptom) {
  const it = tokenSet(inputSymptom)
  const ct = tokenSet(caseSymptom)
  const bg = coverRatio(it, ct)
  if (bg >= 0.34) return true
  if (bg >= 0.2) {
    const ch = coverRatio(charSet(inputSymptom), charSet(caseSymptom))
    if (ch >= 0.5) return true
  }
  // 两份独立改写里发现：短句「新存的卡写进去了，但搜不出来」对「新卡写入后搜不到」
  // 只有 bg=0.18 / ch=0.38，而噪声对最高只有 bg=0.10 / ch=0.27；补一档低双门槛。
  if (bg >= 0.15) {
    const ch = coverRatio(charSet(inputSymptom), charSet(caseSymptom))
    if (ch >= 0.35) return true
  }
  return false
}

function usableEvidence(c, { evidenceDir = null, evidenceCheck = null } = {}) {
  if (!c.bodyConsistent) return false
  if (!Array.isArray(c.steps) || !c.steps.length) return false
  return c.steps.every((s) =>
    typeof s.observed === 'string' && s.observed.length > 0 &&
    typeof s.action === 'string' && s.action.length > 0 &&
    typeof s.interpretation === 'string' && s.interpretation.length > 0 &&
    typeof s.evidence === 'string' && s.evidence.length > 0 &&
    (!evidenceCheck ? true : evidenceCheck(s.evidence)))
}

function matchConditions(c, observed) {
  const keys = Object.keys(c.requires || {})
  const missing = keys.filter((k) => !Object.prototype.hasOwnProperty.call(observed, k))
  const conflicts = keys.filter((k) => Object.prototype.hasOwnProperty.call(observed, k) && observed[k] !== c.requires[k])
  const matched = keys.filter((k) => Object.prototype.hasOwnProperty.call(observed, k) && observed[k] === c.requires[k])
  const role = !keys.length ? 'lead' : conflicts.length ? 'contrast' : missing.length ? 'conditional' : 'applicable'
  return { keys, missing, conflicts, matched, role }
}

function pickStep(c, probeKey) {
  const steps = c.steps || []
  if (!steps.length) return null
  if (probeKey) {
    const i = steps.findIndex((s) => s.probe === probeKey)
    if (i >= 0) return i
  }
  const reqKeys = new Set(Object.keys(c.requires || {}))
  const i = steps.findIndex((s) => reqKeys.has(s.probe))
  return i >= 0 ? i : 0
}

function makeItem(c, cond, stepIndex, forcedRole = null) {
  const s = c.steps[stepIndex]
  return {
    id: c.eventId,
    revision: c.revision,
    role: forcedRole || cond.role,
    requires: c.requires,
    missing: cond.missing,
    conflicts: cond.conflicts,
    step: stepIndex,
    observation: s.observed,
    evidence: s.evidence,
    harness: c.harness,
    resolution: c.resolution,
    action: s.action,
    effect: s.effect,
    interpretation: s.interpretation,
  }
}

/**
 * 生成 memory_cases 的响应对象。
 * @param {object} args
 *   input      已通过 request 契约校验的请求
 *   cases      同组件、同可见范围、已审核 active 当前修订的候选（可含不可用证据）
 *   lexicalRank  Map<cardId, number> 原检索融合名次（可选）
 *   probes      trusted probe Map（key→{key,check,cost,readOnly}）
 *   degraded    降级标记数组
 *   stats       {scopeEligible, componentEligible} 用于 abstain reason（可选）
 *   evidenceCheck 可选证据可读性校验函数
 */
export function answerCases({ input, cases, lexicalRank = new Map(), probes = new Map(), degraded = [], stats = {}, evidenceCheck = null }) {
  const observed = input.observed || {}
  const budget = input.budget
  const rankOf = (c) => lexicalRank.get(c.cardId) ?? Number.MAX_SAFE_INTEGER

  const sameComponentUsable = []
  const otherComponentUsable = []
  const symptomMatchedUnusable = []
  for (const c of cases) {
    if (!c.component) continue
    if (!symptomRelevant(input.symptom, c.symptom)) continue
    if (!usableEvidence(c, { evidenceCheck })) { symptomMatchedUnusable.push(c); continue }
    if (c.component === input.component) sameComponentUsable.push(c)
    else otherComponentUsable.push(c)
  }
  // 先在同组件找；没有时允许同范围内的其他组件作对照，但必须共享已登记的可信检查，
  // 且这些经历最多作对照（不进入 applicable/match）。
  let rawUsable = sameComponentUsable
  let forcedContrast = false
  if (!rawUsable.length && otherComponentUsable.length) {
    rawUsable = otherComponentUsable.filter((c) => (c.steps || []).some((s) =>
      probes.has(s.probe) && probes.get(s.probe).readOnly === true))
    if (rawUsable.length) forcedContrast = true
  }

  // 去重：同一事件只保留一次；不同结果的事件都保留。
  const unique = []
  const seenIds = new Set()
  for (const c of rawUsable) {
    if (seenIds.has(c.eventId)) continue
    seenIds.add(c.eventId)
    unique.push(c)
  }

  if (!unique.length) {
    let reason
    if (stats.scopeEligible === 0) reason = 'no_eligible_case'
    else if (stats.componentEligible === 0) reason = 'no_relevant_case'
    else if (symptomMatchedUnusable.length) reason = 'insufficient_evidence'
    else reason = 'no_relevant_case'
    return validateAndReturn({ version: 1, decision: 'abstain', items: [], probe: null, reason, degraded })
  }

  const evaluated = unique.map((c) => {
    const cond = matchConditions(c, observed)
    return { c, cond, rank: rankOf(c), sameComponent: forcedContrast ? 1 : 0 }
  })
  const cmp = (a, b) =>
    a.sameComponent - b.sameComponent ||
    b.cond.matched.length - a.cond.matched.length ||
    a.cond.missing.length - b.cond.missing.length ||
    a.rank - b.rank ||
    (a.c.eventId < b.c.eventId ? -1 : a.c.eventId > b.c.eventId ? 1 : 0)

  if (forcedContrast) {
    // 跨组件回退：只作对照，不声明适用。
    const conds = evaluated.filter((e) => !e.cond.conflicts.length)
    const probe = selectProbe(conds.map((e) => e.c), observed, probes)
    const selected = conds.length ? conds : evaluated
    if (selected.length > budget) {
      return validateAndReturn({ version: 1, decision: 'abstain', items: [], probe: null, reason: 'budget_exceeded', degraded })
    }
    const items = selected.map((e) => makeItem(e.c, e.cond, pickStep(e.c, probe?.key || null), 'contrast'))
    if (probe) {
      return validateAndReturn({ version: 1, decision: 'probe', items, probe, reason: 'missing_observation', degraded })
    }
    return validateAndReturn({ version: 1, decision: 'analog_only', items, probe: null, reason: 'incompatible', degraded })
  }

  const applicable = evaluated.filter((e) => e.cond.role === 'applicable').sort(cmp)
  const contrasts = evaluated.filter((e) => e.cond.role === 'contrast').sort(cmp)
  const conditionals = evaluated.filter((e) => e.cond.role === 'conditional').sort(cmp)
  const leads = evaluated.filter((e) => e.cond.role === 'lead').sort(cmp)

  if (applicable.length) {
    // 直接经历优先；预算允许时并列一个冲突历史作为反例，但不占首位。
    const selected = applicable.slice(0, budget)
    if (selected.length < budget && contrasts.length) selected.push(contrasts[0])
    const items = selected.map((e) => makeItem(e.c, e.cond, pickStep(e.c, null)))
    return validateAndReturn({ version: 1, decision: 'match', items, probe: null, reason: 'conditions_met', degraded })
  }

  // 需要补观测：优先在不会与已知观察冲突的候选里找一项能分开它们的可信只读检查。
  if (conditionals.length) {
    const probe = selectProbe(conditionals.map((e) => e.c), observed, probes)
    if (probe) {
      const selected = [...conditionals]
      if (selected.length > budget) {
        return validateAndReturn({ version: 1, decision: 'abstain', items: [], probe: null, reason: 'budget_exceeded', degraded })
      }
      const items = selected.map((e) => makeItem(e.c, e.cond, pickStep(e.c, probe.key)))
      // 若还在预算内，可附一个冲突候选作对照。
      if (items.length < budget && contrasts.length) {
        items.push(makeItem(contrasts[0].c, contrasts[0].cond, pickStep(contrasts[0].c, probe.key)))
      }
      return validateAndReturn({ version: 1, decision: 'probe', items, probe, reason: 'missing_observation', degraded })
    }
  }

  // 无可选检查，或所有候选都与现场观察冲突：只做只读对照，不生成检查指令。
  const all = [...applicable, ...conditionals, ...contrasts, ...leads].sort(cmp)
  if (all.length > budget && contrasts.length && (conditionals.length || applicable.length)) {
    // 预算不足以同时展示相反方向时明确要求扩大预算，不用单条代表多数。
    return validateAndReturn({ version: 1, decision: 'abstain', items: [], probe: null, reason: 'budget_exceeded', degraded })
  }
  const selected = []
  const groups = [conditionals, contrasts, leads, applicable]
  // 先各取一个代表保留相反结果，再按排序补足
  for (const g of groups) if (g.length && selected.length < budget) selected.push(g[0])
  for (const e of all) {
    if (selected.length >= budget) break
    if (!selected.includes(e)) selected.push(e)
  }
  selected.sort(cmp)
  const items = selected.map((e) => makeItem(e.c, e.cond, pickStep(e.c, null)))
  return validateAndReturn({ version: 1, decision: 'analog_only', items, probe: null, reason: 'incompatible', degraded })
}

function validateAndReturn(response) {
  const errors = validateResponse(response)
  if (errors.length) {
    const e = new Error(`memory_cases 响应不符合契约：${errors.join('；')}`)
    e.code = 'CASE_RESPONSE_INVALID'
    throw e
  }
  return response
}
