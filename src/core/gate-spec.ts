/**
 * PROD-7 (волна B2): Gate Spec 2.0 — расширяемая спецификация проверки результата.
 *
 * Проблема: раньше гейт был только shell-командой (`qualityGate`), а семантической
 * проверки не было вовсе (gate-pass ≠ correctness, HYB-0.4). Этот модуль вводит
 * структурированную спецификацию поверх существующих механизмов, не заменяя их:
 *
 *  - `shell` — та же команда, что раньше жила в `qualityGate`; обёртки исполняют
 *    её прежним путём, gate-integrity/quarantine не затронуты;
 *  - `artifacts` — ожидания свежести файлов (ST-ART-1), нормализуются прежним
 *    `normalizeArtifactExpectations`;
 *  - `assertions` — жёсткие (objective) проверки: подстроки ответа
 *    (`answerContains` маппится в существующий `answerExpect`) и существование
 *    файлов. Они — часть объективного вердикта;
 *  - `semantic` — ТОЛЬКО advisory-сигнал: рубрика + ожидаемые термины. Вердикт
 *    записывается отдельно (`buildSemanticGateRecord`) и НИКОГДА не перебивает
 *    объективный гейт (`combineGateVerdict`: итог = objective, всегда);
 *  - `writeScope` — маски разрешённых записей (совместимы с write-scope-masks).
 *
 * Обратная совместимость: нормализация принимает строку (старый `qualityGate`),
 * объект со старыми полями задачи (`qualityGate/artifacts/answerExpect/
 * filesCreate`) и новую форму; старые гейты работают без миграции.
 *
 * Каталог: `GATE_CATALOG` + `detectGateCatalog` подбирают рецепты по стеку репозитория
 * (package.json/скрипты, pyproject, go.mod, Cargo.toml, Makefile, workflows), ничего
 * не выполняя. Семантическое измерение с датой остаётся критерием HYB-0.4 — этот
 * модуль даёт только механизм и advisory-канал.
 *
 * Честность: модуль не вызывает LLM/судью и не ходит в сеть; семантическая оценка —
 * детерминированная проверка наличия ожидаемых терминов в предоставленном тексте.
 * Если текста нет — `insufficient-evidence`, а не выдуманный вердикт.
 */
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { normalizeArtifactExpectations, type ArtifactExpectation } from "./artifact-freshness.js";

export const GATE_SPEC_SCHEMA_VERSION = 1;

/** Жёсткие проверки поверх shell-гейта (часть объективного вердикта). */
export interface GateAssertions {
  /** Подстроки, которые обязаны быть в ответе агента (→ answerExpect). */
  answerContains?: string[];
  /** Подстроки, которых в ответе быть не должно. */
  answerNotContains?: string[];
  /** Относительные пути, которые должны существовать после прогона. */
  filesExist?: string[];
  /** Относительные пути, которые существовать не должны. */
  filesMissing?: string[];
}

/** Семантическая рубрика. Всегда advisory: не может перебить объективный гейт. */
export interface GateSemantic {
  /** Свободный текст рубрики: что значит «правильно» для этой задачи. */
  rubric: string;
  /** Термины, presence которых в тексте ответа — advisory-сигнал (не гейт). */
  expectContains?: string[];
}

export interface GateSpec {
  /** Shell-команда проверки (прежний qualityGate). */
  shell?: string;
  /** Свежие артефакты, привязанные к run ID (ST-ART-1). */
  artifacts?: ArtifactExpectation[];
  /** Жёсткие проверки ответа/файлов. */
  assertions?: GateAssertions;
  /** Advisory-семантика: записывается отдельно, объективный вердикт не меняет. */
  semantic?: GateSemantic;
  /** Маски путей, в которые разрешены записи (write-scope). */
  writeScope?: string[];
}

