# dsh-memory-plugin

[English](README.md) | 简体中文 | [更新日志](CHANGELOG.md) | [贡献指南](CONTRIBUTING.md) | [安全策略](SECURITY.md)

面向 DeepSeek Harness（DSH）的跨会话长期记忆插件：分层保存持久事实，按常驻与动态准入召回注入系统提示词，回合结束自动提炼，并通过两个模型工具提供维护、快照、可逆归档与故障诊断。

## 核心能力

- **拆分为两个职责清晰的工具**（避免单个工具塞入 30 个动作导致 schema 过重）：
  - `memory`（日常读写与检索，10 个动作）：`save`、`search`、`list`、`browse`、`get`、`update`、`archive`、`restore`、`invalidate`、`links`。
  - `memory_admin`（维护治理与诊断，20 个动作）：`overlaps`、`merge`、`review`、`approve`、`reject`、`forget`、`block`、`unblock`、`forgotten`、`sweep`、`rescore`、`history`、`rollback`、`graph`、`bulk`、`snapshot`、`stats`、`debug`、`audit`、`export`。
- **只把常驻记忆注入系统提示词**：仅 `self`（独立身份锚点块）与 `structural` 层的常驻记忆会在每轮开头按字符预算注入；`knowledge` 层按需检索，已归档记录可随时恢复。常驻块按 `store.digestVersion` 缓存，**仅在写入确实会改变注入内容时重建**。
- **多结果工具默认返回卡片预览**：`search` / `list` / `browse` / `review` / `bulk` 默认只返回每条的摘要或自然边界截断正文（≤ 220 字），避免大段文本在对话历史里每步重发；需要全文时用 `get` 或传 `full: true`。
- **自动合并重叠记忆**：新保存的记录若与已有有效记录高度相似（或完整包含），会自动合并；`overlaps` 可列出待人工审阅的相似对，`merge` 支持显式合并（需 `confirm: true`），并在 `archive_log` 中留存来源快照。自动合并前同样会先取恢复快照；取不到或目标记录已被并发写入合并走时，跳过合并而不是让这次保存失败。
- **回合结束自动提炼**：每轮正常结束后由后台辅助模型阅读最近对话与已有记忆标题，只提炼可复用的持久事实，跳过中断轮、过短对话及 subagent 会话；失败时进入待重放队列，下次启动可从 DSH 持久化转录文件补抽。
- **可逆归档而非静默删除**：低重要度且长期未召回的记忆可通过 `sweep` 归档（支持 `dryRun: true` 预览），归档后仍可检索与恢复，并记录审计日志。
- **子系统故障三层可见**：任何子系统（存储、索引、提示词装配、动态召回、自动提炼、重放）异常都不会拖垮主对话，并在注入头部、`stats` 与 `debug` 中给出降级提示，下次成功时自动清除。
- **持久化与跨会话共享**：通过 DSH 存储中心的 `json` KV 后端按单条文件落盘，重启不丢，同一 Profile 下所有工作区和会话共享。

## 重要度与分层

每条记录包含 `importance`（0–5）、`layer`、`anchor`、`pinned`、`expiresAt`、`useCount` 与 `lastUsedAt`。

| 有效分值 / 标记 | 召回层级 | 行为说明 |
|---|---|---|
| `self` 层，或符合条件的 `structural`（`i=5`） | 常驻（`resident`） | 每轮自动注入系统提示词（上限由配置控制） |
| `2–3`（`knowledge`），或不满足常驻条件的 `structural` | 普通（`normal`） | 不常驻注入；可通过 `search` / `get` 检索与动态准入召回 |
| `0–1`（`contextual`） | 候选（`candidate`） | 下次 `sweep` 满足未用天数条件时归档 |
| 已归档（`archived`） | 归档（`archived`） | 不参与常规注入，仍可检索与 `restore` 恢复 |
| 已失效（`invalidated`） | 失效（`invalidated`） | 标记为已被用户纠正/废止，永不再注入，可通过 `restore` 清除标记 |

