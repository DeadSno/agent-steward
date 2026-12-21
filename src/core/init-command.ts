/**
 * Деталь 3.19 / PROD-17: инициализация проекта из шаблона стека + витрина рецептов.
 *
 * `agent-steward init` детектит стек проекта по файлам в каталоге
 * (package.json → node, requirements.txt/pyproject.toml → python,
 * go.mod → go, Cargo.toml → rust, pom.xml → java), предлагает подходящий
 * gate-passed рецепт из библиотеки S-4 и пишет `opencode.pipeline.yaml`
 * без перезаписи существующих файлов. Чистый модуль: все внешние эффекты
 * (ФС) вынесены в инъективные зависимости, физическая проверка на temp-каталоге.
 *
 * ST-88.1: доменная логика вне `src/index.ts` (который не трогаем); новых
 * инструментов/RPC не добавляется (37/65 stay).
 */

import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { getRecipeLibrary, type GatePassedRecipe } from "./recipes.js";
import { scaffoldFromRecipeId, type ScaffoldResult } from "./scaffold.js";

export const INIT_SCHEMA_VERSION = 1;
export const INIT_FORMAT = "agent-steward.init";

export interface DetectedStack {
  stack: "node" | "python" | "go" | "rust" | "java" | "unknown";
  confidence: "high" | "medium" | "low";
  evidenceFiles: string[];
  reason: string;
}

export interface InitTaskSuggestion {
  taskType: string;
  taskName: string;
  qualityGate: string;
  reason: string;
}

export interface InitRecipeSuggestion {
  recipe: GatePassedRecipe | null;
  matchReason: string;
  alternativeRecipes: GatePassedRecipe[];
}

export interface InitReport {
  kind: "init-report";
  schemaVersion: typeof INIT_SCHEMA_VERSION;
  format: typeof INIT_FORMAT;
  generatedAt: string;
  cwd: string;
  stack: DetectedStack;
  task: InitTaskSuggestion;
  recipe: InitRecipeSuggestion;
  scaffold: ScaffoldResult | null;
  files: string[];
  skipped: string[];
  available: boolean;
  error: string | null;
}

export interface InitDeps {
  /** Список файлов и подкаталогов в каталоге (имя → «file»|«dir»). */
  listDir: (dir: string) => { name: string; type: "file" | "dir" }[];
  now: () => string;
  cwd: () => string;
}

const STACK_MARKERS: {
  stack: DetectedStack["stack"];
  files: string[];
  confidence: DetectedStack["confidence"];
}[] = [
  { stack: "node", files: ["package.json"], confidence: "high" },
  { stack: "python", files: ["requirements.txt", "pyproject.toml"], confidence: "high" },
  { stack: "go", files: ["go.mod"], confidence: "high" },
  { stack: "rust", files: ["Cargo.toml"], confidence: "high" },
  { stack: "java", files: ["pom.xml", "build.gradle", "build.gradle.kts"], confidence: "medium" },
];

/** Детектит стек проекта по маркерным файлам в корне каталога. */
export function detectStack(deps: InitDeps, dir: string): DetectedStack {
  let entries: { name: string; type: "file" | "dir" }[];
  try {
    entries = deps.listDir(dir);
  } catch {
    return {
      stack: "unknown",
      confidence: "low",
      evidenceFiles: [],
      reason: `не удалось прочитать каталог ${dir}`,
    };
  }
  const fileNames = new Set(entries.filter((e) => e.type === "file").map((e) => e.name));

  for (const marker of STACK_MARKERS) {
    const found = marker.files.filter((f) => fileNames.has(f));
    if (found.length > 0) {
      return {
        stack: marker.stack,
        confidence: marker.confidence,
        evidenceFiles: found,
        reason: `найден маркерный файл(ы): ${found.join(", ")}`,
      };
    }
  }

  return {
    stack: "unknown",
    confidence: "low",
    evidenceFiles: [],
    reason: "маркеров стека не найдено (package.json, requirements.txt, go.mod, Cargo.toml, pom.xml)",
  };
}

/** Подбирает taskType под стек (по доступным рецептам библиотеки S-4). */
function taskTypeForStack(stack: DetectedStack["stack"]): string {
  switch (stack) {
    case "node":
      return "pipeline-spec";
    case "python":
      return "docs-guard";
    case "go":
    case "rust":
    case "java":
      return "budget-guard";
    default:
      return "triage";
  }
}

