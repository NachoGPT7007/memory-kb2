// 记忆核心 · Markdown Vault 存储层
//
// 从 boujoy-harness 的记忆模块移植（web/boujoy_server.py 的知识库部分）：
// - 卡片 = 带 YAML frontmatter 的 Markdown 文件，落在 02-06 主题目录；
// - 去重 = Jaccard 字符 bigram 相似度（阈值默认 0.62），命中后拒绝新建并返回原卡；
// - 检索 = CJK 感知：整词 + 字符 bigram 命中（无需全文引擎）；
// - 图谱 = 卡片之间的 [[wikilink]] 与共享标签连线。
//
// 本文件不依赖 DSH 运行时，可单独单测。

import { promises as fs } from 'node:fs'
import { visibility, retired } from '../validity.mjs'
import { DEDUP_THRESHOLD } from './constants.js'
import crypto from 'node:crypto'
import path from 'node:path'

/** 主题目录根。 */
export const KIND_ROOTS = {
  project: '02-Projects',
  knowledge: '03-Knowledge',
  content: '04-Content',
  prompt: '05-Prompts',
  business: '06-Business',
  tool: '07-Tools',
  mistake: '08-Mistakes',
}

export const CAPTURE_KINDS = ['project', 'knowledge', 'content', 'prompt', 'business', 'tool', 'mistake']

/** parseCard 认识并会按自身规则重建的 frontmatter 键。其余行一律原样留存。 */
const KNOWN_FM_KEYS = new Set([
  'formatVersion', 'kind', 'title', 'tags', 'created', 'updated',
  'status', 'submittedBy', 'severity', 'reason', 'source', 'deletedAt', 'origin',
])

