# CONCEPT — 本地优先的可验证代理任务编排

Translations: [English](CONCEPT.md) · [Русский](CONCEPT.ru.md) · [中文](CONCEPT.zh.md) · [Türkçe](CONCEPT.tr.md).

> **Frozen translation (pivot 2026-12-22).** Target documentation languages are EN + RU; zh/tr are frozen and no longer developed. Read §13.6 of [CONCEPT.md](CONCEPT.md) (EN) / [CONCEPT.ru.md](CONCEPT.ru.md) for the current verified-delegation scope.

> 状态：项目 **agent-steward** 的北极星。任何功能决策都以它为准则。
> 系统采用混合模式：任务由触发器发起**或 ad-hoc**，由用户自行决定。

## 摘要

本地模型在开放式创作方面能力有限，但在受限、可验证的任务上表现称职。客观验证既便宜又可靠。因此：便宜的本地模型尽力完成**尽可能多的可验证工作**；客观的关卡决定是接受结果，还是升级到昂贵的云端；每一次结果都会反馈给系统——路由更精准，本地模型也更能胜任针对你特定任务的工作。随着时间的推移，本地部署将逐渐演变为个人化、私密、廉价且越来越聪明的劳动力。

这就是产品本身。其余部分都是外围组件，包括调度器。

---

## 1. 问题

对于希望实现自主 agent 工作的开发者来说，目前只有三个糟糕的选项：

1. **不自动化** — 例行工作仍然需要人工完成。
2. **在云端自动化** — 每次运行都要消耗 token，代码外泄，无法掌控执行的内容和流向。
3. **天真地在本地自动化** — 弱模型会默默产出缺陷、崩溃、结果重复；缺乏信任，项目最终被放弃。

三个问题的根源在于：**缺少一个同时具备低成本、私密性和可验证可靠性的代理劳动层。**

- OpenCode 提供了代理，但没有提供监督：capability 路由、客观关卡、诚实的成本节约和 learning-loop。
- 云端编排器提供了规模，但没有提供私密性和本地成本节约。
- Swarm 框架提供了协作能力，但没有提供可靠性和成本节约。
- 调度器提供了排程，但没有提供验证和损害控制。

这个细分市场是空的：**本地优先、可验证、可复利增长的编排**。

## 2. 核心洞察

本地模型的弱点并非定局，而是一个可以通过架构规避的限制：

- 本地代理擅长处理**范围有限、脚手架完善、客观可验证**的任务。这正是一大批真实日常工作的来源。
- **客观验收门**（测试 / 代码风格检查 / 数据模型 / diff 应用 / 命令）成本低且不撒谎。它让本地代理尽可能多地承担任务：缺陷会被捕获并升级处理，而不是流入生产环境。
- 验收门的产出——**免费的标注**：它们教会代理路由，并积累 gate-passed 数据集用于权重训练。

验收不是监管，而是**经济引擎与学习引擎**。

## 3. 这是什么

**构建在 OpenCode 之上的框架级监督器**：本地代理充当控制平面，接收任务——**按需（由用户指定）或由触发器/定时任务**——将其分解为带角色的步骤，将每个步骤分配给**最便宜且有能力**的执行者（本地代理 → 仅在验收失败时才调用云端），客观验证结果，诚实地计算节省并实现复利增长。

比喻：混合编制的工头。便宜的本地学徒在检查员的监督下完成有限的工作；昂贵的云端专家只在检查员判定学徒不合格时才被召唤；每次检查都会让学徒在你的手艺方面变得更出色。

你可以随时手动召唤工头——他并不常驻于日历之中。

## 4. 目标与验收标准（北极星指标）

四根支柱——**可靠、私密、便宜、复利增长**（见下表）。这是一份独立的系统属性清单，而非优先级公式。

冲突时的优先级公式是另一回事：
**可靠 > 私密 > 便宜 > 短期功能**。它的最后一项——
**不是第四根支柱**：这是最先被牺牲的东西。第四根支柱「复利增长」并非与「短期功能」对立，而是通过推迟短期功能来实现累积。`explore` 是一项受控的「今天便宜、明天复利」的投资。

