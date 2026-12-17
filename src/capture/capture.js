// 记忆核心 · 自动沉淀管线
//
// 移植 boujoy-harness 的「知识捕获」理念：模型负责判定价值（score）与压缩
// （卡片正文），本模块只负责安全（写哪、多短拒绝、去重守卫）。
//
// 与 boujoy 的区别：不需要用户点「沉淀」——会话每轮结束后由 index.js 监听
// agent/turn-stopping 自动触发 summarizeTurn → writeCard/appendUpdate。
//
// 去重：两级。第一级是词法（Jaccard bigram，阈值 0.62，捕获纯重复）；第二级
// 是语义——把「现有卡片索引」（标题+摘要，最多近邻 8 张）喂给模型，让模型
// 判断新知识是「新建卡片」还是「追加到已有卡片」（append_to），这正是
// boujoy 的「追加更新记录，不要堆重复卡」语义，且对 LLM 改写免疫。

import { writeCard, appendUpdate, textSimilarity, dedupCheck, listCards, queryTerms } from './store.js'

/** 默认去重阈值（与 boujoy 一致）。 */
import { DEDUP_THRESHOLD, CAPTURE_MAX_TOKENS, CAPTURE_MIN_CHARS } from './constants.js'
export { DEDUP_THRESHOLD }

/** 参与语义去重的近邻卡片数上限（控制 token）。 */
export const DEDUP_NEIGHBORS = 8

// 沉淀预筛：仅当对话含「可复用」信号时才调用 LLM，避免对纯闲聊/寒暄发起昂贵的 LLM 判定。
const DURABLE_SIGNALS = /(#{1,3}\s|```|\[\[|\]|\(https?:|\.(md|ts|js|py|json|yml|yaml|sh|sql)\b|`|\b\d{2,}\b|选择|决定|采用|方案|结论|原因|根因|问题|解决|修复|报错|错误|教训|架构|设计|配置|部署|流程|步骤|算法|原理|函数|接口|参数|命令|依赖|版本|坑|踩|优化|性能|数据库|索引|模型|token|推荐|偏好|约定|规范)/

/**
 * 判断一段对话是否值得送 LLM 判定（省 token 的启发式预筛）。
 * 返回 { ok: true } 或 { ok: false, reason, detail }，便于调用方记录「为什么没沉淀」。
 */
export function looksDurable(text) {
  const t = String(text || '')
  if (t.trim().length < 120) return { ok: false, reason: 'prefilter-too-short', detail: `${t.trim().length} < 120` }
  if (DURABLE_SIGNALS.test(t)) return { ok: true }
  // 列表/编号密度：≥2 个列表项且有一定长度 => 大概率是结构化知识
  const items = (t.match(/(^|\n)\s*[-*]\s+/gm) || []).length + (t.match(/(^|\n)\s*\d+[.、)]\s+/gm) || []).length
  if (items >= 2 && t.trim().length >= 160) return { ok: true }
  return { ok: false, reason: 'prefilter-no-durable-signal', detail: `no signal, listItems=${items}, len=${t.trim().length}` }
}

/**
 * 用当前模型把一段对话压缩成知识卡（或判定不值得保存 / 应追加到已有卡）。
 * @param llm - dsh 的 llm 服务（ctx.get('llm')）
 * @param route - { provider, model } 解析结果
 * @param conversation - 本轮对话文本（用户+助手）
 * @param opts - { maxTokens, signal, existing }：existing 为 [{path,title,summary}]
 * @returns Promise<null | { save:boolean } | { save:true, title, kind, tags, body } | { append_to, update }>
 */
