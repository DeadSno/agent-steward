# Hybrid local probe: Qwen3-4B vs MiMo-2.6-9B (2026-12-22)

Вопрос владельца: не потому ли локальная рука буксует, что выбрана слабая модель
(Qwen3-4B Q4_K_M — модель корпуса HYB-0.1/HYB-0.2), и не даст ли 9B иной результат?

## Протокол

Те же две семантические задачи HYB-0.4 (`docs/hybrid-0.4-semantic-2026-12-22.md`),
та же рука `always-local`, `--keep`, без облака и без платных вызовов.
Модель: `ollama/mimo-v2.6:9b`. Сравнение — с записями HYB-0.4 на Qwen3-4B.
n=1 на задачу: это probe, не новый базис; kill-гейт корпуса (retention 24/24
на Qwen3-4B, `docs/hybrid-0.2-repeat-2026-12-20*`) одним прогоном не пересматривается.

## Результаты

| Задача | Qwen3-4B (HYB-0.4) | MiMo-2.6-9B (probe) |
|---|---|---|
| `en-readonly-search` | PASS 136 518 мс, tokIn 87 471; BENCH-NOTE «поверхностно верно»: пропущены формат/версия/methodology, approval, defaults-fallback | PASS 191 937 мс, tokIn 168 661; BENCH-NOTE покрывает `agent-steward.open-pipeline`, версию `1.0`, methodology URL, правила `normalizePipelineApproval` (null при пустом/нестроковом reason), budgets fallback step → spec defaults, `numberOrNull`; по-прежнему нет tools allowed/denied и детали edges-only-known-ids |
| `ru-summary-router` | FAIL infra timeout 600 017 мс, tokIn 416 589; execute-цикл с JS SyntaxError; BENCH-NOTE нет | FAIL tool-invalid 307 850 мс, tokIn 155 597; agent exit 1; BENCH-NOTE нет, worktree чист |

Семантическая классификация принятого исхода 9B: `en-readonly-search` — **верно**
(точные имена констант и правил вместо общих фраз 4B; остаточные пропуски малы
относительно рубрики). Доля верных среди принятых в probe: 1/1; среди попыток: 1/2 —
но n=1, сравнивать доли с HYB-0.4 (1/2 принятых) как статистику нельзя.

## Вывод

- Размер помог там, где задача — прочитать и точно пересказать: заметка 9B
  предметно лучше заметки 4B, ценой +93% входных токенов и +41% времени.
- Размер не починил надёжность tool-use: на `ru-summary-router` отказ сменил
  форму (tool-invalid на 308 с вместо timeout на 600 с; сожженных входных
  токенов в 2,7 раза меньше), но исход тот же — попытка не принята. Это аргумент
  за ST-118 (allowlist инструментов локальной руки): надёжность — свойство
  механизма и харнесса, а не только модели.
- Смена модели не касается двух других дефектов: пустого «успеха» патча
  (дыра гейта, ST-119) и входных данных HYB-1.6 (таксономия классов, advisory).

## Артефакты

- `docs/hybrid-9b-probe-attempts-2026-12-22.jsonl` (2 попытки), отчёт
  `docs/hybrid-9b-probe-report-2026-12-22.{json,md}`.
- Worktree `--keep` (залочены от sweep): `hybrid-en-readonly-search-always-local-mxyl9r44-20261222T105644-a6921f`,
  `hybrid-ru-summary-router-always-local-mxyldvmg-20261222T105956-5024a1`
  под `%APPDATA%\opencode\agent-steward\worktrees\`.