| 支柱 | 含义 | 指标 |
|---|---|---|
| **可靠** | 零静默失败 / 零双重运行 / 零 fake-done / 零仓库污染 | trust-incident = 0；门禁独立且 tamper-evident；审计完整性 |
| **私密** | control plane、数据、审计、triage 均本地化 | 本地推理/数据占比 %；cloud-egress 仅限显式授权并全程记录 |
| **便宜** | 本地化覆盖尽可能多的 gate-able 任务 | net-节省（扣除验证/升级/overhead），local share，escalation rate |
| **可复利** | success rate 与节省随用户增长而提升 | local success_rate 与 first_pass_rate 趋势 ↑，适配器 eval-lift，scaffolding 增长 |

一句话目标：**开发者把自己的例行工作交给 AI 代理——按需或按排程，便宜、私密、可靠——并且他的本地部署每周都会针对他的任务变得更高效、更省钱。**

## 5. 能力（它能做什么）

- **使命** = 目标 + 范围 + 明确的验收标准（gate）。没有标准就不是使命，而是抽奖。
- **混合输入**：ad-hoc（工具/CLI/GUI/RPC）、内部（链式、DAG、retry、升级）、registered（cron、once、file、git、mcp-event、webhook）。在操作系统调度器中注册**可选**。
- **分解**为步骤/角色（planner → implementer → reviewer …）。
- **Capability-aware 路由（3 层）**：
  - **第 1 层 — 静态规则（0 令牌，即时）：**
    ```json
    {
      "read_file": { "transport": "direct", "executor": "local" },
      "write_file": { "transport": "direct", "executor": "local" },
      "run_tests": { "transport": "direct", "executor": "local" },
      "apply_diff": { "transport": "direct", "executor": "local" },
      "github_create_pr": { "transport": "mcp", "executor": "local" },
      "jira_update_task": { "transport": "mcp", "executor": "cloud" }
    }
    ```
  - **第 2 层 — Capability Map（0 令牌）：** SQLite `task_type → model / success_rate / first_pass_rate / avg_attempts / avg_cost / avg_time / last_10_runs`。基于 gate 结果训练，旧数据带衰减。可靠性高 → 本地；低 → 云端或人工评审。
  - **第 3 层 — 本地模型（仅用于分解和消歧）：** 模型不路由每个步骤。
  - **gate 失败时的升级 — 按规则执行，无需模型参与。**
- **Reliability 取代二元结果**：「一次通过」≠「第三次通过」；first_pass_rate 和平均尝试次数参与路由。
- **客观验证**（keystone）：失败 → 升级 / 重试 / 回滚；绝不听信代理的「已完成」。Gate **始终 hard**。
- **Gate 完整性**：gate 文件和命令位于代理 write-scope 之外；snapshot 以及 gate 输入和政策在开始时固定，并在作出裁决前核对。Flake/infra 结果不用于训练地图。Shadow/canary — 用于路由和适配器，不用于验收产物。
- **延迟外部效应**：gate 之前代理声明意图（`effect_intents`），而不是执行不可逆操作。应用仅在 pass 之后；失败则丢弃或补偿。
- **使命安全契约**：风险等级在**执行前**编译为可执行策略（allow/deny、egress、强制 gate、预算）。
- **诚实经济**：savings ledger（净反事实，考虑升级、验证和 overhead），按步骤和模型统计令牌/成本。
- **完整审计**：谁、用什么工具、哪个文件、何时、为何升级。Ledger — tamper-evident（哈希链），不是安全边界。
- **Learning-loop**：capability 地图 → 成功决策的 scaffolding/few-shot → eval-harness → shadow → canary → (staged) LoRA 在 gate-passed 数据集上。
- **按选择实现的自主性**：ad-hoc 或调度；可重启；不重复；不卡死；leases/locks/超时/预算。

## 6. 执行循环（及其任务）

1. 接收任务：目标 + scope + gate 规格 + **安全合同**；
   编译策略（风险等级 → allow/deny + egress + 强制
   关卡 + 预算）；如风险等级要求，则进行 approval。