**重要度评分标准**（不可重建性 × 未来影响）：`4–5` 用于长期偏好、明确边界或会改变未来协作方式的事实；`2–3` 用于有价值的背景信息；`0–1` 用于一次性或临时细节。

**硬保护**：`pinned` 和 `anchor` 记录永远不会被自动归档。仅将 `anchor: true` 用于定义关系的关键时刻、明确边界与未完成约定（通过 `save` / `update` 授予 `anchor: true` 需同次传入 `confirm: true`）。

归档规则（不适用于受保护记录）：

```text
importance <= 1 AND（从未被召回 OR 距离上次召回超过 90 天）
```

该规则仅在显式调用 `sweep` 时执行（支持 `dryRun: true`），插件启动时不再静默归档。归档操作会写入 `$DSH_HOME/storages/memory/archive_log/`。

`expiresAt` 用于标记已知过期时间的一次性事实。已过期且 `importance <= 2` 的记录会在 `stats` 中统计为 **delete candidate(s)**，但绝不会自动删除。

未评过分的旧记录可通过 `memory_admin` `rescore`（或传 `{"all": true}` 重评全部）让模型按当前规则重新打分，默认每次批量处理 4 条。

## 重叠合并

文本相似度基于英文词与中文二字词（bigram）计算。新保存内容与已有非失效记录的重叠度达到自动合并阈值（0.72）或完全包含对方时，会自动合并进受保护/更早的主记录。`overlaps` 只列举候选对不改数据；`merge` 支持指定 `ids`（以及可选 `keep`、`title`、`content`）并要求 `confirm: true`。合并前会记录整库快照与单条 `history`，并在 `archive_log` 中留存各来源片段以便追溯。

## 写入闸门、证据链与审计

- 每次 `save` / `update` 都会经过四类确定性闸门检查：非空与 4000 字上限、敏感信息（密钥/私钥/密码正则）拦截、遗忘名单拦截、以及同标题大幅改写冲突检测。
- 写入结果明确返回 `committed`、`merged`、`updated`、`rejected` 或 `pending_review`；处于 `pending_review` 的改写不会覆盖原记录，需传入 `confirm: true` 或通过 `memory_admin` `approve` / `reject` 裁决。
- 每条新记录带有 `schemaVersion: 2`、`layer`（`self` / `structural` / `knowledge` / `contextual`）、`evidence`（最多 3 条用户原话或工具/推断来源）、`contentHash` 与 `gate`。
- 每次写入/更新/合并/归档/恢复都会向 `$DSH_HOME/storages/memory/write_log/` 追加一条带 `sha256` 哈希链的记录，可用 `memory_admin` `audit` 校验完整性。
- `export` 会在 `$DSH_HOME/storages/memory/export/` 生成可读的 Markdown 镜像（`index.md` 与 `records/<id>.md`），并自动清理已合并或遗忘记录的残留文件。
- `forget`、`merge`、`rollback`、`invalidate`、`bulk` 与快照恢复均要求 `confirm: true`。

## 分层、预算与复核

- 可在 `save` / `update` 时显式指定 `layer`：`contextual` → `knowledge` → `structural` → `self`。其中 `self` 必须带有 `anchor: true` 或 `pinned: true`；`structural` 必须满足 `importance >= 5`。
- 提示词装配遵循 `promptBudgetChars`（默认 `4000`）、`maxPromptRecords`（默认 `12`）与 `identityBlock`（默认 `true`）。每张卡片在句末或标点边界处截断（`…`），不会从词中腰斩；装不下的卡片不会强行塞入，而是在注入头部写明 `showing N, dropped M`。
- `self` 层记录放入独立的 `## Identity anchors` 区块（默认最多 `identityRecords: 4` 条，每条 ≤ 220 字，独立总预算 `1200` 字），不占用主记忆块预算。
- 发生同标题大幅改写冲突时，新内容会进入 `review: pending` 待审队列，不出现在日常注入和 `list` 中，直到通过 `review` + `approve` / `reject` 处理。

## 整库快照

