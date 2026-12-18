/** ST-88.1/ST-128.2: reaper-диагностика, вынесена из index.ts. */
import type { StructuredLogRecord } from "./structured-log.js";
import { formatDelegationFailure } from "../delegation-contract.js";
import { isLocalModelRef } from "./local-progress.js";

/**
 * ST-65.7: признак «висящего» запуска. Раньше осиротевший run находили только
 * перед очередным runTaskEntry — между запусками он мог висеть часами, хотя
 * timeoutSeconds задачи уже давно истёк. Порог — минимум из timeoutSeconds и
 * порога тишины лога; свежий лог означает, что агент всё ещё работает.
 */
export function shouldReapStaleRun(input: {
  startedAt: string;
  logMtimeMs: number;
  nowMs?: number;
  timeoutSeconds?: number;
  staleSeconds?: number;
}): boolean {
  const now = input.nowMs ?? Date.now();
  const started = Date.parse(input.startedAt);
  if (!Number.isFinite(started) || !Number.isFinite(input.logMtimeMs)) return false;
  const stale = Number.isFinite(input.staleSeconds) && input.staleSeconds! > 0 ? input.staleSeconds! : 180;
  const timeout = Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds! > 0 ? input.timeoutSeconds! : stale;
  const limitMs = Math.min(stale, timeout) * 1000;
  // Основа — время последнего обновления лога: живой агент обновляет его и не
  // должен сниматься по возрасту запуска. startedAt — запасной вариант, если
  // лог недоступен (в вызывающем коде такой записи нет).
  const reference = Number.isFinite(input.logMtimeMs) && input.logMtimeMs > 0 ? input.logMtimeMs : started;
  return now - reference >= limitMs;
}

/**
 * FAZA-A (PL-138): ориентир тишины, когда лог недоступен. Раньше вызывающий
 * код просто `continue`-ил, и запуск без лога висел навсегда. Возвращаем
 * mtime лога, иначе время старта записи; null — если и старт нечитаем (тогда
 * реап по тишине невозможен, но жёсткий timeoutSeconds всё ещё работает).
 */
export function reaperLogReferenceMs(logMtimeMs: number | null | undefined, startedAt: string): number | null {
  if (typeof logMtimeMs === "number" && Number.isFinite(logMtimeMs) && logMtimeMs > 0) return logMtimeMs;
  const started = Date.parse(startedAt);
  return Number.isFinite(started) ? started : null;
}

/**
 * ST-65.23: timeoutSeconds — жёсткий лимит от старта запуска, а не только
 * тишина лога. Живой зонд с `timeoutSeconds:90` продолжал писать ответ модели
 * в лог и висел >90 с, поэтому `shouldReapStaleRun` (ориентир на mtime лога)
 * его не снимал. Возвращает true, когда лимит истёк независимо от свежести лога.
 */
export function shouldReapTimedOutRun(input: { startedAt: string; nowMs?: number; timeoutSeconds?: number }): boolean {
  const now = input.nowMs ?? Date.now();
  const started = Date.parse(input.startedAt);
  if (!Number.isFinite(started)) return false;
  const timeout = input.timeoutSeconds;
  if (timeout === undefined || !Number.isFinite(timeout) || timeout <= 0) {
    return false;
  }
  return now - started >= timeout * 1000;
}

/**
 * ST-141.3: лимит тишины лога для локальных моделей. Обёрточный сторож
 * прогресса (local-progress) различает фазы ожидания: холодная загрузка
 * (180 с) → первый токен (120 с) → генерация (stall 180 с). Реапер PL-138
 * раньше убивал дерево только по mtime лога (180 с), не дожидаясь фаз, —
 * живые прогоны 4B/9B умирали до первого токена, пока Ollama стоял в
 * очереди за параллельными сессиями. Для локальной модели с живым
 * владельцем даём фазам суммарный бюджет: 3× порога тишины (540 с при
 * дефолтных 180 с). Истёкший timeoutSeconds остаётся жёстким лимитом.
 */
export function localModelSilenceLimitSec(staleSeconds?: number): number {
  const stale = Number.isFinite(staleSeconds) && staleSeconds! > 0 ? staleSeconds! : 180;
  return stale * 3;
}

export function shouldDeferLocalSilenceReap(input: {
  timedOut: boolean;
  ownerAlive: boolean;
  model?: string;
  silenceSec: number;
  staleSeconds?: number;
}): boolean {
  if (input.timedOut || !input.ownerAlive) return false;
  if (!isLocalModelRef(input.model)) return false;
  return input.silenceSec < localModelSilenceLimitSec(input.staleSeconds);
}

