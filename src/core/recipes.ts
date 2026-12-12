/**
 * Деталь 3.19 / S-4: библиотека gate-passed рецептов.
 *
 * Рецепт попадает в библиотеку только вместе с объективным доказательством
 * пройденного гейта (команда, дата, коммит). Модуль чистый: он разбирает YAML
 * через общий парсер, но не читает БД, диск, сеть и не запускает команды.
 * Проверка рецепта — это сверка трёх фактов: YAML валиден, объявленный гейт
 * есть в шаге pipeline, а доказательство этого гейта помечено objective/passed.
 */
import { stringify as stringifyYaml } from "yaml";
import { suggestRecipe } from "./agents-advanced.js";
import type { RecipeConfig, RecipeHistoryEntry, RunMemory } from "./agents-advanced.js";
import type { TaskDefinition } from "../task-transfer.js";
import { planPipelineApply, type PipelineApplyPlan } from "./pipeline-apply.js";
import { parsePipelineYaml } from "./pipeline-io.js";
import type { PipelineIssue, PipelineSpec } from "./pipeline-spec.js";

export const RECIPE_LIBRARY_VERSION = "1.0";
export const RECIPE_LIBRARY_FORMAT = "agent-steward.gate-passed-recipes";
export const RECIPES_METHODOLOGY_URL = "docs/RECIPES.md#methodology";

/** Доказательство объективного гейта из реального прогона. */
export interface RecipeGateEvidence {
  /** Команда гейта, зафиксированная в YAML шага. */
  command: string;
  /** Всегда true: рецепт без объективного прогона в библиотеку не берётся. */
  passed: true;
  /** Всегда true: самооценка модели доказательством не является. */
  objective: true;
  /** Идентификатор проверки (обычно имя test-*.mjs). */
  source: string;
  /** ISO-8601 дата зафиксированного прогона. */
  recordedAt: string;
  /** Коммит, в котором гейт был пройден. */
  commit?: string;
}

/** Один объективный гейт рецепта и его доказательство. */
export interface RecipeGate {
  stepId: string;
  command: string;
  evidence: RecipeGateEvidence;
}

/** Готовый рецепт: pipeline YAML + доказательства его гейтов. */
export interface GatePassedRecipe {
  id: string;
  title: string;
  taskType: string;
  description: string;
  yaml: string;
  gates: RecipeGate[];
  tags: string[];
}

export interface RecipeVerification {
  kind: "recipe-verification";
  recipeId: string;
  ok: boolean;
  gateCount: number;
  verifiedGates: number;
  issues: PipelineIssue[];
  reasons: string[];
  methodologyUrl: string;
}

export interface RecipeLibrary {
  kind: "recipe-library";
  version: string;
  format: string;
  methodologyUrl: string;
  recipeCount: number;
  recipes: GatePassedRecipe[];
}

const OPEN_SPEC_RECIPE_YAML = `version: 1
name: open-spec-recipe
description: Открытое описание DAG с объективным гейтом (S-1).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: describe
    schedule: "0 3 * * *"
    prompt: >
      Разобрать opencode.pipeline.yaml и напечатать vendor-neutral описание DAG,
      гейтов и бюджетов; ничего не применять и не менять задачи.
    qualityGate: node test-open-spec.mjs
`;

const ROUTER_RECIPE_YAML = `version: 1
name: capability-router-recipe
description: Capability-роутинг с обучением по first-pass частоте (S-2).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: route
    schedule: "0 4 * * *"
    prompt: >
      Построить решение о маршруте по профилю capability и зафиксировать
      snaphot роутера; статические правила остаются приоритетными по умолчанию.
    qualityGate: node test-router.mjs
`;

const SCORECARD_RECIPE_YAML = `version: 1
name: reliability-scorecard-recipe
description: Публичная метрика по объективным гейтам и токенам (S-3).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: scorecard
    schedule: "0 5 * * *"
    prompt: >
      Собрать входные данные о прогонах и объективных гейтах, построить
      scorecard и напечатать methodologyUrl рядом с метрикой.
    qualityGate: node test-scorecard.mjs
`;

const HYBRID_ESCALATION_RECIPE_YAML = `version: 1
name: hybrid-escalation-recipe
description: Ночная миссия с эскалацией локальная модель → облако внутри одного запуска (ST-143.9).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: escalate
    schedule: "0 2 * * *"
    prompt: >
      Ночная миссия: локальная модель пробует первой; при провале гейта
      эскалация на облачную ступень выполняется внутри того же запуска
      (approval, budget и failover швы остаются на месте).
    qualityGate: node test/integration/test-mission-run.mjs
`;

const DOCS_DRIFT_GUARD_RECIPE_YAML = `version: 1
name: docs-drift-recipe
description: Ночной страж документации против кода (ST-143.9).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: docs
    schedule: "0 7 * * 1"
    prompt: >
      Проверить документацию против кода мета-гейтом и напечатать отчёт
      расхождений; ничего не менять без явного решения владельца.
    qualityGate: node test/unit/test-docs.mjs
`;