2. 拆分为步骤，分配角色（本地模型——仅在此处）。
3. **步骤路由**：静态规则 → 结合 reliability
   （first_pass_rate、重试次数、衰减）的 capability 地图，优先本地 first，
   explore 设上限。
4. **Context compilation**：为所选模型的窗口与预算令牌收集 bundle —
   scaffolding/few-shot 来自 ledger + repo-map。升级时重新构建。
5. 执行步骤：步骤级 capability issuance（TTL），最小权限，
   worktree/sandbox；外部效应——仅意图。
6. 运行 **hard、independent、tamper-evident、flake-aware** 关卡。
   - 通过 → 应用意图 → ledger（节省 + 示例 + provenance）→ 更新地图。
   - 失败 → 升级 / 重试 / 在可用预算内回滚；升级返回至步骤 3。
7. 收集任务产物（worktree 的 diff/PR、报告、审计轨迹）。
8. 如实汇报：net-节省、success rate、first_pass_rate、escalation rate、
   overhead。
9. 更新路由/eval；定期——微调适配器（staged、opt-in）。

步骤 3–6 —— 每个任务步骤的内部循环。
贯穿层：遥测（每步 span）、实时预算、审计、durable state。
Human review / approval —— **关卡类型**，可在任何步骤使用；暂停不消耗 compute。

## 7. 架构（分层）

```
[ ВХОДЫ-АДАПТЕРЫ ]
  ad-hoc:      run_mission / CLI / GUI / RPC        ← без регистрации в ОС
  внутренние:  chain / DAG / retry / escalation     ← без регистрации в ОС
  registered:  cron / once / file / git / mcp / webhook
        │
        ▼
[ MISSION RUNTIME — ядро ]
  intake: цель + scope + gate-спека + safety → компиляция политики + бюджет
        │
  createRun (durable, trigger_kind)
        │
  planner: декомпозиция на шаги/роли
        │
  router: capability-карта + reliability → локаль first; explore capped
        │        │ эскалация → возврат к router
        │        ▼
        │   [ облачные модели (fallback) ]
        ▼
  context compilation: окно модели + бюджет токенов (scaffolding + repo-map)
        │
  executor: OpenCode-агенты, capability issuance (TTL), worktree/sandbox
            внешние эффекты → intents (не применяются)
        │
  GATE: hard, независимый, tamper-evident, flake-aware   ← keystone
        │ pass                          │ fail
        ▼                               ▼
  применить intents → ledger      escalate / retry / rollback
        │
  learning: карта → scaffolding → eval → shadow/canary → LoRA (staged)
        │
  control plane: локальный, приватный, аудит, dashboard

[ РЕГИСТРАЦИЯ ТРИГГЕРА — опционально ]
  Task Scheduler / crontab / launchd — только для registered-входа
```

对象：**任务（mission）** — 工作单元；**任务模板 + 触发器（task）** — 可选；**运行（run）** — 任务的 durable 执行。

本地优先体现在 **control plane 与路由**；推理是混合架构。
隐私 = 数据/审计/管理均本地化，而非「零云端令牌」。

## 8. 边界（不是什么）

- 不是无上限的 AGI-swarm：任务有限，且有明确的验收标准。
- 不是用复杂任务替换有能力的云端模型：云端是升级路径。
- 不是取消关键内容的人工评审：门禁抬高下限，而非上限。
- 不是云端 SaaS，也不是 multi-machine：本地 control plane，单机运行。
- 不是「插件式调度器」：scheduler/通知/分析属于触发器和配套组件。
- **不是「仅调度器」**：无排程的 ad-hoc 任务同样享有完整入口。
  在调度器中注册 OS 是可选的；调度器不可用不会阻塞核心。

## 9. 灵魂：flywheel

更多任务 → 更多本地尝试 → 更多门禁结果 → 更准确的 capability 地图和更多示例 → **示例被注入上下文** → 更高的 local first_pass_rate → 更多节省和更强的适配器 → 更多任务
因此，值得让任务流经本地。

关键环节：示例不只是累积，而是**被使用**（context compilation）。
没有它，flywheel 就无法运转。