/**
 * QA-HYB-6: облачный агент может молчать в лог дольше порога тишины, оставаясь
 * живым (длинный tool-call, буферизованный вывод): HYB02-C-* умирали PL-138 на
 * stale 181–188 с при живом процессе. Зеркало ST-141.3 для облака: владелец
 * жив + не timeoutSeconds → откладываем реап по тишине до 2× порога (360 с при
 * дефолтных 180 с); жёсткий timeoutSeconds остаётся верхней границей.
 */
export function cloudModelSilenceLimitSec(staleSeconds?: number): number {
  const stale = Number.isFinite(staleSeconds) && staleSeconds! > 0 ? staleSeconds! : 180;
  return stale * 2;
}

export function shouldDeferCloudSilenceReap(input: {
  timedOut: boolean;
  ownerAlive: boolean;
  model?: string;
  silenceSec: number;
  staleSeconds?: number;
}): boolean {
  if (input.timedOut || !input.ownerAlive) return false;
  if (isLocalModelRef(input.model)) return false;
  return input.silenceSec < cloudModelSilenceLimitSec(input.staleSeconds);
}

export function describeCloudReapDefer(input: {
  taskName: string;
  model?: string;
  silenceSec: number;
  staleSeconds?: number;
}): string {
  const limit = cloudModelSilenceLimitSec(input.staleSeconds);
  return (
    `[agent-steward] QA-HYB-6: PL-138 отсрочен для облачного запуска ${input.taskName} ` +
    `(модель ${input.model ?? "unknown"}): владелец жив, лог молчит ${Math.floor(input.silenceSec)} с — ` +
    `медленный-но-живой агент (длинный tool-call/буферизация вывода), ` +
    `лимит тишины для облачных моделей с живым владельцем ${limit} с.`
  );
}

export function describeLocalReapDefer(input: {
  taskName: string;
  model?: string;
  silenceSec: number;
  staleSeconds?: number;
}): string {
  const limit = localModelSilenceLimitSec(input.staleSeconds);
  return (
    `[agent-steward] ST-141.3: PL-138 отсрочен для локального запуска ${input.taskName} ` +
    `(модель ${input.model ?? "unknown"}): владелец жив, лог молчит ${Math.floor(input.silenceSec)} с — ` +
    `фаза ожидания локального инференса (очередь single-flight/холодная загрузка/первый токен), ` +
    `лимит тишины для локальных моделей ${limit} с.`
  );
}

/**
 * ST-65.23: диагностика PL-138 с фактическими секундами вместо фиксированных
 * 180 с. Для тихого запуска показываем простой лога и лимит, для истёкшего
 * timeoutSeconds — прошедшее время и сам лимит (лог может быть свежим).
 */
export function describeReapedRunIdle(input: {
  startedAt: string;
  logMtimeMs: number;
  nowMs?: number;
  timeoutSeconds?: number;
  staleSeconds?: number;
}): string {
  const now = input.nowMs ?? Date.now();
  const started = Date.parse(input.startedAt);
  if (!Number.isFinite(started)) return "время старта неизвестно";
  const stale = Number.isFinite(input.staleSeconds) && input.staleSeconds! > 0 ? input.staleSeconds! : 180;
  const timeout = Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds! > 0 ? input.timeoutSeconds! : stale;
  if (shouldReapTimedOutRun({ startedAt: input.startedAt, nowMs: now, timeoutSeconds: input.timeoutSeconds })) {
    const elapsed = Math.max(0, Math.floor((now - started) / 1000));
    return `прошло ${elapsed} с при timeoutSeconds=${timeout} с`;
  }
  const reference = Number.isFinite(input.logMtimeMs) && input.logMtimeMs > 0 ? input.logMtimeMs : started;
  const idle = Math.max(0, Math.floor((now - reference) / 1000));
  return `лог не обновлялся ${idle} с при лимите ${Math.min(stale, timeout)} с`;
}

/**
 * ST-102.1: различает истёкший timeoutSeconds и осиротевший запуск. Раньше
 * `reapStaleRuns` писал общий PL-138 и статус error в обоих случаях, поэтому в
 * истории нельзя было отличить жёсткий таймаут от тишины лога. Возвращает
 * статус для `finishRun` и фактическую причину с длительностью.
 */
export interface StaleRunOutcome {
  status: "timeout" | "error";
  reason: string;
}