const GITHUB_RESULT_SINK_RECIPE_YAML = `version: 1
name: github-result-sink-recipe
description: Sink итога задачи комментарием в GitHub issue/PR (ST-143.9).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: sink
    schedule: "0 9 * * *"
    prompt: >
      По завершении задачи опубликовать итог комментарием в заданный
      issue или PR через gh; дедупликация — маркером результата (ST-143.6).
    qualityGate: node test/unit/test-notifications-dedup.mjs
`;

const BUDGET_GUARD_NIGHTLY_RECIPE_YAML = `version: 1
name: budget-guard-recipe
description: Ночной прогон под бюджетными капами с прогнозом трат (ST-143.9).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: budget
    schedule: "0 3 * * *"
    prompt: >
      Ночной прогон под дневным и недельным капом USD; причина отказа
      печатает прогноз трат, а не только израсходованную сумму (ST-143.2).
    qualityGate: node test/integration/test-budget.mjs
`;

const EXTERNAL_CONFORMANCE_RECIPE_YAML = `version: 1
name: external-conformance-recipe
description: Внешний conformance-кит контракта OPEN-SPEC 1.0 (ST-143.9).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: conformance
    schedule: "0 6 * * 1"
    prompt: >
      Структурно проверить внешний дескриптор контракта OPEN-SPEC 1.0
      встроенным чекером (ST-122.3) и напечатать постраничный отчёт.
    qualityGate: node scripts/conformance-external.mjs --self
`;

const MATRIX_FANOUT_RECIPE_YAML = `version: 1
name: matrix-fanout-recipe
description: Matrix fan-out одной задачи по нескольким workspace (ST-143.9).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: matrix
    schedule: "0 4 * * 1"
    prompt: >
      Выполнить одну задачу параллельно в нескольких workspace (matrix)
      и собрать матричный контроль результатов по каждой копии.
    qualityGate: node test/integration/test-matrix.mjs
`;

const HYBRID_DEEPSEEK_RECIPE_YAML = `version: 1
name: hybrid-deepseek-recipe
description: Локальная попытка → gate → эскалация в DeepSeek direct (generic-http, HYB-5.2).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: deepseek
    schedule: "0 8 * * *"
    prompt: >
      Сначала локальная модель; при провале гейта — эскалация в DeepSeek
      direct через generic-http инвокер (HYB-3.5; egress по политике HYB-3.1,
      секрет только через \${secret:NAME}). Облачная нога pending-auth:
      ключ на dev-машине не настроен (2026-12-12), живой вызов не выполнялся.
    qualityGate: node test/unit/test-hybrid.mjs
`;

const HYBRID_GIGACHAT_RECIPE_YAML = `version: 1
name: hybrid-gigachat-recipe
description: Локальная попытка → gate → эскалация в GigaChat (generic-http, HYB-5.2).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: gigachat
    schedule: "0 8 * * *"
    prompt: >
      Сначала локальная модель; при провале гейта — эскалация в GigaChat
      через generic-http инвокер (HYB-3.5; egress по политике HYB-3.1,
      секрет только через \${secret:NAME}). Облачная нога pending-auth:
      OAuth-токен на dev-машине не настроен (2026-12-12), живой вызов не выполнялся.
    qualityGate: node test/unit/test-hybrid.mjs
`;

const HYBRID_RU_DOCS_RECIPE_YAML = `version: 1
name: hybrid-ru-docs-recipe
description: Русскоязычный гибридный сценарий — gate на RU-текстах и локализации (HYB-5.2).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: rudocs
    schedule: "0 7 * * *"
    prompt: >
      Русскоязычный сценарий: промпт и артефакты по-русски, локальная
      попытка с русским текстом задачи; gate проверяет RU-документацию
      и локализацию (docs/ROUTER.ru.md, docs/RECIPES.ru.md, test:i18n).
    qualityGate: node test/unit/test-docs.mjs
`;

const HYBRID_DSH_RECIPE_YAML = `version: 1
name: hybrid-dsh-recipe
description: Сценарий с dsh-исполнителем — conformance probe версии и shape (HYB-5.2, HYB-3.7).
defaults:
  timeoutSeconds: 300
  allowedTools: [read, shell]
steps:
  - id: dsh
    schedule: "0 8 * * *"
    prompt: >
      Исполнить задачу через dsh headless; перед прогоном conformance
      probe пинит версию хедлесс-интерфейса 0.1.x и проверяет shape
      вывода — несовместимая версия честно падает в known-incompatible
      вместо тихого мис-парсинга (HYB-3.7).
    qualityGate: node test/integration/test-invokers.mjs
`;

