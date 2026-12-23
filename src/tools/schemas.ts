import { z } from "zod";
import { RUNNER_KINDS } from "../core/runner.js";
import { LOCAL_TASK_CLASSES } from "../core/model-profile.js";
import { validateModelReference } from "../core/task-name.js";
import { t } from "../i18n.js";
import { HARNESS_VALUES } from "../invokers/agent-invoker.js";
const FEEDBACK_LIMITS = { description: 4000, logs: 8000, contactEmail: 254, taskName: 200 } as const;
/** ST-ART-1: декларативное ожидание артефакта, привязанное к запуску. */
export const artifactExpectationsSchema = z.array(
  z.object({
    path: z.string().min(1),
    format: z.enum(["json", "text"]).optional(),
    stampField: z.string().min(1).optional(),
    periodField: z.string().min(1).optional(),
    allowUnchangedHash: z.boolean().optional(),
  }),
);

/**
 * PROD-7: Gate Spec 2.0 — структурированная проверка результата поверх
 * qualityGate/artifacts/answerExpect. semantic — только advisory-сигнал:
 * записывается отдельно и никогда не перебивает объективный гейт.
 */
export const gateSpecSchema = z
  .object({
    shell: z.string().optional().describe("Shell command (same as qualityGate)."),
    artifacts: artifactExpectationsSchema.optional(),
    assertions: z
      .object({
        answerContains: z.array(z.string()).optional(),
        answerNotContains: z.array(z.string()).optional(),
        filesExist: z.array(z.string()).optional(),
        filesMissing: z.array(z.string()).optional(),
      })
      .strict()
      .optional(),
    semantic: z
      .object({
        rubric: z.string().min(1),
        expectContains: z.array(z.string()).optional(),
      })
      .strict()
      .describe("Advisory-only semantic rubric. Never overrides the objective gate."),
    writeScope: z.array(z.string()).optional(),
  })
  .strict();

/** Per-workspace overrides for matrix clones (Sprint 17). */
export const matrixOverrideSchema = z.object({
  prompt: z.string().optional(),
  model: z.string().optional(),
  qualityGate: z.string().optional(),
  beforeScript: z.string().optional(),
  afterScript: z.string().optional(),
});

/** Matrix (fan-out) configuration. */
export const matrixSchema = z.object({
  workspaceIds: z.array(z.string()).describe("Workspace ids to fan out to. Cannot be combined with workspaceId."),
  strategy: z
    .enum(["parallel", "sequential"])
    .optional()
    .describe(
      "parallel (default) starts all clones at once; sequential starts the next clone only after the previous one finishes.",
    ),
  failureMode: z
    .enum(["continue", "stop"])
    .optional()
    .describe("continue (default) keeps running the remaining clones after a failure; stop aborts the rest."),
  aggregation: z
    .enum(["summary", "per-task"])
    .optional()
    .describe("summary (default) writes one aggregate record for the parent; per-task keeps per-clone records."),
  createAggregator: z
    .boolean()
    .optional()
    .describe("Also create the <parent>-matrix-complete task depending on every clone."),
  concurrency: z
    .number()
    .optional()
    .describe(
      "Maximum number of clones running at the same time (>= 1). Ignored for sequential (always 1) and capped by the global maxConcurrent setting.",
    ),
  overrides: z
    .record(z.string(), matrixOverrideSchema)
    .optional()
    .describe("Per-workspace overrides keyed by workspace id. Keys must be present in workspaceIds."),
});

/** W-3: guard-условия задачи. */
export const guardsSchema = z
  .object({
    command: z
      .string()
      .max(4000)
      .optional()
      .describe("Shell command evaluated before the run. Exit 0 runs the task; any other code skips it."),
    timeoutSeconds: z
      .number()
      .int()
      .min(1)
      .max(3600)
      .optional()
      .describe("Shell guard timeout in seconds (default 60)."),
    semantic: z
      .object({
        filesExist: z.array(z.string()).max(200).optional().describe("Paths that must exist."),
        filesMissing: z.array(z.string()).max(200).optional().describe("Paths that must not exist."),
        branch: z.string().max(200).optional().describe("Glob for the current git branch, e.g. feature/*."),
        changedPaths: z
          .array(z.string())
          .max(200)
          .optional()
          .describe("Globs of changed paths; at least one must match."),
        changedSince: z.string().max(100).optional().describe("Git ref to diff against (default HEAD~1)."),
      })
      .optional()
      .describe("Semantic pre-run checks inside the working directory."),
  })
  .describe("W-3: guard conditions. If a check fails, the run is skipped before opencode starts.");

/**
 * QA-P2.1: маска glob не может быть пустой или содержать пробелы.
 * Пробел в `** /*.md` молча сужает совпадение до файлов с пробелом в имени.
 */
const globMaskSchema = z
  .string()
  .min(1)
  .refine((mask) => !/\s/.test(mask), {
    message: "Glob mask must be non-empty and contain no whitespace.",
  });

/**
 * QA-P2.1: единая проверка диапазонов для MCP и RPC.
 * Zod-схемы защищают только MCP-путь; RPC (create_task/update_task) принимает
 * сырой JSON и вызывает эту функцию явно, до normalizePriority(), который
 * молча обрезает priority до 0..10.
 * Возвращает текст ошибки или null.
 */
export function validateTaskInputRanges(input: {
  prompt?: string;
  timeoutSeconds?: number;
  priority?: number;
  retryCount?: number;
  retryDelay?: number;
  watchPath?: string;
  triggerType?: string;
  watchGlobs?: string[];
  watchIgnore?: string[];
  gitPaths?: string[];
  gitIgnore?: string[];
}): string | null {
  if (input.prompt !== undefined && !input.prompt.trim()) {
    return "prompt must be a non-empty string.";
  }
  if (input.timeoutSeconds !== undefined && (!Number.isInteger(input.timeoutSeconds) || input.timeoutSeconds <= 0)) {
    return "timeoutSeconds must be a positive integer.";
  }
  if (
    input.priority !== undefined &&
    (!Number.isInteger(input.priority) || input.priority < 0 || input.priority > 10)
  ) {
    return "priority must be an integer between 0 and 10.";
  }
  if (input.retryCount !== undefined && (!Number.isInteger(input.retryCount) || input.retryCount < 0)) {
    return "retryCount must be a non-negative integer.";
  }
  if (input.retryDelay !== undefined && (!Number.isInteger(input.retryDelay) || input.retryDelay < 0)) {
    return "retryDelay must be a non-negative integer.";
  }
  const globFields: [string, string[] | undefined][] = [
    ["watchGlobs", input.watchGlobs],
    ["watchIgnore", input.watchIgnore],
    ["gitPaths", input.gitPaths],
    ["gitIgnore", input.gitIgnore],
  ];
  for (const [field, masks] of globFields) {
    if (!Array.isArray(masks)) continue;
    for (const mask of masks) {
      if (typeof mask !== "string" || !mask.trim() || /\s/.test(mask)) {
        return `${field} masks must be non-empty strings without whitespace.`;
      }
    }
  }
  if (input.triggerType === "file" && input.watchPath !== undefined && !input.watchPath.trim()) {
    return "watchPath must be a non-empty path when triggerType is file.";
  }
  return null;
}

/**
 * EX-1.1: выбор транспорта исполнения.
 *
 * ST-118.1: fail-closed для явного docker/ssh. Поле runner не задано,
 * kind:"local" или optOut:true означают local; явный docker без image и
 * явный ssh без host отклоняются с RUNNER_UNAVAILABLE (тихого фолбэка
 * на local больше нет).
 */
