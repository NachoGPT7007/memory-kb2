import path from 'node:path'
import os from 'node:os'
import fs from 'node:fs'

// 常量唯一真源（插件侧）。
//
// 为什么集中（2026-11-20 全量 debug 结论）：
//   DEDUP_THRESHOLD 在 5 个文件里各自写了 0.62；web 端口 7999 在 4 个文件里
//   各自写了 11 次。capture.js 明明导出了 DEDUP_THRESHOLD，capture-run.js 却
//   6 处写死字面量——同一个包内两套值。
//   更严重的是 lib/api.js 的配置回退值与 index.js 的 schema 默认值不一致
//   （captureMinChars: 200 vs 800），面板显示的值和实际运行值不同。
//
// 约定：新代码一律 import 本文件；schema 的 .default() 也用这里的常量。

/** 词法去重阈值（Jaccard bigram）。实测标定值，改动需重跑去重评测。 */
export const DEDUP_THRESHOLD = 0.62

/** 蒸馏单次输出上限（token）。900 装不下「最多 3 张卡 × 正文 300-800 字 + 3-8 atoms」，
 *  实测会写第二张卡中途截断，parseCaptureJson 拿到残缺 JSON 全批丢弃。 */
export const CAPTURE_MAX_TOKENS = 3000

/** 注入蒸馏的最小对话字符数。低于此值直接跳过，不调 LLM。 */
export const CAPTURE_MIN_CHARS = 800

/** 按任务沉淀的空闲阈值：连续空闲这么久才提炼一次。 */
export const CAPTURE_IDLE_MS = 300_000

/** 空闲阈值的下限（防止配成 0 导致每轮都触发）。 */
export const CAPTURE_IDLE_MIN_MS = 30_000

/** 每日蒸馏次数上限，防一次大扫荡烧光 token。 */
export const MAX_CARDS_PER_DAY = 60

/** 本地 web 面板端口。 */
export const WEB_PORT = 7999

/** 结构化工程案例卡（kb2_case）写入目录。旧卡主题目录不受影响。 */
export const CASE_ROOT = '09-Cases'

/** 召回注入条数默认值。 */
export const RECALL_LIMIT = 5

/** 召回摘要截断长度。 */
export const RECALL_SUMMARY_LEN = 130

/** 召回相关性阈值。 */
export const RECALL_MIN_SCORE = 2

/** 回收站保留天数。 */
export const RECYCLE_RETENTION_DAYS = 30

/** 被读取过的卡在检索时的弱加成系数（1 + alpha * ln(1+n)）。 */
export const FEEDBACK_ALPHA = 0.03

/** vault 兜底路径。
 *  插件侧唯一真源：index.js 的 vaultDir() 与 capture-run.js 的 defaultVaultDir()
 *  原先各写一份，DSH_HOME 语义一改就得改两处。
 *
 *  2026-11-24：与核心包 src/paths.mjs 的 resolveVault() 对齐同一顺序——
 *   1. MEM_VAULT        显式指定（与 MCP / CLI 同一变量名）
 *   2. MEMORY_VAULT_DIR 插件历史变量名，保留兼容
 *   3. $DSH_HOME/memory-vault  存在才用
 *   4. ~/.memory-vault  兜底，不依赖任何宿主
 *  顺序错开的后果很具体：插件把卡写进 A 库、MCP 从 B 库检索，
 *  表现为「刚沉淀的卡搜不到」，且两边都不报错。 */
export function resolveDefaultVault(env = process.env) {
  const explicit = String(env.MEM_VAULT || '').trim() || String(env.MEMORY_VAULT_DIR || '').trim()
  if (explicit) return path.resolve(explicit)
  const dshHome = env.DSH_HOME || path.join(os.homedir(), '.dsh')
  const dshVault = path.join(dshHome, 'memory-vault')
  try { if (fs.existsSync(dshVault)) return dshVault } catch { /* 探测失败走兜底 */ }
  return path.join(os.homedir(), '.memory-vault')
}