const RECIPES: GatePassedRecipe[] = [
  {
    id: "open-spec",
    title: "Открытый spec pipeline",
    taskType: "pipeline-spec",
    description: "Рецепт-describe: DAG, гейты и бюджеты в открытом формате. Гейт пройден в S-1.",
    yaml: OPEN_SPEC_RECIPE_YAML,
    tags: ["pipeline", "open-spec", "dag"],
    gates: [
      {
        stepId: "describe",
        command: "node test-open-spec.mjs",
        evidence: {
          command: "node test-open-spec.mjs",
          passed: true,
          objective: true,
          source: "test-open-spec.mjs",
          recordedAt: "2026-11-24T00:00:00.000Z",
          commit: "9db0d75",
        },
      },
    ],
  },
  {
    id: "capability-router",
    title: "Capability-роутинг с flywheel",
    taskType: "routing",
    description:
      "Рецепт маршрутизации: статические правила, first-pass частота и затухающая надёжность. Гейт пройден в S-2.",
    yaml: ROUTER_RECIPE_YAML,
    tags: ["router", "capability", "flywheel"],
    gates: [
      {
        stepId: "route",
        command: "node test-router.mjs",
        evidence: {
          command: "node test-router.mjs",
          passed: true,
          objective: true,
          source: "test-router.mjs",
          recordedAt: "2026-11-24T00:00:00.000Z",
          commit: "bb9f567",
        },
      },
    ],
  },
  {
    id: "reliability-scorecard",
    title: "Scorecard надёжности",
    taskType: "metrics",
    description:
      "Рецепт метрики: только объективные гейты и сэкономленные токены, score=null без выборки. Гейт пройден в S-3.",
    yaml: SCORECARD_RECIPE_YAML,
    tags: ["scorecard", "metrics", "gates"],
    gates: [
      {
        stepId: "scorecard",
        command: "node test-scorecard.mjs",
        evidence: {
          command: "node test-scorecard.mjs",
          passed: true,
          objective: true,
          source: "test-scorecard.mjs",
          recordedAt: "2026-11-24T00:00:00.000Z",
          commit: "16e5606",
        },
      },
    ],
  },
  {
    id: "hybrid-escalation-mission",
    title: "Ночная эскалация локал→облако",
    taskType: "hybrid-escalation",
    description:
      "Гибридная миссия: локальная модель сначала, облачная ступень внутри того же запуска при провале гейта. Гейт пройден 2026-12-11 (ST-143.9): test-mission-run зелёный на коммите 9ab6cd2.",
    yaml: HYBRID_ESCALATION_RECIPE_YAML,
    tags: ["hybrid", "mission", "escalation"],
    gates: [
      {
        stepId: "escalate",
        command: "node test/integration/test-mission-run.mjs",
        evidence: {
          command: "node test/integration/test-mission-run.mjs",
          passed: true,
          objective: true,
          source: "test/integration/test-mission-run.mjs",
          recordedAt: "2026-12-11T00:00:00.000Z",
          commit: "9ab6cd2",
        },
      },
    ],
  },
  {
    id: "docs-drift-guard",
    title: "Ночной страж документации",
    taskType: "docs-guard",
    description:
      "Сверка документации с кодом мета-гейтом test-docs: расхождения счётчиков, ссылок и ограничений в отчёт до правок. Гейт пройден 2026-12-11 (ST-143.9): test-docs зелёный на коммите 9ab6cd2.",
    yaml: DOCS_DRIFT_GUARD_RECIPE_YAML,
    tags: ["docs", "drift", "meta-gate"],
    gates: [
      {
        stepId: "docs",
        command: "node test/unit/test-docs.mjs",
        evidence: {
          command: "node test/unit/test-docs.mjs",
          passed: true,
          objective: true,
          source: "test/unit/test-docs.mjs",
          recordedAt: "2026-12-11T00:00:00.000Z",
          commit: "9ab6cd2",
        },
      },
    ],
  },
  {
    id: "github-result-sink",
    title: "Sink результата в GitHub",
    taskType: "github-sink",
    description:
      "Публикация итога задачи комментарием в заданный issue/PR через gh с дедуп-маркером результата. Гейт пройден 2026-12-11 (ST-143.9): test-notifications-dedup зелёный на коммите 9ab6cd2.",
    yaml: GITHUB_RESULT_SINK_RECIPE_YAML,
    tags: ["github", "sink", "notifications"],
    gates: [
      {
        stepId: "sink",
        command: "node test/unit/test-notifications-dedup.mjs",
        evidence: {
          command: "node test/unit/test-notifications-dedup.mjs",
          passed: true,
          objective: true,
          source: "test/unit/test-notifications-dedup.mjs",
          recordedAt: "2026-12-11T00:00:00.000Z",
          commit: "9ab6cd2",
        },
      },
    ],
  },
  {
    id: "budget-guard-nightly",
    title: "Ночной бюджетный страж",
    taskType: "budget-guard",
    description:
      "Ночной прогон под дневным и недельным капом USD: прогноз трат в причине отказа, строгий пропуск вместо перерасхода. Гейт пройден 2026-12-11 (ST-143.9): test-budget зелёный на коммите 9ab6cd2.",
    yaml: BUDGET_GUARD_NIGHTLY_RECIPE_YAML,
    tags: ["budget", "guard", "nightly"],
    gates: [
      {
        stepId: "budget",
        command: "node test/integration/test-budget.mjs",
        evidence: {
          command: "node test/integration/test-budget.mjs",
          passed: true,
          objective: true,
          source: "test/integration/test-budget.mjs",
          recordedAt: "2026-12-11T00:00:00.000Z",
          commit: "9ab6cd2",
        },
      },
    ],
  },
  {
    id: "external-conformance-kit",
    title: "Внешний conformance-кит",
    taskType: "conformance",
    description:
      "Структурная проверка внешнего дескриптора контракта OPEN-SPEC 1.0 встроенным чекером перед доверием внешней реализации. Гейт пройден 2026-12-11 (ST-143.9): conformance --self зелёный на коммите 9ab6cd2.",
    yaml: EXTERNAL_CONFORMANCE_RECIPE_YAML,
    tags: ["conformance", "open-spec", "external-contract"],
    gates: [
      {
        stepId: "conformance",
        command: "node scripts/conformance-external.mjs --self",
        evidence: {
          command: "node scripts/conformance-external.mjs --self",
          passed: true,
          objective: true,
          source: "scripts/conformance-external.mjs",
          recordedAt: "2026-12-11T00:00:00.000Z",
          commit: "9ab6cd2",
        },
      },
    ],
  },
  {
    id: "matrix-fanout-update",
    title: "Matrix-обновление репозиториев",
    taskType: "matrix",
    description:
      "Fan-out одной задачи по нескольким workspace с матричным контролем результатов и синхронизацией клонов. Гейт пройден 2026-12-11 (ST-143.9): test-matrix зелёный на коммите 9ab6cd2.",
    yaml: MATRIX_FANOUT_RECIPE_YAML,
    tags: ["matrix", "fanout", "workspaces"],
    gates: [
      {
        stepId: "matrix",
        command: "node test/integration/test-matrix.mjs",
        evidence: {
          command: "node test/integration/test-matrix.mjs",
          passed: true,
          objective: true,
          source: "test/integration/test-matrix.mjs",
          recordedAt: "2026-12-11T00:00:00.000Z",
          commit: "9ab6cd2",
        },
      },
    ],
  },
  {
    id: "hybrid-deepseek-generic-http",
    title: "Локальная попытка → DeepSeek direct (generic-http)",
    taskType: "hybrid-provider",
    description:
      "Гибридный путь поверх витрины HYB-5.1: локальная попытка, объективный gate, эскалация в DeepSeek direct через generic-http (HYB-3.5). Гейт локальной ноги пройден 2026-12-12 (HYB-5.2): test-hybrid зелёный на коммите 6756090 (HYB-3.5, fake-HTTP провайдер). Облачная нога — pending-auth: ключ на dev-машине не настроен, живой вызов не выполнялся; ценовых утверждений нет (referencePrices реестра пусты намеренно).",
    yaml: HYBRID_DEEPSEEK_RECIPE_YAML,
    tags: ["hybrid", "deepseek", "generic-http"],
    gates: [
      {
        stepId: "deepseek",
        command: "node test/unit/test-hybrid.mjs",
        evidence: {
          command: "node test/unit/test-hybrid.mjs",
          passed: true,
          objective: true,
          source: "test/unit/test-hybrid.mjs",
          recordedAt: "2026-12-12T00:00:00.000Z",
          commit: "6756090",
        },
      },
    ],
  },
  {
    id: "hybrid-gigachat-generic-http",
    title: "Локальная попытка → GigaChat (generic-http)",
    taskType: "hybrid-provider",
    description:
      "Гибридный путь поверх витрины HYB-5.1: локальная попытка, объективный gate, эскалация в GigaChat через generic-http (HYB-3.5). Гейт локальной ноги пройден 2026-12-12 (HYB-5.2): test-hybrid зелёный на коммите 6756090 (HYB-3.5, fake-HTTP провайдер). Облачная нога — pending-auth: OAuth-токен на dev-машине не настроен, живой вызов не выполнялся; ценовых утверждений нет (referencePrices реестра пусты намеренно).",
    yaml: HYBRID_GIGACHAT_RECIPE_YAML,
    tags: ["hybrid", "gigachat", "generic-http"],
    gates: [
      {
        stepId: "gigachat",
        command: "node test/unit/test-hybrid.mjs",
        evidence: {
          command: "node test/unit/test-hybrid.mjs",
          passed: true,
          objective: true,
          source: "test/unit/test-hybrid.mjs",
          recordedAt: "2026-12-12T00:00:00.000Z",
          commit: "6756090",
        },
      },
    ],
  },
  {
    id: "hybrid-ru-docs-gate",
    title: "Русскоязычный сценарий: gate на RU-текстах",
    taskType: "hybrid-provider",
    description:
      "Русскоязычный сценарий HYB-5.2: промпт и артефакты по-русски, gate на RU-текстах и локализации. Гейт пройден 2026-12-12 (HYB-5.2): test-docs зелёный на коммите af8cece (HYB-5.1), включая паритет локалей ru/en/zh/tr.",
    yaml: HYBRID_RU_DOCS_RECIPE_YAML,
    tags: ["hybrid", "ru", "docs"],
    gates: [
      {
        stepId: "rudocs",
        command: "node test/unit/test-docs.mjs",
        evidence: {
          command: "node test/unit/test-docs.mjs",
          passed: true,
          objective: true,
          source: "test/unit/test-docs.mjs",
          recordedAt: "2026-12-12T00:00:00.000Z",
          commit: "af8cece",
        },
      },
    ],
  },
  {
    id: "hybrid-dsh-conformance",
    title: "Сценарий с dsh-исполнителем (conformance probe)",
    taskType: "hybrid-provider",
    description:
      "Сценарий с dsh-исполнителем: conformance probe пинит версию хедлесс-интерфейса 0.1.x и проверяет shape вывода, честно падая в known-incompatible на несовместимых версиях (HYB-3.7). Гейт пройден 2026-12-12 (HYB-5.2): test-invokers (30 проверок) зелёный на коммите 4b2e768 (HYB-3.7, probe на fake-бинах). Живой dsh на dev-машине отсутствует (verdict missing в docs/harness-matrix.json) — live-прогон pending.",
    yaml: HYBRID_DSH_RECIPE_YAML,
    tags: ["hybrid", "dsh", "conformance"],
    gates: [
      {
        stepId: "dsh",
        command: "node test/integration/test-invokers.mjs",
        evidence: {
          command: "node test/integration/test-invokers.mjs",
          passed: true,
          objective: true,
          source: "test/integration/test-invokers.mjs",
          recordedAt: "2026-12-12T00:00:00.000Z",
          commit: "4b2e768",
        },
      },
    ],
  },
];

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function normalizedCommand(command: string): string {
  return command.trim().replace(/\s+/g, " ");
}