export const runnerTaskSchema = z.object({
  kind: z
    .enum(RUNNER_KINDS)
    .optional()
    .describe(
      "local (default) | docker | ssh. Explicit docker/ssh without required image/host or with a missing binary fails with RUNNER_UNAVAILABLE; only absent config, kind:local or optOut:true runs locally. ST-108.1: an explicit docker/ssh (or optOut:true) requires model or autoSelectModel:true.",
    ),
  image: z
    .string()
    .optional()
    .describe(
      "Docker image; required for an explicit docker runner (RUNNER_UNAVAILABLE otherwise; never falls back to local).",
    ),
  host: z
    .string()
    .optional()
    .describe(
      "SSH host; required for an explicit ssh runner (RUNNER_UNAVAILABLE otherwise; never falls back to local).",
    ),
  user: z.string().optional().describe("SSH user (optional)."),
  optOut: z
    .boolean()
    .optional()
    .describe("Explicit opt-out: run locally instead of the requested docker/ssh transport."),
});

/** Zod-схема аргументов schedule_task */
export const scheduleTaskSchema = z
  .object({
    name: z
      .string()
      .describe(
        "Unique task name (the plugin prefix is applied automatically). Allowed: letters (including Cyrillic), digits, space, dot, underscore and ASCII hyphen '-'. Do NOT use the em dash '—' or round brackets '()': validation rejects them and the original title will be lost. Use ASCII '-' and plain words instead, e.g. 'QA-A2 - Full plugin typing epic'.",
      ),
    schedule: z
      .string()
      .optional()
      .describe(
        "Cron expression (5 fields: minute hour day-of-month month day-of-week). Required for triggerType=cron; ignored for file/mcp-event. Supports ranges, lists, */N steps, month/weekday names, @every 15m|2h|1d, L (last day of month) and FRI#3 (third Friday). Expressions schtasks cannot express are checked every minute inside the wrapper.",
      ),
    runAt: z
      .string()
      .optional()
      .describe(
        "Absolute one-shot start time in ISO-8601 (e.g. 2026-12-01T09:00:00Z). Requires triggerType=once; mutually exclusive with delaySeconds (runAt wins).",
      ),
    delaySeconds: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("One-shot delay in seconds from now. Requires triggerType=once. Convenient alternative to runAt."),
    session: z
      .enum(["new", "reuse", "last"])
      .optional()
      .describe(
        "OpenCode session mode for the task: new (default, fresh session per run), reuse (keep a persistent session stored on the task — sessionId is auto-generated), last (continue the latest session via --continue).",
      ),
    sessionMaxRuns: z
      .number()
      .int()
      .min(0)
      .max(10000)
      .optional()
      .describe(
        "Only for session=reuse: how many runs the reused session survives before it is deleted and a fresh one is created. Unset/0 — no limit.",
      ),
    timezone: z
      .string()
      .optional()
      .describe(
        "IANA timezone of the schedule, e.g. Europe/Moscow. Defaults to the system timezone. A zone different from the system one is evaluated by the wrapper (poll mode).",
      ),
    notBefore: z
      .string()
      .optional()
      .describe(
        "Launch window start in HH:MM (24h). Together with notAfter: a run outside the window is postponed to the next window opening, not skipped.",
      ),
    notAfter: z
      .string()
      .optional()
      .describe("Launch window end in HH:MM (24h). May be earlier than notBefore (window crosses midnight)."),
    prompt: z
      .string()
      .min(1, "prompt must be a non-empty string.")
      .refine((value) => value.trim().length > 0, "prompt must be a non-empty string.")
      .describe("Prompt passed to the agent on every run."),
    /**
     * PL-119: файлы, которые задача создаст при выполнении (например,
     * `src/core/environment.ts`, `locales/tr.json`). Их SCOPE-пути освобождаются
     * от pre-flight проверки существования. Без параметра поведение прежнее.
     */
    filesCreate: z
      .array(z.string())
      .optional()
      .describe(
        "Files the task will create during the run (e.g. src/core/environment.ts, locales/tr.json). These SCOPE paths skip the pre-flight existence check; omit to require all SCOPE paths to exist.",
      ),
    /**
     * ST-ART-1: декларативные ожидания артефактов. После quality gate обёртка
     * проверяет, что файл создан в этом запуске и содержит его run ID.
     */
    artifacts: artifactExpectationsSchema
      .optional()
      .describe("Artifacts to verify after qualityGate: fresh files stamped with this run ID."),
    timeoutSeconds: z.number().int().positive().optional().describe("Run timeout in seconds (default 3600)."),
    model: z
      .string()
      .optional()
      .refine((value) => validateModelReference(value) === null, {
        message:
          'Модель должна быть в формате "provider/model" (например, opencode/hy4-flash-free, anthropic/claude-3-5-sonnet, openai/gpt-4o). Модель без префикса провайдера отклоняется; доступные модели: `opencode models`.',
      })
      .describe(
        "LLM model in OpenCode format provider/model, e.g. opencode/hy4-flash-free or anthropic/claude-3-5-sonnet. A model without a provider/ prefix is rejected. Empty value uses the OpenCode default model — except with an explicit docker/ssh/optOut runner, where model (or autoSelectModel:true) is required (ST-108.1).",
      ),
    autoSelectModel: z
      .boolean()
      .optional()
      .describe(
        "B-2.1: when true and no explicit model is set, automatically pick the recommended model (free for routine tasks, paid for complex ones). An explicitly provided model is never overridden.",
      ),
    priority: z
      .number()
      .int()
      .min(0)
      .max(10)
      .optional()
      .describe("Task priority 0..10 (10 is the highest). Default 5 (normal)."),
    beforeScript: z
      .string()
      .optional()
      .describe(
        "Pre-flight shell command executed before the run (e.g. git pull). A non-zero exit code cancels the run.",
      ),
    afterScript: z
      .string()
      .optional()
      .describe("Post-flight shell command executed after the run (e.g. git push). Runs even when the task fails."),
    qualityGate: z
      .string()
      .optional()
      .describe(
        "Shell command executed after a successful AI response (e.g. npm test). A non-zero exit code marks the run as a Quality Gate failure.",
      ),
    answerExpect: z
      .array(z.string())
      .optional()
      .describe(
        "ST-63.6: substrings that MUST appear in the agent's answer. If any is missing, the run is recorded as 'partial' even when the qualityGate passed. Prevents meta-answers from being reported as success.",
      ),
    gateSpec: gateSpecSchema
      .optional()
      .describe(
        "PROD-7: structured Gate Spec 2.0 (shell/artifacts/assertions/semantic advisory/writeScope). Projects onto qualityGate/artifacts/answerExpect; explicit legacy fields win for shell. Semantic rubric is advisory only.",
      ),
    dependsOn: z
      .array(z.string())
      .optional()
      .describe("DAG dependencies: tasks that must finish successfully before this task starts."),
    retryCount: z.number().int().nonnegative().optional().describe("How many times to retry a failed run (default 0)."),
    retryDelay: z.number().int().nonnegative().optional().describe("Delay between retries in seconds (default 60)."),
    nextTaskOnSuccess: z.string().optional().describe("Task started after a successful run."),
    nextTaskOnError: z.string().optional().describe("Compensation/rollback task started after a failed run."),
    triggerType: z
      .enum(["cron", "file", "git", "mcp-event", "once"])
      .optional()
      .describe(
        "Trigger type: cron (default), file, git (new commits in the task working directory), mcp-event or once (single run at runAt/delaySeconds).",
      ),
    mcpEvent: z
      .object({
        server: z.string().optional().default(""),
        event: z
          .string()
          .optional()
          .describe("event or eventName (alias); eventName is accepted for emit_event compatibility"),
        eventName: z
          .string()
          .optional()
          .describe("event or eventName (alias); eventName is accepted for emit_event compatibility"),
        filter: z.string().optional(),
      })
      .optional()
      .describe(
        "MCP event trigger: optional server (empty means any source), event (or its alias eventName) and an optional filter (key=value or regex). At least one of event/eventName is required for triggerType=mcp-event.",
      ),
    watchPath: z
      .string()
      .optional()
      .describe('File or directory to watch when triggerType is "file". Can be set here or later via update_task.'),
    watchGlobs: z
      .array(globMaskSchema)
      .optional()
      .describe(
        'Glob masks that limit a file trigger, e.g. ["**/*.md", "src/**"]. Empty means any change under watchPath.',
      ),
    watchIgnore: z
      .array(globMaskSchema)
      .optional()
      .describe(
        'Glob masks excluded from a file trigger, e.g. ["node_modules/**", "*.log"]. Supports leading ! to re-include.',
      ),
    gitBranch: z
      .string()
      .optional()
      .describe(
        "Only for triggerType=git: branch name or glob (main, release/*, comma-separated). Empty means any branch.",
      ),
    gitPaths: z
      .array(globMaskSchema)
      .optional()
      .describe(
        "Only for triggerType=git: glob masks of changed files that must match to start the task (git diff --name-only).",
      ),
    gitIgnore: z
      .array(globMaskSchema)
      .optional()
      .describe("Only for triggerType=git: glob masks of changed files to ignore."),
    gitPollSeconds: z
      .number()
      .int()
      .min(5)
      .optional()
      .describe("Only for triggerType=git: polling interval in seconds (default 60, minimum 5)."),
    activeDays: z
      .array(z.number().int().min(0).max(6))
      .optional()
      .describe(
        "Allowed weekdays 0=Sunday..6=Saturday for cron and event triggers. Empty or all seven means every day.",
      ),
    windowPolicy: z
      .enum(["skip", "postpone", "run"])
      .optional()
      .describe(
        "Behaviour outside the launch window / active days: postpone (default, wait for the next opening), skip or run anyway.",
      ),
    workingDirectory: z
      .string()
      .optional()
      .describe(
        "Working directory of the task. Defaults to the current project folder so opencode run picks up the project's opencode.json with MCP servers.",
      ),
    workspaceId: z
      .string()
      .optional()
      .describe("Multi-repo workspace binding. When set, cwd = workspace path and workingDirectory is ignored."),
    allowedTools: z
      .array(z.string())
      .optional()
      .describe(
        "Role-scoped tool allow-list, enforced through OPENCODE_CONFIG_CONTENT. A non-empty list also allows actions that the default policy denies (for example shell). An empty array is rejected.",
      ),
    deniedTools: z
      .array(z.string())
      .optional()
      .describe(
        "Role-scoped tool deny-list (takes precedence over allowedTools and over the default policy). Enforced through OPENCODE_CONFIG_CONTENT.",
      ),
    taskClass: z
      .enum(LOCAL_TASK_CLASSES)
      .optional()
      .describe(
        "TI-1: explicit task class (triage|summary|read-only|patch|build). Overrides inference from allowedTools in dry-run, preflight and tool policy. An explicit class is never capped (QA-HYB-15); a class the local model profile does not support is refused at preflight (ST-129.10). Omit to infer from allowedTools.",
      ),
    legacyShell: z
      .boolean()
      .optional()
      .describe(
        "Transitional flag (release 1.6): under the hybrid policy, re-enable shell for this task. Prefer listing shell in allowedTools. Ignored by secure/legacy policy.",
      ),
    runWhenLoggedOff: z
      .boolean()
      .optional()
      .describe(
        "Windows only: run the task even when no user is logged on (/ru SYSTEM). The task runs in session 0 without the user's profile, mapped drives or saved credentials, so tasks that need the user's environment may fail. Creating such a task usually requires an elevated shell. Default false: interactive only — the task runs only while the user is logged on.",
      ),
    worktree: z
      .boolean()
      .optional()
      .describe(
        "W-1: run each tick in a one-off git worktree created from HEAD of workingDirectory. Keeps fan-out runs isolated from each other and from the main checkout. Requires a git repository; creation failure fails the run closed. Default false.",
      ),
    mergeBack: z
      .boolean()
      .optional()
      .describe(
        "ST-143.8: after a successful run (exit code 0) in a worktree, merge the worktree branch back into the base branch (ff-only, then merge) and remove branch+worktree. Requires worktree:true. Dirty base/conflicts refuse and keep branch+worktree. Default false.",
      ),
    guards: guardsSchema
      .optional()
      .describe(
        "W-3: pre-run guard conditions. If a semantic check or shell command fails, the run is skipped (no opencode, no side effects). Combined with worktree: checks run inside the fresh worktree.",
      ),
    tokenBudget: z
      .number()
      .int()
      .min(0)
      .max(10_000_000)
      .optional()
      .describe(
        "Economics v2 (E-2): per-run token budget. 0 or omitted = no task limit (fail-open). Exceeded runs are flagged in analytics; stopping is E-2.2.",
      ),
    matrix: matrixSchema
      .optional()
      .describe(
        "Matrix fan-out: the task becomes a template that is expanded into clones, one per workspace. The parent never runs itself. Cannot be combined with workspaceId.",
      ),
    harness: z
      .enum(HARNESS_VALUES)
      .optional()
      .describe(
        "P-3.4: agent invoker for the task. Defaults to opencode CLI; unknown values are not accepted by the schema (import degrades to opencode for compatibility).",
      ),
    runner: runnerTaskSchema
      .optional()
      .describe(
        "EX-1.1: execution transport local|docker|ssh. Absent runner config, kind:local or optOut:true runs locally. ST-118.1: explicit docker without image / ssh without host (or a missing binary) fails closed with RUNNER_UNAVAILABLE — no silent local fallback. ST-108.1: explicit docker/ssh/optOut requires model or autoSelectModel:true (RUNNER_MODEL_REQUIRED otherwise).",
      ),
  })
  .superRefine((value, ctx) => {
    const trigger = value.triggerType ?? "cron";
    if (trigger === "cron" && !value.schedule?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["schedule"],
        message: t("tool.error.cronSchedule"),
      });
    }
    if (trigger === "once" && !value.runAt && value.delaySeconds === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["runAt"],
        message: t("tool.error.onceSchedule"),
      });
    }
    if (trigger === "once" && value.matrix) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["matrix"],
        message: t("tool.error.onceMatrixSchema"),
      });
    }
    if (trigger !== "once" && (value.runAt || value.delaySeconds !== undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["runAt"],
        message: t("tool.error.onceFields"),
      });
    }
    // QA-P2.1: явная пустая строка watchPath при file-триггере бессмысленна.
    if (trigger === "file" && value.watchPath !== undefined && !value.watchPath.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["watchPath"],
        message: "watchPath must be a non-empty path when triggerType is file.",
      });
    }
  });