/** Старые поля задачи, которые Gate Spec 2.0 обязан понимать без миграции. */
export interface LegacyGateFields {
  qualityGate?: string;
  artifacts?: unknown;
  answerExpect?: string[];
  filesCreate?: string[];
}

export type NormalizeGateSpecResult =
  | { ok: true; spec: GateSpec; legacy: Required<Pick<LegacyGateFields, never>> & LegacyGateFields }
  | { ok: false; errors: string[] };

export interface GateAssertionCheck {
  id: string;
  ok: boolean;
  detail: string;
}

export interface GateAssertionsResult {
  ok: boolean;
  checks: GateAssertionCheck[];
}

export type SemanticAdvisoryStatus = "not-configured" | "insufficient-evidence" | "advisory-pass" | "advisory-fail";

export interface SemanticAdvisory {
  status: SemanticAdvisoryStatus;
  /** Всегда true: это сигнал, а не вердикт. */
  advisory: true;
  /** Всегда false: семантика не перебивает объективный гейт. */
  overridesObjective: false;
  rubric?: string;
  signals: string[];
  missingTerms: string[];
}

export interface SemanticGateRecord {
  kind: "semantic-advisory";
  schemaVersion: typeof GATE_SPEC_SCHEMA_VERSION;
  recordedAt: string;
  rubric: string | null;
  status: SemanticAdvisoryStatus;
  signals: string[];
  missingTerms: string[];
  advisoryOnly: true;
}

export type GateStack = "node" | "python" | "go" | "rust" | "docs" | "generic";
export type GateRecipeKind = "tests" | "lint" | "build" | "docs" | "security";

export interface GateRecipe {
  id: string;
  stack: GateStack;
  kind: GateRecipeKind;
  title: string;
  command: string;
  /** Маркеры, по которым рецепт относится к репозиторию (anyOf). */
  anyOf: string[];
  /** Все маркеры должны присутствовать (по умолчанию — нет). */
  allOf?: string[];
}

export interface DetectedGateRecipe extends GateRecipe {
  matchedFiles: string[];
}

export interface GateCatalogReport {
  schemaVersion: typeof GATE_SPEC_SCHEMA_VERSION;
  dir: string;
  stacks: GateStack[];
  recipes: DetectedGateRecipe[];
  packageScripts: string[];
}

export interface GateCatalogDeps {
  existsSync?: (candidate: string) => boolean;
  readFileSync?: (candidate: string) => string | undefined;
}

const MAX_SHELL_LENGTH = 4000;
const MAX_LIST_ITEMS = 200;
const MAX_MASK_LENGTH = 500;
const MAX_WRITE_SCOPE_ITEMS = 50;
const SPEC_KEYS = new Set(["shell", "qualityGate", "artifacts", "assertions", "semantic", "writeScope"]);
const ASSERTION_KEYS = new Set(["answerContains", "answerNotContains", "filesExist", "filesMissing"]);
const SEMANTIC_KEYS = new Set(["rubric", "expectContains"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** Относительный путь без «.», «..» и абсолютных префиксов (стиль guard.ts). */
function normalizeRelativePath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0")) return null;
  if (path.isAbsolute(trimmed) || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("/")) return null;
  const segments = trimmed.split("/");
  if (segments.some((segment) => segment === ".." || segment === "." || segment === "")) return null;
  return trimmed;
}

function readStringList(
  raw: unknown,
  label: string,
  errors: string[],
  opts: { relativePaths?: boolean; maxItemLength?: number } = {},
): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    errors.push(`${label} должен быть массивом строк.`);
    return undefined;
  }
  if (raw.length > MAX_LIST_ITEMS) {
    errors.push(`${label}: не больше ${MAX_LIST_ITEMS} элементов.`);
    return undefined;
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (!isNonEmptyString(item)) {
      errors.push(`${label} должен содержать непустые строки.`);
      return undefined;
    }
    const value = opts.relativePaths ? normalizeRelativePath(item) : item.trim();
    if (!value) {
      errors.push(`${label}: путь «${item}» должен быть относительным и не содержать «.» или «..».`);
      return undefined;
    }
    if (opts.maxItemLength && value.length > opts.maxItemLength) {
      errors.push(`${label}: элемент «${item.slice(0, 40)}…» длиннее ${opts.maxItemLength} символов.`);
      return undefined;
    }
    const key = process.platform === "win32" ? value.toLowerCase() : value;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(value);
  }
  return result.length > 0 ? result : undefined;
}

