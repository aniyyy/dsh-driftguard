# dsh-driftguard

> DeepSeek Harness 插件：针对长任务 Agent 的"漂移"问题——决策反复、重复读取、
> 输出失控、范围蔓延、明文凭据、任务烂尾——提供一套**可开关、可审计**的纠正机制。

本仓库的 npm 包名 / bundle id 是 `dsh-agent-optimizer`（已在本机 DSH 配置中注册，
改动包名会导致插件失效），仓库名 `dsh-driftguard` 只是项目代号。二者指同一个东西。

## 为什么做这个

从一次真实的 41 分钟 Agent 会话（230 次工具调用）中提炼出的失败模式：

| 现象 | 证据 |
| --- | --- |
| 决策反复横跳 | 同一个存储方案被推翻重来 4 次（session vs 数据库），推理中 "Actually/Hmm" 出现 1451 次 |
| 重复读取 | 单个 `CemAuthServiceImpl.java` 被完整读取约 52 次，无复用笔记 |
| 输出失控 | 单次推理 36,781 字符，单次工具输出 19,898 字符，靠反复压缩上下文救场 |
| 任务烂尾 | Todo 列表建了 7 项，中途悄悄加入"提交、部署"，最后既没提交也没部署就结束 |
| 范围蔓延 | 用户没要求的事情（发版、自动注册、写文档）被"顺手"做进实现 |
| 明文凭据 | 数据库密码在一轮会话里明文出现 10 次，7 次内联在 SSH+mysql 命令里 |

本插件**不替换 Agent、不接管工具、不重写历史**；它只管理状态、上下文和约束，
用"软提示 + 硬保护"两层来纠偏。

## 能力一览

| 模块 | 名称 | 机制 | 强度 |
| --- | --- | --- | --- |
| M0 | 证据投影 | `ctx.sessionProjections.register()` 对已提交 Session 事件做纯函数折叠 | 基础 |
| M1 | 决策纪律 | `ctx.systemPrompt.section()` 常驻提示：先定方案、按方案走、写清状态再收尾 | 软 |
| M2 | 任务管理 | 折叠 `todo/write` 与写入目标，发现"有任务无产物"的漂移并提示；**绝不自动标记完成** | 软 |
| M3 | 上下文优化 | `tools/post-execute` 只改写模型可见文本：超长输出保留头 60% + 尾 40%，中间标注省略字数 | 软 |
| M4 | 范围守卫 | 推理中出现 "user didn't ask" / "画蛇添足" 等信号时，一次性注入确认提示 | 软 |
| M5 | 凭据保护 | `ctx.tools.guard()` 单调拒绝含明文密码的命令调用；结果再用 `[REDACTED]` 二次清洗 | **硬（唯一可否决）** |
| M6 | 交付守卫 | `agent/turn-stopping` 时检查交付义务（定时/部署/提交）是否有产物，注入结构化清单 | 软 |
| Nudge | 长跑提醒 | 调用数或重复读取超阈值时 `agent.inject()` 排队一条状态提示（不唤醒 Agent） | 软 |

**设计边界：**

- **会话日志是唯一事实来源**，投影只是派生的只读缓存；不手写 SQLite，不拦截压缩事件
  （当前 DSH 版本没有通用 compaction hook）。
- **硬控制与软引导严格分离**：只有 M5 能否决调用，其余全部 `return next()` 后再附加内容；
  Agent 永远拥有最终决定权。
- M5 只作用于命令类工具（默认 `bash/shell/exec/execute/run/run_script/terminal/cmd/powershell`），
  读源码时看到 `PASSWORD=...` 不会被误拦截；拒绝信息**不回显任何密钥值**。
- 运行时**零外部依赖**：`zod` / `schemastery` 的所需能力已内联在 `lib/schema.js`，
  因为插件被符号链接进 profile 时，裸 import 会从 workspace 真实路径解析而失败。

## 安装

在本机 DSH 中（需要 `plugin_manager` 工具）：

```
plugin_manager install_bundle  <本仓库的绝对路径>
```

`cordis.patch.yml` 会插入 id 为 `agent-optimizer` 的 bundle。安装后按提示**重启 DSH**；
重启后可用 `cordis_inspect_query` 检查 `AGENT_OPTIMIZER` 提示段是否已注册。

## 配置

全部配置写在插件 Config 中（不要直接改 `cordis.patch.yml`），关键项：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `systemPromptOrder` | `10150` | 常驻提示的插入顺序 |
| `blockInlineCredentials` | `true` | M5a 硬拦截（建议永远开） |
| `credentialGuardTools` | `bash,shell,exec,execute,run,run_script,terminal,cmd,powershell` | 硬拦截适用的工具 |
| `redactResultCredentials` | `true` | M5b 结果清洗 |
| `trimResultOutput` | `true` | M3 输出裁剪 |
| `outputCapChars` | `12000` | 单块文本上限（最小 200） |
| `nudgeAfterCalls` / `nudgeEveryCalls` | `30` / `25` | 长跑提醒阈值 |
| `repeatedReadThreshold` | `3` | 重复读取提醒阈值 |
| `enableNudges` | `true` | 长跑提醒总开关 |
| `enableScopeGuard` | `true` | M4 总开关（最容易误报，可关） |
| `enableDeliveryGuard` | `true` | M6 总开关 |

## 目录结构

```
.
├── index.js              # 入口：apply(ctx, config)、Config、事件注册
├── lib/
│   ├── monitor.js        # M0/M1/M2/M4/M6：投影定义与提示文本生成
│   ├── redaction.js      # M5：凭据识别、ToolGuard、结果脱敏
│   ├── trimming.js       # M3：文本块头尾裁剪
│   └── schema.js         # 内联的 StandardSchemaV1 / Zod-like 校验器
├── cordis.patch.yml      # bundle 注册片段
├── locale/               # 插件市场展示文案（en / zh）
├── icon.svg              # 插件图标
├── detail/DETAIL.md      # 插件详情页
└── README.md
```

## 已知限制

- M6 目前从完整文本中提取"部署/提交/每天执行"等交付动词，推理或文档里提到这些词
  也会触发提示（假阳性）。计划改为只从 `user/message` 事件提取。
- M4 是全部模块中最"话多"的一个，稳定配置建议先关闭它。
- 建议在长期使用中对比开启/关闭时的重复读取次数与单轮工具调用数，按数据调阈值。

## 验证过的行为

在本机 DSH（重启后）实测：

- `DB_PASSWORD=fakesecret123 echo ...` → M5 硬拒绝，错误信息中不含明文密码
- 15,017 字符的工具输出 → M3 裁剪并标注 `[agent-optimizer: 3017 chars omitted ...]`
- 常驻提示中出现任务漂移、范围纪律、交付义务检查等当前状态行
- 读源码文件里出现的 `PASSWORD=...` → 不被误拦截