function stepKey(stepId: string, command: string): string {
  return `${stepId.trim().toLowerCase()}\u0000${normalizedCommand(command)}`;
}

/** Все рецепты библиотеки в детерминированном порядке (копии, не оригиналы). */
export function listRecipes(): GatePassedRecipe[] {
  return [...RECIPES].sort((a, b) => a.id.localeCompare(b.id)).map((recipe) => clone(recipe));
}

/** Рецепт по id или `undefined`. Возвращается копия. */
export function getRecipe(id: string): GatePassedRecipe | undefined {
  const found = RECIPES.find((recipe) => recipe.id === id);
  return found ? clone(found) : undefined;
}

/** Метаданные библиотеки для публичного/CLI-вывода. */
export function getRecipeLibrary(): RecipeLibrary {
  return {
    kind: "recipe-library",
    version: RECIPE_LIBRARY_VERSION,
    format: RECIPE_LIBRARY_FORMAT,
    methodologyUrl: RECIPES_METHODOLOGY_URL,
    recipeCount: RECIPES.length,
    recipes: listRecipes(),
  };
}

/**
 * Проверяет, что рецепт действительно gate-passed: YAML валиден, каждый
 * объективный гейт шага имеет доказательство, а доказательство совпадает
 * с командой гейта. Ничего не выполняет и не мутирует вход.
 */