export const listTasksSchema = z.object({});

/** PL-43: структурированный ответ list_tasks для Code Mode (V2). */
export const listTasksOutputSchema = z.object({
  success: z.boolean(),
  message: z.string(),
  tasks: z.array(z.unknown()),
  osAvailable: z.boolean(),
  osError: z.string().optional(),
});

/**
 * ST-65.8: V2/Code Mode отвергает структурированный результат, если у
 * инструмента не объявлена output-схема. `schedule_task` отказывал уже после
 * создания задачи — на error-пути `wrapExecute` (например, сбой
 * `refreshTriggers`) — из-за чего клиент делал retry и получал дубль.
 *
 * Схема намеренно разрешительная: описывает и успешный payload, и error-ветку
 * (включая shutdown-поля из wrapExecute). `content` для V1 не меняется.
 */
export const scheduleTaskOutputSchema = z
  .object({
    success: z.boolean(),
    message: z.string().optional(),
    error: z.string().optional(),
    paused: z.boolean().optional(),
    nextRun: z.string().nullable().optional(),
    runWhenLoggedOff: z.boolean().optional(),
    warnings: z.array(z.string()).optional(),
    installationWarning: z.unknown().optional(),
    model: z.string().nullable().optional(),
    autoSelected: z.boolean().optional(),
    osStub: z.unknown().optional(),
    task: z.unknown().optional(),
    // PL-43 shutdown-payload из wrapExecute.
    code: z.string().optional(),
    hint: z.string().optional(),
    retryable: z.boolean().optional(),
    shutdownState: z.unknown().optional(),
  })
  .passthrough();

