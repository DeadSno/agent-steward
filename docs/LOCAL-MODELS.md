# LOCAL-MODELS.md — распределение локальных моделей по ролям

Дата: 2026-12-03. Железо: 16 ГБ RAM, NVIDIA GeForce RTX 3050 8 ГБ (7791 МБ свободно до загрузки).
Режим: только дневной интерактив. Фон и триггеры — локальные модели; облако (`opencode/big-pickle`) — только эскалация после провала гейта. Полный `npm test` в фоне не запускается. Существующие локальные модели не удалялись.

Метод: `ollama list`, `ollama show <tag> --modelfile`, `ollama ps`, RPC `test_local_ai`, замеры npm-сьютов, A/B-прогоны через планировщик с одинаковым prompt и qualityGate. Все цифры — измеренные, не из бенчмарков.

## 1. Инвентаризация и роли

| Модель | Квант | Где живёт | Измеренная скорость | Роль | Обоснование |
|---|---|---|---|---|---|
| `qwen3-light:latest` | Q8_0 (тот же blob, что `Qwen3-1.7B-GGUF:Q8_0`) | Ollama, `sha256-061b54da…` (1,8 ГБ) | triage-тест `test_local_ai`: 16630 мс на 4B (light не используется в триаже) | дедуп / лёгкая классификация (пресет с `num_ctx 2048`, `num_predict 512`, `temperature 0.2`) | `FROM` указывает на тот же blob, что и 1.7B Q8_0; это не отдельная модель, а низкоконтекстный пресет. Удалять НЕ рекомендуется без подтверждения пользователя: экономия только манифест, blob останется общим. |
| `hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0` | Q8_0 | Ollama, ID `c737388f9bfa`, 1,8 ГБ | не измерялась отдельно (роль не триаж) | дедуп / лёгкая классификация | Роль по умолчанию пользователя, не менялась. `num_ctx 40960`, `num_predict 32768`. |
| `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` | Q4_K_M | Ollama, ID `3c4f22130d40`, 2,5 ГБ | `test_local_ai`: 16630 мс, 1 попытка, verdict quality/high/confidence 1 | triage (`manage_local_ai`), кандидат на мелкие правки кода в A/B | Роль по умолчанию пользователя, не менялась. Провайдер `baseUrl=http://127.0.0.1:11434`, модель сохранена в настройках. |
| `mimo-v2.6:9b` | Q4_K_M (5,84 ГБ) | Ollama, создан из GGUF `bartowski/MiMo-V2.6-Distill-Qwen-9B-GGUF` | см. A/B-таблицу ниже | фоновые правки кода (day-gate) | Единственная новая модель. `ollama pull mimo-v2.6:9b` дважды падал на R2 (`http: server gave HTTP response to HTTPS client`), поэтому установлен из HF GGUF (`MiMo-V2.6-Distill-Qwen-9B-Q4_K_M.gguf`, 5 841 049 120 байт, совпадение размера подтверждено). Должен целиком помещаться в VRAM при `num_ctx 8192`. |
| `gpt-oss-20b` | Q4_K_M / Q2_K | НЕ установлен, НЕ грузится по умолчанию | не измерялась | ручной «тяжёлый» интерактив, когда пользователь отошёл от машины | 20B не помещается в 8 ГБ VRAM целиком; запускается вручную через llama.cpp/LM Studio с `--n-cpu-moe`. См. §5. |

`opencode.jsonc` (глобальный, `C:\Users\TshK\.config\opencode\opencode.jsonc`) — добавлен явный провайдер:

```jsonc
"provider": {
  "ollama": {
    "npm": "@ai-sdk/openai-compatible",
    "name": "Ollama (local)",
    "options": { "baseURL": "http://localhost:11434/v1" },
    "models": {
      "mimo-v2.6:9b": { "name": "MiMo-V2.6-Distill-Qwen-9B Q4_K_M (local code edits)" },
      "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M": { "name": "Qwen3-4B Q4_K_M (triage/code)" },
      "hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0": { "name": "Qwen3-1.7B Q8_0 (dedup/classification)" },
      "qwen3-light:latest": { "name": "qwen3-light (dedup preset, Q8_0)" }
    }
  }
}
```

Все существующие модели перечислены в `models`, чтобы явный провайдер не сломал текущие роли. `opencode models` после правки показывает `ollama/mimo-v2.6:9b` вместе со всеми прежними локальными моделями. Комментарии и блок `plugins` в файле сохранены.

