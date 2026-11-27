# dsh-session-content-search

[![npm version](https://img.shields.io/npm/v/dsh-session-content-search.svg)](https://www.npmjs.com/package/dsh-session-content-search)
[![license](https://img.shields.io/npm/l/dsh-session-content-search.svg)](LICENSE)
[![DSH](https://img.shields.io/badge/DSH-0.2.2--rc.5-4b5563)](https://github.com/deepseek-ai/DeepSeek-Harness)
[![install](https://img.shields.io/badge/dsh%20plugin%20add-dsh--session--content--search-5b8def)](#安装)

在 DeepSeek Harness 的输入框里按**正文**找旧会话、按**文件名**找工作区文件、可选按**文件正文**搜内容——选中即插入 `@` 引用。

**在 设置 → 搜索 里配置。** 三个开关（会话正文 / 文件名 / 文件正文）、可勾选的文件后缀清单、可勾选的「跳过哪些目录」、可选的索引范围，都在那一页；改完保存即时生效，不需要重启。

[English](#english) · [插件设置](#设置) · [实现](#实现) · [限制](#已知限制)

## 为什么需要它

| 能力 | DSH 自带 | 本插件 |
| --- | --- | --- |
| `@` 引用会话 | 只能按标题 / 会话 id / 目录匹配 | ✅ 按**会话正文**搜（中文可用） |
| `@` 引用文件 | 按文件名模糊匹配（当前工作区） | ✅ 文件名/路径，跨全部工作区 |
| 按文件**内容**搜索 | 无 | ✅ 可选（默认关闭），自选文件后缀 |
| 搜索结果的下一步 | 打开/跳转 | ✅ 直接落成 `@` 引用芯片 |

内置全文索引出厂关闭，且分词器把一整段中文当成一个词，搜不到句子中间——所以会话这块得自己做。

## 安装

```bash
dsh plugin --profile <profile> add dsh-session-content-search
```

或在 **插件 → 添加插件** 里输入包名安装并启用。Host 模块变更后需要重启 DSH；之后只改设置是热生效的。

## 用法

1. 在任意会话（包括刚新建的空会话）输入 `@`，接着打词：`@lorawan`、`@定时任务`、`@decrypt`。
2. 菜单顶部先出现「按内容匹配的会话」，下面是「匹配的文件」。
3. ↑/↓ 选择，回车插入引用芯片；继续打字会重新搜。
4. 目录浏览不会被抢占：`@"引号路径"`、Tab 下钻、或以 `/` 结尾的输入，只由内置菜单列目录。

## 设置

**设置 → 搜索**（`settings.section`）：

| 项 | 默认 | 说明 |
| --- | --- | --- |
| 会话正文 | 开 | 搜历史会话里的发言 |
| 文件名 | 开 | 按文件名/路径搜工作区文件 |
| 文件正文 | **关** | 搜文件里的文字；开启后会把勾选后缀的文件读一遍 |
| 索引的文件后缀 | 48 项 | 常用文档、代码和配置后缀（md / txt / ts / js / jsx / mjs / json / yaml / toml / ini / env / py / go / rs / java / kt / c / h / cpp / sh / ps1 / sql / html / css / php / vue…）；可全选/清空/恢复默认，也可自己加 |
| 跳过哪些目录 | 43 项全勾 | 依赖与三方库（node_modules / vendor / third_party / external / library / thinkphp…）、构建产物（dist / build / obj / target…）、缓存与运行时（cache / tmp / logs / runtime…）逐项可取消勾选，也可自己加；点开头的目录（.git、.venv 等）始终跳过 |
| 索引范围 | 默认全部 | 默认索引全部已登记工作区 + 每个会话所在目录；可打开「只索引我指定的目录」并列出路径 |

关闭「文件正文」时会删除正文索引（它是派生缓存），重新开启需要重建。后缀清单在关闭时也照常显示，只是置灰并标注"打开「文件正文」后生效"——可以先挑好类型再开开关。

「跳过哪些目录」影响两条索引：取消勾选 `vendor` 就会把 vendored 代码也收进来（文件名索引也会变大），全部取消意味着连 `node_modules` 都走。上传目录（`uploads`）默认**不**跳过，需要干净结果就自己加一条。

## 实现

- **会话**：读已存会话的对话文本（只取人打的字和模型回答，剔除工具参数/输出与 Harness 运行时通知），切「英文词 + 中文二元字组」进 SQLite FTS5。
- **文件名**：`readdir` 遍历目录，只记路径；路径本身切词进索引，所以按目录名也能找到里面的文件。
- **文件正文**（可选）：只读勾选后缀且未超过 128KB 的文件；二进制嗅探、`@generated`/`DO NOT EDIT`/单行压缩产物跳过；只存分词结果，不存正文副本，命中片段在查询时现读文件。
- **增量**：会话按 persistence revision、文件名按路径集合差集、文件正文按 mtime+大小判断变化。
- **存储**：`$DSH_HOME/storages/session-content-search/`（`index.sqlite` + `settings.json`），全部是派生缓存，删掉会重建。
- **无第三方依赖**，不需要构建步骤。

## 已知限制

- 单字查询返回空：索引是「英文词 + 中文二元字组」，至少两个字。
- 二元字组是 AND 语义，`定时任务` 可能命中把「定时」「任务」分开说的文本，只是排序靠后。
- 文件行只列**当前会话目录下**的文件：`@路径` 按会话目录解析，别的目录插进去会指错地方。
- 同一文件可能同时出现在本插件分组和内置 `@` 文件分组里。
- 新建/修改的文件最多 5 分钟（文件名）或 10 分钟（正文）后进入索引，搜索时会顺带触发刷新。
- Office / PDF 是压缩容器，正文索引不支持——需要额外解析器。

## English

Type `@` in the DeepSeek Harness composer to find earlier sessions by their message text, workspace files by name, and — when you switch it on — text inside files, then insert the hit as an `@` reference.

- **Session messages**: on by default. A private FTS5 index over what people typed and what the model answered, segmented into ASCII words plus CJK character bigrams, so unspaced Chinese is searchable.
- **File names**: on by default. A `readdir` walk that records paths only; nothing is opened.
- **File contents**: off by default. When enabled, only the ticked extensions are read (≤128 KB), binary and machine-generated files are skipped, and only tokens are stored — excerpts are read from disk when you search.
- Works from **Settings → Search**: three switches, a tickable extension list, and root directories. Nothing needs a rebuild step; the plugin ships as plain JavaScript with no dependencies.

## License

MIT