function normalizeAssertions(raw: unknown, errors: string[]): GateAssertions | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    errors.push("gateSpec.assertions должен быть объектом.");
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!ASSERTION_KEYS.has(key)) errors.push(`gateSpec.assertions: неизвестное поле «${key}».`);
  }
  const answerContains = readStringList(raw.answerContains, "gateSpec.assertions.answerContains", errors, {
    maxItemLength: 200,
  });
  const answerNotContains = readStringList(raw.answerNotContains, "gateSpec.assertions.answerNotContains", errors, {
    maxItemLength: 200,
  });
  const filesExist = readStringList(raw.filesExist, "gateSpec.assertions.filesExist", errors, {
    relativePaths: true,
  });
  const filesMissing = readStringList(raw.filesMissing, "gateSpec.assertions.filesMissing", errors, {
    relativePaths: true,
  });
  const assertions: GateAssertions = {
    ...(answerContains ? { answerContains } : {}),
    ...(answerNotContains ? { answerNotContains } : {}),
    ...(filesExist ? { filesExist } : {}),
    ...(filesMissing ? { filesMissing } : {}),
  };
  return Object.keys(assertions).length > 0 ? assertions : undefined;
}

function normalizeSemantic(raw: unknown, errors: string[]): GateSemantic | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!isPlainObject(raw)) {
    errors.push("gateSpec.semantic должен быть объектом.");
    return undefined;
  }
  for (const key of Object.keys(raw)) {
    if (!SEMANTIC_KEYS.has(key)) {
      errors.push(
        key === "hard" || key === "blocking"
          ? `gateSpec.semantic: поле «${key}» запрещено — семантика только advisory и не может блокировать объективный гейт.`
          : `gateSpec.semantic: неизвестное поле «${key}».`,
      );
    }
  }
  if (!isNonEmptyString(raw.rubric)) {
    errors.push("gateSpec.semantic.rubric должен быть непустой строкой.");
    return undefined;
  }
  if (raw.rubric.length > 2000) {
    errors.push("gateSpec.semantic.rubric длиннее 2000 символов.");
    return undefined;
  }
  const expectContains = readStringList(raw.expectContains, "gateSpec.semantic.expectContains", errors, {
    maxItemLength: 200,
  });
  return { rubric: raw.rubric.trim(), ...(expectContains ? { expectContains } : {}) };
}

function normalizeWriteScope(raw: unknown, errors: string[]): string[] | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (!Array.isArray(raw)) {
    errors.push("gateSpec.writeScope должен быть массивом масок путей.");
    return undefined;
  }
  if (raw.length > MAX_WRITE_SCOPE_ITEMS) {
    errors.push(`gateSpec.writeScope: не больше ${MAX_WRITE_SCOPE_ITEMS} масок.`);
    return undefined;
  }
  const list = readStringList(raw, "gateSpec.writeScope", errors, { maxItemLength: MAX_MASK_LENGTH });
  return list;
}

/** Нормализует старые поля задачи в GateSpec (без миграции вызывающего кода). */
export function gateSpecFromLegacyFields(legacy: LegacyGateFields): GateSpec {
  const spec: GateSpec = {};
  if (legacy.qualityGate?.trim()) spec.shell = legacy.qualityGate.trim();
  if (Array.isArray(legacy.artifacts) && legacy.artifacts.length > 0) {
    spec.artifacts = (legacy.artifacts as ArtifactExpectation[]).map((item) => ({ ...item }));
  }
  const assertions: GateAssertions = {};
  if (legacy.answerExpect && legacy.answerExpect.length > 0) assertions.answerContains = [...legacy.answerExpect];
  if (legacy.filesCreate && legacy.filesCreate.length > 0) assertions.filesExist = [...legacy.filesCreate];
  if (Object.keys(assertions).length > 0) spec.assertions = assertions;
  return spec;
}

