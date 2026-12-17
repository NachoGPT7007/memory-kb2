// 工程排障案例（kb2_case）的编解码与契约校验。
// 约定见蓝图 DESIGN.md §3：顶层 status / scope / submittedBy 对应逻辑
// status / scope / harness；其余字段放在单行 YAML 单引号标量 kb2_case 里，
// 内容为严格 JSON（内部单引号写两次）。旧卡不含该字段时完全沿用原逻辑。
import crypto from 'node:crypto'

export const CASE_KEY = 'kb2_case'
export const CASE_VERSION = 1

const ID_RE = /^[a-z][a-z0-9_-]{0,63}$/
const SCOPE_RE = /^[a-z0-9_-]+:[a-z0-9._-]+$/
const VALUE_RE = /^[a-z0-9][a-z0-9._-]{0,95}$/
const OCCURRED_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const STATUS = new Set(['pending', 'approved', 'rejected', 'deleted'])
const VALIDITY = new Set(['active', 'withdrawn', 'superseded'])
const RESOLUTION = new Set(['unresolved', 'mitigated', 'resolved'])
const EFFECT = new Set(['narrowed', 'ruled_out', 'supported', 'no_change', 'inconclusive'])

const CASE_FIELDS = new Set([
  'version', 'id', 'revision', 'harness', 'occurred', 'component', 'symptom',
  'scope', 'requires', 'steps', 'status', 'validity', 'resolution', 'supersedes',
])

/** 严格 JSON 解析：与 JSON.parse 同样的语法，但拒绝对象内重复键。 */
export function parseStrictJSON(src) {
  let i = 0
  const n = src.length
  const fail = (msg, code = 'INVALID_CASE_JSON') => {
    const e = new SyntaxError(`${msg} at offset ${i}`)
    e.code = code
    throw e
  }
  const ws = () => { while (i < n && (src[i] === ' ' || src[i] === '\t' || src[i] === '\r' || src[i] === '\n')) i++ }
  const parseString = () => {
    let out = ''
    i++
    while (i < n) {
      const c = src[i++]
      if (c === '"') return out
      if (c === '\\') {
        const e = src[i++]
        if (e === '"') out += '"'
        else if (e === '\\') out += '\\'
        else if (e === '/') out += '/'
        else if (e === 'b') out += '\b'
        else if (e === 'f') out += '\f'
        else if (e === 'n') out += '\n'
        else if (e === 'r') out += '\r'
        else if (e === 't') out += '\t'
        else if (e === 'u') {
          const hex = src.slice(i, i + 4)
          if (!/^[0-9a-fA-F]{4}$/.test(hex)) fail('bad unicode escape')
          out += String.fromCharCode(parseInt(hex, 16))
          i += 4
        } else fail('bad escape')
      } else {
        if (c < ' ') fail('control character in string')
        out += c
      }
    }
    fail('unterminated string')
  }
  const parseNumber = () => {
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(src.slice(i))
    if (!m) fail('bad number')
    i += m[0].length
    return Number(m[0])
  }
  const parseObject = () => {
    i++
    const obj = {}
    const keys = new Set()
    ws()
    if (src[i] === '}') { i++; return obj }
    while (true) {
      ws()
      if (src[i] !== '"') fail('expected object key')
      const k = parseString()
      if (keys.has(k)) fail(`duplicate key ${JSON.stringify(k)}`, 'DUPLICATE_CASE_KEY')
      keys.add(k)
      ws()
      if (src[i++] !== ':') fail('expected :')
      const v = parseValue()
      Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true })
      ws()
      const c = src[i++]
      if (c === '}') return obj
      if (c !== ',') fail('expected , or }')
    }
  }
  const parseArray = () => {
    i++
    const arr = []
    ws()
    if (src[i] === ']') { i++; return arr }
    while (true) {
      arr.push(parseValue())
      ws()
      const c = src[i++]
      if (c === ']') return arr
      if (c !== ',') fail('expected , or ]')
    }
  }
  const parseValue = () => {
    ws()
    const c = src[i]
    if (c === '"') return parseString()
    if (c === '{') return parseObject()
    if (c === '[') return parseArray()
    if (c === '-' || (c >= '0' && c <= '9')) return parseNumber()
    for (const [lit, val] of [['true', true], ['false', false], ['null', null]]) {
      if (src.startsWith(lit, i)) { i += lit.length; return val }
    }
    fail('unexpected token')
  }
  ws()
  const v = parseValue()
  ws()
  if (i !== n) fail('trailing characters')
  return v
}

