# SAFETY — 任务安全合约

Translations: [English](SAFETY.md) · [Русский](SAFETY.ru.md) · [中文](SAFETY.zh.md) · [Türkçe](SAFETY.tr.md).

> v2.1 循环的第 1 步。原则：**面向人的产品** —— 不破坏仓库，不泄露数据，
> 不让人破财。支柱的优先级：可靠 > 私密 > 省钱 > 功能。
> 该合约对 **ad-hoc**、内部和 registered 运行同样适用。

## 1. 风险等级

| 等级 | 行为 | 示例 | 默认 |
|-------|-----------|---------|---------|
| **R0** read-only | 仅读取，不访问网络、不写入 | 分析、报告、审查 | 允许 |
| **R1** network-read | 读取加上 `webfetch`/`websearch`；Quality Gate 将 R0 提升为 R1 | 查找文档、只读 API 检查 | 允许 |
| **R2** edit / subagent | 写入文件并启动 subagent；禁止 shell | 修改代码、样板代码、委派 | **approval + 延迟处理的有歧义效果** |
| **R3** shell / legacy | 任意 shell 命令（包括破坏性和 egress） | reset --hard、部署、向外发送 | **approval + 显式 opt-in** |

风险等级依据**实际可用的工具**判定（`src/core/permissions.ts` 中的 `classifyRiskClass`），
而不是任务描述。外部效果、egress 和 blast-radius 是 tool-scope 之上的额外一层（第 2 节和第 5 节）。

## 2. 策略编译（强制实施，而非声明）

```
risk R2 → allowedTools:  [read, edit, glob, grep, webfetch, websearch, write, subagent]
          deniedTools:   [shell, question]
          egress:        runtime-allowlist (runEgressGuarded), не поле конфига OpenCode
          requiredGates: [tests, lint, approval]
          effects:       deferred (intents)
          budget:        из контракта
```

- 强制实施使用现有的 `permissions` / `OPENCODE_CONFIG_CONTENT` 管理工具权限；
  `egress` 不是 OpenCode schema 的字段，仅在运行时（`runEgressGuarded`）和审计中生效。
- `policy_hash` 写入 ledger；任务中途修改策略 → `fail` + 审计事故。
- 这一阶段不使用外部策略引擎（OPA/Cedar）：单机运行，尽量少依赖。

## 3. 按步骤签发能力（capability）

- 智能体获得的是**仅覆盖当前步骤的 scoped 配置**，而不是覆盖整个任务的。
- 密钥只注入实际用到的那些（`collectSecretNames`），且为短期有效，步骤结束后清除。
- 任务环境中不存在长期有效的令牌。

## 4. 隔离级别

| 级别 | 机制 | 适用场景 |
|---------|----------|-------|
| 1（opt-in：`worktree: true`） | git worktree | R0/R1，任务开启时 |
| 2 | OS-jail：文件系统/进程限制 | R1 且内容不可信 |
| 3 | Docker runner（opt-in，第 46 冲刺） | R2/R3，依赖不可信 |

**Worktree 无法防御网络/API/数据库** —— 因此下一节是必需的。

## 5. 延迟的外部效果

1. 在 gate 之前，智能体**不执行**不可逆操作，而是写入 `effect_intents`。
2. gate 检查产物以及 intents 的有效性（策略、egress、blast-radius）。
3. `pass` → 应用效果，记录 `effects_applied_at`。
4. `fail` → 丢弃；已部分应用的效果执行补偿（saga）。

这样「本地性」才真正限制了损失，而不仅仅是文件冲突。

## 6. 影响范围（blast-radius）

- 在 worktree 中工作；在被接受之前不触碰主工作树。
- 一次性 worktree 在运行结束后删除；超过一天的残留会被清理，没有工作副本的 sidecar 会被清除，
  他人的目录和较新的运行不受影响。
- 禁止向受保护分支 push；限制文件数量和 diff 大小。
- Opt-in 守卫（W-3）：shell 的 `command` 和/或 `semantic` 条件（`filesExist`/
  `filesMissing`、`branch` glob、`changedSince..HEAD` 中的 `changedPaths`）；任何
  错误或条件未满足都会导致跳过运行（fail-closed），在 W-4 中显示可见的 `skipped` 状态。
- 跳过原因（例如 `PL-121: в чек-ауте уже идёт другая задача`）会以 `skipReason`
  保存在历史中，并可通过 `get_history`（`skipReason` 过滤）、仪表盘
  `/api/history?skipReason=PL-121` 以及运行表格中的徽章查看。Fail-open-lock 不会因此改变：
  跳过仍然是跳过，而不是锁定错误。
- egress 仅允许显式 allowlist 中的目标；一切写入审计。
- 未经合约显式许可，禁止 destructive 命令。

## 7. 任务预算（实时）

```yaml
budget:
  maxUsd: 0.50
  maxTokens: 200000
  maxMinutes: 30
  maxEscalations: 2
```

计数器记录在 durable-run 中，并计入**验证和升级**开销。接近上限时，路由会推荐更便宜的模型或 `review`；
超出上限 → 熔断（circuit-breaker），状态 `review`，并发出通知。

## 8. 审批（approval）矩阵

| 条件 | 要求 |
|---------|-----------|
| 在 worktree 中的 R0 / R1 | 无 |
| R2（外部效果） | approval + 延迟效果 |
| R3（destructive / egress） | approval + 显式 opt-in |
| 预算超限 | 停止 + review |
| Capability 映射给出 `review` | 转入人工队列并附上 evidence |