export async function summarizeTurn(llm, route, conversation, opts = {}) {
  // 每一次「没产出卡」都必须说出原因，不允许裸 return null。
  // 2026-11-20：原先预筛与长度守卫静默 return，调用方拿到 null 分不清是
  // 「预筛挡了」「模型说不需要」还是「解析失败」，排障时完全看不见。
  const skip = (reason, detail) => {
    console.error(`[memory-eternal] summarize skip: reason=${reason}${detail ? ` detail=${detail}` : ''} route=${route?.provider ?? '?'}/${route?.model ?? '?'}`)
    if (typeof opts.onSkip === 'function') { try { opts.onSkip(reason, detail) } catch { /* 回调失败不影响主流程 */ } }
    return null
  }

  const text = String(conversation || '').trim()
  if (text.length < 120) return skip('too-short', `chars=${text.length} < 120`)
  const durable = looksDurable(text)
  if (!durable.ok) return skip(durable.reason, durable.detail)

  const existing = Array.isArray(opts.existing) ? opts.existing.slice(0, DEDUP_NEIGHBORS) : []
  const existingBlock = existing.length
    ? '\n\n## 记忆库已有卡片索引（若新知识属于其中某张，必须用 append_to 追加而不是新建）\n' +
      existing.map((e, i) => `${i + 1}. [${e.path}] ${e.title}${e.summary ? `：${e.summary.slice(0, 120)}` : ''}`).join('\n')
    : ''

  const system = [
    '你是本地知识库的「记忆沉淀引擎」。你的唯一任务：判断一段对话中是否有值得长期复用的知识，若有则压缩成知识卡。',
    '这段对话是同一个任务的一段连续过程（用户可能中途插入无关琐事，忽略它们；只沉淀与任务主线相关的内容）。',
    '判断标准（全部满足才保存）：',
    '1. 内容对未来有复用价值（技术方案、项目背景、设计决策、领域知识、偏好约定等）；',
    '2. **重要性证据：该结论或核心概念必须在对话中被反复提及、或多轮对话互相印证**。只在某一句里出现过一次的，即使听起来有用也不要保存——一次提及可能只是口头假设或临时举例；',
    '3. 不是纯闲聊、寒暄、情绪宣泄或一次性指令。抱怨、感叹、吐槽、表态（“这也太麻烦了”）不沉淀，即便情绪背后有信息，也只在其被后续讨论确认时才沉淀；',
    '4. 允许在不新增事实的前提下改写：把口语整理成可复用的表述是鼓励的（从句子开头硬抽常抽不到主语），但不得引入对话里没有的术语、数字、路径或结论；',
    '5. 与已有知识不重复（见下）。',
    '输出严格 JSON（不要 markdown 代码块、不要多余文字）：',
    '{"save": false} 表示这段任务没有值得沉淀的内容（这很常见，不要为了输出而硬凑）；',
    '否则输出 {"cards": [卡片, ...]}，**最多 3 张**，一个任务通常 1-2 张就够，宁可少而精：',
    '卡片 = {"title": "简短标题", "kind": "knowledge|project|content|prompt|business|tool|mistake", "tags": ["标签"], "body": "300-800字的压缩正文，markdown，含要点列表，首行是# 标题", "atoms": [{"text": "一句可独立失效的判断", "nature": "fact", "fact_key": "port:memory-kb2"}]}',
    '多张卡的场景：这段任务产出了两个以上**互相独立、主题不重叠**的结论时才拆（例如一个技术结论 + 一个踩坑教训）；同一主题的细节合并成一张，不要拆碎。',
    'kind 含义：project=项目背景/进度；knowledge=通用知识/技术方案/设计决策；content=内容素材/资料；prompt=提示词/工作流；business=业务/商业；tool=工具链/CLI/配置/环境坑；mistake=错误/反模式/踩坑/“别这么做”/debug 教训。',
    '正文要求：去掉对话口水，只留可复用的结论、参数、步骤、原因。语言与对话一致。',
    'atoms 要求（这是检索用的最小单元，比 body 更关键）：',
    '- 3-8 条，每条只含一个判断，14-90 字，必须来自 body 里已有的信息，不得新增；',
    '- 不写编号、不写箭头流程、不写半截句；每条单独拿出来也要读得懂；',
    '- nature 取值：fact=事实/结论；boundary=必须/不要/禁止；preference=偏好；state=当前状态；plan=计划/待办。',
    '- fact_key（可选，只给「会被后来者替换」的判断）：这条判断占的是哪个事实槽位。同一槽位以后换值时，必须用完全相同的键，否则替换机制认不出来。',
    '  写法：小写英文或数字，用冒号分层，如 port:memory-kb2-mcp、path:vault、model:embed、version:node。',
    '  不加的情况：一次性的观察、踩坑教训、流程步骤、经验总结——这些不会被「替换」，加了反而是噪声。',
    '已有卡片规则：若新知识与某张已有卡片是同一主题（同一技术、同一项目、同一决策），不要新建——输出',
    '{"append_to": "已有卡片的 path 字段原样", "update": "追加/修正的短文本（一段话）"}',
    '只有当已有卡片索引为空或不相关时，才新建卡片。',
  ].join('\n')

  const { BlockAssembler, createUserMessage } = await importLlmHelpers()
  const assembler = new BlockAssembler()
  const messages = [createUserMessage({
    content: [{ type: 'text', text: text + existingBlock }],
    source: { kind: 'plugin', plugin: 'memory-eternal' },
  })]

  const options = {
    provider: route.provider,
    model: route.model,
    messages,
    system,
    maxTokens: opts.maxTokens ?? CAPTURE_MAX_TOKENS,
    // 2026-11-20 实测：蒸馏调用必须显式关推理。
    // 不传 effort 时宿主默认取 high -> thinking enabled -> 推理 token 先吃光
    // maxTokens（默认 3000），text 部分为空，表现为「静默不写卡」。
    // 传 off 使 thinking disabled，输出预算全部留给 JSON。
    reasoningEffort: opts.reasoningEffort ?? 'off',
    purpose: 'memory-capture',
    signal: opts.signal ?? AbortSignal.timeout(45000),
  }
  for await (const chunk of llm.stream(options)) assembler.push(chunk)
  const out = assembler.blocks().filter((b) => b.type === 'text').map((b) => b.text).join('').trim()
  const parsed = parseCaptureJson(out)
  // 观测：蒸馏调用是静默的，失败时无从追溯。只记长度与截断样本，不打全文。
  console.error(`[memory-eternal] summarize raw len=${out.length} parsed=${parsed ? (parsed.cards ? `cards:${parsed.cards.length}` : parsed.append_to ? 'append_to' : 'save:false') : 'null'} head=${JSON.stringify(out.slice(0, 160))} tail=${JSON.stringify(out.slice(-160))}`)
  return parsed
}

