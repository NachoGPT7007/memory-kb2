// 结构化工程排障案例（kb2_case）写入：校验、待审、修订冲突与回执。
// 契约与核心仓库的 case.schema.json 对齐；这里只写 Markdown 真源，不更新索引。
import { promises as fs, existsSync as fsSyncExists } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { CASE_ROOT } from './constants.js'
import { invalidateCardCache } from './store.js'

const ID_RE = /^[a-z][a-z0-9_-]{0,63}$/
const SCOPE_RE = /^[a-z0-9_-]+:[a-z0-9._-]+$/
const VALUE_RE = /^[a-z0-9][a-z0-9._-]{0,95}$/
const OCCURRED_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/
const VALIDITY = new Set(['active', 'withdrawn', 'superseded'])
const RESOLUTION = new Set(['unresolved', 'mitigated', 'resolved'])
const EFFECT = new Set(['narrowed', 'ruled_out', 'supported', 'no_change', 'inconclusive'])
const STATUS = new Set(['pending', 'approved', 'rejected', 'deleted'])
const ALLOWED = new Set(['version', 'id', 'revision', 'harness', 'occurred', 'component', 'symptom', 'scope', 'requires', 'steps', 'status', 'validity', 'resolution', 'supersedes'])
const REQUIRED = ['version', 'id', 'revision', 'occurred', 'component', 'symptom', 'scope', 'requires', 'steps', 'validity', 'resolution']