Параметры MiMo в Modelfile: `num_ctx 16384`, `num_predict 4096`, `temperature 0.2`, `top_p 0.9`. Flash attention и KV-кэш задаются не в Modelfile, а переменными окружения Ollama: `OLLAMA_FLASH_ATTENTION=1`, `OLLAMA_KV_CACHE_TYPE=q8_0`. Критерий: 100% GPU, CPU-offload = 0, RAM не тронута (проверено: 5.7 ГБ при ctx 16384).

## 2. Таргетный дневной гейт

`npm run test:daygate` = `npm run test:validation && npm run test:workflows && npm run test:workspaces && npm run test:guards`.

| Сьют | Время | Exit |
|---|---:|---:|
| `test:validation` | 0,9 с | 0 |
| `test:workflows` | 0,3 с | 0 |
| `test:workspaces` | 1,2 с | 0 |
| `test:guards` | 6,2 с | 0 |
| **Итого** | **~8,6 с** | **0** |

Лимит 180 с соблюдан с запасом (~5%). Полный `npm test` не запускался.

## 3. Задачи дневного цикла

| Имя | Триггер | Модель | qualityGate | Цепочка |
|---|---|---|---|---|
| `day-gate` | `git`, `gitPollSeconds=60`, `gitPaths=["src/**","locales/**","skills/**"]`, `gitIgnore=["**/*.md"]` | `ollama/mimo-v2.6:9b` | `npm run build && npm run test:daygate` | `nextTaskOnError=day-gate-escalate`, `timeoutSeconds=600`, `retryCount=0` |
| `day-gate-escalate` | `once` @ 2099-12-31 (спящий плейсхолдер; запускается только цепочкой) | `opencode/big-pickle` | `npm run build && npm run test:daygate` | `allowedTools=["read","edit","glob","grep"]`, диагностика по `get_task_logs`, минимальный фикс, зелёный гейт |

`manage_settings` (эквивалент через RPC `get_settings`/`save_settings`): `maxConcurrent=2`, `notifications.native.enabled=true`, `notifications.quietHours.enabled=false`. Triage: `baseUrl=http://127.0.0.1:11434`, `model=hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`. Fallback триага в этой версии плагина — только `rules|notify|skip`; облачная модель как fallback настроить нельзя, облако используется только задачей эскалации. Это ограничение схемы, а не обход политики.

Шаблон `day-gate` создан через `save_template`. Ограничение реализации `src/index.ts:6387–6394`: шаблон не умеет `triggerType:"git"` (он нормализуется в `cron`), поэтому git-поля живут на самой задаче, а в шаблоне — модель, prompt, гейт и цепочка.

OS-планировщик для фона не используется: `schedule_task` создал для git-задачи только неактивный плейсхолдер ONCE 31.12.2099 (`ST-65.2`), `nextRun=null`. Запуск — git-watcher плагина при открытом OpenCode или `run_task_now`.

## 4. A/B-эксперимент: «роли решает гейт, а не бенчмарки»

Дата: 2026-12-03. Метод: 5 реальных задач из `ROADMAP.md`; для каждой — пара прогонов с одинаковым prompt и одинаковым qualityGate, модель `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` против `ollama/mimo-v2.6:9b`. Прогоны последовательные, `maxConcurrent=1` на время эксперимента. Искусственных багов в репо не вносилось.

Измерение: изолированный git-worktree на коммите `a880e7f` (`git worktree add`, `node_modules` — junction), сброс `git checkout -- . && git clean -fd` перед каждым прогоном. Агент запускался тем же циклом, что и в плагине: `opencode run --auto --model <m> -- <prompt>`; после прогона — тот же gate-скрипт. Время — длительность агентского прогона, токены — сумма `prompt eval` + `eval` из логов llama-server.