/**
 * 语义去重近邻：按关键词重叠为候选卡排序，返回最相似的若干张。
 * 关键词 = 新卡标题/正文的 CJK 整词 + bigram 与已有卡标题/摘要的命中数。
 */
export async function pickNeighbors(root, card, limit = DEDUP_NEIGHBORS) {
  const haystack = `${card.title}\n${card.body}`.toLowerCase()
  const wanted = queryTerms(haystack)
  const cards = await listCards(root)
  const scored = []
  for (const existing of cards) {
    let score = 0
    const target = `${existing.title}\n${existing.summary}`.toLowerCase()
    for (const term of wanted) if (target.includes(term.toLowerCase())) score += 1
    if (score > 0) scored.push({ ...existing, score })
  }
  scored.sort((a, b) => b.score - a.score)
  return scored.slice(0, limit)
}

/**
 * 去重守卫：目标目录里已有高度相似卡片时返回它，否则返回 null。
 * @returns Promise<null | { path, score }>
 */
export function makeDedupChecker(dir) {
  return (text, threshold = DEDUP_THRESHOLD) => dedupCheck(dir, text, threshold)
}

/** 写卡（带目录级去重守卫），命中返回 duplicate 而非写卡。 */
export async function captureCard(root, card, opts = {}) {
  const threshold = opts.threshold ?? DEDUP_THRESHOLD
  return writeCard(root, card, { threshold, dedup: true })
}

