import { createMigrationBackup } from "./migration-backup.js";

/**
 * Схема БД планировщика (Спринт 12 + workspaces из Спринта 13).
 *
 * Все таблицы создаются идемпотентно (IF NOT EXISTS), поэтому schema.ts можно
 * безопасно выполнять при каждом открытии соединения — это же служит
 * механизмом «мини-миграций» при обновлении плагина.
 */

/**
 * ARCH-1.2/1.3: DDL ledger-а исходов GATE. Вынесен в константу, чтобы SCHEMA_SQL
 * и миграция 13 использовали один и тот же текст (CREATE TABLE/INDEX IF NOT EXISTS
 * идемпотентны, поэтому повтор безопасен).
 *
 * prev_hash + row_hash дают tamper-evident цепочку: подмена любой записи
 * (включая последнюю, у которой нет «following» записи) ломает проверку.
 * Это «доказуемость» аудита, а НЕ граница безопасности (см. PIPELINE §10).
 */
const GATE_OUTCOMES_DDL = `
CREATE TABLE IF NOT EXISTS gate_outcomes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  -- Ключ идемпотентности: повторный вызов с тем же ключом не создаёт строку.
  outcome_key TEXT NOT NULL UNIQUE,
  mission_id TEXT,
  run_id TEXT,
  step_id TEXT,
  step_name TEXT,
  task_type TEXT,
  trigger_kind TEXT,
  executor TEXT,
  route_source TEXT,
  route_reason TEXT,
  gate_type TEXT,
  verdict TEXT NOT NULL,
  attempts_to_pass INTEGER DEFAULT 1,
  first_pass INTEGER DEFAULT 0,
  -- ARCH-1.3: provenance — путь к артефакту-доказательству.
  evidence_path TEXT,
  gate_hash TEXT,
  policy_hash TEXT,
  prompt_hash TEXT,
  model_version TEXT,
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL,
  created_at TEXT NOT NULL,
  -- ARCH-4.1/4.2: отложенные внешние эффекты. Намерения пишутся до гейта,
  -- применяются только после вердикта pass. Новые колонки НЕ входят в
  -- GateOutcomeContent, поэтому не влияют на hash-цепочку ledger-а.
  effect_intents TEXT,
  effects_applied_at TEXT,
  effects_status TEXT,
  effects_reason TEXT,
  -- ST-60.1: экономика на уровне гейта. Как и effect_*, колонки НЕ входят в
  -- GateOutcomeContent и не влияют на hash-цепочку ledger-а.
  tokens INTEGER,
  cost_usd REAL,
  -- ST-129.7: длительность quality gate. Аннотация вне hash-цепочки.
  gate_duration_ms INTEGER,
  -- CR-33: снапшоты происхождения для dataset export (HYB-4.1). prompt/evidence
  -- не входят в GateOutcomeContent/hash-цепочку; экспортёр верифицирует
  -- prompt_snapshot по prompt_hash из цепочки, поэтому подмена снапшота
  -- обнаруживается при экспорте, а не молча принимается.
  prompt_snapshot TEXT,
  evidence_snapshot TEXT,
  -- HYB-4.1: feature-snapshot происхождения исхода (канал/признаки роутинга).
  -- С v21 входит в row_hash через featuresSnapshotHash; экспортёр валидирует
  -- его как HybridFeatureSnapshot.
  features_snapshot TEXT
);

CREATE INDEX IF NOT EXISTS idx_gate_outcomes_run ON gate_outcomes(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gate_outcomes_created ON gate_outcomes(created_at);
`;