export const deleteTaskSchema = z
  .object({
    // D02 (IM-2): одно имя или пакет имён. Пакет удаляется с частичным успехом.
    name: z.string().optional().describe("Task name to delete (single form)."),
    names: z.array(z.string()).optional().describe("Batch of task names to delete (D02). Results are aggregated."),
  })
  .refine((args) => Boolean(args.name || (args.names && args.names.length > 0)), {
    message: "Pass name or names.",
  });

export const runTaskNowSchema = z.object({
  name: z
    .string()
    .describe(
      "Task name to run immediately. While the plugin unloads the tool returns a structured PLUGIN_SHUTTING_DOWN error (message + retry hint).",
    ),
});

export const updateTaskSchema = z
  .object({
    name: z.string().describe("Name of the task to update."),
    /** ST-ART-1: пустой массив явно снимает проверку артефактов. */
    artifacts: artifactExpectationsSchema.optional(),
    schedule: z.string().optional().describe("New cron expression. Keeps the current value when omitted."),
    runAt: z
      .string()
      .optional()
      .describe("New one-shot time in ISO-8601. Requires triggerType=once. Empty string clears it."),
    delaySeconds: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("New one-shot delay in seconds from now. Requires triggerType=once."),
    session: z
      .enum(["new", "reuse", "last"])
      .optional()
      .describe(
        "OpenCode session mode for the task: new (fresh session per run), reuse (keep a persistent session stored on the task — sessionId is auto-generated), last (continue the latest session via --continue).",
      ),
    sessionMaxRuns: z
      .number()
      .int()
      .min(0)
      .max(10000)
      .optional()
      .describe(
        "Only for session=reuse: how many runs the reused session survives before it is deleted and a fresh one is created. Unset/0 — no limit.",
      ),
    timezone: z.string().optional().describe("New IANA timezone. Empty string clears it (system timezone)."),
    notBefore: z.string().optional().describe("New launch window start HH:MM. Empty string clears the window."),
    notAfter: z.string().optional().describe("New launch window end HH:MM. Empty string clears the window."),
    activeDays: z
      .array(z.number().int().min(0).max(6))
      .optional()
      .describe("New allowed weekdays 0=Sunday..6=Saturday. Empty array clears the restriction."),
    windowPolicy: z
      .enum(["skip", "postpone", "run"])
      .optional()
      .describe("New behaviour outside the window: postpone (default), skip or run."),
    runWhenLoggedOff: z
      .boolean()
      .optional()
      .describe(
        "Windows only: true runs the task without a logged-on user (/ru SYSTEM, session 0 without the user profile, mapped drives or saved credentials; usually requires an elevated shell). false/omitted keeps the task interactive-only.",
      ),
    watchGlobs: z
      .array(globMaskSchema)
      .optional()
      .describe("New glob masks for a file trigger. Empty array clears them."),
    watchIgnore: z
      .array(globMaskSchema)
      .optional()
      .describe("New ignore masks for a file trigger. Empty array clears them."),
    gitBranch: z.string().optional().describe("New git branch filter (glob, comma-separated). Empty string clears it."),
    gitPaths: z
      .array(globMaskSchema)
      .optional()
      .describe("New changed-file masks for a git trigger. Empty array clears them."),
    gitIgnore: z
      .array(globMaskSchema)
      .optional()
      .describe("New ignored changed-file masks for a git trigger. Empty array clears them."),
    gitPollSeconds: z.number().int().min(5).optional().describe("New git polling interval in seconds."),
    prompt: z
      .string()
      .refine((value) => value.trim().length > 0, "prompt must be a non-empty string.")
      .optional()
      .describe("New prompt. Keeps the current value when omitted."),
    timeoutSeconds: z.number().int().positive().optional().describe("New run timeout in seconds."),
    model: z
      .string()
      .optional()
      .refine((value) => validateModelReference(value) === null, {
        message:
          'Модель должна быть в формате "provider/model" (например, opencode/hy4-flash-free, anthropic/claude-3-5-sonnet, openai/gpt-4o). Модель без префикса провайдера отклоняется; доступные модели: `opencode models`.',
      })
      .describe(
        "New model in OpenCode format provider/model (e.g. opencode/hy4-flash-free). Empty string clears it (default model).",
      ),
    autoSelectModel: z
      .boolean()
      .optional()
      .describe(
        "B-2.1: enable or disable automatic model selection when no explicit model is set. false disables, true re-picks the model for the new prompt. An explicitly provided model always wins.",
      ),
    priority: z.number().int().min(0).max(10).optional().describe("New priority 0..10."),
    beforeScript: z.string().optional().describe("New pre-flight command. Empty string clears it."),
    afterScript: z.string().optional().describe("New post-flight command. Empty string clears it."),
    qualityGate: z.string().optional().describe("New Quality Gate command. Empty string clears it."),
    gateSpec: gateSpecSchema
      .nullable()
      .optional()
      .describe(
        "PROD-7: new Gate Spec 2.0. null or {} clears it (derived qualityGate/artifacts/answerExpect are cleared too unless set explicitly in the same update).",
      ),
    answerExpect: z
      .array(z.string())
      .optional()
      .describe("ST-63.6: new expected answer substrings. Empty array clears the content gate."),
    dependsOn: z.array(z.string()).optional().describe("New DAG dependencies. Empty array clears them."),
    retryCount: z.number().int().nonnegative().optional().describe("New retry count."),
    retryDelay: z.number().int().nonnegative().optional().describe("New retry delay in seconds."),
    nextTaskOnSuccess: z.string().optional().describe("New success-chain task. Empty string clears it."),
    nextTaskOnError: z.string().optional().describe("New error-chain task. Empty string clears it."),
    triggerType: z.enum(["cron", "file", "git", "mcp-event", "once"]).optional().describe("New trigger type."),
    mcpEvent: z
      .object({
        server: z.string().optional().default(""),
        event: z
          .string()
          .optional()
          .describe("event or eventName (alias); eventName is accepted for emit_event compatibility"),
        eventName: z
          .string()
          .optional()
          .describe("event or eventName (alias); eventName is accepted for emit_event compatibility"),
        filter: z.string().optional(),
      })
      .optional()
      .describe(
        "New MCP event trigger: optional server (empty means any source) and event (or its alias eventName); at least one of them is required for triggerType=mcp-event.",
      ),
    watchPath: z.string().optional().describe("New file-trigger path. Empty string clears it."),
    workingDirectory: z.string().optional().describe("New working directory. Empty string clears it."),
    workspaceId: z.string().optional().describe("New workspace binding. Empty string clears it."),
    allowedTools: z.array(z.string()).optional().describe("New tool allow-list. Empty array clears it."),
    taskClass: z
      .enum(LOCAL_TASK_CLASSES)
      .optional()
      .describe(
        "TI-1: new explicit task class (triage|summary|read-only|patch|build). Keeps the current class when omitted; an explicit class is never capped (QA-HYB-15).",
      ),
    deniedTools: z.array(z.string()).optional().describe("New tool deny-list. Empty array clears it."),
    legacyShell: z
      .boolean()
      .optional()
      .describe("Transitional flag (release 1.6): re-enable shell under the hybrid policy for this task."),
    worktree: z
      .boolean()
      .optional()
      .describe("W-1: run each tick in a one-off git worktree created from HEAD of workingDirectory. Default false."),
    mergeBack: z
      .boolean()
      .optional()
      .describe("ST-143.8: merge the worktree branch back after a successful run. Requires worktree. Default false."),
    guards: guardsSchema.optional().describe("W-3: pre-run guard conditions; a failed check skips the run."),
    tokenBudget: z
      .number()
      .int()
      .min(0)
      .max(10_000_000)
      .optional()
      .describe(
        "Economics v2 (E-2): per-run token budget. 0 or omitted = no task limit (fail-open). Pass 0 to clear a previous limit.",
      ),
    matrix: matrixSchema
      .nullable()
      .optional()
      .describe("New matrix configuration. Pass null to turn the matrix off (clones and aggregator are removed)."),
    harness: z
      .enum(HARNESS_VALUES)
      .optional()
      .describe("P-3.4: agent invoker for the task; omitted keeps the current harness."),
    runner: runnerTaskSchema
      .nullable()
      .optional()
      .describe(
        "EX-1.1: new runner config; null clears it and returns to local. ST-118.1: explicit docker without image / ssh without host (or a missing binary) fails closed with RUNNER_UNAVAILABLE. ST-108.1: an explicit docker/ssh/optOut runner requires model or autoSelectModel:true (RUNNER_MODEL_REQUIRED otherwise).",
      ),
  })
  .superRefine((value, ctx) => {
    if (
      value.triggerType !== undefined &&
      value.triggerType !== "once" &&
      (value.runAt || value.delaySeconds !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["runAt"],
        message: t("tool.error.onceFields"),
      });
    }
    if (value.triggerType === "once" && value.matrix) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["matrix"],
        message: t("tool.error.onceMatrixUpdate"),
      });
    }
    // QA-P2.1: пустой watchPath допустим только для очистки не-file триггера.
    if (value.triggerType === "file" && value.watchPath !== undefined && !value.watchPath.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["watchPath"],
        message: "watchPath must be a non-empty path when triggerType is file.",
      });
    }
  });