export function sanitizeHarness(raw) {
  let s = String(raw ?? '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64)
  if (!/^[a-z]/.test(s)) s = s ? 'h-' + s : 'mcp'
  return s.slice(0, 64)
}

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x)
const stable = (v) => {
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']'
  if (isObj(v)) return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stable(v[k])).join(',') + '}'
  return JSON.stringify(v)
}
const yamlString = (value) => {
  const s = String(value ?? '')
  return /[:#\[\]{}"',&*!|>%@`]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s
}

function evidenceExists(dir, id) {
  const root = path.resolve(dir)
  const f = path.resolve(root, id)
  if (f !== root && !f.startsWith(root + path.sep)) return false
  // 与核心读取侧保持同一规则：直接文件，或常见扩展名。
  return [f, f + '.md', f + '.json', f + '.txt'].some((p) => {
    try { return fsSyncExists(p) } catch { return false }
  })
}

/**
 * 校验并规范化调用方提交的结构化案例。
 * 返回 { ok, missing, errors, event?, scope?, assignedHarness, statusIgnored? }
 * event 不含顶层映射字段 status/scope/harness（它们落盘到 frontmatter）。
 */
export function validateCasePayload(input, { source = '', evidenceDir = '' } = {}) {
  const assignedHarness = sanitizeHarness(source)
  if (!isObj(input)) return { ok: false, missing: [], errors: ['case 必须是对象'], assignedHarness }
  const missing = REQUIRED.filter((k) => input[k] === undefined || input[k] === null || input[k] === '')
  const errors = []
  const unknown = Object.keys(input).filter((k) => !ALLOWED.has(k))
  if (unknown.length) errors.push('未知字段: ' + unknown.join(','))
  if (input.version !== 1) errors.push('version 必须为 1')
  if (input.id !== undefined && (typeof input.id !== 'string' || !ID_RE.test(input.id))) errors.push('id 格式非法')
  if (input.revision !== undefined && (!Number.isSafeInteger(input.revision) || input.revision < 1)) errors.push('revision 必须为正整数')
  if (input.occurred !== undefined && (typeof input.occurred !== 'string' || !OCCURRED_RE.test(input.occurred))) errors.push('occurred 必须为 UTC 秒级时间（YYYY-MM-DDTHH:MM:SSZ）')
  if (input.component !== undefined && (typeof input.component !== 'string' || !ID_RE.test(input.component))) errors.push('component 格式非法')
  if (input.symptom !== undefined && (typeof input.symptom !== 'string' || input.symptom.length < 1 || input.symptom.length > 320 || /[\r\n]/.test(input.symptom))) errors.push('symptom 长度或格式非法')
  if (input.scope !== undefined) {
    if (!Array.isArray(input.scope) || input.scope.length < 1 || input.scope.length > 8 ||
        !input.scope.every((s) => typeof s === 'string' && SCOPE_RE.test(s)) || new Set(input.scope).size !== input.scope.length) {
      errors.push('scope 必须为 1–8 个不重复的完整标签（如 domain:engineering）')
    }
  }
  if (input.requires !== undefined) {
    if (!isObj(input.requires)) errors.push('requires 必须是对象')
    else {
      const ks = Object.keys(input.requires)
      if (ks.length > 16) errors.push('requires 最多 16 项')
      for (const k of ks) {
        if (!ID_RE.test(k)) errors.push(`requires 键非法: ${k}`)
        const v = input.requires[k]
        if (typeof v !== 'string' || !VALUE_RE.test(v)) errors.push(`requires 值非法: ${k}`)
      }
    }
  }
  const steps = input.steps
  if (steps !== undefined) {
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > 12) errors.push('steps 必须为 1–12 步')
    else {
      const seen = new Set()
      for (const [i, s] of steps.entries()) {
        if (!isObj(s)) { errors.push(`steps[${i}] 必须是对象`); continue }
        const allowed = new Set(['probe', 'action', 'observed', 'effect', 'interpretation', 'evidence'])
        for (const k of Object.keys(s)) if (!allowed.has(k)) errors.push(`steps[${i}] 未知字段 ${k}`)
        if (typeof s.probe !== 'string' || !ID_RE.test(s.probe)) errors.push(`steps[${i}].probe 非法`)
        for (const k of ['action', 'observed', 'interpretation']) {
          if (typeof s[k] !== 'string' || s[k].length < 1 || s[k].length > 320 || /[\r\n]/.test(s[k])) errors.push(`steps[${i}].${k} 非法`)
        }
        if (typeof s.effect !== 'string' || !EFFECT.has(s.effect)) errors.push(`steps[${i}].effect 非法`)
        if (typeof s.evidence !== 'string' || !ID_RE.test(s.evidence)) errors.push(`steps[${i}].evidence 非法`)
        const sig = stable(s)
        if (seen.has(sig)) errors.push(`steps[${i}] 重复`)
        seen.add(sig)
      }
    }
  }
  if (input.validity !== undefined && !VALIDITY.has(input.validity)) errors.push('validity 非法')
  if (input.resolution !== undefined && !RESOLUTION.has(input.resolution)) errors.push('resolution 非法')
  if (input.supersedes !== undefined && (typeof input.supersedes !== 'string' || !ID_RE.test(input.supersedes))) errors.push('supersedes 非法')
  if (input.status !== undefined && (typeof input.status !== 'string' || !STATUS.has(input.status))) errors.push('status 非法')

  const missingEvidence = []
  if (!errors.length && steps && evidenceDir) {
    for (const s of steps) if (!evidenceExists(evidenceDir, s.evidence)) missingEvidence.push(s.evidence)
  }
  if (missing.length || errors.length || missingEvidence.length) {
    return { ok: false, missing, errors, missingEvidence, assignedHarness }
  }
  const statusIgnored = input.status !== undefined && input.status !== 'pending'
  // 顶层 status/scope/harness 的来源固定：status 由插件赋 pending，scope 取调用方显式传入，
  // harness 由接入端赋予；不信任调用方的 status。
  const event = {
    version: 1,
    id: input.id,
    revision: input.revision,
    occurred: input.occurred,
    component: input.component,
    symptom: input.symptom,
    requires: { ...input.requires },
    steps: input.steps.map((s) => ({
      probe: s.probe, action: s.action, observed: s.observed, effect: s.effect,
      interpretation: s.interpretation, evidence: s.evidence,
    })),
    validity: input.validity,
    resolution: input.resolution,
    ...(input.supersedes ? { supersedes: input.supersedes } : {}),
  }
  return { ok: true, missing: [], errors: [], missingEvidence: [], event, scope: [...input.scope], assignedHarness, statusIgnored }
}

function parseFrontmatterScalar(fm, key) {
  const lines = fm.split(/\r?\n/)
  for (const line of lines) {
    if (/^\s/.test(line)) continue
    const eq = line.indexOf(':')
    if (eq <= 0 || line.slice(0, eq).trim() !== key) continue
    return line.slice(eq + 1).trim()
  }
  return ''
}

