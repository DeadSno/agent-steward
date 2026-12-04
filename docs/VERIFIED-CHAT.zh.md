# 已验证聊天（S-5，细节 3.19）

Translations: [English](VERIFIED-CHAT.md) · [Русский](VERIFIED-CHAT.ru.md) · [中文](VERIFIED-CHAT.zh.md) · [Türkçe](VERIFIED-CHAT.tr.md).

只有当聊天答案附带可验证的证据时，才会**交付**给用户。
没有证据——礼貌拒绝，答案文本不会进入
结果或 CLI 输出。这是"仅凭证据作答"策略，而不是
试图让模型凭承诺保持诚实。

公共 API：来自 `agent-steward/core` 的 `verifyChatAnswer(input, options?)`
（源码——`src/core/verified-chat.ts`）。该模块是纯的：不读取数据库、磁盘、
网络，不运行命令，也不导入 `@opencode-*`。

## 决策格式

```json
{
  "kind": "verified-chat",
  "version": "1.0",
  "format": "agent-steward.verified-chat",
  "methodologyUrl": "https://github.com/DeadSno/agent-steward/blob/main/docs/VERIFIED-CHAT.md#methodology",
  "delivered": true,
  "answer": "可以显示的答案",
  "refusal": null,
  "accepted": { "gates": 1, "sources": 0, "recipes": 0 },
  "evidenceCount": 1,
  "reasons": []
}
```

| 字段 | 含义 |
| --- | --- |
| `delivered` | 仅在交付答案时为 `true` |
| `answer` | 答案文本，拒绝时为 `null` |
| `refusal` | 拒绝原因，或 `null` |
| `accepted.gates` | 接受的客观门禁 |
| `accepted.sources` | 接受的来源引用 |
| `accepted.recipes` | 接受的已通过门禁的配方（S-4） |
| `evidenceCount` | 提交了多少证据 |
| `reasons` | 证据被接受/拒绝的原因；成功时为空 |

## 证据类型

### `gate` — 客观门禁

```json
{
  "kind": "gate",
  "source": "test-open-spec.mjs",
  "command": "node test-open-spec.mjs",
  "passed": true,
  "objective": true,
  "recordedAt": "2026-11-24T10:00:00.000Z",
  "commit": "9db0d75"
}
```

仅接受 `passed: true` **且** `objective: true`，且 `source`/`command` 非空、
日期为有效 ISO 格式、并且（如果提供）至少 7 个字符的十六进制提交。
这是最强的证据类型：决定由代码做出。

### `source` — 来源引用

```json
{
  "kind": "source",
  "source": "docs/OPEN-SPEC.md",
  "locator": "#methodology",
  "quote": "答案所依据的逐字引用。",
  "checkedAt": "2026-11-24T10:05:00.000Z"
}
```

需要路径/URL、锚点或行号、逐字引用和 ISO 检查日期。

### `recipeId` — 已通过门禁的配方

如果提供了 `recipeId`，则调用 S-4 库中的 `verifyRecipe()`。只有当配方的 YAML
有效且声明的门禁具有客观确认时，配方才算作证据。
示例：`recipeId: "open-spec"`。

## 拒绝策略

- 完全没有接受的证据——拒绝；
- **任何**提交的证据无效——完全拒绝（不会部分
  信任未经验证的输入）；
- `objective: false`（模型的自我评估）不算作证据；
- 未知证据类型、空配方、错误日期或错误
  提交——拒绝；
- `options.minEvidence`（默认 `1`）设置接受证据数量的阈值；
  无效值是验证错误。

拒绝时 `answer` 为 `null`，原因来自第一个 `reasons`。在 CLI 中，
原因打印到 `stderr`，答案文本完全不打印。

<a id="methodology"></a>

## Methodology / 方法论

1. 制定答案并列出其依据的证据。
2. 每条证据按形式和客观性（门禁）检查，
   或按路径/锚点/引用的存在性（来源）检查，或通过 `verifyRecipe()` 检查。
3. 如果所有证据都被接受且数量不低于阈值——交付答案；
   否则——无答案文本的理由拒绝。

### 诚实的限制

- 验证器**不会重新读取来源**，也不会证明引用
  确实存在于指定锚点的文件中。它检查证据的结构。
  这是调用方的责任；对于严格检查，
  使用带命令的客观门禁。
- 证据是截至 `recordedAt`/`checkedAt` 日期的快照，不是
  该提交的代码仍然有效的保证。
- S-4 的配方根据记录的证据验证，而不是通过
  重新运行其门禁命令。
- 该模块不调用模型，也不知道答案文本在实质上是否真实：
  它检查**理由**的存在和质量，而不是语义。

## CLI

```bash
agent-steward chat verify answer.json --json
agent-steward chat verify answer.json
```

退出码：`0`——答案已交付，`1`——拒绝/数据损坏，`2`——参数无效。
文件是包含字段 `answer`、`evidence` 和可选 `recipeId` 的 JSON 对象。