/** 追加更新记录（去重命中时）。 */
export async function captureUpdate(root, rel, text, opts = {}) {
  return appendUpdate(root, rel, text, { threshold: opts.threshold ?? DEDUP_THRESHOLD })
}

// -- helpers ---------------------------------------------------------------

async function importLlmHelpers() {
  // 延迟加载，避免在无 llm 服务时拉高启动成本；dsh-llm 是 peerDependency。
  // 独立进程（MCP server / CLI / web）没有 DSH 环境，import 失败时退回本地
  // 极简 shim：只实现 summarizeTurn 用到的最小面（push text chunk / blocks /
  // 构造 user message），供 lib/llm-openai.js 的 OpenAI 兼容适配器配合使用。
  try {
    const { BlockAssembler, createUserMessage } = await import('@deepseek-ai/dsh-llm')
    return { BlockAssembler, createUserMessage }
  } catch {
    return {
      BlockAssembler: class {
        constructor() { this.parts = [] }
        push(chunk) {
          if (typeof chunk === 'string') this.parts.push(chunk)
          else if (chunk && typeof chunk.text === 'string') this.parts.push(chunk.text)
          else if (chunk && typeof chunk.delta?.text === 'string') this.parts.push(chunk.delta.text)
        }
        blocks() {
          const text = this.parts.join('')
          return text ? [{ type: 'text', text }] : []
        }
      },
      createUserMessage: (msg) => ({ role: 'user', content: msg?.content ?? msg, source: msg?.source }),
    }
  }
}

/** 单卡字段规范化（含 atoms 清洗）；不合格返回 null */
function normalizeCard(obj) {
  const title = String(obj?.title || '').trim().slice(0, 80)
  const body = String(obj?.body || '').trim()
  if (!title || body.length < 20) return null
  const kind = ['project', 'knowledge', 'content', 'prompt', 'business', 'tool', 'mistake'].includes(obj.kind) ? obj.kind : 'knowledge'
  const tags = Array.isArray(obj.tags)
    ? obj.tags.map((t) => String(t).trim().slice(0, 30)).filter(Boolean).slice(0, 8)
    : []
  const NATURES = new Set(['fact', 'boundary', 'preference', 'state', 'plan', 'relation', 'trait', 'habit'])
  const atomDropped = []
  const atoms = Array.isArray(obj.atoms)
    ? obj.atoms
        .map((a, idx) => {
          const text = String((a && a.text) || '').trim().replace(/^\d+[.、)]\s*/, '')
          if (text.length < 12 || text.length > 120) { atomDropped.push(`${idx}:len=${text.length}`); return null }
          if (/[→←↑↓]/.test(text)) { atomDropped.push(`${idx}:arrow`); return null }
          const nature = NATURES.has(a && a.nature) ? a.nature : 'fact'
          // fact_key：槽位替换的锚点。格式不合格一律丢弃（宁缺勿错）——
          // 一个拼错的键会让替换机制认不出来，而错误的表现是「静默不替换」。
          const fkRaw = String((a && a.fact_key) || '').trim().toLowerCase()
          const factKey = /^[a-z0-9][a-z0-9:_-]{2,48}$/.test(fkRaw) ? fkRaw : ''
          return { text, nature, subject: 'knowledge', ...(factKey ? { fact_key: factKey } : {}) }
        })
        .filter(Boolean)
        .slice(0, 8)
    : []
  // atoms 是检索的最小单元，被丢掉必须留痕，否则卡片会「看起来正常但没有原子」。
  if (atomDropped.length) console.error(`[memory-eternal] normalize drop ${atomDropped.length} atom(s) in "${title}": ${atomDropped.join(' ')}`)
  return { title, kind, tags, body, atoms }
}

