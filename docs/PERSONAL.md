# 从第一张工程卡到可复测的检索

先挑一个曾经花时间查过、下次还会用到的问题。让卡片记录结论、验证方法和适用项目。把当时真正会问的话另存为测试题。这样，换参数、改标题或替换旧方案后，都能检查检索有没有退步。

## 1. 在本地跑通

在源码根目录执行，以下命令适用于新目录。建议使用 Node.js 24，安装依赖后，建库和本页评测均可离线完成。

```bash
npm install
export MEM_VAULT="$HOME/my-engineering-notes"
unset MEM_INDEX MEM_INDEX_DIR
export MEM_VECTOR=0 MEM_RERANK=0
node bin/memory-kb2.mjs init "$MEM_VAULT"
node bin/memory-kb2.mjs index
node bin/memory-kb2.mjs search "增量同步"
```

预期找到「工程卡修改后如何刷新检索」。`init` 要求父目录存在，目标目录已存在时直接退出。它只建立首张卡和忽略 `.index/` 的 Git 规则。已有库跳过 `init`，直接设置 `MEM_VAULT`。不用插件也能完整执行上述步骤。

## 2. 按一次排障写一张卡

将以下合成示例保存为 `03-Knowledge/preview.md`。请用真实验证过的结论替换示例。不同项目复用同一端口时，给卡片写入不同的 `scope`。

```markdown
---
title: 文档站预览为什么打不开
status: approved
scope: [project:docs, domain:engineering]
---

## 结论

本地预览由 preview.toml 的 listen 设置控制，当前使用 8123 端口，修改后需重新启动预览进程。

## 验证

重启后看启动日志中的监听地址，再打开预览首页，确认显示当前提交生成的站点。

## 回滚

恢复上次可用的 preview.toml 并重启预览，再重复同一项检查。
```

默认只把指定小节下每行 30–400 字的内容作为正文原子。没有结构化原子且没有匹配的普通正文时会按段落兜底。混合短句与多个小节时，建议统一设置 `MEM_BODY_MIN` 和 `MEM_BODY_SECTIONS`，或直接使用 v2 `atoms`。例如下面这个可选配置适合短工程卡，最后两项改变切分规则，未计入第 3 节的对照实验。

```bash
export MEM_TOKENIZER=engineering MEM_BM25F=1
export MEM_BODY_MIN=2
export MEM_BODY_SECTIONS=排障,要点,结论,教训,根因,现象,原因,解决,修复,验证,注意,背景,方案,对比,步骤,决策,回滚,验收
node bin/memory-kb2.mjs index
node bin/memory-kb2.mjs search "8123"
```

- `engineering` 是分词选项，独立于服务自动选择的 Profile。它保留独立的 3–5 位数字和带点的文件名，去掉 ASCII 词末尾句点。年份也可能入库，单独的 `80` 仍会略过。
- `MEM_BM25F=1` 对标题与正文分字段累计分数，字段权重由 `MEM_BM25F_W_TITLE` 和 `MEM_BM25F_W_BODY` 设置。标题主导的概念库先看[历史对照](./TUNING.md)。
- 索引命令和 MCP 服务必须共享目录、分词和正文设置。修改后先运行 `index`，再重启对应 MCP 实例。已登记的写入设置变化会触发一次重建。回退时恢复原环境再运行 `index --full`。Markdown 无需转换。
- 在 MCP 中查询时可传 `{"query":"8123","scope":["project:docs"]}`。多个标签取并集。结果是候选卡，打开 `memory_get` 核对正文后再引用。只命中项目名时应允许回答「库里没有这条结论」。
- 结论被替换时，可编辑原卡并重新索引。v2 卡还可通过 `memory_update` 的 `close_atom` 停用旧事实。仅追加更新记录会保留历史，旧结论仍可能被搜到。

## 3. 重跑质量对照

```bash
npm run --silent bench:personal
# 可选，用本地另存的同结构标注集替换合成题
npm run --silent bench:personal -- /absolute/path/to/my-cases.json
```

[固定题集](../bench/personal-engineering.json)包含 30 张合成卡、60 道单目标题和 12 道无答案题。每组都从新的临时目录用 CLI 建库，启动独立 MCP 进程，逐题调用 `memory_search(limit=5)`。关闭向量、重排、反馈和结果缓存。只解析排名中的卡片路径，忽略同目录推荐。结果包含按组统计和从 1 开始的失败题号。

| 设置 | 首条命中 | 前三命中 | 前五命中 | MRR@5 | 无答案却返回候选 |
|---|---:|---:|---:|---:|---:|
| 默认分词，标题权重 3 | 38/60 | 53/60 | 57/60 | 0.7522 | 8/12 |
| 工程分词，标题权重 3 | 40/60 | 55/60 | 59/60 | 0.7856 | 8/12 |
| 工程分词，标题权重 1.3 | 48/60 | 56/60 | 59/60 | 0.8656 | 8/12 |
| 工程分词，BM25F 默认字段权重 | 50/60 | 57/60 | 60/60 | 0.8969 | 8/12 |

最后两组分别与第二组对比。MRR@5 对正确卡的名次取倒数，未进前五记零，仅在有答案题上取平均。负例只要返回任意候选就记一次，不能据此判定模型编造了答案。这里测量检索定位，生成答案、片段的事实完整性和真实库泛化仍需另测。短卡与多段依据另见 `npm test`。

小样本上，端口与错误码组首条从 2/8 提至 8/8，但 6 道相近主题的无答案题仍全部返回候选。仅增加词面匹配门槛会错过短标识符，不宜直接当作拒答标准。保留默认排序，先用自己的题库对照。

自建题库时，把 `cards` 写成 `{id,title,text}` 数组，`id` 用小写字母、数字和中划线。`cases` 的每项为 `{q,want,group}`，`want` 填卡片 id 或 `null`。同一主题留一部分题目到调参结束后再测。建议覆盖故障原词、口语改述、同名项目、旧配置和从未记录的细节。私人标注集放在仓库外。
