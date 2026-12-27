// 案例投影：从卡片 frontmatter 的 kb2_case 派生 SQLite 事件/条件/步骤表。
// 只在 MEM_CASES=1 时由 index.mjs 调用；Markdown 仍是唯一真源。
import { RETIRED_STATES_SQL } from './validity.mjs'
import { parseCaseCard } from './case-codec.mjs'

export const caseTables = [
  `CREATE TABLE IF NOT EXISTS case_events (
    event_id TEXT, revision INTEGER, card_id TEXT, path TEXT, component TEXT, symptom TEXT,
    harness TEXT, occurred TEXT, status TEXT, validity TEXT, resolution TEXT, scope TEXT,
    digest TEXT, body_consistent INTEGER, supersedes TEXT, current INTEGER,
    event_json TEXT, PRIMARY KEY (event_id, revision)
  )`,
  `CREATE TABLE IF NOT EXISTS case_conditions (
    event_id TEXT, revision INTEGER, key TEXT, value TEXT,
    PRIMARY KEY (event_id, revision, key)
  )`,
  `CREATE TABLE IF NOT EXISTS case_steps (
    event_id TEXT, revision INTEGER, ordinal INTEGER, atom_id TEXT, probe TEXT,
    action TEXT, observed TEXT, effect TEXT, interpretation TEXT, evidence TEXT,
    PRIMARY KEY (event_id, revision, ordinal)
  )`,
  'CREATE INDEX IF NOT EXISTS idx_case_events_card ON case_events(card_id)',
  'CREATE INDEX IF NOT EXISTS idx_case_events_component ON case_events(component)',
  'CREATE INDEX IF NOT EXISTS idx_case_conditions_kv ON case_conditions(key, value)',
]

export function ensureCaseTables(db) {
  for (const sql of caseTables) db.exec(sql)
}

export function dropCaseTables(db) {
  db.exec('DROP TABLE IF EXISTS case_steps; DROP TABLE IF EXISTS case_conditions; DROP TABLE IF EXISTS case_events;')
}

/**
 * 全量重写案例投影。records: [{rel, cid, text, card}]。
 * 校验失败/重复修订/坏 supersedes 的事件不会进入可查询集合；
 * 无法解析的条目写入 meta.case_issues 便于复核。
 */
