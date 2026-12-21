# Контекст-пак эскалации
- Задача: ad-hoc-mxxh9rz8-160e0353
- Шаг: ad-hoc-mxxh9rz8-160e0353
- Маршрут: local → cloud
- Exit-код: 1
- Bundle-версия: 1

## Исходные ограничения

- Fix-not-redo (HYB-2.2): правь существующий артефакт локальной попытки (diff и логи в пакете), не пере-решай задачу с нуля.

## Запретные маски

Писать только внутри write-scope: C:\agent-steward; всё вне — запрещено.

## Сводка прошлых попыток

- попытка 1: verdict=fail gate=fail — Обёртка миссии завершилась с кодом 1.

## Причина эскалации

Классификация: infra
Обёртка миссии завершилась с кодом 1.

## stdout (хвост, до 40 строк)

```text
[2026-12-21 19:19:57] [agent-steward] Запуск задачи 'ad-hoc-mxxh9rz8-160e0353'...
[2026-12-21 19:19:58] [agent-steward] PL-105: WorkingDirectory 'C:\agent-steward' is a git worktree - snapshot/isolation active.
[2026-12-21 19:19:58] [role-scoped] opencode config passed via OPENCODE_CONFIG_CONTENT
[2026-12-21 19:19:58] [policy] policy=hybrid
[2026-12-21 19:19:58] [stage:run][run:3] Запуск агента: C:\Users\TshK\AppData\Roaming\npm\opencode.ps1
[2026-12-21 19:19:58] [stage:run][run:3] Ожидание ответа модели: default
[2026-12-21 19:19:58] [agent-steward] opencode-session: id=ses_7f98ba4d08ba45c78da1aeab678faac2 standalone=0
[2026-12-21 19:21:26] [stage:run][run:3] Ответ модели получен: код=1, за:88с, модель=default
[2026-12-21 19:21:26] [agent-steward] ST-65.41: ответ агента не содержит результата (empty agent answer (no text in run log)); без quality gate прогон будет partial.
[2026-12-21 19:21:26] [agent-steward] Задача 'ad-hoc-mxxh9rz8-160e0353' завершена частично. ST-65.41: ответ агента не содержит результата (empty agent answer (no text in run log)); для локальной модели добавьте answerExpect или content gate и структурированный вывод (FINDING: 1..N, VERDICT: PASS|FAIL|PARTIAL, READ: <paths>).
[agent-steward] worktree run exit code: 1
```

## stderr (хвост, до 40 строк)

```text
Обёртка миссии завершилась с кодом 1.
```

## git diff --stat

```text
package.json |  3 ++-
 src/cli.ts   | 66 +++++++++++++++++++++++++++++++++++++++++++++++++++++++++++-
 2 files changed, 67 insertions(+), 2 deletions(-)
```

## git diff (усечён)

