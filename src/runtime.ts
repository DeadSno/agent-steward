/**
 * Общее ядро запуска (публичный контракт V1/V2).
 *
 * Entrypoint (index.ts) остаётся адаптером: импортирует createRuntimeCore,
 * передаёт ссылки на своё состояние через RuntimeDeps, сохраняет dual-export.
 *
 * SCOPE-3: OS scheduler, файловые/git-триггеры, catch-up и платформенные
 * миграции удалены. Ядро инициализирует локаль, SQLite, retention,
 * блокировки и таймер pausedUntil, возвращает `SchedulerRuntime`
 * с `projectDirectory` и `dispose()` для корректной остановки.
 */
import { loadSettings } from "./settings.js";
import { resolveLocale, setLocale } from "./i18n.js";
import { initDb } from "./db/index.js";
import { migrateJsonToDb } from "./db/migrate.js";
import { checkJsonBackups, recoverInterruptedRuns } from "./db/recovery.js";
import { verifyGateLedgerIntegrity } from "./core/audit.js";
import { maybeRunHistoryRetention } from "./core/retention.js";
import { LockManager } from "./core/lock.js";
import { LOCK_DIR } from "./types.js";

/** Минимальный контракт контекста, который нужен общему ядру. */
export interface RuntimeContextLike {
  location?: { directory?: string };
}

/** Возвращаемое значение ядра запуска (совпадает с SchedulerRuntime адаптера). */
export interface SchedulerRuntime {
  projectDirectory: string;
  /** Останавливает таймеры; БД закрывает entrypoint после ожидания idle. */
  dispose: () => void;
}

/**
 * Всё, чем ядро запуска пользуется из адаптера index.ts.
 * Часть функций живёт в index.ts, поэтому они передаются явно — импорт
 * index.ts создал бы цикл и вернул @opencode-зависимость в ядро.
 */
export interface RuntimeDeps {
  setProjectDirectory(directory: string): void;
  garbageCollectTaskArtifacts(): Promise<unknown>;
  resumeExpiredPauses(): Promise<unknown>;
}

const PAUSED_UNTIL_CHECK_MS = 5 * 60 * 1000;

export async function createRuntimeCore(ctxLike: RuntimeContextLike, deps: RuntimeDeps): Promise<SchedulerRuntime> {
  // Папка проекта — рабочая директория задач по умолчанию. Благодаря ей
  // `opencode run` подхватывает opencode.json с MCP-серверами проекта.
  const projectDirectory = ctxLike.location?.directory || process.cwd();
  deps.setProjectDirectory(projectDirectory);

  // Спринт 28: язык интерфейса берём из настроек. Ошибка чтения не должна
  // мешать старту — в этом случае остаётся локаль по умолчанию (ru).
  try {
    const initialSettings = await loadSettings();
    setLocale(resolveLocale(initialSettings.locale, initialSettings.uiLocale));
  } catch {
    // Локаль по умолчанию уже активна.
  }

  // Спринт 12: SQLite — основное хранилище. Открываем БД, при первом запуске
  // автоматически переносим данные из JSON, затем восстанавливаем прерванные
  // запуски. Ошибки миграции не должны мешать плагину стартовать.
  initDb();
  try {
    await migrateJsonToDb();
  } catch (err) {
    console.error(
      `[migrate] Не удалось мигрировать JSON → SQLite: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    recoverInterruptedRuns();
  } catch (err) {
    console.error(
      `[recovery] Не удалось восстановить незавершённые запуски: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  // PL-98: проверяем tamper-evident цепочку gate_outcomes при каждом старте.
  // Результат пишется в журнал аудита; ошибка не должна ломать старт плагина.
  try {
    verifyGateLedgerIntegrity("startup");
  } catch (err) {
    console.error(
      `[gate-ledger] Автопроверка цепочки не выполнена: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  checkJsonBackups();
  void deps.garbageCollectTaskArtifacts().catch((err) => {
    console.log(`[gc] Не удалось вычистить мусорные файлы: ${err instanceof Error ? err.message : String(err)}`);
  });

  // Спринт 18: ежедневная очистка истории. Ошибка ретеншна не должна мешать
  // плагину стартовать — пишем в лог и продолжаем.
  void maybeRunHistoryRetention()
    .then((report) => {
      if (report && report.deleted > 0) {
        console.log(
          `[retention] Удалено ${report.deleted} записей истории ` +
            `(по возрасту: ${report.deletedByAge}, по лимиту: ${report.deletedByCount}); ` +
            `осталось ${report.kept}.`,
        );
      }
    })
    .catch((err) => {
      console.error(`[retention] Не удалось очистить историю: ${err instanceof Error ? err.message : String(err)}`);
    });

  // Спринт 19: автопродолжение задач, поставленных на паузу до даты.
  // Проверяем сразу при старте и далее раз в 5 минут, пока плагин жив.
  void deps.resumeExpiredPauses().catch((err) => {
    console.error(
      `[agent-steward] Не удалось проверить автопродолжение: ${err instanceof Error ? err.message : String(err)}`,
    );
  });
  const pausedUntilTimer = setInterval(() => {
    void deps.resumeExpiredPauses().catch((err) => {
      console.error(
        `[agent-steward] Не удалось проверить автопродолжение: ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }, PAUSED_UNTIL_CHECK_MS);
  pausedUntilTimer.unref?.();

  // Инициализация блокировок: создаём директорию и очищаем зависшие lock-файлы (>24 ч).
  const lockManager = new LockManager(LOCK_DIR);
  await lockManager.initialize();

  return {
    projectDirectory,
    dispose: () => {
      clearInterval(pausedUntilTimer);
    },
  };
}
