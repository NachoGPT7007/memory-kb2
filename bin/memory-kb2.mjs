#!/usr/bin/env node
/**
 * memory-kb2 命令行入口 —— 给人用，不是给客户端用。
 *
 * MCP 服务负责「让 AI 检索记忆」，这个 CLI 负责「让你自己看库、建索引、排障」：
 * 建完索引想确认它真的生效了、查一条看看命中哪张卡、库有多大、链路自不自洽。
 *
 * 用法：
 *   memory-kb2 index                      建索引（沿用 MEM_VAULT）
 *   memory-kb2 search "候选池为什么是 80"   命令行检索，看命中与分数
 *   memory-kb2 stats                      库规模与索引状态
 *   memory-kb2 selfcheck [--serve]        本体体检
 *   memory-kb2 serve                      MCP stdio 服务（等同 src/server.mjs）
 */
import { spawnSync } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveVault, resolveDbPath } from '../src/paths.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = dirname(HERE)
const argv = process.argv.slice(2)
const cmd = argv[0] ?? 'help'

async function main() {
  switch (cmd) {
    case 'init': {
      if (argv.length !== 2 || !argv[1].trim() || argv[1].startsWith('-')) {
        throw new Error('用法：memory-kb2 init <新目录>')
      }
      const vault = resolve(argv[1])
      // 不覆盖已有目录，不对用户的默认 vault 或外部索引做隐式写入。
      await mkdir(vault, { mode: 0o700 })
      await mkdir(join(vault, '03-Knowledge'))
      await writeFile(join(vault, '.gitignore'), '.index/\n', { flag: 'wx' })
      const card = ['---', 'title: 工程卡修改后如何刷新检索', 'status: approved',
        'scope: [project:kb2]', '---', '', '## 结论', '',
        '在同一个终端设置 MEM_VAULT 指向本库，修改 Markdown 卡片后运行 memory-kb2 index 增量同步。', '',
        '## 验证', '', '用 memory-kb2 search "增量同步" 找到这张卡，再用 memory-kb2 stats 检查卡片数。', '']
      await writeFile(join(vault, '03-Knowledge', 'first-card.md'), card.join('\n'), { flag: 'wx' })
      console.log('已创建示例工程库 ' + vault + '\n请设置 MEM_VAULT 指向该目录，再运行 memory-kb2 index。')
      return
    }

    case 'index': {
      const mod = await import(join(ROOT, 'src/index.mjs'))
      // 默认增量（只处理新增/修改/删除的卡）；--full 强制全量重建。
      const wantFull = argv.includes('--full')
      const r = wantFull ? await mod.build() : await mod.sync()
      if (wantFull) {
        console.log(`索引已建：${r.nCards} 卡 / ${r.nAtoms} 原子 / ${r.nPost} 倒排项，avgdl=${r.avg.toFixed(1)}`)
      } else {
        console.log(`索引已同步：新增 ${r.added} / 更新 ${r.updated} / 删除 ${r.deleted} / 跳过 ${r.skipped}（${r.ms} ms）`)
        console.log(`总计：${r.nCards} 卡 / ${r.nAtoms} 原子 / ${r.nPost} 倒排项，avgdl=${r.avg.toFixed(1)}`)
      }
      console.log(`位置：${resolveDbPath()}（可随时删除重建）`)
      return
    }

    case 'search': {
      const q = argv.slice(1).join(' ').trim()
      if (q === '') {
        console.error('用法：memory-kb2 search "查询内容"')
        process.exit(2)
      }
      const { hybridQuery } = await import(join(ROOT, 'src/index.mjs'))
      // 与 MCP 服务同一条链路：两路召回 + RRF + 去重；没有查询向量时自动退回 BM25
      const limit = Number(process.env.MEM_CLI_LIMIT ?? 5)
      const titleW = Number(process.env.MEM_TITLE_W) || undefined
      const { mode, ranked } = hybridQuery(q, { limit, titleW })
      if (!ranked.length) {
        console.log(`「${q}」无命中`)
        return
      }
      console.log(`模式 ${mode} · ${ranked.length} 条\n`)
      ranked.forEach((r, i) => {
        const title = String(r.title ?? '').slice(0, 50)
        const match = r.hitAtoms?.find(a => a.nature !== 'title')
        const body = String(match?.text ?? r.text ?? '').slice(0, 90).replace(/\s+/g, ' ')
        console.log(`${String(i + 1).padStart(2)}. ${title}   [${(r.score ?? 0).toFixed(4)}]`)
        if (body) console.log(`    ${body}`)
      })
      return
    }

    case 'stats': {
      const { openIndex } = await import(join(ROOT, 'src/index.mjs'))
      const { db, N, avgdl } = openIndex()
      const cards = db.prepare('SELECT COUNT(*) c FROM cards').get()?.c ?? 0
      const archived = db.prepare("SELECT COUNT(*) c FROM cards WHERE status = 'deleted'").get()?.c ?? 0
      const postings = db.prepare('SELECT COUNT(*) c FROM postings').get()?.c ?? 0
      db.close()
      console.log(`卡片     : ${cards}（其中归档 ${archived}）`)
      console.log(`原子     : ${N}`)
      console.log(`倒排项   : ${postings}`)
      console.log(`avgdl    : ${avgdl.toFixed(1)}`)
      console.log(`库路径   : ${resolveVault()}`)
      return
    }

    case 'selfcheck': {
      const r = spawnSync(process.execPath, [join(ROOT, 'scripts/selfcheck.mjs'), ...argv.slice(1)], { stdio: 'inherit' })
      process.exit(r.status ?? 1)
    }

    case 'capture': {
      const { runStandaloneCapture } = await import(join(ROOT, 'src/capture/capture-run.js'))
      const args = argv.slice(1)
      let source = ''
      const parts = []
      for (let i = 0; i < args.length; i++) {
        if (args[i] === '--source') { source = args[++i] || ''; continue }
        parts.push(args[i])
      }
      let text = parts.join(' ').trim()
      if (!text || text === '-') {
        const chunks = []
        for await (const c of process.stdin) chunks.push(typeof c === 'string' ? Buffer.from(c) : c)
        text = Buffer.concat(chunks).toString('utf8')
      }
      if (!text.trim()) {
        console.error('用法：memory-kb2 capture <text|-> [--source TAG]')
        process.exit(2)
      }
      const r = await runStandaloneCapture(resolveVault(), text, { source: source || 'cli' })
      console.log(JSON.stringify(r))
      return
    }

    case 'hook': {
      const { runHookFromStdin } = await import(join(ROOT, 'src/capture/hook.js'))
      const agent = argv[1] || 'agent'
      try {
        const r = await runHookFromStdin(agent)
        if (process.env.MEM_HOOK_VERBOSE === '1') console.error(JSON.stringify(r))
      } catch (e) {
        if (process.env.MEM_HOOK_VERBOSE === '1') console.error(String(e?.message || e))
      }
      process.exit(0)
      return
    }

    case 'serve': {
      await import(join(ROOT, 'src/server.mjs'))
      return
    }

    default:
      console.log(`memory-kb2 —— 本地知识库检索

用法：
  memory-kb2 init <新目录>              新建独立知识库与首张工程卡
  memory-kb2 index [--full]             默认增量同步，--full 全量重建
  memory-kb2 search "查询内容"            命令行检索
  memory-kb2 stats                      库规模与索引状态
  memory-kb2 capture <text|-> [--source TAG]  显式沉淀一段文本/对话（默认待审核）
  memory-kb2 hook <source>              从 stdin 读取 hook payload 并自动沉淀（供会话结束 hook 调用）
  memory-kb2 selfcheck [--serve]        本体体检（--serve 含 MCP 往返，只对副本用）
  memory-kb2 serve                      MCP stdio 服务

环境变量：
  MEM_VAULT        知识库根目录
  MEM_CLI_LIMIT    search 返回条数（默认 5）`)
      if (cmd !== 'help' && cmd !== '--help' && cmd !== '-h') process.exit(2)
  }
}

main().catch((error) => {
  console.error(`错误：${error?.message ?? error}`)
  process.exit(1)
})