export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS tasks (
  name TEXT PRIMARY KEY,
  definition_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  matrix_parent_id TEXT,
  is_matrix_parent INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  task_name TEXT NOT NULL,
  status TEXT NOT NULL,
  started_at TEXT NOT NULL,
  finished_at TEXT,
  duration_ms INTEGER,
  gate_duration_ms INTEGER,
  error TEXT,
  tokens INTEGER,
  cost_usd REAL,
  model TEXT,
  pre_flight_status TEXT,
  post_flight_status TEXT,
  next_task TEXT,
  workspace_id TEXT,
  allowed_tools TEXT,
  denied_tools TEXT,
  -- Схема v8: владелец незавершённого запуска. Нужен recovery, чтобы не
  -- финализировать прогон, чей процесс ещё жив (B1).
  owner_pid INTEGER,
  owner_host TEXT,
  owner_started_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_history_task ON history(task_name, started_at DESC);
-- QA-A3 / BP-D08-1: getHistory() фильтрует через lower(task_name)/lower(status),
-- поэтому обычный индекс по task_name не используется — нужен functional index.
-- Без них EXPLAIN QUERY PLAN даёт SCAN history на 100K+ записей.
CREATE INDEX IF NOT EXISTS idx_history_task_lower ON history(lower(task_name), started_at DESC);
CREATE INDEX IF NOT EXISTS idx_history_status_lower ON history(lower(status), started_at DESC);

CREATE TABLE IF NOT EXISTS metrics (
  task_name TEXT PRIMARY KEY,
  total INTEGER DEFAULT 0,
  success INTEGER DEFAULT 0,
  error INTEGER DEFAULT 0,
  partial INTEGER DEFAULT 0,
  total_tokens INTEGER DEFAULT 0,
  total_cost REAL DEFAULT 0
);

-- TI-12: lifetime-rollup строк history, удалённых ретеншном. pruneHistory
-- переносит агрегаты удаляемых записей сюда (в той же транзакции), поэтому
-- getTotals() = сохранённая history + rollup и не уменьшается при очистке.
-- Таблица аддитивна и создаётся идемпотентно из SCHEMA_SQL на каждой БД,
-- поэтому SCHEMA_VERSION не повышается.
CREATE TABLE IF NOT EXISTS lifetime_rollup (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total INTEGER DEFAULT 0,
  success INTEGER DEFAULT 0,
  error INTEGER DEFAULT 0,
  partial INTEGER DEFAULT 0,
  skipped INTEGER DEFAULT 0,
  interrupted INTEGER DEFAULT 0,
  tokens INTEGER DEFAULT 0,
  cost_usd REAL DEFAULT 0,
  cost_known_records INTEGER DEFAULT 0,
  cost_unknown_records INTEGER DEFAULT 0,
  tokens_unknown_records INTEGER DEFAULT 0
);

CREATE TABLE IF NOT EXISTS templates (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  definition_json TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);

-- Деталь 3.8 (F-1.6): локальный outbox отчётов, когда приёмник недоступен.
-- Отправка повторяется при старте плагина, попытки ограничены.
CREATE TABLE IF NOT EXISTS feedback_outbox (
  id TEXT PRIMARY KEY,
  report_id TEXT NOT NULL UNIQUE,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  last_attempt_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_feedback_outbox_created ON feedback_outbox(created_at);

-- Деталь 3.8 (F-1.7): антиспам — только хеш описания и время, без PII.
CREATE TABLE IF NOT EXISTS feedback_spam (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  hash TEXT NOT NULL,
  at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_feedback_spam_at ON feedback_spam(at DESC);

CREATE TABLE IF NOT EXISTS workspaces (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  path TEXT NOT NULL UNIQUE,
  git_remote TEXT,
  color TEXT,
  env_json TEXT,
  env_file TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  action TEXT NOT NULL,
  target_type TEXT,
  target TEXT,
  actor TEXT NOT NULL,
  source TEXT,
  details_json TEXT,
  remote TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_ts ON audit_log(ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_action ON audit_log(action, ts DESC);

-- Спринт 27: последний обработанный коммит для git-триггеров.
CREATE TABLE IF NOT EXISTS git_state (
  task_name TEXT PRIMARY KEY,
  commit_sha TEXT NOT NULL,
  branch TEXT,
  updated_at TEXT NOT NULL
);

-- Спринт 31.2: дедуп уведомлений (отслеживание повторов между процессами).
CREATE TABLE IF NOT EXISTS notification_dedup (
  key TEXT PRIMARY KEY,
  task_name TEXT NOT NULL,
  status TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 1,
  first_at TEXT NOT NULL,
  last_at TEXT NOT NULL,
  window_minutes INTEGER NOT NULL DEFAULT 60
);

CREATE INDEX IF NOT EXISTS idx_notification_dedup_key ON notification_dedup(key);
CREATE INDEX IF NOT EXISTS idx_notification_dedup_last_at ON notification_dedup(last_at);

-- Векторы сообщений для семантического дедупа (Спринт 31.1).
-- Хранятся нормализованные эмбеддинги (JSON-массив чисел) и текст сообщения.
-- Сравнение по косинусу брутфорсом по всем векторам в окне.
CREATE TABLE IF NOT EXISTS notification_embeddings (
  key TEXT PRIMARY KEY,
  task_name TEXT NOT NULL,
  status TEXT NOT NULL,
  message_text TEXT NOT NULL,
  embedding_json TEXT NOT NULL,
  dimension INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  window_minutes INTEGER NOT NULL DEFAULT 60
);

CREATE INDEX IF NOT EXISTS idx_notification_embeddings_task ON notification_embeddings(task_name, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_notification_embeddings_created ON notification_embeddings(created_at DESC);

-- Спринт 36.1 (durable DAG): запуск как единица выполнения.
-- Строка создаётся до старта шагов и переживает сбой процесса — это основа
-- для resume в 36.2. Статусы: pending → running → passed/failed/cancelled.
CREATE TABLE IF NOT EXISTS runs (
  id TEXT PRIMARY KEY,
  task_name TEXT NOT NULL,
  status TEXT NOT NULL,
  parent_run_id TEXT,
  workspace_id TEXT,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_name, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, started_at DESC);

-- Спринт 36.1: шаг запуска. Поле attempt позволяет повторить шаг, не теряя
-- историю предыдущих попыток; idempotency_key защищает от повторного
-- выполнения того же шага (36.3). Статусы: pending → running → passed/failed/skipped.
CREATE TABLE IF NOT EXISTS run_steps (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_name TEXT NOT NULL,
  -- Порядок шага в линейной цепочке (36.2): 0, 1, 2... Стабилен для resume.
  position INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL,
  attempt INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT,
  -- B12: владелец и lease шага. Живой процесс продлевает lease; recovery
  -- финализирует только шаги с истёкшим lease, не трогая чужие живые.
  owner_id TEXT,
  lease_until TEXT,
  started_at TEXT,
  finished_at TEXT,
  error TEXT,
  output_json TEXT,
  -- v22 (FAZA-A): структурированный след принятия решения о маршруте шага.
  -- routing_reason / decision_trace пишутся в metadata_json, колонка аддитивная.
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(run_id, step_name)
);

CREATE INDEX IF NOT EXISTS idx_run_steps_run ON run_steps(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_run_steps_status ON run_steps(status);

-- Спринт 36.4 (DLQ): шаги, которые упали детерминированно (исчерпали попытки),
-- ждут ручного retry или отказа. Открытая запись на шаг может быть только одна,
-- поэтому ручной retry не создаёт дублей.
CREATE TABLE IF NOT EXISTS run_dlq (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_name TEXT NOT NULL,
  status TEXT NOT NULL,
  reason TEXT,
  error TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT
);

CREATE INDEX IF NOT EXISTS idx_run_dlq_status ON run_dlq(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_run_dlq_open_unique
  ON run_dlq(run_id, step_name) WHERE status = 'open';

-- Спринт 36.7 (пауза с инъекцией контекста): комментарий, файл или
-- структурированный артефакт, оставленный на паузе. Запись адресована
-- конкретному шагу и передаётся ему при resume ровно один раз.
CREATE TABLE IF NOT EXISTS run_injections (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  step_name TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  author TEXT NOT NULL,
  metadata_json TEXT,
  created_at TEXT NOT NULL,
  consumed_at TEXT,
  consumed_by_step TEXT,
  consumed_attempt INTEGER
);

CREATE INDEX IF NOT EXISTS idx_run_injections_run
  ON run_injections(run_id, created_at);
CREATE INDEX IF NOT EXISTS idx_run_injections_pending
  ON run_injections(run_id, step_name) WHERE consumed_at IS NULL;

-- Спринт 36.5.b (Capability Map): исходы гейта по типам задач.
-- Слой 2 роутера читает success_rate и avg_* и выбирает local/cloud/review
-- без вызова модели. last_10_runs — JSON-массив 1 (гейт пройден) / 0 (провал).
CREATE TABLE IF NOT EXISTS capability_map (
  task_type TEXT PRIMARY KEY,
  model TEXT NOT NULL,
  runs_total INTEGER NOT NULL DEFAULT 0,
  runs_passed INTEGER NOT NULL DEFAULT 0,
  first_pass_count INTEGER,
  success_rate REAL NOT NULL DEFAULT 0,
  avg_cost_usd REAL NOT NULL DEFAULT 0,
  avg_time_ms REAL NOT NULL DEFAULT 0,
  last_10_runs TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_capability_success ON capability_map(success_rate DESC);

${GATE_OUTCOMES_DDL}`;

interface SchemaDb {
  exec(sql: string): void;
  prepare(sql: string): { all(): unknown[] };
}

/**
 * Текущая версия схемы БД (`PRAGMA user_version`).
 *
 * Версия пишется в заголовок SQLite-файла без отдельной таблицы, поэтому
 * переживает пересоздание соединения и видна до применения каких-либо
 * миграций. Увеличивайте при добавлении новой ступени в {@link MIGRATIONS}
 * и добавляйте соответствующую запись в массив.
 */
export const SCHEMA_VERSION = 22;

/** Возвращает сохранённую версию схемы (0 у legacy-БД без user_version). */
export function getSchemaVersion(db: SchemaDb): number {
  const rows = db.prepare("PRAGMA user_version").all() as { user_version?: number }[];
  const value = rows[0]?.user_version;
  return typeof value === "number" ? value : 0;
}

/**
 * Ступени миграции: `to` — целевая версия, `migrate` — изменения.
 *
 * Каждая ступень идемпотентна (проверяет PRAGMA table_info), поэтому её
 * безопасно повторно прогонять на legacy-БД, где user_version ещё равен 0,
 * но колонки уже добавлены прошлыми запусками.
 */
const MIGRATIONS: { to: number; migrate: (db: SchemaDb) => void }[] = [
  {
    // Ступень 1 — состояние Спринта 25: колонки, добавленные ad-hoc ALTER'ами
    // до появления версионирования (Спринты 12/15/21/25).
    to: 1,
    migrate(db) {
      const columns = db.prepare("PRAGMA table_info(history)").all() as {
        name?: string;
      }[];
      const columnNames = columns.map((c) => c.name).filter(Boolean);
      if (!columnNames.includes("workspace_id")) {
        db.exec("ALTER TABLE history ADD COLUMN workspace_id TEXT");
      }
      if (!columnNames.includes("allowed_tools")) {
        db.exec("ALTER TABLE history ADD COLUMN allowed_tools TEXT");
      }
      if (!columnNames.includes("denied_tools")) {
        db.exec("ALTER TABLE history ADD COLUMN denied_tools TEXT");
      }

      // Спринт 15: флаги matrix на tasks (клоны и родитель-шаблон).
      const taskColumns = db.prepare("PRAGMA table_info(tasks)").all() as {
        name?: string;
      }[];
      const taskColumnNames = taskColumns.map((c) => c.name).filter(Boolean);
      if (!taskColumnNames.includes("matrix_parent_id")) {
        db.exec("ALTER TABLE tasks ADD COLUMN matrix_parent_id TEXT");
      }
      if (!taskColumnNames.includes("is_matrix_parent")) {
        db.exec("ALTER TABLE tasks ADD COLUMN is_matrix_parent INTEGER DEFAULT 0");
      }

      // Спринт 21: env-переменные на workspace (пары ключ-значение и .env-файл).
      const workspaceColumns = db.prepare("PRAGMA table_info(workspaces)").all() as {
        name?: string;
      }[];
      const workspaceColumnNames = workspaceColumns.map((c) => c.name).filter(Boolean);
      if (!workspaceColumnNames.includes("env_json")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN env_json TEXT");
      }
      if (!workspaceColumnNames.includes("env_file")) {
        db.exec("ALTER TABLE workspaces ADD COLUMN env_file TEXT");
      }

      // Спринт 25: partial вынесен из error, чтобы дашборд не смешивал
      // частичные выполнения с ошибками и таймаутами.
      const metricsColumns = db.prepare("PRAGMA table_info(metrics)").all() as {
        name?: string;
      }[];
      const metricsColumnNames = metricsColumns.map((c) => c.name).filter(Boolean);
      if (!metricsColumnNames.includes("partial")) {
        db.exec("ALTER TABLE metrics ADD COLUMN partial INTEGER DEFAULT 0");
      }
    },
  },
  {
    // Ступень 2 — Спринт 36.1: durable DAG. Таблицы создаются идемпотентно,
    // чтобы legacy-БД (user_version = 0/1) получила их и индексы при обновлении,
    // а не только при создании файла с нуля.
    to: 2,
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS runs (
          id TEXT PRIMARY KEY,
          task_name TEXT NOT NULL,
          status TEXT NOT NULL,
          parent_run_id TEXT,
          workspace_id TEXT,
          started_at TEXT,
          finished_at TEXT,
          error TEXT,
          metadata_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_runs_task ON runs(task_name, started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status, started_at DESC);

        CREATE TABLE IF NOT EXISTS run_steps (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          step_name TEXT NOT NULL,
          status TEXT NOT NULL,
          attempt INTEGER NOT NULL DEFAULT 1,
          idempotency_key TEXT,
          started_at TEXT,
          finished_at TEXT,
          error TEXT,
          output_json TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          UNIQUE(run_id, step_name)
        );
        CREATE INDEX IF NOT EXISTS idx_run_steps_run ON run_steps(run_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_run_steps_status ON run_steps(status);
        CREATE INDEX IF NOT EXISTS idx_run_steps_key ON run_steps(run_id, idempotency_key);
      `);
    },
  },
  {
    // Ступень 3 — Спринт 36.2: явный порядок шага в линейной цепочке.
    // created_at может совпасть у шагов одной транзакции, поэтому resume
    // не может опираться на время; position фиксирует порядок создания.
    to: 3,
    migrate(db) {
      if (!tableColumns(db, "run_steps").includes("position")) {
        db.exec("ALTER TABLE run_steps ADD COLUMN position INTEGER NOT NULL DEFAULT 0");
        // Для уже существующих строк порядок = порядок вставки (rowid).
        db.exec("UPDATE run_steps SET position = rowid");
      }
    },
  },
  {
    // Ступень 4 — Спринт 36.3: ключ идемпотентности уникален в пределах запуска.
    // Дубли (если были) обнуляются, оставляем первый по rowid; затем старый
    // неуникальный индекс заменяется частичным уникальным.
    to: 4,
    migrate(db) {
      db.exec(`UPDATE run_steps SET idempotency_key = NULL
        WHERE idempotency_key IS NOT NULL
          AND rowid NOT IN (
            SELECT MIN(rowid) FROM run_steps
             WHERE idempotency_key IS NOT NULL
             GROUP BY run_id, idempotency_key
          )`);
      db.exec("DROP INDEX IF EXISTS idx_run_steps_key");
      db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_run_steps_key_unique
        ON run_steps(run_id, idempotency_key) WHERE idempotency_key IS NOT NULL`);
    },
  },
  {
    // Ступень 5 — Спринт 36.4: DLQ для детерминированно упавших шагов.
    // Таблица и индексы идемпотентны; уникальный открытый индекс не даёт
    // завести вторую запись на тот же шаг после ручного retry.
    to: 5,
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS run_dlq (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          step_name TEXT NOT NULL,
          status TEXT NOT NULL,
          reason TEXT,
          error TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          resolved_at TEXT,
          resolution TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_run_dlq_status ON run_dlq(status, created_at DESC);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_run_dlq_open_unique
          ON run_dlq(run_id, step_name) WHERE status = 'open';
      `);
    },
  },
  {
    // Ступень 6 — Спринт 36.5.b: Capability Map роутера. Таблица только
    // добавляется, поэтому ступень идемпотентна и безопасна для старых БД.
    to: 6,
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS capability_map (
          task_type TEXT PRIMARY KEY,
          model TEXT NOT NULL,
          runs_total INTEGER NOT NULL DEFAULT 0,
          runs_passed INTEGER NOT NULL DEFAULT 0,
          success_rate REAL NOT NULL DEFAULT 0,
          avg_cost_usd REAL NOT NULL DEFAULT 0,
          avg_time_ms REAL NOT NULL DEFAULT 0,
          last_10_runs TEXT NOT NULL DEFAULT '[]',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_capability_success ON capability_map(success_rate DESC);
      `);
    },
  },
  {
    // Ступень 7 — Спринт 36.7: контекст паузы. Таблица только добавляется,
    // поэтому ступень идемпотентна и безопасна для старых БД.
    to: 7,
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS run_injections (
          id TEXT PRIMARY KEY,
          run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
          step_name TEXT NOT NULL,
          kind TEXT NOT NULL,
          content TEXT NOT NULL,
          author TEXT NOT NULL,
          metadata_json TEXT,
          created_at TEXT NOT NULL,
          consumed_at TEXT,
          consumed_by_step TEXT,
          consumed_attempt INTEGER
        );
        CREATE INDEX IF NOT EXISTS idx_run_injections_run
          ON run_injections(run_id, created_at);
        CREATE INDEX IF NOT EXISTS idx_run_injections_pending
          ON run_injections(run_id, step_name) WHERE consumed_at IS NULL;
      `);
    },
  },
  {
    // Ступень 8 — владелец незавершённого запуска (B1). Recovery должен
    // отличать живой прогон от осиротевшего: PID процесса-обёртки, метка
    // хоста и время старта владельца. Колонки аддитивные, поэтому ступень
    // идемпотентна и безопасна для старых БД.
    to: 8,
    migrate(db) {
      const columnNames = tableColumns(db, "history");
      if (!columnNames.includes("owner_pid")) {
        db.exec("ALTER TABLE history ADD COLUMN owner_pid INTEGER");
      }
      if (!columnNames.includes("owner_host")) {
        db.exec("ALTER TABLE history ADD COLUMN owner_host TEXT");
      }
      if (!columnNames.includes("owner_started_at")) {
        db.exec("ALTER TABLE history ADD COLUMN owner_started_at TEXT");
      }
    },
  },
  {
    // Ступень 9 — lease/владелец шага (B12). Recovery больше не убивает
    // `running`-шаги вслепую: у шага есть owner_id и lease_until, а живой
    // процесс продлевает lease. Колонки аддитивные — ступень идемпотентна.
    to: 9,
    migrate(db) {
      const columnNames = tableColumns(db, "run_steps");
      if (!columnNames.includes("owner_id")) {
        db.exec("ALTER TABLE run_steps ADD COLUMN owner_id TEXT");
      }
      if (!columnNames.includes("lease_until")) {
        db.exec("ALTER TABLE run_steps ADD COLUMN lease_until TEXT");
      }
    },
  },
  {
    // Ступень 10 — first-pass статистика Capability Map (B13). Успех с первой
    // попытки нельзя восстановить из runs_passed, поэтому для legacy-строк
    // считаем все прошлые успехи первыми (first_pass_count = runs_passed).
    // NULL отличает «не заполнено миграцией» от честного нуля.
    to: 10,
    migrate(db) {
      const columnNames = tableColumns(db, "capability_map");
      if (!columnNames.includes("first_pass_count")) {
        db.exec("ALTER TABLE capability_map ADD COLUMN first_pass_count INTEGER");
      }
      const columnsAfter = tableColumns(db, "capability_map");
      if (columnsAfter.includes("first_pass_count")) {
        db.exec("UPDATE capability_map SET first_pass_count = runs_passed WHERE first_pass_count IS NULL");
      }
    },
  },
  {
    // Ступень 11 — QA-A3 / BP-D08-1: functional-индексы под lower()-фильтры
    // getHistory(). Обычный idx_history_task не работает с lower(task_name),
    // а по status индекса не было вовсе — на 100K записей план давал SCAN.
    // CREATE INDEX IF NOT EXISTS идемпотентен, ступень безопасна для старых БД.
    to: 11,
    migrate(db) {
      db.exec(`
        CREATE INDEX IF NOT EXISTS idx_history_task_lower
          ON history(lower(task_name), started_at DESC);
        CREATE INDEX IF NOT EXISTS idx_history_status_lower
          ON history(lower(status), started_at DESC);
      `);
    },
  },
  {
    // Ступень 12 — Деталь 3.8: outbox и антиспам для обратной связи.
    // CREATE TABLE IF NOT EXISTS идемпотентен: legacy-БД получает таблицы
    // и здесь, и через SCHEMA_SQL — повтор безопасен.
    to: 12,
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS feedback_outbox (
          id TEXT PRIMARY KEY,
          report_id TEXT NOT NULL UNIQUE,
          payload_json TEXT NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          last_error TEXT,
          created_at TEXT NOT NULL,
          last_attempt_at TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_feedback_outbox_created
          ON feedback_outbox(created_at);
        CREATE TABLE IF NOT EXISTS feedback_spam (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          hash TEXT NOT NULL,
          at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_feedback_spam_at
          ON feedback_spam(at DESC);
      `);
    },
  },
  {
    // Ступень 13 — ARCH-1.2/1.3: ledger исходов GATE с hash-цепочкой.
    // DDL тот же, что в SCHEMA_SQL (CREATE TABLE/INDEX IF NOT EXISTS), поэтому
    // миграция идемпотентна и безопасна и для БД, где таблица уже есть.
    to: 13,
    migrate(db) {
      db.exec(GATE_OUTCOMES_DDL);
    },
  },
  {
    // Ступень 14 — ARCH-4.1/4.2: отложенные внешние эффекты. CREATE TABLE
    // IF NOT EXISTS не добавляет колонки в уже существующую таблицу, поэтому
    // для старых БД делаем аддитивные ALTER'ы под защитой PRAGMA table_info.
    // Повтор ступени безопасен: каждая колонка добавляется только один раз.
    to: 14,
    migrate(db) {
      const columns = tableColumns(db, "gate_outcomes");
      if (!columns.includes("effect_intents")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN effect_intents TEXT");
      }
      if (!columns.includes("effects_applied_at")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN effects_applied_at TEXT");
      }
      if (!columns.includes("effects_status")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN effects_status TEXT");
      }
      if (!columns.includes("effects_reason")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN effects_reason TEXT");
      }
    },
  },
  {
    // Ступень 15 — ST-60.1: экономика на уровне гейта. Новые колонки —
    // аддитивные аннотации (не входят в GateOutcomeContent/hash-цепочку),
    // поэтому старые строки остаются валидными без пересчёта row_hash.
    to: 15,
    migrate(db) {
      const columns = tableColumns(db, "gate_outcomes");
      if (!columns.includes("tokens")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN tokens INTEGER");
      }
      if (!columns.includes("cost_usd")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN cost_usd REAL");
      }
    },
  },
  {
    // Ступень 16 — ST-129.7: длительность quality gate в истории и ledger.
    // Колонки аддитивные и не входят в hash-цепочку gate_outcomes.
    to: 16,
    migrate(db) {
      const historyColumns = tableColumns(db, "history");
      if (!historyColumns.includes("gate_duration_ms")) {
        db.exec("ALTER TABLE history ADD COLUMN gate_duration_ms INTEGER");
      }
      const gateColumns = tableColumns(db, "gate_outcomes");
      if (!gateColumns.includes("gate_duration_ms")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN gate_duration_ms INTEGER");
      }
    },
  },
  {
    // Ступень 17 — ST-135 (WAVE-3b): пересборка capability_map replay-ем из
    // иммутабельного ledger gate_outcomes. Классы registered-recorder строк
    // пере-выводятся из history.allowed_tools (не из имени задачи); ledger
    // и 'gate_quarantine' не трогаем. Идемпотентно: delete + replay.
    // Миграции — неизменяемые снапшоты, поэтому fold/normalize/infer здесь
    // инлайнятся локально без импортов (без риска циклов в графе модулей).
    to: 17,
    migrate(db) {
      const prepare = db.prepare.bind(db) as unknown as (sql: string) => {
        all: (...params: unknown[]) => Record<string, unknown>[];
        run: (...params: unknown[]) => unknown;
      };
      const normalizeLite = (value: unknown): string =>
        typeof value === "string"
          ? value
              .trim()
              .toLowerCase()
              .replace(/[\s-]+/g, "_")
              .replace(/_+/g, "_")
          : "";
      const inferLite = (tools: string[]): string => {
        const set = new Set(tools.map((t) => t.toLowerCase()));
        if (["write", "edit", "patch", "multiedit", "apply_patch", "notebookedit"].some((t) => set.has(t)))
          return "patch";
        if (set.has("bash") || set.has("shell")) return "build";
        if (["read", "glob", "grep", "list", "ls", "skill"].some((t) => set.has(t))) return "read-only";
        return "patch";
      };
      const deriveClass = (row: Record<string, unknown>): string => {
        if (row.executor === "registered-recorder") {
          try {
            const parsed: unknown =
              typeof row.allowed_tools === "string" ? JSON.parse(row.allowed_tools) : row.allowed_tools;
            if (Array.isArray(parsed)) {
              const tools = parsed.filter((t): t is string => typeof t === "string" && t.length > 0);
              if (tools.length > 0) return normalizeLite(inferLite(tools)) || "mission";
            }
          } catch {
            // битый/пустой allowed_tools — класс не выводим из имени, падаем в 'mission'
          }
          return "mission";
        }
        return normalizeLite(row.task_type) || "mission";
      };
      const rows = prepare(
        "SELECT go.executor, go.task_type, go.verdict, go.attempts_to_pass, go.first_pass, go.model_version, go.cost_usd, go.gate_duration_ms, h.allowed_tools FROM gate_outcomes go LEFT JOIN runs r ON r.id = go.run_id LEFT JOIN history h ON h.id = CAST(json_extract(r.metadata_json, '$.registeredHistoryId') AS INTEGER) ORDER BY go.id ASC",
      ).all();
      const sanitize = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : 0);
      interface Agg {
        taskType: string;
        model: string;
        runsTotal: number;
        runsPassed: number;
        firstPassCount: number;
        avgCostUsd: number;
        avgTimeMs: number;
        last10: number[];
      }
      const fold = new Map<string, Agg>();
      for (const row of rows) {
        if (row.verdict !== "pass" && row.verdict !== "fail") continue;
        const key = deriveClass(row);
        const passed = row.verdict === "pass" ? 1 : 0;
        const attemptsRaw = row.attempts_to_pass;
        const attempts =
          typeof attemptsRaw === "number" && Number.isInteger(attemptsRaw) && attemptsRaw >= 1
            ? attemptsRaw
            : undefined;
        const firstPassExplicit = row.first_pass == null ? undefined : Boolean(row.first_pass);
        const isFirst = passed === 1 && (firstPassExplicit ?? (attempts === undefined || attempts === 1));
        const model = (typeof row.model_version === "string" ? row.model_version : "local").trim() || "local";
        const cost = sanitize(row.cost_usd);
        const time = sanitize(row.gate_duration_ms);
        const prev = fold.get(key);
        if (!prev) {
          fold.set(key, {
            taskType: key,
            model,
            runsTotal: 1,
            runsPassed: passed,
            firstPassCount: isFirst ? 1 : 0,
            avgCostUsd: cost,
            avgTimeMs: time,
            last10: [passed],
          });
        } else {
          const totalBefore = prev.runsTotal;
          prev.runsTotal += 1;
          prev.runsPassed += passed;
          if (isFirst) prev.firstPassCount += 1;
          prev.avgCostUsd = (prev.avgCostUsd * totalBefore + cost) / prev.runsTotal;
          prev.avgTimeMs = (prev.avgTimeMs * totalBefore + time) / prev.runsTotal;
          prev.last10 = [...prev.last10, passed].slice(-10);
          prev.model = model;
        }
      }
      // ST-135 merge: заменяем только типы из replay; строки без ledger
      // (pre-ledger legacy) и adapter:% сохраняются.
      if (fold.size > 0) {
        const replayKeys = [...fold.keys()];
        prepare(
          "DELETE FROM capability_map WHERE task_type NOT LIKE 'adapter:%' AND task_type IN (" +
            replayKeys.map(() => "?").join(",") +
            ")",
        ).run(...replayKeys);
      }
      const ts = new Date().toISOString();
      const insert = prepare(
        "INSERT INTO capability_map (task_type, model, runs_total, runs_passed, first_pass_count, success_rate, avg_cost_usd, avg_time_ms, last_10_runs, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      );
      for (const agg of fold.values()) {
        insert.run(
          agg.taskType,
          agg.model,
          agg.runsTotal,
          agg.runsPassed,
          agg.firstPassCount,
          agg.runsTotal > 0 ? agg.runsPassed / agg.runsTotal : 0,
          agg.avgCostUsd,
          agg.avgTimeMs,
          JSON.stringify(agg.last10),
          ts,
          ts,
        );
      }
    },
  },
  {
    // Ступень 18 — ST-134.2 (WAVE-3c): карта привязки overlay host-автоматизаций
    // (семантика 2 WAVE-3a §3). Ключ (task_name, trigger_hash); tombstone —
    // защита от молчаливого пересоздания после удаления (семантика 5).
    // Идемпотентно: CREATE TABLE/INDEX IF NOT EXISTS.
    to: 18,
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS steward_automations_overlay (
          task_name TEXT NOT NULL,
          trigger_hash TEXT NOT NULL,
          action_hash TEXT NOT NULL DEFAULT '',
          host_id TEXT,
          host_name TEXT NOT NULL DEFAULT '',
          mode TEXT NOT NULL DEFAULT 'shadow',
          owner TEXT NOT NULL DEFAULT 'steward',
          tombstone INTEGER NOT NULL DEFAULT 0,
          orphaned INTEGER NOT NULL DEFAULT 0,
          last_slot TEXT,
          last_outcome TEXT,
          run_count INTEGER NOT NULL DEFAULT 0,
          last_run_at TEXT,
          expires TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY (task_name, trigger_hash)
        )
      `);
      db.exec(
        "CREATE INDEX IF NOT EXISTS idx_steward_automations_overlay_task ON steward_automations_overlay(task_name)",
      );
    },
  },
  {
    // Ступень 19 — HYB-3.6: леджер cooldown провайдеров failover-цепочки.
    // Провайдер после N подряд транспортных ошибок пропускается до
    // cooldown_until (полуоткрытая проба после истечения). Идемпотентно.
    to: 19,
    migrate(db) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS provider_cooldown_ledger (
          provider_id TEXT PRIMARY KEY,
          consecutive_errors INTEGER NOT NULL DEFAULT 0,
          cooldown_until TEXT,
          last_error TEXT NOT NULL DEFAULT '',
          updated_at TEXT NOT NULL
        )
      `);
    },
  },
  {
    // Ступень 20 — CR-33: снапшоты prompt/evidence в gate_outcomes для
    // происхождения датасета HYB-4.1. Колонки аддитивные и не входят в
    // GateOutcomeContent/hash-цепочку; старые строки остаются валидными
    // (снапшот у них NULL — экспортёр честно даёт missing).
    to: 20,
    migrate(db) {
      const columns = tableColumns(db, "gate_outcomes");
      if (!columns.includes("prompt_snapshot")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN prompt_snapshot TEXT");
      }
      if (!columns.includes("evidence_snapshot")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN evidence_snapshot TEXT");
      }
    },
  },
  {
    // Ступень 21 — HYB-4.1: feature-snapshot происхождения исхода в
    // gate_outcomes (для dataset export). Колонка аддитивная; с v21-кода
    // её хэш входит в row_hash (featuresSnapshotHash), а legacy-строки с NULL
    // проверяются прежним каноническим хэшем.
    to: 21,
    migrate(db) {
      const columns = tableColumns(db, "gate_outcomes");
      if (!columns.includes("features_snapshot")) {
        db.exec("ALTER TABLE gate_outcomes ADD COLUMN features_snapshot TEXT");
      }
    },
  },
  {
    // Ступень 22 — FAZA-A: metadata_json у шага запуска ( маршрут и след
    // решения Router v2). Колонка аддитивная и идемпотентная.
    to: 22,
    migrate(db) {
      const columns = tableColumns(db, "run_steps");
      if (!columns.includes("metadata_json")) {
        db.exec("ALTER TABLE run_steps ADD COLUMN metadata_json TEXT");
      }
    },
  },
];

/** Имена колонок таблицы (пустой массив, если таблицы нет). */
function tableColumns(db: SchemaDb, table: string): string[] {
  const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name?: string }[];
  return columns.map((column) => column.name).filter((name): name is string => Boolean(name));
}

/**
 * Применяет схему к открытому соединению.
 *
 * CREATE TABLE IF NOT EXISTS не добавляет новые колонки в уже существующие
 * таблицы, поэтому структурные изменения идут отдельными ступенями миграции
 * после проверки PRAGMA table_info. Это безопасно и для старых БД Спринта 12.
 *
 * После успешных миграций версия фиксируется в `PRAGMA user_version`, чтобы
 * будущие ступени могли выполняться инкрементально, а не перебирать колонки.
 */
export function applySchema(db: SchemaDb, dbFile?: string): void {
  // DDL идемпотентен (IF NOT EXISTS) и должен идти ДО ступеней: часть из них
  // предполагает, что базовые таблицы уже существуют.
  db.exec(SCHEMA_SQL);

  const fromVersion = getSchemaVersion(db);
  let currentVersion = fromVersion;
  for (const step of MIGRATIONS) {
    if (currentVersion < step.to) {
      // D15 (IM-14): перед каждой ступенью — проверенная копия БД.
      // При ошибке снимка исключение прерывает миграцию: данные не тронуты.
      createMigrationBackup(db, dbFile, currentVersion, step.to);
      step.migrate(db);
      currentVersion = step.to;
    }
  }

  // Индекс по position нельзя объявлять в SCHEMA_SQL: на старой БД таблица
  // run_steps ещё без этой колонки, и CREATE INDEX упал бы до миграции.
  // Поэтому создаём его после миграций — заодно лечим БД, где индекс потерян.
  db.exec("CREATE INDEX IF NOT EXISTS idx_run_steps_position ON run_steps(run_id, position)");

  // IM-7 / D08: дневные агрегаты считаются SQL-группировкой по started_at.
  // Отдельный индекс позволяет покрыть range-фильтр без полного SCAN history.
  db.exec("CREATE INDEX IF NOT EXISTS idx_history_started_at ON history(started_at)");

  if (fromVersion !== SCHEMA_VERSION) {
    // PRAGMA не принимает параметры — подставляем проверенное число.
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
  }
}