async function listCaseCards(root) {
  const out = []
  async function walk(dir) {
    let ents = []
    try { ents = await fs.readdir(dir, { withFileTypes: true }) } catch { return }
    for (const ent of ents) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        if (!['.git', '.index', '.backup', 'node_modules', '.case-locks', '.dsh'].includes(ent.name)) await walk(full)
      } else if (ent.name.endsWith('.md')) {
        const rel = path.relative(root, full).split(path.sep).join('/')
        let text = ''
        try { text = await fs.readFile(full, 'utf8') } catch { continue }
        if (!text.includes('kb2_case:')) continue
        const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
        if (!m) continue
        const fm = m[1]
        let raw = ''
        for (const line of fm.split(/\r?\n/)) {
          if (/^\s/.test(line)) continue
          const eq = line.indexOf(':')
          if (eq > 0 && line.slice(0, eq).trim() === 'kb2_case') raw = line.slice(eq + 1).trim()
        }
        if (!raw) continue
        let jsonText = raw
        if (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2) jsonText = raw.slice(1, -1).replace(/''/g, "'")
        else if (raw.startsWith('"')) { try { jsonText = JSON.parse(raw) } catch { continue } }
        let payload
        try { payload = JSON.parse(jsonText) } catch { continue }
        if (!isObj(payload) || typeof payload.id !== 'string') continue
        const status = (parseFrontmatterScalar(fm, 'status') || 'pending').replace(/^['"]|['"]$/g, '')
        const harness = (parseFrontmatterScalar(fm, 'submittedBy') || '').replace(/^['"]|['"]$/g, '')
        const scopeRaw = (parseFrontmatterScalar(fm, 'scope') || '').replace(/^\[|\]$/g, '')
        const scope = scopeRaw.split(',').map((x) => x.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
        out.push({ path: rel, payload, status, harness, scope })
      }
    }
  }
  await walk(root)
  return out
}

function canonicalForCompare({ payload, scope, harness }) {
  const p = { ...payload }
  for (const k of ['status', 'scope', 'harness']) delete p[k]
  return stable({ payload: p, scope, harness })
}

function renderCaseCard({ event, scope, harness, source, now }) {
  const title = `${event.component} ${event.symptom}`.slice(0, 160)
  const kb2 = JSON.stringify(event)
  const requiresLine = Object.values(event.requires).join(' ')
  const stepsText = event.steps.map((s) => `${s.action}。${s.observed}。${s.interpretation}。`).join(' ')
  const bodyLine = [requiresLine, stepsText].filter(Boolean).join(' ')
  const lines = [
    '---', 'formatVersion: 2', 'kind: knowledge',
    `title: ${yamlString(title)}`,
    `scope: [${scope.join(', ')}]`,
    `created: ${now}`, `updated: ${now}`,
    'status: pending',
    `submittedBy: ${yamlString(harness)}`,
    'severity: info',
    `reason: ${yamlString('结构化排障案例（待审）')}`,
    ...(source ? [`source: ${yamlString(source)}`] : []),
    "kb2_case: '" + kb2.replaceAll("'", "''") + "'",
    '---', '', '## 验证', '', bodyLine, '',
  ]
  return lines.join('\n')
}

async function withCaseLock(root, id, fn) {
  const dir = path.join(root, '.case-locks')
  await fs.mkdir(dir, { recursive: true })
  const lock = path.join(dir, id + '.lock')
  const deadline = Date.now() + 5000
  let handle = null
  for (;;) {
    try { handle = await fs.open(lock, 'wx'); break } catch (error) {
      if (error.code !== 'EEXIST') throw error
      try {
        const st = await fs.stat(lock)
        if (Date.now() - st.mtimeMs > 10000) { await fs.rm(lock, { force: true }); continue }
      } catch { continue }
      if (Date.now() > deadline) return { ok: false, action: 'failed', reason: 'lock_timeout' }
      await new Promise((r) => setTimeout(r, 15))
    }
  }
  try { return await fn() } finally {
    try { await handle.close() } catch {}
    try { await fs.unlink(lock) } catch {}
  }
}

/**
 * 结构化案例写入入口。调用方传入 case 对象与接入端 source；返回 JSON 可序列化回执。
 * 行为：强制 pending；同一事件/修订同内容幂等 duplicate，不同内容 conflict；
 * 修订必须顺序递增并校验 expected_revision；缺字段/证据不可用显式 skipped + 原因。
 */
export async function captureStructuredCase(root, input, opts = {}) {
  const source = sanitizeHarness(opts.source || opts.harness || 'mcp')
  const v = validateCasePayload(input, { source, evidenceDir: opts.evidenceDir || process.env.MEM_CASE_EVIDENCE_DIR || '' })
  if (!v.ok) {
    const reason = v.missing.length ? 'missing_fields' : v.errors.length ? 'invalid_case' : 'evidence_unavailable'
    return {
      ok: false, action: 'skipped', reason,
      ...(v.missing.length ? { missing: v.missing } : {}),
      ...(v.errors.length ? { errors: v.errors } : {}),
      ...(v.missingEvidence?.length ? { missingEvidence: v.missingEvidence } : {}),
    }
  }
  const event = v.event
  const scope = v.scope
  const harness = v.assignedHarness
  return withCaseLock(root, event.id, async () => {
    const cards = await listCaseCards(root)
    const sameId = cards.filter((c) => c.payload.id === event.id)
    const existingSameRev = sameId.find((c) => Number(c.payload.revision) === event.revision)
    if (existingSameRev) {
      const incoming = canonicalForCompare({ payload: event, scope, harness })
      const existing = canonicalForCompare({ payload: existingSameRev.payload, scope: existingSameRev.scope, harness: existingSameRev.harness })
      if (incoming === existing) {
        return { ok: true, action: 'duplicate', path: existingSameRev.path, id: event.id, revision: event.revision, status: existingSameRev.status, harness }
      }
      return { ok: false, action: 'conflict', reason: 'event_revision_conflict', id: event.id, revision: event.revision, path: existingSameRev.path }
    }
    const revisions = sameId.map((c) => Number(c.payload.revision)).filter(Number.isSafeInteger)
    const maxRev = revisions.length ? Math.max(...revisions) : 0
    if (event.revision <= maxRev) {
      return { ok: false, action: 'conflict', reason: 'revision_out_of_order', id: event.id, revision: event.revision, currentRevision: maxRev }
    }
    if (event.revision > maxRev + 1) {
      return { ok: false, action: 'conflict', reason: 'revision_gap', id: event.id, revision: event.revision, currentRevision: maxRev }
    }
    const expected = opts.expectedRevision
    if (expected !== undefined && expected !== null) {
      if (!Number.isSafeInteger(expected) || expected < 0) {
        return { ok: false, action: 'skipped', reason: 'invalid_expected_revision' }
      }
      if (expected !== maxRev) {
        return { ok: false, action: 'conflict', reason: 'expected_revision_conflict', id: event.id, revision: event.revision, currentRevision: maxRev, expectedRevision: expected }
      }
    }
    if (maxRev > 0) {
      const latest = sameId.find((c) => Number(c.payload.revision) === maxRev)
      if (latest?.status === 'pending') {
        return { ok: false, action: 'conflict', reason: 'pending_revision_exists', id: event.id, revision: event.revision, currentRevision: maxRev }
      }
    }
    if (event.supersedes) {
      if (event.supersedes === event.id) return { ok: false, action: 'skipped', reason: 'supersedes_self' }
      const targets = cards.filter((c) => c.payload.id === event.supersedes)
      if (!targets.length) return { ok: false, action: 'skipped', reason: 'supersedes_not_found', supersedes: event.supersedes }
      let cur = targets[0]?.payload?.supersedes
      const seen = new Set([event.id])
      while (cur) {
        if (seen.has(cur) || cur === event.id) return { ok: false, action: 'skipped', reason: 'supersedes_cycle' }
        seen.add(cur)
        cur = cards.find((c) => c.payload.id === cur)?.payload?.supersedes
      }
    }
    const now = new Date().toISOString()
    const rel = `${CASE_ROOT}/${harness}/${event.id}-r${event.revision}.md`
    const dir = path.join(root, CASE_ROOT, harness)
    await fs.mkdir(dir, { recursive: true })
    const target = path.join(root, rel)
    if (fsSyncExists(target)) {
      return { ok: false, action: 'conflict', reason: 'target_file_exists', id: event.id, revision: event.revision, path: rel }
    }
    const text = renderCaseCard({ event, scope, harness, source: opts.origin || '', now })
    const tmp = path.join(dir, '.' + crypto.randomUUID() + '.tmp')
    try {
      await fs.writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' })
      try {
        await fs.link(tmp, target)
      } catch (error) {
        if (error.code === 'EEXIST') return { ok: false, action: 'conflict', reason: 'target_file_exists', id: event.id, revision: event.revision, path: rel }
        if (['EPERM', 'ENOTSUP', 'ENOSYS'].includes(error.code)) {
          await fs.copyFile(tmp, target, fs.constants.COPYFILE_EXCL)
        } else throw error
      }
    } catch (error) {
      return { ok: false, action: 'failed', reason: String(error?.message || error) }
    } finally {
      await fs.rm(tmp, { force: true }).catch(() => {})
    }
    invalidateCardCache()
    return {
      ok: true, action: 'created', path: rel, id: event.id, revision: event.revision,
      status: 'pending', harness,
      ...(v.statusIgnored ? { statusIgnored: true } : {}),
    }
  })
}

/** text 与 case 互斥判定（两个宿主入口共用）。 */
export function captureArgsMode(args = {}) {
  const hasText = typeof args.text === 'string' && args.text.trim().length > 0
  const hasCase = args.case !== undefined && args.case !== null
  if (hasText && hasCase) return 'both'
  if (hasCase) return 'case'
  if (hasText) return 'text'
  return 'none'
}

export { listCaseCards }
