/**
 * PROD-15: replay / restore / bisect поверх существующего журнала прогонов.
 *
 * Replay — детерминированная реконструкция прогона из журнала
 * (`runs` + `run_steps` + `gate_outcomes`): шаги, гейты, последний
 * прошедший шаг и первый сломавшийся шаг с доказательством. Никакого
 * повторного исполнения агентных шагов и никакого нового event-sourcing:
 * журнал уже существует, replay лишь собирает его в воспроизводимый отчёт
 * с контрольным хэшем. Содержимое шагов (`output`/`metadata`) и снапшоты
 * промтов в отчёт НЕ попадают — только хэши и маскированные имена/ошибки.
 *
 * Restore — откат рабочего дерева к checkpoint (QW-3), но безопасно:
 * целевой checkpoint обязан существовать в `listCheckpoints`, перед
 * откатом текущее (возможно «чужое») дерево само сохраняется в
 * pre-restore checkpoint, а план показывает только имена изменённых
 * файлов (без содержимого — секреты не печатаются). По умолчанию restore
 * сухой (план без применения); `--apply` в CLI выполняет откат.
 *
 * Bisect — внутри прогона: первый сломавшийся шаг/гейт после последнего
 * прошедшего, плюс ссылка на предыдущий прошедший прогон той же задачи.
 */

import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { promisify } from "node:util";
import {
  getRun,
  listGateOutcomes,
  listRuns,
  listRunSteps,
  type GateOutcomeRecord,
  type RunRecord,
  type RunStepRecord,
} from "../db/runs-repo.js";
import {
  createCheckpoint,
  listCheckpoints,
  resetToCheckpoint,
  type CheckpointInfo,
  type CreateCheckpointResult,
  type ResetCheckpointResult,
} from "./worktree.js";
import { safeText } from "./routing-spend.js";

const execFileAsync = promisify(execFile);

export const RUN_REPLAY_SCHEMA_VERSION = 1;

export interface RunReplayDeps {
  getRun: (id: string) => RunRecord | undefined;
  listRunSteps: (runId: string) => RunStepRecord[];
  listGateOutcomes: (limit?: number) => GateOutcomeRecord[];
  listRuns: (taskName?: string | null, limit?: number) => RunRecord[];
}

export interface RunRestoreDeps extends RunReplayDeps {
  listCheckpoints: (repoDir: string) => Promise<CheckpointInfo[]>;
  createCheckpoint: (options: {
    repoDir: string;
    label?: string;
    taskName?: string;
    runId?: string;
  }) => Promise<CreateCheckpointResult>;
  resetToCheckpoint: (repoDir: string, checkpointId: string) => Promise<ResetCheckpointResult>;
  /** Имена файлов, отличающихся между HEAD и checkpoint (без содержимого). */
  listChangedFiles: (repoDir: string, checkpointId: string) => Promise<string[]>;
}

/** Публичная среда по умолчанию (реальные функции из runs-repo / worktree). */
export function createRunReplayEnvironment(): RunRestoreDeps {
  return {
    getRun,
    listRunSteps,
    listGateOutcomes,
    listRuns,
    listCheckpoints,
    createCheckpoint,
    resetToCheckpoint,
    listChangedFiles: defaultListChangedFiles,
  };
}

/** `git diff --name-only HEAD <checkpoint>` — только имена файлов, без содержимого. */
async function defaultListChangedFiles(repoDir: string, checkpointId: string): Promise<string[]> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoDir, "diff", "--name-only", "HEAD", checkpointId], {
      encoding: "utf8",
      timeout: 30_000,
      maxBuffer: 1024 * 1024,
    });
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .slice(0, 200)
      .map((name) => safeText(name, { max: 300 }) ?? name);
  } catch {
    return [];
  }
}

function mask(value: unknown): string | null {
  return safeText(value, { max: 200 });
}

function outputHash(output: unknown): string | null {
  if (output === null || output === undefined) return null;
  try {
    return createHash("sha256").update(JSON.stringify(output)).digest("hex").slice(0, 16);
  } catch {
    return null;
  }
}

