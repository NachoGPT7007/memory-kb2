#!/usr/bin/env node
/**
 * memory-index.mjs — 记忆库 SQLite 索引层（可整库重建，不是真源）
 *
 * 真源永远是 vault 里的 Markdown。本脚本只做两件事：
 *   1) build：扫 vault（frontmatter v2 + atoms）→ SQLite 索引
 *   2) query：给一句话，返回命中的卡（原子级打分，卡级聚合）
 *
 * 为什么不用 FTS5（实测数据，2026-11-02）：
 *   - 默认 unicode61 把「中文分词测试」当**一个** token，查「分词」0 命中
 *   - trigram 分词器：三字「分词测」命中，两字「分词」仍然 0 命中
 *   中文两字词是死区 → 自己切 bigram 建倒排表，这一层可控且和现有 queryTerms 同源。
 *
 * 打分口径（与帖子作者那套的差别）：
 *   他用「命中词数 + 标签 IDF」，前提是原子 ≤60 字、词频恒为 1。
 *   本机原子 14–90 字、卡 2.7 KB，长度差异真实存在 → 用 BM25 变体：
 *   score = Σ idf(t) * tf*(k1+1) / (tf + k1*(1 - b + b*len/avglen))
 *   外加：标题命中的原子额外 ×1.3（标题是人工/模型都认可的概括）。
 *
 * 用法：
 *   node scripts/memory-index.mjs --build              # 重建索引
 *   node scripts/memory-index.mjs --query "手机连不上电脑" --limit 5
 *   node scripts/memory-index.mjs --stats
 */
import { scopeFilter } from './scope.mjs'
import { DatabaseSync } from 'node:sqlite'
import { promises as fs, readFileSync, statSync, existsSync as fsSyncExists } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import { resolveVault, resolveDbPath, resolveStampPath, resolveIndexDir } from './paths.mjs'
import { EMBED_MODEL, EMBED_DIM } from './constants.mjs'
import { contentSignature, writeSig, readSig } from './freshness.mjs'
import { ensureCaseTables, writeCaseProjection, dropCaseTables } from './case-index.mjs'

/** 案例投影默认关闭；只有 MEM_CASES=1 时才建表/派生/暴露 memory_cases。 */
const casesEnabled = () => process.env.MEM_CASES === '1'

// 路径唯一真源见 src/paths.mjs（2026-11-20）。这里不再各自算默认值——
// 原先本文件默认 ~/.memory-vault，与 server.mjs / sync-index.mjs 的默认值不同，
// 导致 sync-index 调子进程重建时把索引建到了空库里，而「最后同步时间」写回了
// 真 vault，于是真索引永远落后却看起来是最新的。
const VAULT = resolveVault()
const DB_PATH = resolveDbPath(VAULT)
const STAMP_PATH = resolveStampPath(VAULT)
const K1 = 1.2
const B = 0.75
// 标题权重默认值。控制变量实测（2026-11-13，工程 1235 篇 / wiki 941 卡）：
//   概念名查询：TW 1.0→2.0 时 recall@1 从 93.0%→99.6（工程）、80.1%→95.9（wiki）
//   描述性查询：TW 1.0 最优，3.0 时下降 3.4pp
// 调用方可按查询类型覆盖；默认取描述性场景的安全值。
const TITLE_W = 1.3
// 覆盖率因子：卡如果只命中查询里的一个泛词，分数打折。指数 0.35 是对中文短查询调的
// （工程库 59 条）。对代码/长 query（RepoEval 每条 20+ token）它会系统性压低整体匹配度，
// 2026-11-20 用 MEM_COVER_POW 做成参数，默认仍 0.35（不改旧行为）。
const COVER_POW = Number(process.env.MEM_COVER_POW ?? 0.35)
// 标题先验：标题命中的查询词比例越高，卡越可信（wiki bench 的「标题先验 + RRF」做法）。
// 实测（2026-11-13，工程库 32 条人工标注）：补上后 top1 从 81% → 88%。
const TITLE_PRIOR = Number(process.env.MEM_TITLE_PRIOR || 0)   // 乘法式标题先验；第 4 轮在“目标卡被 deleted 过滤”的前提下测过，需在有效候选上重测
// 标题路 RRF：把「标题覆盖率」当独立一路，与 BM25 名次融合（wiki bench 的 E 组做法）。
// 0 = 关闭（保持旧行为，便于 A/B）；>0 = 该路的 RRF 权重。
// BM25F：按 atom 的 nature 分字段（title / 正文）各自长度归一后加权，替代「title 分数乘系数」的近似。
// 第 13 轮零成本模拟：概念名查询 recall@1 66.2% → 83.7%（+17.5pp），描述性查询无变化。
// MEM_BM25F=1 启用；默认关，便于 A/B。
const BM25F = process.env.MEM_BM25F === '1'
const BM25F_W_TITLE = Number(process.env.MEM_BM25F_W_TITLE || 3.0)
const BM25F_W_BODY = Number(process.env.MEM_BM25F_W_BODY || 1.0)
const TITLE_ROUTE_W = Number(process.env.MEM_TITLE_ROUTE_W || 0)   // 实测：问题不在排序（失败题的目标卡是 deleted），保持 0
const TITLE_ROUTE_MIN_COV = Number(process.env.MEM_TITLE_ROUTE_MIN_COV || 0.3)

// ---- 分词 ----------------------------------------------------------------
// 正文里「答案型」小节：这些段落的检索价值高于叙述性正文。
// 2026-11-08 加：原先只索引 frontmatter 的 atoms，正文 88% 的内容检索不到（覆盖率 11.7%）。
// 正文「答案型」小节的词表。工程/聊天语域是默认值；法学卡的章节名是
// 体系位置 / 内容 / 类型·情形 / 效果 / 例外与争议 / 连线 / 溯源 / 待核实，
// 一条都不匹配默认词表 —— 这就是法学库 385 万字正文零入索引的根因（2026-11-20 实测：
// 941 卡只有 941 条 title 原子 + 7527 条 frontmatter 原子，b-/p- 前缀为 0）。
// MEM_BODY_SECTIONS 逗号分隔，按库注入；不设则保持原词表，行为不变。
// 默认词表写进 writeSettings，默认值变化时才能让旧索引触发重建（此前默认分支
// 的 bodySections 记的是空串，改了默认词表也不会触发同步重建）。
const DEFAULT_BODY_SECTIONS = '排障,要点,结论,教训,根因,现象,原因,解决,修复,验证,注意,背景,方案,对比,步骤,适用条件,适用,前提,边界,例外,撤回,更正,失效'
const BODY_SECTIONS_RAW = (process.env.MEM_BODY_SECTIONS || DEFAULT_BODY_SECTIONS).trim()
const BODY_SECTIONS = new RegExp(`^(${BODY_SECTIONS_RAW.split(/[,，]/).map((x) => x.trim()).filter(Boolean).join('|')})`)
const bodyMin = Number(process.env.MEM_BODY_MIN)
const BODY_MIN = Number.isSafeInteger(bodyMin) && bodyMin > 0 ? bodyMin : 30
const BODY_MAX = Number(process.env.MEM_BODY_MAX) || 400
// 法学卡的 [[物债二分]] 链接：17037 个链接名若原样入索引，会变成大量以链接名为 token 的
// 噪声（同一概念在每张卡里出现一次，idf 被压扁）。入索引前剥括号、保留锚文本。
const STRIP_WIKILINKS = process.env.MEM_STRIP_WIKILINKS !== '0'
const stripLinks = (t) => (STRIP_WIKILINKS ? t.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b || a) : t)

