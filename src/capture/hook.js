// 记忆核心 · 会话结束自动沉淀 hook 入口（通用，供客户端 hook 或集成层调用）。
//
// 用法：
//   node bin/memory-kb2-hook.mjs <source>      或 memory-kb2 hook <source>
// stdin（JSON 对象；兼容常见客户端字段）：
//   { transcript_path }      Claude Code / Codex：会话记录文件（JSONL/JSON 兼容）
//   { transcriptPath }       Antigravity（camelCase）：会话记录文件
//   或直接给文本字段：text / last_assistant_message / prompt / context / lastUserInput
// 行为：提取最近对话 → runStandaloneCapture(vault, text, { source })。
//   source 作为写卡来源标签（如 claude / antigravity / codex）；静默失败，
//   错误不打断宿主 hook；会话文本过短（<120 字符）直接跳过。
import { promises as fs } from 'node:fs'
import { runStandaloneCapture, defaultVaultDir } from './capture-run.js'

const MIN_CHARS = 120

function textOf(msg) {
  if (!msg) return ''
  if (typeof msg === 'string') return msg
  const c = msg.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text').map((x) => x.text).join('\n')
  return msg.text || msg.message || ''
}

/** 读 transcript 文件并抽取最近对话文本。优先 JSONL 行解析，退回尾部文本。 */
export async function extractTranscript(transcriptPath) {
  let text
  try { text = await fs.readFile(transcriptPath, 'utf8') } catch { return '' }
  if (!text.trim()) return ''
  text = text.replace(/^\uFEFF/, '')
  const lines = text.split('\n').filter(Boolean)
  const parts = []
  let structured = 0
  for (const line of lines.slice(-400)) {
    let rec
    try { rec = JSON.parse(line); structured++ } catch { continue }
    const msg = rec?.message ?? rec
    const t = textOf(msg)
    if (t && t.trim().length > 4) {
      const role = rec?.message?.role || rec?.role || 'msg'
      parts.push(`${role}: ${t.trim()}`)
    }
  }
  if (structured >= 1 && parts.length) return parts.slice(-30).join('\n\n')
  return text.replace(/\r/g, '').replace(/\u0000/g, '').slice(-6000)
}

/** 从 hook payload 中取对话文本。 */
export async function conversationFromPayload(payload) {
  if (typeof payload === 'string') return payload
  if (!payload || typeof payload !== 'object') return ''
  const tp = payload.transcript_path || payload.transcriptPath
  let conversation = ''
  if (tp) { try { conversation = await extractTranscript(tp) } catch { /* 静默 */ } }
  if (!conversation || conversation.trim().length < MIN_CHARS) {
    conversation = payload.last_assistant_message || payload.lastUserInput || payload.prompt || payload.context || payload.text || ''
  }
  return String(conversation || '')
}

/** 执行一次 hook 沉淀；返回 runStandaloneCapture 的结果。 */
export async function runCaptureHook({ agent = 'agent', payload, env = process.env } = {}) {
  const conversation = await conversationFromPayload(payload)
  if (!conversation || conversation.trim().length < MIN_CHARS) {
    return { ok: false, action: 'skipped', reason: 'text too short' }
  }
  const vault = env.MEM_VAULT && String(env.MEM_VAULT).trim() ? env.MEM_VAULT : defaultVaultDir(env)
  return await runStandaloneCapture(vault, conversation, { source: agent, env })
}

/** 读取 stdin（带超时，避免 hook 长时间挂住宿主）。 */
export function readStdin(stream = process.stdin, timeoutMs = 2000) {
  return new Promise((resolve) => {
    let buf = ''
    let done = false
    const finish = () => {
      if (done) return
      done = true
      try { stream.pause && stream.pause() } catch { /* ignore */ }
      resolve(buf)
    }
    stream.setEncoding('utf8')
    stream.on('data', (c) => { buf += c })
    stream.on('end', finish)
    stream.on('error', finish)
    setTimeout(finish, timeoutMs)
  })
}

/** 从 stdin 读取 payload 并执行 hook（bin 入口共用）。 */
export async function runHookFromStdin(agent = 'agent', { env = process.env, stream = process.stdin } = {}) {
  const raw = await readStdin(stream)
  if (!raw || !raw.trim()) return { ok: false, action: 'skipped', reason: 'empty stdin' }
  let payload = raw
  try {
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object') payload = parsed
  } catch { /* 非 JSON 按纯文本处理 */ }
  return await runCaptureHook({ agent, payload, env })
}