export function parseCaptureJson(text) {
  // 解析的每个失败出口都留日志，不允许静默返回 null。
  if (!text) {
    console.error('[memory-eternal] parse skip: empty-text')
    return null
  }
  // 去掉可能的 ```json 围栏
  const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim()
  let parsed
  try {
    parsed = JSON.parse(cleaned)
  } catch {
    // 容错：截取第一个 { 到最后一个 }
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start < 0 || end <= start) {
      console.error(`[memory-eternal] parse skip: no-json-object len=${cleaned.length}`)
      return null
    }
    try {
      parsed = JSON.parse(cleaned.slice(start, end + 1))
    } catch (error) {
      // 这里通常意味着输出被 maxTokens 截断：JSON 尾部不完整。
      console.error(`[memory-eternal] parse skip: truncated-or-invalid-json len=${cleaned.length} tail=${JSON.stringify(cleaned.slice(-80))} err=${error?.message?.slice(0, 60) ?? '?'}`)
      return null
    }
  }
  if (!parsed || parsed.save === false) return { save: false }
  // 追加已有卡片：append_to 命中的优先级最高
  if (parsed.append_to) {
    const target = String(parsed.append_to).trim()
    const update = String(parsed.update || '').trim()
    if (target && update.length >= 10) return { append_to: target, update }
    console.error(`[memory-eternal] parse skip: append_to-incomplete target=${JSON.stringify(target)} updateLen=${update.length}`)
    return null
  }
  // 2026-11-20：一次最多 3 张（cards 数组）。同时兼容旧的单卡格式（save:true + title/body）。
  const raw = Array.isArray(parsed.cards) ? parsed.cards : (parsed.save ? [parsed] : [])
  const dropped = []
  const cards = raw.map((obj, idx) => {
    const card = normalizeCard(obj)
    if (!card) dropped.push(idx)
    return card
  }).filter(Boolean).slice(0, 3)
  if (dropped.length) console.error(`[memory-eternal] parse drop: ${dropped.length}/${raw.length} card(s) failed normalize (idx=${dropped.join(',')})`)
  if (!cards.length && raw.length) console.error(`[memory-eternal] parse skip: all ${raw.length} card(s) dropped`)
  return cards.length ? { cards } : { save: false }
}

/** 从会话事件里提取「增量片段」的可读对话文本（用户 + 助手）。 */
export function extractLastTurn(events, _turn) {
  const lines = []
  const pushMessage = (event) => {
    const data = event.data || event
    const message = data.message || data
    const role = message.role
    const content = message.content
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block.type === 'text' && block.text) lines.push(`${role === 'user' ? '用户' : '助手'}：${block.text}`)
      }
    } else if (typeof content === 'string' && content) {
      lines.push(`${role === 'user' ? '用户' : '助手'}：${content}`)
    }
  }
  for (const event of events) {
    const type = event.type
    const data = event.data || event
    if (type === 'user/message' || (type === 'message' && data.role === 'user')) {
      pushMessage(data)
    } else if (type === 'assistant/message' || type === 'assistant/chunk') {
      if (type === 'assistant/message') pushMessage(data)
      else if (data.chunk?.content) {
        const content = data.chunk.content
        if (typeof content === 'string') lines.push(`助手：${content}`)
        else if (Array.isArray(content)) {
          for (const block of content) {
            if (block.type === 'text' && block.text) lines.push(`助手：${block.text}`)
          }
        }
      }
    }
  }
  return lines.join('\n').trim()
}

/** 取增量事件：seq 大于 lastSeq 的 user/assistant 消息事件。 */
export function sliceNewEvents(events, lastSeq) {
  const out = []
  for (const event of events) {
    const seq = event.seq
    if (seq !== undefined && lastSeq !== undefined && seq <= lastSeq) continue
    const type = event.type
    if (type === 'user/message' || type === 'assistant/message') out.push(event)
  }
  return out
}