export function verifyRecipe(recipe: GatePassedRecipe): RecipeVerification {
  const issues: PipelineIssue[] = [];
  const reasons: string[] = [];
  const result: RecipeVerification = {
    kind: "recipe-verification",
    recipeId: recipe.id,
    ok: false,
    gateCount: recipe.gates?.length ?? 0,
    verifiedGates: 0,
    issues,
    reasons,
    methodologyUrl: RECIPES_METHODOLOGY_URL,
  };

  if (!recipe.id?.trim()) reasons.push("Не указан id рецепта.");
  if (!recipe.title?.trim()) reasons.push("Не указано название рецепта.");
  if (!recipe.taskType?.trim()) reasons.push("Не указан тип задачи рецепта.");
  if (!Array.isArray(recipe.gates) || recipe.gates.length === 0) {
    reasons.push("Рецепт не объявляет ни одного объективного гейта.");
  }
  if (typeof recipe.yaml !== "string" || recipe.yaml.trim().length === 0) {
    reasons.push("Не указан pipeline YAML рецепта.");
    return result;
  }

  const parsed = parsePipelineYaml(recipe.yaml);
  if (!parsed.ok || !parsed.spec) {
    for (const issue of parsed.errors) {
      issues.push({ path: `yaml.${issue.path}`, message: issue.message });
    }
    reasons.push("Pipeline YAML рецепта не прошёл валидацию.");
    return result;
  }
  for (const issue of parsed.warnings) {
    issues.push({ path: `yaml.${issue.path}`, message: issue.message });
  }

  const spec: PipelineSpec = parsed.spec;
  const byId = new Map<string, PipelineSpec["steps"][number]>();
  for (const step of spec.steps) {
    byId.set(step.id.trim().toLowerCase(), step);
  }

  const covered = new Set<string>();
  const seenGates = new Set<string>();
  recipe.gates.forEach((gate, index) => {
    const path = `gates[${index}]`;
    if (!gate.stepId?.trim()) {
      reasons.push(`${path}: не указан stepId.`);
      return;
    }
    const gateKey = gate.stepId.trim().toLowerCase();
    if (seenGates.has(gateKey)) {
      reasons.push(`${path}: гейт для шага «${gate.stepId}» объявлен повторно.`);
      return;
    }
    seenGates.add(gateKey);

    const step = byId.get(gateKey);
    if (!step) {
      reasons.push(`${path}: шаг «${gate.stepId}» отсутствует в pipeline YAML.`);
      return;
    }
    if (!gate.command?.trim() || normalizedCommand(step.qualityGate ?? "") !== normalizedCommand(gate.command)) {
      reasons.push(`${path}: команда гейта не совпадает с qualityGate шага «${gate.stepId}».`);
      return;
    }

    const evidence = gate.evidence;
    if (evidence?.passed !== true || evidence.objective !== true) {
      reasons.push(`${path}: доказательство не помечено как objective/passed.`);
      return;
    }
    if (normalizedCommand(evidence.command ?? "") !== normalizedCommand(gate.command)) {
      reasons.push(`${path}: команда в доказательстве отличается от команды гейта.`);
      return;
    }
    if (!evidence.source?.trim()) {
      reasons.push(`${path}: не указан источник доказательства.`);
      return;
    }
    if (!Number.isFinite(Date.parse(evidence.recordedAt ?? ""))) {
      reasons.push(`${path}: некорректная дата доказательства.`);
      return;
    }

    covered.add(stepKey(step.id, gate.command));
    result.verifiedGates += 1;
  });

  for (const step of spec.steps) {
    const qualityGate = step.qualityGate?.trim();
    if (qualityGate && !covered.has(stepKey(step.id, qualityGate))) {
      reasons.push(`Шаг «${step.id}» объявляет гейт «${qualityGate}», но не имеет gate-passed доказательства.`);
    }
  }

  result.ok = reasons.length === 0;
  return result;
}

