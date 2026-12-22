# agent-steward

Translations: [English](../README.md) · [Русский](README.ru.md) · [中文](README.zh.md) · [Türkçe](README.tr.md)

> **Don't update this translation — frozen (22.12.2026).** The target documentation languages are English and Russian only; Chinese and Turkish docs are frozen and leave the mandatory locale gate at SCOPE-3. See [VISION-SCOPE.md](../VISION-SCOPE.md) §11.7.

`agent-steward` is a local-first agent orchestration framework built around verified subagent delegation and the Hybrid Gate Router. The current entry point is the OpenCode plugin (V1 ≥ 1.18.29 and V2); the same core is available through MCP, CLI and standalone mode.

The 2026-12-22 scope pivot keeps the delegation core — bounded delegation contract, isolated worktree/guard/durable runtime, objective quality gates, artifact escalation, router L1/L2/L3 in shadow, budgets/ledger, MCP/CLI/`./core`, EN+RU docs — freezes experimental router/runner/adapter work, and removes the legacy scheduler, dashboard, notifications and other periphery in SCOPE-2…SCOPE-4.

Release 0.1.5 still ships the broad legacy surface: 37 agent tools, 65 RPC methods, schema `SCHEMA_VERSION=22`. See the authoritative documents:

- [README.md](../README.md) (English) · [README.ru.md](README.ru.md) (Russian)
- [VISION-SCOPE.md](../VISION-SCOPE.md) · [ROADMAP.md](../ROADMAP.md) · [ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md)
- [CONCEPT.md](CONCEPT.md) · [ARCHITECTURE.md](ARCHITECTURE.md) · [FEATURES.md](FEATURES.md) · [TOOLS.md](TOOLS.md) · [COMPATIBILITY.md](COMPATIBILITY.md)

## License

MIT. No telemetry.