export function describeStaleRunOutcome(input: {
  startedAt: string;
  logMtimeMs: number;
  nowMs?: number;
  timeoutSeconds?: number;
  staleSeconds?: number;
  /** ST-128.2: хвост лога задачи для machine-readable причины reaper-таймаута. */
  logTail?: string;
  model?: string;
  owner?: string;
}): StaleRunOutcome {
  const now = input.nowMs ?? Date.now();
  const started = Date.parse(input.startedAt);
  if (shouldReapTimedOutRun({ startedAt: input.startedAt, nowMs: now, timeoutSeconds: input.timeoutSeconds })) {
    const timeout = Number.isFinite(input.timeoutSeconds) && input.timeoutSeconds! > 0 ? input.timeoutSeconds! : 0;
    const elapsed = Math.max(0, Math.floor((now - started) / 1000));
    // ST-128.2: reaper закрывает run раньше обёртки, поэтому код отказа и
    // exit-код нужно записать в той же причине, что и таймаут. Иначе история
    // показывает status:"timeout" без delegationFailure — как в run 1105/1145.
    const tail = String(input.logTail ?? "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(-5)
      .join(" | ")
      .slice(0, 600);
    const detail = `Таймаут: задача ${input.owner ?? "unknown"} (прошло ${elapsed} с при timeoutSeconds=${timeout})${tail ? `; хвост лога: ${tail}` : ""}`;
    const code = formatDelegationFailure({
      reason: "timeout",
      model: input.model?.trim() || "unknown",
      owner: input.owner?.trim() || "unknown",
      artifactExpected: [],
      exitCode: 124,
      detail,
    });
    return {
      status: "timeout",
      reason: `ST-102.1: истёк timeoutSeconds=${timeout} с (прошло ${elapsed} с); запуск остановлен, возможны частичные правки в worktree; требуется явный повтор. ${code}`,
    };
  }
  const idle = describeReapedRunIdle(input);
  const localNote = isLocalModelRef(input.model)
    ? ` ST-141.3: локальная модель ${input.model}, grace тишины для локальных ${localModelSilenceLimitSec(input.staleSeconds)} с исчерпан — фазы очереди/загрузки внешнего Ollama завершились без прогресса.`
    : "";
  return {
    status: "error",
    reason: `PL-138: осиротевший запуск (агент/обёртка не отвечают, ${idle});${localNote} требуется явный повтор`,
  };
}

/**
 * ST-115.2: фактические статусы хуков осиротевшего запуска.
 *
 * PL-138 закрывает запись раньше обёртки, поэтому `--finish` ещё не пишет
 * pre/postFlightStatus в history. Раньше реaper жёстко передавал "skipped",
 * и успешный preflight выглядел пропущенным. Источники правды — журнал
 * `hook.output` (реальный exit code) и, как fallback, текст лога задачи.
 * Нет данных → undefined → history пишет null (не выдуманный "skipped").
 */
export function deriveHookStatusesFromStructuredRecords(records: readonly StructuredLogRecord[]): {
  preFlightStatus?: "success" | "error";
  postFlightStatus?: "success" | "error";
} {
  const fromExitCode = (
    phase: "preFlight" | "postFlight",
    field: "preFlightExitCode" | "postFlightExitCode",
  ): "success" | "error" | undefined => {
    let latest: { ts: string; code: number } | null = null;
    for (const record of records) {
      if (record.event !== "hook.output" || record.phase !== phase) continue;
      const code = record[field];
      if (typeof code !== "number" || !Number.isFinite(code)) continue;
      const ts = typeof record.ts === "string" ? record.ts : "";
      if (latest === null || ts > latest.ts) latest = { ts, code };
    }
    return latest === null ? undefined : latest.code === 0 ? "success" : "error";
  };
  const result: { preFlightStatus?: "success" | "error"; postFlightStatus?: "success" | "error" } = {};
  const preFlightStatus = fromExitCode("preFlight", "preFlightExitCode");
  const postFlightStatus = fromExitCode("postFlight", "postFlightExitCode");
  if (preFlightStatus) result.preFlightStatus = preFlightStatus;
  if (postFlightStatus) result.postFlightStatus = postFlightStatus;
  return result;
}

/** ST-115.2: текстовый fallback, когда журнал hook.output недоступен. */
export function deriveHookStatusesFromLogText(text: string): {
  preFlightStatus?: "success" | "error";
  postFlightStatus?: "success" | "error";
} {
  const result: { preFlightStatus?: "success" | "error"; postFlightStatus?: "success" | "error" } = {};
  if (text.includes("Pre-flight успешно завершён")) result.preFlightStatus = "success";
  else if (text.includes("Pre-flight script failed") || text.includes("Pre-flight причина"))
    result.preFlightStatus = "error";
  if (text.includes("Post-flight успешно завершён")) result.postFlightStatus = "success";
  else if (text.includes("Post-flight script failed")) result.postFlightStatus = "error";
  return result;
}