/**
 * Нормализует Gate Spec 2.0 из произвольного входа.
 *
 * Принимает: строку (старый shell-гейт), null/undefined (пустая спецификация),
 * объект новой формы или объект со старыми полями задачи. Явные поля новой формы
 * имеют приоритет над legacy-полями из второго аргумента.
 */
export function normalizeGateSpec(input: unknown, legacy: LegacyGateFields = {}): NormalizeGateSpecResult {
  const errors: string[] = [];
  const spec: GateSpec = {};

  const legacySpec = gateSpecFromLegacyFields(legacy);
  let raw: Record<string, unknown> = {};

  if (typeof input === "string") {
    raw = { shell: input };
  } else if (input === undefined || input === null) {
    raw = {};
  } else if (isPlainObject(input)) {
    raw = input;
    // Объект со старыми полями задачи внутри — тоже валидный вход.
    if (legacySpec.shell === undefined && isNonEmptyString(raw.qualityGate)) {
      legacySpec.shell = raw.qualityGate.trim();
    }
    for (const key of Object.keys(raw)) {
      if (!SPEC_KEYS.has(key)) errors.push(`gateSpec: неизвестное поле «${key}».`);
    }
  } else {
    errors.push("gateSpec должен быть строкой (shell-командой) или объектом.");
    return { ok: false, errors };
  }

  const shellRaw = raw.shell ?? raw.qualityGate ?? legacySpec.shell;
  if (shellRaw !== undefined && shellRaw !== null && shellRaw !== "") {
    if (!isNonEmptyString(shellRaw)) {
      errors.push("gateSpec.shell должен быть непустой строкой.");
    } else if (shellRaw.length > MAX_SHELL_LENGTH) {
      errors.push(`gateSpec.shell длиннее ${MAX_SHELL_LENGTH} символов.`);
    } else {
      spec.shell = shellRaw.trim();
    }
  }

  const artifactsRaw = raw.artifacts ?? legacy.artifacts ?? legacySpec.artifacts;
  if (artifactsRaw !== undefined && artifactsRaw !== null) {
    try {
      const artifacts = normalizeArtifactExpectations(artifactsRaw);
      if (artifacts.length > 0) spec.artifacts = artifacts;
    } catch (err) {
      errors.push(err instanceof Error ? err.message : "gateSpec.artifacts: невалидная спецификация артефактов.");
    }
  }

  const assertions = normalizeAssertions(raw.assertions, errors);
  const mergedAssertions: GateAssertions = { ...(legacySpec.assertions ?? {}) };
  if (assertions?.answerContains) mergedAssertions.answerContains = assertions.answerContains;
  if (assertions?.answerNotContains) mergedAssertions.answerNotContains = assertions.answerNotContains;
  if (assertions?.filesExist) mergedAssertions.filesExist = assertions.filesExist;
  if (assertions?.filesMissing) mergedAssertions.filesMissing = assertions.filesMissing;
  if (Object.keys(mergedAssertions).length > 0) spec.assertions = mergedAssertions;

  const semantic = normalizeSemantic(raw.semantic, errors);
  if (semantic) spec.semantic = semantic;

  const writeScope = normalizeWriteScope(raw.writeScope, errors);
  if (writeScope) spec.writeScope = writeScope;

  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, spec, legacy: toLegacyGateFields(spec) };
}