/** Проверка рецепта по id. `undefined`, если id неизвестен. */
export function verifyRecipeById(id: string): RecipeVerification | undefined {
  const recipe = getRecipe(id);
  return recipe ? verifyRecipe(recipe) : undefined;
}

/** Проверка всей библиотеки; результат детерминирован по id рецептов. */
export function verifyAllRecipes(): RecipeVerification[] {
  return listRecipes().map((recipe) => verifyRecipe(recipe));
}

/* ------------------------------------------------------------------------- *
 * ST-47: smart recipes / self-configuring pipelines.
 *
 * Все функции чистые: history приходит аргументом, БД/диск/планировщик ОС не
 * трогаются. Генерация заканчивается dry_run (planPipelineApply) и никогда не
 * вызывает executePipelineApply — применение остаётся явным действием.
 * ------------------------------------------------------------------------- */

/** Метрики, по которым выбирается рецепт и конфиг конвейера. */
export interface RecipeSelectionCriteria {
  kind: "recipe-selection-criteria";
  /** Число записей с аппаратной метрикой success. */
  sampleSize: number;
  /** Доля успешных прогонов с первой попытки; null — данных нет. */
  firstPassRate: number | null;
  /** Доля успешных прогонов независимо от числа попыток. */
  successRate: number | null;
  retriesAvg: number | null;
  durationMsAvg: number | null;
  strategy: RecipeConfig["strategy"];
  /** 0…1: доверие к выбору растёт с размером выборки. */
  confidence: number;
  reasons: string[];
}

export interface SmartRecipeSelection {
  kind: "smart-recipe-selection";
  ok: boolean;
  /** null, когда нет gate-passed рецепта под заданный тип задачи. */
  recipe: GatePassedRecipe | null;
  config: RecipeConfig;
  criteria: RecipeSelectionCriteria;
  reasons: string[];
}

export interface SmartPipelineBuild {
  kind: "smart-pipeline-build";
  ok: boolean;
  spec?: PipelineSpec;
  /** Канонический YAML, который проходит parsePipelineYaml. */
  yaml?: string;
  errors: PipelineIssue[];
  reasons: string[];
}

export interface SmartPipelinePlan {
  kind: "smart-pipeline-plan";
  ok: boolean;
  selection: SmartRecipeSelection;
  build: SmartPipelineBuild;
  /** Только diff create/update/unchanged/stale; никаких записей в БД/ОС. */
  dryRun: PipelineApplyPlan | null;
  reasons: string[];
}

export interface SmartRecipeOptions {
  /** Тип задачи из recipe.taskType; без него выбирается любой gate-passed рецепт. */
  taskType?: string;
  /** Имя pipeline в сгенерированном YAML (по умолчанию `<id>-smart`). */
  name?: string;
  /** Существующие задачи для dry_run. */
  existingTasks?: TaskDefinition[];
  resolveWorkspaceId?: (value: string) => string | undefined;
}

function historyEntries(
  history: readonly RecipeHistoryEntry[] | RunMemory | null | undefined,
): readonly RecipeHistoryEntry[] {
  if (Array.isArray(history)) return history as readonly RecipeHistoryEntry[];
  if (history && typeof history === "object") {
    const entries = (history as RunMemory).entries;
    if (Array.isArray(entries)) return entries as unknown as readonly RecipeHistoryEntry[];
  }
  return [];
}

function numericMetric(entry: RecipeHistoryEntry, ...keys: string[]): number | null {
  if (!entry || typeof entry !== "object") return null;
  const metrics = entry.metrics && typeof entry.metrics === "object" ? entry.metrics : null;
  for (const key of keys) {
    const raw = entry[key] ?? metrics?.[key];
    if (typeof raw === "boolean") return raw ? 1 : 0;
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  }
  return null;
}