## 10. 硬件现实（设计时已考虑的限制）

目标起步配置为消费级（例如 RTX 3050 8 GB，16 GB RAM）。由此：
- 推理本地进行：QLoRA/量化 3–8B；
- 训练：仅 QLoRA 3–4B，low-rank，使用累积的 gate-passed 数据集，以批次方式而非在线方式进行；
- 分阶段升级：先做 scaffolding/路由（成本低、可立即完成），权重则在数据集和硬件具备条件时再上；
- context compilation 是必需的：上下文窗口小不是放弃任务的理由。

LP-1.1/1.2 规定了数据集标准和强制的离线 eval：仓库保存版本化的快照，以及指向外部流水线权重的符号引用。
在线训练在格式层面被禁止；仅在将适配器指标与先前固定的基线比较后，才允许启用适配器。

设计不依赖特定硬件：capability 地图和门禁在弱机和强机上均可工作；改变的只是本地承担的任务比例。

## 11. 我们如何判断“已完成”（done 概念定义）

垂直切片端到端可运行且可度量：

1. **ad-hoc** 任务带有显式 gate 和 safety 契约，策略已编译，任务已分解——**无需在操作系统调度器中注册**；
2. 步骤依据 capability 地图按 local-first 方式智能路由，并考虑可靠性；
3. gate 已客观验证；失败被升级/回滚，且不存在静默失败；irreversible 操作在 pass 之前未发生；
4. ledger 展示了诚实的 net 经济性和 escalation rate；
5. learning-loop 更新了 capability 地图，沉淀了示例并**复用了**它；
6. 对等性：同一份 spec 通过 registered 入口得到相同的路线和判定；
7. 在 N 周固定任务集上：local success_rate 和 first_pass_rate ↑，net 经济性 ↑，同时质量保持不变（eval 未退化）。

当 1–7 可复现时，概念即达成；此后的所有工作都等同于规模化。

## 12. 未决问题 / 风险（坦诚而言）

- 边界任务上本地判定的质量 → 规则/阈值与 shadow 模式，而非对模型的盲目信任。
- 验证成本 → 计入 net 经济模型，并加以缓存。
- Explore 可能浪费资源 → capped explore 预算，按任务类型使用 bandit。
- 权重数据集积累缓慢 → staged 渐进训练，不承诺在线 LoRA。
  LP-1.2 增加离线候选（`buildLoraAdapterCandidate`、`evaluateLoraAdapter`、`promoteLoraAdapter`）：success_rate 或 first_pass_rate 下降超过 0.02，或 net 经济下降超过 1 USD，将阻止启用。权重由外部流水线生成，仓库仅保存引用和门禁决策。