/**
 * T-2: «толстые» поля живут в full-схемах `schedule_advanced`/`update_advanced`.
 * Дешёвый профиль получает те же checking-правила, но без matrix/DAG/retry/
 * триггерных блоков — экономия ~4.5k токенов на запрос. Цепочки
 * nextTaskOnSuccess/nextTaskOnError — плоские строки, поэтому доступны в core.
 */
const ADVANCED_SCHEMA_KEYS = [
  "matrix",
  "guards",
  // PROD-7: вложенная Gate Spec 2.0 (~900 токенов на инструмент) живёт только
  // в advanced; core сохраняет дешёвые qualityGate/artifacts/answerExpect.
  "gateSpec",
  "dependsOn",
  "retryCount",
  "retryDelay",
  // QA-PORT-4: mcpEvent нужен в core — иначе event-driven задачи нельзя создать.
  "watchGlobs",
  "watchIgnore",
  "gitPaths",
  "gitIgnore",
  "gitPollSeconds",
  "activeDays",
  "windowPolicy",
  "runWhenLoggedOff",
  "sessionMaxRuns",
  "workspaceId",
] as const;

/**
 * Деталь 3.11: краткие описания полей для дефолтного `core`-профиля.
 * Возможности и валидация не меняются — полные подсказки остаются в
 * `schedule_advanced`/`update_advanced`. Цель — снизить цену схемы на каждый
 * запрос главного агента, не теряя качество управления задачами.
 */
const CORE_FIELD_DESCRIPTIONS: Record<string, string> = {
  name: "Task name (unique). Letters/digits/space/./_/- only; no em dash or ().",
  schedule: "5-field cron. Required for triggerType=cron.",
  runAt: "One-shot ISO-8601 start time (triggerType=once).",
  delaySeconds: "One-shot delay in seconds from now (triggerType=once).",
  session: "new | reuse | last (default new).",
  timezone: "IANA zone, e.g. Europe/Moscow. Default: system.",
  notBefore: "Launch window start HH:MM; outside runs are postponed.",
  notAfter: "Launch window end HH:MM; may cross midnight.",
  prompt: "Prompt passed to the agent on every run.",
  filesCreate: "Files the task will create; these SCOPE paths skip the existence check.",
  timeoutSeconds: "Run timeout in seconds (default 3600).",
  model:
    "provider/model, e.g. opencode/hy4-flash-free. Empty = OpenCode default, except explicit docker/ssh/optOut runner where model or autoSelectModel:true is required (ST-108.1).",
  autoSelectModel: "true: auto-pick a model when none is set. Explicit model always wins.",
  priority: "0..10 (10 highest). Default 5.",
  beforeScript: "Shell command before the run; non-zero exit cancels it.",
  afterScript: "Shell command after the run; runs even on failure.",
  qualityGate: "Shell command after success; non-zero exit = gate failure.",
  workingDirectory: "Task working directory.",
  workdir: "Alias of workingDirectory.",
  worktree: "Run in an isolated git worktree.",
  mergeBack: "Merge the worktree branch back after a successful run.",
  tokenBudget: "Maximum tokens per run.",
  harness:
    "Agent invoker: opencode (default) | dsh-headless | acp | cursor-cli | claude-code (ST-131.1) | codex (ST-133.2) | gemini (ST-122.4).",
  runner:
    "Execution transport: {kind: local|docker|ssh, image?, host?, user?, optOut?}; absent config/kind:local/optOut:true = local; explicit docker without image or ssh without host fails with RUNNER_UNAVAILABLE (no local fallback). Explicit docker/ssh/optOut requires model or autoSelectModel:true (ST-108.1).",
  allowedTools: "Tools the agent may use.",
  deniedTools: "Tools the agent must not use.",
  triggerType: "cron | once | file | mcp-event | git (default cron).",
  mcpEvent: "MCP-event trigger {event|eventName, server?, filter?}; fire it with emit_event.",
  watchPath: "Path to watch for triggerType=file.",
  gitBranch: "Branch to watch for triggerType=git.",
  nextTaskOnSuccess: "Task name to chain after success (flat string); empty string clears it.",
  nextTaskOnError: "Task name to chain after failure (flat string); empty string clears it.",
};

function slimTaskSchema<T extends z.ZodRawShape>(schema: z.ZodObject<T>): z.ZodTypeAny {
  const shape: Record<string, z.ZodTypeAny> = {
    ...(schema.shape as unknown as Record<string, z.ZodTypeAny>),
  };
  for (const key of ADVANCED_SCHEMA_KEYS) {
    delete shape[key];
  }
  for (const [key, description] of Object.entries(CORE_FIELD_DESCRIPTIONS)) {
    if (shape[key]) shape[key] = shape[key].describe(description);
  }
  const slim = z.object(shape);
  const checks = (schema.def as { checks?: Parameters<typeof slim.check> }).checks;
  return checks?.length ? slim.check(...checks) : slim;
}

export const coreScheduleTaskSchema = slimTaskSchema(scheduleTaskSchema);
export const coreUpdateTaskSchema = slimTaskSchema(updateTaskSchema);

export const pauseTaskSchema = z.object({
  name: z.string().describe("Task name to pause."),
  until: z
    .string()
    .optional()
    .describe(
      "Optional ISO date/time to resume automatically (e.g. 2026-12-01T09:00:00Z). The plugin re-enables the task at that moment.",
    ),
});

export const resumeTaskSchema = z.object({
  name: z.string().describe("Task name to resume."),
});

export const getHistorySchema = z
  .object({
    // QA-PORT-11: псевдоним name каноничен для get_task_logs — принимаем и здесь,
    // чтобы get_history({name}) фильтровал, а не молча возвращал всю историю.
    name: z.string().optional().describe("Alias for taskName (case-insensitive)."),
    taskName: z.string().optional().describe("Only return runs of this task (case-insensitive)."),
    status: z
      .enum(["running", "success", "error", "timeout", "partial", "needs-resolution"])
      .optional()
      .describe("Only return runs with this status."),
    // QA-FULL-06: фильтр по причине пропуска (PL-121) без миграции схемы БД.
    skipReason: z
      .string()
      .optional()
      .describe("Only return skipped runs whose reason contains this text (e.g. PL-121)."),
    limit: z.number().optional().describe("Maximum number of records to return (default 20, max 200)."),
    // PROD-5: опциональное поле-подсказка о маршруте. История планировщика
    // не хранит durable runId, поэтому честно возвращаем null, а не выдуманный trace.
    includeRouting: z
      .boolean()
      .optional()
      .describe("Include a routing hint per record (null: history has no durable runId)."),
    offset: z
      .number()
      .int()
      .nonnegative()
      .optional()
      .describe("Skip this many newest records before returning a page (default 0)."),
    compact: z
      .boolean()
      .optional()
      .describe("Trim long error texts to save tokens (default false; full text kept otherwise)."),
  })
  // QA-PORT-11: раньше z.object молча выбрасывал неизвестные ключи, из-за чего
  // get_history({name:"X"}) выглядел как сломанный фильтр. Теперь опечатка в
  // аргументе видна сразу, а не маскируется под «все записи».
  .strict();

