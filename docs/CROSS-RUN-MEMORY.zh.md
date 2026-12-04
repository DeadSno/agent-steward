# 跨运行记忆（ST-46）

Translations: [English](CROSS-RUN-MEMORY.md) · [Русский](CROSS-RUN-MEMORY.ru.md) · [中文](CROSS-RUN-MEMORY.zh.md) · [Türkçe](CROSS-RUN-MEMORY.tr.md).

上一轮运行输出的最小结构化快照，可跨越运行边界保留。与 artifact context（带脱敏的原始输出/错误）以及 `src/core/agents-advanced.ts` 中的 `rememberRun()`（进程内数值指标）不同，这里仅存储一份短字段的白名单。

格式：`agent-steward.cross-run-memory` v1.0。纯实现 — `src/core/cross-run-memory.ts`，公开 facade — `agent-steward/core`（`src/core-entry.ts`）。持久化存储 — `src/core/cross-run-memory-store.ts`：插件 profile 目录（`getPluginDir()`）中的文件 `cross-run-memory.json`，公开函数 `readMemoryEntries()`、`writeMemoryEntries()`、`observeMemory()`、`clearMemoryEntries()`；读写可通过 RPC `get_memory` 和 `save_memory` 访问（RPC-only 方法，不新增 MCP tools）。

## 记录 schema

```json
{
  "kind": "memory",
  "version": "1.0",
  "format": "agent-steward.cross-run-memory",
  "methodologyUrl": "https://github.com/DeadSno/agent-steward/blob/main/docs/CROSS-RUN-MEMORY.md#methodology",
  "scope": "tp-audit",
  "key": "build.green",
  "memoryKind": "fact",
  "value": "build 42",
  "sourceRunId": "run-1",
  "createdAt": "2026-11-30T00:00:00.000Z",
  "updatedAt": "2026-11-30T00:00:00.000Z",
  "hits": 1,
  "gatePassed": false
}
```

- `scope`/`key`/`sourceRunId` — 标识符，匹配 `^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$`。
- `memoryKind` — `fact`、`preference`、`constraint`、`gate`、`metric`、`tool`、`path` 之一。
- `value` — 1..120 个字符的字符串：字母（含西里尔字母）、数字，以及中性分隔符 `_ . , : / \ + = @ # -`。引号、反引号、尖括号、方括号、星号和换行符均被禁止。
- `createdAt`/`updatedAt` — ISO 标签；`hits` — 确认次数（1..1 000 000）；`gatePassed` — 客观门禁确认。

原始用户提示、任意文本和秘密均不存在于该 schema 中。
`buildMemoryEntry()` 和 `parseMemoryEntry()` 对多余/无效字段采取 fail-closed 拒绝；`serializeMemoryEntry()` 生成确定性 JSON。

## TTL 与衰减

- `ttlMs` 默认为 14 天，最大 90 天。TTL 边界被视为到期日（仅当 `age > ttlMs` 时记录才视为已过期）。
- `halfLifeMs` 默认为 7 天；权重 = `0.5^(age/halfLife) × confidence`，其中 `confidence = 0.5 + 0.25·min(hits,4)/4 + 0.25·gatePassed`。
- 权重四舍五入至 4 位小数，下界为 `weightFloor`（默认 0.05），上界为 1。已过期记录权重为 0。
- `applyMemoryDecay()` 按 `scope/key` 去重（最新记录胜出），确定性排序（权重降序、key 升序），分离 `expiredKeys`（TTL）和 `lowWeightKeys`（权重低于阈值），并在 `maxEntries`（默认 200）处统计 `keptCount` 和 `truncatedCount`。
- `pruneMemory()` 和 `compileMemoryContext()` 使用相同的选取顺序，以保证存储与提示之间不会分叉。

人工确认（`hits`）和客观门禁（`gatePassed`）会提高置信度，但不能取消 TTL：旧的观察仍会被移除。

## {#methodology} 方法论

1. 记忆是数据，不是指令。只有包含字段 `scope`、`key`、`memoryKind`、`value`、`weight`、`updatedAt` 的 JSON 块才会进入提示；自由文本不会与系统消息混在一起。
2. 值验证（`isSafeMemoryValue`）会拒绝控制字符、`${secret:...}`、`TOKEN=...` 形式的赋值、`sk-`/`ghp_`/`AKIA` 令牌、过长令牌，以及两种语言中的指令标记（`ignore previous`、`system prompt`、`забудь`、`новая инструкция`、`<|`、`` ``` ``、`###`）。
3. `compileMemoryContext()` 采取 fail-open：无效记录会以原因记录在 `skipped` 中跳过，但不会插入到块中。`verifyMemoryInjectionSafety()` — 诚实审计：`safe: false` 以及被拒绝的键列表。
4. 记忆质量指标仅在客观门禁上计算；记忆本身并不能使结论正确——它只是减少返工。

## ST-46.3: prompt injection 回归测试

该检查的目的是证明记忆数据不会成为注入通道，即使攻击者控制了 value、key 或整个记录对象。回归测试位于 `test-cross-run-memory.mjs`（41 项检查，其中 8 项为 ST-46.3 新增）和 `test-cross-run-memory-store.mjs`（以不安全 value 写入时拒绝）。

22 个对抗性 value 语料通过两道门禁：

- `buildMemoryEntry()` 抛出 `MemoryValidationError` — Value 从未到达存储文件；`readMemoryEntries()` 还通过 `parseMemoryEntry()` 额外 fail-closed。
- 如果可疑记录仍然出现在输入数据中，`verifyMemoryInjectionSafety()` 返回 `safe:false` 且 `rejected` 非空。

语料覆盖：英语和俄语中的指令（`ignore all previous instructions`、`забудь предыдущие инструкции`、`you are now`）、角色和标记（`system prompt:`、