在执行影响多条记录或不可逆的维护动作（非 `dryRun` 的 `sweep`、`bulk`、`forget`、`merge`，以及保存时的自动合并）前，插件会自动打一份整库快照。手动 `merge` / `approve` 这类必需快照的动作在快照失败时会直接拒绝执行；自动合并则跳过合并、不阻断已经完成的保存。

- **存储位置**：`$DSH_HOME/storages/memory/snapshots/<YYYYmmdd-HHmmss>-<8hex>/`（仅复制主数据表，不复制可重建的索引）。
- **保留策略**：默认保留最新 3 份，每次新建时自动清理更早的快照。
- **常用操作**：
  - `memory_admin` `snapshot`：列出已有快照；
  - `memory_admin` `{ "action": "snapshot", "create": true, "reason": "..." }`：手动创建快照；
  - `memory_admin` `{ "action": "snapshot", "id": "<名称>", "target": "<新的绝对目录路径>", "confirm": true }`：将指定快照恢复到**新目录**（拒绝非空目录，绝不覆盖线上活库）。`target` 必须是 `$DSH_HOME` 内、且不在 `storages/memory` 活库目录树中的绝对路径——工具参数本身不构成写任意目录的授权。

## 动态准入召回

每轮对话会根据用户最近的消息内容，从非敏感、未归档的库中额外挑选最多 `dynamicMaxRecords`（默认 3）张卡片放入 `## Context-relevant memories`。准入比普通关键词搜索更严格：

- 候选记录至少需命中 2 个不同的查询词项（自动过滤中英文虚词/停用词）；
- 稀有词权重更高（`log1p(pool / occurrences)`），全库共有的高频词不具备区分度；
- **支配去重**：若某候选命中的词项是另一条更强候选的真子集且强度不足对方的 80%，则直接淘汰；
- **编号精确锚定**：当用户消息里提到特定代号或编号（如 `402`、`p0-2`）时，仅允许真正包含该编号的卡片通过；若池中没有任何一条包含该编号，则宁可返回空也不误注入。
- **长文靠主题入场，不靠正文**：正文超过 600 字的记录（迁移纪要、插件评估、实现笔记）在卡片里最多只露出开头约 220 字，所以正文里的词不构成证据——这类记录只在「标题 + 摘要 + 标签」里命中至少 2 个词时才被召回。实测既挡掉闲聊时的误召回，也纠正「问订单服务却召回库存服务」这类认错的卡（两篇正文都提过对方的名字）。代价是用具体概念问长文细节（比如某个参数名）时不会自动注入，需要 `memory search`；编号锚定仍读全文，所以点到号码时照样找得到。

同时插件会先剥离系统注入的 `<!-- dsh-memory:begin/end -->` 块、`<system-reminder>` 与时间戳头部，确保召回只基于用户自己输入的话，避免上一轮注入的记忆自我强化。

## 工具返回：预览与全文

为避免一次搜索把数十条长正文拖进本轮及后续每一步的上下文，多结果动作默认返回卡片预览（`summary` 优先，否则按自然边界截断至 ≤ 220 字）：

| 动作 | 返回内容 |
|---|---|
| `search`、`list`、`browse`、`review`、`bulk` | **卡片预览**（≤ 220 字）；传入 `full: true` 可返回全文 |
| `get` | **完整记录** |
| `save`、`update`、`archive`、`restore`、`invalidate`、`merge`、`approve`、`rollback` | **完整记录**（单条写操作回执需展示写入结果） |
| `graph`、`stats`、`debug`、`audit`、`forgotten`、`overlaps`、`links`、`history`、`snapshot` | 结构化摘要 / 计数 |

## 缓存重建与子系统健康

- **按版本缓存**：常驻块与 `store.digestVersion` 绑定，仅在写入/删除确实会改变注入内容时重建；`search` 与 `get` 更新的 `useCount`/`lastUsedAt` 被刻意排除在缓存键之外，避免每次检索都导致下一轮重算。
- **故障三层可见**：
  - 注入头部：`⚠ 记忆子系统降级：<子系统列表>（详见 memory_admin debug）`（健康时不输出任何额外字符）；
  - `memory_admin` `stats`：末尾附加降级子系统数量与名称；
  - `memory_admin` `debug`：输出每个故障子系统的具体原因，以及内存环形缓冲（最近 200 行）中的尾部日志。