export const getTaskLogsSchema = z.object({
  name: z.string().optional().describe("Task name to read logs for (alias: taskName)."),
  taskName: z.string().optional().describe("Alias for name; both spellings are accepted."),
  lines: z.number().optional().describe("Return only the last N log lines (default 200)."),
});

/** BN-7: полный онлайн-бэкап БД планировщика. */
export const backupDbSchema = z.object({
  file: z.string().optional().describe("Destination .db backup file (default: <scheduler db>.backup)."),
});

/** BN-7: восстановление БД из файла с проверкой SHA-256. */
export const restoreDbSchema = z.object({
  file: z.string().min(1).describe("Backup file to restore from."),
  sha256: z
    .string()
    .optional()
    .describe("Expected SHA-256 checksum (sha256=<hex> or raw hex); verified before restore."),
});

export const dryRunSchema = z.object({
  name: z.string().optional().describe("Task name to simulate (pipeline dry run, nothing is executed)."),
  all: z
    .boolean()
    .optional()
    .describe(
      "Explicit opt-in to simulate every task. Without a name or all:true dry_run returns a structured error instead of simulating the whole archive (ST-78.2).",
    ),
});

/** pipeline_validate — проверить опencode.pipeline.yaml (путь или исходник). */
export const pipelineValidateSchema = z.object({
  path: z
    .string()
    .optional()
    .describe("Путь к файлу opencode.pipeline.yaml (относительный резолвится против cwd) или source."),
  source: z.string().optional().describe("Исходное содержимое YAML (альтернатива path)."),
  workingDirectory: z
    .string()
    .optional()
    .describe("База для относительного path (по умолчанию cwd процесса, затем подсказки окружения)."),
  dryRun: z
    .boolean()
    .optional()
    .default(true)
    .describe("Если true — только валидация без применения (по умолчанию true)."),
});

/** pipeline_apply — применить opencode.pipeline.yaml к текущему набору задач. */
export const pipelineApplySchema = z.object({
  path: z
    .string()
    .optional()
    .describe("Путь к файлу opencode.pipeline.yaml (относительный резолвится против cwd) или source."),
  source: z.string().optional().describe("Исходное содержимое YAML (альтернатива path)."),
  workingDirectory: z
    .string()
    .optional()
    .describe("База для относительного path (по умолчанию cwd процесса, затем подсказки окружения)."),
  dryRun: z
    .boolean()
    .optional()
    .default(false)
    .describe("Если true — прогон diff'а без применения изменений (по умолчанию false)."),
});

/** pipeline_export — выгрузить задачи конвейера как opencode.pipeline.yaml. */
export const pipelineExportSchema = z
  .object({
    pipeline: z.string().optional().describe("Имя конвейера (pipelineName)."),
    pipelineName: z.string().optional().describe("Алиас параметра pipeline — имя конвейера."),
  })
  .superRefine((value, ctx) => {
    // QA-P3.2: разные имена в двух полях — ошибка, а не молчаливый приоритет pipeline.
    const explicit = value.pipeline?.trim();
    const alias = value.pipelineName?.trim();
    if (explicit && alias && explicit.toLowerCase() !== alias.toLowerCase()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pipelineName"],
        message: "Конфликт параметров: pipeline и pipelineName задают разные имена конвейера.",
      });
    }
  });

export const manageWorkspacesSchema = z.object({
  action: z.enum(["list", "add", "update", "delete"]).describe("Workspace operation to perform."),
  id: z.string().optional().describe("Workspace id (update/delete)."),
  name: z.string().optional().describe("Workspace display name (add/update)."),
  path: z.string().optional().describe("Absolute workspace path (add/update)."),
  color: z.string().optional().describe("Marker color, e.g. #4f8cff (add/update)."),
  env: z
    .record(z.string(), z.string())
    .nullable()
    .optional()
    .describe(
      "Workspace environment variables (key → value). Override envFile values; secrets are masked in logs (add/update).",
    ),
  envFile: z.string().nullable().optional().describe("Path to the workspace .env file (add/update, null clears it)."),
});

export const matrixControlSchema = z.object({
  action: z
    .enum(["results", "cancel", "cleanup", "preview"])
    .describe(
      "results — aggregate status of a matrix; cancel — cancel pending clones; cleanup — delete orphaned clones and aggregators; preview — dry-expand a matrix config into clone names without creating anything.",
    ),
  name: z
    .string()
    .optional()
    .describe("Matrix parent name (required for results and cancel; used as clone prefix for preview)."),
  workspaceIds: z
    .array(z.string())
    .optional()
    .describe("Preview only: workspace ids to fan out to (omit for every workspace)."),
  strategy: z.enum(["parallel", "sequential"]).optional().describe("Preview only: clone execution strategy."),
  failureMode: z.enum(["continue", "stop"]).optional().describe("Preview only: what to do when one clone fails."),
  aggregation: z.enum(["summary", "per-task"]).optional().describe("Preview only: how clone results are aggregated."),
});

/** get_metrics — общая статистика запусков. */
export const getMetricsSchema = z.object({});

/** get_analytics — аналитика за период. */
export const getAnalyticsSchema = z.object({
  days: z.number().int().min(1).max(365).optional().describe("Analysis window in days (default 14)."),
  topLimit: z.number().int().min(1).max(50).optional().describe("How many top tasks to include (default 10)."),
});

/** SCOPE-4: get_usage — объединённые метрики и аналитика прогонов/стоимости. */
export const getUsageSchema = getAnalyticsSchema;

/** SCOPE-4: list_executors — декларативный реестр исполнителей маршрутизации. */
export const listExecutorsSchema = z.object({});

/** self_analysis — система самоанализа: здоровье, аномалии, тренды, рекомендации. */
export const selfAnalysisSchema = z.object({
  days: z.number().int().min(1).max(365).optional().describe("Analysis window in days (default 14)."),
  topLimit: z.number().int().min(1).max(50).optional().describe("How many top tasks to include (default 10)."),
  includeAnomalies: z.boolean().optional().describe("Include anomaly detection (default true)."),
  includeTrends: z.boolean().optional().describe("Include trend analysis (default true)."),
  includeRecommendations: z.boolean().optional().describe("Include recommendations (default true)."),
});

