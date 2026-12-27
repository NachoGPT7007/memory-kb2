#!/usr/bin/env node
/**
 * memory-server.mjs — 记忆库混合检索的 MCP 服务
 *
 * 链路：BM25（SQLite 倒排）+ 语义向量（通义千问 API）→ RRF 融合 →（默认）qwen3.7-text-rerank 批量精排
 *
 * 2026-11-04 起的改动：向量化与重排默认走阿里云百炼 API（见 embed-api.mjs），本地 ONNX 下线。
 *   - 启动不再加载 613MB embedding + 1.16GB reranker，内存归零
 *   - API 失败时才懒加载本地模型兜底；本地也失败则退回 BM25-only
 *   - 每次检索的成本（实测）：query 24 token + 重排 621 token ≈ ¥0.0003
 *
 * 质量基线（50 条评测集，本地 Qwen3-Emb 0.6B，2026-11-02）：RRF + 向量 @1 44% / @5 68% / @8 80%；
 * 开启重排 62% / 78% / 84%。换 API 后的对照见 docs/memory-系统维护.md 的评测记录。
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'
import { DatabaseSync } from 'node:sqlite'
import { promises as fsp, readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import crypto from 'node:crypto'
import * as api from './embed-api.mjs'
import { resolveVault, resolveDbPath } from './paths.mjs'
import { WEAK_COS } from './constants.mjs'
import { visibility, retired, RETIRED_STATES_SQL } from './validity.mjs'
import { contentSignature, sigEquals, readSig } from './freshness.mjs'
import { scopeFilter } from './scope.mjs'
import { findSlotConflicts } from './slot-conflict.mjs'
import { validateRequest } from './case-codec.mjs'
import { loadCaseEvents } from './case-index.mjs'
import { answerCases } from './case-retrieval.mjs'
import { loadTrustedProbes } from './case-probe.mjs'
import { runStandaloneCapture } from './capture/capture-run.js'
import { captureStructuredCase, captureArgsMode } from './capture/case-capture.js'

const PACKAGE = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

// 工程排障案例对照默认关闭。关闭时工具列表与原版完全一致；开启才注册 memory_cases。
const CASES_ON = process.env.MEM_CASES === '1'
const CASE_REQUEST_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    symptom: { type: 'string', minLength: 1, maxLength: 320 },
    component: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,63}$' },
    scope: { type: 'array', minItems: 1, maxItems: 8, uniqueItems: true, items: { type: 'string', pattern: '^[a-z0-9_-]+:[a-z0-9._-]+$' } },
    observed: {
      type: 'object', maxProperties: 16,
      propertyNames: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,63}$' },
      additionalProperties: { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,95}$' },
    },
    budget: { type: 'integer', minimum: 1, maximum: 5 },
  },
  required: ['symptom', 'component', 'scope', 'observed', 'budget'],
}
function caseError(code, message) {
  return { isError: true, content: [{ type: 'text', text: JSON.stringify({ error: { code, message } }) }] }
}

// ---- 抽取式改写（别名扩展，确定性，零生成）--------------------------------
// 只作用于词法路：hybridQuery 的 bm25Query 参数把改写限制在 BM25，向量路仍用原 query
// （改写引入的词不该污染 embedding）。别名表是独立数据文件，可人工维护。
// 默认关：2026-11-20 实测 PrecisionMemBench 76 条断言只多通过 1 条（13.2%→14.5%），
// 落在 ±2 条噪声带内；工程库 59 条不变。收益过小，因此保留 MEM_ALIAS=1 开关而不默认启用。
const ALIAS_ON = process.env.MEM_ALIAS === '1'
const ALIAS_FILE = process.env.MEM_ALIAS_FILE || new URL('./alias-table.json', import.meta.url).pathname
let aliasTable = null
function loadAliasTable() {
  if (aliasTable !== null) return aliasTable
  try {
    const raw = JSON.parse(readFileSync(ALIAS_FILE, 'utf8'))
    aliasTable = (raw.entries || [])
      .flatMap((e) => (e.aliases || []).map((a) => ({ alias: String(a).trim(), canonical: String(e.canonical || '').trim() })))
      .filter((x) => x.alias && x.canonical)
  } catch { aliasTable = [] }
  return aliasTable
}
const aliasHit = (q, w) => {
  if (/^[A-Za-z0-9 ._-]+$/.test(w)) {
    const esc = w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    return new RegExp(`(^|[^A-Za-z0-9])${esc}([^A-Za-z0-9]|$)`, 'i').test(q)
  }
  return q.includes(w)
}
function expandAliases(q) {
  if (!ALIAS_ON) return q
  const add = []
  for (const { alias, canonical } of loadAliasTable()) if (aliasHit(q, alias)) add.push(canonical)
  return add.length ? `${q} ${[...new Set(add)].join(' ')}` : q
}

// vault 解析统一走 src/paths.mjs（2026-11-20 收敛为单一真源）。
// 解析顺序：显式 MEM_VAULT → $DSH_HOME/memory-vault → ~/.memory-vault。
// 历史教训：本文件曾与 src/index.mjs、vendor/embed/sync-index.mjs 各自维护一份默认值，
// 三者不一致导致索引重建与读取指向不同的库，且不报错。
const VAULT = resolveVault()
const DB = resolveDbPath(VAULT)
const CACHE = process.env.HF_CACHE || path.join(os.homedir(), '.cache', 'memory-kb2')
// 2026-11-05 评测：重排候选 10/20/50 的 @1 是 80/82/84、@8 是 86/90/94，单调正向且延迟几乎不涨。
// 默认取 20（@8 90%），deep 档取 50（@8 94%，成本约 2.5 倍）。
// 候选池大小是 profile 级参数（实测，2026-11-13）：
//   聊天域 pool 20→80 + rerank 开启：evidence 命中 52.5%→65%，覆盖 0.404→0.588
//   工程域 pool 20 已足够（top1 92%），不需要扩大
//
// 第 19 轮：候选池改为「按库规模自适应」，不再写死 20。
//   依据 1（矩阵实测，M02 40 题，top14）：pool 20 命中 55%，pool 54/80 命中 62.5%——候选池过浅时，
//     截断发生在去重/时间窗过滤之前，名额被吃掉。
//   依据 2（不变量实测，工程库 64 条查询）：融合深度由 hybridQuery 内部固定 200，`limit` 只截断
//     已排序的融合表，pool 5/20/80 的前 5 条 **64/64 完全一致**——加深候选池不改变排序，只减少
//     「过滤后名额不足」这一类损失，所以对工程域零风险。
//   曲线：pool = clamp(round(1.09·√卡数), 20, 80)。571 卡→26（工程，仍在低档），5413 卡→80（聊天，
//     命中该域实测最优）；万卡级库封顶 80，避免 rerank 成本随库规模线性上涨。
const POOL_FIXED = Number(process.env.MEM_POOL) || Number(process.env.RERANK_CANDIDATES) || 0
const POOL_MIN = Number(process.env.MEM_POOL_MIN) || 20
const POOL_MAX = Number(process.env.MEM_POOL_MAX) || 80
const DEEP = Number(process.env.RERANK_DEEP_CANDIDATES) || 50

/**
 * 查询向量缓存（2026-11-20 新增）。
 *
 * 一次检索的 166ms 里有九成是 embedding 往返，而同一个 query 的向量永远相同。
 * 个人使用时调试会反复问同一件事，缓存命中率不低。
 *
 * 两条安全边界：
 *   1. 含时间词的 query 不缓存——「今天」「刚才」的结果会随时间变化
 *   2. TTL 5 分钟——即使漏了时间词，也不会拿到太旧的结果
 * 环境变量：MEM_QVEC_CACHE=0 关闭；MEM_QVEC_TTL 改 TTL；MEM_QVEC_MAX 改容量
 */
const QVEC_CACHE_ON = process.env.MEM_QVEC_CACHE !== '0'
const QVEC_TTL_MS = Number(process.env.MEM_QVEC_TTL) || 5 * 60 * 1000
const QVEC_CACHE_MAX = Number(process.env.MEM_QVEC_MAX) || 1000
const qvecCache = new Map()
let qvecHits = 0
let qvecMisses = 0