const STOP = new Set('的了是我在和有就都而及与着不也这那其等或从把被让给对为以中上下个人一'.split(''))
const CJK = /[\u4e00-\u9fff]/

// 切分方式（2026-11-20 加，用于 CodeRAG 与官方 BM25 对齐的实验）：
//   regex（默认）：现状，中文 bigram + ASCII 整词，纯数字丢弃
//   engineering：同 regex，保留 3–5 位数字（端口、错误码等），去掉 ASCII 句末点号
//   ws：按空白切分（对齐 pyserini 的 JWhiteSpaceAnalyzer），仍保留中文 bigram 与过滤规则
//   ws_raw：按空白切分且不过滤（最贴近 Lucene whitespace analyzer 的行为）
// 四种都用于 query 与文档两侧，与官方「索引 -pretokenized + 检索 JWhiteSpaceAnalyzer」同构。
const TOKENIZER = process.env.MEM_TOKENIZER || 'regex'

// ---- 写入设置校验 ---------------------------------------------------------
//
// 机制来源：Resurface `core/write_settings.py` —— 建索引时记下「用的是哪套写入设置」，
// 启动时比对，不一致就明确报出来，而不是运行到一半崩、或给出静默错误的结果。
//
// kb2 的「写入设置」= 决定倒排索引与向量能否互相比对的那几个变量：
//   tokenizer            —— 分词方式变了，postings 里的 token 全部失效
//   schema               —— 列结构变了
//   embedModel/embedDim  —— 向量空间变了，vectors.f32 与新的 query 向量不可比
// 任何一项与建库时不同，这份索引就不能继续用，必须重建。
//
// 为什么不能只靠「缺列就重建」（2026-11-21 之前的做法）：
//   改 MEM_TOKENIZER 后列一个不缺，但 postings 的 token 语义已经变了。
//   旧代码会安静地继续用这份索引检索，命中率掉多少没人知道。
// v2: atoms 加 fact_key（槽位替换的准备字段）
// v3: cards 加 change_state/replaced_by —— 检索层识别卡片状态（历史/放弃的卡不再默认召回）
export const SCHEMA_ID = 'cards/atoms/postings/v3'

/** 当前代码期望的写入设置。比对基准，也是 build() 落盘的内容。 */
export function writeSettings() {
  return {
    schema: SCHEMA_ID,
    tokenizer: TOKENIZER,
    embedModel: EMBED_MODEL,
    embedDim: EMBED_DIM,
    formatVersion: 2,
    parserVersion: 3, // CRLF 原子、更新记录、完整 scope 标签、失效同文与适用条件
    bodySections: BODY_SECTIONS_RAW,
    bodyMin: BODY_MIN,
    bodyMax: BODY_MAX,
    cases: casesEnabled() ? '1' : '0',
    wholeBody: process.env.MEM_BODY_WHOLE === '1',
    stripWikilinks: STRIP_WIKILINKS,
  }
}

/** 读索引里登记的写入设置；老库没有这个键 → null。 */
export function readWriteSettings(db) {
  try {
    const row = db.prepare("SELECT v FROM meta WHERE k='write_settings'").get()
    return row?.v ? JSON.parse(row.v) : null
  } catch {
    return null
  }
}

/** 比对，返回不一致项的说明（空数组 = 一致）。 */
export function diffWriteSettings(stored, desired) {
  if (!stored) return []
  const out = []
  for (const k of Object.keys(desired)) {
    if (String(stored[k]) !== String(desired[k])) out.push(`${k}: ${stored[k]} → ${desired[k]}`)
  }
  return out
}

/** CJK 感知切词：中文连串 → bigram（+ 长度≤4 时补整串），英文数字 → 小写整词 */
export function tokenize(text) {
  const s = String(text || '').toLowerCase()
  const out = new Map()
  const add = (t, w = 1) => { if (!t) return; out.set(t, (out.get(t) || 0) + w) }
  const engineering = TOKENIZER === 'engineering'
  const re = TOKENIZER === 'regex' || engineering ? /[\u4e00-\u9fff]+|[a-z0-9][a-z0-9._-]*/g : /\S+/g
  for (const m of s.matchAll(re)) {
    const tok = engineering ? m[0].replace(/\.+$/, '') : m[0]
    if (CJK.test(tok)) {
      if (tok.length === 1) { if (!STOP.has(tok)) add(tok); continue }
      for (let i = 0; i < tok.length - 1; i++) add(tok.slice(i, i + 2))
      if (tok.length <= 4) add(tok)
    } else if (TOKENIZER === 'ws_raw') {
      add(tok)
    } else {
      if (tok.length >= 2 && (!/^\d+$/.test(tok) || (engineering && /^\d{3,5}$/.test(tok)))) add(tok)
    }
  }
  return out
}