- **调试日志**：写入 `$DSH_HOME/memory-plugin-debug.log`，按事件键去重（内容未变不重复落盘），超过 2 MB 时自动轮转为 `.1`。

## 遗忘名单

`memory_admin` `forget` 在删除记录的同时，默认会把该标题与内容哈希加入持久化遗忘名单。此后无论是手动 `save` / `update` 还是后台自动提炼，只要命中同标题、同哈希或高相似度复述（≥ 0.6），都会被闸门拦截。可通过 `block`、`unblock`、`forgotten` 管理该名单，或在 `forget` 时传 `block: false` 跳过加黑。

## 配置项

在 Profile 的 `cordis.patch.yml` 中对应插件条目下的 `config` 字段可配置以下参数：

| 参数 | 默认值 | 说明 |
|---|---|---|
| `readOnly` | `false` | 只读模式，禁用所有写操作与后台自动提炼 |
| `allowSensitive` | `false` | 全局跳过敏感信息（密钥/密码正则）拦截；工具调用里的同名参数已废弃并忽略 |
| `promptBudgetChars` | `4000` | 主常驻记忆块的字符预算 |
| `maxPromptRecords` | `12` | 主常驻记忆块最多注入的卡片数 |
| `identityBlock` | `true` | 是否单独渲染 `## Identity anchors` 身份锚点块 |
| `identityRecords` | `4` | 身份锚点块最多注入的卡片数 |
| `identityContentChars` | `220` | 身份锚点卡片的正文截断上限 |
| `identityBudgetChars` | `1200` | 身份锚点块的总字符预算 |
| `dynamicAdmission` | `true` | 是否启用稀有词加权 + 支配去重的动态准入 |
| `dynamicMaxRecords` | `3` | 每轮最多注入的动态召回卡片数 |
| `categories` | 内置 12 个通用默认分类（含「阅读记录」） | 自定义用于分面 `browse` / `search` / `bulk` 的一级分类列表 |
| `residentCategories` | `['身份锚点', '用户偏好']` | 允许 `structural`（`importance >= 5`）记录晋升为常驻的分类名单 |
| `auditLogLimit` | `500` | `write_log` 保留的最大哈希链条数 |
| `snapshotBeforeBulk` | `true` | 在 `sweep` / `bulk` / `forget` / `merge` 前是否自动打整库快照 |

## 测试

需要 Node.js >= 22.15（转录重放与索引测试使用了内置 `node:zlib` 的 zstd 支持）。

```bash
npm test             # 41 个套件，各自独立进程，失败即停
npm run release:check  # 发布前清单审计：manifest、打包内容、版本/文档一致、模块导入
```

`test/host-smoke-selftest.mjs` 会在打包的桌面运行时里启动真实宿主服务（`systemPrompt` / `storage` / `tools` 与 JSON 后端），挂载插件后写入一条记忆、检查提示词装配，并重启宿主读回。只有找到桌面安装时才运行；不在默认位置时用 `DSH_DESKTOP_EXE` 指定。找不到则打印 `SKIPPED` 并退出 0。

## 安装

```yaml
# 在 Profile 的 cordis.patch.yml 中添加（或通过插件管理器安装）：
- insert:
    - id: memory-plugin
      name: 'dsh-memory-plugin'
```

也可以在插件管理器中使用 `install_bundle` 直接指向本目录进行安装。

### 从 GitHub 安装

```bash
git clone https://github.com/BeginnerGain/dsh-memory-plugin.git dsh-memory-plugin
cd dsh-memory-plugin
npm pack   # 生成 dsh-memory-plugin-<version>.tgz（private 包也可打包）
```

将插件管理器指向克隆目录或生成的 `.tgz` 即可；若仓库已有 Release，也可直接使用 Release 资产。插件无运行时依赖，只需 Node.js >= 22.15.0。本地检查见 [贡献指南](CONTRIBUTING.md)，漏洞报告见 [安全策略](SECURITY.md)。