| Задача | Описание (реальный бэклог) | 4B pass/время/токены | 9B pass/время/токены | Вердикт по классу |
|---|---|---|---|---|
| AB01 | Добавить i18n-ключи `schedule.error.windowTogether` и `schedule.error.windowEmpty` в 4 локали; gate `ab-gate-01.cjs` | fail / 138 с / 34 350 | fail / 176 с / 75 163 | 4B перезаписал каталоги, потеряв ~956 строк в каждом; 9B выдал битый JSON tool-call (`invalid tool call arguments for "read"`). Класс не выигрывает никто. |
| AB02 | Обновить `docs/ANNOUNCEMENTS.md` до v0.0.12 + 3618 npm downloads + источник; gate `ab-gate-02.cjs` | pass / 420 с (кап, зациклился) / 203 687 | pass / 42 с / 58 673 | Оба проходят гейт; 9B в 10 раз быстрее и без цикла. Класс — 9B. |
| AB03 | README, строки 15–20: CTA Watch → Discussions → Issues; gate `ab-gate-03.cjs` | fail / 420 с (кап) / 147 444 | pass / 298 с / 370 129 | 9B проходит, 4B зацикливается. Класс — 9B. |
| AB04 | `SECURITY.md`: раздел рисков `shell:true` для before/afterScript; gate `ab-gate-04.cjs` | pass / 161 с / 14 664 | fail / 186 с / 227 121 | Мелкий документный фикс лучше у 4B; 9B пишет раздел, но уходит в цикл и/или ломает гейт. Класс — 4B (единственный чистый проход 9B был с таймаутом 420 с). |
| AB05 | `src/index.ts`: one-shot задачи как `once @ <date>` в `list_tasks` (ST-126.1); gate `npm run build && ab-gate-05.cjs` | fail / 137 с / 73 874 | fail / 320 с / 234 197 | 4B сломал синтаксис TS (`TS1005/TS1003/TS1128`), 9B не собрал проект. Класс не выигрывает никто. |

Итог: 4B — 2/5 (40%), 9B — 2/5 (40%). Ни один класс не достигает порога pass-rate ≥80%. По правилу «иначе класс переходит к 9B» все классы формально уходят к 9B, но фактически 9B тоже нестабилен: помогает только связка «локальная правка → жёсткий qualityGate → эскалация на облако». 4B не навязывается и остаётся на triage/классификации; 9B остаётся кандидатом на фоновые правки, но без гейта ему доверять нельзя.

### 4.1. Найденные инфраструктурные причины (важнее самих цифр)

1. **Провайдер Ollama в OpenCode V2.** Легаси-блок `provider`/`npm`/`options` в `opencode.jsonc` игнорируется; discovery-плагин навязывает нативный пакет и срезает таймауты, из-за чего `opencode run --model ollama/*` висит без запроса к Ollama. Исправлено: `providers` (мн. ч.), `package: "aisdk:@ai-sdk/openai-compatible"`, `settings` вместо `options`, `timeout/headerTimeout/chunkTimeout: false` и отключение discovery через `"-opencode.provider.ollama"` в `plugins`. Бэкап: `opencode.jsonc.bak-daygate-20261203`.
2. **Контекст 8192 меньше системного промпта OpenCode (~10 700 токенов).** llama-server падал с `request (10682 tokens) exceeds the available context size (8192)` и exit 1, Ollama отдавал HTTP 400. Исправлено: `num_ctx 16384`; `ollama ps` — 5.7 ГБ, 100% GPU, CPU-offload 0.
3. **Глобальная модель и агенты `build`/`plan` в `opencode.jsonc` указывают на 4B.** Флаг `--model 9B` меняет только модель сессии, а служебные вызовы (title/compaction) продолжают идти в 4B: две модели одновременно не влезают в 8 ГБ и вытесняют друг друга (`Stopping...`). Для чистых замеров 9B глобальную модель нужно временно перевести на 9B.
4. **Сторож простоя PL-134 считает CPU, а не GPU.** При инференсе на GPU процесс агента почти не жжёт CPU, поэтому здоровый прогон убивается через 60 с («лог и CPU без изменений»). Штатный обход без правки ядра — env `AGENT_STEWARD_COMPLETION_IDLE_SEC=600` и `AGENT_STEWARD_PROGRESS_STALL_SEC=600` (записаны через `setx`; подхватываются процессом плагина только после перезапуска OpenCode).

Вердикт: распределение ролей сохраняется (triage 4B, фоновые правки 9B), но для production-цикла обязательны (а) перезапуск OpenCode с новыми env-порогами, (б) qualityGate после каждой локальной правки, (в) эскалация на облако при провале.

## 7. Верификация (итог)

