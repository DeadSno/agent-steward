/**
 * P-3.1: политика инструментов, адаптированная под конкретный harness.
 * Конфиг сериализуем — его можно положить в opencode.jsonc / dsh / ACP.
 */
import { TOOL_NAMES, type ToolName } from "../tool-specs.js";
import type { HarnessName } from "./agent-invoker.js";

export interface HarnessConfig {
  harness: HarnessName;
  profile: "core" | "all" | "restricted";
  allowedTools: string[];
  deniedTools: string[];
}

const RESTRICTED: Record<Exclude<HarnessName, "opencode">, ToolName[]> = {
  "dsh-headless": ["get_run", "list_runs", "dry_run", "run_task_now", "list_executors"],
  acp: ["get_run", "list_runs", "dry_run", "get_usage"],
  "cursor-cli": ["get_run", "list_runs", "dry_run", "get_usage"],
  // ST-131.3: permissions-паритет с cursor-cli — только read/dry-run steward-тулы.
  "claude-code": ["get_run", "list_runs", "dry_run", "get_usage"],
  // ST-133.2 (WAVE-3b): permissions-паритет с claude-code/cursor-cli.
  codex: ["get_run", "list_runs", "dry_run", "get_usage"],
  // ST-122.4: permissions-паритет с claude-code/codex/cursor-cli.
  gemini: ["get_run", "list_runs", "dry_run", "get_usage"],
};

export class ToolPolicy {
  constructor(
    readonly harness: HarnessName,
    readonly allowed: readonly string[] = TOOL_NAMES,
  ) {}

  static forHarness(harness?: string | null): ToolPolicy {
    const name = (harness ?? "opencode") as HarnessName;
    if (name === "opencode") return new ToolPolicy("opencode", TOOL_NAMES);
    const allowed = RESTRICTED[name];
    return allowed ? new ToolPolicy(name, allowed) : new ToolPolicy("opencode", TOOL_NAMES);
  }

  isAllowed(tool: string): boolean {
    return this.allowed.includes(tool);
  }

  toHarnessConfig(): HarnessConfig {
    const allowedTools = [...this.allowed].sort();
    return {
      harness: this.harness,
      profile: this.harness === "opencode" ? "all" : "restricted",
      allowedTools,
      deniedTools: TOOL_NAMES.filter((name) => !allowedTools.includes(name)).sort(),
    };
  }
}
