# bench/

在仓库根目录执行 `npm run --silent bench:personal` 即可复测本地检索。`eval-personal.mjs` 使用随仓库发布的 `personal-engineering.json`，通过 MCP 验证目标路径，输出 Hit@1/3/5、MRR@5、负例返回数和失败题号。可传入仓库外的同格式 JSON。见[样本、对照与局限](../docs/PERSONAL.md)。

## 其他四组历史实验

下表中的脚本依赖未随仓库发布的标注集或语料，其中标注集含真实卡片标题（个人内容），**不随仓库发布，也不对外提供**。没有对应数据时脚本无法直接运行。

| 脚本 | 需要什么数据 | 度量什么 |
|---|---|---|
| `eval-engineering.mjs` | `cases-engineering.json`（64 条人工标注，工程库） | top1 / top3 |
| `eval-precision.mjs` | PrecisionMemBench 数据集 | 断言式通过率 |
| `eval-wiki.mjs` | 法学 vault 副本或任意索引 | 概念名 recall、正文细节命中 |
| `eval-coderag.mjs` | CodeRAG-Bench `repoeval` 数据集（上游仓库下载） | nDCG@10 |

## 用于自测时

换成自己的标注集，格式见 `eval-engineering.mjs` 顶部注释：每条 `{ "q": "查询", "aliases": ["目标卡标题片段"] }`。

几点经验（来自本项目的实测）：

- **样本量 < 50 不下结论**。15 条时看到 +7pp，扩到 59 条变成打平
- **一次只改一个变量**，否则结论互相污染
- **评测输入必须与生产一致**：喂重排模型 40 字碎片会让结论反转 17pp
- **空断言是最强的断言**：「不该返回什么」比「该返回什么」更能暴露问题
