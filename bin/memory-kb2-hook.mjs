#!/usr/bin/env node
// memory-kb2-hook —— 通用「会话结束自动沉淀」hook 入口（独立的 bin 别名）。
// 用法：memory-kb2-hook <source>    （source 作为写卡来源标签，如 claude / antigravity）
// stdin：JSON（transcript_path / transcriptPath / 文本字段）；静默失败，始终退出 0。
import { runHookFromStdin } from '../src/capture/hook.js'

const agent = process.argv[2] || process.env.MEM_HOOK_AGENT || 'agent'
runHookFromStdin(agent)
  .then((r) => { if (process.env.MEM_HOOK_VERBOSE === '1') console.error(JSON.stringify(r)) })
  .catch((e) => { if (process.env.MEM_HOOK_VERBOSE === '1') console.error(String(e?.message || e)) })
  .finally(() => process.exit(0))