export function writeCaseProjection(db, records) {
  ensureCaseTables(db)
  db.exec('DELETE FROM case_steps; DELETE FROM case_conditions; DELETE FROM case_events;')

  const invalidIds = new Set()
  const issues = []
  const events = []
  for (const r of records) {
    const parsed = parseCaseCard(r)
    if (!parsed.hasCase) continue
    if (!parsed.ok) {
      if (parsed.id) invalidIds.add(parsed.id)
      issues.push({ path: r.rel, id: parsed.id || null, error: parsed.errors.join('; ') })
      continue
    }
    events.push({ ...parsed, rel: r.rel, cid: r.cid, atoms: r.card?.atoms || [] })
  }

  // 重复事件修订：同一 (id, revision) 出现在多条记录里 → 整事件失效（fail closed）。
  const revCounts = new Map()
  for (const e of events) {
    const k = `${e.event.id}\u0000${e.event.revision}`
    revCounts.set(k, (revCounts.get(k) || 0) + 1)
  }
  for (const [k, count] of revCounts) {
    if (count > 1) {
      const [id, rev] = k.split('\u0000')
      invalidIds.add(id)
      issues.push({ id, error: `重复事件修订 ${id}@r${rev}` })
    }
  }

  // supersedes：自指、指向不存在的事件、循环 → 失效。
  const currentOf = () => {
    const m = new Map()
    for (const e of events) {
      if (invalidIds.has(e.event.id)) continue
      const cur = m.get(e.event.id)
      if (!cur || e.event.revision > cur.event.revision) m.set(e.event.id, e)
    }
    return m
  }
  let changed = true
  while (changed) {
    changed = false
    const cur = currentOf()
    for (const [id, e] of cur) {
      const t = e.event.supersedes
      if (!t) continue
      if (t === id) {
        invalidIds.add(id)
        issues.push({ id, error: 'supersedes 自指' })
        changed = true
      } else if (!cur.has(t)) {
        invalidIds.add(id)
        issues.push({ id, error: `supersedes 指向不存在或已失效的事件 ${t}` })
        changed = true
      }
    }
  }
  // 循环检测（在当前修订图上沿 supersedes 走）
  const cur0 = currentOf()
  const state = new Map()
  const findCycles = (id, stack) => {
    if (state.get(id) === 2) return
    if (state.get(id) === 1) {
      const start = stack.indexOf(id)
      for (const x of stack.slice(start)) {
        invalidIds.add(x)
        issues.push({ id: x, error: 'supersedes 循环' })
      }
      return
    }
    state.set(id, 1)
    stack.push(id)
    const t = cur0.get(id)?.event.supersedes
    if (t && cur0.has(t)) findCycles(t, stack)
    stack.pop()
    state.set(id, 2)
  }
  for (const id of cur0.keys()) if (!state.has(id)) findCycles(id, [])

  const maxRev = new Map()
  const maxApproved = new Map()
  for (const e of events) {
    if (invalidIds.has(e.event.id)) continue
    const prev = maxRev.get(e.event.id) || 0
    if (e.event.revision > prev) maxRev.set(e.event.id, e.event.revision)
    if (e.event.status === 'approved') {
      const prevOk = maxApproved.get(e.event.id) || 0
      if (e.event.revision > prevOk) maxApproved.set(e.event.id, e.event.revision)
    }
  }

  const insEvent = db.prepare(`INSERT OR REPLACE INTO case_events
    (event_id, revision, card_id, path, component, symptom, harness, occurred, status, validity, resolution,
     scope, digest, body_consistent, supersedes, current, event_json)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
  const insCond = db.prepare('INSERT OR REPLACE INTO case_conditions (event_id, revision, key, value) VALUES (?,?,?,?)')
  const insStep = db.prepare(`INSERT OR REPLACE INTO case_steps
    (event_id, revision, ordinal, atom_id, probe, action, observed, effect, interpretation, evidence)
    VALUES (?,?,?,?,?,?,?,?,?,?)`)

  let nEvents = 0, nConds = 0, nSteps = 0
  for (const e of events) {
    if (invalidIds.has(e.event.id)) continue
    const ev = e.event
    // 待审修订与生效版本分开：若事件已有已批准修订，current 指向最高已批准修订；
    // 待审的新修订只入历史区，不覆盖仍生效的旧版本。没有已批准修订时才让最高修订当 current
    // （供审计/只读表看到待审记录；memory_cases 默认仍按 status=approved 过滤）。
    const activeRev = maxApproved.has(ev.id) ? maxApproved.get(ev.id) : maxRev.get(ev.id)
    const isCurrent = activeRev === ev.revision
    insEvent.run(
      ev.id, ev.revision, e.cid, e.rel, ev.component, ev.symptom, ev.harness, ev.occurred,
      ev.status, ev.validity, ev.resolution, JSON.stringify(ev.scope), e.digest,
      e.bodyConsistent ? 1 : 0, ev.supersedes || null, isCurrent ? 1 : 0, JSON.stringify(ev),
    )
    nEvents++
    for (const [k, v] of Object.entries(ev.requires)) {
      insCond.run(ev.id, ev.revision, k, v)
      nConds++
    }
    for (const [ord, s] of ev.steps.entries()) {
      // 原子链接仅作展示关联；步骤原文直接来自结构化事件，不复用可能漂移的片段。
      let atomId = null
      const atoms = e.atoms || []
      const hit = atoms.find((a) => a.text && (a.text.includes(s.observed) || a.text.includes(s.action)))
      if (hit) atomId = hit.id
      insStep.run(ev.id, ev.revision, ord, atomId, s.probe, s.action, s.observed, s.effect, s.interpretation, s.evidence)
      nSteps++
    }
  }
  try {
    db.prepare('INSERT OR REPLACE INTO meta (k, v) VALUES (?,?)').run('case_issues', JSON.stringify(issues))
  } catch { /* meta 表不可用时不影响投影本身 */ }
  return { nEvents, nConditions: nConds, nSteps, issues }
}

/** 读取当前修订的事件投影（可选按状态/有效性/组件过滤）。 */
export function loadCaseEvents(db, { statuses = ['approved'], validity = 'active', component = null } = {}) {
  const rows = db.prepare(`SELECT e.* FROM case_events e JOIN cards c ON c.id=e.card_id
    WHERE e.current = 1 AND COALESCE(c.change_state,'') NOT IN ${RETIRED_STATES_SQL}
    ORDER BY e.event_id`).all()
  const allowedStatus = statuses ? new Set(statuses) : null
  const filtered = rows.filter((r) =>
    (!allowedStatus || allowedStatus.has(r.status)) &&
    (!validity || r.validity === validity) &&
    (!component || r.component === component))
  const keys = new Set(filtered.map((r) => `${r.event_id}\u0000${r.revision}`))
  const conds = new Map()
  for (const c of db.prepare('SELECT * FROM case_conditions').all()) {
    const k = `${c.event_id}\u0000${c.revision}`
    if (!keys.has(k)) continue
    if (!conds.has(k)) conds.set(k, {})
    conds.get(k)[c.key] = c.value
  }
  const steps = new Map()
  for (const s of db.prepare('SELECT * FROM case_steps ORDER BY event_id, revision, ordinal').all()) {
    const k = `${s.event_id}\u0000${s.revision}`
    if (!keys.has(k)) continue
    if (!steps.has(k)) steps.set(k, [])
    steps.get(k).push({
      ordinal: s.ordinal, atomId: s.atom_id, probe: s.probe, action: s.action,
      observed: s.observed, effect: s.effect, interpretation: s.interpretation, evidence: s.evidence,
    })
  }
  return filtered.map((r) => {
    const k = `${r.event_id}\u0000${r.revision}`
    let scope = []
    try { scope = JSON.parse(r.scope || '[]') } catch {}
    return {
      eventId: r.event_id, revision: r.revision, cardId: r.card_id, path: r.path,
      component: r.component, symptom: r.symptom, harness: r.harness, occurred: r.occurred,
      status: r.status, validity: r.validity, resolution: r.resolution, scope,
      digest: r.digest, bodyConsistent: r.body_consistent === 1,
      supersedes: r.supersedes || null, current: r.current === 1,
      requires: conds.get(k) || {}, steps: steps.get(k) || [],
    }
  })
}
