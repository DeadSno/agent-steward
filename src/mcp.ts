#!/usr/bin/env node
/**
 * SCOPE-4 — MCP-адаптер: реестр из 13 инструментов поверх stdio MCP.
 *
 * Точка входа: `agent-steward mcp`. Адаптер не знает про OpenCode: он берёт
 * спеки из публичного facade `tool-specs.ts` и регистрирует их в McpServer.
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  InMemoryTaskMessageQueue,
  InMemoryTaskStore,
} from "@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js";
import type {
  CreateTaskRequestHandlerExtra,
  TaskRequestHandlerExtra,
} from "@modelcontextprotocol/sdk/experimental/tasks/index.js";
import { z } from "zod";
import { createToolSpecs } from "./index.js";
import { getPluginVersion } from "./version.js";
import { BATCH_CALL_LIMIT, executeBatchCalls } from "./shared/batch-call.js";
import type { ToolSpec } from "./tool-specs.js";
import type { SchedulerRuntime } from "./runtime.js";
import { decideApprovalPanel, listApprovalPanel } from "./core/approval-api.js";
import { CHILD_RUN_ENV } from "./core/run-mode.js";
import {
  MCP_TASK_TOOL_NAMES,
  createMissionTaskExecutor,
  missionPollMs,
  missionWaitMs,
  type ElicitationFormParams,
} from "./core/mcp-mission-task.js";
import { getRun } from "./db/runs-repo.js";

/** PROD-18: терминальные статусы запуска для наблюдения миссии-задачи. */
const TERMINAL_RUN_STATUSES = new Set(["passed", "failed", "cancelled"]);

export const MCP_SKILL_URI = "skill://agent-steward/scheduled-job-best-practices/SKILL.md";

/** SCOPE-2: спеки MCP уважают AGENT_STEWARD_TOOL_PROFILE из окружения
 * (по умолчанию core — ядро делегирования); legacy-профили упразднены в SCOPE-4. */
export function mcpToolSpecs(env: NodeJS.ProcessEnv = process.env): ToolSpec[] {
  return createToolSpecs(null as unknown as SchedulerRuntime, {
    ...env,
    [CHILD_RUN_ENV]: "",
  });
}

function skillPath(): string {
  // dist/mcp.js → <root>/skills/...; при запуске из src — тот же относительный путь.
  return fileURLToPath(new URL("../skills/scheduled-job-best-practices/SKILL.md", import.meta.url));
}