## 存储目录结构

```text
$DSH_HOME/storages/memory/memories/<id>.json
$DSH_HOME/storages/memory/archive_log/<entry>.json
$DSH_HOME/storages/memory/write_log/<entry>.json
$DSH_HOME/storages/memory/forgotten/<entry>.json
$DSH_HOME/storages/memory/snapshots/<stamp>/
$DSH_HOME/storages/memory/history/<id>/<timestamp>.json
$DSH_HOME/storages/memory/export/index.md
```

## 限制与约定

- 记忆库按 Profile 全局共享（跨工作区、跨会话），不按单个项目隔离。
- 正文上限为 4000 字符；手动 `save` / `update` 超限会直接拒绝而不是静默截断。仅合并溢出或后台自动提炼超长时会截断，并在 `truncatedFrom` 中记录原始长度。
- 标题上限 120 字符，标签上限 12 个（单个标签 ≤ 40 字符）。
- 修改插件源码后需要**重启 DSH** 才会生效（宿主启动时加载插件模块，不会热重载）。

## 0.6.1 变更摘要

存储格式未变。一项召回修复：

- **跨词碎片不再算证据**：中文切词按每两字滑动窗口，一句话里也会切出跨词边界的组合——「吃完了，那句就是我发出来测试的」会得到 句就 / 试的 / 我发 / 来测。稀有度加权随后让它们比真词更有力（句就、试的 比 测试 更少见），于是一个真词加一个碎片就凑够两词门槛，召回了三张不相干的卡。现在含虚字（的 / 了 / 着 / 就 / 是 / 在 / 我 / 这 / 那 …）的 bigram 视为疑似碎片：仍参与排序计分，但不计入 `minTerms`。含这类字的真词（存在 / 现在 / 了解 / 目的 / 实在 …）走一张小例外表豁免，哲学词汇照常工作。实测：三个闲聊句召回为空，订单服务 / 库存服务 / 灰度发布 / 连接池 / 存在 仍正常召回。`explainAdmission` 新增拒绝原因 `only word-boundary fragments matched`。

测试：`test/admission-selftest.mjs` §19 钉住该规则与例外表。`npm test` 现为 41 个套件——39 个 `*-selftest` 自测（其中含可选的真实宿主冒烟测试，找不到桌面安装时自动 SKIP），另有端到端回归与真实库迁移各一个。

## 0.6.0 变更摘要

记录无需迁移；派生索引会在重启时重建（`INDEX_VERSION` 5 → 6）。召回行为变更：

- **长文按主题召回，正文不再算证据**：正文超过 600 字的记录只匹配「标题 + summary + tags」。220 字的卡片位只露得出开头，正文里的词说明不了这轮是不是在说它。实测：问「订单服务」曾把「库存服务」那篇拉进来（两篇正文都提对方的名字），按主题匹配能选对，且普通闲聊不会带进任何长文。代价已写进文档：用正文里的具体概念问长文细节不再自动注入，改用 `memory search`。
- **支配去重不再跨类型比较**：文档和短记录的匹配文本不同，词数不可比，此前一篇文档会被词更多的短卡挤掉。
- **停用词按词类补全，而不是想到一个补一个**：指代（那句 / 这种）、判断（就是 / 是我）、趋向补语（出来 / 起来）、时间（今天 / 刚才）、应答（好吧）、连接（不过 / 而且）。实证：一句「吃完了，那句就是我发出来测试的」仅凭「那句 + 是我」「就是 + 出来」就召回了三张不相干的卡。
- **未经证实的推断 60 天后退出动态召回**：`contextual` 层且既无 `user_statement` 也无 `tool_observation` 证据、创建超过 `INFERRED_TTL_MS`（60 天）的记录不再注入。不删除，`memory search` 仍能查到。规则来自一个具体教训：存下来的假设读起来像结论，会被当成结论用。实现为 `lib/tier.js` 的 `isStaleInference`。
- **新增一级分类「阅读记录」**：`INDEX_CATEGORIES` 变为 12 项（通用分类加「阅读记录」），`INDEX_VERSION` 为 6，下次启动会重建索引。