```text
diff --git a/package.json b/package.json
index c1060f7..177d27a 100644
--- a/package.json
+++ b/package.json
@@ -112,5 +112,5 @@
     "prepublishOnly": "npm run build",
     "pretest": "npm run build",
-    "test": "node test/unit/test-open-spec.mjs && node test/unit/test-router.mjs && node test/unit/test-scorecard.mjs && node test/unit/test-recipes.mjs && node test/unit/test-verified-chat.mjs && node test/unit/test-scaffold.mjs && node test/unit/test-sqlite.mjs && node test/unit/test-user-version.mjs && node test/integration/test-run-state.mjs && node test/integration/test-run-journal.mjs && node test/integration/test-run-resume.mjs && node test/integration/test-step-idempotency.mjs && node test/integration/test-run-dlq.mjs && node test/integration/test-run-context.mjs && node test/integration/test-dlq-gui.mjs && node test/integration/test-pause-gui.mjs && node test/unit/test-router-rules.mjs && node test/integration/test-capability-map.mjs && node test/unit/test-lora-capability.mjs && node test/unit/test-planner.mjs && node test/integration/test-escalation.mjs && node test/integration/test-escalation-context.mjs && node test/unit/test-router-dispatch.mjs && node test/unit/test-router-learning.mjs && node test/integration/test-execution-pipeline.mjs && node test/integration/test-execution-capability-learning.mjs && node test/integration/test-mission-run.mjs && node test/integration/test-crash-recovery.mjs && node test/unit/test-prompt-argv.mjs && node test/integration/test-ps-watchdog.mjs && node test/integration/test-workspaces.mjs && node test/unit/test-role-scoped.mjs && node test/unit/test-permissions-policy.mjs && node test/integration/test-dry-run.mjs && node test/integration/test-matrix.mjs && node test/integration/test-matrix-lifecycle.mjs && node test/integration/test-matrix-sync.mjs && node test/integration/test-retention.mjs && node test/unit/test-metrics.mjs && node test/integration/test-budget.mjs && node test/integration/test-budget-inflight.mjs && node test/unit/test-savings.mjs && node test/integration/test-schedule-v2.mjs && node test/unit/test-notifications-v2.mjs && node test/unit/test-notifications-dedup.mjs && node test/unit/test-notifications-embedding.mjs && node test/unit/test-notifications-summary.mjs && node test/unit/test-settings.mjs && node test/unit/test-notifications-v3.mjs && node test/integration/test-triage.mjs && node test/integration/test-triage-rules.mjs && node test/integration/test-triage-compare.mjs && node test/integration/test-triage-chain.mjs && node test/integration/test-triage-shadow.mjs && node test/integration/test-triage-audit.mjs && node test/integration/test-triage-async.mjs && node test/integration/test-local-ai.mjs && node test/unit/test-local-ctx.mjs && node test/unit/test-model-profile.mjs && node test/unit/test-automations-overlay.mjs && node test/unit/test-prompt-budget.mjs && node test/unit/test-degradation-ladder.mjs && node test/unit/test-local-model-setup.mjs && node test/unit/test-local-model-probe.mjs && node test/unit/test-patch-contract.mjs && node test/unit/test-structured-output.mjs && node test/unit/test-ab-local.mjs && node test/unit/test-daygate.mjs && node test/unit/test-context-cache.mjs && node test/unit/test-local-models-status.mjs && node test/unit/test-local-models-economics.mjs && node test/unit/test-dataset-export.mjs && node test/unit/test-weekly-compounding.mjs && node test/unit/test-write-scope-masks.mjs && node test/unit/test-artifact-freshness.mjs && node test/unit/test-local-vram.mjs && node test/unit/test-tool-call-guard.mjs && node test/unit/test-local-progress.mjs && node test/unit/test-secrets.mjs && node test/integration/test-audit.mjs && node test/integration/test-profiles.mjs && node test/unit/test-env.mjs && node test/integration/test-agent-tools.mjs && node test/integration/test-self-analysis.mjs && node test/unit/test-skill.mjs && node test/integration/test-integrations.mjs && node test/integration/test-one-shot.mjs && node test/integration/test-session-continuity.mjs && node test/integration/test-task-status.mjs && node test/integration/test-jobs-view.mjs && node test/integration/test-dag.mjs && node test/integration/test-dashboard.mjs && node test/integration/test-dashboard-trust.mjs && node test/integration/test-dashboard-dag.mjs && node test/integration/test-dashboard-json.mjs && node test/integration/test-dashboard-xss.mjs && node test/integration/test-profile-isolation.mjs && node test/unit/test-docs.mjs && node test/integration/test-feedback.mjs && node test/integration/test-feedback-worker.mjs && node test/unit/test-glob.mjs && node test/integration/test-git-trigger.mjs && node test/integration/test-window-v3.mjs && node test/unit/test-i18n.mjs && node test/integration/test-lock-format.mjs && node test/integration/test-stale-lock.mjs && node test/integration/test-task-name-limit.mjs && node test/integration/test-task-name-limit-profile.mjs && node test/integration/test-delete-profile.mjs && node test/integration/test-execution-hardening.mjs && node test/integration/test-path-safety.mjs && node test/integration/test-watch-paths.mjs && node test/integration/test-windows-oem.mjs && node test/integration/test-schtasks-errors.mjs && node test/integration/test-schtasks-locales.mjs && node test/integration/test-cron-to-schtasks.mjs && node test/integration/test-mac-cron.mjs && node test/integration/test-mac-launchctl.mjs && node test/integration/test-at-fallback.mjs && node test/integration/test-shutdown.mjs && node test/integration/test-dual-entry.mjs && node test/integration/test-v1-integration.mjs && node test/integration/test-usage-from-log.mjs && node test/integration/test-posix-e2e.mjs && node test/integration/test-bash-watchdog.mjs && node test/unit/test-model-validation.mjs && node test/integration/test-run-now.mjs && node test/integration/test-task-name-collision.mjs && node test/integration/test-pause-one-shot.mjs && node test/integration/test-package-exports.mjs && node test/integrat
```