function mean(values: readonly number[]): number | null {
  return values.length === 0 ? null : values.reduce((sum, value) => sum + value, 0) / values.length;
}

/**
 * ST-47.1: критерии выбора по истории прогонов и first_pass_rate.
 *
 * first_pass_rate считается только по записям, где есть success и либо
 * firstPass, либо retries/attempts. При отсутствии таких данных поле равно
 * null и честно не участвует в выборе (fail-open, без выдуманных метрик).
 */
export function recipeSelectionCriteria(
  history: readonly RecipeHistoryEntry[] | RunMemory | null | undefined,
): RecipeSelectionCriteria {
  const entries = historyEntries(history);
  const reasons: string[] = [];
  const successes: number[] = [];
  const firstPasses: number[] = [];
  const retries: number[] = [];
  const durations: number[] = [];

  for (const entry of entries) {
    const success = numericMetric(entry, "success");
    if (success !== null) {
      successes.push(success);
      const direct = numericMetric(entry, "firstPass");
      const attempts = numericMetric(entry, "attempts");
      const retryCount = numericMetric(entry, "retries");
      if (direct !== null) {
        firstPasses.push(direct);
      } else if (retryCount !== null) {
        firstPasses.push(success === 1 && retryCount === 0 ? 1 : 0);
      } else if (attempts !== null) {
        firstPasses.push(success === 1 && attempts <= 1 ? 1 : 0);
      }
    }
    const retryCount = numericMetric(entry, "retries");
    if (retryCount !== null) retries.push(retryCount);
    const duration = numericMetric(entry, "durationMs", "duration");
    if (duration !== null) durations.push(duration);
  }

  const successRate = mean(successes);
  const firstPassRate = mean(firstPasses);
  const sampleSize = successes.length;
  const base = suggestRecipe(history);
  let strategy = base.strategy;

  if (firstPassRate !== null && sampleSize >= 3) {
    if (firstPassRate < 0.5) {
      strategy = "thorough";
      reasons.push(`first_pass_rate ${firstPassRate.toFixed(2)} < 0.5 — выбран конфиг thorough.`);
    } else if (firstPassRate >= 0.9) {
      strategy = "fast";
      reasons.push(`first_pass_rate ${firstPassRate.toFixed(2)} >= 0.9 — выбран конфиг fast.`);
    } else {
      reasons.push(`first_pass_rate ${firstPassRate.toFixed(2)} — сохранён конфиг ${strategy}.`);
    }
  } else {
    reasons.push(
      firstPassRate === null
        ? "Нет объективных данных о первой попытке — first_pass_rate не применялся."
        : "Мало прогонов для вывода по first_pass_rate — использованы остальные метрики.",
    );
  }

  return {
    kind: "recipe-selection-criteria",
    sampleSize,
    firstPassRate,
    successRate,
    retriesAvg: mean(retries),
    durationMsAvg: mean(durations),
    strategy,
    confidence: Math.min(1, sampleSize / 10),
    reasons,
  };
}

/** Конфиг конвейера с учётом first_pass_rate (совместим с suggestRecipe). */
export function smartRecipeConfig(history: readonly RecipeHistoryEntry[] | RunMemory | null | undefined): RecipeConfig {
  const criteria = recipeSelectionCriteria(history);
  const base = suggestRecipe(history);
  if (criteria.strategy === base.strategy) return base;
  return { ...base, strategy: criteria.strategy };
}

/**
 * ST-47.1: выбирает gate-passed рецепт по истории прогонов и first_pass_rate.
 * Детерминированно: сначала оценка, затем id в алфавитном порядке.
 */
export function selectSmartRecipe(
  history: readonly RecipeHistoryEntry[] | RunMemory | null | undefined,
  options: SmartRecipeOptions = {},
): SmartRecipeSelection {
  const criteria = recipeSelectionCriteria(history);
  const config = smartRecipeConfig(history);
  const reasons = [...criteria.reasons];
  const wanted = options.taskType?.trim().toLowerCase() ?? "";
  const verified = listRecipes().filter((recipe) => verifyRecipe(recipe).ok);

  let candidates = verified;
  if (wanted) {
    candidates = verified.filter(
      (recipe) => recipe.taskType.toLowerCase() === wanted || recipe.tags.some((tag) => tag.toLowerCase() === wanted),
    );
  }
  if (candidates.length === 0) {
    reasons.push(
      wanted
        ? `Gate-passed рецепт для типа задачи «${options.taskType}» не найден.`
        : "В библиотеке нет gate-passed рецептов.",
    );
    return {
      kind: "smart-recipe-selection",
      ok: false,
      recipe: null,
      config,
      criteria,
      reasons,
    };
  }

  const strategyBonus = { fast: 2, balanced: 1, thorough: 3 } as const;
  const scored = candidates
    .map((recipe) => {
      let score = strategyBonus[config.strategy];
      if (wanted && recipe.taskType.toLowerCase() === wanted) score += 4;
      if (wanted && recipe.tags.some((tag) => tag.toLowerCase() === wanted)) score += 1;
      if (criteria.firstPassRate !== null && criteria.firstPassRate < 0.5) {
        score += config.strategy === "thorough" ? 1 : 0;
      }
      return { recipe, score };
    })
    .sort((a, b) => b.score - a.score || a.recipe.id.localeCompare(b.recipe.id));

  const selected = scored[0];
  reasons.push(
    `Выбран рецепт «${selected.recipe.id}» (тип ${selected.recipe.taskType}, оценка ${selected.score}, кандидатов ${scored.length}).`,
  );
  return {
    kind: "smart-recipe-selection",
    ok: true,
    recipe: selected.recipe,
    config,
    criteria,
    reasons,
  };
}