function durationMs(step: RunStepRecord): number | null {
  if (!step.startedAt || !step.finishedAt) return null;
  const ms = Date.parse(step.finishedAt) - Date.parse(step.startedAt);
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

export interface ReplayStepEntry {
  position: number;
  stepName: string | null;
  status: string;
  attempt: number;
  startedAt: string | null;
  finishedAt: string | null;
  durationMs: number | null;
  error: string | null;
  /** Хэш содержимого шага вместо самого содержимого (секреты/промпты не печатаются). */
  outputHash: string | null;
}

export interface ReplayGateEntry {
  id: number;
  stepName: string | null;
  gateType: string | null;
  verdict: string;
  executor: string | null;
  routeReason: string | null;
  gateHash: string | null;
  promptHash: string | null;
  tokens: number | null;
  costUsd: number | null;
  createdAt: string | null;
}

export interface BrokenStep {
  kind: "step" | "gate";
  stepName: string | null;
  position: number | null;
  status: string;
  verdict: string | null;
  gateId: number | null;
  evidence: string;
}

export interface RunReplayReport {
  schemaVersion: number;
  kind: "run-replay";
  generatedAt: string;
  available: boolean;
  error?: string;
  runId: string;
  run: {
    id: string;
    taskName: string | null;
    status: string;
    startedAt: string | null;
    finishedAt: string | null;
    error: string | null;
  } | null;
  steps: ReplayStepEntry[];
  gates: ReplayGateEntry[];
  lastPassedStep: { position: number; stepName: string | null } | null;
  lastPassGate: { id: number; stepName: string | null; verdict: string } | null;
  brokenStep: BrokenStep | null;
  previousPassedRunId: string | null;
  /** Детерминированный fingerprint журнала: одинаковый журнал → одинаковый хэш. */
  replayHash: string | null;
}

function toStepEntry(step: RunStepRecord): ReplayStepEntry {
  return {
    position: step.position,
    stepName: mask(step.stepName),
    status: step.status,
    attempt: step.attempt,
    startedAt: step.startedAt ?? null,
    finishedAt: step.finishedAt ?? null,
    durationMs: durationMs(step),
    error: mask(step.error),
    outputHash: outputHash(step.output),
  };
}

function toGateEntry(row: GateOutcomeRecord): ReplayGateEntry {
  return {
    id: row.id,
    stepName: mask(row.stepName),
    gateType: row.gateType ?? null,
    verdict: row.verdict,
    executor: row.executor ?? null,
    routeReason: mask(row.routeReason),
    gateHash: row.gateHash ?? null,
    promptHash: row.promptHash ?? null,
    tokens: row.tokens ?? null,
    costUsd: row.costUsd ?? null,
    createdAt: row.createdAt ?? null,
  };
}

function findBrokenStep(steps: ReplayStepEntry[], gates: ReplayGateEntry[]): BrokenStep | null {
  const failedStep = steps.find((s) => s.status === "failed");
  if (failedStep) {
    return {
      kind: "step",
      stepName: failedStep.stepName,
      position: failedStep.position,
      status: failedStep.status,
      verdict: null,
      gateId: null,
      evidence: `шаг #${failedStep.position} «${failedStep.stepName ?? "-"}» завершился со статусом failed${failedStep.error ? `: ${failedStep.error}` : ""}`,
    };
  }
  const brokenGate = gates.find((g) => g.verdict === "fail" || g.verdict === "infra_fail");
  if (brokenGate) {
    const step = steps.find((s) => s.stepName !== null && s.stepName === brokenGate.stepName);
    return {
      kind: "gate",
      stepName: brokenGate.stepName,
      position: step ? step.position : null,
      status: step ? step.status : "unknown",
      verdict: brokenGate.verdict,
      gateId: brokenGate.id,
      evidence: `гейт #${brokenGate.id} на шаге «${brokenGate.stepName ?? "-"}» (${brokenGate.gateType ?? "-"}) вернул ${brokenGate.verdict}`,
    };
  }
  return null;
}

function computeReplayHash(runId: string, steps: ReplayStepEntry[], gates: ReplayGateEntry[]): string {
  const canonical = JSON.stringify({
    runId,
    steps: steps.map((s) => [s.position, s.stepName, s.status, s.attempt, s.outputHash]),
    gates: gates.map((g) => [g.id, g.stepName, g.verdict, g.gateHash, g.promptHash]),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

/** Fail-soft: отсутствующий прогон / ошибка источника → available:false + error. */
export function buildRunReplay(deps: RunReplayDeps, runId: string): RunReplayReport {
  const base = (error: string): RunReplayReport => ({
    schemaVersion: RUN_REPLAY_SCHEMA_VERSION,
    kind: "run-replay",
    generatedAt: new Date().toISOString(),
    available: false,
    error,
    runId,
    run: null,
    steps: [],
    gates: [],
    lastPassedStep: null,
    lastPassGate: null,
    brokenStep: null,
    previousPassedRunId: null,
    replayHash: null,
  });
  try {
    if (!runId || typeof runId !== "string" || runId.trim().length === 0) {
      return base("runId обязателен");
    }
    const run = deps.getRun(runId);
    if (!run) return base(`прогон ${runId} не найден`);

    const steps = deps
      .listRunSteps(run.id)
      .map(toStepEntry)
      .sort((a, b) => a.position - b.position);
    const gates = deps
      .listGateOutcomes(100000)
      .filter((row) => row.runId === run.id)
      .map(toGateEntry)
      .sort((a, b) => a.id - b.id);

    const passedSteps = steps.filter((s) => s.status === "passed");
    const lastPassed = passedSteps.length ? passedSteps[passedSteps.length - 1] : null;
    const passGates = gates.filter((g) => g.verdict === "pass");

    let previousPassedRunId: string | null = null;
    try {
      const siblings = deps.listRuns(run.taskName, 100);
      const earlier = siblings.filter((r) => r.id !== run.id && r.status === "passed");
      earlier.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      previousPassedRunId = earlier[0]?.id ?? null;
    } catch {
      previousPassedRunId = null;
    }

    return {
      schemaVersion: RUN_REPLAY_SCHEMA_VERSION,
      kind: "run-replay",
      generatedAt: new Date().toISOString(),
      available: true,
      runId: run.id,
      run: {
        id: run.id,
        taskName: mask(run.taskName),
        status: run.status,
        startedAt: run.startedAt ?? null,
        finishedAt: run.finishedAt ?? null,
        error: mask(run.error),
      },
      steps,
      gates,
      lastPassedStep: lastPassed ? { position: lastPassed.position, stepName: lastPassed.stepName } : null,
      lastPassGate: passGates.length
        ? {
            id: passGates[passGates.length - 1].id,
            stepName: passGates[passGates.length - 1].stepName,
            verdict: "pass",
          }
        : null,
      brokenStep: findBrokenStep(steps, gates),
      previousPassedRunId,
      replayHash: computeReplayHash(run.id, steps, gates),
    };
  } catch (err) {
    return base(`ошибка сборки replay: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface RunBisectReport {
  schemaVersion: number;
  kind: "run-bisect";
  generatedAt: string;
  available: boolean;
  error?: string;
  runId: string;
  taskName: string | null;
  previousPassedRunId: string | null;
  lastPassedStep: { position: number; stepName: string | null } | null;
  brokenStep: BrokenStep | null;
  replayHash: string | null;
}

/** Bisect: первый сломавшийся шаг/гейт этого прогона + предыдущий прошедший прогон той же задачи. */
export function buildRunBisect(deps: RunReplayDeps, runId: string): RunBisectReport {
  const replay = buildRunReplay(deps, runId);
  return {
    schemaVersion: RUN_REPLAY_SCHEMA_VERSION,
    kind: "run-bisect",
    generatedAt: new Date().toISOString(),
    available: replay.available,
    ...(replay.error ? { error: replay.error } : {}),
    runId,
    taskName: replay.run?.taskName ?? null,
    previousPassedRunId: replay.previousPassedRunId,
    lastPassedStep: replay.lastPassedStep,
    brokenStep: replay.brokenStep,
    replayHash: replay.replayHash,
  };
}

export interface RunRestorePlan {
  schemaVersion: number;
  kind: "run-restore";
  generatedAt: string;
  available: boolean;
  error?: string;
  /** true только когда выполнен реальный откат (`--apply`). */
  applied: boolean;
  runId: string | null;
  repoDir: string;
  checkpoint: CheckpointInfo | null;
  preRestoreCheckpointId: string | null;
  /** Только имена файлов: содержимое (и возможные секреты) никогда не печатается. */
  changedFiles: string[];
  safety: {
    requiresExistingCheckpoint: true;
    preservesForeignChangesVia: "pre-restore checkpoint перед откатом";
    neverPrintsFileContents: true;
  };
}

async function resolveCheckpoint(
  deps: RunRestoreDeps,
  repoDir: string,
  runId: string | null,
  checkpointId: string | null,
): Promise<CheckpointInfo | null> {
  const checkpoints = await deps.listCheckpoints(repoDir);
  if (checkpointId) {
    return checkpoints.find((c) => c.id === checkpointId || c.stashRef === checkpointId) ?? null;
  }
  if (runId) {
    const byRun = checkpoints.find((c) => c.message.includes(runId));
    if (byRun) return byRun;
  }
  return checkpoints[0] ?? null;
}

/**
 * План (и при `apply:true` — выполнение) безопасного отката к checkpoint.
 * Сухой прогон ничего не меняет. При apply: сначала checkpoint текущего
 * дерева (чужие незакоммиченные изменения остаются восстанавливаемыми),
 * затем `resetToCheckpoint` на элемент, который есть в `listCheckpoints`.
 */
export async function planOrExecuteRunRestore(
  deps: RunRestoreDeps,
  query: { repoDir: string; runId?: string | null; checkpointId?: string | null; apply?: boolean },
): Promise<RunRestorePlan> {
  const plan = (partial: Partial<RunRestorePlan> & { available: boolean }): RunRestorePlan => ({
    schemaVersion: RUN_REPLAY_SCHEMA_VERSION,
    kind: "run-restore",
    generatedAt: new Date().toISOString(),
    applied: false,
    runId: query.runId ?? null,
    repoDir: query.repoDir,
    checkpoint: null,
    preRestoreCheckpointId: null,
    changedFiles: [],
    safety: {
      requiresExistingCheckpoint: true,
      preservesForeignChangesVia: "pre-restore checkpoint перед откатом",
      neverPrintsFileContents: true,
    },
    ...partial,
  });
  try {
    if (!query.repoDir || typeof query.repoDir !== "string" || query.repoDir.trim().length === 0) {
      return plan({ available: false, error: "--repo обязателен" });
    }
    const checkpoint = await resolveCheckpoint(deps, query.repoDir, query.runId ?? null, query.checkpointId ?? null);
    if (!checkpoint) {
      return plan({
        available: false,
        error: query.checkpointId
          ? `checkpoint ${query.checkpointId} не найден в списке checkpoint`
          : "нет checkpoint для восстановления (сначала нужен запуск с auto-checkpoint)",
      });
    }

    const changedFiles = await deps.listChangedFiles(query.repoDir, checkpoint.id).catch(() => [] as string[]);

    if (!query.apply) {
      return plan({ available: true, checkpoint, changedFiles });
    }

    // Сохраняем текущее дерево: «чужие» изменения не затираются безвозвратно.
    const pre = await deps.createCheckpoint({
      repoDir: query.repoDir,
      label: `pre-restore${query.runId ? ` ${query.runId}` : ""}`,
      runId: query.runId ?? undefined,
    });
    const preRestoreCheckpointId = pre.ok ? pre.checkpoint.id : null;

    // Цель обязана по-прежнему существовать в списке checkpoint.
    const stillThere = await resolveCheckpoint(deps, query.repoDir, query.runId ?? null, checkpoint.id);
    if (!stillThere) {
      return plan({
        available: false,
        checkpoint,
        changedFiles,
        preRestoreCheckpointId,
        error: "checkpoint исчез из списка перед откатом; откат отменён",
      });
    }

    const reset = await deps.resetToCheckpoint(query.repoDir, checkpoint.id);
    if (!reset.ok) {
      return plan({
        available: false,
        checkpoint,
        changedFiles,
        preRestoreCheckpointId,
        error: reset.error ?? "git reset failed",
      });
    }
    return plan({ available: true, applied: true, checkpoint, changedFiles, preRestoreCheckpointId });
  } catch (err) {
    return plan({
      available: false,
      error: `ошибка restore: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export function formatRunReplayHuman(report: RunReplayReport): string {
  const lines: string[] = ["# Replay прогона", ""];
  lines.push(`- runId: ${report.runId}`);
  if (report.error) lines.push(`- error: ${mask(report.error) ?? "ошибка"}`);
  if (!report.available || !report.run) return lines.join("\n");
  lines.push(`- задача: ${report.run.taskName ?? "-"}`);
  lines.push(`- статус: ${report.run.status}`);
  lines.push(`- replayHash: ${report.replayHash ?? "-"}`);
  lines.push("");
  lines.push("## Шаги");
  if (report.steps.length === 0) lines.push("- (шагов в журнале нет)");
  for (const s of report.steps) {
    lines.push(
      `- #${s.position} ${s.stepName ?? "-"} — ${s.status}, попытка ${s.attempt}${s.durationMs !== null ? `, ${s.durationMs} мс` : ""}${s.error ? `, ошибка: ${s.error}` : ""}`,
    );
  }
  lines.push("");
  lines.push("## Гейты");
  if (report.gates.length === 0) lines.push("- (гейтов в журнале нет)");
  for (const g of report.gates) {
    lines.push(`- гейт #${g.id} ${g.stepName ?? "-"} — ${g.verdict} (${g.gateType ?? "-"})`);
  }
  lines.push("");
  lines.push(
    `- последний прошедший шаг: ${report.lastPassedStep ? `#${report.lastPassedStep.position} ${report.lastPassedStep.stepName ?? "-"}` : "-"}`,
  );
  lines.push(`- первый сломавшийся шаг: ${report.brokenStep ? report.brokenStep.evidence : "нет (прогон не сломан)"}`);
  lines.push(`- предыдущий прошедший прогон задачи: ${report.previousPassedRunId ?? "-"}`);
  return lines.join("\n");
}

export function formatRunBisectHuman(report: RunBisectReport): string {
  const lines: string[] = ["# Bisect прогона", ""];
  lines.push(`- runId: ${report.runId}`);
  if (report.error) lines.push(`- error: ${mask(report.error) ?? "ошибка"}`);
  if (!report.available) return lines.join("\n");
  lines.push(`- задача: ${report.taskName ?? "-"}`);
  lines.push(`- предыдущий прошедший прогон: ${report.previousPassedRunId ?? "-"}`);
  lines.push(
    `- последний прошедший шаг: ${report.lastPassedStep ? `#${report.lastPassedStep.position} ${report.lastPassedStep.stepName ?? "-"}` : "-"}`,
  );
  lines.push(
    `- шаг, сломавший прогон: ${report.brokenStep ? report.brokenStep.evidence : "не найден (в этом прогоне поломки нет)"}`,
  );
  lines.push(`- replayHash: ${report.replayHash ?? "-"}`);
  return lines.join("\n");
}

export function formatRunRestoreHuman(plan: RunRestorePlan): string {
  const lines: string[] = ["# Restore (откат к checkpoint)", ""];
  lines.push(`- repo: ${plan.repoDir}`);
  lines.push(`- применён: ${plan.applied ? "да" : "нет (сухой план; нужен --apply)"}`);
  if (plan.error) lines.push(`- error: ${mask(plan.error) ?? "ошибка"}`);
  if (plan.checkpoint) {
    lines.push(`- checkpoint: ${plan.checkpoint.id} (${plan.checkpoint.stashRef}, ${plan.checkpoint.createdAt})`);
    lines.push(`- сообщение: ${mask(plan.checkpoint.message) ?? "-"}`);
  }
  lines.push(`- pre-restore checkpoint текущего дерева: ${plan.preRestoreCheckpointId ?? "-"}`);
  lines.push(
    `- изменённые файлы (только имена, ${plan.changedFiles.length}): ${plan.changedFiles.slice(0, 20).join(", ") || "-"}`,
  );
  lines.push("- безопасность: текущее дерево сначала сохраняется в checkpoint; содержимое файлов не печатается.");
  return lines.join("\n");
}