/** Проецирует GateSpec на старые поля задачи, которые уже исполняют обёртки. */
export function toLegacyGateFields(spec: GateSpec): LegacyGateFields {
  const legacy: LegacyGateFields = {};
  if (spec.shell) legacy.qualityGate = spec.shell;
  if (spec.artifacts && spec.artifacts.length > 0) legacy.artifacts = spec.artifacts.map((item) => ({ ...item }));
  const answerExpect = spec.assertions?.answerContains;
  if (answerExpect && answerExpect.length > 0) legacy.answerExpect = [...answerExpect];
  const filesCreate = spec.assertions?.filesExist;
  if (filesCreate && filesCreate.length > 0) legacy.filesCreate = [...filesCreate];
  return legacy;
}

/** Стабильный ключ типа гейта для ledger/capability_map (прежняя семантика — строка shell). */
export function gateTypeKey(spec: GateSpec, fallback?: string): string {
  if (spec.shell) return spec.shell;
  if (spec.artifacts?.length) return `artifacts:${spec.artifacts.map((item) => item.path).join(",")}`;
  return fallback ?? "gate-spec";
}

/** Выполняет жёсткие assertions над ответом и файлами. Чистая функция (exists инжектится). */
export function evaluateGateAssertions(
  spec: GateSpec,
  ctx: { answerText?: string; cwd: string; existsSync?: (candidate: string) => boolean },
): GateAssertionsResult {
  const checks: GateAssertionCheck[] = [];
  const exists = ctx.existsSync ?? ((candidate: string) => existsSync(candidate));
  const assertions = spec.assertions ?? {};

  for (const needle of assertions.answerContains ?? []) {
    const ok = typeof ctx.answerText === "string" && ctx.answerText.includes(needle);
    checks.push({
      id: `answerContains:${needle}`,
      ok,
      detail: ok
        ? "подстрока найдена в ответе"
        : typeof ctx.answerText === "string"
          ? "подстроки нет в ответе агента"
          : "ответ агента не предоставлен — проверка не пройдена",
    });
  }
  for (const needle of assertions.answerNotContains ?? []) {
    const ok = typeof ctx.answerText === "string" && !ctx.answerText.includes(needle);
    checks.push({
      id: `answerNotContains:${needle}`,
      ok,
      detail: ok
        ? "запрещённой подстроки нет в ответе"
        : "запрещённая подстрока присутствует в ответе или ответ не предоставлен",
    });
  }
  for (const rel of assertions.filesExist ?? []) {
    const ok = exists(path.join(ctx.cwd, rel));
    checks.push({ id: `filesExist:${rel}`, ok, detail: ok ? "файл существует" : "файл отсутствует" });
  }
  for (const rel of assertions.filesMissing ?? []) {
    const ok = !exists(path.join(ctx.cwd, rel));
    checks.push({
      id: `filesMissing:${rel}`,
      ok,
      detail: ok ? "файла нет, как и требовалось" : "файл существует, но не должен",
    });
  }
  return { ok: checks.every((check) => check.ok), checks };
}

/**
 * Advisory-семантика: детерминированная проверка ожидаемых терминов рубрики.
 * Без текста доказательств — `insufficient-evidence` (никогда не fail).
 */
export function evaluateSemanticAdvisory(
  spec: GateSpec,
  input: { answerText?: string; evidenceText?: string } = {},
): SemanticAdvisory {
  const semantic = spec.semantic;
  if (!semantic) {
    return { status: "not-configured", advisory: true, overridesObjective: false, signals: [], missingTerms: [] };
  }
  const evidence = input.evidenceText ?? input.answerText;
  if (typeof evidence !== "string" || !evidence.trim()) {
    return {
      status: "insufficient-evidence",
      advisory: true,
      overridesObjective: false,
      rubric: semantic.rubric,
      signals: ["рубрика задана, но текст для advisory-оценки не предоставлен"],
      missingTerms: [],
    };
  }
  const terms = semantic.expectContains ?? [];
  const missingTerms = terms.filter((term) => !evidence.includes(term));
  const foundTerms = terms.filter((term) => evidence.includes(term));
  return {
    status: missingTerms.length === 0 ? "advisory-pass" : "advisory-fail",
    advisory: true,
    overridesObjective: false,
    rubric: semantic.rubric,
    signals: [
      ...(terms.length > 0
        ? [`найдено терминов рубрики: ${foundTerms.length}/${terms.length}`]
        : ["рубрика без expectContains — только текст рубрики сохранён как сигнал"]),
    ],
    missingTerms,
  };
}