// 检索结果缓存（2026-11-20）：查询向量缓存之后，整条检索链路剩下的本地开销还有约 50ms
// （BM25 2.8 + 全表读 8 + 向量 topK 10 + RRF 33）。命中时直接返回上次组装好的文本。
// 失效靠索引版本（meta.built_at）：重建索引 → built_at 变 → 旧条目再也命不中；
// TTL 只是兜底，不承担正确性。默认开，MEM_RESULT_CACHE=0 关。
const RCACHE_ON = process.env.MEM_RESULT_CACHE !== '0'
const RCACHE_TTL_MS = Number(process.env.MEM_RESULT_CACHE_TTL) || 5 * 60 * 1000
const RCACHE_MAX = Number(process.env.MEM_RESULT_CACHE_MAX) || 500
const resultCache = new Map()
let resultHits = 0
let resultMisses = 0

/** 含时间词的 query 不走缓存。 */
const TIME_WORD = /今天|今晚|昨天|现在|当前|刚才|刚刚|本周|这周|本月|这个月|最近\s*\d|today|now|yesterday|current/i

async function embedQueryCached(q) {
  if (!QVEC_CACHE_ON || TIME_WORD.test(q)) return api.embedOne(q)
  const now = Date.now()
  const hit = qvecCache.get(q)
  if (hit !== undefined && now - hit.at < QVEC_TTL_MS) {
    qvecHits += 1
    qvecCache.delete(q)
    qvecCache.set(q, hit) // 移到末尾，维持 LRU 顺序
    return hit.vec
  }
  const vec = await api.embedOne(q)
  qvecMisses += 1
  qvecCache.set(q, { vec, at: now })
  if (qvecCache.size > QVEC_CACHE_MAX) qvecCache.delete(qvecCache.keys().next().value)
  return vec
}

/** 按库规模算候选深度；MEM_POOL 显式给值时优先。 */
function adaptivePool() {
  if (POOL_FIXED) return POOL_FIXED
  let cards = 0
  try { cards = idx?.countCards?.() || 0 } catch { cards = 0 }
  if (!cards) return POOL_MIN
  return Math.max(POOL_MIN, Math.min(POOL_MAX, Math.round(1.09 * Math.sqrt(cards))))
}


// 本地兜底（已下线，仅在 API 失败时懒加载）
const LOCAL_EMBED = process.env.EMBED_MODEL || 'onnx-community/Qwen3-Embedding-0.6B-ONNX'
const LOCAL_RERANKER = process.env.RERANKER || 'Xenova/bge-reranker-base'
const LOCAL_RERANKER_KIND = /qwen/i.test(LOCAL_RERANKER) ? 'generative' : 'classifier'

let idx = null
let ready = 'loading'
let localEmbedFn = null
let localEmbedState = 'idle'   // idle | loading | ready | failed
let localRerank = null
let localRerankState = 'idle'
let lastNote = ''              // 最近一次降级的说明，供 stats 显示

async function init() {
  idx = await import('../scripts/memory-index.mjs')
  detectProfile()
  const st = api.apiStatus()
  ready = st.hasKey ? 'hybrid(api)' : 'bm25-only: 缺少 ALI_API_KEY'
  return ready
}

/** 本地 embedding 兜底：只在 API 失败时加载，成功一次后常驻 */
async function ensureLocalEmbed() {
  if (localEmbedState === 'ready') return localEmbedFn
  if (localEmbedState === 'loading' || localEmbedState === 'failed') return null
  localEmbedState = 'loading'
  try {
    const { pipeline, env } = await import('@huggingface/transformers')
    env.cacheDir = CACHE
    const extract = await pipeline('feature-extraction', LOCAL_EMBED, { dtype: 'q8' })
    const POOL = /qwen/i.test(LOCAL_EMBED) ? 'last_token' : 'mean'
    localEmbedFn = async (q) => (await extract([q], { pooling: POOL, normalize: true })).tolist()[0]
    localEmbedState = 'ready'
    return localEmbedFn
  } catch (e) {
    localEmbedState = 'failed'
    return null
  }
}

/** 本地 reranker 兜底：同样懒加载 */
async function ensureLocalReranker() {
  if (localRerankState === 'ready') return localRerank
  if (localRerankState === 'loading' || localRerankState === 'failed') return null
  localRerankState = 'loading'
  try {
    const T = await import('@huggingface/transformers')
    T.env.cacheDir = CACHE
    if (LOCAL_RERANKER_KIND === 'classifier') {
      // 关键：不能用 text-classification pipeline —— 它会 sigmoid，
      // 而 bge-reranker 的原始 logit 常在 20 以上，sigmoid 后全部 1.000000，
      // 排序完全失去区分度（实测四条相关度差异极大的文本分数一模一样）。必须取 raw logits。
      const tok = await T.AutoTokenizer.from_pretrained(LOCAL_RERANKER)
      const model = await T.AutoModelForSequenceClassification.from_pretrained(LOCAL_RERANKER, { dtype: 'q8' })
      localRerank = { kind: 'classifier', tok, model }
    } else {
      const tok = await T.AutoTokenizer.from_pretrained(LOCAL_RERANKER)
      const model = await T.AutoModelForCausalLM.from_pretrained(LOCAL_RERANKER, { dtype: 'q8' })
      const yesId = tok.encode('yes', { add_special_tokens: false })[0]
      const noId = tok.encode('no', { add_special_tokens: false })[0]
      localRerank = { kind: 'generative', tok, model, yesId, noId }
    }
    localRerankState = 'ready'
    return localRerank
  } catch (e) {
    localRerankState = 'failed'
    return null
  }
}

const INSTRUCT = 'Given a Chinese technical note query, retrieve the note that answers it'
const PROMPT_HEAD = `<|im_start|>system\nJudge whether the Document meets the requirements based on the Query and the Instruct provided. Note that the answer can only be "yes" or "no".<|im_end|>\n<|im_start|>user\n`
const buildPrompt = (q, d) => `${PROMPT_HEAD}<Instruct>: ${INSTRUCT}\n<Query>: ${q}\n<Document>: ${d}<|im_end|>\n<|im_start|>assistant\n`

/** 本地 reranker 逐候选打分（兜底路径） */
async function localRerankScore(q, doc) {
  const r = await ensureLocalReranker()
  if (!r) return null
  if (r.kind === 'classifier') {
    const inputs = await r.tok(q, { text_pair: doc, padding: true, truncation: true, max_length: 512 })
    const out = await r.model(inputs)
    const v = out.logits.data[0]
    return Number.isFinite(v) ? v : null
  }
  const inputs = await r.tok([buildPrompt(q, doc)], { padding: true, truncation: true, max_length: 1024 })
  const out = await r.model(inputs)
  const dims = out.logits.dims
  const last = (dims[1] - 1) * dims[2]
  const data = out.logits.data
  const y = data[last + r.yesId]
  const n = data[last + r.noId]
  return 1 / (1 + Math.exp(-(y - n)))
}

/** 一次批量重排；失败返回 null 让调用方降级 */
async function rerankAll(q, docs) {
  try {
    const res = await api.rerank(q, docs, { topN: docs.length })
    if (res.length !== docs.length) return null
    const m = new Map(res.map((r) => [r.index, r.score]))
    return docs.map((_, i) => m.get(i) ?? -Infinity)
  } catch (e) {
    lastNote = `重排 API 失败：${String(e?.message || e).slice(0, 60)}`
    const local = await ensureLocalReranker()
    if (!local) return null
    const out = []
    for (const d of docs) {
      const s = await localRerankScore(q, d)
      if (s === null) return null
      out.push(s)
    }
    lastNote += '，已切本地 reranker'
    return out
  }
}

/** 取卡片正文前 200 字给 reranker 看——判别信息比单条原子多一个数量级 */
async function summaryOf(relPath) {
  try {
    const t = await fsp.readFile(path.join(VAULT, relPath), 'utf8')
    const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(t)
    if (!fm) return ''
    const body = visibility(fm[1]).cleanBody(t.slice(fm[0].length))
      .replace(/^#{1,6}.*$/gm, '').replace(/```[\s\S]*?```/g, '')
    return body.replace(/\s+/g, ' ').trim().slice(0, 200)
  } catch { return '' }
}

// ---- 索引新鲜度自检（解决两个静默：新卡没进索引 / timer 挂了） ----------
const STAMP = path.join(VAULT, '.index', '.last-sync')
const SYNC_SCRIPT = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'vendor/embed/sync-index.mjs')
let lastCheck = 0
let lastSigKey = ''
let syncPromise = null
let lastStale = { stale: false, lagMs: 0 }