/** 从 Markdown 文本提取 frontmatter 与正文。 */
export function parseCard(text) {
  // formatVersion 守卫：读侧始终向后兼容——旧卡无此字段 = v0 按旧逻辑读；
  // 未来结构变更时升 FORMAT_VERSION 并在读侧加迁移分支，多副本环境
  // （DSH profile + 全局）版本漂移不会互相写坏库。
  const meta = { title: '', kind: 'knowledge', tags: [], created: '', updated: '', source: '', formatVersion: 0, status: 'pending', submittedBy: '', severity: 'info', reason: '', deletedAt: '', origin: '', extraLines: [] }
  let body = text
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (m) {
    body = text.slice(m[0].length)
    for (const line of m[1].split(/\r?\n/)) {
      if (!line.trim()) continue
      const eq = line.indexOf(':')
      const key = eq > 0 ? line.slice(0, eq).trim() : ''
      // 2026-11-21：不认识的键原样留存。此前 parseCard 只提白名单键，而
      // setCardStatus / appendUpdate / deleteCard 等「整卡重写」路径只重建白名单字段——
      // 于是多行 atoms 块（以及将来新增的任何字段）会在一次审核操作后整块消失。
      // 留存的行走 renderFrontmatter 原样放回。
      if (/^\s/.test(line) || !key || !KNOWN_FM_KEYS.has(key)) {
        meta.extraLines.push(line)
        continue
      }
      let value = line.slice(eq + 1).trim()
      if (key === 'tags') {
        value = value.replace(/^\[/, '').replace(/\]$/, '')
        meta.tags = value.split(',').map((t) => t.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
        continue
      }
      if (key === 'formatVersion') {
        meta.formatVersion = Number(value) || 0
      } else if (key === 'kind' || key === 'title' || key === 'created' || key === 'updated' || key === 'source' || key === 'status' || key === 'submittedBy' || key === 'severity' || key === 'reason' || key === 'deletedAt' || key === 'origin') {
        meta[key] = value.replace(/^['"]|['"]$/g, '')
      }
    }
  }
  // 审核中心为最高控制：无 status 字段的卡（含 agent 直写 vault 的绕过）一律视为待审核。
  if (!meta.status) meta.status = 'pending'
  // 标题：frontmatter 的 title 优先，否则取第一个 # 标题，否则取首行。
  if (!meta.title) {
    const h = /^#\s+(.+)$/m.exec(body)
    meta.title = h ? h[1].trim() : body.trim().split(/\r?\n/)[0].slice(0, 60)
  }
  const summary = body.trim().slice(0, 200)
  return { meta, body: body.trim(), summary }
}

/**
 * 统一拼装 frontmatter。
 * @param {string[]} fields 调用方按当前状态重建的已知字段行（不含 --- 包围符）
 * @param {object} [meta] parseCard 的结果；其 extraLines 会原样放回
 */
function renderFrontmatter(fields, meta) {
  const extra = Array.isArray(meta?.extraLines) ? meta.extraLines : []
  return ['---', ...fields, ...extra, '---']
}

/** 生成安全 slug（中文保留、非法字符替换为 -）。 */
export function safeSlug(name) {
  const base = String(name || 'card')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\w\u4e00-\u9fff-]+/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
  return base || 'card'
}

/** Jaccard-like 相似度：字符 bigram 集合（移植 boujoy _text_similarity）。 */
export function textSimilarity(a, b) {
  const bigrams = (text) => {
    const cleaned = String(text)
      .replace(/[\s#*_`|[\]()（）\-—・]+/g, '')
      .toLowerCase()
    const out = new Set()
    for (let i = 0; i < cleaned.length - 1; i++) out.add(cleaned.slice(i, i + 2))
    if (cleaned.length === 1) out.add(cleaned)
    return out
  }
  const ba = bigrams(a)
  const bb = bigrams(b)
  if (ba.size === 0 || bb.size === 0) return 0
  let inter = 0
  for (const g of ba) if (bb.has(g)) inter++
  return inter / (ba.size + bb.size - inter)
}

/** 在目标目录中找与候选文本最相似的现有卡（去重守卫）。比较正文（剔除 frontmatter）。 */
export async function dedupCheck(dir, text, threshold = DEDUP_THRESHOLD) {
  let best = null
  let entries = []
  try {
    entries = await fs.readdir(dir)
  } catch {
    return null
  }
  for (const name of entries) {
    if (!name.toLowerCase().endsWith('.md')) continue
    try {
      const existing = await fs.readFile(path.join(dir, name), 'utf8')
      // 只比较正文，避免 frontmatter 稀释相似度
      const { meta, body } = parseCard(existing)
      if (meta.status === 'deleted' || meta.status === 'rejected') continue
      const score = textSimilarity(text, body || existing)
      if (score >= threshold && (!best || score > best.score)) best = { path: name, score }
    } catch {
      // 跳过不可读文件
    }
  }
  return best
}

/** CJK 感知查询词：整词 + 中文字符 bigram（移植 boujoy query_terms）。 */
export function queryTerms(query) {
  const tokens = new Set(String(query).split(/[^\w\u4e00-\u9fff]+/).filter(Boolean))
  for (let i = 0; i < query.length - 1; i++) {
    const c1 = query[i]
    const c2 = query[i + 1]
    if (/[\u4e00-\u9fff]/.test(c1) && /[\u4e00-\u9fff]/.test(c2)) tokens.add(c1 + c2)
  }
  return tokens
}

// 目录名 → kind 推断（直写/非标准目录也归入可读集合）
function kindFromDir(topDir) {
  for (const [k, v] of Object.entries(KIND_ROOTS)) { if (v.toLowerCase() === String(topDir || '').toLowerCase()) return k }
  return 'knowledge'
}

/** 递归列出一个目录及其子孙目录下所有 *.md（相对路径，正斜杠）。 */
async function walkAll(dir, base = dir, out = []) {
  let ents = []
  try { ents = await fs.readdir(dir, { withFileTypes: true }) } catch { return out }
  for (const ent of ents) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      if (!['.git', '.index', '.backup', 'node_modules'].includes(ent.name)) await walkAll(full, base, out)
    }
    else if (ent.name.endsWith('.md')) out.push(path.relative(base, full).split(path.sep).join('/'))
  }
  return out
}

/** 递归列出 vault 下所有卡片（整个根目录 *.md，含直写到任意子目录的卡），返回解析后的卡摘要。 */
async function scanAllCardsUnfiltered(root) {
  // 默认 status=['approved']（主库视图/统计/检索只用已批卡）；audit/recycle 显式传 ['pending','rejected'] / ['deleted']
  const cards = []
  const files = await walkAll(root)
  for (const rel of files) {
    try {
      const full = path.join(root, rel)
      const text = await fs.readFile(full, 'utf8')
      const { meta, body, summary } = parseCard(text)
      const stat = await fs.stat(full)
      const s = meta.status || 'approved'
      const topDir = rel.split('/')[0]
      cards.push({
        path: rel,
        kind: meta.kind || kindFromDir(topDir),
        title: meta.title || rel.replace(/\.[^.]*$/, '').replace(/^[^/]*\//, ''),
        tags: meta.tags,
        summary,
        created: meta.created,
        updated: meta.updated || stat.mtime.toISOString(),
        mtime: stat.mtimeMs,
        status: s,
        submittedBy: meta.submittedBy || '',
        severity: meta.severity || 'info',
        reason: meta.reason || '',
        deletedAt: meta.deletedAt || '',
      })
    } catch {
      // 跳过坏文件
    }
  }
  cards.sort((a, b) => b.mtime - a.mtime)
  return cards
}

/*dsh-optimized-package:memory-eternal-vault-cache@1*/
const CARD_CACHE_TTL_MS = Number(process.env.MEMORY_CARD_CACHE_MS) || 8000
let cacheGeneration = 0
let cardCache = { root: '', at: 0, cards: null }

/** 清空卡片列表缓存（api 层在任何写操作后调用）。 */
export function invalidateCardCache() {
  cacheGeneration++
  cardCache = { root: '', at: 0, cards: null }
}

/**
 * 卡片列表（带进程内缓存）。
 * 原实现每次全量扫 vault —— vault 落在慢速 9p 挂载时一次扫描约 1 秒，而面板每个页面
 * 都要付一次。这里缓存全量结果：不同 status 视图共享同一次扫描，TTL 内直接命中。
 */
export async function listCards(root, { status } = {}) {
  const want = status ?? ['approved']
  const now = Date.now()
  let all
  if (cardCache.cards !== null && cardCache.root === root && now - cardCache.at < CARD_CACHE_TTL_MS) {
    all = cardCache.cards
  } else {
    const generation = cacheGeneration
    all = await scanAllCardsUnfiltered(root)
    if (generation === cacheGeneration) cardCache = { root, at: now, cards: all }
  }
  if (!want) return all.slice()
  return all.filter((c) => want.includes(c.status))
}

/** 审核队列（待审核卡）：status=pending。 */
export async function auditQueue(root) {
  const cards = await listCards(root, { status: ['pending', 'rejected'] })
  return { pending: cards.filter((c) => c.status === 'pending'), rejected: cards.filter((c) => c.status === 'rejected') }
}

/** 回收站（软删卡）：status=deleted，按删除时间倒序。 */
export async function recycleList(root) {
  const cards = await listCards(root, { status: ['deleted'] })
  return cards.sort((a, b) => new Date(b.deletedAt || 0) - new Date(a.deletedAt || 0))
}

/** 清理超过 retentionDays 天的回收卡（永久删除）。 */
export async function purgeExpired(root, retentionDays = 30) {
  const cut = Date.now() - retentionDays * 86400000
  const items = await recycleList(root)
  let purged = 0
  for (const c of items) {
    const d = new Date(c.deletedAt || 0).getTime()
    if (d && d < cut) {
      try { await deleteCard(root, c.path, { permanent: true }); purged++ } catch {}
    }
  }
  return { ok: true, purged }
}

async function walkMd(dir) {
  const out = []
  let entries
  try {
    entries = await fs.readdir(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ent of entries) {
    const rel = path.join('.', ent.name)
    if (ent.isDirectory()) {
      out.push(...(await walkMd(path.join(dir, ent.name))).map((f) => path.join(rel, f)))
    } else if (ent.name.toLowerCase().endsWith('.md')) {
      out.push(rel.replace(/\\/g, '/'))
    }
  }
  return out
}

/** 确保 vault 目录结构存在（00-System + 02-08）。 */
export async function ensureVault(root) {
  await fs.mkdir(path.join(root, '00-System'), { recursive: true })
  for (const dir of Object.values(KIND_ROOTS)) {
    await fs.mkdir(path.join(root, dir), { recursive: true })
  }
}

/** 读取一张卡（相对路径，安全限定在 vault 内）。 */
export async function readCard(root, rel) {
  const target = resolveInside(root, rel)
  if (!target) throw new Error('路径越界')
  return fs.readFile(target, 'utf8')
}

// 当前合并器只会拼正文。不能把扩展字段或未审核的内容变成已审核的普通卡。
function canMerge(meta) {
  return meta.status === 'approved' && meta.extraLines.length === 0 && meta.formatVersion <= 2
}

export async function mergeCards(root, paths) {
  const list = [...new Set((Array.isArray(paths) ? paths : []).map((p) => String(p || '').trim()).filter(Boolean))]
  if (list.length < 2) return { ok: false, error: '至少选 2 张不同的卡' }
  const cards = []
  for (const rel of list) {
    let card
    try { card = parseCard(await readCard(root, rel)) }
    catch { return { ok: false, error: '读取失败，未合并' } }
    if (!canMerge(card.meta)) return { ok: false, error: '仅支持合并已审核且不含原子、scope 等扩展字段的普通卡' }
    cards.push(card)
  }
  const first = cards[0].meta
  const r = await writeCard(root, {
    kind: first.kind,
    title: (first.title || '合并记忆') + '（合并）',
    tags: [...new Set(cards.flatMap(c => c.meta.tags))],
    body: cards.map(c => c.body).join('\n\n---\n\n'),
    source: 'merge',
    status: 'approved',
  }, { dedup: false })
  if (!r.ok) return { ok: false, error: '写入失败' }
  for (const rel of list) await deleteCard(root, rel)
  return { ok: true, path: r.path, merged: list.length }
}

// 同目录临时文件。新卡用独占链接发布，重名只重试文件名，已有卡更新用原子替换。
async function saveMarkdown(dir, filename, text, create = false) {
  const tmp = path.join(dir, '.' + crypto.randomUUID() + '.tmp')
  try {
    await fs.writeFile(tmp, text, { encoding: 'utf8', flag: 'wx' })
    if (!create) {
      await fs.rename(tmp, path.join(dir, filename))
      invalidateCardCache()
      return filename
    }
    for (let n = 1; ; n++) {
      const name = n === 1 ? filename : filename.slice(0, -3) + '-' + n + '.md'
      const target = path.join(dir, name)
      try {
        try {
          await fs.link(tmp, target)
        } catch (error) {
          if (!['EPERM', 'ENOTSUP', 'ENOSYS'].includes(error.code)) throw error
          // 不支持硬链接的卷上仍不可覆盖已有文件。
          await fs.copyFile(tmp, target, fs.constants.COPYFILE_EXCL)
        }
        invalidateCardCache()
        return name
      } catch (error) {
        if (error.code !== 'EEXIST') throw error
      }
    }
  } finally {
    await fs.rm(tmp, { force: true })
  }
}

/** 软删卡片：标记 status=deleted + deletedAt（进回收站，文件保留可恢复）。不再立即 unlink。 */
export async function deleteCard(root, rel, { permanent = false } = {}) {
  const target = resolveInside(root, rel)
  if (!target) throw new Error('路径越界')
  if (permanent) {
    await serializeWrite(target, async () => {
      await fs.unlink(target)
      invalidateCardCache()
      const dir = path.dirname(target)
      try { await fs.rmdir(dir) } catch { /* 目录非空则保留 */ }
    })
    return { ok: true, permanent: true }
  }
  await updateCard(target, { status: 'deleted' })
  return { ok: true, soft: true }
}

// 原子替换无法保护读改写的整个过程。只在本进程内按文件排队，互不阻塞其它卡。
const pendingWrites = new Map()
async function serializeWrite(target, operation) {
  const previous = pendingWrites.get(target) || Promise.resolve()
  const current = previous.then(operation, operation)
  pendingWrites.set(target, current)
  try { return await current }
  finally { if (pendingWrites.get(target) === current) pendingWrites.delete(target) }
}

function updateCard(target, changes) {
  return serializeWrite(target, () => rewriteCard(target, changes))
}

/** 仅改动目标字段。未知键、原子、版本、标题、引用及正文原样保留。 */
async function rewriteCard(target, { status, append }) {
  const text = await fs.readFile(target, 'utf8')
  const fm = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(text)
  const eol = text.includes('\r\n') ? '\r\n' : '\n'
  const now = new Date().toISOString()
  const fields = fm ? fm[1].split(/\r?\n/) : ['formatVersion: 1', 'created: ' + now]
  const keep = fields.filter(line => !/^updated:/.test(line) && (!status || !/^(status|deletedAt):/.test(line)))
  const { meta } = parseCard(text)
  const changes = ['updated: ' + now]
  if (meta.title && !fields.some(line => /^title:/.test(line))) changes.push('title: ' + yamlString(meta.title))
  if (status) changes.push('status: ' + status)
  if (status === 'deleted') changes.push('deletedAt: ' + now)
  let body = fm ? text.slice(fm[0].length) : text
  if (append !== undefined) {
    body = [body.trimEnd(), '', '## 更新记录', '', '- ' + now.slice(0, 10) + '：' + append.trim(), ''].join(eol)
  }
  const updated = ['---', ...changes, ...keep, '---', body].join(eol)
  await saveMarkdown(path.dirname(target), path.basename(target), updated)
  return { updated: now, kind: meta.kind }
}

export async function restoreCard(root, rel) {
  await setCardStatus(root, rel, 'approved')
  return { ok: true, restored: true }
}

export async function setCardStatus(root, rel, status) {
  const target = resolveInside(root, rel)
  if (!target) throw new Error('路径越界')
  await updateCard(target, { status })
  return { ok: true, status }
}

/** 原子写卡；先去重（target 目录内），命中返回 {duplicate}。 */
export async function writeCard(root, { kind, title, tags = [], body, atoms = [], source = '', status = 'approved', submittedBy = '', severity = 'info', reason = '', deletedAt = '', origin = '' }, { threshold = DEDUP_THRESHOLD, dedup = true } = {}) {
  const kindRoot = KIND_ROOTS[kind] || KIND_ROOTS.knowledge
  const dir = path.join(root, kindRoot)
  await fs.mkdir(dir, { recursive: true })
  if (dedup) {
    const hit = await dedupCheck(dir, body, threshold)
    if (hit) return { ok: false, duplicate: { ...hit, path: `${kindRoot}/${hit.path}` } }
  }
  const slug = safeSlug(title)
  const now = new Date().toISOString()
  // atoms.id 是跨卡主键。同标题、同原文也可以是两条独立撤销的记录。
  const atomLines = atoms.length
    ? [
        'atoms:',
        ...atoms.map((a) => [
          `  - id: ${crypto.randomBytes(10).toString('hex')}`,
          `    text: ${yamlString(a.text)}`,
          `    nature: ${a.nature || 'fact'}`,
          `    subject: ${a.subject || 'knowledge'}`,
          ...(a.fact_key ? [`    fact_key: ${yamlString(a.fact_key)}`] : []),
          `    evidence: ${a.evidence ? yamlString(a.evidence) : '""'}`,
          '    active: true',
          `    conf: ${typeof a.conf === 'number' ? a.conf : 0.6}`,
          `    labels: [${(a.labels || tags).map((t) => yamlString(t)).join(', ')}]`,
        ].join('\n')),
      ]
    : []
  // 2026-11-20：正文首行若已是「# 标题」就不要再加一遍。提示词要求 body 首行写
  // # 标题，而本函数也会写一行，两行叠加会让卡片出现重复 H1。
  const bodyTrimmed = body.trim().replace(/^#\s+[^\n]*\n+/, '')
  const text = [
    ...renderFrontmatter([
      `formatVersion: 2`,
      `kind: ${kind}`,
      `title: ${yamlString(title)}`,
      `tags: [${tags.map((t) => yamlString(t)).join(', ')}]`,
      `created: ${now}`,
      `updated: ${now}`,
      `status: ${status}`,
      ...(deletedAt ? [`deletedAt: ${deletedAt}`] : []),
      ...(submittedBy ? [`submittedBy: ${yamlString(submittedBy)}`] : []),
      ...(severity ? [`severity: ${severity}`] : []),
      ...(reason ? [`reason: ${yamlString(reason)}`] : []),
      ...(source ? [`source: ${source}`] : []),
      ...(origin ? [`origin: ${yamlString(origin)}`] : []),
      ...atomLines,
    ], null),
    '',
    `# ${title}`,
    '',
    bodyTrimmed,
    '',
  ].join('\n')
  const rel = await saveMarkdown(dir, slug + '.md', text, true)
  return { ok: true, path: `${kindRoot}/${rel}`, kind }
}

/** 向已存在的卡追加「更新记录」段（去重命中时的正确动作，移植 boujoy 语义）。 */
export async function appendUpdate(root, rel, updateText, { threshold = DEDUP_THRESHOLD } = {}) {
  const target = resolveInside(root, rel)
  if (!target) throw new Error('路径越界')
  const { updated, kind } = await updateCard(target, { append: updateText })
  return { ok: true, path: rel, kind, updated }
}

/** 检索：整词/中文 bigram 命中 path + 正文。返回卡片摘要（带命中度）。minScore 过滤弱命中；semantic=true 加本地语义分；有反馈则据此反哺排序。 */
export async function search(root, query, { limit = 30, minScore = 0, semantic = false } = {}) {
  const q = String(query || '').trim()
  if (!q) return []
  const cards = await listCards(root)
  const wanted = queryTerms(q)
  const out = []
  for (const card of cards) {
    let text
    try {
      text = await fs.readFile(path.join(root, card.path), 'utf8')
    } catch {
      continue
    }
    // Cached list entries may predate a withdrawal. Score and display only
    // the fresh, approved projection, never the raw YAML or cached snippet.
    const { meta, body } = parseCard(text)
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] || ''
    const state = /^change_state:[ \t]*["']?([\w-]+)/m.exec(fm)?.[1]
    if (meta.status !== 'approved' || retired(state)) continue
    const { atoms, contains, cleanBody } = visibility(fm)
    const title = contains(meta.title) ? '' : meta.title
    const tags = meta.tags.filter(t => !contains(t))
    const facts = atoms.filter(a => a.active !== false && a.text).map(a => a.text)
    const visible = [cleanBody(body), ...facts].join('\n').trim()
    const note = ['modified', 'transformed'].includes(state) ? '[' + state + '] ' : ''
    const summary = (note + visible).slice(0, 200)
    const haystack = [card.path, title, ...tags, visible].join('\n').toLowerCase()
    let score = 0
    if (haystack.includes(q.toLowerCase())) score = 3
    for (const term of wanted) {
      if (haystack.includes(term.toLowerCase())) score += 1
    }
    // 本地语义加分：Jaccard bigram 相似度（无 embedding 依赖），覆盖「同义改写/片段命中」
    if (semantic) score += Math.round(textSimilarity(q, `${title} ${summary}`) * 6)
    if (score > 0 && score >= minScore) {
      out.push({ ...card, title, tags, summary, score })
    }
  }
  // 反馈反哺排序：对该查询「有用」的卡加分、「无关」的减分；query 与本次有词交集即生效。
  const fb = await readFeedback(root)
  const ql = q.toLowerCase()
  const fbByPath = {}
  for (const f of fb) {
    if (!f.path) continue
    const fq = String(f.query || '').toLowerCase()
    const overlap = fq && (fq === ql || ql.includes(fq) || fq.includes(ql) || queryTerms(f.query).some((term) => wanted.includes(term)))
    if (!overlap) continue
    const rec = fbByPath[f.path] = fbByPath[f.path] || { useful: 0, irr: 0 }
    if (f.useful) rec.useful += 1; else rec.irr += 1
  }
  for (const hit of out) {
    const rec = fbByPath[hit.path]
    if (rec) hit.score += rec.useful * 2 - rec.irr * 2
  }
  out.sort((a, b) => b.score - a.score || b.mtime - a.mtime)
  return out.slice(0, limit)
}

/** 当日简报：按 mtime 列出今天新增/更新的卡（供每日回顾）。 */
export function dailyBrief(cardsToday) {
  if (!cardsToday || cardsToday.length === 0) return '今天还没有新的记忆沉淀。'
  return cardsToday.map((c) => `- ${c.kind}｜${c.title}`).join('\n')
}

/** 生成今日简报文件到 00-System/daily-YYYY-MM-DD.md，幂等（已存在则跳过）。 */
export async function generateDailyBrief(root) {
  const d = new Date()
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  const dir = path.join(root, '00-System')
  const file = path.join(dir, `daily-${date}.md`)
  try {
    if (await exists(file)) return { ok: true, existed: true, file }
    const s = await stats(root)
    const content = `---\nkind: prompt\ntitle: 每日回顾 ${date}\ntags: [每日回顾, 统计]\ncreated: ${new Date().toISOString()}\nupdated: ${new Date().toISOString()}\nsource: daily-brief\nstatus: approved\n---\n# 每日回顾 ${date}\n\n今日新增 ${s.today} · 近 7 天 ${s.week} · 总 ${s.total}\n\n## 今日沉淀\n${dailyBrief(s.todayCards)}\n`
    await fs.mkdir(dir, { recursive: true })
    await fs.writeFile(file, content, 'utf8')
    return { ok: true, existed: false, file }
  } catch (e) {
    return { ok: false, error: String(e.message || e) }
  }
}

/** 用量趋势：返回最近 N 天每天新增卡片数 [{date, count}]。 */
export async function dailyCounts(root, days = 30) {
  const cards = await listCards(root)
  const now = Date.now()
  const buckets = {}
  for (let d = 0; d < days; d++) {
    const date = new Date(now - d * 86400000)
    const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
    buckets[key] = 0
  }
  for (const c of cards) {
    if (!c.created) continue
    const d = new Date(c.created)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    if (key in buckets) buckets[key]++
  }
  return Object.entries(buckets).sort(([a], [b]) => a.localeCompare(b)).map(([date, count]) => ({ date, count }))
}

/** 导出全部卡片原始 Markdown。 */
export async function exportCards(root) {
  const cards = await listCards(root)
  const out = []
  for (const c of cards) {
    try { out.push({ path: c.path, title: c.title, kind: c.kind, text: await fs.readFile(path.join(root, c.path), 'utf8') }) } catch { /* 跳过坏文件 */ }
  }
  return out
}

/** 图谱：节点 = 卡片；边 = [[wikilink]]（同 vault 命中）或共享标签。 */
/*dsh-optimized-package:memory-eternal-graph-scale@1*/
let __graphCache = { root: '', at: 0, data: null }
const __graphTtlMs = 30000
export async function graph(root) {
  const __now = Date.now()
  if (__graphCache.data && __graphCache.root === root && __now - __graphCache.at < __graphTtlMs) return __graphCache.data
  const __data = await graphRaw(root)
  __graphCache = { root, at: Date.now(), data: __data }
  return __data
}

/** 图谱原实现（被 graph 包了一层 30 秒 TTL 缓存）。 */
async function graphRaw(root) {
  const cards = await listCards(root)
  const byPath = new Map(cards.map((c) => [c.path, c]))
  const nodes = cards.map((c) => ({
    id: c.path,
    title: c.title,
    kind: c.kind,
    tags: c.tags,
    summary: c.summary.slice(0, 80),
    updated: c.updated,
    mtime: c.mtime,
    linkCount: 0,
  }))
  const nodeById = new Map(nodes.map((n) => [n.id, n]))
  const addDegree = (p) => { const n = nodeById.get(p); if (n) n.linkCount++ }
  const edges = []
  const seen = new Set()
  const bodies = new Map()
  const addEdge = (a, b, type) => {
    const key = [a, b].sort().join('|') + '|' + type
    if (seen.has(key)) return
    seen.add(key)
    edges.push({ source: a, target: b, type })
  }
  // [graph-scale] 标签成员表：每标签按 mtime 预计算相邻对（链），供标签边使用
  const __tagChainNext = new Map()
  const __tagMembers = new Map()
  for (const c of cards) for (const t of c.tags) { if (!__tagMembers.has(t)) __tagMembers.set(t, []); __tagMembers.get(t).push(c) }
  for (const [t, arr] of __tagMembers) {
    const sorted = arr.slice().sort((a, b) => b.mtime - a.mtime)
    for (let i = 0; i + 1 < sorted.length; i++) {
      __tagChainNext.set(sorted[i].path + '\u0000' + t, sorted[i + 1].path)
      __tagChainNext.set(sorted[i + 1].path + '\u0000' + t, sorted[i].path)
    }
  }
  for (const card of cards) {
    let text = ''
    try {
      text = await fs.readFile(path.join(root, card.path), 'utf8')
    } catch {
      continue
    }
    bodies.set(card.path, text)
    // wikilinks：[[目标路径]] 或 [[标题]]
    for (const m of text.matchAll(/\[\[([^\]|]+)(?:\|[^\]]+)?\]\]/g)) {
      const raw = m[1].trim().replace(/\.md$/, '')
      const candidates = [
        `${card.kind === 'knowledge' ? KIND_ROOTS.knowledge : KIND_ROOTS[card.kind]}/${raw}.md`,
        `${KIND_ROOTS.knowledge}/${raw}.md`,
        `${raw}.md`,
      ]
      for (const cand of candidates) {
        if (cand !== card.path && byPath.has(cand)) {
          addEdge(card.path, cand, 'link'); addDegree(card.path); addDegree(cand)
          break
        }
      }
      // 也允许按标题匹配
      for (const other of cards) {
        if (other.path !== card.path && (other.title === raw || other.path.endsWith(`/${raw}.md`))) {
          addEdge(card.path, other.path, 'link'); addDegree(card.path); addDegree(other.path)
          break
        }
      }
    }
    // [graph-scale] 共享标签：每标签一条链（n-1 条），不再两两全连（原为 C(n,2)：dsh 75 张 → 2775 条）
    for (const tag of card.tags) {
      const __nxt = __tagChainNext.get(card.path + '\u0000' + tag)
      if (__nxt) addEdge(card.path, __nxt, `tag:${tag}`)
    }
  }
  // 相似度关联建议：仅在同 kind 或共享标签的候选间计算 Jaccard，>0.42 连一条「similar」边，每节点最多 1 条，避免稠密发丝球。
  const similarCount = {}
  const simCandidates = []
  for (const c of cards) simCandidates.push(c.path)
  const __simDeadline = Date.now() + 1000
  for (let i = 0; i < simCandidates.length; i++) for (let j = i + 1; j < simCandidates.length; j++) {
    if (Date.now() > __simDeadline) break
    const a = simCandidates[i], b = simCandidates[j]
    const ca = byPath.get(a), cb = byPath.get(b)
    if (!ca || !cb) continue
    if (ca.kind !== cb.kind && !ca.tags.some((t) => cb.tags.includes(t) && (__tagMembers.get(t) || []).length <= 15)) continue
    if ((similarCount[a] || 0) >= 1 || (similarCount[b] || 0) >= 1) continue
    const sim = textSimilarity(bodies.get(a) || '', bodies.get(b) || '')
    if (sim >= 0.42) { addEdge(a, b, 'similar'); addDegree(a); addDegree(b); similarCount[a] = (similarCount[a] || 0) + 1; similarCount[b] = (similarCount[b] || 0) + 1 }
  }
  return { nodes, edges }
}

/** 统计（增强）：overview 全量 + 今日/本周新增 + 今日新增卡片明细。 */
export async function stats(root) {
  const cards = await listCards(root)
  const byKind = {}
  for (const c of cards) byKind[c.kind] = (byKind[c.kind] || 0) + 1
  const now = Date.now()
  const day = now - 86400000
  const week = now - 7 * 86400000
  const today = cards.filter((c) => c.mtime > day)
  const tagSet = new Set()
  for (const c of cards) for (const t of c.tags) tagSet.add(t)
  return {
    total: cards.length,
    today: today.length,
    week: cards.filter((c) => c.mtime > week).length,
    tags: tagSet.size,
    byKind,
    todayCards: today.slice(0, 30).map((c) => ({ path: c.path, title: c.title, kind: c.kind, updated: c.updated, summary: c.summary.slice(0, 80) })),
  }
}

/** 跨库聚合图谱：roots = [{name, root}]，每个 vault 的子图合并（node id 前缀 profile 名避免冲突）。 */
export async function graphAll(roots) {
  const nodes = []; const edges = []; const idSet = new Set()
  for (const r of roots) {
    let g
    try { g = await graph(r.root) } catch { continue }
    const pref = r.name ? `${r.name}::` : ''
    const map = new Map()
    for (const n of g.nodes) { const id = pref + n.id; if (!idSet.has(id)) { idSet.add(id); map.set(n.id, id); nodes.push({ ...n, id }) } else map.set(n.id, id) }
    for (const e of g.edges) { const s = map.get(e.source) || (pref + e.source), t = map.get(e.target) || (pref + e.target); if (s && t) edges.push({ source: s, target: t, type: e.type }) }
  }
  return { nodes, edges }
}

/** 跨库聚合检索：多个 vault 的结果合并（path 前缀 profile 名）。 */
export async function searchAll(roots, query, opts = {}) {
  const out = []
  for (const r of roots) {
    let hits
    try { hits = await search(r.root, query, opts) } catch { continue }
    const pref = r.name ? `${r.name}::` : ''
    for (const h of hits) out.push({ ...h, path: pref + h.path, score: (h.score || 0) + (r.name ? 0 : 0), profile: r.name || '' })
  }
  out.sort((a, b) => b.score - a.score || b.mtime - a.mtime)
  return out.slice(0, opts.limit || 30)
}

/** 整理建议（非破坏性预览）：高相似卡对 + 陈旧卡（>90 天未更新且无连线）。 */
export async function optimizeCandidates(root, { staleDays = 90 } = {}) {
  const cards = await listCards(root)
  const merge = []
  const bodies = new Map()
  for (const c of cards) {
    try {
      const { meta, body } = parseCard(await readCard(root, c.path))
      if (canMerge(meta)) bodies.set(c.path, body.slice(0, 4000))
    } catch { /* 不完整的输入不参与合并 */ }
  }
  for (let i = 0; i < cards.length; i++) for (let j = i + 1; j < cards.length; j++) {
    const a = cards[i], b = cards[j]
    if (a.kind !== b.kind || !bodies.has(a.path) || !bodies.has(b.path)) continue
    const sim = textSimilarity(bodies.get(a.path) || '', bodies.get(b.path) || '')
    if (sim >= 0.55) merge.push({ a: { path: a.path, title: a.title }, b: { path: b.path, title: b.title }, sim: Math.round(sim * 100) / 100 })
  }
  merge.sort((x, y) => y.sim - x.sim)
  // staleDays 原本是死参数：optimizeApply 读了它但没传进来，这里一直硬编码 90 天。
  const old = Date.now() - staleDays * 86400000
  const staleAll = cards.filter((c) => c.mtime < old)
  const stale = staleAll.slice(0, 30).map((c) => ({
    path: c.path,
    title: c.title,
    updated: c.updated,
    ageDays: Math.floor((Date.now() - c.mtime) / 86400000),
  }))
  return { merge: merge.slice(0, 40), stale, staleTotal: staleAll.length, staleTruncated: staleAll.length > stale.length }
}

/**
 * 一键优化执行：根据 /optimize 候选合并相似卡 + （可选）清理陈旧卡。
 * @param {string} root
 * @param {object} [opts]
 * @param {number} [opts.simThreshold=0.55]   相似度阈值（与 optimizeCandidates 一致）
 * @param {number} [opts.staleDays=90]        多久未更新视为「陈旧」
 * @param {boolean} [opts.dryRun=false]       只返回计划，不执行合并
 * @returns {Promise<{ok:true, plan:{merged:number, staleSuggested:number}, merged:[{from,to}], staleSuggestions:[{path,title,updated,ageDays}], errors:[string]}>}
 *
 * 2026-11-21：陈旧卡改为**只读建议**，任何参数都不会删除卡片。
 *   原实现接受 cleanupStale=true 时逐张 deleteCard（软删）。单人本地库里，
 *   「90 天没改」并不等于「结论已失效」——一张 120 天没动的环境事实仍然是事实，
 *   而软删卡不会从真源消失、只会从检索里消失，出错时表现为「少了条结论」且无报错。
 *   机制来源：LMC-5 metabolism.py 的 patrol()——纯 SELECT，只返回分级建议，一行不改。
 */
export async function optimizeApply(root, opts = {}) {
  const simThreshold = Number(opts.simThreshold ?? 0.55)
  const staleDays = Number(opts.staleDays ?? 90)
  const dryRun = Boolean(opts.dryRun)
  const cands = await optimizeCandidates(root, { staleDays })
  const merge = cands.merge
  const stale = cands.stale
  const merged = []
  const errors = []
  const used = new Set()
  for (const pair of merge) {
    if (used.has(pair.a.path) || used.has(pair.b.path)) continue
    if (pair.sim < simThreshold) continue
    if (!dryRun) {
      try {
        const r = await mergeCards(root, [pair.a.path, pair.b.path])
        if (r && r.ok) {
          merged.push({ from: [pair.a.path, pair.b.path], to: r.path, sim: pair.sim })
          used.add(pair.a.path); used.add(pair.b.path)
        } else { errors.push(`merge ${pair.a.path}+${pair.b.path}: ${r?.error || '失败'}`) }
      } catch (e) { errors.push(`merge ${pair.a.path}+${pair.b.path}: ${e?.message || e}`) }
    } else {
      merged.push({ from: [pair.a.path, pair.b.path], to: '(dry-run)', sim: pair.sim })
      used.add(pair.a.path); used.add(pair.b.path)
    }
  }
  // 陈旧卡：只建议，不删除（见函数头注释）。删卡必须由人显式执行。
  return {
    ok: true,
    dryRun,
    plan: { merged: merged.length, staleSuggested: stale.length },
    merged,
    staleSuggestions: stale,
    staleTotal: cands.staleTotal ?? stale.length,
    staleTruncated: Boolean(cands.staleTruncated),
    staleAction: 'suggest-only',
    errors,
  }
}

/** 召回反馈记录：命中是否有用（供相关性调优）。文件存 vault 根 `.feedback.json`。 */
export async function readFeedback(root) {
  try { return JSON.parse(await fs.readFile(path.join(root, '.feedback.json'), 'utf8')) } catch { return [] }
}
export async function addFeedback(root, rec) {
  const list = await readFeedback(root)
  list.unshift({ ts: Date.now(), ...rec })
  await fs.writeFile(path.join(root, '.feedback.json'), JSON.stringify(list.slice(0, 500), null, 2), 'utf8')
  return { ok: true }
}

/** 统计：按 kind 计数 + 最近 7 天更新数 + 总标签数。 */
export async function overview(root) {  const cards = await listCards(root, { status: ['approved', 'pending', 'rejected'] })
  const byKind = {}
  const statusCounts = {}
  for (const c of cards) { byKind[c.kind] = (byKind[c.kind] || 0) + 1; statusCounts[c.status] = (statusCounts[c.status] || 0) + 1 }
  const week = Date.now() - 7 * 86400000
  const recent = cards.filter((c) => c.mtime > week).length
  const tagSet = new Set()
  for (const c of cards) for (const t of c.tags) tagSet.add(t)
  return {
    total: cards.length,
    byKind,
    recent,
    tags: tagSet.size,
    status: statusCounts,
    roots: Object.fromEntries(Object.entries(KIND_ROOTS).map(([k, v]) => [k, `${v}/`])),
  }
}

// -- helpers ---------------------------------------------------------------

function resolveInside(root, rel) {
  const target = path.resolve(root, rel)
  const rootResolved = path.resolve(root)
  if (target !== rootResolved && !target.startsWith(rootResolved + path.sep)) return null
  return target
}

async function exists(p) {
  try {
    await fs.access(p)
    return true
  } catch {
    return false
  }
}

function yamlString(value) {
  const s = String(value ?? '')
  return /[:#\[\]{}"',&*!|>%@`]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s
}
