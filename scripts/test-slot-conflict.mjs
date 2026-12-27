#!/usr/bin/env node
/**
 * findSlotConflicts 的断言测试（2026-11-24）。
 *
 * 样本量：50 组正例 + 50 组负例（负例再分三类），满足「样本 <50 不定结论」的底线。
 * 只测纯函数，不走检索、不碰真库：在临时 SQLite 里按生产 schema 造最小的 cards/atoms。
 *
 * 用法：node scripts/test-slot-conflict.mjs
 * 退出码 0 = 全过。
 */

import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findSlotConflicts } from '../src/slot-conflict.mjs'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kb2-slot-'))
const dbPath = path.join(tmp, 'memory.sqlite')
const db = new DatabaseSync(dbPath)
db.exec(`
  CREATE TABLE cards (id TEXT PRIMARY KEY, path TEXT, title TEXT, kind TEXT, status TEXT, mtime INTEGER, scope TEXT, change_state TEXT);
  CREATE TABLE atoms (id TEXT, card_id TEXT, text TEXT, nature TEXT, subject TEXT, active INTEGER,
                      evidence TEXT, conf REAL, len INTEGER, fact_key TEXT);
`)

const DAY = 86400000
const T0 = Date.UTC(2026, 10, 1)
let n = 0
const addCard = (p, mtime, status = 'approved') => {
  const id = `c${++n}`
  db.prepare('INSERT INTO cards (id,path,title,kind,status,mtime,scope) VALUES (?,?,?,?,?,?,?)')
    .run(id, p, p, 'knowledge', status, mtime, null)
  return id
}
const addAtom = (cardId, text, factKey) => {
  db.prepare('INSERT INTO atoms (id,card_id,text,nature,subject,active,evidence,conf,len,fact_key) VALUES (?,?,?,?,?,?,?,?,?,?)')
    .run(`a${++n}`, cardId, text, 'fact', null, 1, '', 0, text.length, factKey)
}

let pass = 0
const fail = []
const expect = (label, got, want) => {
  const ok = got === want
  if (ok) pass++
  else fail.push(`${label}: 得到 ${JSON.stringify(got)}，期望 ${JSON.stringify(want)}`)
}

// ---- 正例 50 组：跨卡 + 新卡 mtime 更大 + 文本不同 → 必须标，且指向新卡 ----
for (let i = 0; i < 50; i++) {
  const key = `port:svc-${i}`
  const oldPath = `03-Knowledge/old-${i}.md`
  const newPath = `03-Knowledge/new-${i}.md`
  const oldId = addCard(oldPath, T0)
  addAtom(oldId, `服务 ${i} 的端口是 ${7000 + i}`, key)
  const newId = addCard(newPath, T0 + DAY)
  addAtom(newId, `服务 ${i} 的端口已改为 ${8000 + i}`, key)

  const out = findSlotConflicts(db, [{ i, j: 0, key, text: `服务 ${i} 的端口是 ${7000 + i}`, path: oldPath, mtime: T0 }])
  const got = out.get(`${i}:0`)
  expect(`正例#${i} 命中`, Boolean(got), true)
  if (got) expect(`正例#${i} 指向新卡`, got.path, newPath)
}

// ---- 负例 1（30 组）：同值不同表述 → 不标 ----
for (let i = 0; i < 30; i++) {
  const key = `ver:pkg-${i}`
  const p1 = `07-Tools/a-${i}.md`
  const p2 = `07-Tools/b-${i}.md`
  addAtom(addCard(p1, T0), `npm latest 仍是 0.6.${i}`, key)
  addAtom(addCard(p2, T0 + DAY), `npm latest 仍是 0.6.${i}  `, key) // 仅尾部空白差异
  const out = findSlotConflicts(db, [{ i, j: 0, key, text: `npm latest 仍是 0.6.${i}`, path: p1, mtime: T0 }])
  expect(`负例1#${i} 同值不标`, Boolean(out.get(`${i}:0`)), false)
}

// ---- 负例 2（10 组）：同一张卡内的两个原子共用一个 key → 不标 ----
for (let i = 0; i < 10; i++) {
  const key = `same-card:${i}`
  const p = `03-Knowledge/same-${i}.md`
  const id = addCard(p, T0 + DAY)
  addAtom(id, `旧表述 ${i}`, key)
  addAtom(id, `新表述 ${i}`, key)
  const out = findSlotConflicts(db, [{ i, j: 0, key, text: `旧表述 ${i}`, path: p, mtime: T0 + DAY }])
  expect(`负例2#${i} 同卡不标`, Boolean(out.get(`${i}:0`)), false)
}

// ---- 负例 3（10 组）：当前卡反而更新（别的卡是旧的）→ 不标 ----
for (let i = 0; i < 10; i++) {
  const key = `old-other:${i}`
  const pOldOther = `03-Knowledge/stale-${i}.md`
  const pCur = `03-Knowledge/cur-${i}.md`
  addAtom(addCard(pOldOther, T0), `旧值 ${i}`, key)
  addAtom(addCard(pCur, T0 + DAY), `新值 ${i}`, key)
  const out = findSlotConflicts(db, [{ i, j: 0, key, text: `新值 ${i}`, path: pCur, mtime: T0 + DAY }])
  expect(`负例3#${i} 更旧不标`, Boolean(out.get(`${i}:0`)), false)
}

// ---- 负例 4：归档卡（status: deleted）不作为「更新表述」的来源 ----
{
  const key = 'archived-src'
  const p1 = '03-Knowledge/live.md'
  const p2 = '03-Knowledge/archived.md'
  addAtom(addCard(p1, T0), '活着的表述', key)
  addAtom(addCard(p2, T0 + DAY, 'deleted'), '已归档的表述', key)
  const out = findSlotConflicts(db, [{ i: 0, j: 0, key, text: '活着的表述', path: p1, mtime: T0 }])
  expect('负例4 归档卡不标', Boolean(out.get('0:0')), false)
}

{
  const other = addCard('other.md', T0 + DAY)
  addAtom(other, '另一范围的更新', 'scope-test')
  db.prepare('UPDATE cards SET scope=? WHERE id=?').run('domain:codegen', other)
  const current = [{ i: 0, j: 0, key: 'scope-test', text: '旧记录', path: 'current.md', mtime: T0 }]
  expect('范围外不提示', findSlotConflicts(db, current, ['domain:code']).size, 0)
  expect('范围内可以提示', findSlotConflicts(db, current, ['domain:codegen']).size, 1)
  db.prepare('UPDATE atoms SET active=0 WHERE card_id=?').run(other)
  expect('停用原子不提示', findSlotConflicts(db, current).size, 0)
}

db.close()
fs.rmSync(tmp, { recursive: true, force: true })

const total = pass + fail.length
console.log(`\n${fail.length ? '✗' : '✓'} ${pass}/${total} 通过`)
for (const f of fail.slice(0, 10)) console.error(`  · ${f}`)
if (fail.length) process.exitCode = 1
