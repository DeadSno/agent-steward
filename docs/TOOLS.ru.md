# Инструменты агента

Translations: [English](TOOLS.md) · [Русский](TOOLS.ru.md) · [中文](TOOLS.zh.md) · [Türkçe](TOOLS.tr.md).

Агент получает полный набор функций — 34 инструмента, охватывающих планирование, конвейеры, операции, наблюдаемость и администрирование. Таблица ниже представляет собой полный публичный контракт; те же имена зарегистрированы в плагине OpenCode, MCP-сервере и мосту CLI.

| Инструмент | Аргументы | Что делает |
|---|---|---|
| `schedule_task` | `name`, `prompt`, `schedule` для cron или `runAt` / `delaySeconds` для разового запуска, опциональные `session` / `sessionMaxRuns`, `timeoutSeconds`, `model`, `priority`, `beforeScript`, `afterScript`, `qualityGate`, `dependsOn`, `retryCount`, `retryDelay`, `nextTaskOnSuccess`, `nextTaskOnError`, `triggerType` (`cron`/`file`/`git`/`mcp-event`/`once`), `mcpEvent`, `watchPath`, `watchGlobs`, `watchIgnore`, `gitBranch`, `gitPaths`, `gitIgnore`, `gitPollSeconds`, `activeDays`, `windowPolicy` (`skip`/`postpone`/`run`), `workingDirectory`, `workspaceId`, `allowedTools`, `deniedTools`, `legacyShell`, `matrix` | Регистрирует задачу в системном планировщике (триггер cron, разовый, файл, git или MCP-событие) |
| `schedule_advanced` | полная схема `schedule_task`: matrix, DAG, повтор, окна запуска и все типы триггеров | Расширенное планирование в профиле администратора |
| `list_tasks` | — | Возвращает задачи с расписанием, статусом, следующим запуском, цепочками, рабочей областью и сводкой matrix |
| `update_task` | `name` + любое поле для изменения | Частичное обновление; опущенные поля сохраняют значения, пустые значения очищают их, `matrix: null` удаляет matrix |
| `update_advanced` | полная схема `update_task` | Расширенные обновления задач в профиле администратора |
| `delete_task` | `name` | Удаляет задачу (родитель matrix удаляет клоны и агрегатор) |
| `run_task_now` | `name` | Запускает задачу немедленно (родитель matrix запускаетファン-ад) |
| `pause_task` | `name` | Ставит задачу на паузу (родитель matrix ставит на паузу каждый клон) |
| `resume_task` | `name` | Возобновляет поставленную на паузу задачу |
| `get_history` | `taskName?`, `status?`, `limit?` | Недавние запуски с продолжительностью, токенами, затратами, моделью, качественным гейтом и хуками |
| `get_task_logs` | `name` или `taskName`, `lines?` | Хвост журнала запуска |
| `dry_run` | `name?` | Симулирует конвейер (или каждую задачу): порядок, DAG, fan-out matrix, оценки |
| `backup_db` | `file?` | Онлайн-снимок SQLite в `<db>.backup` с SHA-256 контрольной суммой и размером |
| `restore_db` | `file`, `sha256?` | Восстанавливает проверенный снимок на месте без закрытия соединения с панелью управления |
| `manage_workspaces` | `action`, `id?`, `name?`, `path?`, `color?` | Мульти-репозиторные рабочие области: список, добавление, обновление, удаление |
| `matrix_control` | `action`, `name?` | Результаты matrix, отмена ожидающих клонов, очистка сирот, предварительный просмотр клонов |
| `get_metrics` | — | Агрегированные запуски, успехи и неудачи |
| `get_analytics` | `days?`, `topLimit?` | Отчёт за период: количества, процент успеха, продолжительность, токены, затраты, principais задачи |
| `self_analysis` | `days?`, `topLimit?`, `includeAnomalies?` | Отчёт самоанализа за период: оценка состояния, обнаружение аномалий, тенденции и рекомендации по оптимизации |
| `manage_settings` | `action`, `maxConcurrent?`, `winterMode?`, `notifications?`, `history?` | Чтение/обновление глобальных настроек (конкурентность, уведомления, хранение) |
| `manage_local_ai` | `action` (`get`/`update`/`test`), `mode?`, `baseUrl?`, `model?`, `timeoutMs?`, `fallback?`, `confidenceThreshold?`, `shadow?` | Чтение, обновление или тест локального помощника триажа; `test` отправляет одно синтетическое уведомление и сообщает о задержке и вердикте |
| `manage_templates` | `action`, поля шаблона | Список, сохранение или удаление многоразовых шаблонов задач |
| `manage_profiles` | `action`, `name?`, `port?` | Список, создание, переключение или удаление изолированных профилей |
| `transfer_tasks` | `action`, `data?` | Экспорт всех задач в JSON или импорт их обратно |
| `send_notification` | `action` (`test`/`digest`), `channel?` (`all`/`webhook`/`telegram`/`native`) | Тест каналов уведомлений или отправка дайджеста |
| `get_dashboard_info` | — | Порт/URL панели управления, платформа, заголовок, активный профиль |
| `cleanup_history` | `retentionDays?`, `maxRecords?` | Удаление старой истории по возрасту и/или лимиту записей |
| `manage_secrets` | `action`, `name?`, `value?` | Создание, список или удаление зашифрованных AES-256-GCM секретов, используемых в `env` задачи |
| `get_audit_log` | `action?`, `target?`, `actor?`, `since?`, `until?`, `limit?` | Журнал аудита мутаций: кто изменил что, когда и через какой интерфейс |
| `emit_event` | `eventName`, `payload?` | Запуск задач, подписанных на событие MCP |
| `pipeline_validate` | `path?`, `source?` | Проверяет `opencode.pipeline.yaml` без изменения задач |
| `pipeline_apply` | `path?`, `source?`, `dryRun?` | Идемпотентно создаёт или обновляет задачи конвейера; `dryRun` только сообщает разницу |
| `pipeline_export` | `pipeline` | Экспортирует задачи конвейера обратно в YAML |
| `report_bug` | `description`, `taskName?`, `includeLogs?`, `includeAnalytics?`, `channel?` | Сообщает о проблеме agent-steward с диагностикой и опциональным контекстом воспроизведения |

`schedule_task` также принимает полную конфигурацию matrix (`workspaceIds`, `strategy`, `failureMode`, `aggregation`, `concurrency`, `overrides`, `createAggregator`).

MCP-сервер предоставляет те же 34 инструмента плюс транспортный помощник `batch_call`. См. [README.md](../README.md) для настройки клиента и контракта ресурса/подсказки.

Описания инструментов и JSON-схемы по дизайну остаются на английском, даже когда язык интерфейса — русский, китайский или турецкий.