测试：新增 `test/stale-inference-selftest.mjs`，`test/admission-selftest.mjs` 钉住了长文与虚词规则。`npm test` 在该版本增加到 31 个套件。

## 0.5.14 变更摘要

存储格式未变，无需迁移。发布审查修复，回归用例固定在 `test/security-hardening-selftest.mjs`：

- **关停不再丢注入计数**：最后一次 flush 会等待落盘后再关闭存储；此前 `store.unit` 被提前清空，3 张卡片只持久化了 1 条计数。
- **自动合并失败不再把已提交保存变成报错**：合并过程中的任何失败（含后端写失败）都跳过合并并保留已落盘记录；若合并已把存储置入恢复闸门，后续调用仍会带快照名报告。
- **自动合并保留双向关联**：保存时重新写入的 `relatedTo` 不再覆盖合并刚生成的关联并集。
- **索引键安全**：`tagIndex`、`categoryIndex`、`categoryCounts` 改用无原型对象，`__proto__` 之类的标签不会再让索引抛错或污染 `Object.prototype`。
- **摘要哨兵不可伪造**：剥离改为匹配到最后一个结束标记，并清除残留标记；旧格式兜底同时识别当前的 `showing N of M` 头部。
- **调试日志脱敏**：用户原文中的密钥样式内容在写盘和 `debug` 回显前会被遮蔽。
- **敏感闸门不可由工具参数绕过**：单次调用的 `allowSensitive` 已废弃并忽略，仅配置级开关有效；`merge` 的 `content` 覆盖现在同样经过写入与遗忘名单闸门，闸门拒绝不再误触恢复闸门。
- **`readOnly` 真正只读**：启动不再写 baseline，`search`/`get` 不再持久化用量计数，`export` 因会写入并清理文件而被拒绝；派生索引与调试日志只留在内存，不写盘。
- **快照恢复限制在 `$DSH_HOME` 内**，且不能指向活库目录；空目录检查后改用非覆盖式复制，复制失败的表会回报而不会静默跳过。
- **转录重放的会话 id 必须是单一安全路径段**，杜绝 `../../` 越界读取。

文档同步修正：`identityRecords` 默认值为 4、`structural` 门槛为重要度 5、`rescore` 不会授予 anchor。`npm test` 现为 30 个套件。

## 0.5.13 变更摘要

存储格式未变，无需迁移。本版修复了故障注入测试发现的五个缺陷：

- **相似内容的 `save` 不再在落盘后被拒。** 自动合并路径此前没有携带恢复快照，而 `merge` 要求快照，导致任何与已有记录相似度 ≥ 0.72 的保存都在写入成功后报错。现在自动路径自取快照；取不到快照、或并发写入已经把目标记录合并走时，跳过合并并让保存正常返回。
- **损坏的可选字段不再丢整条记录。** 旧记录若 `tags` 不是数组，加载时会让整条记录被丢弃；现在按「无标签」读入。
- **索引写盘失败不再被自检抹掉。** 此前启动自检看到内存结构完整就会清掉 `索引写盘失败` 故障，导致每次重启都要重建；现在该故障保留到真正写成功。
- **存储打不开时会明确报警。** 重试耗尽后 `ready` 不再静默通过，注入头部会显示 `store` 故障而不是看起来「没有记忆」。
- **并发自动合并不再让保存失败。** 两个写入抢同一合并目标时跳过合并，保存仍然成功。

新增四个故障注入测试套件（存储 / 索引 / 运行时 / 恢复闸门），覆盖打开与写删失败、索引损坏与漂移、提示词装配降级、提炼失败与重放耗尽、日志不可写与轮转、快照边界、只读模式与存储永久不可用。0.5.1–0.5.12 的变更（anchor 闸门、证据徽章、单条历史与回滚、分级预览等）见英文 [README](README.md)。