/**
 * Итоговый вердикт: объективная часть решает, advisory — никогда.
 * Инвариант PROD-7: `combineGateVerdict(false, advisoryPass) === false`,
 * `combineGateVerdict(true, advisoryFail) === true`.
 */
export function combineGateVerdict(objectiveOk: boolean, _advisory: SemanticAdvisory): boolean {
  void _advisory;
  return objectiveOk;
}

/** Отдельная запись семантического сигнала для ledger/метаданных прогона (не gate_outcome). */
export function buildSemanticGateRecord(
  advisory: SemanticAdvisory,
  recordedAt: string = new Date().toISOString(),
): SemanticGateRecord {
  return {
    kind: "semantic-advisory",
    schemaVersion: GATE_SPEC_SCHEMA_VERSION,
    recordedAt,
    rubric: advisory.rubric ?? null,
    status: advisory.status,
    signals: [...advisory.signals],
    missingTerms: [...advisory.missingTerms],
    advisoryOnly: true,
  };
}

/** Каталог базовых рецептов гейтов по стекам. Команды-шаблоны; detect их не выполняет. */
export const GATE_CATALOG: readonly GateRecipe[] = [
  {
    id: "node-test",
    stack: "node",
    kind: "tests",
    title: "Тесты Node (npm test)",
    command: "npm test",
    anyOf: ["package.json"],
  },
  {
    id: "node-lint",
    stack: "node",
    kind: "lint",
    title: "Линт Node (npm run lint)",
    command: "npm run lint",
    anyOf: ["package.json"],
  },
  {
    id: "node-build",
    stack: "node",
    kind: "build",
    title: "Сборка Node (npm run build)",
    command: "npm run build",
    anyOf: ["package.json"],
  },
  {
    id: "node-docs",
    stack: "docs",
    kind: "docs",
    title: "Проверка документации (test-docs)",
    command: "node test/unit/test-docs.mjs",
    anyOf: ["test/unit/test-docs.mjs", "docs"],
  },
  {
    id: "node-security",
    stack: "node",
    kind: "security",
    title: "Аудит зависимостей Node (npm audit)",
    command: "npm audit --audit-level=high",
    anyOf: ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"],
  },
  {
    id: "python-pytest",
    stack: "python",
    kind: "tests",
    title: "Тесты Python (pytest)",
    command: "python -m pytest -q",
    anyOf: ["pyproject.toml", "requirements.txt", "setup.py", "pytest.ini"],
  },
  {
    id: "python-lint",
    stack: "python",
    kind: "lint",
    title: "Линт Python (ruff)",
    command: "python -m ruff check .",
    anyOf: ["pyproject.toml", "ruff.toml", ".ruff.toml"],
    allOf: ["pyproject.toml"],
  },
  {
    id: "go-test",
    stack: "go",
    kind: "tests",
    title: "Тесты Go (go test ./...)",
    command: "go test ./...",
    anyOf: ["go.mod"],
  },
  {
    id: "go-vet",
    stack: "go",
    kind: "lint",
    title: "Вет Go (go vet ./...)",
    command: "go vet ./...",
    anyOf: ["go.mod"],
  },
  {
    id: "rust-test",
    stack: "rust",
    kind: "tests",
    title: "Тесты Rust (cargo test)",
    command: "cargo test",
    anyOf: ["Cargo.toml"],
  },
  {
    id: "rust-clippy",
    stack: "rust",
    kind: "lint",
    title: "Clippy Rust (cargo clippy)",
    command: "cargo clippy -- -D warnings",
    anyOf: ["Cargo.toml", "clippy.toml"],
  },
  {
    id: "make-test",
    stack: "generic",
    kind: "tests",
    title: "Тесты через Makefile (make test)",
    command: "make test",
    anyOf: ["Makefile", "makefile"],
  },
  {
    id: "ci-workflows",
    stack: "generic",
    kind: "tests",
    title: "CI-воркфлоу присутствуют — тесты описаны в .github/workflows",
    command: "make test",
    anyOf: [".github/workflows"],
  },
];