/** 从卡片 frontmatter 取出 kb2_case 标量的原始值。 */
export function extractCaseScalar(text) {
  const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(String(text || ''))
  if (!fm) return { found: false }
  const values = []
  for (const line of fm[1].split(/\r?\n/)) {
    if (/^\s/.test(line)) continue
    const eq = line.indexOf(':')
    if (eq <= 0) continue
    if (line.slice(0, eq).trim() !== CASE_KEY) continue
    values.push(line.slice(eq + 1).trim())
  }
  if (!values.length) return { found: false }
  if (values.length > 1) return { found: true, error: '重复的 kb2_case 字段' }
  let raw = values[0]
  if (!raw) return { found: true, error: '空的 kb2_case' }
  if (raw.startsWith("'")) {
    if (!raw.endsWith("'") || raw.length < 2) return { found: true, error: 'kb2_case 单引号未闭合' }
    raw = raw.slice(1, -1).replace(/''/g, "'")
  } else if (raw.startsWith('"')) {
    try { raw = JSON.parse(raw) } catch { return { found: true, error: 'kb2_case 双引号转义非法' } }
  }
  return { found: true, raw }
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const strLen = (x) => typeof x === 'string' && x.length >= 1

function validateEventShape(e, meta) {
  const errors = []
  const push = (m) => errors.push(m)
  if (!isObj(e)) return ['不是对象']
  for (const k of Object.keys(e)) if (!CASE_FIELDS.has(k)) push(`未知字段 ${k}`)
  if (e.version !== CASE_VERSION) push('version 必须为 1')
  if (typeof e.id !== 'string' || !ID_RE.test(e.id)) push('id 格式非法')
  if (!Number.isSafeInteger(e.revision) || e.revision < 1) push('revision 必须为正整数')
  if (typeof e.harness !== 'string' || !ID_RE.test(e.harness)) push('harness 格式非法（来自顶层 submittedBy）')
  if (typeof e.occurred !== 'string' || !OCCURRED_RE.test(e.occurred)) push('occurred 格式非法')
  if (typeof e.component !== 'string' || !ID_RE.test(e.component)) push('component 格式非法')
  if (!strLen(e.symptom) || e.symptom.length > 320) push('symptom 长度非法')
  if (!Array.isArray(e.scope) || e.scope.length < 1 || e.scope.length > 8 ||
      !e.scope.every((s) => typeof s === 'string' && SCOPE_RE.test(s)) ||
      new Set(e.scope).size !== e.scope.length) push('scope 格式非法（来自顶层 scope）')
  if (!isObj(e.requires)) push('requires 必须是对象')
  else {
    const keys = Object.keys(e.requires)
    if (keys.length > 16) push('requires 超过 16 项')
    for (const k of keys) {
      if (!ID_RE.test(k)) push(`requires 键非法 ${k}`)
      const v = e.requires[k]
      if (typeof v !== 'string' || !VALUE_RE.test(v)) push(`requires 值非法 ${k}`)
    }
  }
  if (!Array.isArray(e.steps) || e.steps.length < 1 || e.steps.length > 12) push('steps 数量非法')
  else {
    const seen = new Set()
    for (const [idx, s] of e.steps.entries()) {
      if (!isObj(s)) { push(`steps[${idx}] 不是对象`); continue }
      const allowed = new Set(['probe', 'action', 'observed', 'effect', 'interpretation', 'evidence'])
      for (const k of Object.keys(s)) if (!allowed.has(k)) push(`steps[${idx}] 未知字段 ${k}`)
      if (typeof s.probe !== 'string' || !ID_RE.test(s.probe)) push(`steps[${idx}].probe 非法`)
      for (const k of ['action', 'observed', 'interpretation']) {
        if (!strLen(s[k]) || s[k].length > 320) push(`steps[${idx}].${k} 非法`)
      }
      if (typeof s.effect !== 'string' || !EFFECT.has(s.effect)) push(`steps[${idx}].effect 非法`)
      if (typeof s.evidence !== 'string' || !ID_RE.test(s.evidence)) push(`steps[${idx}].evidence 非法`)
      const sig = JSON.stringify(s)
      if (seen.has(sig)) push(`steps[${idx}] 重复`)
      seen.add(sig)
    }
  }
  if (typeof e.status !== 'string' || !STATUS.has(e.status)) push('status 非法')
  if (typeof e.validity !== 'string' || !VALIDITY.has(e.validity)) push('validity 非法')
  if (typeof e.resolution !== 'string' || !RESOLUTION.has(e.resolution)) push('resolution 非法')
  if (e.supersedes !== undefined && (typeof e.supersedes !== 'string' || !ID_RE.test(e.supersedes))) push('supersedes 非法')
  if (meta && e.harness !== meta.harness) push('harness 与 submittedBy 不一致')
  return errors
}

const collapse = (s) => String(s || '').replace(/\s+/g, ' ').trim()

/**
 * 解析一张可能带 kb2_case 的卡。record = {rel, cid, text, card}
 * card 需含 title/status/scope/submittedBy/atoms（来自 index.mjs 的 parseCardFile）。
 * 返回 {hasCase:false} 或 {hasCase:true, ok, event?, errors?, bodyConsistent?, digest?, id?}。
 */
export function parseCaseCard(record) {
  const { rel, cid, text, card } = record
  const scalar = extractCaseScalar(text)
  if (!scalar.found) return { hasCase: false }
  if (scalar.error) return { hasCase: true, ok: false, errors: [scalar.error], rel, cid }
  let payload
  try {
    payload = parseStrictJSON(scalar.raw)
  } catch (err) {
    // 能从中挽救 id 时标记该事件 id 失效，避免坏修订静默回退到旧版。
    let id = null
    try { const m = /"id"\s*:\s*"([a-z][a-z0-9_-]{0,63})"/.exec(scalar.raw); if (m) id = m[1] } catch {}
    return { hasCase: true, ok: false, id, errors: [`kb2_case JSON 非法：${err.message}`], rel, cid }
  }
  if (!isObj(payload)) return { hasCase: true, ok: false, errors: ['kb2_case 不是对象'], rel, cid }
  const id = typeof payload.id === 'string' ? payload.id : null
  const meta = {
    status: card.status || 'pending',
    scope: Array.isArray(card.scope) ? card.scope : [],
    harness: card.submittedBy || '',
  }
  // 顶层字段是逻辑 status/scope/harness 的来源；payload 若重复携带必须一致。
  for (const [k, expected] of [['status', meta.status], ['harness', meta.harness]]) {
    if (payload[k] !== undefined && payload[k] !== expected) {
      return { hasCase: true, ok: false, id, errors: [`顶层与 kb2_case 的 ${k} 不一致`], rel, cid }
    }
  }
  if (payload.scope !== undefined && JSON.stringify(payload.scope) !== JSON.stringify(meta.scope)) {
    return { hasCase: true, ok: false, id, errors: ['顶层与 kb2_case 的 scope 不一致'], rel, cid }
  }
  const merged = {
    ...payload,
    status: meta.status,
    scope: meta.scope,
    harness: meta.harness,
  }
  const errors = validateEventShape(merged, meta)
  if (errors.length) return { hasCase: true, ok: false, id, errors, rel, cid }

  // 正文与结构化步骤一致性：普通正文由结构化步骤生成，若对不上则须标记待复核。
  const body = collapse(String(text || '').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, ''))
  let bodyConsistent = true
  for (const s of merged.steps) {
    for (const field of [s.action, s.observed, s.interpretation]) {
      if (!body.includes(collapse(field))) { bodyConsistent = false; break }
    }
    if (!bodyConsistent) break
  }
  const digest = crypto.createHash('sha256').update(String(text || '')).digest('hex')
  return { hasCase: true, ok: true, event: merged, errors: [], bodyConsistent, digest, rel, cid }
}