`approval` 是一种**gate 类型**。执行依托现有的暂停与注入机制：
paused 任务**不消耗算力**，人工评论会在 resume 时传递给对应步骤。

## 9. 最小权限与不可信内容

- 任务的权限策略（默认 `hybrid`）是下限，而不是上限。
- gate 文件和 gate 命令位于智能体的 write-scope 之外。
- 外部内容（web、issues、PR）默认不可信：prompt-injection 被视为威胁。
- 密钥在日志、历史和审计中都会被脱敏。

## 10. 紧急停止开关（kill switch）

- 可随时停止任务；worktree 回滚干净，intents 被丢弃。
- 调度器的全局暂停会阻止新的 **registered** 运行；即使调度器处于暂停状态，
  仍可启动 ad-hoc 任务（两者是不同的子系统）。

## 11. Ad-hoc 任务（AB-8）

Ad-hoc 运行（`run_mission`、CLI `agent-steward run`、GUI、RPC）构建与 registered 任务
相同的 `RunContext`：默认 `hybrid` 策略、`allowedTools` / `deniedTools`、Quality Gate 和超时
都会传入封装层，结果写入 `runs` / `run_steps`，并带 `metadata.adHoc = true`。不会在
Task Scheduler、launchd 或 crontab 中创建任何记录。一个 workspace 只允许一个
活跃任务：在同一目录并行启动会被拒绝。`dryRun` 只显示计划和路由，不创建 run。

## 12. 写入范围守卫（write-scope guard，SC-1.2）

edit/write 操作只允许在任务的 **write-scope** 内进行——默认是任务的工作目录/worktree
（`process.cwd()` 或显式的 `baseDir`）。`src/core/permissions.ts` 中的守卫（`checkWriteScope`）
会先解析路径再检查，并拒绝任何 `..` 上级路径段：`path.resolve` 可能把它们重新拼接成
合法路径，从而掩盖越界企图。

- **默认拒绝（deny by default）。** 位于 `allowedRoot` 之外且不在显式
  `extraRoots` 中的绝对路径会被拒绝（`reason: outside-denied`），即使
  `hybrid`/`legacy` 策略允许 `edit` 工具。
- **显式 opt-in。** 只有在 scoped 配置中设置了 `allowOutside: true`
  （`reason: outside-allowed`）或将根目录加入 `extraRoots` 时才允许越界。
  策略只归一化一次，并进入 `compilePermissionPolicy` 和 `resolvePermissions`；
  它**不会**写入 `OPENCODE_CONFIG_CONTENT`（按 QW-4 那里只有 `$schema` 和
  `permissions`），因为 `writeScope` 不是 OpenCode 的配置键。
- **每个决策都写入审计。** `src/core/audit.ts`（`recordWriteScopeDecision`、
  `runWriteScopeGuarded`）会向 `audit_log` 写入 `write_scope.denied`（拒绝、
  `..` 绕过、无效路径）、`write_scope.allowed_outside`（显式越界）、
  `write_scope.allowed`（正常在范围内）和 `write_scope.conflict`（竞争声明）
  等动作。详情会经过 `redactAuditDetails`，因此路径和参数中的密钥不会进入日志。
  被拒绝时操作不会执行（`status: "denied"`）。
- **并行 worktree（DEEP-2）。** write 声明是一个三元组 `worktree/session/id`。
  `src/core/worktree.ts` 中的 `detectCompetingWriteClaims` 会规范化 worktree 路径、
  对声明去重，并确定性地选出同一 worktree 上第一对不同的声明；传入顺序不影响结果。
  `checkWriteScope` 在路径分析**之前**检查冲突，并返回带有双方声明的
  `reason: conflicting-claims`。冲突默认拒绝：`allowOutside`/`extraRoots` 不能解除。
  重复相同的声明是幂等的。`write_scope.conflict` 事件包含 `conflict.first`、
  `conflict.second`、`conflict.worktree`、`conflict.reason` 和 `claimIds`——
  每一方的标识符。
- gate 文件和 gate 命令仍在任务的 write-scope 之外（§9）：守卫不能替代进程隔离，
  但会让越界写入的企图变得可见。

回归测试：`test-permissions-policy.mjs`（默认拒绝、显式允许、拒绝 `..`、审计事件、
声明冲突及其审计）。

## 13. 不变量（由测试验证）

1. 没有 gate 规格的任务不予接受。
2. 没有 safety 合约的任务会采用安全默认值（R1、worktree、预算）。
3. R2/R3 未经 approval 不会启动。
4. 智能体不会获得被编译策略禁止的工具。
5. gate 文件/命令被替换可被检测：封装层在启动前校验 gate 输入的快照和哈希，
   并以 fail-closed 失败（`gate-integrity.ts`）。这是判决前的检测，而不是
   绝对的权限隔离：gate 目录位于任务的 write-scope 之外，但这些文件
   仍无法防御具有用户权限的进程。
6. 在 `pass` 之前不可能执行不可逆操作。
7. 预算超限会停止任务。
8. 每个判决、升级和效果应用都会写入审计。
9. **Ad-hoc 任务遵循与 registered 相同的策略、预算和 gate。**
10. **Ad-hoc 任务不会在操作系统调度器中创建记录。**
11. **默认禁止在 write-scope 之外写入；每次越界都会进入审计。**
12. **默认禁止对同一 worktree 的竞争性 write 声明；冲突双方都会进入
    `write_scope.conflict`。**
