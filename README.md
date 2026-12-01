# dsh-driftguard

> DeepSeek Harness 插件：针对长任务 Agent 的"漂移"问题——决策反复、重复读取、
> 输出失控、范围蔓延、明文凭据、任务烂尾——提供一套**可开关、可审计**的纠正机制。

> 安装：`plugin_manager install_bundle` 指向本地目录，随后按提示重启 DSH。包名 / bundle id 为
> `dsh-driftguard`；修改包名后需要在 DSH 中重新注册插件才会生效。

## 核心原则

**所有关键判断都从已提交的会话事件推导，绝不靠推理文本里的关键词猜测。**
会话日志是唯一事实来源，投影（`ctx.sessionProjections`）只是派生的只读缓存。
不手写 SQLite，不拦截压缩事件（当前 DSH 版本没有通用 compaction hook）。

## 能力一览

| 模块 | 名称 | 机制 | 强度 |
| --- | --- | --- | --- |
| M0 | 证据投影 | `ctx.sessionProjections.register()` 对已提交 Session 事件做纯函数折叠 | 基础 |
| M1 | 决策台账 | 从 `PROPOSED:` / `DECISION:` 行折叠决策；改主意时旧条目转 `SUPERSEDED`、新条目 revision+1，反转始终可见 | 软 |
| M2 | 任务/产物 | 写入先记 `WRITE_ATTEMPTED`，按 `callId` 配对 `tool/result` 后才升 `WRITE_SUCCEEDED` / `WRITE_FAILED` / `WRITE_REJECTED`；**绝不自动标记 todo 完成** | 软 |
| M3 | 上下文优化 | `tools/post-execute` 只改写模型可见文本：**整个结果**按总预算裁剪，优先保留 ERROR 行 | 软 |
| M4 | 范围守卫 | 基于**操作分类**（依赖变更、框架文件写入、交付命令）一次性提示；默认关闭 | 软 |
| M5 | 凭据保护 | `ctx.tools.guard()` 单调拒绝含明文密码的命令；区分变量引用与字面量；结果 `[REDACTED]` 二次清洗 | **硬（唯一可否决）** |
| M6 | 交付守卫 | 仅由**用户显式请求**创建任务级义务（提交/推送/部署/定时/构建），成功证据才销账 | 软 |
| Nudge | 长跑提醒 | 调用数或重复读取超阈值时 `agent.inject()` 排队一条状态提示（不唤醒 Agent）；重复读取同时覆盖 `read` 系列工具与 `cat`/`sed`/`head`/`tail` | 软 |

**强度边界：** 只有 M5 能否决调用，其余全部 `return next()` 后再附加内容；Agent 永远拥有最终决定权。

### 关键正确性细节

- **M6 交付义务**：否定（"不要提交"）、讨论（"分析一下如何部署"）、假设（"如果部署的话"）**都不创建义务**；义务按任务隔离，不会跨任务串味；只有匹配的成功证据（commit hash、远端、构建成功、部署成功）才把状态改为 COMPLETED。
- **M2 写入状态**：`WRITE_REJECTED`（被拒绝/取消）与 `WRITE_FAILED`（执行失败）分开记录——拒绝代表操作根本没跑，
  不能算作“写过但失败”；产物只有 `WRITE_SUCCEEDED` 才会被当成 todo 的疑似完成证据。
- **M6 证据时间窗**：义务创建在第 N 步，则第 N 步之前产生的证据不能销账（避免“先提交、后立任务”造成的假未完成）；
  需要回溯补账时显式传 `{ backfill: true }`。
- **M1 决策反转**：改主意不会覆盖旧决策，形如 `PROPOSED: topic => x` 先记 `PROPOSED`，随后 `DECISION: topic => x`
  原地升级为 `CONFIRMED`；`DECISION: topic => y` 则旧条目转 `SUPERSEDED`。