export function createMcpServer(env: NodeJS.ProcessEnv = process.env): McpServer {
  // QA-FULL-02: версия MCP-сервера берётся из единого источника (package.json),
  // чтобы `initialize` совпадало с `/api/health` и `get_dashboard_info`.
  // PROD-18: MCP Tasks (experimental API SDK) — долговременные миссии
  // представляются задачами с поллингом tasks/get|result. Хранилище живёт в
  // памяти stdio-процесса; capability объявляется явно до connect().
  const server = new McpServer(
    { name: "agent-steward", version: getPluginVersion() },
    {
      capabilities: {
        tasks: { list: {}, cancel: {}, requests: { tools: { call: {} } } },
      },
      instructions:
        "SCOPE-4 delegation core (13 tools). Legacy 0.1.5 tools were removed; see CHANGELOG.md migration table " +
        "(get_history→get_run, get_task_logs→list_runs, get_metrics/get_analytics→get_usage).",
      taskStore: new InMemoryTaskStore(),
      taskMessageQueue: new InMemoryTaskMessageQueue(),
    },
  );
  const specs = mcpToolSpecs(env);

  for (const spec of specs) {
    // PROD-18: долгие миссии — как задачи. taskSupport 'optional' сохраняет
    // синхронный fallback: клиент без параметра task получает обычный
    // CallToolResult после того, как executor завершит наблюдение миссии.
    if (MCP_TASK_TOOL_NAMES.includes(spec.name)) {
      server.experimental.tasks.registerToolTask(
        spec.name,
        {
          description: spec.description,
          inputSchema: spec.input as never,
          execution: { taskSupport: "optional" },
        },
        {
          createTask: async (args: unknown, extra: CreateTaskRequestHandlerExtra) => {
            const task = await extra.taskStore.createTask({
              ttl: extra.taskRequestedTtl ?? 300_000,
              pollInterval: missionPollMs(env),
            });
            const explicitTask = extra.taskRequestedTtl !== undefined;
            const executor = createMissionTaskExecutor({
              executeTool: async (a) => (spec.execute as (x: unknown) => unknown)(a),
              // SCOPE-3: MCP elicitation сохраняет очередь аудита; панель и инструменты одобрений удалены.
              listApprovals: () => listApprovalPanel({ limit: 200 }).approvals,
              decideApproval: (requestId, decision, decidedBy, options) =>
                decideApprovalPanel(requestId, decision, decidedBy, options),
              elicitInput: async (params: ElicitationFormParams) => server.server.elicitInput(params),
              elicitationSupported: () => {
                const capabilities = server.server.getClientCapabilities();
                return Boolean(
                  capabilities?.elicitation &&
                  typeof capabilities.elicitation === "object" &&
                  "form" in capabilities.elicitation,
                );
              },
              getRunState: (runId) => {
                try {
                  const run = getRun(runId);
                  return run && TERMINAL_RUN_STATUSES.has(run.status) ? run.status : null;
                } catch {
                  return null;
                }
              },
              taskStore: extra.taskStore,
              waitMs: missionWaitMs(env, explicitTask),
              pollMs: missionPollMs(env),
            });
            void executor(task.taskId, args, { toolName: spec.name }).catch((err: unknown) =>
              extra.taskStore
                .storeTaskResult(task.taskId, "failed", {
                  content: [
                    {
                      type: "text",
                      text: err instanceof Error ? err.message : String(err),
                    },
                  ],
                })
                .catch(() => undefined),
            );
            return { task };
          },
          getTask: async (_args: unknown, extra: TaskRequestHandlerExtra) => {
            const task = await extra.taskStore.getTask(extra.taskId);
            if (!task) throw new Error(`Task not found: ${extra.taskId}`);
            return task;
          },
          getTaskResult: async (_args: unknown, extra: TaskRequestHandlerExtra) =>
            extra.taskStore.getTaskResult(extra.taskId),
        } as never,
      );
      continue;
    }
    server.registerTool(
      spec.name,
      {
        description: spec.description,
        // ST-107.2: передаём схему целиком, а не `.shape`. Raw shape SDK
        // превращает в z.object(shape), который молча срезает неизвестные ключи
        // (`task` вместо `taskName`) до вызова обработчика. Полная `.strict()`
        // схема отклоняет опечатку на входе MCP.
        inputSchema: spec.input as never,
      },
      (async (args: unknown) => {
        try {
          const result = await (spec.execute as (a: unknown) => unknown)(args);
          const text =
            typeof result === "string" ? result : (JSON.stringify(result ?? null, null, 2) ?? String(result));
          return { content: [{ type: "text" as const, text }] };
        } catch (err) {
          return {
            isError: true,
            content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
          };
        }
      }) as never,
    );
  }

  // D04 / IM-4: один MCP-вызов на несколько инструментов. Реестровые спеки
  // остаются прежними (34, совместимо с V1/V2 Plugin.define); батч — хелпер
  // транспорта, результаты изолированы по вызовам.
  server.registerTool(
    "batch_call",
    {
      description:
        "Выполнить до 20 инструментов agent-steward в одном сообщении. Каждый результат изолирован: ошибка одного вызова не отменяет остальные.",
      inputSchema: {
        calls: z
          .array(
            z.object({
              name: z.string().min(1),
              args: z.record(z.string(), z.unknown()),
            }),
          )
          .min(1)
          .max(BATCH_CALL_LIMIT) as never,
      },
    },
    async (args: unknown) => {
      const calls = (args as { calls?: { name: string; args?: Record<string, unknown> }[] })?.calls ?? [];
      const results = await executeBatchCalls(
        specs,
        calls.map((call) => ({ name: call.name, args: call.args ?? {} })),
      );
      return {
        content: [{ type: "text" as const, text: JSON.stringify({ results }, null, 2) }],
      };
    },
  );

  // P-2.2: SKILL.md как ресурс + как промпт.
  server.registerResource(
    "agent-steward-skill",
    MCP_SKILL_URI,
    {
      title: "scheduled-job-best-practices",
      description: "Rules for scheduling agent jobs",
      mimeType: "text/markdown",
    },
    async () => ({
      contents: [{ uri: MCP_SKILL_URI, mimeType: "text/markdown", text: await readFile(skillPath(), "utf8") }],
    }),
  );
  server.registerPrompt(
    "agent-steward-skill",
    { title: "Agent Steward skill", description: "Load scheduling best practices" },
    async () => ({
      messages: [
        { role: "user" as const, content: { type: "text" as const, text: await readFile(skillPath(), "utf8") } },
      ],
    }),
  );

  return server;
}

/** Запуск stdio-транспорта; используется CLI-командой `agent-steward mcp`. */
export async function startMcpServer(env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const server = createMcpServer(env);
  await server.connect(new StdioServerTransport());
}