const STRATEGY_TIMEOUT: Record<RecipeConfig["strategy"], number> = {
  fast: 180,
  balanced: 300,
  thorough: 600,
};
const STRATEGY_PRIORITY: Record<RecipeConfig["strategy"], number> = {
  fast: 8,
  balanced: 5,
  thorough: 3,
};

/**
 * ST-47.2: собирает pipeline-as-code из рецепта и конфига прогонов.
 * qualityGate шагов не меняется — доказательства рецепта остаются применимыми.
 * Результат обязательно проходит parsePipelineYaml до возврата.
 */
export function buildPipelineFromRecipe(
  recipe: GatePassedRecipe,
  config: RecipeConfig,
  options: SmartRecipeOptions = {},
): SmartPipelineBuild {
  const errors: PipelineIssue[] = [];
  const reasons: string[] = [];
  const parsed = parsePipelineYaml(recipe.yaml);
  if (!parsed.ok || !parsed.spec) {
    return {
      kind: "smart-pipeline-build",
      ok: false,
      errors: [...parsed.errors],
      reasons: ["Исходный YAML рецепта невалиден."],
    };
  }

  const spec = JSON.parse(JSON.stringify(parsed.spec)) as PipelineSpec;
  spec.name = options.name?.trim() || `${recipe.id}-smart`;
  spec.description =
    `${recipe.description} [ST-47: strategy=${config.strategy}, ` +
    `model=${config.model}, maxAttempts=${config.maxAttempts}, parallelism=${config.parallelism}]`;
  spec.defaults = {
    ...(spec.defaults ?? {}),
    timeoutSeconds: STRATEGY_TIMEOUT[config.strategy],
    retryCount: config.maxAttempts - 1,
    priority: STRATEGY_PRIORITY[config.strategy],
    model: config.model === "fallback" ? "deepseek/deepseek-flash" : "opencode/hy4-flash-free",
  };

  const yaml = stringifyYaml(spec);
  const roundTrip = parsePipelineYaml(yaml);
  if (!roundTrip.ok || !roundTrip.spec) {
    return {
      kind: "smart-pipeline-build",
      ok: false,
      errors: [...roundTrip.errors],
      reasons: ["Сгенерированный YAML не прошёл валидацию."],
    };
  }
  for (const warning of roundTrip.warnings) {
    reasons.push(`warning: ${warning.path}: ${warning.message}`);
  }
  reasons.push(`Конвейер «${spec.name}»: ${roundTrip.spec.steps.length} шагов, gate-команды сохранены.`);
  return { kind: "smart-pipeline-build", ok: true, spec: roundTrip.spec, yaml, errors, reasons };
}

/**
 * ST-47.3: полный путь «история → рецепт → YAML → dry_run» без применения.
 * Возвращает честный ok:false на любом этапе, причины собраны в reasons.
 */
export function generateSmartRecipePipeline(
  history: readonly RecipeHistoryEntry[] | RunMemory | null | undefined,
  options: SmartRecipeOptions = {},
): SmartPipelinePlan {
  const selection = selectSmartRecipe(history, options);
  const reasons: string[] = [...selection.reasons];
  const emptyBuild: SmartPipelineBuild = {
    kind: "smart-pipeline-build",
    ok: false,
    errors: [],
    reasons: [],
  };
  if (!selection.ok || !selection.recipe) {
    return { kind: "smart-pipeline-plan", ok: false, selection, build: emptyBuild, dryRun: null, reasons };
  }

  const build = buildPipelineFromRecipe(selection.recipe, selection.config, options);
  reasons.push(...build.reasons);
  if (!build.ok || !build.spec) {
    return { kind: "smart-pipeline-plan", ok: false, selection, build, dryRun: null, reasons };
  }

  const dryRun = planPipelineApply(build.spec, options.existingTasks ?? [], {
    resolveWorkspaceId: options.resolveWorkspaceId,
  });
  reasons.push(
    `dry_run: create=${dryRun.creates.length}, update=${dryRun.updates.length}, ` +
      `unchanged=${dryRun.unchanged.length}, stale=${dryRun.stale.length} (изменений не применено).`,
  );
  reasons.push(...dryRun.warnings.map((warning) => `warning: ${warning}`));
  return { kind: "smart-pipeline-plan", ok: true, selection, build, dryRun, reasons };
}
