// 记忆核心 · 独立进程沉淀管线（MCP / CLI / hooks 共用）。
//
// 复刻 index.js runCapture 的判定链（预筛→配额→LLM 蒸馏→新建/追加→词法兜底），
// 但 LLM 来源是 lib/llm-openai.js 的 OpenAI 兼容适配器而非 DSH llm 服务。
// 未配置 LLM 时降级：跳过蒸馏，直接把原文写成一张卡（kind/tool 或调用方指定），
// 保证「无 LLM 环境也能沉淀，只是不压缩」。

import path from 'node:path'
import { DEDUP_THRESHOLD, resolveDefaultVault } from './constants.js'
import os from 'node:os'
import fs from 'node:fs'
import { runCapturePipeline } from './capture.js'
import { createLlmFromEnv } from './llm-openai.js'

export function defaultVaultDir(env = process.env) {
  return resolveDefaultVault(env)
}

// 读取 DSH 设置的完整配置（写入的共享文件），使独立 web / MCP hook 捕获与 DSH 设置同步。
const CONFIG_FILE = 'memory-eternal-config.json'
export function configFilePath(env = process.env) {
  return path.join(env.DSH_HOME || path.join(os.homedir(), '.dsh'), CONFIG_FILE)
}
function readConfig(env = process.env) {
  try { return JSON.parse(fs.readFileSync(configFilePath(env), 'utf8')) } catch { return null }
}
function splitList(x) { return (Array.isArray(x) ? x : String(x || '').split(',')).map((s) => String(s).trim()).filter(Boolean) }

/**
 * 沉淀一段对话文本到 vault（独立进程通道：MCP / CLI / hooks）。
 *
 * 2026-11-21：判定链不再自己实现，改为调用 lib/capture.js 的 runCapturePipeline
 * ——与 DSH 主通道同一份代码。此前这里复刻了一份，导致主通道支持 {cards:[...]}
 * 之后本通道仍只认旧的 {save:true}，新格式会掉进降级分支写成原文卡。
 *
 * @returns {Promise<{ok:boolean, action:'created'|'appended'|'skipped'|'failed', path?:string, reason?:string, degraded?:boolean}>}
 */
export async function runStandaloneCapture(vaultRoot, text, { source = '', llm, env = process.env, minChars = 120 } = {}) {
  const clean = String(text || '').trim()
  if (clean.length < minChars) return { ok: false, action: 'skipped', reason: 'text too short' }

  // 自动审核：共享配置文件(DSH)优先，其次 env，默认 all（独立进程无 DSH settings）
  const resolveAuditStatus = (kind) => {
    const shared = readConfig(env)
    const mode = shared?.auditMode || env.MEMORY_AUDIT_MODE || 'all'
    const agents = shared?.auditExemptAgents ? splitList(shared.auditExemptAgents) : splitList(env.MEMORY_AUDIT_EXEMPT_AGENTS || '')
    const kinds = shared?.auditExemptKinds ? splitList(shared.auditExemptKinds) : splitList(env.MEMORY_AUDIT_EXEMPT_KINDS || '')
    const sub = source || 'agent'
    if (mode === 'none') return 'approved'
    if (agents.includes('__all__') || agents.includes(sub)) return 'approved'
    if (kinds.includes('__all__') || kinds.includes(kind)) return 'approved'
    return 'pending'
  }

  const llmClient = llm ?? createLlmFromEnv(env)
  let routes = []
  if (llmClient) {
    try {
      const providers = llmClient.listProviders() || []
      if (providers.length) {
        const models = (await llmClient.listModels()) || []
        if (models.length) routes = [{ provider: providers[0].id, model: models[0].id }]
      }
    } catch { /* 探测失败按无路由处理，走原文卡降级 */ }
  }

  const stat = await runCapturePipeline(vaultRoot, clean, {
    llm: llmClient,
    routes,
    dedupThreshold: DEDUP_THRESHOLD,
    minChars,
    source,
    resolveStatus: resolveAuditStatus,
    useNeighbors: true,
    // 独立进程是一次性调用，蒸馏失败不能把内容丢掉 → 降级写原文卡
    fallbackToRawOnLlmFailure: true,
    log: (m) => console.error(`[memory-capture] ${m}`),
  })

  const ok = stat.action === 'created' || stat.action === 'appended'
  return {
    ok,
    action: stat.action,
    path: stat.paths[0],
    reason: stat.reason,
    degraded: stat.degraded,
  }
}