/** 最多每 60 秒真正检查一次；落后则同步等待 sync 完成，避免把撤回/更新前的旧索引
 *  或旧结果缓存再次当成有效依据返回（读后撤回必须立刻生效）。 */
async function ensureFresh() {
  const now = Date.now()
  // 判定依据是「内容签名」而不是时间戳（2026-11-21 改，依据见 src/freshness.mjs）：
  //   旧：stale = 卡片 max mtime > STAMP 里的 Date.now()
  //       → 删卡不抬高 max mtime，漏判；mtime 回退（复制/时钟回拨）也漏判。
  //       → 两侧时钟源不同（文件系统 vs 进程），双端写同一 vault 时会静默失效。
  //   新：stale = 磁盘签名 ≠ 索引记录的签名。两侧都取文件系统属性，粒度到纳秒。
  //
  // 缓存窗口内先读一次签名小文件（与原来读 STAMP 同价），变了就立即重算——
  // 否则另一个进程刚同步完，本进程还会把「落后 N 分钟」的旧结论返回用户。
  const indexed = await readSig(VAULT)
  const sigKey = indexed ? `${indexed.count}|${indexed.maxMtimeNs}|${indexed.totalBytes}` : ''
  // 注意：不能因为「索引记录的签名没变」就跳过磁盘签名检查——磁盘在两次查询之间
  // 被改写时，索引签名文件本身不会变（要同步后才变）。每次都比对磁盘，才能让
  // 读后撤回/更新立即失效（代码版本里曾因 60 秒短路把旧结果从缓存里又返回一次）。
  lastCheck = now
  lastSigKey = sigKey

  const disk = await contentSignature(VAULT)
  const stale = !sigEquals(indexed, disk)
  // lagMs：磁盘最新修改时间与索引记录的时间差，只用于给用户看「落后多久」
  const diskNs = BigInt(disk.maxMtimeNs || 0)
  const idxNs = indexed ? BigInt(indexed.maxMtimeNs || 0) : 0n
  const lagMs = diskNs > idxNs ? Number((diskNs - idxNs) / 1_000_000n) : 0
  lastStale = { stale, lagMs }
  if (stale) {
    if (!syncPromise) {
      syncPromise = (async () => {
        try {
          await idx.sync({ log: console.error })
          resultCache.clear()
        } catch { /* 同步失败时下一轮仍会判定 stale，不把旧结论当新鲜结果 */ }
        finally { syncPromise = null }
      })()
    }
    await syncPromise
    const afterIndex = await readSig(VAULT)
    const afterDisk = await contentSignature(VAULT)
    const stillStale = !sigEquals(afterIndex, afterDisk)
    lastStale = { stale: stillStale, lagMs: stillStale ? lagMs : 0 }
    lastSigKey = afterIndex ? `${afterIndex.count}|${afterIndex.maxMtimeNs}|${afterIndex.totalBytes}` : ''
    lastCheck = Date.now()
  }
  return lastStale
}

// 检索命中账本：每次 memory_search 落一行，供 scripts/memory-recall-stats.mjs 做区域加权统计。
// 只追加、不参与检索；写失败不影响返回。
const LEDGER = path.join(path.dirname(VAULT), 'memory-recall-ledger.jsonl')
// 反馈信号（2026-11-20）：同一个账本里 action:'get' 的行表示「这张卡被真正读开了」，
// 比「被检索命中」更强。检索时给它一个很弱的分数加成——只作为同分/近分时的倾向，
// 不改变量级、不推翻主排序。MEM_FEEDBACK_BOOST=0 可关闭。
const FB_BOOST = process.env.MEM_FEEDBACK_BOOST !== '0'
const FB_ALPHA = Number(process.env.MEM_FEEDBACK_ALPHA) || 0.03
const readCounts = new Map()
try {
  for (const line of readFileSync(LEDGER, 'utf8').split('\n')) {
    if (!line) continue
    try {
      const r = JSON.parse(line)
      if (r?.action === 'get' && r.path) readCounts.set(r.path, (readCounts.get(r.path) || 0) + 1)
    } catch {}
  }
} catch { /* 账本不存在或不可读时无反馈信号，行为与改动前一致 */ }

async function logRecall(row) {
  try {
    await fsp.appendFile(LEDGER, JSON.stringify(row) + '\n')
    if (FB_BOOST && row?.action === 'get' && row.path) {
      readCounts.set(row.path, (readCounts.get(row.path) || 0) + 1)
    }
  } catch {}
}

// 查询类型判定：概念名（"物债二分"）vs 描述性（"记忆库怎么回滚"）。
// 控制变量实测（2026-11-13）：概念名场景 title 权重 1.0→3.0 让 recall@1 从 93.0%→99.6%（工程库）、
// 80.1%→95.9%（wiki）；描述性场景则相反，3.0 会让它掉 3.4pp。所以按这一次查询的类型切权重。
function isConceptQuery(q) {
  const t = String(q || '').trim()
  if (!t) return false
  if (t.length > 14) return false
  if (/[吗呢吧啊哈呀嘛哦]|[？?]/.test(t)) return false
  if (/怎么|如何|为什么|为何|是不是|要不要|能不能|有没有|哪里|什么时|该不该|能不能/.test(t)) return false
  return true
}
// 控制变量实测（2026-11-13，工程库 15 条人工标注真实问题）：
//   统一 ×3.0 → top1 10/15；路由（概念×3/描述×1.0）→ 8/15；统一 ×1.0 → 8/15。
// leave-one-out 上「描述性要低权重」的结论不适用于真实问法，故路由默认关闭，统一用高 title 权重。
// MEM_QUERY_ROUTING=1 可重新打开路由做实验。
const QUERY_ROUTING = process.env.MEM_QUERY_ROUTING === '1'
const UNIFIED_TITLE_W = Number(process.env.MEM_TITLE_W) || 3.0
const CONCEPT_TITLE_W = Number(process.env.MEM_CONCEPT_TITLE_W) || 3.0
const DESCRIPTIVE_TITLE_W = Number(process.env.MEM_DESC_TITLE_W) || 1.0

// ---------------------------------------------------------------- 场景档位（v0.4.0）
// 场景级路由 ≠ 查询级路由。查询级（按问题类型切参数）已两次证伪，默认关；
// 场景级是「换一个库就换一套默认参数」，按库的语料特征判定，只算一次。
//
// 实测特征（2026-11-14，三个真实库）：
//   库       卡数    原子/卡  标题字数  正文字数
//   工程库   571     9.4      34.7      2935
//   法学wiki 941     —        6.8       4099
//   聊天库   5413    2.0      50.4      372
// 判定：标题短（<15 字）→ 概念卡库；原子/卡少且正文短 → 对话沉淀库；其余工程库。
// 显式环境变量永远优先（MEM_TITLE_W / MEM_DEFAULT_LIMIT / MEM_RERANK / MEM_VECTOR）。
const PROFILE = { name: 'unknown', limit: 5, rerank: false, titleW: 3.0, vector: true, why: '未检测' }

function detectProfile() {
  try {
    const db = new DatabaseSync(DB, { readOnly: true })
    const cards = db.prepare('SELECT COUNT(*) c FROM cards').get()?.c || 0
    const avgTitle = db.prepare('SELECT AVG(LENGTH(title)) a FROM cards').get()?.a || 0
    const atoms = db.prepare("SELECT COUNT(*) c FROM atoms WHERE nature != 'title'").get()?.c || 0
    const avgBody = db.prepare("SELECT AVG(LENGTH(text)) a FROM atoms WHERE nature='body'").get()?.a || 0
    db.close()
    if (!cards) return PROFILE
    const apc = atoms / cards
    if (avgTitle < 15) {
      Object.assign(PROFILE, { name: 'wiki', limit: 8, rerank: false, titleW: 3.0, vector: false,
        why: `标题均长 ${avgTitle.toFixed(1)} 字 → 概念卡库（法学 wiki：dense 0.434 < BM25 0.529，故关向量）` })
    } else if (apc <= 3 && avgBody < 800) {
      Object.assign(PROFILE, { name: 'chat', limit: 14, rerank: true, titleW: 3.0, vector: true,
        why: `原子/卡 ${apc.toFixed(1)}、正文均长 ${avgBody.toFixed(0)} 字 → 对话沉淀库（limit 8→14 命中 +3.3pp）` })
    } else {
      Object.assign(PROFILE, { name: 'engineering', limit: 5, rerank: false, titleW: 3.0, vector: true,
        why: `原子/卡 ${apc.toFixed(1)}、标题均长 ${avgTitle.toFixed(1)} 字 → 工程知识库（精确查找，rerank 无收益）` })
    }
  } catch (e) {
    PROFILE.why = `检测失败：${String(e?.message || e).slice(0, 60)}`
  }
  return PROFILE
}