- **M5 凭据分类**：`$DB_PASSWORD` 这类**变量引用不误报**；`-p"$DB_PASSWORD"` 这类**变量展开进 argv 仍有暴露风险**，按策略拦截并给出改用凭据文件/密钥库的建议；拒绝信息**不回显任何密钥值**。M5 只作用于命令类工具（默认 `bash/shell/exec/execute/run/run_script/terminal/cmd/powershell`），读源码看到 `PASSWORD=...` 不会被误拦截。它只做调用时拦截 + 模型可见结果脱敏，**不是完整的防泄漏方案**。
- **M3 裁剪**：按整个结果的总字符预算（不是逐块），裁剪标记计入预算，P0 错误行（`ERROR` / `BUILD FAILURE` / `Caused by` / 退出码 / Java 异常 / Maven 行号）优先保留；非文本块不动；会话日志无损。
- **M4 默认关闭**：这是最容易误报的模块，需要时再按 `enableScopeGuard: true` 打开。
- **运行时零外部依赖**：`zod` / `schemastery` 所需能力已内联在 `lib/schema.js`，因为插件被符号链接进 profile 时，裸 import 会从 workspace 真实路径解析而失败。

## 安装

在本机 DSH 中（需要 `plugin_manager` 工具）：

```
plugin_manager install_bundle  <本仓库的绝对路径>
```

`cordis.patch.yml` 会插入 id 为 `driftguard` 的 bundle。安装后按提示**重启 DSH**；
重启后可用 `cordis_inspect_query` 检查 `DRIFTGUARD` 提示段是否已注册。

## 配置

全部配置写在插件 Config 中（不要直接改 `cordis.patch.yml`），关键项：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `systemPromptOrder` | `10150` | 常驻提示的插入顺序 |
| `blockInlineCredentials` | `true` | M5 硬拦截（建议永远开） |
| `credentialGuardTools` | `bash,shell,exec,execute,run,run_script,terminal,cmd,powershell` | 硬拦截适用的工具 |
| `redactResultCredentials` | `true` | M5 结果脱敏 |
| `trimResultOutput` | `true` | M3 输出裁剪（仅显式 `false` 关闭） |
| `outputCapChars` | `12000` | 整个结果的总字符预算（最小 200） |
| `nudgeAfterCalls` / `nudgeEveryCalls` | `30` / `25` | 长跑提醒阈值 |
| `repeatedReadThreshold` | `3` | 重复读取提醒阈值 |
| `enableNudges` | `true` | 长跑提醒总开关 |
| `enableScopeGuard` | `false` | M4 总开关（默认关，最易误报） |
| `enableDeliveryGuard` | `true` | M6 总开关 |

## 测试

纯 Node 单元测试，无需 DSH 运行时：

```
npm test            # 等价于 node --test test/basic.test.mjs
node --test test/basic.test.mjs
```

覆盖：M5 字面量拦截 / 变量引用不误报 / 拒绝不回显 / `-p` 端口与密钥区分；M6 显式请求建义务 /
否定·讨论·假设不建义务 / 证据销账 / 任务隔离；M1 PROPOSED→CONFIRMED 与 SUPERSEDED 反转；M2 仅写入成功算完成、拒绝与失败区分；
M3 总预算与错误行保留；M4 操作级信号且默认关闭；M0 事件折叠与状态校验；Config 默认充填。

## 目录结构

```
.
├── index.js              # 入口：apply(ctx, config)、Config、事件注册
├── lib/
│   ├── monitor.js        # M0/M1/M2/M6：投影定义与提示文本生成
│   ├── taskmodel.js      # 任务/义务/决策/操作分类的纯数据模型
│   ├── redaction.js      # M5：凭据分类、ToolGuard、结果脱敏
│   ├── trimming.js       # M3：整结果总预算裁剪
│   └── schema.js         # 内联的 StandardSchemaV1 / Zod-like 校验器
├── test/basic.test.mjs   # 纯 Node 单元测试
├── cordis.patch.yml      # bundle 注册片段
├── locale/               # 插件市场展示文案（en / zh）
├── icon.svg              # 插件图标
├── detail/DETAIL.md      # 插件详情页
└── README.md
```

## 验证过的行为

单元测试（18/18 通过）覆盖上述所有正负例；此前在本机 DSH（重启后）实测：

- `DB_PASSWORD=fakesecret123 echo ...` → M5 硬拒绝，错误信息中不含明文密码
- 超长工具输出 → M3 按总预算裁剪并标注省略字数，错误行保留
- 常驻提示中出现任务漂移、决策台账、交付义务检查等当前状态行
- 读源码文件里出现的 `PASSWORD=...` → 不被误拦截