// ---- 解析 Markdown -------------------------------------------------------
function parseCardFile(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(text)
  if (!m) return null
  const fm = m[1]
  const lines = fm.split(/\r?\n/)
  const scalar = (key) => {
    for (const l of lines) {
      const eq = l.indexOf(':')
      if (eq <= 0 || /^\s/.test(l)) continue
      if (l.slice(0, eq).trim() === key) return l.slice(eq + 1).trim().replace(/^['"]|['"]$/g, '')
    }
    return ''
  }
  const tags = (scalar('tags') || '').replace(/^\[|\]$/g, '').split(',').map((t) => t.trim()).filter(Boolean)
  // scope：跨域收窄用（belief 卡自带 domain:code / domain:writing / user:universal）。
  // 只做结构化读取，不在检索层猜测语义；不传 scope 时完全不过滤。
  const scopeRaw = scalar('scope') || ''
  const scope = scopeRaw.replace(/^\[|\]$/g, '').split(',').map((t) => t.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)

  // 原子块：只认我们自己的字段名（见 memory-migrate-v2.mjs 的注释）
  const atoms = []
  const am = /^atoms:\r?\n([\s\S]*?)(?=^\S|$(?![\s\S]))/m.exec(fm)
  if (am) {
    let cur = null
    for (const line of am[1].split(/\r?\n/)) {
      const idM = /^ {2}- id:\s*(\S+)/.exec(line)
      if (idM) { if (cur) atoms.push(cur); cur = { id: idM[1], labels: [] }; continue }
      if (!cur) continue
      const kv = /^ {4}([a-zA-Z_]+):\s*(.*)$/.exec(line)
      if (!kv) continue
      const [, k, vRaw] = kv
      const v = vRaw.replace(/^"(.*)"$/s, '$1').replace(/\\"/g, '"')
      if (k === 'labels') cur.labels = v.replace(/^\[|\]$/g, '').split(',').map((x) => x.trim()).filter(Boolean)
      else if (k === 'active') cur.active = v !== 'false'
      else if (k === 'conf') cur.conf = Number(v) || 0
      else cur[k] = v
    }
    if (cur) atoms.push(cur)
  }
  return {
    title: scalar('title') || scalar('card'),
    kind: scalar('kind'),
    status: scalar('status') || 'pending',
    // 卡片状态字段：只做结构化读取，语义判断留给检索/展示层。
    // change_state: current|modified|transformed|discarded|historical（空 = 尚未标注）
    // replaced_by: 被哪张新卡取代（相对路径或卡号，按卡面原样保存）
    changeState: scalar('change_state'),
    replacedBy: scalar('replaced_by'),
    submittedBy: scalar('submittedBy'),
    tags,
    scope,
    atoms,
  }
}

// ---- 建库 ----------------------------------------------------------------
async function walk(dir, base = dir, acc = []) {
  for (const e of await fs.readdir(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    // .backup：备份目录不能进索引（2026-11-21 实测：备份 164 张卡后 sync 报 added=167，
    // 同一张卡在检索里出现两份）。
    if (e.isDirectory()) { if (!['.git', '.index', 'node_modules', '.backup'].includes(e.name)) await walk(p, base, acc) }
    else if (e.name.endsWith('.md')) acc.push(path.relative(base, p))
  }
  return acc
}

/**
 * 把一张卡的标题/原子/正文小节写入索引（全量 build 与增量 sync 共用）。
 * 调用方负责先清掉该卡在 cards/atoms/postings/atom_tags 里的旧行。
 */
function indexCardInto(stmts, rel, text, card, mtimeMs) {
  const { insCard, insAtom, insPost, insTag } = stmts
  const counters = { cards: 0, atoms: 0, posts: 0, cid: '' }
  // 同一张卡里被判失效的原子，正文中同文的那一句也不能再作为有效依据返回。
  // 只按「同一张卡 + 规范化后同文」绑定，不按全局文本删除：别的卡里独立事件
  // 出现同一句话仍然有效（撤回必须覆盖全部派生文本，但不能抹掉另一事件）。
  const norm = (s) => String(s || '').replace(/^\s*[-*]\s+/, '').replace(/\s+/g, ' ').trim().replace(/[。．.!！?？;；]+$/, '')
  const inactiveTexts = new Set(card.atoms.filter((a) => a.active === false && a.text).map((a) => norm(a.text)))
    const cid = crypto.createHash('sha1').update(rel).digest('hex').slice(0, 12)
    counters.cid = cid
    insCard.run(cid, rel, card.title, card.kind, card.status, mtimeMs, (card.scope || []).join(','), card.changeState || '', card.replacedBy || '')
    counters.cards++
    // 标题原子：标题是人/模型都认可的概括，单列一条保证可检索
    {
      const tid = 't-' + cid
      const len = (card.title || '').length
      if (len) {
        insAtom.run(tid, cid, card.title, 'title', 'card', card.status === 'deleted' ? 0 : 1, '', 1, len, null)
        counters.atoms++
        for (const [tok, tf] of tokenize(card.title)) { insPost.run(tok, tid, tf); counters.posts++ }
      }
    }
    for (const a of card.atoms) {
      if (!a.text) continue
      const len = a.text.length
      insAtom.run(a.id, cid, a.text, a.nature || 'fact', a.subject || 'knowledge',
        a.active === false ? 0 : 1, a.evidence || '', a.conf || 0, len, a.fact_key || null)
      counters.atoms++
      for (const [tok, tf] of tokenize(a.text)) { insPost.run(tok, a.id, tf); counters.posts++ }
      for (const t of a.labels || []) insTag.run(a.id, t)
    }
    // 正文的「答案型」小节也入库：同一张卡里再切一份段落级原子，
    // id 前缀 b- 与 frontmatter 原子区分，重排与输出时可直接引用。
    let nBodyAtom = 0
    const fallbackLines = []
    {
      const bodyRaw = text.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '')
      let inTarget = false
      let inUpdate = false
      for (const line of bodyRaw.split('\n')) {
        const h = /^#{2,3}\s+(.+)$/.exec(line.trim())
        if (h) {
          const heading = h[1].trim()
          inUpdate = /^更新记录(?:\s|$)/.test(heading)
          inTarget = inUpdate || BODY_SECTIONS.test(heading)
          if (!inUpdate && !card.atoms.length) fallbackLines.push(line)
          continue
        }
        if (!inUpdate && !card.atoms.length) fallbackLines.push(line)
        if (!inTarget) continue
        // 插件追加短行，MCP 在标题上加日期。两种格式都必须可查。
        const seg = stripLinks(line.trim())
        if (!seg || (!inUpdate && (seg.length < BODY_MIN || seg.length > BODY_MAX))) continue
        const bid = 'b-' + crypto.createHash('sha1').update(rel + '|' + seg).digest('hex').slice(0, 10)
        insAtom.run(bid, cid, seg, 'body', 'body', inactiveTexts.has(norm(seg)) ? 0 : 1, '', 0.6, seg.length, null)
        counters.atoms++
        if (!inUpdate) nBodyAtom++ // 普通卡追加更新后仍需走正文兜底
        for (const [tok, tf] of tokenize(seg)) { insPost.run(tok, bid, tf); counters.posts++ }
      }
    }
    // 兜底：没有 atoms、也没有命中答案型小节的卡（例如 wiki 概念卡的
    // 「card: 概念名 + 自由正文」格式），按空行切段落入索引，
    // 否则这类卡只有标题可检索、正文字段为空，BM25F 无从加权。
    if (!card.atoms.length && nBodyAtom === 0) {
      // 更新记录已经逐行入库，兜底分段不能重复写入同一条依据。
      const bodyRaw = fallbackLines.join('\n')
      // 整卡入库 vs 按空行切段落。
      //
      // 代码卡片（kind: code）必须整卡入库：代码没有 Markdown 小节，会落进这条兜底路径，
      // 而按空行切会把一个 function 拆成平均 11.6 个段落原子。原子级 BM25 的后果是三重的——
      // 长度归一化基准从「函数」变成「段落」、tf 不跨段累加、idf 的 N 从文档数变成原子数（差 11.6 倍）。
      // 2026-11-20 在 CodeRAG-Bench RepoEval（373 条）实测：
      //   默认（空行切段）nDCG@10 = 87.5；整卡入库（+空白分词+关覆盖率折扣）= 93.2，
      //   与论文 Table 3 的 BM25 基线 93.2 持平。整卡入库这一步单独贡献 +3.2pp（90.0 → 93.2）。
      // 卡片语料（knowledge/mistake/tool/...）不受影响：它们有 Markdown 小节，不走这条路径；
      // 实测把 MEM_BODY_WHOLE=1 强加到生产库会让 top3 从 100% 掉到 98.3%，所以只对 kind: code 生效。
      // MEM_BODY_WHOLE=1 仍保留为强制开关，供无小节结构的其他纯文本文料使用（会伤害卡片语料）。
      const wholeBody = process.env.MEM_BODY_WHOLE === '1' || card.kind === 'code'
      // 整卡入库时放宽长度上限，否则超过 BODY_MAX(400) 的函数会被整条丢掉。
      const maxLen = wholeBody ? Math.max(BODY_MAX, 200000) : BODY_MAX
      const paras = wholeBody ? [bodyRaw] : bodyRaw.split(/\n\s*\n/)
      for (const para of paras) {
        const seg = stripLinks(para.replace(/^#{1,6}\s+.*$/gm, ' ').replace(/\s+/g, ' ').trim())
        if (seg.length < BODY_MIN || seg.length > maxLen) continue
        const bid = 'p-' + crypto.createHash('sha1').update(rel + '|' + seg).digest('hex').slice(0, 10)
        insAtom.run(bid, cid, seg, 'body', 'body', inactiveTexts.has(norm(seg)) ? 0 : 1, '', 0.6, seg.length, null)
        counters.atoms++
        for (const [tok, tf] of tokenize(seg)) { insPost.run(tok, bid, tf); counters.posts++ }
      }
    }
  return counters
}

export async function build() {
  await fs.mkdir(path.dirname(DB_PATH), { recursive: true })
  const files = await walk(VAULT)
  const db = new DatabaseSync(DB_PATH)
  let result
  try {
    // 同一 WAL 事务内更新表结构、内容和元数据。失败时读者仍能用上次的索引。
    db.exec('PRAGMA journal_mode=WAL')
    db.exec('BEGIN IMMEDIATE')
    result = await rebuildTables(db, files)
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  } finally {
    db.close()
  }
  try {
    await fs.mkdir(path.dirname(STAMP_PATH), { recursive: true })
    await fs.writeFile(STAMP_PATH, String(Date.now()), 'utf8')
  } catch { /* 时间标记为辅助信息，不影响已提交的索引 */ }
  await writeSig(VAULT, await contentSignature(VAULT))
  return result
}

// BM25F 的全库分母只在索引更新时计算，检索时只读取命中卡片的长度。
function fieldAverages(db) {
  return db.prepare(`SELECT AVG(t) AS t, AVG(b) AS b FROM (
    SELECT SUM(CASE WHEN nature='title' THEN len ELSE 0 END) AS t,
           SUM(CASE WHEN nature='title' THEN 0 ELSE len END) AS b
    FROM atoms GROUP BY card_id
  )`).get()
}

function updateStatistics(db) {
  const avg = db.prepare('SELECT AVG(len) v FROM atoms').get()?.v || 1
  const put = db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)')
  put.run('avgdl', String(avg))
  put.run('field_averages', JSON.stringify(fieldAverages(db)))
  put.run('built_at', new Date().toISOString())
  return avg
}

async function rebuildTables(db, files) {
  db.exec(`
    DROP TABLE IF EXISTS atom_tags;
    DROP TABLE IF EXISTS postings;
    DROP TABLE IF EXISTS atoms;
    DROP TABLE IF EXISTS cards;
    DROP TABLE IF EXISTS meta;
    CREATE TABLE cards (id TEXT PRIMARY KEY, path TEXT, title TEXT, kind TEXT, status TEXT, mtime INTEGER, scope TEXT,
                        change_state TEXT, replaced_by TEXT);
    CREATE TABLE atoms (id TEXT PRIMARY KEY, card_id TEXT, text TEXT, nature TEXT, subject TEXT,
                        active INTEGER, evidence TEXT, conf REAL, len INTEGER, fact_key TEXT);
    CREATE TABLE postings (token TEXT, atom_id TEXT, tf INTEGER, PRIMARY KEY (token, atom_id));
    CREATE TABLE atom_tags (atom_id TEXT, tag TEXT);
    CREATE INDEX idx_postings_token ON postings(token);
    CREATE INDEX idx_atoms_card ON atoms(card_id);
  `)
  const insCard = db.prepare('INSERT OR REPLACE INTO cards (id,path,title,kind,status,mtime,scope,change_state,replaced_by) VALUES (?,?,?,?,?,?,?,?,?)')
  const insAtom = db.prepare('INSERT OR REPLACE INTO atoms VALUES (?,?,?,?,?,?,?,?,?,?)')
  const insPost = db.prepare('INSERT OR REPLACE INTO postings VALUES (?,?,?)')
  const insTag = db.prepare('INSERT OR REPLACE INTO atom_tags VALUES (?,?)')

  let nCards = 0, nAtoms = 0, nPost = 0
  const caseRecords = []
  for (const rel of files) {
    const text = await fs.readFile(path.join(VAULT, rel), 'utf8')
    const card = parseCardFile(text)
    if (!card) continue
    const st = await fs.stat(path.join(VAULT, rel))
    const c = indexCardInto({ insCard, insAtom, insPost, insTag }, rel, text, card, st.mtimeMs)
    nCards += c.cards; nAtoms += c.atoms; nPost += c.posts
    if (casesEnabled() && text.includes('kb2_case')) caseRecords.push({ rel, cid: c.cid, text, card })
  }
  db.exec('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT)')
  const avg = updateStatistics(db)
  // 写入设置：这份索引是「用哪套 tokenizer / 哪个向量空间」建出来的。空库/首次建库
  // 一定会走到这里，因此不存在「没有登记就查询」的正常路径。
  db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run('write_settings', JSON.stringify(writeSettings()))
  if (casesEnabled()) {
    const cp = writeCaseProjection(db, caseRecords)
    return { nCards, nAtoms, nPost, avg, nCases: cp.nEvents }
  }
  try { dropCaseTables(db) } catch { /* 旧库没有案例表 */ }
  return { nCards, nAtoms, nPost, avg }
}

/**
 * 增量同步：只处理「新增 / 修改 / 删除」的卡，不动其余。
 *
 * 为什么需要（2026-11-20 全量 debug 实测）：
 *   原实现只有 build()，每次同步都 fs.rm 删库重建，处理全部卡片。
 *   504 卡时耗时约 1 秒，但实测「近 1 小时变更」通常只有 10 张（2%），
 *   日常同步做 98% 的无用功；卡数涨到 3000 张时全量重建会到秒级数倍。
 *   且 fs.rm 到 CREATE TABLE 之间索引文件不存在，窗口内查询直接失败
 *   （unable to open database file），WAL 也保护不了「文件被删」。
 *
 * 做法：
 *   1. 扫磁盘得到 { rel: mtimeMs }
 *   2. 读索引 cards 表得到 { rel: mtime }
 *   3. 差值 = 新增 + mtime 变化 + 磁盘已删
 *   4. 对每个变化卡：先删它在 atoms/postings/atom_tags/cards 的旧行，再重新入库
 *   5. 索引变化时在同一事务内重算统计量，更新缓存版本
 *
 * @param {{force?:boolean, dryRun?:boolean}} opts
 * @returns {Promise<{added:number,updated:number,deleted:number,skipped:number,nCards:number,nAtoms:number,nPost:number,avg:number,ms:number}>}
 */
export async function sync({ force = false, dryRun = false } = {}) {
  const t0 = Date.now()
  const stat = { added: 0, updated: 0, deleted: 0, skipped: 0, nCards: 0, nAtoms: 0, nPost: 0, avg: 1, ms: 0 }

  // 索引不存在 → 退回全量构建
  if (!fsSyncExists(DB_PATH)) {
    const r = await build()
    return { ...stat, added: r.nCards, nCards: r.nCards, nAtoms: r.nAtoms, nPost: r.nPost, avg: r.avg, ms: Date.now() - t0, fullBuild: true }
  }

  const files = await walk(VAULT)
  const disk = new Map()
  for (const rel of files) {
    disk.set(rel, (await fs.stat(path.join(VAULT, rel))).mtimeMs)
  }

  const db = new DatabaseSync(DB_PATH)
  db.exec('PRAGMA journal_mode=WAL')
  // 2026-11-21：schema 可能由更早的代码建出来（例如同一台机器上还留着旧版脚本，
  // 两份实现交替写同一个库）。缺列时 INSERT 会抛 "table cards has no column named scope"，
  // 直接崩掉整个定时同步。这里先校验一次，不匹配就退回全量重建，而不是失败。
  try {
    const cols = new Set(db.prepare('PRAGMA table_info(cards)').all().map((r) => r.name))
    const need = ['id', 'path', 'title', 'kind', 'status', 'mtime', 'scope', 'change_state', 'replaced_by']
    const miss = need.filter((c) => !cols.has(c))
    if (miss.length) {
      db.close()
      console.log(`[sync] schema 与当前代码不匹配（cards 缺列：${miss.join(', ')}），改为全量重建`)
      const r = await build()
      return { ...stat, added: r.nCards, nCards: r.nCards, nAtoms: r.nAtoms, nPost: r.nPost, avg: r.avg, ms: Date.now() - t0, fullBuild: true, rebuiltReason: `schema-missing-columns: ${miss.join(',')}` }
    }

    // 写入设置校验（2026-11-21）：列结构对不代表索引语义对。
    // 改了 MEM_TOKENIZER 后 cards 表一列不缺，但 postings 的 token 已经全部失效，
    // 旧代码会安静地继续用这份索引检索。这里把差异报出来并全量重建。
    db.exec('CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT)')
    const desired = writeSettings()
    const stored = readWriteSettings(db)
    if (stored) {
      const diff = diffWriteSettings(stored, desired)
      if (diff.length) {
        db.close()
        console.log(`[sync] 写入设置与索引不一致（${diff.join('；')}）→ 索引必须重建`)
        const r = await build()
        return { ...stat, added: r.nCards, nCards: r.nCards, nAtoms: r.nAtoms, nPost: r.nPost, avg: r.avg, ms: Date.now() - t0, fullBuild: true, rebuiltReason: `write-settings: ${diff.join('；')}` }
      }
    } else {
      // 老库没有登记（这份校验是后加的，无从回溯历史设置）。以当前代码设置为准
      // 登记一次，之后任何变更都会被下次比对发现。此处不重建：列结构已通过上面的校验，
      // 而 tokenizer 的历史一致性无法验证——登记是能做到的最诚实的处理。
      db.prepare('INSERT OR REPLACE INTO meta VALUES (?,?)').run('write_settings', JSON.stringify(desired))
      console.log('[sync] 索引缺少写入设置登记，已按当前代码设置回填（历史设置无法回溯）')
    }
  } catch (error) {
    if (db.isOpen !== false) db.close()
    throw error
  }
  if (casesEnabled()) {
    const hasTable = db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name='case_events'").get()?.c > 0
    if (!hasTable) {
      db.close()
      const r = await build()
      return { ...stat, added: r.nCards, nCards: r.nCards, nAtoms: r.nAtoms, nPost: r.nPost, avg: r.avg, ms: Date.now() - t0, fullBuild: true, rebuiltReason: 'case-tables-missing' }
    }
  }
  const indexed = new Map()
  for (const r of db.prepare('SELECT path, mtime FROM cards').all()) indexed.set(r.path, Number(r.mtime) || 0)

  const toAdd = []
  const toDelete = []
  for (const [rel, mtime] of disk) {
    const old = indexed.get(rel)
    if (old === undefined) toAdd.push([rel, mtime])
    else if (force || old !== mtime) toAdd.push([rel, mtime])
    else stat.skipped++
  }
  for (const rel of indexed.keys()) if (!disk.has(rel)) toDelete.push(rel)

  if (!toAdd.length && !toDelete.length) {
    const avg = Number(db.prepare("SELECT v FROM meta WHERE k='avgdl'").get()?.v) || 1
    const nCards = indexed.size
    const nAtoms = db.prepare('SELECT COUNT(*) c FROM atoms').get()?.c || 0
    const nPost = db.prepare('SELECT COUNT(*) c FROM postings').get()?.c || 0
    db.close()
    // 无变化：索引没动，但签名可能还没写过（老索引 / 首次运行）。
    // 不补写的话检索侧会一直判 stale → 每 60 秒白拉一次 sync，且一直提示「索引落后」。
    if (!(await readSig(VAULT))) await writeSig(VAULT, await contentSignature(VAULT))
    return { ...stat, nCards, nAtoms, nPost, avg, ms: Date.now() - t0 }
  }

  if (dryRun) {
    db.close()
    return { ...stat, added: toAdd.length, deleted: toDelete.length, ms: Date.now() - t0, dryRun: true }
  }

  const cidOf = (rel) => crypto.createHash('sha1').update(rel).digest('hex').slice(0, 12)
  // 案例投影随卡片变更增量刷新：读「旧案例卡 + 本次增改卡 − 删卡」。
  let caseRecords = null
  if (casesEnabled()) {
    let prevPaths = []
    try { prevPaths = db.prepare('SELECT DISTINCT path FROM case_events').all().map((r) => r.path) } catch {}
    const paths = new Set([...prevPaths, ...toAdd.map(([rel]) => rel)])
    for (const rel of toDelete) paths.delete(rel)
    caseRecords = []
    for (const rel of paths) {
      if (!disk.has(rel)) continue
      const text = await fs.readFile(path.join(VAULT, rel), 'utf8')
      if (!text.includes('kb2_case')) continue
      const card = parseCardFile(text)
      if (!card) continue
      caseRecords.push({ rel, cid: cidOf(rel), text, card })
    }
  }

  const insCard = db.prepare('INSERT OR REPLACE INTO cards (id,path,title,kind,status,mtime,scope,change_state,replaced_by) VALUES (?,?,?,?,?,?,?,?,?)')
  const insAtom = db.prepare('INSERT OR REPLACE INTO atoms VALUES (?,?,?,?,?,?,?,?,?,?)')
  const insPost = db.prepare('INSERT OR REPLACE INTO postings VALUES (?,?,?)')
  const insTag = db.prepare('INSERT OR REPLACE INTO atom_tags VALUES (?,?)')
  const stmts = { insCard, insAtom, insPost, insTag }
  // 删一张卡的全部索引行
  const delPosts = db.prepare('DELETE FROM postings WHERE atom_id IN (SELECT id FROM atoms WHERE card_id=?)')
  const delTags = db.prepare('DELETE FROM atom_tags WHERE atom_id IN (SELECT id FROM atoms WHERE card_id=?)')
  const delAtoms = db.prepare('DELETE FROM atoms WHERE card_id=?')
  const delCard = db.prepare('DELETE FROM cards WHERE id=?')

  let nAtoms = 0, nPost = 0
  let avg
  db.exec('BEGIN')
  try {
    for (const [rel, mtime] of toAdd) {
      const cid = cidOf(rel)
      delPosts.run(cid); delTags.run(cid); delAtoms.run(cid); delCard.run(cid)
      const text = await fs.readFile(path.join(VAULT, rel), 'utf8')
      const card = parseCardFile(text)
      if (!card) continue
      const c = indexCardInto(stmts, rel, text, card, mtime)
      nAtoms += c.atoms; nPost += c.posts
      if (indexed.has(rel)) stat.updated++; else stat.added++
    }
    for (const rel of toDelete) {
      const cid = cidOf(rel)
      delPosts.run(cid); delTags.run(cid); delAtoms.run(cid); delCard.run(cid)
      stat.deleted++
    }
    avg = updateStatistics(db)
    if (casesEnabled()) {
      ensureCaseTables(db)
      writeCaseProjection(db, caseRecords || [])
    }
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    db.close()
    throw error
  }

  const nCards = db.prepare('SELECT COUNT(*) c FROM cards').get()?.c || 0
  const totalAtoms = db.prepare('SELECT COUNT(*) c FROM atoms').get()?.c || 0
  const totalPost = db.prepare('SELECT COUNT(*) c FROM postings').get()?.c || 0
  db.close()

  try {
    await fs.mkdir(path.dirname(STAMP_PATH), { recursive: true })
    await fs.writeFile(STAMP_PATH, String(Date.now()), 'utf8')
  } catch { /* 标记写失败不影响索引本身 */ }

  // 内容签名：本次真的动了索引（增/改/删）才重算，无变化就沿用旧签名。
  // 无变化时签名不可能变，重算等于每次同步白遍历一遍全库。
  const hadChanges = Boolean(stat.added || stat.updated || stat.deleted)
  if (hadChanges || !(await readSig(VAULT))) await writeSig(VAULT, await contentSignature(VAULT))

  return { ...stat, nCards, nAtoms: totalAtoms, nPost: totalPost, avg, ms: Date.now() - t0 }
}

// ---- 查询 ----------------------------------------------------------------
export function openIndex() {
  const db = new DatabaseSync(DB_PATH, { readOnly: true })
  const avgdl = Number(db.prepare("SELECT v FROM meta WHERE k='avgdl'").get()?.v) || 1
  const N = db.prepare('SELECT COUNT(*) c FROM atoms').get()?.c || 0
  return { db, avgdl, N }
}

/**
 * 卡片总数——供调用方按「库的规模」决定候选深度（自适应候选池，第 19 轮）。
 * 默认含归档卡（status: deleted）：它们不进检索结果，但占语料规模，规模估计用全量更稳。
 */
export function countCards({ includeDeleted = true } = {}) {
  const db = new DatabaseSync(DB_PATH, { readOnly: true })
  try {
    const sql = includeDeleted
      ? 'SELECT COUNT(*) c FROM cards'
      : "SELECT COUNT(*) c FROM cards WHERE COALESCE(status,'') != 'deleted'"
    return db.prepare(sql).get()?.c || 0
  } finally { db.close() }
}

// 仅展开最终返回的卡片。json_each 对空列表同样有效，也不受 SQL 参数个数限制。
function cardMetadata(db, ids) {
  const rows = db.prepare('SELECT id, path, title, kind, change_state, replaced_by FROM cards WHERE id IN (SELECT value FROM json_each(?))')
    .all(JSON.stringify(ids))
  return new Map(rows.map((row) => [row.id, row]))
}

// 卡片被历史化/放弃（非当前依据）时，默认不参与检索召回；查历史用 includeDeleted: true。
// modified/transformed 仍可能部分有效，照常召回，由展示层标注状态提示核对适用范围。
const RETIRED_STATES_SQL = "('historical','discarded')"

export function query(q, { limit = 10, minScore = 0, includeDeleted = false, activeOnly = !includeDeleted, titleW = TITLE_W, k1 = K1, b = B, titlePrior = TITLE_PRIOR, scope = null, allowedCards = null } = {}) {
  const { db, avgdl, N } = openIndex()
  const terms = [...tokenize(q).keys()]
  if (!terms.length) { db.close(); return { ranked: [], stats: { terms: 0 } } }
  const ph = terms.map(() => '?').join(',')
  const { clause: scopeClause, args: scopeArgs } = scopeFilter(db, scope)
  const allowed = allowedCards === null || allowedCards === undefined ? null : [...allowedCards].map(String)
  if (allowed && !allowed.length) {
    db.close()
    return { ranked: [], stats: { terms: terms.length, candidateAtoms: 0, N } }
  }
  const allowedClause = allowed ? ' AND a.card_id IN (SELECT value FROM json_each(?))' : ''
  const rows = db.prepare(`
    SELECT p.token, p.tf, p.atom_id, a.card_id, a.text, a.len, a.nature
    FROM postings p JOIN atoms a ON a.id = p.atom_id
      LEFT JOIN cards c ON c.id = a.card_id
    WHERE p.token IN (${ph}) ${activeOnly ? 'AND a.active = 1' : ''}
      ${includeDeleted ? '' : "AND COALESCE(c.status,'') != 'deleted' AND COALESCE(c.change_state,'') NOT IN " + RETIRED_STATES_SQL}${scopeClause}${allowedClause}
  `).all(...terms, ...scopeArgs, ...(allowed ? [JSON.stringify(allowed)] : []))
  const df = db.prepare(`SELECT token, COUNT(DISTINCT atom_id) df FROM postings WHERE token IN (${ph}) GROUP BY token`).all(...terms)
  const dfMap = new Map(df.map((r) => [r.token, r.df]))
  const idf = (t) => Math.log((N - (dfMap.get(t) || 0) + 0.5) / ((dfMap.get(t) || 0) + 0.5) + 1)

  const perAtom = new Map()
  if (BM25F) {
    // 分字段打分：先按 (token, 卡) 聚合 title/正文的加权 tf，再统一进饱和函数
    const lens = new Map()
    const ids = [...new Set(rows.map(r => r.card_id))]
    for (const x of db.prepare(`SELECT card_id, nature, SUM(len) s FROM atoms
      WHERE card_id IN (SELECT value FROM json_each(?)) GROUP BY card_id, nature`).all(JSON.stringify(ids))) {
      const cur = lens.get(x.card_id) || { t: 0, b: 0 }
      if (x.nature === 'title') cur.t += x.s
      else cur.b += x.s
      lens.set(x.card_id, cur)
    }
    const saved = db.prepare("SELECT v FROM meta WHERE k='field_averages'").get()?.v
    const averages = saved ? JSON.parse(saved) : fieldAverages(db)
    const avgT = averages.t || 1
    const avgB = averages.b || 1
    const perCardTok = new Map()
    const evidence = new Map()
    for (const r of rows) {
      // 每个 (atom, token) 只有一行。按命中词的 idf 之和挑证据，避免先遍历到的泛词盖过错误码。
      const atom = evidence.get(r.atom_id) || { row: r, weight: 0 }
      atom.weight += idf(r.token)
      evidence.set(r.atom_id, atom)
      const key = r.card_id + '|' + r.token
      const cur = perCardTok.get(key) || { cardId: r.card_id, token: r.token, tt: 0, tb: 0 }
      if (r.nature === 'title') cur.tt += r.tf
      else cur.tb += r.tf
      perCardTok.set(key, cur)
    }
    for (const cur of perCardTok.values()) {
      const L = lens.get(cur.cardId) || { t: 0, b: 0 }
      const tfw = BM25F_W_TITLE * cur.tt / (1 - b + b * (L.t || 1) / avgT)
        + BM25F_W_BODY * cur.tb / (1 - b + b * (L.b || 1) / avgB)
      if (tfw <= 0) continue
      const w = idf(cur.token) * (tfw * (k1 + 1)) / (tfw + k1)
      const prev = perAtom.get(cur.cardId) || { cardId: cur.cardId, score: 0, hits: 0 }
      prev.score += w
      prev.hits += 1
      perAtom.set(cur.cardId, prev)
    }
    const best = new Map()
    for (const { row, weight } of evidence.values()) {
      const card = perAtom.get(row.card_id)
      if (!card) continue
      // 只在确实没有正文命中时展示标题。证据选择不改变卡片排序。
      const priority = row.nature === 'title' ? 0 : weight
      if (priority <= (best.get(row.card_id) ?? -1)) continue
      best.set(row.card_id, priority)
      Object.assign(card, { atomId: row.atom_id, text: row.text, nature: row.nature })
    }
  }
  for (const r of rows) {
    if (BM25F) break
    let w = idf(r.token) * (r.tf * (k1 + 1)) / (r.tf + k1 * (1 - b + b * r.len / avgdl))
    if (r.nature === 'title') w *= titleW   // 标题加权：概念名查询需要高、描述性查询需要低（实测见 docs）
    const cur = perAtom.get(r.atom_id) || { atomId: r.atom_id, cardId: r.card_id, text: r.text, nature: r.nature, score: 0, hits: 0 }
    cur.score += w
    cur.hits += 1
    perAtom.set(r.atom_id, cur)
  }
  // 卡级聚合：同一张卡取最高分原子
  // 覆盖率：命中多少个查询词 / 查询词总数。不惩罚会让「命中一个泛词」的卡虚高。
  const cover = (hits) => (COVER_POW > 0 ? Math.pow(hits / Math.max(terms.length, 1), COVER_POW) : 1)
  for (const a of perAtom.values()) a.score *= cover(a.hits)
  // 标题覆盖率：这张卡的标题原子命中了多少个不同的查询词
  const titleTok = new Map()
  for (const r of rows) {
    if (r.nature !== 'title') continue
    let set = titleTok.get(r.card_id)
    if (!set) { set = new Set(); titleTok.set(r.card_id, set) }
    set.add(r.token)
  }
  const perCard = new Map()
  for (const a of perAtom.values()) {
    const prev = perCard.get(a.cardId)
    if (!prev || a.score > prev.score) perCard.set(a.cardId, { ...a, atomCount: (prev?.atomCount || 0) + 1 })
  }
  if (titlePrior > 0) {
    for (const c of perCard.values()) {
      const cov = (titleTok.get(c.cardId)?.size || 0) / Math.max(1, terms.length)
      if (cov > 0) c.score *= 1 + titlePrior * cov
    }
  }
  // 标题路：按标题原子命中的查询词覆盖率排序，与 BM25 名次做 RRF（名次融合，不用系数乘法）
  if (TITLE_ROUTE_W > 0) {
    const bmOrder = [...perCard.values()].sort((a, b) => b.score - a.score)
    const bmIdx = new Map(bmOrder.map((c, i) => [c.cardId, i]))
    const titleOrder = [...titleTok.entries()]
      .map(([cid, set]) => ({ cid, cov: set.size / Math.max(1, terms.length) }))
      .filter((x) => x.cov >= TITLE_ROUTE_MIN_COV)
      .sort((a, b) => b.cov - a.cov)
    const titleIdx = new Map(titleOrder.map((x, i) => [x.cid, i]))
    for (const c of perCard.values()) {
      const bi = bmIdx.get(c.cardId) ?? 999
      const ti = titleIdx.get(c.cardId)
      c.rrf = 1 / (60 + bi + 1) + (ti === undefined ? 0 : TITLE_ROUTE_W / (60 + ti + 1))
    }
  }
  const top = [...perCard.values()]
    .filter((c) => c.score >= minScore)
    .sort((a, b) => (TITLE_ROUTE_W > 0 ? (b.rrf ?? 0) - (a.rrf ?? 0) : b.score - a.score))
    .slice(0, limit)
  const meta = cardMetadata(db, top.map((c) => c.cardId))
  const ranked = top
    .map((c) => ({
      ...c,
      path: meta.get(c.cardId)?.path || '',
      title: meta.get(c.cardId)?.title || '',
      kind: meta.get(c.cardId)?.kind || '',
      change_state: meta.get(c.cardId)?.change_state || '',
      replaced_by: meta.get(c.cardId)?.replaced_by || '',
    }))
  db.close()
  return { ranked, stats: { terms: terms.length, candidateAtoms: perAtom.size, N } }
}

// ---- CLI -----------------------------------------------------------------
async function main() {
  const argv = process.argv.slice(2)
  const get = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d }
  if (argv.includes('--build')) {
    const r = await build()
    console.log(`索引已建：${r.nCards} 卡 / ${r.nAtoms} 原子 / ${r.nPost} 倒排项，avgdl=${r.avg.toFixed(1)}`)
    console.log(`位置：${DB_PATH}（可随时删除重建）`)
    return
  }
  if (argv.includes('--query')) {
    const q = get('query', '')
    const limit = Number(get('limit', 5))
    const { ranked, stats } = query(q, { limit })
    console.log(`查询「${q}」 切词 ${stats.terms} 个，候选原子 ${stats.candidateAtoms}/${stats.N}`)
    ranked.forEach((r, i) => console.log(`  ${i + 1}. [${r.score.toFixed(2)}] ${r.title.slice(0, 40)}\n     原子：${r.text.slice(0, 60)}`))
    if (!ranked.length) console.log('  无命中')
    return
  }
  if (argv.includes('--stats')) {
    const { db, N, avgdl } = openIndex()
    const c = db.prepare('SELECT COUNT(*) c FROM cards').get().c
    const p = db.prepare('SELECT COUNT(*) c FROM postings').get().c
    console.log(`卡 ${c} / 原子 ${N} / 倒排项 ${p} / avgdl ${avgdl.toFixed(1)}`)
    db.close()
    return
  }
  console.log('用法：--build | --query "..." [--limit 5] | --stats')
}

if (import.meta.url === `file://${process.argv[1]}`) main().catch((e) => { console.error(e); process.exit(1) })


// ---- 向量层（可选，存在才用） --------------------------------------------
// 向量缓存：memory-server 是长驻进程，每次查询都重读 20+MB 文件是纯浪费。
// 用 (json 路径 + f32 的 mtime/size) 做键，重建索引后自动失效。
let _vecCache = null
let _vecKey = null

export function loadVectors() {
  const dir = resolveIndexDir(VAULT)
  try {
    const jp = path.join(dir, 'vectors.json')
    const fp = path.join(dir, 'vectors.f32')
    const st = statSync(fp)
    const key = `${jp}:${st.mtimeMs}:${st.size}`
    if (_vecCache && _vecKey === key) return _vecCache
    const meta = JSON.parse(readFileSync(jp, 'utf8'))
    const buf = readFileSync(fp)
    const f32 = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
    const out = { f32, dim: meta.dim, n: meta.count, ids: meta.ids, model: meta.model }
    _vecCache = out
    _vecKey = key
    return out
  } catch { return null }
}

/** 余弦 top-k（向量已 normalize，点积即余弦） */
export function vectorTopK(qvec, v, k = 100, allowed = null) {
  const { f32, dim, n, ids } = v
  const scored = []
  for (let i = 0; i < n; i++) {
    if (allowed && !allowed.has(ids[i])) continue
    let s = 0
    const off = i * dim
    for (let d = 0; d < dim; d++) s += qvec[d] * f32[off + d]
    scored.push([s, i])
  }
  scored.sort((a, b) => b[0] - a[0])
  return scored.slice(0, k).map(([score, i]) => ({ atomId: ids[i], score }))
}

/** Reciprocal Rank Fusion：多路检索结果按名次融合，不需要分数可比 */
export function rrf(lists, k = 60) {
  const acc = new Map()
  for (const list of lists) {
    list.forEach((item, i) => {
      const key = item.atomId || item.cardId
      const cur = acc.get(key) || { key, score: 0, item }
      cur.score += 1 / (k + i + 1)
      acc.set(key, cur)
    })
  }
  return [...acc.values()].sort((a, b) => b.score - a.score)
}


/**
 * 混合检索：BM25 卡级序列 + 向量原子级序列 → RRF → 卡级结果
 * qvec 由调用方提供（embedding 模型不塞进本文件，保持零依赖可单独运行）
 */
/**
 * 查询类型路由：技术型查询（含英文标识/版本号/错误码/命令语）里 BM25 的精确命中更可信；
 * 纯中文口语描述里语义向量更可信。用权重而不是二选一，避免任一路彻底失效时结果塌掉。
 */
export function classifyQuery(q) {
  const tech = /[A-Za-z][A-Za-z0-9_.-]{2,}|\d+\.\d+|\b[0-9]{3,4}\b|错误|报错|命令|端口|路径|配置项/.test(q)
  return tech ? 'tech' : 'semantic'
}

export function hybridQuery(q, { limit = 5, qvec = null, k = 60, weights = null, titleW = TITLE_W, k1 = K1, b = B, includeDeleted = false, bm25Query = null, scope = null, allowedCards = null } = {}) {
  // bm25Query：抽取式改写只作用在词法这一路，向量路仍用原 query。
  // 理由：改写会引入原句没有的词，拿它去算 embedding 等于让改写污染语义检索；
  // 而 BM25 本来就是词面匹配，别名扩展（k8s → kubernetes）正是它需要的。
  const bm = query(bm25Query || q, { limit: 200, includeDeleted, titleW, k1, b, scope, allowedCards })
  const lists = [bm.ranked.map((h) => ({ cardId: h.cardId }))]
  // 记录每张卡命中的原子，供输出层展示「为什么匹配」。
  const hitsByCard = new Map()
  const noteHit = (cid, aid) => {
    if (!cid || !aid) return
    const set = hitsByCard.get(cid) || new Set()
    set.add(aid)
    hitsByCard.set(cid, set)
  }
  for (const h of bm.ranked) noteHit(h.cardId, h.atomId)
  if (qvec) {
    const v = loadVectors()
    if (v) {
      // 先排除已删、失效、过期及范围外的原子，避免它们耗尽前 200 个名额。
      const db = new DatabaseSync(DB_PATH, { readOnly: true })
      const { clause, args } = scopeFilter(db, scope)
      const allowed = allowedCards === null || allowedCards === undefined ? null : [...allowedCards].map(String)
      const allowedClause = allowed ? ' AND a.card_id IN (SELECT value FROM json_each(?))' : ''
      const rows = db.prepare(`
        SELECT a.id, a.card_id FROM atoms a JOIN cards c ON c.id = a.card_id
        WHERE 1=1 ${includeDeleted ? '' : "AND a.active = 1 AND COALESCE(c.status,'') != 'deleted' AND COALESCE(c.change_state,'') NOT IN " + RETIRED_STATES_SQL}${clause}${allowedClause}
      `).all(...args, ...(allowed ? [JSON.stringify(allowed)] : []))
      db.close()
      const atomCard = new Map(rows.map((r) => [r.id, r.card_id]))
      const hits = vectorTopK(qvec, v, 200, atomCard)
      const seen = new Set()
      const seq = []
      for (const h of hits) {
        const cid = atomCard.get(h.atomId)
        if (cid && !seen.has(cid)) { seen.add(cid); seq.push({ cardId: cid }); noteHit(cid, h.atomId) }
      }
      lists.push(seq)
    }
  }
  // 实测否定了「按查询类型加权」：tech 1.0/0.6、semantic 0.6/1.0 在 17 条评测上
  // recall@5 从 7/17 掉到 6/17（2026-11-02）。保持等权，除非以后有更大样本支持。
  const kind = classifyQuery(q)
  const w = weights || [1.0, 1.0]
  const acc = new Map()
  lists.forEach((list, wi) => {
    const weight = w[wi] ?? 1
    list.forEach((item, i) => {
      const cur = acc.get(item.cardId) || { cardId: item.cardId, score: 0 }
      cur.score += weight / (k + i + 1)
      acc.set(item.cardId, cur)
    })
  })
  const top = [...acc.values()].sort((a, b) => b.score - a.score).slice(0, limit)
  const db = new DatabaseSync(DB_PATH, { readOnly: true })
  const ids = top.map((t) => t.cardId)
  const info = cardMetadata(db, ids)
  // 2026-11-21 修两件事：
  // 1) hitAtoms 原来查 `WHERE nature != 'title'`，标题命中时为空，展示层只能退回 h.text
  //    （=该卡第一个非标题原子），给出的「依据」与查询无关。现在 atomInfo 含 title，
  //    让展示层能区分「仅标题匹配」与「内容真命中」。
  // 2) atomText 必须继续排除 title：它给的是「卡内代表内容」，若取到标题就等于
  //    什么都没说，会让「仅标题匹配」的提示退化成标题复读。
  const allAtomRows = db.prepare(`
    SELECT id, card_id, text, nature, fact_key FROM atoms
    WHERE card_id IN (SELECT value FROM json_each(?)) ${includeDeleted ? '' : 'AND active = 1'}
    ORDER BY rowid
  `).all(JSON.stringify(ids))
  const atomText = new Map(allAtomRows.filter((r) => r.nature !== 'title').map((r) => [r.card_id, r.text]))
  const atomInfo = new Map(allAtomRows.map((r) => [r.id, { text: r.text, nature: r.nature }]))
  // 2026-11-21：把「一张卡的全部实质原子」也取出来。
  // 为什么需要：只返回命中那 1 条时，读者拿到的是一批互不相关的碎片
  // （五张卡各一条），无法据此形成判断。而同一张卡的原子本就来自同一次经历，
  // 按 nature 排好就是一条判断链：boundary（坑/约束）→ fact（前提/机制）
  // → state（现状）→ plan（下一步）。这是「让材料可推理」而不是「服务端替读者推理」。
  const CLAIM_ORDER = { boundary: 1, fact: 2, state: 3, plan: 4, preference: 5, body: 6 }
  const cardAtoms = new Map()
  for (const r of allAtomRows) {
    if (r.nature === 'title') continue
    if (!cardAtoms.has(r.card_id)) cardAtoms.set(r.card_id, [])
    cardAtoms.get(r.card_id).push({ text: r.text, nature: r.nature, fact_key: r.fact_key || null })
  }
  for (const list of cardAtoms.values()) {
    list.sort((a, b) => (CLAIM_ORDER[a.nature] || 9) - (CLAIM_ORDER[b.nature] || 9))
  }
  db.close()
  return {
    mode: qvec ? `hybrid(rrf,${kind})` : 'bm25',
    ranked: top.map((t) => ({
      ...(info.get(t.cardId) || {}),
      cardId: t.cardId,
      score: t.score,
      text: atomText.get(t.cardId) || '',
      hitAtoms: [...(hitsByCard.get(t.cardId) || [])].map((id) => atomInfo.get(id)).filter(Boolean).slice(0, 5),
      // 该卡的完整判断集（已按 boundary→fact→state→plan 排序），供展示层组装「依据」段
      cardAtoms: (cardAtoms.get(t.cardId) || []).slice(0, 8),
    })),
  }
}
