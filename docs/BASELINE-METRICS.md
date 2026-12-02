# Baseline metrics (02.12.2026)

Точка отсчёта для волн 4–6 роадмапа. Каждая цифра зафиксирована с датой, источником и методом: без этого оценка не публикуется (CONCEPT.md, §4.9 — честность и метод рядом с числом). Повторный замер делается той же командой, а не «на глаз».

## Замер 02.12.2026

| Метрика | Значение | Источник и метод |
|---|---|---|
| Stars | 5 | `GET /repos/DeadSno/agent-steward` → `stargazers_count`, точечное значение на 02.12.2026 |
| Watchers (subscribers) | 0 | Там же → `subscribers_count` |
| Forks | 1 | Там же → `forks_count` (добавлено для полноты baseline) |
| Открытые issue | 0 | `GET /search/issues?q=repo:DeadSno/agent-steward is:issue is:open` → `total_count`. **`open_issues_count=1` из `/repos/...` — это открытый PR #18, не issue** |
| Открытые PR | 1 | `GET /search/issues?q=repo:DeadSno/agent-steward is:pr is:open` → #18, `dependabot[bot]` |
| Загрузки npm | 3618 за период 2026-11-01…2026-11-30 | `GET https://api.npmjs.org/downloads/point/last-month/agent-steward` → `downloads`, `start`, `end` |
| Обсуждения | 2 (#12, #13), оба с 0 комментариев | GraphQL `repository.discussions(first:10) { totalCount nodes { number comments { totalCount } } }` |
| Мерджнутые PR | 11 всего, из них 9 внешних | `GET /search/issues?q=repo:DeadSno/agent-steward is:pr is:merged` → #16, #15, #14, #11, #10, #9, #8, #7, #5, #3, #1 |
| Внешние мерджи | 9: `dependabot[bot]` ×6 (#16, #11, #7, #5, #3, #1), `giftofsky` ×3 (#15, #14, #10) | Разбор `user.login` по тому же списку; 2 (#9, #8) — автора `DeadSno` |
| Актуальная версия | v0.0.11 (npm `latest`, OpenDock, opencode.im, Official MCP Registry) | Сверка 01.12–02.12.2026, подробности в [ANNOUNCEMENTS.md](ANNOUNCEMENTS.md) |

## Исправление исходной формулировки роадмапа

В `ROADMAP.md` (деталь 4.6, ST-76.3) базовый metrics был записан как «0 merged внешних PR». Это фактическая ошибка: к 02.12.2026 мерджнуто 11 PR, из них 9 внешних. Ошибка, вероятно, возникла из-за смешения «0 открытых issue» и «нет внешних мерджей»; поэтому в отчёте явно различаются issue и PR, а также авторство мерджа. Никакие цифры из этого baseline не должны сравниваться с более поздними замерами без совпадения периода и источника.

## Оговорки

- `open_issues_count` в GitHub REST включает открытые PR — использовать его как число issue нельзя.
- Число загрузок npm — это «moving window последний месяц» с датами `start`/`end`; 3618 относится к ноябрю 2026, а не к календарному месяцу на дату чтения.
- Сторонние каталоги показывают другие значения (opencode.im на 01.12.2026: 4 stars и 3579 загрузок за 2026-10-31…2026-11-29), потому что у них иной период и время опроса. Не смешивать с GitHub/npm-замером выше.
- Замер делается до работ волн 4–6; после изменений метрики пересчитываются и публикуются только с датой и методом, а не как «стало лучше».