/** Формирует предложение задачи по стеку. */
function suggestTask(stack: DetectedStack, now: () => string): InitTaskSuggestion {
  const taskType = taskTypeForStack(stack.stack);
  const stamp = now().replace(/[^0-9]/g, "");
  return {
    taskType,
    taskName: `init-${stack.stack}-${stamp}`,
    qualityGate: 'node -e "process.exit(0)"',
    reason: `стек ${stack.stack} → тип задачи «${taskType}»`,
  };
}

/** Подбирает рецепт из библиотеки под стек/тип задачи. */
function suggestRecipe(
  library: ReturnType<typeof getRecipeLibrary>,
  stack: DetectedStack,
  task: InitTaskSuggestion,
): InitRecipeSuggestion {
  const recipes = library.recipes;
  const byTaskType = recipes.filter((r) => r.taskType === task.taskType);
  const exact = byTaskType.find((r) => r.tags.includes(stack.stack));
  const best = exact ?? byTaskType[0] ?? null;
  const alternatives = recipes.filter((r) => r.id !== (best?.id ?? "") && r.taskType === task.taskType);
  return {
    recipe: best,
    matchReason: best
      ? `рецепт «${best.id}» для типа задачи «${task.taskType}»${exact ? ` (тег ${stack.stack})` : ""}`
      : "подходящего рецепта в библиотеке не найдено",
    alternativeRecipes: alternatives.slice(0, 3),
  };
}

/** Собирает отчёт инициализации (без записи на диск). */
export function buildInitReport(deps: InitDeps, options: { dir?: string; force?: boolean } = {}): InitReport {
  const dir = options.dir ?? deps.cwd();
  const stack = detectStack(deps, dir);
  const library = getRecipeLibrary();
  const task = suggestTask(stack, deps.now);
  const recipe = suggestRecipe(library, stack, task);

  const report: InitReport = {
    kind: "init-report",
    schemaVersion: INIT_SCHEMA_VERSION,
    format: INIT_FORMAT,
    generatedAt: deps.now(),
    cwd: dir,
    stack,
    task,
    recipe: { ...recipe, alternativeRecipes: [...recipe.alternativeRecipes] },
    scaffold: null,
    files: [],
    skipped: [],
    available: stack.stack !== "unknown",
    error: null,
  };

  if (stack.stack === "unknown") {
    report.error = stack.reason;
    return report;
  }

  if (!recipe.recipe) {
    report.error = `стек ${stack.stack} обнаружен, но подходящего gate-passed рецепта для типа задачи «${task.taskType}» нет в библиотеке`;
    return report;
  }

  // Пробуем засаффолдить (проверка на коллизии — без force не пишем поверх существующих).
  try {
    const scaffold = scaffoldFromRecipeId(recipe.recipe.id, dir, {
      overwrite: !!options.force,
      includeGateScript: true,
    });
    report.scaffold = scaffold;
    report.files = [...scaffold.files];
    report.skipped = [];
  } catch (err) {
    // Коллизия существующих файлов — не ошибка инициализации, а честный отказ.
    report.skipped =
      err instanceof Error
        ? [`не записано (существующие файлы, используйте --force): ${err.message}`]
        : ["не записано: неизвестная ошибка scaffolding"];
  }

  return report;
}

/** Создаёт набор реальных зависимостей init над ФС. */
export function createInitEnvironment(): InitDeps {
  return {
    listDir: (dir: string) => {
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true });
      }
      const entries: { name: string; type: "file" | "dir" }[] = [];
      for (const name of readdirSync(dir)) {
        const full = path.join(dir, name);
        try {
          entries.push({ name, type: statSync(full).isDirectory() ? "dir" : "file" });
        } catch {
          entries.push({ name, type: "file" });
        }
      }
      return entries;
    },
    now: () => new Date().toISOString(),
    cwd: () => process.cwd(),
  };
}

/** Реальная инициализация: пишет файлы scaffolding, если нет коллизий (если не --force). */
export function initProject(deps: InitDeps, options: { dir?: string; force?: boolean } = {}): InitReport {
  return buildInitReport(deps, options);
}
