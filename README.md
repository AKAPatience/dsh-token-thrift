# Token Thrift（`dsh-token-thrift`）

[![GitHub](https://img.shields.io/badge/GitHub-AKAPatience%2Fdsh--token-thrift-181717?style=flat-square&logo=github)](https://github.com/AKAPatience/dsh-token-thrift) [![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg?style=flat-square)](LICENSE)

一个仅 Host 侧、零第三方依赖的 DeepSeek Harness（DSH）插件：**在工具结果写入会话之前**给它做确定性的瘦身，让之后每一次模型请求都少带一些无用文字。任何有损路径（裁剪或去重折叠）都先由宿主把**完整原文**写入本地 spill 文件，替代文本里一定带有可 `read`/`grep` 的路径；spill 不可用或写入失败时不折叠、不裁剪。

> 运行环境：DSH `0.3.0-rc.4`、`0.3.0-rc.5` 与 `0.4.0-rc.1` 实测可用（`engines.dsh: ^0.3.0-rc.4 || ^0.4.0-rc.1`）。行 id：`token-thrift`。当前版本：`1.2.0`。

### English overview

Token Thrift is a **host-only, zero-dependency DeepSeek Harness (DSH) plugin** that cuts the tokens tool results send back to the model. It (1) minifies JSON whitespace losslessly, (2) encodes uniform flat-object arrays as a compact table, (3) recoverably trims oversized JSON or text — keeping the head and tail and rescuing error-like lines, and (4) folds byte-identical results within a session into a one-line pointer. The budget adapts to context pressure. Every lossy path saves the complete original through the host spill store first; if that is unavailable or the output would not get meaningfully smaller, it leaves the result untouched. It makes no network requests and no model calls. Check savings with the `token_thrift` tool: `{"action":"status"}`. Full details below are in Chinese.

## 它做什么

| 机制 | 信息/体积 | 何时触发 | 说明 |
| --- | --- | --- | --- |
| JSON 压缩空白 | 逐字节保真（无损） | 整段输出是 JSON 对象/数组且确有收益 | 用词法扫描只去掉字符串外的空白；字符串内容、转义、重复键、数字字面量（如 `9007199254740993`、`1.50`、`1e3`、`-0`）原样保留 |
| 同构数组表格编码 | 信息无损，但**解析后的结构改变** | 数组 ≥ `tabularMinRows`（默认 8）行、每行都是键集相同的扁平对象，且文档中所有数字字面量都能被 JS 精确往返 | 变成 `{"__token_thrift_table__":{"cols":[...],"rows":[[...],...]}}`（仍是合法 JSON，键只写一次）；按 `cols` 把每行转置回对象即可还原数组，`JSON.parse` 结果本身不再等于原数组 |
| JSON 摘要裁剪 | 有损，可恢复 | 无损处理后仍超过预算，且数字字面量安全 | 输出仍是合法 JSON：`{"__token_thrift__":{"trimmed":true,"full_result":"<spill 路径>"},"data":<保留前缀的裁剪值>}`；被省略的数组项/对象键分别用 `{"__thrift_omitted_items__":N}`、`"__thrift_omitted_keys__":N` 计数，过长字符串截断并标注。含不安全数字（超出 `2^53-1` 的整数、`1.50`/`1e3`/`-0` 等非规范写法）时**不做**解析式摘要，退回文本窗口 |
| 文本窗口裁剪 | 有损，可恢复 | 非 JSON 文本超过预算，或 JSON 因数字不安全不能做摘要 | 保留开头若干行 + 结尾若干行；被省略中段里像报错的行会被救回并带原行号（`  L250: ERROR ...`）；单行超长文本退化为首尾字符窗口；末尾给出 spill 路径 |
| 重复结果折叠 | 有损（指向前文，带恢复路径） | 同一会话、窗口内（默认 120 秒）出现字节完全相同的输出，且能给出可读 spill 路径 | 第二次只留一行 `[token-thrift] Duplicate result omitted: ...` 指针：写明前一次的工具名、距今秒数、估算 token 与 `Full original saved at: <路径>`。首次结果已走有损裁剪时复用它的 spill；首次只是无损/未改写时，在折叠前先把本次原文落盘，落盘失败则不折叠 |
| 自适应预算 | — | 每次处理与查询状态时 | 读取 `ctx.tokenMeter.contextPressure()`：压力 ≥ 0.6 时预算 ×0.5，≤ 0.25 时 ×1.5；没有该服务或读取失败则用固定预算 |

**先存原文，再裁剪**：有损路径会先调用 `ctx.spillStore.saveText()` 把**完整原文**写入宿主管理、仅当前用户可读（`0600`）的 spill 文件；返回的 `locator` 会写进替代文本或去重指针。spill 不存在、写入失败或执行已取消时，有损裁剪/折叠直接放弃（若同时有无损收益，仍交付无损结果）。已经带有本插件或内置压缩标记的输出不会二次处理。

**永不更差门槛**（有损裁剪）：替代文本的估算 token 必须同时满足 ① 严格小于原工作文本；② ≤ `keepRatio`（默认 0.8）× 原工作文本；③ 至少省下 `minSavedTokens`（默认 100）。任一不满足就原样放行，不浪费一次读取，也尽量不让模型为了一点点节省而多读一次文件。

**不改写历史**：监听的是 `tools/post-execute` 瀑布，只替换本次新结果的模型可见内容；不会重写会话里已经存在的消息，不增加模型调用，不访问网络。因为替换发生在结果写入会话日志之前，日志里记录的是瘦身后的内容；有损路径的完整原文只在 spill 文件里。

## 安装与使用

### 从 npm 安装（推荐）

包名：`dsh-token-thrift`（[npm 包页面](https://www.npmjs.com/package/dsh-token-thrift)）。插件是纯 ESM JavaScript，无第三方依赖、无安装脚本、无需构建，装完即生效。

```powershell
# 安装到 web profile（例如 DSH Web）；桌面端把 web 换成 desktop
dsh plugin --profile web add dsh-token-thrift
```

### 从 GitHub 安装（备选）

仓库地址：<https://github.com/AKAPatience/dsh-token-thrift>。插件是纯 ESM JavaScript，无第三方依赖、无安装脚本、无需构建，装完即生效。

```powershell
# 安装到 web profile（例如 DSH Web）；桌面端把 web 换成 desktop
dsh plugin --profile web add github:AKAPatience/dsh-token-thrift
```

也可以在 DSH 的 Plugins 页面用 **Add plugin** 填入 `github:AKAPatience/dsh-token-thrift`，或让 Agent 调用 `plugin_manager` 的 `install_bundle`（目标为 GitHub 安装 spec 或本地插件目录）。从 GitHub 源码安装时，DSH 会拉取仓库 `main` 分支的提交；需要可复现安装时请锁定到某个 commit 或 Release v1.2.0。

> npm 已发布 `dsh-token-thrift@1.2.0`（2026-12-27）。优先使用上面的 npm 安装命令；GitHub 源码安装保留作为备选。`1.2.0` 只调整了兼容声明与文档、没有改运行时代码：它把兼容范围扩展到 `0.4.0-rc.1` 所在的 `0.4.x` 线，同时保留对 `0.3.0-rc.4` / `0.3.0-rc.5` 的支持；使用 DSH `0.4.0-rc.1` 的 profile 需要 `1.2.0` 或更新版本。

### 本地开发目录安装

在 DSH 的 Plugins 页面用 **Add plugin** 选择本插件目录，或让 Agent 调用 `plugin_manager`（`target` 填插件目录的绝对路径）：

```json
{ "action": "install_bundle", "target": "<本插件的绝对路径>" }
```

**本机状态（2026-12-27）**：`desktop` profile 通过 `link:` 加载本地工作区目录，bundle 已选中且 `enabled: true`；工作区版本已更新为 `dsh-token-thrift 1.2.0`。历史实测在 DSH `0.3.0-rc.5` 上监听生效；新版本的 `0.4.0-rc.1` 兼容性在隔离 profile 中验证，见下方“实测与验证”。

安装后无需任何命令，监听立即对新产生的工具结果生效。若 profile 启用了 `@noob-stupid/dsh-plugin-console` 这类工具治理，新注册的非宿主工具初始会被目录化隐藏；让模型调用 `plugin_console_tool_search` 搜索 `token_thrift`，再调用 `plugin_console_tool_activate`（`names: ["token_thrift"]`），下一步起就会出现在工具表里。**不激活该工具也不影响裁剪监听。** 查看/重置节省情况只需让模型调用内置小工具 `token_thrift`：

```json
{ "action": "status" }   // 默认动作：本会话估算节省量、分类计数、按工具排行、有效预算、跳过原因与当前配置
{ "action": "reset" }    // 清零本会话计数与去重缓存
```

`status` 关键字段：

- `estTokensSaved`：本会话被移除的估算 token 数（按“结果进入上下文时少掉的量”单次计，不会假装乘上后续请求次数）；
- `byKind` / `estTokensSavedByKind`：`lossless`、`compact`（有损裁剪）、`dedupe` 三类事件数与各自节省量；
- `topTools`：贡献最大的 5 个工具；
- `effectiveBudget`、`pressure`（`ratio` / `factor` / 四个阈值）：此刻该会话真正生效的预算与自适应状态，便于核对为什么这次被裁剪或没被裁剪；
- `spillAvailable`、`meterAvailable`：宿主是否提供 spill 存储、上下文压力读数；
- `skips`：按原因累计的未节省次数，如 `skipTool`、`errorResult`、`nonText`、`underBudget`、`gateRejected`、`pruneUnavailable`、`spillUnavailable`、`spillFailed`、`tooLarge`、`alreadyMarked`、`dedupeNoSpill`、`dedupeSpillFailed`、`dedupeNoticeTooLarge`、`notAccepted`；`lastDecision` 给出最近一次工具结果的结局（`saved` + `kind`，或 `skipped` + `reason`）；
- `note`：明确说明这是启发式估算，不是供应商账单。

### 配置

在安装后的 `token-thrift` 行上设置 `config`（例如在 profile 的用户补丁层按行 id 覆写，或通过 Plugins 页面的配置入口）。所有键都可省略；数值越界会被钳制而不是让插件加载失败。

| 键 | 默认 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 总开关（关闭后不注册监听和工具） |
| `maxResultTokens` | `1600` | 有损裁剪的目标预算（启发式 token）；有效预算还会乘压力倍率 |
| `minSavedTokens` | `100` | 有损裁剪的最小绝对节省量 |
| `minLosslessSavedTokens` | `8` | 无损变换的最小节省量 |
| `keepRatio` | `0.8` | 有损裁剪后 ≤ 原工作文本 × 该比例 |
| `headRatio` | `0.55` | 保留预算中分给开头的比例（其余给结尾） |
| `maxErrorLines` | `20` | 从中段救回的报错类行上限（0 关闭） |
| `errorLineMaxChars` | `240` | 每条救回报错行的最大字符数 |
| `keepErrorResults` | `true` | 跳过 `isError: true` 的工具结果 |
| `skipTools` | `["read","read_image","skill","token_thrift"]` | 永不处理这些工具；`token_thrift` 始终在内 |
| `losslessJson` | `true` | 是否做 JSON 空白压缩（词法级，始终保真） |
| `tabularJson` | `true` | 是否做同构数组表格编码（信息无损、结构改变；数字不安全时自动跳过） |
| `tabularMinRows` | `8` | 表格编码所需最少行数 |
| `tabularMinSavedTokens` | `40` | 表格编码的最小节省量 |
| `dedupe` | `true` | 是否折叠窗口内的完全重复输出 |
| `dedupeWindowMs` | `120000` | 去重窗口（毫秒；滑动：命中后刷新时间） |
| `dedupeMinTokens` | `60` | 小于此估算值的输出不做去重 |
| `adaptive` | `true` | 是否按上下文压力缩放预算 |
| `lowPressure` / `highPressure` | `0.25` / `0.6` | 低压、高压阈值（压力 = `pressureTokens / contextWindow`） |
| `lowFactor` / `highFactor` | `1.5` / `0.5` | 低于低压时预算乘数 / 高于高压时预算乘数 |
| `maxSpillChars` | `2000000` | 超过此字符数的结果直接放行，不处理 |
| `verbose` | `false` | 额外日志（有损成功时始终会打一行 info 日志） |

## 实测与验证

- **发布前复验（2026-12-27，DSH `0.4.0-rc.1`）**：在隔离的 `headless` profile 中用 DSH `0.4.0-rc.1` 官方运行时、Node `24.22.3` 和只负责发出工具调用的本地 mock 模型完成四轮真实工具结果验证（`link:` 安装 `1.2.0`；未改动本机正在使用的 `desktop` profile）。四轮结果分别是：59,008 字符的大 JSON 被转为 8,798 字符、带 `full_result` spill 路径的可解析摘要；同一输出再次返回时变成 311 字符的重复指针；4,157 字符的小 JSON 经无损表格编码为 2,241 字符；`token_thrift status` 返回 `ok: true`、`spillAvailable: true`、`meterAvailable: true`，记录 `events: 3`（`lossless: 1`、`compact: 1`、`dedupe: 1`），估算节省 28,816 tokens。`node --check` 通过，`node --test` 47/47 通过。这是真实 DSH 管线的工具输出验证，mock 模型只替代了模型响应；节省量仍是插件估算，不是供应商账单。
- **历史复验（2026-12-25，DSH `0.3.0-rc.5`）**：`node --check` 通过，`node --test` 47/47 通过；在本机已安装的 `desktop` profile 中，升级后的宿主仍将长工具输出裁剪为带 spill 路径的纯文本窗口，并成功处理了本会话中后续的工具结果，说明 1.1.0 与 `0.3.0-rc.5` 兼容；1.2.0 未改运行时代码。
- **单元测试**：`node --test` 共 47 个用例全部通过，覆盖：无损 JSON 词法压缩、大整数与非规范数字不被改写、`__proto__` 自有键安全保留、表格编码往返、合法 JSON 摘要、超长字符串、病态深层嵌套、文本窗口与错误行救援、单行字符窗口、阈值门槛、去重（未改写首次结果被记住；折叠前落盘；落盘失败不折叠；已裁剪首次结果复用其 spill 路径；边界大小不重复落盘）与窗口过期、跳过 `read`/报错/图片/value 替换/block、spill 失败降级、自适应预算、状态可解释性（有效预算、压力、跳过原因、lastDecision，查看账本本身不污染计数）、不安全数字 JSON 退回文本窗口时日志分类正确、跨会话统计与重置、宿主接线（`apply` 注册的监听与工具契约）。
- **合成样例演示**（`node scripts/bench.mjs`，默认配置、生成的数据，仅说明机制强度，不代表任何真实会话）：

| 样例 | 处理前估算 token | 处理后估算 token | 降幅 | 路径 |
| --- | ---: | ---: | ---: | --- |
| 300 行格式化商品 JSON | 11431 | 1428 | 87.5% | 表格编码后仍超预算 → JSON 摘要 |
| 400 条嵌套订单 JSON 报表 | 70857 | 1569 | 97.8% | JSON 摘要（保留前缀，可 `JSON.parse`） |
| 800 行构建日志（中段含报错） | 18463 | 1102 | 94.0% | 文本窗口 + 报错行救回 |
| 同一份日志 12 秒后再次返回 | 18463 | 69 | 99.6% | 去重指针（含 spill 路径） |

- **面向运行中 DSH 的静态核对**：用 `cordis_inspect` 确认当前版本 `0.3.0-rc.4` 的 `tools/post-execute` 瀑布签名、`spillStore.saveText` / `tokenMeter.contextPressure` / `tools.register` 契约；并用安装包内 `@deepseek-ai/dsh-tools` 自身的 `assertSupportedJsonSchema`、`validateJsonSchemaValue` 校验了本插件 `token_thrift` 的 `parameters` 与 `output.schema`（与官方 `defineTool` 生成的形状一致）。`npm pack --dry-run` 确认打包含全部运行时文件、清单、locale、图标、README、测试与演示脚本。
- **真实宿主验证（2026-12-25，本机 `desktop` profile，DSH `0.3.0-rc.5`，安装后的同一会话）**：首次调用因无审批通道失败；用户确认安装后重试 `plugin_manager install_bundle`，返回 `stage: enable`、`application: applied`、`enabled: true`、`warnings: []`，profile 的 `package.json` 中可见 `dsh-token-thrift: link:...plugins/dsh-token-thrift` 且 bundle 已选中。随后在当前会话实际观察到：
  1. `cordis_inspect Tool.listTools`（全量约 1.68 万估算 token）的返回被替换为合法 JSON 摘要：`{"__token_thrift__":{"trimmed":true,"full_result":"...\\727de3825b17-cordis_inspect.txt"},"data":{...}}`，省略项/键分别以 `__thrift_omitted_items__`、`__thrift_omitted_keys__` 计数，完整原文可由 `full_result` 路径读取。
  2. `cordis_inspect Service.listService` 的 `referencedTypes` 数组被无损表格编码为 `__token_thrift_table__{cols,rows}`，其余内容原样保留。
  3. 420 行 `pwsh` 日志输出被裁剪为前 25 行 + 后 20 行，中段救回 `L257: ERROR [worker-7] connection refused ...` 与 `L258: Traceback ...` 两行，末尾给出 `Full original saved at: ...\\f0f6c951e7dc-pwsh.txt`。
  4. 约 4 秒后原样重跑同一命令，返回一行 `[token-thrift] Duplicate result omitted: identical to the earlier "pwsh" result from 4s ago in this session (9235 est. tokens). Full original saved at: ...\\f0f6c951e7dc-pwsh.txt ...`，没有再写第二份 spill。
  5. 12 行同构 JSON（`pwsh` 输出）被无损表格编码，工具返回中直接可见 `__token_thrift_table__`。
  6. 当前 profile 的 `plugin-console` 工具治理会把新工具先放入目录；调用 `plugin_console_tool_search` 找到 `token_thrift` 并用 `plugin_console_tool_activate` 激活后，`cordis_inspect Tool.listTools` 的完整结果中确认出现 `token_thrift` 工具定义（与 `defineTool` 产物同形）。插件图标与中英文 `meta` 已按清单导出并通过 XML/JSON 校验，但插件页面/详情页的实际渲染仍未做人工视觉验收；独立只读审查已复核上述修复并给出“可交付（受安装审批与渲染未验证边界限制）”。

### 已知限制（请先读）

1. **估算不是计费**：token 数是本地启发式（CJK/全角/emoji 约 1 字 1 token，其余约 4 字符 1 token），不是模型分词器的结果，也不等于账单；实际节省取决于后续还有多少次请求会重放这段结果（通常比 `estTokensSaved` 更大）。
2. **计数在内存里**：宿主重启后计数器清零；`reset` 只清本会话计数与去重缓存。spill 文件由宿主管理，可能在临时目录清理后失效（届时 `full_result` 路径不可读）。
3. **有损裁剪只保留前缀**：JSON 摘要保留数组前若干项、对象前若干键，不保留尾部；需要尾部就按 `full_result` 路径 `read` 或 `grep`。完整原文在 spill 文件；因为替换发生在工具结果进入会话日志**之前**，会话日志里记录的是裁剪后的内容，不是原文的第二份副本。
4. **表格编码不是原结构**：`{"__token_thrift_table__":{"cols":[...],"rows":[[...]]}}` 是信息等价的列/行表示，不是原数组；模型或下游若要按原结构处理，需按 `cols` 转置回来。含大整数、`1.50`、`1e3`、`-0` 等不能精确往返的数字字面量时，表格编码与 JSON 摘要都会被跳过（只保留词法空白压缩；需要裁剪时退回文本窗口）。重复键按 `JSON.parse` 语义只保留最后一个（仅解析式路径；空白压缩保留全部原文）。
5. **文本中段只救“像报错”的行**：判断基于关键词正则（error / fatal / traceback / failed / timeout / denied / ENOENT / FAIL / 非零 exit code 等）；不是语义摘要，非报错的普通中段行会被省略。
6. **不改 `read`、图片/多模态、报错结果、`value` 替换与其他插件已压缩的内容**；不处理超过 `maxSpillChars` 的巨型输出；不做工具 schema 懒加载/隐藏、不触发摘要压缩（这些分别已有内置 spill-policy、`dsh-compaction-tool-result-pruner`、`plugin-console` 等承担）。
7. **每次请求多一个小工具 schema**：`token_thrift` 的描述与参数约百余估算 token；如果几乎不产生大工具输出（例如只做短问答），净收益可能为负，可把 `enabled` 设为 `false` 或调高门槛。
8. **与内置 `dsh-spill-policy` 的顺序与预算边界**：本插件监听器追加在后，运行在内置 `dsh-spill-policy` 的 `next()` **之内**；内置策略会在此之后对仍超出它 `maxInlineTokens` 的内容再做头尾裁剪并附普通文字 notice，且它保存的是“本插件裁剪后的文本”而非完整原文。当前 desktop 基线内置上限是 **12500**（`dsh-base/cordis.patch.yml`），本插件默认有效预算最多 2400（`maxResultTokens` 1600 × 低压倍率 1.5），默认不会触发二次裁剪，因此 JSON 摘要默认可解析；如果你把本插件 `maxResultTokens × lowFactor` 调到 ≥ 内置 `maxInlineTokens`，或把内置上限调低，本插件产出的 JSON 摘要可能被内置策略再次截断而不再是合法 JSON。需要可解析摘要时请保持 `maxResultTokens × lowFactor < 内置 maxInlineTokens`，或关闭内置 spill-policy 的 `maxInlineTokens`。
9. **不改写、不修复宿主/其他插件的输出**：如果上游工具本身返回已损坏的 JSON，本插件不会修复它；任何未预期异常都会记录 warning 并把工具结果原样放行，不会把一次成功的工具调用变成错误结果。
10. **与其他工具治理插件配合**：本插件只注册一个全局 `tools/post-execute` 监听和一个 `token_thrift` 工具，不调用 `tools.restrict()`。若 profile 启用了 `@noob-stupid/dsh-plugin-console` 等工具治理，非宿主工具可能先在目录里隐藏，需要 `plugin_console_tool_search` → `plugin_console_tool_activate` 后才出现在模型工具表中；裁剪监听不依赖该工具是否可见。另请注意：在 `token_thrift` 的 `status` 里看到的 `effectiveBudget` 等字段反映的是**调用该工具那一刻**的状态。

## 设计参考（网上同类插件）

实现完全重写、无第三方依赖，也未复制任何仓库代码；以下公开例子提供了设计思路，并已与它们的 README 对照：

- [vibe-any/dsh-plugin-save-token](https://github.com/vibe-any/dsh-plugin-save-token)：可恢复压缩（原文落盘 + 取回路径）、never-worse 双门槛、错误行保护、上下文压力耦合、诚实计量。借其“先存后压 / 宁可不动”的保守原则；未采用其完整仪表盘与字符串形态的 TOON 编码（本项目用合法 JSON 的列/行表格达到类似效果且零依赖）。
- [SYSTEMMBRBOOT/dsh-token-saver-plugin](https://github.com/SYSTEMMBRBOOT/dsh-token-saver-plugin)：`tools/post-execute` 源头裁剪、按 `tokenMeter.contextPressure()` 自适应预算、条目/键数标记。借其“源头裁剪让节省复利”与自适应思路；不采用其隐藏工具家族（本机 0.3.0-rc.4 的 `tools.restrict()` 只接受 scoped `agent.ctx`，且本机已有 `plugin-console` 提供工具目录懒激活）。
- [shichenan23600055-pixel/dsh-token-saver](https://github.com/shichenan23600055-pixel/dsh-token-saver)：精确重复折叠成指针、可检索 `ref`、schema 延迟加载实验与诚实报告（区分“未到达供应商的变换”与真实端到端）。借其重复折叠与计量诚实性，并补上“折叠前必须可恢复”的约束；未做工具分组懒加载与本地仪表盘。

同时刻意与宿主内置能力互补而非重复：`@deepseek-ai/dsh-spill-policy`（工具源码级 spill 兜底）、`@deepseek-ai/dsh-compaction-tool-result-pruner`（高压时对历史 tool-result 的 head/middle/tail 重写）、本机 `billion-context`（网关侧压缩）继续各司其职。

## 开源、许可与收录

- 源码仓库：<https://github.com/AKAPatience/dsh-token-thrift>
- 许可证：MIT（见 [LICENSE](LICENSE)）；版本变更见 [CHANGELOG.md](CHANGELOG.md)；安全边界见 [SECURITY.md](SECURITY.md)。
- 社区收录：本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 目录结构

```
dsh-token-thrift/
├─ package.json          # DSH bundle 清单、engines.dsh、exports（含 locale/icon）
├─ cordis.patch.yml      # 插入 id=token-thrift 行
├─ index.js              # apply(ctx, config)：注册 post-execute 监听与 token_thrift 工具
├─ engine.mjs            # 会话状态、去重缓存、自适应预算、决策替换、统计
├─ core.mjs              # 纯函数：估算器、配置、JSON 词法压缩/表格/摘要/文本窗口、门槛
├─ locale/en.json        # Plugin Manager 英文标题与描述
├─ locale/zh.json        # Plugin Manager 中文标题与描述
├─ icon.svg              # 原创图标（漏斗 + 硬币）
├─ LICENSE               # MIT 许可证
├─ CHANGELOG.md          # 版本记录
├─ SECURITY.md           # 安全边界与漏洞报告
├─ scripts/bench.mjs     # 合成样例演示
└─ test/                 # node:test 测试（core / engine / wiring）
```

## 开发与测试

```powershell
Set-Location <本插件目录>
node --check core.mjs; node --check engine.mjs; node --check index.js
node --test
node scripts/bench.mjs
```

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)