/** manage_settings — глобальные настройки планировщика. */
export const manageSettingsSchema = z.object({
  action: z
    .enum(["get", "list", "update"])
    .describe(
      "get - current settings; list - same as get (agent-friendly alias); update - merge the provided fields and save.",
    ),
  maxConcurrent: z
    .number()
    .int()
    .min(1)
    .max(16)
    .optional()
    .describe("How many task runs may execute at the same time."),
  locale: z
    .enum(["auto", "ru", "en"])
    .optional()
    .describe("Interface language: auto (default, follows OpenCode), ru or en. Applies without restart."),
  winterMode: z.boolean().optional().describe("Winter mode: gentler scheduling of deferred runs."),
  notifications: z
    .any()
    .optional()
    .describe(
      "Notification settings patch (enabled, onlyOnError, webhook, telegram, native, quietHours, templates, filters, matrix, digest, dedup).",
    ),
  history: z
    .object({
      retentionDays: z.number().int().min(1).max(3650).optional(),
      maxRecords: z.number().int().min(100).max(1000000).optional(),
    })
    .optional()
    .describe("History retention policy."),
  integrations: z
    .any()
    .optional()
    .describe(
      "Integration settings patch (hooks: enabled, token, secret, requireSignature, maxBodyBytes, timestampToleranceSeconds).",
    ),
  audit: z.any().optional().describe("Audit log settings patch (enabled, retentionDays, maxRecords)."),
  permissions: z
    .object({
      defaultPolicy: z.enum(["hybrid", "secure", "legacy"]).optional(),
    })
    .optional()
    .describe(
      "Tool permission policy for background tasks: hybrid (default; shell/question denied), secure (read-only), legacy (allow everything, 1.5.x behaviour).",
    ),
  budgets: z
    .object({
      enabled: z.boolean().optional(),
      dailyUsd: z.number().min(0).max(1_000_000).optional(),
      weeklyUsd: z.number().min(0).max(1_000_000).optional(),
    })
    .optional()
    .describe("Daily/weekly USD budgets (0 = no limit). Accounting is exposed by get_analytics as report.budgets."),
  feedback: z
    .object({
      enabled: z.boolean().optional(),
      endpoint: z.string().max(2048).optional(),
      includeLogs: z.boolean().optional(),
      contactEmail: z.string().max(254).optional(),
      maxPerHour: z.number().int().min(1).max(100).optional(),
    })
    .optional()
    .describe(
      "Author feedback (bug reports → GitHub Issues). disabled by default; endpoint must be https (http only for localhost).",
    ),
});

/** manage_routing — персистентная конфигурация маршрутизации (PROD-6). Значение providerCacheMark нигде не возвращается: только флаг configured. */
export const manageRoutingSchema = z.object({
  action: z
    .enum(["get", "status", "update", "clear"])
    .describe(
      "get — read routing config (без значения провайдерской метки); status — config + облачный cap (расход/алерты); update — merge fields and save; clear — reset routing_config_v1 to defaults.",
    ),
  exploreBudget: z
    .object({
      enabled: z.boolean().optional(),
      maxRuns: z.number().int().min(1).max(10000).optional(),
      windowRuns: z.number().int().min(1).max(100000).optional(),
      maxTokens: z.number().int().min(0).max(100000000).optional(),
      epsilon: z.number().min(0).max(1).optional(),
      nearLimitRuns: z.number().int().min(0).max(10000).optional(),
      policy: z.enum(["epsilon-greedy", "thompson"]).optional(),
      maxCostUsd: z.number().min(0).nullable().optional(),
    })
    .optional()
    .describe("Explore budget patch (epsilon-greedy/thompson policy, run/token/cost caps)."),
  deadlineAware: z.boolean().optional().describe("Local route expected to miss its deadline goes straight to cloud."),
  uncertaintyAbstain: z
    .boolean()
    .optional()
    .describe("Wide Wilson CI of capability sends the class to review (abstain)."),
  betaCiWidthMax: z
    .number()
    .nullable()
    .optional()
    .describe("Max CI width threshold in (0, 1]; null restores the default."),
  providerCacheMark: z
    .string()
    .max(200)
    .nullable()
    .optional()
    .describe("Warm provider-cache label (max 200 chars); never returned — only providerCacheMarkConfigured."),
  vramProbe: z.boolean().optional().describe("Probe free VRAM via local Ollama /api/ps when building the route plan."),
});

/** list_approvals — очередь запросов на одобрение (PROD-6, read-only). */
export const listApprovalsSchema = z.object({
  limit: z.number().int().min(1).max(500).optional().describe("Max approval records (default 50)."),
});

/** decide_approval — решение по запросу одобрения (PROD-6). */
export const decideApprovalSchema = z.object({
  requestId: z.string().min(1).describe("Approval request id (stable key in the audit journal)."),
  decision: z.enum(["approve", "reject"]).describe("approve or reject the pending request."),
  decidedBy: z.string().optional().describe("Actor recorded in the audit journal (default: agent)."),
});

/** manage_local_ai — настройки локального ассистента и триажа (Спринт 30.7). */
export const manageLocalAiSchema = z.object({
  action: z
    .enum(["get", "update", "test"])
    .describe(
      "get — current triage settings and shadow state; update — merge fields and save; test — one classification request against the configured model.",
    ),
  mode: z
    .enum(["off", "rules", "llm", "auto"])
    .optional()
    .describe("off — no triage; rules — built-in rules only; llm — model only; auto — model, then rules (default)."),
  baseUrl: z
    .string()
    .max(500)
    .optional()
    .describe(
      "Ollama or OpenAI-compatible base URL, for example http://127.0.0.1:11434. A URL ending with /v1 switches to the OpenAI protocol.",
    ),
  model: z.string().max(200).optional().describe("Model id, for example qwen3:4b."),
  timeoutMs: z
    .number()
    .int()
    .min(1000)
    .max(120000)
    .optional()
    .describe("Request timeout in milliseconds (1000..120000)."),
  fallback: z
    .enum(["rules", "notify", "skip"])
    .optional()
    .describe(
      "When the model fails or is unsure: rules - apply rules (fail-open, default); notify - skip the rules step and deliver the notification; skip - legacy alias for notify.",
    ),
  confidenceThreshold: z
    .number()
    .min(0)
    .max(1)
    .optional()
    .describe("Minimum model confidence (0..1); below it the fallback applies."),
  shadow: z
    .object({
      enabled: z.boolean().optional().describe("Log decisions without suppressing notifications."),
      days: z.number().int().min(1).max(365).optional().describe("Shadow period length in days."),
      startedAt: z
        .string()
        .nullable()
        .optional()
        .describe("ISO start of the shadow period; null restarts it on the next save."),
    })
    .optional()
    .describe("Shadow mode patch."),
});

/** manage_templates — пользовательские шаблоны задач. */
export const manageTemplatesSchema = z.object({
  action: z
    .enum(["list", "save", "delete"])
    .describe("list — all templates; save — create or update (id omitted = create); delete — remove by id or name."),
  id: z.string().optional().describe("Template id for update; for delete an id or a template name is accepted."),
  name: z.string().optional().describe("Template name."),
  prompt: z.string().optional().describe("Prompt text stored in the template."),
  schedule: z.string().optional().describe("Cron expression."),
  timeoutSeconds: z.number().int().positive().optional(),
  model: z.string().optional(),
  priority: z.number().int().min(0).max(10).optional(),
  retryCount: z.number().int().min(0).optional(),
  retryDelay: z.number().int().min(0).optional(),
  qualityGate: z.string().optional(),
  beforeScript: z.string().optional(),
  afterScript: z.string().optional(),
  nextTaskOnSuccess: z.string().optional(),
  nextTaskOnError: z.string().optional(),
  dependsOn: z.array(z.string()).optional(),
  triggerType: z.enum(["cron", "file", "mcp-event"]).optional(),
  mcpEvent: z
    .object({
      server: z.string().optional().default(""),
      event: z
        .string()
        .optional()
        .describe("event or eventName (alias); eventName is accepted for emit_event compatibility"),
      eventName: z
        .string()
        .optional()
        .describe("event or eventName (alias); eventName is accepted for emit_event compatibility"),
      filter: z.string().optional(),
    })
    .optional()
    .describe(
      "MCP event trigger: optional server (empty means any source) and event (or its alias eventName); at least one of them is required for triggerType=mcp-event.",
    ),
  watchPath: z.string().optional(),
  workingDirectory: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  deniedTools: z.array(z.string()).optional(),
});

/** manage_profiles — изолированные профили планировщика. */
export const manageProfilesSchema = z.object({
  action: z
    .enum(["list", "create", "switch", "delete"])
    .describe(
      "list — profiles; create — new profile; switch — make active (restart required); delete — remove profile data.",
    ),
  name: z.string().optional().describe("Profile name (required for create/switch/delete)."),
  port: z.number().int().min(1).max(65535).optional().describe("Dashboard port for a new profile."),
});