- LP-1.3 增加影子模式：启用以零流量份额的记录固定（`LORA_SHADOW_TRAFFIC_SHARE`），切换到 5% 份额的 canary 模式需要与基准比较指标，回滚将两项份额归零并恢复基准快照。基于 2026.11.25 的实测快照（183 行、122 个用例、success_rate 0.2593、first_pass_rate 0.4208、net 2.3389 USD，含 $0.244 的验证成本）完全流量未启用：训练保持 staged，在线学习被禁止。
- ST-51 将此次 rollout 与能力地图关联：适配器记录以 `adapter:<id>` 为键，链接为 `offline://adapter/<id>`，eval-lift 仅通过 shadow 模式影响路由——基础目标与 0% 流量保持不变。shadow 0% → canary 5% 通过 `gateLoraCanary` 完成，门禁失败则回滚并保留基准恢复命令（CONCEPT §10）。
- 即使有门禁也存在 prompt-injection → 门禁 + 审计 + allowedTools 作为底线；外部内容默认不可信；关键之处是人。
- **Reward hacking**：代理篡改测试/门禁 → 创建任务时 `src/core/gate-integrity.ts` 在 `PLUGIN_DIR/gate-snapshots/` 记录门禁输入的 snapshot（hook 命令/文件、prompt、超时），并以 SHA-256 哈希；两种包装在门禁启动前直接校验哈希。快照缺失或哈希不符 → fail-closed：门禁不执行，启动计为错误。强制测试攻击（替换 gate 命令/hook）包含在 `npm test` 以及 Windows、macOS、Linux 的 CI 中。该措施保护**门禁定义**，而非仓库源代码——门禁所检查的内容。因此 ST-119 增加第二层：两种包装在启动前按掩码（测试、`*.test.*`、`*.spec.*`、ESLint/Biome/TS/Vitest/Jest/Playwright 配置）提取所有门禁文件的 SHA-256，并在门禁成功后再次通过 `gate-integrity.ts gate-files-verify` 比较。掩码中任何文件的变化都会给出 `suspicious-pass` 判定：历史保持 `partial` 并带显式标记，ledger `gate_outcomes` 获得独立 verdict（不会进入客观指标 `pass`/`fail`），仪表板和 `get_analytics` 显示该标志，diff 写入隔离区 `PLUGIN_DIR/gate-quarantine/` 且永不被自动应用。掩码由 `AGENT_STEWARD_GATE_FILE_MASKS` 覆盖；allow 路径 `AGENT_STEWARD_GATE_ALLOW_PATHS` 不适用于此检查，否则对测试自身的修改又会悄然通过。write-scope 之外的权限仍属计划；带哈希链的 `gate_outcomes` 已实现（ARCH-1.2/1.3：`prev_hash` + `row_hash`，`verifyGateOutcomeChain()`），这是 tamper-evident 审计，而非安全边界。Status: ✅（门禁快照、门禁文件快照、`suspicious-pass` + 隔离区、ledger 链）。
- **判定前不可逆** → 延迟效应（intents）与补偿。
- **ledger 哈希链** — tamper-evident 审计，**而非**安全边界；边界是权限与隔离。
- **按假设建立依赖** → 优先复用现有方案；仅在必要性得到证明时才引入新引擎/数据库。

## 13. 发展战略：从插件到框架

### 13.1 本地智能

在本地模型上实现最大程度的可验证工作，并具备复利效应。客观的门槛成本低且不撒谎，因此本地模型被导向处理最大量的任务：缺陷会被捕捉并升级。门槛的产出——免费的标注。

### 13.2 多智能体编排

将任务按角色分解为步骤。每个步骤都分配给成本最低且具备相应能力的执行者；仅在门禁失败时才启用云。

### 13.3 Control Plane 的持续改进

现有功能（计划器、DAG、矩阵、Quality Gates、GUI、审计）——
是信任的基石，而非独立产品。它与核心同步开发。

### 13.4 通往普适性的路径

- **阶段 1（当前）：** 与 OpenCode V1 和 V2 深度集成——单一包、dual export、共享核心。
- **阶段 2：** 分离 mission runtime，使其独立于操作系统调度器，并引入执行抽象层（Agent Executor Interface）。
- **阶段 3：** 通用编排框架，通过 MCP 或标准 API 兼容任何代理；互操作性——通过稳定格式（pipeline YAML、SQLite ledger）和 MCP 实现，而非通过迎合他人的分层方案。

## 14. 面向人的产品（而非用于销售）

- **用户主权。** 数据本地化且可导出；路由可重新定义；训练可关闭；无需账号、SaaS 和遥测。
- **场景自由。** 可以无日程生活，可以按日程生活，也可以混合使用。一次性工作无需注册任务。
- **诚实。** “节省 $”采用保守估算，并附计算方法；指标可从 ledger 复现。术语为 tamper-evident，而非 tamper-proof。
- **低门槛。** 在普通硬件上运行，默认安全，默认设置清晰，多语言文档。
- **持久性。** 采用成熟技术，依赖少，格式稳定，迁移纪律严格：多年后依然可以运行。
- **开放。** pipeline 和 ledger 采用开放格式，提供配方库，skill 生态——社区无需 maintainer 即可扩展。
- **有底线，而非有上限。** gate 和 approval 提升最低质量与安全标准；关键决策仍由人掌控。

---

*仓库中任何不推进 §4 中至少一个支柱、也不与 §8 相一致的变化——都不是目标，而是噪声。*
