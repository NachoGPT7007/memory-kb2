// T03/T04 单元与索引回归：事件读模型、拒绝坏输入、条件三态、跨组件对照、预算与探针。
// 全部在临时 vault 内运行，不读取外部样本答案。
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'kb2-cases-'))
const vault = path.join(tmp, 'vault')
const dir = path.join(vault, '03-Knowledge')
const probesFile = path.join(tmp, 'probes.json')
try {
  await fs.mkdir(dir, { recursive: true })
  process.env.MEM_VAULT = vault
  delete process.env.MEM_CASES
  process.env.MEM_VECTOR = '0'
  process.env.MEM_RERANK = '0'
  process.env.MEM_CASE_PROBES = probesFile
  delete process.env.MEM_INDEX
  delete process.env.MEM_INDEX_DIR

  const { validateRequest, validateResponse, parseStrictJSON } = await import('../src/case-codec.mjs')
  const { selectProbe, loadTrustedProbes } = await import('../src/case-probe.mjs')
  const { symptomRelevant, answerCases } = await import('../src/case-retrieval.mjs')
  const { loadCaseEvents } = await import('../src/case-index.mjs')

  assert.deepEqual(validateRequest({ symptom: 'x', component: 'Bad', scope: ['domain:engineering'], observed: {}, budget: 3 }).some((e) => e.includes('component')), true)
  assert.deepEqual(validateRequest({ symptom: 'x', component: 'gateway', scope: ['domain:engineering'], observed: {}, budget: 0 }).some((e) => e.includes('budget')), true)
  assert.throws(() => parseStrictJSON('{"a":1,"a":2}'))
  assert.throws(() => parseStrictJSON('{"a":1,}'))
  assert.deepEqual(parseStrictJSON('{"a":[1,true,null,"x"]}'), { a: [1, true, null, 'x'] })
  assert.equal(symptomRelevant('网关请求失败', '模型网关请求失败'), true)
  assert.equal(symptomRelevant('管理页面的欢迎图标出现锯齿', '页面状态一直显示成功'), false)

  function markdown(c) {
    const { status, harness, scope, ...payload } = c
    return ['---', 'formatVersion: 2', 'kind: knowledge', 'title: ' + c.component + ' ' + c.symptom,
      'scope: [' + scope.join(', ') + ']', 'status: ' + status, 'submittedBy: ' + harness,
      "kb2_case: '" + JSON.stringify(payload).replaceAll("'", "''") + "'",
      '---', '', '## 验证', '',
      Object.values(c.requires).join(' ') + ' ' + c.steps.map((s) => s.action + '。' + s.observed + '。' + s.interpretation + '。').join(' '), '',
    ].join('\n')
  }
  const base = (id, component, symptom, requires, step, extra = {}) => ({
    version: 1, id, revision: 1, harness: 'dsh', occurred: '2026-01-01T00:00:00Z',
    component, symptom, scope: ['domain:engineering'], requires,
    steps: [{
      probe: Object.keys(requires)[0] || 'failure_stage',
      action: '检查请求是否发出，核对响应类别',
      observed: '观察到的情况',
      effect: 'narrowed', interpretation: '当时的解释', evidence: 'ev-' + id,
      ...step,
    }],
    status: 'approved', validity: 'active', resolution: 'unresolved', ...extra,
  })
  const write = async (name, text) => fs.writeFile(path.join(dir, name), text)
  const cardA = base('exp-a', 'gateway', '模型网关请求失败', { failure_stage: 'local_config' }, {
    observed: '本地配置加载失败，服务端没有收到请求',
  })
  const cardB = base('exp-b', 'gateway', '模型网关请求失败', { failure_stage: 'remote_validation' }, {
    observed: '服务端返回参数错误，指出模型不被支持',
  })
  const cardC = base('exp-c', 'frontend', '页面显示旧值', { api_value: 'constant' }, {
    observed: '接口原始响应字段始终为一',
  })
  const cardD = base('exp-d', 'frontend', '页面显示旧值', { api_value: 'matches_source' }, {
    observed: '接口字段随源状态正确变化',
  })
  const cardMulti = base('exp-multi', 'frontend', '多步骤检查问题', { key_a: 'one' }, {
    probe: 'key_a', action: '第一步检查', observed: '第一步观察', effect: 'narrowed', interpretation: '第一步解释', evidence: 'ev-m1',
  })
  cardMulti.steps.push({
    probe: 'key_b', action: '第二步检查', observed: '第二步观察', effect: 'supported', interpretation: '第二步解释', evidence: 'ev-m2',
  })
  const cardCross = base('exp-cross', 'ledger', '跨组件共享检查', { shared_probe: 'ready' }, {
    probe: 'shared_probe', action: '运行共享只读检查', observed: '看到共享状态', effect: 'narrowed', interpretation: '按登记接口核对', evidence: 'ev-cross',
  })
  const cardPending = base('exp-pending', 'gateway', '待审案例不应进入默认集合', { failure_stage: 'local_config' }, {}, { status: 'pending' })
  const cardWithdrawn = base('exp-withdrawn', 'gateway', '已撤回案例不应进入默认集合', { failure_stage: 'local_config' }, {}, { validity: 'withdrawn' })
  const cardSuperseded = base('exp-super', 'gateway', '已被替代案例不应进入默认集合', { failure_stage: 'local_config' }, {}, { validity: 'superseded' })
  const cardBadBody = base('exp-badbody', 'gateway', '正文对不上的案例', { failure_stage: 'local_config' }, { observed: '正文里没有这句话' })
  const badBodyText = markdown(cardBadBody).replace(/## 验证[\s\S]*$/, '## 验证\n\n只有与结构化步骤无关的正文。\n')

  await write('legacy.md', '---\ntitle: legacy card\nstatus: approved\nscope: [domain:engineering]\natoms:\n  - id: leg1\n    nature: fact\n    text: legacyterm 普通旧卡保持可读\n    active: true\n---\n## 结论\nlegacyterm 普通旧卡保持可读\n')
  await write('exp-a.md', markdown(cardA))
  await write('exp-b.md', markdown(cardB))
  await write('exp-c.md', markdown(cardC))
  await write('exp-d.md', markdown(cardD))
  await write('exp-multi.md', markdown(cardMulti))
  await write('exp-cross.md', markdown(cardCross))
  await write('exp-pending.md', markdown(cardPending))
  await write('exp-withdrawn.md', markdown(cardWithdrawn))
  await write('exp-super.md', markdown(cardSuperseded))
  await write('exp-badbody.md', badBodyText)

  // 坏 JSON / 重复键 / 重复事件修订 / supersedes 自指·循环·越界
  await write('bad-json.md', '---\ntitle: bad json\nstatus: approved\nscope: [domain:engineering]\nsubmittedBy: dsh\nkb2_case: \'{"version":1,"id":"bad1",\'\n---\n## 验证\n\nbroken\n')
  const dupKeyPayload = JSON.stringify({ ...cardA, id: 'dupkey' }).replace('"id":"dupkey"', '"id":"dupkey","id":"dupkey"')
  await write('dup-key.md', '---\ntitle: dup key\nstatus: approved\nscope: [domain:engineering]\nsubmittedBy: dsh\nkb2_case: \'' + dupKeyPayload.replaceAll("'", "''") + "'\n---\n## 验证\n\n观察到的情况\n")
  const dupRev = base('exp-duprev', 'gateway', '重复修订案例', { failure_stage: 'local_config' }, { observed: '重复修订' })
  await write('duprev-1.md', markdown(dupRev))
  await write('duprev-2.md', markdown(dupRev).replace('kind: knowledge', 'kind: knowledge').replace('title: gateway', 'title: gateway old'))
  const self = base('exp-self', 'gateway', '自指替代案例', { failure_stage: 'local_config' }, {}, { supersedes: 'exp-self' })
  await write('self.md', markdown(self))
  const cyc1 = base('exp-cyc1', 'gateway', '循环替代一', { failure_stage: 'local_config' }, {}, { supersedes: 'exp-cyc2' })
  const cyc2 = base('exp-cyc2', 'gateway', '循环替代二', { failure_stage: 'local_config' }, {}, { supersedes: 'exp-cyc1' })
  await write('cyc1.md', markdown(cyc1))
  await write('cyc2.md', markdown(cyc2))
  const oor = base('exp-oor', 'gateway', '越界替代案例', { failure_stage: 'local_config' }, {}, { supersedes: 'exp-nope' })
  await write('oor.md', markdown(oor))
  // 修订：同 id rev2 应覆盖 rev1
  const rev1 = base('exp-rev', 'gateway', '修订案例旧版', { failure_stage: 'local_config' }, { observed: '旧版观察' })
  const rev2 = { ...base('exp-rev', 'gateway', '修订案例新版', { failure_stage: 'local_config' }, { observed: '新版观察' }), revision: 2 }
  await write('rev1.md', markdown(rev1))
  await write('rev2.md', markdown(rev2))
  // 待审修订不得顶掉已批准版本
  const pendingRev1 = base('exp-revpend', 'gateway', '待审修订隔离案例旧版', { failure_stage: 'local_config' }, { observed: '旧版仍在生效' })
  const pendingRev2 = { ...base('exp-revpend', 'gateway', '待审修订隔离案例新版', { failure_stage: 'local_config' }, { observed: '新版尚未审核' }), revision: 2, status: 'pending' }
  await write('revpend1.md', markdown(pendingRev1))
  await write('revpend2.md', markdown(pendingRev2))

  await fs.writeFile(probesFile, JSON.stringify([
    { key: 'failure_stage', check: '检查请求是否发出，核对响应类别', cost: 1, readOnly: true },
    { key: 'api_value', check: '比较同一请求的源状态和接口返回值', cost: 1, readOnly: true },
    { key: 'shared_probe', check: '按登记接口读取共享状态', cost: 1, readOnly: true },
    { key: 'key_a', check: '目录里的第一步检查', cost: 1, readOnly: true },
    { key: 'unsafe_probe', check: '不应被使用', cost: 1, readOnly: false },
  ]))

  const idx = await import('../src/index.mjs')
  const legacyBuilt = await idx.build()
  assert.equal(legacyBuilt.nCases, undefined)
  {
    const d0 = new DatabaseSync(path.join(vault, '.index', 'memory.sqlite'), { readOnly: true })
    assert.equal(d0.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name='case_events'").get().c, 0, '关闭开关时不建案例表')
    d0.close()
  }
  process.env.MEM_CASES = '1'
  const upgraded = await idx.sync()
  assert.ok(upgraded.fullBuild === true && /cases/.test(upgraded.rebuiltReason || ''), JSON.stringify(upgraded))
  const legacyBefore = await fs.readFile(path.join(dir, 'legacy.md'), 'utf8')
  assert.equal(await fs.readFile(path.join(dir, 'legacy.md'), 'utf8'), legacyBefore)
  assert.equal(idx.query('legacyterm').ranked.some((r) => r.path.includes('legacy.md')), true)

  let db = new DatabaseSync(path.join(vault, '.index', 'memory.sqlite'), { readOnly: true })
  const eventIds = new Set(db.prepare('SELECT event_id FROM case_events').all().map((r) => r.event_id))
  for (const bad of ['bad1', 'dupkey', 'exp-duprev', 'exp-self', 'exp-cyc1', 'exp-cyc2', 'exp-oor']) {
    assert.equal(eventIds.has(bad), false, `非法/不可用案例不应进入索引：${bad}`)
  }
  assert.equal(eventIds.has('legacy'), false)
  assert.equal(eventIds.has('exp-rev'), true)
  assert.equal(db.prepare("SELECT revision FROM case_events WHERE event_id='exp-rev' AND current=1").get().revision, 2)
  assert.equal(db.prepare("SELECT revision FROM case_events WHERE event_id='exp-revpend' AND current=1").get().revision, 1, '待审修订不应覆盖已批准版本')
  assert.equal(loadCaseEvents(db, { statuses: ['approved'], validity: 'active' }).find((c) => c.eventId === 'exp-revpend').revision, 1)
  assert.equal(db.prepare("SELECT body_consistent FROM case_events WHERE event_id='exp-badbody'").get().body_consistent, 0)
  const issues = JSON.parse(db.prepare("SELECT v FROM meta WHERE k='case_issues'").get().v)
  assert.ok(issues.some((i) => /JSON 非法/.test(i.error)))
  assert.ok(issues.some((i) => /duplicate key/.test(i.error)))
  assert.ok(issues.some((i) => /重复事件修订/.test(i.error)))
  assert.ok(issues.some((i) => /自指/.test(i.error)))
  assert.ok(issues.some((i) => /循环/.test(i.error)))
  assert.ok(issues.some((i) => /不存在/.test(i.error)))
  const eligibleIds = new Set(loadCaseEvents(db, { statuses: ['approved'], validity: 'active' }).map((c) => c.eventId))
  assert.equal(eligibleIds.has('exp-pending'), false, '待审案例不能进入默认集合')
  assert.equal(eligibleIds.has('exp-withdrawn'), false, '已撤回案例不能进入默认集合')
  assert.equal(eligibleIds.has('exp-super'), false, '已被替代案例不能进入默认集合')
  db.close()

  // 探针评分：4 候选 / 6 对，key a 分成 2 对 2 得 4/6；b 成本 2 得 3/12 → 选 a
  const probes = loadTrustedProbes(probesFile)
  assert.equal(probes.has('unsafe_probe'), false, 'readOnly:false 的检查条目不能进入可信目录')
  const fake = [
    { eventId: 'e1', requires: { a: 'x', b: '1' } },
    { eventId: 'e2', requires: { a: 'y', b: '2' } },
    { eventId: 'e3', requires: { a: 'x', b: '2' } },
    { eventId: 'e4', requires: { a: 'y', b: '1' } },
  ]
  const pMap = new Map([['a', { key: 'a', check: 'A', cost: 1, readOnly: true }], ['b', { key: 'b', check: 'B', cost: 2, readOnly: true }]])
  assert.equal(selectProbe(fake, {}, pMap).key, 'a')
  // 同分优先低成本，再按键名
  const tie = new Map([['zz', { key: 'zz', check: 'Z', cost: 1, readOnly: true }], ['aa', { key: 'aa', check: 'A', cost: 1, readOnly: true }]])
  const fake2 = [{ eventId: 'e1', requires: { zz: '1', aa: '1' } }, { eventId: 'e2', requires: { zz: '2', aa: '2' } }]
  assert.equal(selectProbe(fake2, {}, tie).key, 'aa')
  // 单例缺前提：退回验证前提的只读检查
  assert.equal(selectProbe([{ eventId: 'e1', requires: { a: 'x' } }], {}, pMap).key, 'a')
  // 多候选但条件键互不相交：退回验证单个候选前提的只读检查（按成本、键名稳定排序）
  const disjoint = [
    { eventId: 'e1', requires: { a: 'x' } },
    { eventId: 'e2', requires: { b: 'y' } },
  ]
  const singlePremiseProbe = selectProbe(disjoint, {}, pMap)
  assert.equal(singlePremiseProbe.key, 'a')
  assert.deepEqual(singlePremiseProbe.branches, [{ value: 'x', ids: ['e1'] }])
  assert.equal(selectProbe(disjoint, {}, new Map([['a', { key: 'a', check: 'A', cost: 1, readOnly: true }]])).key, 'a')

  // 直接调用 answerCases 的决策分支
  db = new DatabaseSync(path.join(vault, '.index', 'memory.sqlite'), { readOnly: true })
  const all = loadCaseEvents(db, { statuses: ['approved'], validity: 'active' })
  db.close()
  const gateway = all.filter((c) => c.component === 'gateway')
  const front = all.filter((c) => c.component === 'frontend')

  const m = answerCases({ input: { symptom: '模型网关请求失败', component: 'gateway', scope: ['domain:engineering'], observed: { failure_stage: 'local_config' }, budget: 3 }, cases: all, probes, stats: { scopeEligible: all.length, componentEligible: gateway.length } })
  assert.equal(m.decision, 'match')
  assert.equal(m.items[0].id, 'exp-a')
  assert.equal(m.items[0].role, 'applicable')
  assert.equal(validateResponse(m).length, 0)

  const p = answerCases({ input: { symptom: '模型网关请求失败', component: 'gateway', scope: ['domain:engineering'], observed: {}, budget: 3 }, cases: all, probes, stats: { scopeEligible: all.length, componentEligible: gateway.length } })
  assert.equal(p.decision, 'probe')
  assert.equal(p.probe.key, 'failure_stage')
  assert.equal(p.probe.check, '检查请求是否发出，核对响应类别')
  assert.deepEqual(p.items.map((i) => i.role), ['conditional', 'conditional'])

  const a = answerCases({ input: { symptom: '模型网关请求失败', component: 'gateway', scope: ['domain:engineering'], observed: { failure_stage: 'tls_handshake' }, budget: 3 }, cases: all, probes })
  assert.equal(a.decision, 'analog_only')
  assert.ok(a.items.every((i) => i.role === 'contrast'))
  assert.equal(a.reason, 'incompatible')

  // 改写症状 + 换 ID + 随机顺序：结果不依赖公开样本的 ID 或字面完全相等
  const transformed = all.map((c) => ({
    ...c,
    eventId: 'alt-' + c.eventId,
    symptom: c.symptom === '模型网关请求失败' ? '网关请求模型失败' : c.symptom,
  })).reverse()
  const alt = answerCases({
    input: { symptom: '网关请求失败', component: 'gateway', scope: ['domain:engineering'], observed: { failure_stage: 'local_config' }, budget: 3 },
    cases: transformed, probes,
  })
  assert.equal(alt.decision, 'match')
  assert.equal(alt.items[0].id, 'alt-exp-a')
  // 反证改判：同一案例集换上相反观察，首选从 exp-b 切走
  const flipped = answerCases({ input: { symptom: '模型网关请求失败', component: 'gateway', scope: ['domain:engineering'], observed: { failure_stage: 'remote_validation' }, budget: 3 }, cases: all, probes })
  assert.equal(flipped.decision, 'match')
  assert.equal(flipped.items[0].id, 'exp-b')

  const noProbe = answerCases({ input: { symptom: '模型网关请求失败', component: 'gateway', scope: ['domain:engineering'], observed: {}, budget: 3 }, cases: all, probes: new Map() })
  assert.equal(noProbe.decision, 'analog_only')
  assert.equal(noProbe.probe, null)

  const lowBudget = answerCases({ input: { symptom: '模型网关请求失败', component: 'gateway', scope: ['domain:engineering'], observed: {}, budget: 1 }, cases: all, probes })
  assert.equal(lowBudget.decision, 'abstain')
  assert.equal(lowBudget.reason, 'budget_exceeded')

  const badBodyOnly = all.filter((c) => c.eventId === 'exp-badbody')
  const badBodyRes = answerCases({ input: { symptom: '正文对不上的案例', component: 'gateway', scope: ['domain:engineering'], observed: {}, budget: 3 }, cases: badBodyOnly, probes, stats: { scopeEligible: badBodyOnly.length, componentEligible: badBodyOnly.length } })
  assert.equal(badBodyRes.decision, 'abstain')
  assert.equal(badBodyRes.reason, 'insufficient_evidence')

  const evFail = answerCases({ input: { symptom: '模型网关请求失败', component: 'gateway', scope: ['domain:engineering'], observed: {}, budget: 3 }, cases: gateway, probes, evidenceCheck: () => false })
  assert.equal(evFail.decision, 'abstain')

  // 跨组件回退：仅共享已登记可信检查时作对照
  const cross = all.filter((c) => c.component === 'ledger')
  const crossRes = answerCases({ input: { symptom: '跨组件共享检查', component: 'gateway', scope: ['domain:engineering'], observed: {}, budget: 3 }, cases: cross, probes, stats: { scopeEligible: cross.length, componentEligible: 0 } })
  assert.equal(crossRes.decision, 'probe')
  assert.ok(crossRes.items.every((i) => i.role === 'contrast'))
  assert.equal(crossRes.items[0].id, 'exp-cross')
  const crossDenied = answerCases({ input: { symptom: '跨组件共享检查', component: 'gateway', scope: ['domain:engineering'], observed: {}, budget: 3 }, cases: cross, probes: new Map() })
  assert.equal(crossDenied.decision, 'abstain')

  // 多步骤：probe 对应步骤被选中
  const multi = all.filter((c) => c.eventId === 'exp-multi')
  const multiRes = answerCases({ input: { symptom: '多步骤检查问题', component: 'frontend', scope: ['domain:engineering'], observed: {}, budget: 3 }, cases: multi, probes, stats: { scopeEligible: multi.length, componentEligible: multi.length } })
  assert.equal(multiRes.decision, 'probe')
  assert.equal(multiRes.items[0].step, 0)
  assert.equal(multiRes.items[0].observation, '第一步观察')

  // 增量刷新：同长度改写、删卡、换名
  const aText = await fs.readFile(path.join(dir, 'exp-a.md'), 'utf8')
  const aText2 = aText.replace('本地配置加载失败', '本地配置加载异常') // 同长度改写
  assert.equal(aText2.length, aText.length)
  await write('exp-a.md', aText2)
  await idx.sync()
  db = new DatabaseSync(path.join(vault, '.index', 'memory.sqlite'), { readOnly: true })
  assert.match(db.prepare("SELECT observed FROM case_steps WHERE event_id='exp-a' AND ordinal=0").get().observed, /异常/)
  db.close()
  await fs.rename(path.join(dir, 'exp-c.md'), path.join(dir, 'exp-c-renamed.md'))
  await fs.rm(path.join(dir, 'exp-b.md'))
  await idx.sync()
  db = new DatabaseSync(path.join(vault, '.index', 'memory.sqlite'), { readOnly: true })
  assert.equal(db.prepare("SELECT COUNT(*) c FROM case_events WHERE event_id='exp-b'").get().c, 0)
  assert.equal(db.prepare("SELECT path FROM case_events WHERE event_id='exp-c' AND current=1").get().path, '03-Knowledge/exp-c-renamed.md')
  db.close()

  // 全量与增量建库的案例投影结果必须一致
  const dumpCases = () => {
    const d = new DatabaseSync(path.join(vault, '.index', 'memory.sqlite'), { readOnly: true })
    const out = {
      events: d.prepare('SELECT event_id,revision,card_id,path,component,symptom,harness,occurred,status,validity,resolution,scope,digest,body_consistent,supersedes,current FROM case_events ORDER BY event_id,revision').all(),
      conds: d.prepare('SELECT event_id,revision,key,value FROM case_conditions ORDER BY event_id,revision,key').all(),
      steps: d.prepare('SELECT event_id,revision,ordinal,atom_id,probe,action,observed,effect,interpretation,evidence FROM case_steps ORDER BY event_id,revision,ordinal').all(),
    }
    d.close()
    return out
  }
  const beforeFull = dumpCases()
  await idx.build()
  assert.deepEqual(dumpCases(), beforeFull, '全量与增量案例投影必须一致')

  console.log('PASS  事件读模型/坏输入拒绝/探针评分/条件三态/跨组件对照/预算/增量刷新')
} finally {
  await fs.rm(tmp, { recursive: true, force: true })
}