/** transfer_tasks — экспорт и импорт задач. */
export const transferTasksSchema = z.object({
  action: z.enum(["export", "import"]).describe("export — JSON snapshot; import — recreate tasks from a snapshot."),
  data: z.string().optional().describe("JSON produced by export (required for import)."),
  names: z.array(z.string()).optional().describe("Import only these task names (case-insensitive)."),
  nameMap: z.record(z.string(), z.string()).optional().describe("Rename imported tasks: original name → new name."),
  keepMissingDeps: z
    .boolean()
    .optional()
    .describe("Keep references to tasks excluded from the import (default: drop them)."),
});

/** send_notification — проверка уведомлений и дайджест. */
export const sendNotificationSchema = z.object({
  action: z
    .enum(["test", "digest"])
    .describe("test — send a test message through the configured channel; digest — send the digest now."),
  channel: z
    .enum(["all", "webhook", "telegram", "native"])
    .optional()
    .describe("For action=test: which channel to check (default all enabled)."),
});

/** report_bug — отчёт о баге; по умолчанию уходит автору через приёмник F-2 (Деталь 3.8). */
export const reportBugSchema = z.object({
  description: z
    .string()
    .min(1)
    .max(FEEDBACK_LIMITS.description)
    .describe("Описание бага от пользователя (обязательно)."),
  taskName: z
    .string()
    .max(FEEDBACK_LIMITS.taskName)
    .optional()
    .describe("Имя задачи, к которой относится баг (для прикрепления логов)."),
  /** Приватность: по умолчанию логи НЕ прикладываются (F-1.3). */
  includeLogs: z.boolean().optional().default(false).describe("Включить логи задачи (по умолчанию false)."),
  includeAnalytics: z.boolean().optional().default(true).describe("Включить метрики и аналитику за последние 7 дней."),
  /** Канал локальных уведомлений (для destination local/both). */
  channel: z.enum(["all", "webhook", "telegram", "native"]).optional().describe("Канал локального уведомления."),
  /** Направление: автор (по умолчанию), локальные каналы или оба (F-1.5). */
  destination: z.enum(["author", "local", "both"]).optional().default("author").describe("Куда отправить отчёт."),
  contactEmail: z.string().max(FEEDBACK_LIMITS.contactEmail).optional().describe("Обратный адрес (опционально)."),
  /** Показать точный payload без отправки (F-3.1). */
  dryRun: z.boolean().optional().default(false).describe("Предпросмотр без отправки."),
});

/** get_dashboard_info — сведения о панели управления. */
export const getDashboardInfoSchema = z.object({});

/** cleanup_history — удаление старой истории. */
export const cleanupHistorySchema = z.object({
  retentionDays: z.number().int().min(1).max(3650).optional().describe("Override the retention window."),
  maxRecords: z.number().int().min(100).max(1000000).optional().describe("Override the record cap."),
});

/** emit_event — запуск задач по MCP-событию. */
export const emitEventSchema = z.object({
  // ST-63.12: `event` — алиас `eventName`, как в mcpEvent у schedule_task.
  // Оба поля необязательны на уровне схемы: пустое имя разбирается в
  // emitEventCore и даёт внятный no_subscribers вместо ошибки валидатора.
  eventName: z.string().min(1).optional().describe("Event name, for example 'deploy.finished'. Alias: event."),
  event: z.string().min(1).optional().describe("Alias for eventName (like mcpEvent.event)."),
  payload: z.any().optional().describe("Event payload passed to trigger filters."),
  server: z
    .string()
    .optional()
    .describe(
      "Optional MCP source/server name (e.g. 'github'). When set, only tasks with the same mcpEvent.server are triggered.",
    ),
  // ST-45.3: идентификатор доставки для идемпотентности при повторной доставке.
  eventId: z
    .string()
    .min(1)
    .optional()
    .describe("Delivery id for idempotency: a repeated emit_event with the same eventId is skipped."),
});

/** manage_secrets — зашифрованное хранилище секретов (Спринт 26). */
export const manageSecretsSchema = z.object({
  action: z
    .enum(["list", "set", "delete"])
    .describe("list — secret names and previews; set — create or replace; delete — remove by name."),
  name: z.string().optional().describe("Secret name ([A-Za-z0-9_.-], max 64 chars). Required for set/delete."),
  value: z.string().optional().describe("Secret value (required for set). Never returned by list."),
});

/** get_audit_log — журнал мутаций задач и настроек (Спринт 26). */
export const getAuditLogSchema = z.object({
  action: z.string().optional().describe("Filter by action, for example task.create."),
  target: z.string().optional().describe("Filter by target name or id."),
  actor: z.string().optional().describe("Filter by actor: mcp (agent), gui (dashboard), http (webhook/API)."),
  since: z.string().optional().describe("ISO timestamp lower bound."),
  until: z.string().optional().describe("ISO timestamp upper bound."),
  limit: z.number().int().min(1).max(5000).optional().describe("Max records (default 200)."),
  format: z
    .enum(["json", "csv"])
    .optional()
    .describe("D10: вывести CSV (с BOM) вместо JSON. Секреты в details маскируются."),
});

export type ScheduleArgs = z.infer<typeof scheduleTaskSchema>;
export type ListArgs = z.infer<typeof listTasksSchema>;
export type DeleteArgs = z.infer<typeof deleteTaskSchema>;
export type RunNowArgs = z.infer<typeof runTaskNowSchema>;
export type UpdateArgs = z.infer<typeof updateTaskSchema>;
export type PauseArgs = z.infer<typeof pauseTaskSchema>;
export type ResumeArgs = z.infer<typeof resumeTaskSchema>;
export type HistoryArgs = z.infer<typeof getHistorySchema>;
export type TaskLogsArgs = z.infer<typeof getTaskLogsSchema>;
export type DryRunArgs = z.infer<typeof dryRunSchema>;
export type WorkspacesArgs = z.infer<typeof manageWorkspacesSchema>;
export type MatrixControlArgs = z.infer<typeof matrixControlSchema>;
export type MetricsArgs = z.infer<typeof getMetricsSchema>;
export type AnalyticsArgs = z.infer<typeof getAnalyticsSchema>;
export type UsageArgs = z.infer<typeof getUsageSchema>;
export type ListExecutorsArgs = z.infer<typeof listExecutorsSchema>;

/** self_analysis — аргументы системы самоанализа. */
export type SelfAnalysisArgs = z.infer<typeof selfAnalysisSchema>;
export type SettingsArgs = z.infer<typeof manageSettingsSchema>;
export type LocalAiArgs = z.infer<typeof manageLocalAiSchema>;
export type TemplatesArgs = z.infer<typeof manageTemplatesSchema>;
export type ProfilesArgs = z.infer<typeof manageProfilesSchema>;
export type TransferArgs = z.infer<typeof transferTasksSchema>;
export type NotificationArgs = z.infer<typeof sendNotificationSchema>;
export type ReportBugArgs = z.infer<typeof reportBugSchema>;
export type DashboardInfoArgs = z.infer<typeof getDashboardInfoSchema>;
export type CleanupHistoryArgs = z.infer<typeof cleanupHistorySchema>;
export type EmitEventArgs = z.infer<typeof emitEventSchema>;
export type SecretsArgs = z.infer<typeof manageSecretsSchema>;
export type AuditLogArgs = z.infer<typeof getAuditLogSchema>;
export type PipelineValidateArgs = z.infer<typeof pipelineValidateSchema>;
export type PipelineApplyArgs = z.infer<typeof pipelineApplySchema>;
export type PipelineExportArgs = z.infer<typeof pipelineExportSchema>;
export type RoutingArgs = z.infer<typeof manageRoutingSchema>;
export type ListApprovalsArgs = z.infer<typeof listApprovalsSchema>;
export type DecideApprovalArgs = z.infer<typeof decideApprovalSchema>;