/** 请求契约校验（与 spec/request.schema.json 对齐）。返回错误数组，空数组=合法。 */
export function validateRequest(input) {
  const errors = []
  if (!isObj(input)) return ['请求必须是对象']
  const allowed = new Set(['symptom', 'component', 'scope', 'observed', 'budget'])
  for (const k of Object.keys(input)) if (!allowed.has(k)) errors.push(`未知字段 ${k}`)
  if (!strLen(input.symptom) || input.symptom.length > 320) errors.push('symptom 非法')
  if (typeof input.component !== 'string' || !ID_RE.test(input.component)) errors.push('component 非法')
  if (!Array.isArray(input.scope) || input.scope.length < 1 || input.scope.length > 8 ||
      !input.scope.every((s) => typeof s === 'string' && SCOPE_RE.test(s)) ||
      new Set(input.scope).size !== input.scope.length) errors.push('scope 非法')
  if (!isObj(input.observed)) errors.push('observed 必须是对象')
  else {
    const keys = Object.keys(input.observed)
    if (keys.length > 16) errors.push('observed 超过 16 项')
    for (const k of keys) {
      if (!ID_RE.test(k)) errors.push(`observed 键非法 ${k}`)
      const v = input.observed[k]
      if (typeof v !== 'string' || !VALUE_RE.test(v)) errors.push(`observed 值非法 ${k}`)
    }
  }
  if (!Number.isSafeInteger(input.budget) || input.budget < 1 || input.budget > 5) errors.push('budget 非法')
  return errors
}