const server = new Server({ name: 'memory-kb2', version: PACKAGE.version }, { capabilities: { tools: {} } })

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'memory_search',
      description:
        '从本地记忆库检索知识卡（BM25 + 通义千问向量 RRF 融合 + qwen3.7 重排）。用于找项目背景、历史决策、排障记录。',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', description: '自然语言描述要查的事' },
          limit: { type: 'number', description: '返回条数，默认 5，最大 20' },
          rerank: { type: 'boolean', description: '是否精排（默认 false：工程库实测 90% vs 92% 打平，但每次多 120–200ms；只在需要语义泛化时显式置 true）' },
          deep: { type: 'boolean', description: '深挖档：候选与重排扩到更深（默认按库规模自适应，571 卡→26 / 5413 卡→80，封顶 80），单次成本更高' },
          include_deleted: { type: 'boolean', description: '是否包含已归档（status: deleted）或已历史化/放弃（change_state: historical/discarded）的卡，始终排除停用原子：默认 false（它们不再作为当前依据）；查历史决策时置 true' },
          scope: {
            type: 'array', items: { type: 'string' },
            description: '按 scope 收窄，如 ["domain:code"]。卡片 frontmatter 的 scope 字段命中任一即保留；不传则完全不过滤（默认行为不变）',
          },
        },
        required: ['query'],
      },
    },
    {
      name: 'memory_update',
      description:
        '更新一张过时的记忆卡。检索到卡片的描述与现状不符（版本/路径/端口/结论变了）时用：传 text 追加修正记录（保留历史），或传 close_atom 把某条原子标记为不再成立。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '卡片相对路径，如 08-Mistakes/xxx.md（memory_search 返回的那个）' },
          text: { type: 'string', description: '追加的修正内容，一段话，会写进「更新记录」小节' },
          close_atom: { type: 'string', description: '要标记失效的原子 id（可选）' },
        },
        required: ['path'],
      },
    },
    {
      name: 'memory_capture',
      description:
        '写入一条记忆：text 走沉淀管线（可蒸馏/降级原文卡，默认落 pending）；case 提交结构化工程排障案例（与 text 互斥，强制 pending）。source 记录来源。',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要沉淀的对话/知识文本；与 case 互斥' },
          case: { type: 'object', description: '结构化案例对象；与 text 互斥' },
          expected_revision: { type: 'integer', description: 'case 更新时的期望修订号' },
          source: { type: 'string', description: '来源标记，如 dsh / codex-engineering' },
        },
      },
    },
    {
      name: 'memory_map',
      description:
        '记忆库地图：按目录列出卡片标题与路径，让你在检索前知道「库里到底有什么」。'
        + '没有明确关键词、或任务面较宽时先看地图，再决定用 memory_search 查什么。'
        + '超出字符预算的部分会截断并提示，可用 dir 收窄（模仿 aider 的 repo map：先给全库符号，再按需读取）。',
      inputSchema: {
        type: 'object',
        properties: {
          dir: { type: 'string', description: '只看某个顶层目录，如 02-Projects（可选）' },
          budget: { type: 'number', description: '返回文本的字符预算，默认 8000（约 5k token），上限 40000' },
          include_deleted: { type: 'boolean', description: '是否包含归档、历史及放弃卡，默认否' },
        },
      },
    },
    {
      name: 'memory_get',
      description:
        '按路径读取整张卡（frontmatter + 全部正文）。memory_search 只返回命中片段；'
        + '当你要看完整内容、或需基于这张卡和别的卡做综合判断时用它（对应 aider 的「按需请求具体文件」）。',
      inputSchema: {
        type: 'object',
        properties: {
          path: { type: 'string', description: '卡片相对路径，memory_search / memory_map 返回的那个' },
        },
        required: ['path'],
      },
    },
    {
      name: 'memory_stats',
      description: '查看记忆索引状态（卡片数、原子数、向量化与重排模型、API 状态与最近失败原因）。',
      inputSchema: { type: 'object', properties: {} },
    },
    ...(CASES_ON ? [{
      name: 'memory_cases',
      description: '只读的工程排障案例对照：按症状、组件、可见范围和已有观测检索历史经历，返回条件匹配/缺失/冲突、可直接引用的步骤证据与可区分的一步只读检查建议。不返回当前故障的确定根因，不执行修复；需要再次调用以带入新观测。',
      inputSchema: CASE_REQUEST_SCHEMA,
    }] : []),
  ],
}))

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params

  if (name === 'memory_capture') {
    const mode = captureArgsMode(args)
    if (mode === 'both') return { content: [{ type: 'text', text: JSON.stringify({ ok: false, action: 'skipped', reason: 'text_and_case_exclusive' }) }] }
    const source = String(args?.source || 'mcp')
    if (mode === 'case') {
      if (typeof args?.case !== 'object' || Array.isArray(args.case)) {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: false, action: 'skipped', reason: 'invalid_case', errors: ['case 必须是对象'] }) }] }
      }
      const out = await captureStructuredCase(VAULT, args.case, {
        source,
        expectedRevision: args?.expected_revision,
        evidenceDir: process.env.MEM_CASE_EVIDENCE_DIR || '',
      })
      return { content: [{ type: 'text', text: JSON.stringify(out) }], ...(out.ok || out.action !== 'failed' ? {} : { isError: true }) }
    }
    if (mode === 'none' && typeof args?.text !== 'string') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: false, action: 'skipped', reason: 'missing_text_or_case' }) }] }
    }
    const out = await runStandaloneCapture(VAULT, String(args?.text || ''), { source })
    if (!out.ok && out.action === 'failed') return { content: [{ type: 'text', text: `沉淀失败：${out.reason}` }], isError: true }
    return { content: [{ type: 'text', text: JSON.stringify(out) }] }
  }

  if (name === 'memory_map') {
    const fresh = await ensureFresh()
    if (fresh.stale) return { isError: true, content: [{type:'text', text:'卡库同步未完成，暂停返回旧地图'}] }
    const dir = String(args.dir || '').trim().replace(/^\/+|\/+$/g, '')
    const budget = Math.min(Math.max(Number(args.budget) || 8000, 1000), 40000)
    const includeDeleted = args.include_deleted === true
    const db = new DatabaseSync(DB, { readOnly: true })
    const rows = db.prepare(
      `SELECT path, title, COALESCE(status,'') AS status, change_state, mtime FROM cards
       ${dir ? 'WHERE path LIKE ?' : ''} ORDER BY path`,
    ).all(...(dir ? [dir + '/%'] : []))
    db.close()
    const kept = rows.filter(r => includeDeleted || (r.status !== 'deleted' && !retired(r.change_state)))
    const byDir = new Map()
    for (const r of kept) {
      const top = String(r.path || '').split('/')[0] || '(root)'
      if (!byDir.has(top)) byDir.set(top, [])
      byDir.get(top).push(r)
    }
    let out = `# 记忆库地图（${kept.length} 张卡${dir ? `，仅 ${dir}` : ''}）\n`
    let used = out.length, shown = 0, dropped = 0
    for (const [top, list] of [...byDir.entries()].sort((a, b) => b[1].length - a[1].length)) {
      const head = `\n## ${top}（${list.length}）\n`
      if (used + head.length > budget) { dropped += list.length; continue }
      out += head; used += head.length
      for (const r of list.sort((a, b) => (b.mtime || 0) - (a.mtime || 0))) {
        const day = r.mtime ? new Date(r.mtime).toISOString().slice(0, 10) : ''
        const line = `- ${r.title}${retired(r.change_state) ? ' [' + r.change_state + ']' : ''} ｜ ${r.path}${day ? ` ｜ ${day}` : ''}\n`
        if (used + line.length > budget) { dropped++; continue }
        out += line; used += line.length; shown++
      }
    }
    if (dropped) out += `\n…预算已用尽，还有 ${dropped} 张未列出。用 dir 收窄，或调大 budget。\n`
    return { content: [{ type: 'text', text: out }] }
  }

  if (name === 'memory_get') {
    const rel = String(args.path || '').trim().replace(/^\/+/, '')
    if (!rel) return { content: [{ type: 'text', text: '缺 path 参数' }], isError: true }
    const root = path.resolve(VAULT)
    const abs = path.resolve(root, rel)
    // 防路径穿越：只允许读 vault 内的文件
    if (abs !== root && !abs.startsWith(root + path.sep)) {
      return { content: [{ type: 'text', text: '拒绝：path 必须位于 vault 内' }], isError: true }
    }
    try {
      const text = await fsp.readFile(abs, 'utf8')
      // 反馈闭环最小版本：复用既有召回账本，get 也落一行（action 区分），
      // 后续可用 scripts/memory-recall-stats.mjs 统计「哪些卡被真正读过」。
      await logRecall({ ts: new Date().toISOString(), action: 'get', path: rel })
      return { content: [{ type: 'text', text }] }
    } catch {
      return { content: [{ type: 'text', text: `读取失败：${rel} 不存在或不可读` }], isError: true }
    }
  }

  if (name === 'memory_stats') {
    const db = new DatabaseSync(DB, { readOnly: true })
    const cards = db.prepare('SELECT COUNT(*) c FROM cards').get().c
    const atoms = db.prepare('SELECT COUNT(*) c FROM atoms').get().c
    db.close()
    const st = api.apiStatus()
    const apiLine = st.hasKey
      ? `向量化：${st.embedModel}（API）｜重排：${st.rerankModel}（API）`
      : `向量化与重排：未配置（缺少 ALI_API_KEY）`
    const callLine = st.calls
      ? `API 调用 ${st.calls} 次，失败 ${st.fail} 次；最近 ${st.lastStatus ?? '-'}，${st.lastMs ?? '-'}ms${st.lastError ? `，错误：${st.lastError}` : ''}`
      : 'API 尚未调用（首次检索时验证）'
    const localLine = `本地兜底：embedding ${localEmbedState} / reranker ${localRerankState}（未加载不占内存）`
    const cacheTotal = qvecHits + qvecMisses
    const cacheLine = QVEC_CACHE_ON
      ? `查询向量缓存：命中 ${qvecHits} / 总计 ${cacheTotal}${cacheTotal ? `（${Math.round((qvecHits / cacheTotal) * 100)}%）` : ''}${qvecCache.size ? `，驻留 ${qvecCache.size} 条` : ''}`
      : '查询向量缓存：已关闭（MEM_QVEC_CACHE=0）'
    const rcacheTotal = resultHits + resultMisses
    const rcacheLine = RCACHE_ON
      ? `结果缓存：命中 ${resultHits} / 总计 ${rcacheTotal}${rcacheTotal ? `（${Math.round((resultHits / rcacheTotal) * 100)}%）` : ''}${resultCache.size ? `，驻留 ${resultCache.size} 条` : ''}`
      : '结果缓存：已关闭（MEM_RESULT_CACHE=0）'
    return {
      content: [{
        type: 'text',
        text: [
          `检索模式：${ready}`,
          `卡片 ${cards} / 原子 ${atoms}`,
          apiLine,
          callLine,
          localLine,
          cacheLine,
          rcacheLine,
          lastNote ? `最近降级：${lastNote}` : null,
          `索引新鲜度：${lastStale.stale ? `落后 ${Math.round(lastStale.lagMs / 60000)} 分钟（已触发同步）` : '最新'}`,
        ].filter(Boolean).join('\n'),
      }],
    }
  }

  if (name === 'memory_cases') {
    if (!CASES_ON) return { content: [{ type: 'text', text: '未知工具：memory_cases' }], isError: true }
    const reqErrors = validateRequest(args)
    if (reqErrors.length) return caseError('invalid_request', reqErrors.join('；'))
    try {
      // 先同步到最新索引；同步失败仍为 stale 时拒绝用旧索引回答（撤回复活防线）。
      const fresh = await ensureFresh()
      if (fresh.stale) return caseError('index_stale', '索引未同步到最新卡库，无法给出可核验的历史对照')
      const db = new DatabaseSync(DB, { readOnly: true })
      let hasCaseTables = false
      try {
        hasCaseTables = db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='table' AND name='case_events'").get().c > 0
      } catch { hasCaseTables = false }
      if (!hasCaseTables) {
        db.close()
        return caseError('cases_not_indexed', '当前索引未包含案例投影（需以 MEM_CASES=1 重建或同步索引）')
      }
      const allCases = loadCaseEvents(db, { statuses: ['approved'], validity: 'active' })
      db.close()

      // 可见库是安全边界：先按完整标签任一匹配，再按组件硬过滤；过滤发生在召回截断之前。
      let scopeEligible = allCases.filter((c) => c.scope.some((tag) => args.scope.includes(tag)))
      let componentEligible = scopeEligible.filter((c) => c.component === args.component)

      // 可选：宿主提供获准的证据目录时，仅有可解析证据的步骤才可用。
      let evidenceCheck = null
      if (process.env.MEM_CASE_EVIDENCE_DIR) {
        const dir = path.resolve(process.env.MEM_CASE_EVIDENCE_DIR)
        evidenceCheck = (id) => {
          try {
            const f = path.resolve(dir, id)
            if (!f.startsWith(dir + path.sep)) return false
            return existsSync(f) || existsSync(path.join(dir, id + '.md')) || existsSync(path.join(dir, id + '.json')) || existsSync(path.join(dir, id + '.txt'))
          } catch { return false }
        }
      }

      const degraded = []
      let probes = new Map()
      try {
        probes = loadTrustedProbes(process.env.MEM_CASE_PROBES)
      } catch (e) {
        return caseError('invalid_probe_catalog', `可信检查目录不可用：${String(e?.message || e)}`)
      }
      if (!probes.size) degraded.push('no_trusted_probes')
      // v1 的案例候选只走词法路；向量/模型不可用是显式降级，不伪装成完整混合检索。
      degraded.push('lexical_only')
      let vectorReady = false
      if (process.env.MEM_VECTOR !== '0') {
        try { vectorReady = Boolean(idx.loadVectors?.()) } catch { vectorReady = false }
      }
      if (!vectorReady) degraded.push('vector_unavailable')

      const buildAnswer = () => {
        // 复用原词法检索找候选：硬过滤集合先传入，再截断；症状、已知观测作为检索信号，
        // 历史结论/解决程度/最终修复不参与第一轮匹配。
        const allowedCards = [...new Set(componentEligible.map((c) => c.cardId))]
        const lexicalRank = new Map()
        if (allowedCards.length) {
          const q = [args.symptom, ...Object.entries(args.observed).flatMap(([k, v]) => [k, v])].join(' ')
          const lex = idx.query(q, {
            limit: Math.max(200, allowedCards.length),
            includeDeleted: false,
            scope: args.scope,
            allowedCards,
          })
          lex.ranked.forEach((h, i) => { if (!lexicalRank.has(h.cardId)) lexicalRank.set(h.cardId, i) })
        }
        return answerCases({
          input: args,
          cases: scopeEligible,
          lexicalRank,
          probes,
          degraded,
          stats: { scopeEligible: scopeEligible.length, componentEligible: componentEligible.length },
          evidenceCheck,
        })
      }
      const candidateEvent = (id) => scopeEligible.find((c) => c.eventId === id)
      const returnedDigestsChanged = async (resp) => {
        for (const item of resp.items) {
          const ev = candidateEvent(item.id)
          if (!ev) return true
          try {
            const root = path.resolve(VAULT)
            const abs = path.resolve(root, ev.path)
            if (abs !== root && !abs.startsWith(root + path.sep)) return true
            const text = await fsp.readFile(abs, 'utf8')
            const digest = crypto.createHash('sha256').update(text).digest('hex')
            if (digest !== ev.digest) return true
          } catch { return true }
        }
        return false
      }

      let response = buildAnswer()
      // 返回候选复核修订摘要：同长度同时间戳改写可能骗过粗粒度新鲜度，命中不一致即重建一次。
      if (response.items.length && await returnedDigestsChanged(response)) {
        await idx.build()
        const db2 = new DatabaseSync(DB, { readOnly: true })
        const reloaded = loadCaseEvents(db2, { statuses: ['approved'], validity: 'active' })
        db2.close()
        scopeEligible = reloaded.filter((c) => c.scope.some((tag) => args.scope.includes(tag)))
        componentEligible = scopeEligible.filter((c) => c.component === args.component)
        response = buildAnswer()
        if (response.items.length && await returnedDigestsChanged(response)) {
          return caseError('stale_case_index', '候选卡片在读取时发生变化，重建后仍无法核对摘要')
        }
      }
      const text = JSON.stringify(response)
      return { content: [{ type: 'text', text }], structuredContent: response }
    } catch (e) {
      return caseError('case_query_failed', String(e?.message || e))
    }
  }

  if (name === 'memory_update') {
    const rel = String(args.path || '').trim()
    if (!rel) return { content: [{ type: 'text', text: '（缺少 path）' }], isError: true }
    const abs = path.resolve(VAULT, rel)
    if (!abs.startsWith(path.resolve(VAULT))) {
      return { content: [{ type: 'text', text: '（路径越界，拒绝）' }], isError: true }
    }
    let text
    try { text = await fsp.readFile(abs, 'utf8') } catch {
      return { content: [{ type: 'text', text: `（卡片不存在：${rel}）` }], isError: true }
    }
    const changes = []

    if (args.close_atom) {
      const id = String(args.close_atom).trim()
      const lines = text.split('\n')
      let inBlock = false
      let touched = false
      for (let i = 0; i < lines.length; i++) {
        if (/^\s+- id:\s*/.test(lines[i])) inBlock = lines[i].replace(/^\s+- id:\s*/, '').trim() === id
        if (inBlock && /^\s+active:\s*true\s*$/.test(lines[i])) { lines[i] = lines[i].replace('true', 'false'); touched = true; break }
      }
      if (!touched) return { content: [{ type: 'text', text: `（没找到可关闭的原子：${id}）` }], isError: true }
      text = lines.join('\n')
      changes.push(`原子 ${id} 标记为不再成立`)
    }

    if (args.text) {
      const stamp = new Date().toISOString().slice(0, 10)
      text = text.replace(/\s*$/, '') + `\n\n## 更新记录 ${stamp}\n\n${String(args.text).trim()}\n`
      changes.push('已追加更新记录')
    }

    if (!changes.length) return { content: [{ type: 'text', text: '（text 与 close_atom 至少给一个）' }], isError: true }

    await fsp.writeFile(abs, text, 'utf8')
    // 让下一次检索能感知到索引落后（ensureFresh 依赖 .last-sync 与 mtime 的比较）
    return {
      content: [{
        type: 'text',
        text: `已更新 ${rel}：${changes.join('；')}。索引会在下次检索时自动同步。`,
      }],
    }
  }

  if (name === 'memory_search') {
    const q = String(args.query || '').trim()
    if (!q) return { content: [{ type: 'text', text: '（未提供查询词）' }], isError: true }
    // profile 层的默认返回条数：工程 5（精确查找，够用且省 token）；
    // 聊天档实测 limit 8→14 命中率 +3.3pp（2026-11-13），用 MEM_DEFAULT_LIMIT=14 切换。
    const DEFAULT_LIMIT = Math.min(Math.max(Number(process.env.MEM_DEFAULT_LIMIT) || PROFILE.limit, 1), 20)
    const limit = Math.min(Math.max(Number(args.limit) || DEFAULT_LIMIT, 1), 20)
    const includeDeleted = args.include_deleted === true
    // scope：显式传入才过滤；不传保持旧行为。取值来自卡片 frontmatter 的 scope 字段。
    const scope = Array.isArray(args.scope) ? args.scope.map((x) => String(x).trim()).filter(Boolean) : null
    // 实测（2026-11-13，工程库 59 条人工标注，标注已放宽为多可接受卡）：
    //   无 rerank top1 92% / top3 100%；加 rerank 后 top1 73% / top3 97%。
    // 工程记忆是「精确找那张卡」，重排的语义泛化会换成相关但非目标卡，故默认关闭。
    // 需要时显式传 rerank: true。
    // 显式参数优先；其次 profile 环境变量 MEM_RERANK=1；默认关（工程域无收益且有延迟）
    const rerankEnv = process.env.MEM_RERANK
    const rerankDefault = rerankEnv === '1' ? true : rerankEnv === '0' ? false : PROFILE.rerank
    const useRerank = args.rerank === true || (args.rerank === undefined && rerankDefault)
    // 候选深度：自适应 / MEM_POOL 显式值，deep 档取更深；无论 rerank 开关都按此深度取候选，
    // 截断到 limit 放到去重之后（否则去重/时间窗过滤吃掉的槽位补不回来）。
    const basePool = adaptivePool()
    const poolSize = args.deep ? Math.max(DEEP, basePool) : basePool
    const fetchN = Math.max(poolSize, limit)

    const t0 = Date.now()
    const fresh = await ensureFresh()
    if (fresh.stale) return { isError: true, content: [{type:'text', text:'卡库同步未完成，暂停返回旧检索结果'}] }
    // 索引版本：重建索引会让 built_at 变，旧缓存条目自然失效
    let idxVersion = ''
    try {
      const d = new DatabaseSync(DB, { readOnly: true })
      idxVersion = d.prepare("SELECT v FROM meta WHERE k='built_at'").get()?.v || ''
      d.close()
    } catch { /* 旧索引没有 meta 表时退化为「不缓存版本」 */ }
    const rcacheKey = [q, JSON.stringify(scope || []), limit, fetchN, useRerank ? 1 : 0, includeDeleted ? 1 : 0, idxVersion].join('\u0001')
    if (RCACHE_ON && !fresh.stale) {
      const hit = resultCache.get(rcacheKey)
      if (hit && Date.now() - hit.at < RCACHE_TTL_MS) {
        resultHits += 1
        resultCache.delete(rcacheKey); resultCache.set(rcacheKey, hit)   // LRU 提到末尾
        const msCached = Date.now() - t0
        return { content: [{ type: 'text', text: hit.text.replace(/，\d+ms/, `，${msCached}ms（结果缓存命中）`) }] }
      }
      resultMisses += 1
    }
    let ranked = []
    let mode = ready
    lastNote = ''

    // 1) query 向量：API 优先，失败才懒加载本地
    const concept = isConceptQuery(q)
    const titleW = QUERY_ROUTING ? (concept ? CONCEPT_TITLE_W : DESCRIPTIVE_TITLE_W) : (Number(process.env.MEM_TITLE_W) || PROFILE.titleW)

    // 向量开关必须在 embedding 之前定：旧实现先无条件调 embedQueryCached 再判断 vectorOn，
    // 导致 MEM_VECTOR=0 时仍然付一次 embedding 的往返（约 200ms）与调用费，
    // 「关向量换延迟」这条路是断的（2026-11-20 实测：novector p50 249ms vs baseline 278ms）。
    const vectorOn = process.env.MEM_VECTOR === '0' ? false : process.env.MEM_VECTOR === '1' ? true : PROFILE.vector
    let qvec = null
    if (vectorOn) {
      try {
        qvec = await embedQueryCached(q)
      } catch (e) {
        lastNote = `向量化 API 失败：${String(e?.message || e).slice(0, 60)}`
        const local = await ensureLocalEmbed()
        if (local) { qvec = await local(q); lastNote += '，已切本地模型' }
      }
    }
    const bmQ = expandAliases(q)
    // 弱匹配判断（2026-11-20）：用 query 向量与全库原子的最大余弦，而不是 token 覆盖率。
    // 词法信号在中文上会被 bigram 碎片化骗过——实测「zzz不存在的查询xyz」的 token 覆盖率
    // 0.71、idf 加权后仍有 0.606，比 2 条真实题还高；向量不受影响：
    // 64 条真实题 min 0.705 / p10 0.742，5 条无关查询 max 0.523，间隔 0.18，阈值取 0.60。
    let weakMatch = null
    if (qvec) {
      try {
        const vec = idx.loadVectors()
        if (vec) {
          const [top] = idx.vectorTopK(qvec, vec, 1)
          const thr = WEAK_COS   // 唯一真源：src/constants.mjs
          if (top && Number(top.score) < thr) weakMatch = Number(top.score)
        }
      } catch { /* 向量不可用时不提示，行为与改动前一致 */ }
    }
    if (qvec && vectorOn) {
      // 融合顺序与 limit 无关（内部两路各取 200 再 RRF），取满 fetchN 让后续去重有牌可打
      const r = idx.hybridQuery(q, { limit: fetchN, qvec, titleW, includeDeleted, bm25Query: bmQ, scope })
      ranked = r.ranked
      mode = r.mode
    } else {
      ranked = idx.query(bmQ, { limit: fetchN, includeDeleted, titleW, scope }).ranked
      mode = 'bm25'
    }
    if (bmQ !== q) mode += '+alias'

    // 2) 重排：一次批量请求
    if (useRerank && ranked.length > 1) {
      const docs = []
      for (const c of ranked) docs.push(`${c.title}\n${await summaryOf(c.path)}`)
      const scores = await rerankAll(q, docs)
      if (scores) {
        ranked = ranked
          .map((c, i) => ({ ...c, score: scores[i] }))
          .sort((a, b) => b.score - a.score)
        mode += '+rerank'
      }
    }

    // 内容级去重：同一内容的多份副本（真库 ↔ Obsidian 镜像/备份）不再各占一个名额。
    // 依据：真实工程库实测，top5 唯一内容 3.60 → 5.00（2026-11-13）。
    const seenFp = new Set()
    const uniqRanked = []
    for (const c of ranked) {
      let fp = ''
      try { fp = (await summaryOf(c.path)).replace(/\s+/g, '').slice(0, 160) } catch {}
      if (!fp) fp = 'path:' + c.path
      if (seenFp.has(fp)) continue
      seenFp.add(fp)
      uniqRanked.push(c)
      if (uniqRanked.length >= limit) break
    }

    const out = uniqRanked
    // 反馈加成：被 memory_get 真读过的卡获得极弱加成（对数压缩，α 默认 0.03）。
    // 只可能让「分数本来就接近」的卡互换，不跨越量级；MEM_FEEDBACK_BOOST=0 关闭。
    if (FB_BOOST && readCounts.size) {
      let touched = false
      for (const h of out) {
        const n = readCounts.get(h.path) || 0
        if (n > 0) { h.score = Number(h.score ?? 0) * (1 + FB_ALPHA * Math.log1p(n)); touched = true }
      }
      if (touched) out.sort((a, b) => Number(b.score ?? 0) - Number(a.score ?? 0))
    }
    const ms = Date.now() - t0
    await logRecall({
      ts: new Date().toISOString(),
      query: q,
      mode,
      ms,
      hits: out.map((h) => ({
        path: h.path, title: h.title, score: Number(h.score ?? 0),
        kind: (h.path || '').split('/')[0] || '',
      })),
    })
    if (!out.length) {
      // 空结果可能是状态过滤挡下的（status: deleted / change_state: historical|discarded）。
      // 不说明的话用户会以为记忆丢失；只说数量，不带出被隐藏卡的内容。
      let hiddenCount = 0
      try {
        const probe = qvec
          ? idx.hybridQuery(q, { limit: poolSize, qvec, titleW, includeDeleted: true, scope, bm25Query: bmQ }).ranked
          : idx.query(bmQ, { limit: poolSize, includeDeleted: true, titleW, scope }).ranked
        const paths = probe.slice(0, limit).map((h) => h.path).filter(Boolean)
        if (paths.length) {
          const dbx = new DatabaseSync(DB, { readOnly: true })
          const phx = paths.map(() => '?').join(',')
          hiddenCount = dbx.prepare(`SELECT COUNT(*) c FROM cards WHERE (COALESCE(status,'')='deleted' OR COALESCE(change_state,'') IN ('historical','discarded')) AND path IN (${phx})`).get(...paths).c
          dbx.close()
        }
      } catch { /* 提示失败不影响结果 */ }
      const text = hiddenCount > 0
        ? `记忆库中没有与「${q}」相关的当前内容。另有 ${hiddenCount} 张已归档/已历史化匹配卡默认未返回（不再作为当前依据）；查历史加 include_deleted: true。\n可以先用 memory_map 看库里有哪些主题与卡片，再换一种说法检索。`
        : `记忆库中没有与「${q}」相关的内容。\n可以先用 memory_map 看库里有哪些主题与卡片，再换一种说法检索；或降低门槛（limit 调大 / include_deleted: true 查历史结论）。`
      return { content: [{ type: 'text', text }] }
    }
    // 卡片元数据（mtime / status）：Agent 要判断「这张是不是我要的那张、还作不作数」，
    // 只给标题和一行片段不够。一次 SQL 批量取，不增加往返、不改排序。
    const cardMeta = new Map()
    let slotConflicts = new Map()
    try {
      const dbm = new DatabaseSync(DB, { readOnly: true })
      const phm = out.map(() => '?').join(',')
      for (const r of dbm.prepare(`SELECT path, mtime, COALESCE(status,'') AS status, COALESCE(change_state,'') AS change_state, COALESCE(replaced_by,'') AS replaced_by FROM cards WHERE path IN (${phm})`).all(...out.map((h) => h.path))) cardMeta.set(r.path, r)
      // 同槽位冲突提示（2026-11-24）：某条原子带 fact_key 时，查同一槽位有没有
      // 「来自别的卡、mtime 更新、文本不同」的表述。只提示，不改排序/索引/卡片。
      // 判定逻辑与措辞理由见 src/slot-conflict.mjs 顶部注释。
      const entries = []
      out.forEach((h, i) => {
        const cur = cardMeta.get(h.path)
        ;(h.cardAtoms || []).filter((a) => ['boundary', 'fact', 'state', 'preference'].includes(a.nature)).slice(0, 6).forEach((a, j) => {
          if (a.fact_key) entries.push({ i, j, key: a.fact_key, text: a.text, path: h.path, mtime: cur?.mtime })
        })
      })
      slotConflicts = findSlotConflicts(dbm, entries, scope)
      dbm.close()
    } catch { /* 元数据取不到不影响检索结果 */ }
    const lines = out.map((h, i) => {
      const score = h.score != null ? ` [${Number(h.score).toFixed(3)}]` : ''
      // 「依据」只放能直接当结论用的原子。
      // 2026-11-21：原来 factHits 用 `nature !== 'body'`，把 title 也包含了 ——
      // 查询词命中标题时，「结论」行就是把标题重复一遍，没有任何可作依据的内容。
      // 检索结果要能被当作「辅助定位的依据」，标题命中只能说明「标题里出现过这个词」，
      // 必须让位给实质判断（fact/boundary/plan/state/preference）。
      // 纯 BM25 直接返回命中原子，混合检索才带 hitAtoms。
      const hits = h.hitAtoms ?? (h.nature ? [{ nature: h.nature, text: h.text }] : [])
      const bodyHits = hits.filter((a) => a.nature === 'body').map((a) => a.text)
      const CLAIM_NATURES = new Set(['fact', 'boundary', 'state', 'preference'])
      const claimHits = hits.filter((a) => CLAIM_NATURES.has(a.nature)).map((a) => a.text)
      const planHits = hits.filter((a) => a.nature === 'plan').map((a) => a.text)
      const evidenceHits = claimHits.length ? claimHits : bodyHits
      const titleOnly = hits.length > 0 && !bodyHits.length && !claimHits.length && !planHits.length
      // 「依据」优先给该卡的完整判断链（cardAtoms 已按 boundary→fact→state→plan 排好），
      // 而不是只给命中那一条。2026-11-21：后者会让读者拿到五张卡各一条互不相关的碎片，
      // 无法据此形成判断；而同一张卡的原子本就来自同一次经历，按 nature 排好即是一条判断链。
      // 每条前缀标注 nature，让读者知道哪条是坑/约束、哪条是前提、哪条是待办。
      const NATURE_TAG = { boundary: '坑', fact: '事实', state: '现状', plan: '待办', preference: '偏好', body: '正文' }
      const chain = (h.cardAtoms || []).filter((a) => CLAIM_NATURES.has(a.nature)).slice(0, 6)
      const chainPlans = (h.cardAtoms || []).filter((a) => a.nature === 'plan').slice(0, 3)
      const show = evidenceHits.slice(0, 2)
      let hitLine
      if (titleOnly) {
        // 只有标题命中：标题里有这个词不代表内容相关。明确标注，并给一段卡内代表内容
        // 供判断「值不值得读全文」，但必须说清它不是命中片段——否则会被当成依据误用。
        // 必须在判断链之前拦截：多原子卡在「仅标题命中」时也不能把整卡判断链当依据展示。
        const fallback = h.nature === 'title' ? '' : String(h.text || '').slice(0, 140)
        hitLine = fallback
          ? `\n依据：（仅标题匹配，以下为卡内代表内容、非命中片段，确认请用 memory_get）${fallback}`
          : `\n依据：（仅标题匹配，无实质判断可引用——需确认请用 memory_get 读全文）`
      } else if (!evidenceHits.length && planHits.length) {
        // 命中的只是待办/计划：不能把同卡其他判断链当成本次查询的依据展示。
        hitLine = `\n线索（待办/计划，未执行，不能作为已发生结果或依据）：${planHits.map((t) => t.slice(0, 150)).join(' ／ ')}`
      } else if (chain.length > 1) {
        hitLine = '\n依据（判断链）：' + chain.map((a, j) => {
          const sc = slotConflicts.get(`${i}:${j}`)
          const note = sc ? ` ｜ ⚠ 同槽位另有更新表述：${sc.path}（${sc.date}）` : ''
          return `\n  · [${NATURE_TAG[a.nature] || a.nature}] ${String(a.text).slice(0, 150)}${note}`
        }).join('')
      } else if (show.length) {
        hitLine = `\n依据：${show.map((t) => t.slice(0, 180)).join(' ／ ')}`
      } else if (planHits.length) {
        hitLine = `\n线索（待办/计划，未执行，不能作为已发生结果或依据）：${planHits.map((t) => t.slice(0, 150)).join(' ／ ')}`
      } else {
        hitLine = `\n依据：${(h.text || '').slice(0, 180)}`
      }
      // 同一张卡里的待办/计划单独列在依据之外，避免被读者当成已验证结果。
      if (!titleOnly) {
        const plans = [...new Set([...planHits, ...chainPlans.map((a) => a.text)])].slice(0, 3)
        const alreadyPlanClue = !evidenceHits.length && planHits.length > 0
        if (plans.length && !alreadyPlanClue) {
          hitLine += `\n待办/计划（未执行，非依据）：${plans.map((t) => String(t).slice(0, 150)).join(' ／ ')}`
        }
      }
      const m = cardMeta.get(h.path)
      const day = m?.mtime ? new Date(m.mtime).toISOString().slice(0, 10) : ''
      // 只在「非正常」状态时才标出来（deleted/rejected/pending），active/approved 是常态、不占位置
      const st = m?.status && !['active', 'approved'].includes(m.status) ? ` ｜ 状态：${m.status}` : ''
      // 卡片变更状态：current / 未标注是常态不占位；其余标注出来并给出含义，
      // 让读者知道这张卡是「直接变更 / 前提变化 / 历史参考 / 已放弃」再决定是否当依据。
      const STATE_NOTE = {
        modified: '直接变更，核对现状',
        transformed: '前提变化，核对适用条件',
        historical: '历史参考，非当前依据',
        discarded: '已放弃，不作依据',
      }
      const cs = m?.change_state && m.change_state !== 'current'
        ? ` ｜ 变更状态：${m.change_state}${STATE_NOTE[m.change_state] ? `（${STATE_NOTE[m.change_state]}）` : ''}`
        : ''
      const rb = m?.replaced_by ? ` ｜ 已被取代：${m.replaced_by}` : ''
      return `### ${i + 1}. ${h.title}${score}\n路径：${h.path}${day ? ` ｜ 更新：${day}` : ''}${st}${cs}${rb}${hitLine}`
    })
    // 归档卡提示（2026-11-14）：库里有 14.9% 的卡 status: deleted（结论已不再成立），默认不返回。
    // 用户查历史时「什么都搜不到」会以为记忆丢了，而卡其实在库里。只在名额没满时提一句，
    // 不动排序、不改默认返回，提示里的开关就是 include_deleted。
    let archivedHint = ''
    if (!includeDeleted) {
      try {
        // 用同一条查询再取一次「含归档」的融合结果：不看名额满不满，看归档卡是否本该进前 limit。
        // 分数同尺度（同一个 RRF），所以「本该上榜却被隐藏」这件事可以判定，不会对无关查询乱报。
        const probe = qvec
          ? idx.hybridQuery(q, { limit: poolSize, qvec, titleW, includeDeleted: true, scope, bm25Query: bmQ }).ranked
          : idx.query(bmQ, { limit: poolSize, includeDeleted: true, titleW, scope }).ranked
        const topPaths = probe.slice(0, limit).map((h) => h.path).filter(Boolean)
        if (topPaths.length) {
          const db2 = new DatabaseSync(DB, { readOnly: true })
          const ph2 = topPaths.map(() => '?').join(',')
          const del = db2.prepare(`SELECT COUNT(*) c FROM cards WHERE COALESCE(status,'')='deleted' AND path IN (${ph2})`).get(...topPaths).c
          const retired = db2.prepare(`SELECT COUNT(*) c FROM cards WHERE COALESCE(change_state,'') IN ('historical','discarded') AND COALESCE(status,'') != 'deleted' AND path IN (${ph2})`).get(...topPaths).c
          db2.close()
          const hints = []
          if (del > 0) hints.push(`${del} 张已归档卡（status: deleted）`)
          if (retired > 0) hints.push(`${retired} 张已历史化/放弃卡（historical/discarded）`)
          if (hints.length) archivedHint = `另有 ${hints.join('、')}本该进前 ${limit}，默认未返回（不再作为当前依据）；查历史加 include_deleted: true`
        }
      } catch { /* 提示失败不影响结果 */ }
    }
    // 分步检索的下一跳提示（复用 cards 表，不新建索引）：
    // 返回结果最主要的那个目录下、没进结果的最近几张卡，告诉 Agent「这里还有东西可看」。
    // 只给标题不给内容，避免撑上下文；要读用 memory_get。
    const notes = [
      weakMatch != null ? `弱匹配：最相近的卡语义相似度只有 ${weakMatch.toFixed(3)}（本库正常查询 ≥0.70），库里可能没有真正相关的内容，以下结果仅供排除` : '',
      fresh.stale ? `索引落后 ${Math.round(fresh.lagMs / 60000)} 分钟、已触发后台同步，新内容可能还查不到` : '',
      slotConflicts.size ? `有 ${slotConflicts.size} 条原子存在同槽位更新表述（带 ⚠）：同一事实后来被别的卡改写过，判断前先读括号里那张，以较新的为准` : '',
      lastNote,
      archivedHint,
    ].filter(Boolean)
    // 分步检索的下一跳提示（复用 cards 表，不新建索引）：
    // 返回结果最主要的那个目录下、没进结果的最近几张卡，告诉 Agent「这里还有东西可看」。
    // 只给标题不给内容，避免撑上下文；要读用 memory_get。
    try {
      const topDir = (out[0]?.path || '').split('/')[0]
      if (topDir) {
        const got = new Set(out.map((h) => h.path))
        const dbn = new DatabaseSync(DB, { readOnly: true })
        const { clause, args } = scopeFilter(dbn, scope)
        const rows = dbn.prepare(
          `SELECT title, path FROM cards c WHERE instr(path, ?) = 1 AND COALESCE(status,'') != 'deleted' AND COALESCE(change_state,'') NOT IN ${RETIRED_STATES_SQL}${clause}
           AND EXISTS (SELECT 1 FROM atoms a WHERE a.card_id = c.id AND a.active = 1 AND a.nature != 'title')
           ORDER BY mtime DESC LIMIT 12`,
        ).all(topDir + '/', ...args)
        dbn.close()
        const extra = rows.filter((r) => !got.has(r.path)).slice(0, 3)
        // 必须带 path：只给标题的话，Agent 要读全文就只能猜路径（实测猜错即断链），
        // 而要拿到真 path 又得再搜一次，等于白走一轮。
        if (extra.length) notes.push(`同目录（${topDir}）还有未返回的卡：${extra.map((r) => `${r.title} ＜${r.path}＞`).join('；')}——要读全文直接把 ＜＞ 里的 path 传给 memory_get`)
      }
    } catch { /* 提示失败不影响检索结果 */ }
    const payload = {
      content: [{
        type: 'text',
        text: `检索到 ${out.length} 条（模式：${mode}｜${PROFILE.name}档·${QUERY_ROUTING ? (concept ? '概念名' : '描述性') : '统一'}·标题权×${titleW}，${ms}ms${notes.length ? '；' + notes.join('；') : ''}）：\n\n${lines.join('\n\n')}`,
      }],
    }
    if (RCACHE_ON && !fresh.stale) {
      resultCache.set(rcacheKey, { at: Date.now(), text: payload.content[0].text })
      if (resultCache.size > RCACHE_MAX) resultCache.delete(resultCache.keys().next().value)
    }
    return payload
  }

  return { content: [{ type: 'text', text: `未知工具：${name}` }], isError: true }
})

await init()
await server.connect(new StdioServerTransport())