/** Скрипт package.json → рецепт применим только если скрипт реально объявлен. */
const NODE_SCRIPT_BY_RECIPE: Readonly<Record<string, string>> = {
  "node-test": "test",
  "node-lint": "lint",
  "node-build": "build",
};

function defaultReadFile(candidate: string): string | undefined {
  try {
    return readFileSync(candidate, "utf8");
  } catch {
    return undefined;
  }
}

/**
 * Детектит применимые рецепты гейтов для каталога `dir`. Только чтение ФС:
 * команды рецептов не выполняются, сеть не используется.
 */
export function detectGateCatalog(dir: string, deps: GateCatalogDeps = {}): GateCatalogReport {
  const exists = deps.existsSync ?? ((candidate: string) => existsSync(candidate));
  const read = deps.readFileSync ?? defaultReadFile;
  const root = path.resolve(dir);

  let packageScripts: string[] = [];
  const manifestRaw = read(path.join(root, "package.json"));
  if (manifestRaw) {
    try {
      const parsed = JSON.parse(manifestRaw) as { scripts?: Record<string, unknown> };
      if (parsed.scripts && typeof parsed.scripts === "object") {
        packageScripts = Object.keys(parsed.scripts).sort();
      }
    } catch {
      packageScripts = [];
    }
  }

  const recipes: DetectedGateRecipe[] = [];
  const stacks = new Set<GateStack>();
  for (const recipe of GATE_CATALOG) {
    const matchedFiles = recipe.anyOf.filter((rel) => exists(path.join(root, rel)));
    if (matchedFiles.length === 0) continue;
    if (recipe.allOf?.some((rel) => !exists(path.join(root, rel)))) continue;
    const scriptName = NODE_SCRIPT_BY_RECIPE[recipe.id];
    if (scriptName && packageScripts.length > 0 && !packageScripts.includes(scriptName)) continue;
    stacks.add(recipe.stack);
    recipes.push({ ...recipe, matchedFiles: [...matchedFiles].sort() });
  }
  recipes.sort((a, b) => a.id.localeCompare(b.id));

  return {
    schemaVersion: GATE_SPEC_SCHEMA_VERSION,
    dir: root,
    stacks: [...stacks].sort(),
    recipes,
    packageScripts,
  };
}

/** Строит GateSpec из рецепта каталога (shell + маркер стека в assertions не нужен). */
export function buildGateSpecFromCatalog(recipeId: string): GateSpec {
  const recipe = GATE_CATALOG.find((item) => item.id === recipeId);
  if (!recipe) throw new Error(`gateSpec: рецепт каталога «${recipeId}» не найден.`);
  return { shell: recipe.command };
}

/** Полный каталог для CLI/доков: стабильный порядок, без состояния ФС. */
export function listGateCatalog(): { schemaVersion: typeof GATE_SPEC_SCHEMA_VERSION; recipes: GateRecipe[] } {
  return {
    schemaVersion: GATE_SPEC_SCHEMA_VERSION,
    recipes: GATE_CATALOG.map((recipe) => ({ ...recipe, anyOf: [...recipe.anyOf] })).sort((a, b) =>
      a.id.localeCompare(b.id),
    ),
  };
}