/** 响应契约校验（与 spec/response.schema.json 对齐）。返回错误数组。 */
export function validateResponse(r) {
  const errors = []
  const push = (m) => errors.push(m)
  if (!isObj(r)) return ['响应不是对象']
  const allowed = new Set(['version', 'decision', 'items', 'probe', 'reason', 'degraded'])
  for (const k of Object.keys(r)) if (!allowed.has(k)) push(`未知字段 ${k}`)
  if (r.version !== 1) push('version 必须为 1')
  if (!['match', 'probe', 'analog_only', 'abstain'].includes(r.decision)) push('decision 非法')
  const reasons = new Set(['conditions_met', 'missing_observation', 'incompatible', 'insufficient_evidence', 'no_relevant_case', 'no_eligible_case', 'conflicting_observations', 'budget_exceeded'])
  if (!reasons.has(r.reason)) push('reason 非法')
  if (!Array.isArray(r.degraded) || r.degraded.length > 8 ||
      !r.degraded.every((x) => typeof x === 'string' && ID_RE.test(x)) ||
      new Set(r.degraded).size !== r.degraded.length) push('degraded 非法')
  if (!Array.isArray(r.items) || r.items.length > 5) push('items 非法')
  else {
    if (r.decision === 'abstain' && r.items.length) push('abstain 的 items 必须为空')
    if (r.decision !== 'abstain' && !r.items.length) push('非 abstain 的 items 不能为空')
    const seen = new Set()
    for (const [i, it] of r.items.entries()) {
      if (!isObj(it)) { push(`items[${i}] 不是对象`); continue }
      const fields = new Set(['id', 'revision', 'role', 'requires', 'missing', 'conflicts', 'step', 'observation', 'evidence', 'harness', 'resolution', 'action', 'effect', 'interpretation'])
      for (const k of Object.keys(it)) if (!fields.has(k)) push(`items[${i}] 未知字段 ${k}`)
      if (typeof it.id !== 'string' || !ID_RE.test(it.id)) push(`items[${i}].id 非法`)
      if (seen.has(it.id)) push(`items[${i}] 重复 id`); seen.add(it.id)
      if (!Number.isSafeInteger(it.revision) || it.revision < 1) push(`items[${i}].revision 非法`)
      if (!['applicable', 'conditional', 'contrast', 'lead'].includes(it.role)) push(`items[${i}].role 非法`)
      if (!isObj(it.requires)) push(`items[${i}].requires 非法`)
      for (const k of ['missing', 'conflicts']) {
        if (!Array.isArray(it[k]) || it[k].length > 16 || !it[k].every((x) => typeof x === 'string' && ID_RE.test(x)) || new Set(it[k]).size !== it[k].length) push(`items[${i}].${k} 非法`)
      }
      if (!Number.isSafeInteger(it.step) || it.step < 0) push(`items[${i}].step 非法`)
      for (const k of ['observation', 'action', 'interpretation']) {
        if (!strLen(it[k]) || it[k].length > 320) push(`items[${i}].${k} 非法`)
      }
      for (const k of ['evidence', 'harness']) if (typeof it[k] !== 'string' || !ID_RE.test(it[k])) push(`items[${i}].${k} 非法`)
      if (!['unresolved', 'mitigated', 'resolved'].includes(it.resolution)) push(`items[${i}].resolution 非法`)
      if (!EFFECT.has(it.effect)) push(`items[${i}].effect 非法`)
    }
  }
  if (r.decision === 'probe') {
    if (!isObj(r.probe)) push('probe 决策必须给 probe 对象')
    else {
      if (typeof r.probe.key !== 'string' || !ID_RE.test(r.probe.key)) push('probe.key 非法')
      if (!strLen(r.probe.check) || r.probe.check.length > 320) push('probe.check 非法')
      if (!Array.isArray(r.probe.branches) || r.probe.branches.length < 1 || r.probe.branches.length > 5) push('probe.branches 非法')
      else {
        const seenB = new Set()
        for (const b of r.probe.branches) {
          if (!isObj(b) || !strLen(b.value) || b.value.length > 320 ||
              !Array.isArray(b.ids) || b.ids.length < 1 || b.ids.length > 5 ||
              !b.ids.every((x) => typeof x === 'string' && ID_RE.test(x)) ||
              new Set(b.ids).size !== b.ids.length) push('probe.branches 项非法')
          const sig = JSON.stringify(b)
          if (seenB.has(sig)) push('probe.branches 重复'); seenB.add(sig)
        }
      }
      for (const k of Object.keys(r.probe)) if (!['key', 'check', 'branches'].includes(k)) push('probe 未知字段')
    }
  } else if (r.probe !== null) push('非 probe 决策的 probe 必须为 null')
  return errors
}