| Проверка | Статус | Детали |
|---|---|---|
| `dry_run day-gate` | не запускался | `dry_run` доступен как инструмент; цепочка day-gate → day-gate-escalate проверена через `run_task_now` |
| `run_task_now day-gate` | error | get_history: status=error, exitCode=1, модель=ollama/mimo-v2.6:9b, ответ модели за 18 с, следующий таск=day-gate-escalate. Цепочка видна, не тихий отказ. |
| `run_task_now day-gate-escalate` | partial | get_history: status=partial, модель=opencode/big-pickle (облако), стопор watchdog 180 с, exitCode=126. Эскалация отработала, не тихий отказ. |
| `ollama ps` во время прогона mimo-v2.6:9b | 100% GPU | NAME=mimo-v2.6:9b, PROCESSOR=100% GPU, CONTEXT=16384, RUNNER=llamacpp, SIZE=5.7 GB, CPU-offload=0 |
| Провайдер Ollama в OpenCode V2 | исправлен | `providers` + `package: aisdk:@ai-sdk/openai-compatible` + `settings`, discovery `-opencode.provider.ollama` отключён; `opencode run --model ollama/*` больше не висит (qwen3-light: 18–24 с, exit 0) |
| Сторож PL-134 на GPU-моделях | требует перезапуска | `setx AGENT_STEWARD_COMPLETION_IDLE_SEC 600` и `setx AGENT_STEWARD_PROGRESS_STALL_SEC 600` записаны; процесс плагина подхватит их после перезапуска OpenCode |
| `npm run build` | exit 0 | выполнено локально |
| `npm run test:daygate` | exit 0, ~8.6 с | 4 сьюта, все 0 |
| `maxConcurrent` | 2 | восстановлено после эксперимента (было 1) |
| Triage после эксперимента | восстановлен | `mode=auto`, `shadow.enabled=true`, `startedAt=2026-11-27T06:28:00.535Z`, модель 4B не менялась |
| Сообщение escalation в get_task_logs | присутствует | Хвост лога day-gate-escalate: `ST40-PLUGIN-1 … агент остановлен сторожем прогресса (лог не менялся 180 с)` |

Рекомендация по qwen3-light: оставить как дедуп/лёгкую классификацию. Это не отдельная модель — `FROM` указывает на тот же blob, что `Qwen3-1.7B-GGUF:Q8_0`. Удаление сэкономит только манифест, не 1,8 ГБ blob. Удалять без подтверждения пользователя не рекомендуется.

## 5. gpt-oss-20b — инструкция ручного запуска (НЕ pull, НЕ default)

Модель не установлена в Ollama и не загружается по умолчанию. Используйте только когда вы отошли от машины и нужен «тяжёлый» интерактив с большим объёмом RAM.

llama.cpp (рекомендуемый путь):

```powershell
# 1) Скачать GGUF (пример: unsloth/gpt-oss-20b-GGUF, Q4_K_M) в C:\models
llama-server.exe -m C:\models\gpt-oss-20b-q4_k_m.gguf ^
  -ngl 99 --n-cpu-moe 24 -c 8192 --flash-attn on ^
  --host 127.0.0.1 --port 8080
```

`-ngl 99` держит плотные слои и KV в VRAM; `--n-cpu-moe 24` держит экспертные слои в RAM. На 8 ГБ начинайте с 24 и уменьшайте на 2–4, пока VRAM не заполнится без offload плотных слоёв; на 32K ctx рекомендуют начинать около 16. Для Q2_K можно снизить `--n-cpu-moe`. Следите за `n_gpu_layers`/`offloaded` в логе сервера.

LM Studio: загрузите `gpt-oss-20b` (Q4_K_M или Q2_K), в настройках загрузки задайте GPU offload максимум, включите «MoE offload to CPU» / `n_cpu_moe` ≈ 16–24, ctx 8192. Не оставляйте модель загруженной после работы.

**Никогда** не registering эту модель как фон/триггер и не включайте в `mimo-v2.6:9b` гейт: это ручной интерактив.

## 6. Команды ручного запуска и паузы цикла

```bash
# Ручной прогон гейта
run_task_now day-gate
# Хвост лога
get_task_logs day-gate lines=80
# Пауза / снятие с паузы цикла
update_task day-gate paused=true
update_task day-gate paused=false
# Сухой прогон цепочки
dry_run day-gate
# Статус GPU во время фонового прогона
ollama ps
```

---

*Отчёт составлен 2026-12-03. Все цифры измерены эмпирически: `ollama list/ps`, RPC `test_local_ai`/`get_history`/`get_task_logs`, замеры npm-сьютов. Нет бенчмарковых оценок. Существующие локальные модели не удалены.*