/** 解析当前模型路由：取第一个 provider 的旗舰模型（与驯兽师一致）。 */
/** 记忆侧「压缩产物」接口：确定性（无 LLM）从一段文本抽出结构化关键内容，供 harness 会话内压缩旧轮次时注入。 */
export function compressExcerpt(text, maxChars = 2400) {
  const lines = String(text || '').split(/\r?\n/).map((L) => L.trim()).filter(Boolean)
  const structured = lines.filter((L) => /^(#{1,6}\s|[-*]\s|\d+[.、)]\s|>|`|\[x\]|\[ \])/.test(L))
  const src = structured.length ? structured : lines
  let out = src.join('\n')
  if (out.length > maxChars) out = out.slice(0, maxChars).replace(/\n+$/, '') + '\n…（已压缩，细节见记忆库）'
  return out
}

/** 解析当前模型路由：取第一个 provider 的旗舰模型（与驯兽师一致）。 */
export async function resolveRoute(llm) {
  try {
    const providers = llm.listProviders()
    if (!providers || providers.length === 0) {
      console.error('[memory-eternal] resolveRoute skip: no provider registered')
      return null
    }
    const models = await llm.listModels(providers[0].id)
    if (!models || models.length === 0) {
      console.error(`[memory-eternal] resolveRoute skip: provider ${providers[0].id} lists no model`)
      return null
    }
    return { provider: providers[0].id, model: models[0].id }
  } catch (error) {
    console.error(`[memory-eternal] resolveRoute failed: ${error?.message || error}`)
    return null
  }
}

/**
 * 解析蒸馏用的候选路由列表（按优先级）。
 * 2026-11-20：单一路由在部分 provider 上会返回零文本（静默失败），
 * 因此给出有序候选，由调用方在拿到空文本时顺延。
 * @param {object} llm - dsh llm 服务
 * @param {Array<{provider:string,model:string}>} preferred - 优先尝试的路由（通常是当前默认模型）
 * @param {number} limit - 候选上限
 */
export async function resolveRouteCandidates(llm, preferred = [], limit = 3) {
  const out = []
  const seen = new Set()
  const push = (r) => {
    if (!r || !r.provider || !r.model) return
    const key = `${r.provider}/${r.model}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({ provider: r.provider, model: r.model })
  }
  for (const r of Array.isArray(preferred) ? preferred : []) push(r)
  try {
    const providers = llm.listProviders() || []
    for (const p of providers) {
      if (out.length >= limit) break
      try {
        const models = await llm.listModels(p.id)
        if (!models || models.length === 0) continue
        push({ provider: p.id, model: models[0].id })
      } catch (error) {
        console.error(`[memory-eternal] resolveRouteCandidates: provider ${p.id} probe failed: ${error?.message || error}`)
      }
    }
  } catch (error) {
    console.error(`[memory-eternal] resolveRouteCandidates: listProviders failed, using preferred only: ${error?.message || error}`)
  }
  if (!out.length) console.error('[memory-eternal] resolveRouteCandidates: no candidate route at all')
  return out.slice(0, Math.max(1, limit))
}

/**
 * 统一沉淀管线（两条通道共用，唯一实现）。
 *
 * 为什么要统一（2026-11-21）：原先 index.js 的 runCapture 与 capture-run.js 的
 * runStandaloneCapture 各写了一份「预筛 → 蒸馏 → append_to/新建 → 去重兜底」，
 * 连审核状态解析都有两个版本，签名还不一样。后果是改一处漏一处——比如主通道
 * 支持 {cards:[...]} 多卡输出后，独立进程通道仍只认旧的 {save:true}，新格式
 * 会掉进降级分支写成原文卡。同一语义只能有一处实现。
 *
 * 判定链（与原来主通道一致）：
 *   1. 文本短于 minChars            → skipped
 *   2. 无 llm / 无候选路由          → 原文卡（若 fallbackToRaw 为真）
 *   3. 逐候选路由蒸馏，空结果顺延   → 全失败时按 fallbackToRawOnLlmFailure 决定
 *   4. append_to → 追加到已有卡
 *   5. cards[]  → 逐张新建，去重命中则改为追加
 *
 * @param {string} vaultRoot - 库路径
 * @param {string} text - 待沉淀文本
 * @param {object} opts
 * @param {object|null} opts.llm - llm 服务（无则直接走原文卡）
 * @param {Array<{provider,model}>} opts.routes - 候选路由（有序）
 * @param {number} opts.maxTokens - 蒸馏输出上限
 * @param {number} opts.dedupThreshold - 词法去重阈值
 * @param {number} opts.minChars - 最小字符数
 * @param {string} opts.source - 来源标识（写入卡片的 source/submittedBy）
 * @param {(kind:string)=>string} opts.resolveStatus - 审核状态解析
 * @param {boolean} opts.useNeighbors - 是否把已有卡索引喂给模型判重
 * @param {boolean} opts.fallbackToRawOnLlmFailure - LLM 全失败时是否降级写原文卡
 * @param {(msg:string)=>void} opts.log - 日志回调
 * @returns {Promise<{action:string,written:number,deduped:number,paths:string[],route:string,reason?:string,degraded?:boolean}>}
 */
export async function runCapturePipeline(vaultRoot, text, opts = {}) {
  const {
    llm = null,
    routes = [],
    maxTokens = CAPTURE_MAX_TOKENS,
    dedupThreshold = DEDUP_THRESHOLD,
    minChars = CAPTURE_MIN_CHARS,
    source = '',
    resolveStatus = () => 'pending',
    useNeighbors = true,
    fallbackToRawOnLlmFailure = false,
    log = () => {},
    origin = '',
    onSkip = null,
  } = opts

  const stat = { action: 'skipped', written: 0, deduped: 0, paths: [], route: 'none' }
  const clean = String(text || '').trim()

  // 拒绝留痕（2026-11-21）：每一个「没写成卡」的分支都要把原因交出去，
  // 由调用方落盘。此前只有一行 console.log，宿主一重启就没了。
  //
  // onSkip 常是异步落盘（追加 JSONL），而 skip 分支是同步 return——
  // 直接 fire-and-forget 会让「返回 stat 之后立刻读文件」读到空（实测竞态）。
  // 这里把回调收集成 promise，在每个出口 flushSkips() 统一 await。
  const pendingSkips = []
  const notifySkip = (reason, detail) => {
    if (typeof onSkip !== 'function') return
    try { pendingSkips.push(Promise.resolve(onSkip({ reason, detail, origin, source }))) } catch { /* 留痕失败不影响主流程 */ }
  }
  const flushSkips = async () => {
    if (pendingSkips.length) await Promise.allSettled(pendingSkips.splice(0))
  }

  if (clean.length < minChars) {
    stat.reason = `text too short (${clean.length} < ${minChars})`
    log(`skip: ${stat.reason}`)
    notifySkip('too-short', `chars=${clean.length} < ${minChars}`)
    await flushSkips()
    return stat
  }

  // 原文卡：无 llm 或没有可用路由时
  const writeRaw = async (degraded) => {
    const out = await captureCard(vaultRoot, {
      kind: 'content',
      title: clean.replace(/\s+/g, ' ').slice(0, 40) || '未命名记录',
      tags: ['raw'],
      body: clean,
      source,
      status: resolveStatus('content'),
      submittedBy: source || 'unknown',
      severity: 'info',
      reason: 'AI 自动沉淀（原文卡）',
      origin,
    }, { threshold: dedupThreshold })
    if (out.ok) {
      stat.action = 'created'; stat.written = 1; stat.paths.push(out.path); stat.degraded = degraded
      log(`raw card written: ${out.path}`)
    } else if (out.duplicate) {
      await captureUpdate(vaultRoot, out.duplicate.path, clean.slice(0, 400), { threshold: dedupThreshold })
      stat.action = 'appended'; stat.paths.push(out.duplicate.path); stat.degraded = degraded
      log(`raw card deduped -> ${out.duplicate.path}`)
    } else {
      stat.action = 'failed'; stat.reason = String(out.reason || 'write failed')
      log(`raw card NOT written: ${stat.reason}`)
      notifySkip('write-failed', stat.reason)
    }
    await flushSkips()
    return stat
  }

  if (!llm || !routes.length) {
    log('skip distill: no llm or no route, writing raw card')
    return writeRaw(false)
  }

  const neighbors = useNeighbors
    ? await pickNeighbors(vaultRoot, { title: '', body: clean.slice(0, 400) }, 8)
    : []

  let result = null
  for (const route of routes) {
    log(`llm call: route=${route.provider}/${route.model} chars=${clean.length} maxTokens=${maxTokens}`)
    try {
      result = await summarizeTurn(llm, route, clean, {
        signal: AbortSignal.timeout(45000),
        existing: neighbors,
        maxTokens,
        // 内层（预筛/解析）与外层（全路由失败）各留一条，用前缀区分是哪一层拒的
        onSkip: (reason, detail) => notifySkip(`summarize/${reason}`, detail),
      })
    } catch (error) {
      log(`llm error: route=${route.provider}/${route.model} ${error?.message || error}`)
      result = null
    }
    if (result) { stat.route = `${route.provider}/${route.model}`; break }
    log(`retry: route=${route.provider}/${route.model} produced no parsable cards`)
  }

  if (!result) {
    if (fallbackToRawOnLlmFailure) {
      log('skip distill: all routes failed, falling back to raw card')
      return writeRaw(true)
    }
    stat.action = 'skipped'
    stat.reason = 'llm returned no parsable result on all routes'
    log(`skip: ${stat.reason}`)
    notifySkip('llm-no-result', `routes=${routes.map((r) => `${r.provider}/${r.model}`).join(',') || 'none'}`)
    await flushSkips()
    return stat
  }

  // 追加到已有卡
  if (result.append_to) {
    await captureUpdate(vaultRoot, result.append_to, result.update, { threshold: dedupThreshold })
    stat.action = 'appended'; stat.paths.push(result.append_to)
    log(`append_to: ${result.append_to}`)
    await flushSkips()
    return stat
  }

  const cards = Array.isArray(result.cards) ? result.cards : []
  if (!cards.length) {
    stat.action = 'skipped'
    stat.reason = `model judged not durable (save=${JSON.stringify(result.save ?? null)})`
    log(`skip: ${stat.reason}`)
    notifySkip('not-durable', `save=${JSON.stringify(result.save ?? null)} route=${stat.route}`)
    await flushSkips()
    return stat
  }

  log(`writing ${cards.length} card(s)`)
  for (const c of cards) {
    const out = await captureCard(vaultRoot, {
      kind: c.kind,
      title: c.title,
      tags: c.tags,
      body: c.body,
      atoms: Array.isArray(c.atoms) ? c.atoms : [],
      source,
      status: resolveStatus(c.kind),
      submittedBy: source || 'unknown',
      severity: 'info',
      reason: 'AI 自动沉淀（蒸馏卡）',
      origin,
    }, { threshold: dedupThreshold })

    if (out.ok) {
      stat.written++; stat.paths.push(out.path)
      log(`card written: ${out.path} (atoms=${Array.isArray(c.atoms) ? c.atoms.length : 0})`)
    } else if (out.duplicate) {
      stat.deduped++
      await captureUpdate(vaultRoot, out.duplicate.path, `${c.title}：${c.body.slice(0, 400)}`, { threshold: dedupThreshold })
      stat.paths.push(out.duplicate.path)
      log(`dedup hit: "${c.title}" -> ${out.duplicate.path}，改为追加更新`)
    } else {
      log(`card NOT written: "${c.title}" reason=${JSON.stringify(out)}`)
      notifySkip('card-not-written', `"${String(c.title || '').slice(0, 60)}" ${JSON.stringify(out)}`)
    }
  }
  stat.action = stat.written > 0 ? 'created' : (stat.deduped > 0 ? 'appended' : 'failed')
  await flushSkips()
  return stat
}
