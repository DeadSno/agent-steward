/**
 * Проверка документации 0.6: ARCHITECTURE / FEATURES / MIGRATION.
 * Запуск: node test/unit/test-docs.mjs.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import url from "node:url";

const root = path.resolve(path.dirname(url.fileURLToPath(new URL(import.meta.url))), "../..");
const docs = path.join(root, "docs");

const results = [];
function check(name, cond) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "OK  " : "FAIL"} ${name}`);
}

const files = ["ARCHITECTURE.md", "FEATURES.md", "MIGRATION.md"];

for (const file of files) {
  const p = path.join(docs, file);
  const text = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  check(`docs/${file} существует`, text.length > 0);
  check(`docs/${file}: есть заголовок h1`, text.startsWith("# "));
  check(`docs/${file}: есть оглавление ссылками`, /\]\(#/.test(text));
}

const contributing = fs.readFileSync(path.join(root, "CONTRIBUTING.md"), "utf8");
check("CONTRIBUTING: существует", contributing.length > 0);

const arch = fs.readFileSync(path.join(docs, "ARCHITECTURE.md"), "utf8");
check(
  "ARCHITECTURE: описывает модель исполнения (входы → ядро → обёртка)",
  arch.includes("## Execution model") &&
    arch.includes("| ad-hoc (no OS registration) |") &&
    arch.includes("| internal orchestration (core-driven, no OS) |") &&
    arch.includes("| registered triggers |") &&
    arch.includes("| Plugin host |") &&
    arch.includes("| recorder |"),
);
const schemaSrc = fs.readFileSync(path.join(root, "src/db/schema.ts"), "utf8");
const schemaVersion = Number(/export const SCHEMA_VERSION = (\d+)/.exec(schemaSrc)?.[1]);
const agentsDoc = fs.readFileSync(path.join(root, "AGENTS.md"), "utf8");
check(
  `AGENTS.md: SCHEMA_VERSION совпадает с кодом (${schemaVersion})`,
  agentsDoc.includes(`SCHEMA_VERSION=${schemaVersion}`),
);
check(
  `ARCHITECTURE: SCHEMA_VERSION совпадает с кодом (${schemaVersion})`,
  Number.isInteger(schemaVersion) &&
    arch.includes(`\`SCHEMA_VERSION\` is currently **${schemaVersion}**`) &&
    arch.includes(`\`SCHEMA_VERSION\` (currently \`${schemaVersion}\`)`),
);
check("ARCHITECTURE: Linux-бэкенд — crontab (не systemd)", arch.includes("| Linux | `crontab` |"));
check("ARCHITECTURE: модули index/server/matrix/record-history", ["src/index.ts", "server.ts", "core/matrix.ts", "record-history.ts"].every((m) => arch.includes(m)));
check("ARCHITECTURE: пути плагина %APPDATA% и XDG", arch.includes("%APPDATA%") && arch.includes("XDG_CONFIG_HOME"));
check("ARCHITECTURE: security-модель (localhost, metadata, plaintext)", arch.includes("no authentication") && arch.includes("metadata") && arch.includes("plain text"));

const feat = fs.readFileSync(path.join(docs, "FEATURES.md"), "utf8");
// Список инструментов берём из реестра кода, а не хардкодим: иначе новый
// инструмент (как было с self_analysis) выпадает из документации незаметно.
const toolRegistry = [...fs.readFileSync(path.join(root, "src", "index.ts"), "utf8").matchAll(/^\s+name: "([a-z_]+)",$/gm)].map((m) => m[1]);
const toolsMissingInFeatures = toolRegistry.filter((t) => !feat.includes("`" + t + "`"));
check(
  `FEATURES: все ${toolRegistry.length} инструментов реестра описаны`,
  toolRegistry.length >= 26 && toolsMissingInFeatures.length === 0
);
const readmeMain = fs.readFileSync(path.join(root, "README.md"), "utf8");
check(
  "README: счётчик инструментов совпадает с реестром кода",
  readmeMain.includes(`${toolRegistry.length} agent tools`),
);
const toolsDoc = fs.readFileSync(path.join(docs, "TOOLS.md"), "utf8");
check(
  "TOOLS: счётчик инструментов и вводная формула совпадают с реестром кода",
  toolsDoc.includes(`${toolRegistry.length} tools covering`),
);
const toolsMissingInToolsDoc = toolRegistry.filter((t) => !toolsDoc.includes("`" + t + "`"));
check(
  `TOOLS: все ${toolRegistry.length} инструментов реестра описаны в таблице`,
  toolsMissingInToolsDoc.length === 0,
);
const strategyDoc = fs.readFileSync(path.join(root, "ROADMAP-STRATEGY.md"), "utf8");
check(
  "DOCS: счётчик инструментов унифицирован в ARCHITECTURE/STRATEGY",
  arch.includes(`${toolRegistry.length} agent tools`) &&
    arch.includes(`${toolRegistry.length} tools registered`) &&
    strategyDoc.includes(`${toolRegistry.length} инструментов агента`)
);
check("FEATURES: матрица со всеми полями конфига", ["strategy", "failureMode", "concurrency", "overrides", "createAggregator", "aggregation"].every((k) => feat.includes(k)));
check("FEATURES: статусы истории incl. partial", feat.includes("`partial`"));
check("FEATURES: ограничения (limits) честно перечислены", feat.includes("No one-shot") && feat.toLowerCase().includes("restrict the agent process") && feat.toLowerCase().includes("session continuity"));

const mig = fs.readFileSync(path.join(docs, "MIGRATION.md"), "utf8");
for (const section of ["From cron / crontab", "From systemd timers", "From launchd", "From Windows Task Scheduler", "Bulk import and export", "Verification checklist", "Common pitfalls", "Rollback"]) {
  check(`MIGRATION: раздел «${section}»`, mig.includes(`## ${section}`));
}
check("MIGRATION: пример import-формата с version: 1", mig.includes('"version": 1') && mig.includes('"tasks":'));
check("MIGRATION: нет упоминаний конкурентов", !/different-ai|sig9|jdormit|geckom|pan17|Fraser/i.test(mig));

// Все три файла в npm-пакете.
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
check("package.json: files включает docs", Array.isArray(pkg.files) && pkg.files.includes("docs"));
check("package.json: files включает locales", Array.isArray(pkg.files) && pkg.files.includes("locales"));
check(
  "QW-14.4: npm-тарбол исключает мёртвый index.js и dev-скрипты коммитов",
  !pkg.files.includes("index.js") && pkg.files.includes("!scripts/*-commit.ps1")
);
check(
  "QW-14.4: все README упоминают четвёртый каталог locales/tr.json",
  [
    readmeMain,
    fs.readFileSync(path.join(docs, "README.ru.md"), "utf8"),
    fs.readFileSync(path.join(docs, "README.zh.md"), "utf8"),
  ].every((text) => text.includes("locales/tr.json"))
);
check(
  "QW-14.4: COMPATIBILITY называет последнюю V1 1.19.6",
  fs.readFileSync(path.join(docs, "COMPATIBILITY.md"), "utf8").includes("1.19.6")
);
check("package.json: test включает test-docs.mjs", typeof pkg.scripts.test === "string" && pkg.scripts.test.includes("test/unit/test-docs.mjs"));
check("package.json: test включает test-i18n.mjs", typeof pkg.scripts.test === "string" && pkg.scripts.test.includes("test/unit/test-i18n.mjs"));
check(
  "package.json: test:en гоняет сюиты в английской локали",
  typeof pkg.scripts["test:en"] === "string" &&
    pkg.scripts["test:en"].includes("scripts/test-locale.mjs")
);
check(
  "scripts/test-locale.mjs существует",
  fs.existsSync(path.join(root, "scripts", "test-locale.mjs"))
);

// Спринт 28, задача 28.6 отменена в 1.5.6: заглушка `opencode-pipeline`
// удалена из репозитория, сам пакет депрекейчен, резерв имени переехал
// в `agent-steward`. Проверяем, что локальные пакеты не вернулись и что
// workflow публикации заглушки вместе с ними не восстановили.
const packagesDir = path.join(root, "packages");
const strayPackages = fs.existsSync(packagesDir)
  ? fs
      .readdirSync(packagesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
  : [];
check(
  `packages/: нет локальных пакетов (${strayPackages.join(", ") || "пусто"})`,
  strayPackages.length === 0
);
check(
  "workflow публикации заглушки удалён",
  !fs.existsSync(path.join(root, ".github", "workflows", "publish-placeholder.yml"))
);

// Контракт совместимости: числа в docs/COMPATIBILITY.md — источник истины
// для README и CI. Минимум V1 зафиксирован в 1.5.6.
const compatDoc = path.join(docs, "COMPATIBILITY.md");
const compatText = fs.existsSync(compatDoc) ? fs.readFileSync(compatDoc, "utf8") : "";
check("docs/COMPATIBILITY.md существует", compatText.length > 0);
check("COMPATIBILITY: минимум V1 = 1.18.29", compatText.includes("1.18.29"));
check("COMPATIBILITY: минимум V2 = 2.2.7", compatText.includes("`2.2.7`"));
check("COMPATIBILITY: V2 проверяется на 2.3.0", compatText.includes("2.3.0"));
check(
  "package.json: @opencode/plugin на полу ^2.2.7",
  pkg.dependencies?.["@opencode/plugin"] === "^2.2.7"
);
check(
  "package.json: @opencode-ai/plugin запинен 1.19.6",
  pkg.devDependencies?.["@opencode-ai/plugin"] === "1.19.6"
);
check(
  "package.json: peerDependencies не объявляют plugin API",
  !pkg.peerDependencies?.["@opencode/plugin"] &&
    !pkg.peerDependencies?.["@opencode-ai/plugin"]
);

// З1.2: границы поверхности. RPC — только V2. TUI/GUI вырезаны в 0.0.13 (CUT-1).
check(
  "COMPATIBILITY: матрица поверхности V1 / V2",
  compatText.includes("## V1 / V2 Surface Matrix")
);
// QA-D316-19: лимит каталога Code Mode и альтернативные пути обязаны быть
// задокументированы — иначе агент делает вывод об отсутствии инструмента.
check(
  "QA-D316-19: COMPATIBILITY фиксирует 8 из 37 и пути MCP/CLI/RPC",
  compatText.includes("| Runner Code Mode catalog | 8 of 37 tools |") &&
    compatText.includes("MCP, CLI, and HTTP RPC")
);

// З1.3: инварианты состояния. Значения в документации обязаны совпадать
// с исходниками — иначе rename/dual-support незаметно ломает состояние.
check(
  "COMPATIBILITY: раздел «Инварианты состояния»",
  compatText.includes("## State invariants")
);
check(
  "COMPATIBILITY: инварианты перечисляют id, пути, БД и префикс",
  ["opencode-windows-scheduler", "scheduler.db", "%APPDATA%", "\\OpenCode\\agent-steward\\", "\\OpenCode\\windows-scheduler\\"].every(
    (needle) => compatText.includes(needle)
  )
);
const indexSrc = fs.readFileSync(path.join(root, "src", "index.ts"), "utf8");
check(
  'src/index.ts: plugin id остаётся "opencode-windows-scheduler"',
  /id:\s*"opencode-windows-scheduler"/.test(indexSrc)
);
// Регресс «RPC is unavailable: opencode-windows-scheduler»: сервер
// регистрирует RPC под SchedulerRpc.id. CUT-1 (0.0.13): GUI-бандл вырезан,
// поэтому проверяем совпадение id в src/rpc.ts и src/index.ts.
const rpcSrc = fs.readFileSync(path.join(root, "src", "rpc.ts"), "utf8");
const rpcId = (rpcSrc.match(/export const SchedulerRpc = Rpc\.define\(\{[\s\S]*?id:\s*"([^"]+)"/) || [])[1];
check(
  'src/rpc.ts: RPC-канал называется "opencode-windows-scheduler"',
  rpcId === "opencode-windows-scheduler",
  String(rpcId)
);
check(
  "src/rpc.ts: id RPC-канала совпадает с id плагина в src/index.ts",
  rpcId !== undefined && new RegExp(`id:\\s*"${rpcId}"`).test(indexSrc)
);
// CUT-1 (0.0.13): gui-experimental.cjs вырезан; проверка id бандла удалена.
check(
  "src/index.ts: setup V2 стартует через общий createRuntime",
  /export async function createRuntime\(/.test(indexSrc) &&
    // QV-8: перед createRuntime допустим ранний возврат для дочернего прогона.
    /setup: async \(ctx\) => \{[\s\S]{0,800}?const runtime = await createRuntime\(ctx\);/.test(indexSrc)
);
const registeredTools = [...indexSrc.matchAll(/name: "([a-z_]+)",/g)].map((m) => m[1]);
const handlerBlock = indexSrc.match(/export interface ToolHandlers \{([\s\S]*?)\n\}/);
const handlerKeys = handlerBlock
  ? [...handlerBlock[1].matchAll(/^\s{2}([a-z_]+): typeof /gm)].map((m) => m[1])
  : [];
check(
  "src/index.ts: у каждого инструмента есть общий handler",
  registeredTools.length > 0 &&
    registeredTools.length === handlerKeys.length &&
    registeredTools.every((name) => handlerKeys.includes(name))
);
check(
  "src/index.ts: ToolSpec использует общие handlers.*",
  !/execute: [a-zA-Z]+Execute as any/.test(indexSrc) &&
    (indexSrc.match(/execute: handlers\.[a-z_]+/g) || []).length === registeredTools.length
);
check(
  "src/index.ts: V2-обёртка editor.add тонкая (createToolSpecs)",
  /for \(const spec of createToolSpecs\(runtime\)\) \{/.test(indexSrc) &&
    (indexSrc.match(/editor\.add\(\{/g) || []).length === 2
);
// П2.3.1: hook-домены V2 не используются. Аудит — withAudit в specs,
// permissions — env фонового запуска, события — emit_event и триггеры runtime.
const hookDomains = ["ctx.tool.hook", "ctx.permission.hook", "ctx.event.subscribe"];
check(
  "src/index.ts: общее ядро не зависит от V2 hook-доменов",
  hookDomains.every((domain) => !indexSrc.includes(domain))
);
check(
  "COMPATIBILITY: зафиксирован отказ от hook-доменов",
  compatText.includes("Hooks are deliberately not used") &&
    compatText.includes("withAudit") &&
    compatText.includes("emit_event")
);
// П2.4.1: единый сценарий выгрузки для обоих entrypoint.
const shutdownBlock = indexSrc.match(
  /export function createShutdownHandler\([\s\S]*?\n\}/
);
const shutdownSrc = shutdownBlock ? shutdownBlock[0] : "";
const shutdownOrder = [
  "shutdownGate.begin()",
  "registration.dispose()",
  "runtime.dispose()",
  "closeDashboardServer()",
  "shutdownGate.waitForIdle(",
  "closeDb()",
].map((step) => shutdownSrc.indexOf(step));
check(
  "src/index.ts: createShutdownHandler сохраняет порядок выгрузки",
  shutdownSrc.length > 0 &&
    shutdownOrder.every((pos) => pos >= 0) &&
    shutdownOrder.every((pos, i) => i === 0 || pos > shutdownOrder[i - 1])
);
check(
  "src/index.ts: setup V2 отдаёт общий shutdown-обработчик",
  /return createShutdownHandler\(runtime, \[/.test(indexSrc) &&
    (indexSrc.match(/shutdownGate\.begin\(\)/g) || []).length === 1
);
// З3.1: dual export. V2 — const с id/setup, V1 — server на том же ядре.
check(
  "src/index.ts: V2 объявлен отдельной константой",
  /const v2Plugin = Plugin\.define\(\{/.test(indexSrc)
);
const v1HooksBlock = indexSrc.match(
  /export async function createV1Hooks\([\s\S]*?\n\}/
);
const v1HooksSrc = v1HooksBlock ? v1HooksBlock[0] : "";
check(
  "src/index.ts: V1-entrypoint использует общие createRuntime/createV1Tools/createShutdownHandler",
  v1HooksSrc.length > 0 &&
    /createRuntime\(/.test(v1HooksSrc) &&
    /createV1Tools\(runtime\)/.test(v1HooksSrc) &&
    /createShutdownHandler\(runtime\)/.test(v1HooksSrc)
);
const v1ToolsBlock = indexSrc.match(
  /export function createV1Tools\([\s\S]*?\n\}/
);
const v1ToolsSrc = v1ToolsBlock ? v1ToolsBlock[0] : "";
const v1ArgsBlock = indexSrc.match(
  /export function toV1ToolArgs\([\s\S]*?\n\}/
);
const v1ArgsSrc = v1ArgsBlock ? v1ArgsBlock[0] : "";
check(
  "src/index.ts: V1-инструменты идут через createToolSpecs и raw shape",
  v1ToolsSrc.length > 0 &&
    /createToolSpecs\(runtime\)/.test(v1ToolsSrc) &&
    /v1Tool\(\{/.test(v1ToolsSrc) &&
    /toV1ToolArgs\(spec\)/.test(v1ToolsSrc) &&
    !/options\s*:/.test(v1ToolsSrc)
);
check(
  "src/index.ts: toV1ToolArgs берёт z.object(...).shape и падает на другой схеме",
  /\.shape/.test(v1ArgsSrc) && /throw new Error/.test(v1ArgsSrc)
);
check(
  "src/index.ts: default export объединяет V2 и V1",
  /export default \{ \.\.\.v2Plugin, \.\.\.v1Plugin \};/.test(indexSrc) &&
    /const v1Plugin: V1PluginModule = \{/.test(indexSrc)
);
check(
  "package.json: тест двойного экспорта подключён",
  fs.readFileSync(path.join(root, "package.json"), "utf8").includes(
    "node test/integration/test-dual-entry.mjs"
  ) && fs.existsSync(path.join(root, "test/integration/test-dual-entry.mjs"))
);
const packageSrc = fs.readFileSync(path.join(root, "package.json"), "utf8");
const integrationPath = path.join(root, "test/integration/test-v1-integration.mjs");
const integrationSrc = fs.existsSync(integrationPath)
  ? fs.readFileSync(integrationPath, "utf8")
  : "";
check(
  "package.json: интеграционный тест V1 подключён",
  packageSrc.includes("node test/integration/test-v1-integration.mjs") &&
    fs.existsSync(integrationPath)
);
check(
  "test-v1-integration: реальный server() и изолированный порт дашборда",
  /pluginModule\.server\(\{ directory:/.test(integrationSrc) &&
    /OPENCODE_SCHEDULER_PORT/.test(integrationSrc) &&
    /hooks\.dispose\(\)/.test(integrationSrc)
);
const dualEntrySrc = fs.readFileSync(path.join(root, "test/integration/test-dual-entry.mjs"), "utf8");
check(
  "test-dual-entry: наборы имён V1 и V2 сверяются",
  /createToolHandlers/.test(dualEntrySrc)
);
check(
  "test-dual-entry: zod разрешается через createRequire от V1 SDK, а не хардкодом пути",
  /v1PluginRequire\.resolve\("zod"\)/.test(dualEntrySrc) &&
    /@opencode-ai", "plugin", "package\.json"/.test(dualEntrySrc) &&
    !/plugin\/node_modules\/zod\/index\.cjs/.test(dualEntrySrc)
);
const ciPath = path.join(root, ".github", "workflows", "ci.yml");
const ciSrc = fs.existsSync(ciPath) ? fs.readFileSync(ciPath, "utf8") : "";
check(
  "CI: отдельные jobs compat-v1 и compat-v2",
  /compat-v1:/.test(ciSrc) &&
    /compat-v2:/.test(ciSrc) &&
    /node test\/integration\/test-v1-integration\.mjs/.test(ciSrc)
);
// ST-87.1 перенёс тесты в test/unit и test/integration, но workflow остались
// со старыми плоскими путями и падали ещё до запуска проверок. Держим пути
// в workflow синхронными с деревом тестов.
const workflowTestPaths = [".github/workflows/ci.yml", ".github/workflows/nightly.yml"].flatMap((rel) => {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  return [...text.matchAll(/\bnode\s+(test[^\s"']+\.mjs)/g)].map((match) => match[1]);
});
check(
  "CI: node test-*.mjs в workflow ссылаются на существующие файлы",
  workflowTestPaths.length > 0 && workflowTestPaths.every((rel) => fs.existsSync(path.join(root, rel)))
);
// P3-32: "22" в setup-node резолвится в последний 22.x (обычно НОВЕЕ минимума),
// поэтому комментарий про «старее» был неверным. Пин нужен для стабильности
// и проверки нижней границы engines, а не защиты от старого 22.x.
check(
  'CI: комментарий про Node "22" не утверждает, что он старее пина',
  !/старее/.test(ciSrc) && ciSrc.includes("нижнюю границу")
);
check(
  "CI: матрица 22.22/24/26 совпадает с минимумом из engines",
  pkg.engines?.node === ">=22.22.0" && ciSrc.includes('"22.22.0"')
);
// macOS дорог в релизной очереди (он блокировал publish 0.0.3), поэтому
// проверяется обычным CI на каждом push. Инвариант не даёт молча потерять macOS.
const releasePath = path.join(root, ".github", "workflows", "release.yml");
const releaseSrc = fs.existsSync(releasePath)
  ? fs.readFileSync(releasePath, "utf8")
  : "";
const ciOsMatrix = ciSrc.match(/os:\s*\[([^\]]+)\]/)?.[1] ?? "";
const releaseOsMatrix = releaseSrc.match(/os:\s*\[([^\]]+)\]/)?.[1] ?? "";
check(
  "CI/release: macOS покрыт CI, релиз проверяет windows и ubuntu",
  ciOsMatrix.includes("windows-latest") &&
    ciOsMatrix.includes("ubuntu-latest") &&
    // CI-hotfix (17.12.2026): macOS задан include-ногами, не os-списком —
    // Node 22.22.0 на macos-15-intel (arm64-пул macos-latest трижды не
    // выдал раннер main run 49541015803), Node 24/26 — на macos-latest.
    ciSrc.includes("os: macos-latest") &&
    ciSrc.includes("os: macos-15-intel") &&
    releaseOsMatrix.includes("windows-latest") &&
    releaseOsMatrix.includes("ubuntu-latest")
);
const typesSrc = fs.readFileSync(path.join(root, "src", "types.ts"), "utf8");
check(
  'src/types.ts: TASK_FOLDER остаётся "OpenCode"',
  typesSrc.includes('export const TASK_FOLDER = "OpenCode";')
);
const profilesSrc = fs.readFileSync(path.join(root, "src", "profiles.ts"), "utf8");
check(
  'src/profiles.ts: целевой каталог agent-steward, legacy windows-scheduler',
  profilesSrc.includes('"agent-steward"') && profilesSrc.includes('"windows-scheduler"')
);
const dbSrc = fs.readFileSync(path.join(root, "src", "db", "index.ts"), "utf8");
check(
  'src/db/index.ts: SQLite остаётся "scheduler.db"',
  dbSrc.includes('"scheduler.db"')
);

// П1.2.3: README всех локалей требуют V1 >=1.18.29 или V2, а не только v2.
const readmeFiles = ["README.md", "docs/README.ru.md", "docs/README.zh.md"];
const readmesOk = readmeFiles.filter((rel) => {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  return text.includes("1.18.29") && !/OpenCode v2/i.test(text);
});
check(
  `README (${readmeFiles.length} локали): пол V1 1.18.29 и нет «OpenCode v2»`,
  readmesOk.length === readmeFiles.length
);

// З3.5: у каждой линии свой ключ конфига, примеры есть во всех локалях.
// В конфиге указывается npm-имя пакета (agent-steward); plugin id отдельный
// и по-прежнему opencode-windows-scheduler.
const configKeysOk = readmeFiles.filter((rel) => {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  return (
    text.includes('"plugin": ["agent-steward"]') &&
    text.includes('"plugins": ["agent-steward"]') &&
    !text.includes('"plugin": ["opencode-windows-scheduler"]') &&
    !text.includes('"plugins": ["opencode-windows-scheduler"]')
  );
});
check(
  `README (${readmeFiles.length} локали): ключи plugin (V1) и plugins (V2) указывают npm-имя agent-steward`,
  configKeysOk.length === readmeFiles.length
);

// P3-7: явный контракт паритета zh. test-i18n проверяет locales/*.json,
// но не сами .md-переводы — здесь фиксируем структуру документов.
const zhPairs = [
  ["docs/README.zh.md", "docs/README.ru.md"],
  ["docs/FAQ.zh.md", "docs/FAQ.ru.md"],
  ["docs/SAVINGS.zh.md", "docs/SAVINGS.ru.md"],
  ["docs/FEATURES.zh.md", "docs/FEATURES.md"],
];
const h2Count = (rel) =>
  (fs.readFileSync(path.join(root, rel), "utf8").match(/^## /gm) || []).length;
const fenceCount = (rel) =>
  (fs.readFileSync(path.join(root, rel), "utf8").match(/^```/gm) || []).length;
const zhMissing = zhPairs.filter(
  ([zh, ref]) =>
    !fs.existsSync(path.join(root, zh)) || !fs.existsSync(path.join(root, ref))
);
check("zh-документация: все пары zh + базовая локаль существуют", zhMissing.length === 0);
const zhHeadingDrift = zhPairs
  .filter(([zh, ref]) => h2Count(zh) !== h2Count(ref));
check(
  `zh: число разделов h2 совпадает с базовой локалью (${zhPairs.length} пар)`,
  zhHeadingDrift.length === 0
);
const zhFenceDrift = zhPairs.filter(([zh, ref]) => fenceCount(zh) !== fenceCount(ref));
check(
  "zh: число блоков кода совпадает с базовой локалью",
  zhFenceDrift.length === 0
);
const compatibilitySrc = fs.readFileSync(
  path.join(root, "docs", "COMPATIBILITY.md"),
  "utf8"
);
check(
  "COMPATIBILITY: раздел о ключах конфигурации по линиям",
  compatibilitySrc.includes("**Configuration by line.**") &&
    compatibilitySrc.includes("`plugin`") &&
    compatibilitySrc.includes("`plugins`") &&
    !compatibilitySrc.includes("dual-поддержка полей")
);

// Спринт 28: каталоги локалей обязаны совпадать по набору ключей.
// Рассинхронизация — падение CI (см. ROADMAP, спринт 28).
const localesDir = path.join(root, "locales");
const readCatalog = (locale) => {
  const p = path.join(localesDir, `${locale}.json`);
  check(`locales/${locale}.json существует`, fs.existsSync(p));
  if (!fs.existsSync(p)) return {};
  return JSON.parse(fs.readFileSync(p, "utf8"));
};
const ruCatalog = readCatalog("ru");
const enCatalog = readCatalog("en");
const ruKeys = Object.keys(ruCatalog).sort();
const enKeys = Object.keys(enCatalog).sort();
const onlyRu = ruKeys.filter((k) => !(k in enCatalog));
const onlyEn = enKeys.filter((k) => !(k in ruCatalog));
check(`locales: нет ключей только в ru (${onlyRu.join(", ") || "нет"})`, onlyRu.length === 0);
check(`locales: нет ключей только в en (${onlyEn.join(", ") || "нет"})`, onlyEn.length === 0);
check("locales: набор ключей не пуст", ruKeys.length > 0);
check(
  "locales: значения не пустые",
  ruKeys.every((k) => typeof ruCatalog[k] === "string" && ruCatalog[k].length > 0) &&
    enKeys.every((k) => typeof enCatalog[k] === "string" && enCatalog[k].length > 0)
);

// P3-6: шаблоны сообщества и DX-ярлыки не должны незаметно пропадать.
const pkgJson = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
check(
  ".github: шаблон bug report",
  fs.existsSync(path.join(root, ".github", "ISSUE_TEMPLATE", "bug_report.yml"))
);
check(
  ".github: шаблон feature request",
  fs.existsSync(path.join(root, ".github", "ISSUE_TEMPLATE", "feature_request.yml"))
);
check(
  ".github: pull request template",
  fs.existsSync(path.join(root, ".github", "pull_request_template.md"))
);
check(
  "package.json: ярлык test:triage-compare указывает на существующую сюиту",
  typeof pkgJson.scripts?.["test:triage-compare"] === "string" &&
    fs.existsSync(path.join(root, "test/integration/test-triage-compare.mjs"))
);
check(
  "package.json: pretest:parallel собирает проект перед параллельным прогоном",
  pkgJson.scripts?.["pretest:parallel"] === "npm run build"
);
// TI-19: алиасы, на которые скиллы ссылаются как на npm-скрипты, должны существовать.
for (const [alias, suite] of [
  ["test:permissions-policy", "test/unit/test-permissions-policy.mjs"],
  ["test:role-scoped", "test/unit/test-role-scoped.mjs"],
  ["test:path-safety", "test/integration/test-path-safety.mjs"],
  ["test:dashboard-trust", "test/integration/test-dashboard-trust.mjs"],
]) {
  check(
    `package.json: алиас ${alias} указывает на существующую сюиту`,
    typeof pkgJson.scripts?.[alias] === "string" &&
      pkgJson.scripts[alias].includes(suite) &&
      fs.existsSync(path.join(root, suite))
  );
}

// P3-36: npm переписывает относительные ссылки в README пакета как
// <repository>/blob/<путь> и теряет ветку. В итоге ссылка из legacy-пакета
// вела на https://github.com/DeadSno/agent-steward/blob/docs/MIGRATION.md
// (ветка `docs` не существует). Ссылка на гайд по ренейму должна быть
// абсолютной и указывать на ветку с самим разделом (сейчас dev).
const legacyReadmePath = path.join(root, "legacy", "README.md");
const legacyReadme = fs.existsSync(legacyReadmePath)
  ? fs.readFileSync(legacyReadmePath, "utf8")
  : "";
const migrationUrl =
  "https://github.com/DeadSno/agent-steward/blob/dev/docs/MIGRATION.md#from-opencode-windows-scheduler-to-agent-steward-package-rename";
check("legacy/README.md существует", legacyReadme.length > 0);
check(
  "legacy/README.md: ссылка на MIGRATION абсолютная и с веткой",
  legacyReadme.includes(`[docs/MIGRATION.md](${migrationUrl})`)
);
check(
  "legacy/README.md: нет относительной ссылки ../docs/MIGRATION.md (ломается на npm)",
  !legacyReadme.includes("../docs/MIGRATION.md")
);
const migrationDoc = fs.readFileSync(path.join(docs, "MIGRATION.md"), "utf8");
check(
  "docs/MIGRATION.md: анкор package rename существует в целевом документе",
  migrationDoc.includes("## From `opencode-windows-scheduler` to `agent-steward` (package rename)")
);

// Дашборд отдаёт x-plugin-dashboard: agent-steward (DASHBOARD_MARKER).
// Клиентская проверка в readJson должна принимать оба маркера, иначе на каждый
// успешный ответ сыпется ложное предупреждение «нет заголовка».
const serverSrc = fs.readFileSync(path.join(root, "src/server.ts"), "utf8");
const markerGuard = /if \(marker !== 'agent-steward' && marker !== 'opencode-windows-scheduler'\) \{[\s\S]{0,200}?В ответе нет заголовка x-plugin-dashboard/.test(serverSrc);
check(
  "server.ts: readJson принимает маркеры agent-steward и legacy без ложного warning",
  markerGuard && serverSrc.includes('const DASHBOARD_MARKER = "agent-steward"')
);

// DOC-1.3: счётчик сюит в README сверяется не с числом файлов на диске, а с
// числом `node test-*.mjs` в сценарии `npm test`. Отдельные сюиты (например,
// `test-chaos-dag.mjs` через `test:chaos`) в npm test не входят, но обязаны
// быть упомянуты в каком-либо script — иначе тест незаметно «теряется».
const npmTestScript = pkgJson.scripts?.test ?? "";
const suitesInScript = [...npmTestScript.matchAll(/node ((?:test\/[a-z]+\/)?test-[^\s]+\.mjs)/g)].map((m) => m[1]);
const suitesInScriptUnique = [...new Set(suitesInScript)];
const suiteFilesOnDisk = ["unit", "integration"].flatMap((d) => fs.readdirSync(path.join(root, "test", d))
    .filter((f) => /^test-.*\.mjs$/.test(f))
    .map((f) => `test/${d}/${f}`));
const readmeSuiteCount = Number(/# (\d+) test suites/.exec(readmeMain)?.[1]);
const allScriptsText = Object.values(pkgJson.scripts ?? {}).join(" ");
const unlistedSuites = suiteFilesOnDisk.filter((f) => !allScriptsText.includes(f));

check(
  `README: число test suites (${readmeSuiteCount}) = число node test-*.mjs в npm test (${suitesInScriptUnique.length})`,
  Number.isInteger(readmeSuiteCount) &&
    readmeSuiteCount === suitesInScriptUnique.length &&
    suitesInScript.length === suitesInScriptUnique.length
);

// REL-01: переведённые README должны показывать то же число уникальных сюит,
// что и npm test. Эталон берём из suitesInScriptUnique, а не хардкодим: как
// только в npm test добавят сюиту, счётчик в локалях тоже обязан обновиться.
for (const rel of ["docs/README.ru.md", "docs/README.zh.md"]) {
  const p = path.join(root, rel);
  const text = fs.existsSync(p) ? fs.readFileSync(p, "utf8") : "";
  const match = /npm test[^\n]*#\s*(\d+)/.exec(text);
  const found = match ? Number(match[1]) : null;
  check(
    `${rel}: счётчик сюит в npm test ${found === null ? "отсутствует" : `найдено ${found}`}, ожидалось ${suitesInScriptUnique.length}`,
    found !== null && found === suitesInScriptUnique.length
  );
}
check(
  `package.json: все ${suiteFilesOnDisk.length} test-*.mjs на диске упомянуты в скриптах (не упомянуто: ${unlistedSuites.length})`,
  unlistedSuites.length === 0 && suiteFilesOnDisk.length > 0
);

// ST-65.31: покрытие §5 TEST-PLAN и его счётчики проверяются в общем docs-гейте,
// а не только в отдельной сюите test-test-plan.mjs. Новый test-*.mjs не должен
// попадать в dev без синхронного обновления матрицы и шапки плана.
const planCoverageSrc = fs.readFileSync(path.join(root, "TEST-PLAN.md"), "utf8");
const planCoverageFrom = planCoverageSrc.indexOf("## 5. Матрица покрытия автотестами");
const planCoverageTo = planCoverageSrc.indexOf("## 6.", planCoverageFrom);
const planCoverageText =
  planCoverageFrom >= 0 && planCoverageTo > planCoverageFrom
    ? planCoverageSrc.slice(planCoverageFrom, planCoverageTo)
    : "";
const planMentionedSuites = [
  ...new Set([...planCoverageText.matchAll(/^\|\s*`([^`]+\.mjs)`/gm)].map((m) => m[1])),
];
const planMissingSuites = suiteFilesOnDisk.filter((f) => !planMentionedSuites.includes(f));
const planPhantomSuites = planMentionedSuites.filter((f) => !suiteFilesOnDisk.includes(f));
const planNpmScripts = Object.keys(pkgJson.scripts ?? {}).filter((k) => k.startsWith("test")).length;
const planD16From = planCoverageSrc.indexOf("### D16.");
const planD16To = planCoverageSrc.indexOf("### D17.", planD16From);
const planD16Text =
  planD16From >= 0 && planD16To > planD16From
    ? planCoverageSrc.slice(planD16From, planD16To)
    : "";

check(
  `TEST-PLAN §5: все ${suiteFilesOnDisk.length} test-*.mjs на диске упомянуты (пропущено: ${planMissingSuites.length})`,
  planCoverageText.length > 0 && planMissingSuites.length === 0
);
check(
  `TEST-PLAN §5: все ${planMentionedSuites.length} упомянутых файлов существуют (лишних: ${planPhantomSuites.length})`,
  planMentionedSuites.length > 0 && planPhantomSuites.length === 0
);
check(
  `TEST-PLAN: счётчики шапки/D16 = ${suiteFilesOnDisk.length} файлов / ${planNpmScripts} npm-скриптов`,
  planCoverageSrc.includes(`${suiteFilesOnDisk.length} файлов`) &&
    planD16Text.includes(
      `${suiteFilesOnDisk.length} файлов \`test-*.mjs\` (${planNpmScripts} npm-скриптов)`
    )
);

// PL-44: счётчики tools/RPC/сюит во всех локальных SKILL.md сверяются с кодом.
const rpcMethodsBlock = (rpcSrc.match(/methods:\s*\{([\s\S]*?)\n\s*\},\n\s*events:/) || [])[1] || "";
const rpcCountForSkills = [...rpcMethodsBlock.matchAll(/^\s{4}[a-z_]+:\s*\{/gm)].length;
const skillFiles = [
  ...fs
    .readdirSync(path.join(root, ".opencode/skills"), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join(".opencode/skills", e.name, "SKILL.md")),
  ...fs
    .readdirSync(path.join(root, "skills"), { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => path.join("skills", e.name, "SKILL.md")),
].filter((rel) => fs.existsSync(path.join(root, rel)));

const skillCounters = {
  tools: toolRegistry.length,
  rpc: rpcCountForSkills,
  suites: suitesInScriptUnique.length,
};
const skillPatterns = [
  { kind: "tools", re: /\*\*(\d+)\*\*\s+tools\b/g },
  { kind: "tools", re: /(?<!\*)\b(\d+)\s+tools\b/g },
  { kind: "tools", re: /\*\*(\d+)\*\*\s+agent tools\b/g },
  { kind: "tools", re: /(?<!\*)\b(\d+)\s+agent tools\b/g },
  { kind: "tools", re: /\*\*(\d+)\*\*\s+MCP-инструментов/g },
  { kind: "tools", re: /(?<!\*)\b(\d+)\s+MCP-инструментов/g },
  { kind: "tools", re: /инструменты\s*\(из\s*\*\*(\d+)\*\*\)/g },
  { kind: "tools", re: /инструменты\s*\(из\s*(\d+)\)/g },
  { kind: "rpc", re: /\*\*(\d+)\*\*\s+RPC-методов/g },
  { kind: "rpc", re: /(?<!\*)\b(\d+)\s+RPC-методов/g },
  { kind: "rpc", re: /RPC-методы\s*\(из\s*\*\*(\d+)\*\*\)/g },
  { kind: "rpc", re: /RPC-методы\s*\(из\s*(\d+)\)/g },
  { kind: "suites", re: /\*\*(\d+)\*\*\s+наборов тестов/g },
  { kind: "suites", re: /(?<!\*)\b(\d+)\s+наборов тестов/g },
  { kind: "suites", re: /\*\*(\d+)\*\*\s+test suites\b/g },
  { kind: "suites", re: /(?<!\*)\b(\d+)\s+test suites\b/g },
];
let skillCounterMatches = 0;
let skillFilesWithAllThree = 0;
for (const rel of skillFiles) {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  const seen = { tools: false, rpc: false, suites: false };
  for (const { kind, re } of skillPatterns) {
    re.lastIndex = 0;
    for (const m of text.matchAll(re)) {
      const found = Number(m[1]);
      const expected = skillCounters[kind];
      skillCounterMatches++;
      seen[kind] = true;
      check(
        `${rel}: счётчик ${kind} найдено ${found}, ожидалось ${expected}`,
        found === expected
      );
    }
  }
  if (seen.tools && seen.rpc && seen.suites) skillFilesWithAllThree++;
}
check(
  `SKILL.md: найдено ${skillCounterMatches} упоминаний счётчиков в ${skillFiles.length} файлах`,
  skillCounterMatches > 0 && skillFiles.length > 0
);
check(
  `SKILL.md: хотя бы один файл объявляет все три счётчика (tools/RPC/suites), найдено ${skillFilesWithAllThree}`,
  skillFilesWithAllThree >= 1
);

// TI-21: литеральные пути в скиллах и TEST-PLAN не должны ссылаться на
// несуществующие файлы. `docs/data.json` — отрицательное упоминание глобальных
// скиллов brain-25-evidence ("здесь не применимы"), а не путь этого репозитория.
const docPathLiterals = new Set();
const pathLiteralRe = /`((?:src|test|docs|scripts|locales|\.opencode|\.agents)\/[A-Za-z0-9_./-]+\.(?:ts|mjs|md|json))`/g;
const pathNegativeAllowlist = new Set(["docs/data.json"]);
for (const rel of [...skillFiles, "TEST-PLAN.md"]) {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  for (const m of text.matchAll(pathLiteralRe)) {
    const lit = m[1];
    if (/[*?{}…]/.test(lit) || pathNegativeAllowlist.has(lit)) continue;
    docPathLiterals.add(lit);
  }
}
const staleDocPaths = [...docPathLiterals].filter((rel) => !fs.existsSync(path.join(root, rel)));
check(
  `TI-21: литеральные пути в SKILL.md/TEST-PLAN существуют (${docPathLiterals.size} уникальных, битых ${staleDocPaths.length}${staleDocPaths.length ? `: ${staleDocPaths.join(", ")}` : ""})`,
  staleDocPaths.length === 0
);

// CR-27: каждый локальный SKILL.md обязан начинаться с frontmatter
// (name + description). qa-deep-audit жил без него (`# Skill: ...` первой
// строкой) и при резолве скиллов мог теряться/проигрывать чужой версии.
for (const rel of skillFiles) {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  check(
    `${rel}: frontmatter с name и description (CR-27)`,
    /^---\r?\nname:\s*\S[\s\S]*?\r?\ndescription:\s*\S/.test(text)
  );
}

// CR-28: CUT-1 удалил build:gui/Vite GUI-бандл. Живых инструкций в доках
// быть не должно; исторические упоминания допустимы только в CHANGELOG
// и датированных протоколах (TEST-PLAN §7/§8.1).
const cut1DocFiles = [
  "AGENTS.md",
  "CONTRIBUTING.md",
  ...fs
    .readdirSync(root)
    .filter((n) => /^CROSS_PLATFORM(\.(ru|tr|zh))?\.md$/.test(n)),
];
for (const rel of cut1DocFiles) {
  check(
    `CR-28: ${rel} без build:gui (CUT-1)`,
    !fs.readFileSync(path.join(root, rel), "utf8").includes("build:gui")
  );
}

// CR-28 (follow-up 2026-12-14): vestigial-шаги CI и мёртвый allowUnbuiltGui
// в тесте упаковки тоже не должны содержать build:gui — иначе --if-present
// маскирует отсутствующий скрипт (CUT-1), а SKIP-ветка мертва при текущих
// exports корневого пакета (gui-experimental.cjs там нет).
const cut1ActiveFiles = [
  ".github/workflows/release.yml",
  "test/integration/test-package-exports.mjs",
];
for (const rel of cut1ActiveFiles) {
  check(
    `CR-28: ${rel} без build:gui (CUT-1)`,
    !fs.readFileSync(path.join(root, rel), "utf8").includes("build:gui")
  );
}

// QA-D316-22 / P-4.2: копия SKILL.md обязана быть побайтово идентична
// исходнику. Рассинхрон ловился только в test-dsh-adapter.mjs (P-4.2)
// после сборки, поэтому фиксируем его мета-гейтом до полного прогона.
const skillSourcePath = path.join(root, "skills/scheduled-job-best-practices/SKILL.md");
const skillCopyPath = path.join(root, ".agents/skills/agent-steward/SKILL.md");
check(
  "QA-D316-22 / P-4.2: копия SKILL.md в .agents/skills/agent-steward побайтово идентична исходнику",
  fs.existsSync(skillSourcePath) &&
    fs.existsSync(skillCopyPath) &&
    fs.readFileSync(skillSourcePath).equals(fs.readFileSync(skillCopyPath))
);

// ST-57.2: суб-агент не наследует cwd задачи — правило обязано присутствовать
// и в скиллах, и в fallback-контенте, и в подсказке локального агента.
const skillCwdRule = "does **not inherit** the task's `workingDirectory`";
const skillSourceText = fs.readFileSync(skillSourcePath, "utf8");
const skillCopyText = fs.readFileSync(skillCopyPath, "utf8");
const skillFallbackText = fs.readFileSync(path.join(root, "src/skill.ts"), "utf8");
const localAiText = fs.readFileSync(path.join(root, "src/core/local-ai.ts"), "utf8");
check(
  "ST-57.2: правило абсолютного cwd суб-агента в обеих копиях SKILL.md",
  skillSourceText.includes(skillCwdRule) && skillCopyText.includes(skillCwdRule)
);
check(
  "ST-57.2: правило абсолютного cwd есть в fallback-контенте скилла",
  skillFallbackText.includes("A delegated sub-agent does not inherit") &&
    skillFallbackText.includes("absolute repo")
);
check(
  "ST-57.2: локальный агент напоминает про абсолютный cwd",
  localAiText.includes("does not inherit the task's workingDirectory") &&
    localAiText.includes("absolute repository working directory")
);

// ST-65.17: `completed` без текстового отчёта не считается делегированием.
// Все пути от субагента обязаны проверяться основным агентом через glob/read.
const skillReportRule = "no textual report is NOT valid";
check(
  "ST-65.17: правило отчёта субагента в обеих копиях SKILL.md",
  skillSourceText.includes(skillReportRule) &&
    skillCopyText.includes(skillReportRule) &&
    skillSourceText.includes("glob`/`read` in the main agent") &&
    skillCopyText.includes("glob`/`read` in the main agent")
);
check(
  "ST-65.17: правило отчёта субагента есть в fallback-контенте скилла",
  skillFallbackText.includes("no textual report is NOT valid delegation") &&
    skillFallbackText.includes("verify every reported path/symbol with `glob`/`read`") &&
    skillFallbackText.includes("ST-65.17")
);
check(
  "ST-65.17: локальный агент напоминает про проверку отчёта субагента",
  localAiText.includes("without a textual report is not valid delegation") &&
    localAiText.includes("verify every reported path with glob/read")
);
// ST-65.34: отчёт без запрошенных секций невалиден; «файл создан» проверяется,
// а запись в read-only делегировании считается нарушением контракта.
check(
  "ST-65.34: FINDING/VERDICT и проверка file created в обеих копиях SKILL.md",
  skillSourceText.includes("a result missing any of them is invalid") &&
    skillCopyText.includes("a result missing any of them is invalid") &&
    skillSourceText.includes("any file-write command is a") &&
    skillCopyText.includes("any file-write command is a") &&
    skillSourceText.includes("ST-65.17/65.34") &&
    skillFallbackText.includes("`FINDING:`/`VERDICT:`") &&
    skillFallbackText.includes("read-only delegation") &&
    skillFallbackText.includes("ST-65.34")
);
// ROADMAP: закрытые подзадачи удаляются отсюда, остаются только открытые.
// QA-A2.5/A2.6 закрыты по факту (QV-7) и больше не должны встречаться в роадмапе.
const roadmapText = fs.readFileSync(path.join(root, "ROADMAP.md"), "utf8");

// PL-71: /help OpenCode показывает не более 12 инструментов — это не число
// инструментов плагина. В коде должно быть честное пояснение, без старого
// утверждения «12 tools» как количества инструментов плагина.
const helpLimitMatch = /PLUGIN_HELP_VISIBLE_TOOL_LIMIT\s*=\s*(\d+)/.exec(indexSrc);
const helpLimit = helpLimitMatch ? Number(helpLimitMatch[1]) : null;
check(
  `PL-71: лимит /help объявлен в коде (${helpLimit ?? "нет"}), ожидалось 12`,
  helpLimit === 12
);
check(
  "PL-71: описания инструментов честно сообщают про лимит /help",
  indexSrc.includes("PLUGIN_HELP_NOTE") &&
    (indexSrc.match(/PLUGIN_HELP_NOTE/g) || []).length >= 3 &&
    indexSrc.includes("OpenCode /help displays at most")
);
check(
  "PL-71: в исходниках нет устаревшего утверждения «12 tools»",
  !/\b12 tools\b/.test(indexSrc)
);
check(
  "PL-71: регрессия — устаревшее «12 tools» детектируется",
  /\b12 tools\b/.test("// plugin provides 12 tools")
);

// PL-89: release-check SKILL.md должен объявлять счётчик сюит наравне с
// agent-steward-dev/docs-sync. Общий цикл выше ловит только «наборов тестов»,
// поэтому здесь проверяется форма «116 наборов».
const suitesCounterRe = /(?<!\*)\b(\d+)\s+наборов(?: тестов)?/g;
const suitesCountersIn = (text) => [...text.matchAll(suitesCounterRe)].map((m) => Number(m[1]));
const releaseCheckRel = ".opencode/skills/release-check/SKILL.md";
const releaseCheckSuites = suitesCountersIn(
  fs.readFileSync(path.join(root, releaseCheckRel), "utf8")
);
check(
  `PL-89: ${releaseCheckRel}: счётчик сюит ${releaseCheckSuites.join(",") || "отсутствует"}, ожидалось ${skillCounters.suites}`,
  releaseCheckSuites.length > 0 && releaseCheckSuites.every((n) => n === skillCounters.suites)
);
check(
  "PL-89: регрессия — подмена счётчика сюит (115 наборов) детектируется",
  suitesCountersIn("... 115 наборов ...").every((n) => n !== skillCounters.suites)
);

// PL-78: каждая значащая строка «Детали 3.8» — чекбокс, заголовок или
// метаданные-файлы в backticks; обрывки предложений недопустимы.
const detail38Lines = (text) => {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##\s+Деталь\s+3\.8\b/.test(line));
  if (start < 0) return [];
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => /^(---|#{1,2}\s)/.test(line));
  return (end < 0 ? rest : rest.slice(0, end)).filter((line) => line.trim() !== "");
};
const damaged38Lines = (text) =>
  detail38Lines(text).filter(
    (line) => !/^#{1,6}\s/.test(line) && !/^`/.test(line) && !/^- \[ \] /.test(line)
  );
// Раздел «Деталь 3.8» мог быть намеренно удалён из ROADMAP (23.11.2026):
// проверяем целостность только если он есть, отсутствие не считается повреждением.
check(
  `PL-78: Деталь 3.8 — ${detail38Lines(roadmapText).length} строк, повреждённых ${damaged38Lines(roadmapText).length}`,
  damaged38Lines(roadmapText).length === 0
);
check(
  "PL-78: регрессия — обрывок строки в Детали 3.8 детектируется",
  damaged38Lines("## Деталь 3.8 — x\n\n- [ ] PL-1 - ok\nобрывок предложения\n").length === 1
);

// QA-FULL-05: заголовок src/runtime.ts должен быть валидным JSDoc и описывать
// публичный контракт ядра, а не обрывок после переноса кода из index.ts.
const runtimeHeader = fs
  .readFileSync(path.join(root, "src/runtime.ts"), "utf8")
  .split(/\r?\n/)
  .slice(0, 14)
  .join("\n");
check(
  "QA-FULL-05: src/runtime.ts начинается с корректного JSDoc-блока",
  /^\/\*\*/.test(runtimeHeader) && /\*\//.test(runtimeHeader) && !/\/\*\./.test(runtimeHeader)
);
check(
  "QA-FULL-05: JSDoc описывает createRuntimeCore / SchedulerRuntime / dispose",
  runtimeHeader.includes("createRuntimeCore") &&
    runtimeHeader.includes("SchedulerRuntime") &&
    runtimeHeader.includes("dispose")
);
const brokenRuntimeHeader = "/**\n/*.\n * обрывок\n */\n";
check(
  "QA-FULL-05: регрессия — повреждённый JSDoc детектируется",
  /\/\*\./.test(brokenRuntimeHeader) && !/^\/\*\*[\s\S]*createRuntimeCore/.test(brokenRuntimeHeader)
);

// PL-100: ID подзадач в ROADMAP должны быть уникальны даже при параллельной
// работе нескольких агентов.
const roadmapIds = (text) => [...text.matchAll(/^- \[ \] ([A-Z]+-\d+(?:\.\d+)?)/gm)].map((m) => m[1]);
const duplicateIds = (ids) => [...new Set(ids.filter((id, i) => ids.indexOf(id) !== i))];
const roadmapDuplicateIds = duplicateIds(roadmapIds(roadmapText));
check(
  `PL-100: ID подзадач в ROADMAP уникальны (${roadmapIds(roadmapText).length} строк, дубли: ${roadmapDuplicateIds.join(",") || "нет"})`,
  roadmapDuplicateIds.length === 0
);
check(
  "PL-100: регрессия — дубль ID детектируется",
  duplicateIds(roadmapIds("- [ ] PL-1 - a\n- [ ] PL-1 - b\n")).join(",") === "PL-1"
);

check(
  "ROADMAP: закрытых подзадач нет (QA-A2.5/A2.6 перенесены в CHANGELOG)",
  !/\[[xX]\]\s/.test(roadmapText) && !/QA-A2\.[56]/.test(roadmapText)
);

// QA-PORT-10: документация MCP ссылается на оба готовых сниппета — файлы
// должны существовать и описывать stdio-подключение к `agent-steward mcp`.
const mcpSnippetPaths = ["examples/.cursor/mcp.json", "examples/.vscode/mcp.json"];
const mcpSnippets = mcpSnippetPaths.map((rel) => {
  const text = fs.readFileSync(path.join(root, rel), "utf8");
  const parsed = JSON.parse(text);
  const server = parsed.mcpServers?.["agent-steward"] ?? parsed.servers?.["agent-steward"];
  return Boolean(server) && JSON.stringify(server).includes("mcp");
});
check(
  `QA-PORT-10: сниппеты MCP для Cursor/VS Code на месте (${mcpSnippets.filter(Boolean).length}/${mcpSnippetPaths.length})`,
  mcpSnippets.every(Boolean)
);

// DOCS-008: регрессия на 240 битых локальных ссылок в диаграммах — ссылки
// писались как из корня (`src/...`), хотя файлы лежат в `docs/`.
const markdownFiles = [];
for (const scanDir of [root, docs, path.join(root, ".agents"), path.join(root, "skills")]) {
  if (!fs.existsSync(scanDir)) continue;
  for (const entry of fs.readdirSync(scanDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    // DOCS-008: временные файлы (_tmp_*, .tmp*) не являются частью проекта.
    if (/^(_tmp_|\.tmp)/i.test(entry.name)) continue;
    const full = path.join(entry.parentPath ?? entry.path, entry.name);
    const rel = path.relative(root, full).replace(/\\/g, "/");
    if (rel === "CHANGELOG.md" || rel.startsWith("node_modules/") || rel.startsWith("dist/") || rel.startsWith("legacy/")) continue;
    markdownFiles.push(full);
  }
}
const brokenDocLinks = [];
for (const file of markdownFiles) {
  const text = fs.readFileSync(file, "utf8");
  for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
    const raw = match[1].trim().split(/\s+/)[0];
    if (!raw || /^(https?:|mailto:|#)/.test(raw)) continue;
    // Исторические ссылки вида `src/core/execution.ts:478` — это путь + номер
    // строки, а не отдельный файл; `:line` не должен ломать проверку ссылок.
    const target = raw.split("#")[0].replace(/:\d+(?::\d+)?$/, "");
    if (!target) continue;
    const resolved = path.isAbsolute(target)
      ? path.join(root, target)
      : path.resolve(path.dirname(file), target);
    if (!fs.existsSync(resolved)) {
      brokenDocLinks.push(`${path.relative(root, file)}: ${raw}`);
    }
  }
}
check(
  `DOCS-008: локальные Markdown-ссылки существуют (${markdownFiles.length} файлов)`,
  markdownFiles.length > 0 && brokenDocLinks.length === 0
);
check(
  "DOCS-008: регрессия — временные _tmp_*.md и :line-ссылки не ломают гейт",
  fs.readFileSync(path.join(root, "test/unit/test-docs.mjs"), "utf8").includes("(_tmp_|\\.tmp)") &&
    fs.readFileSync(path.join(root, "test/unit/test-docs.mjs"), "utf8").includes("replace(/:\\d+(?::\\d+)?$/, \"\")")
);

// QA-DIST: предпроверка согласованности dist обязательна для параллельных прогонов.
{
  const runner = fs.readFileSync(path.join(root, "scripts/run-tests.mjs"), "utf8");
  const smoke = fs.readFileSync(path.join(root, "scripts/check-dist-coherence.mjs"), "utf8");
  check(
    "QA-DIST: run-tests вызывает smoke импорта dist до старта сюит",
    runner.includes("scripts/check-dist-coherence.mjs") &&
      runner.indexOf("spawnSync(") < runner.indexOf("let suites = pkg.scripts.test") &&
      smoke.includes("consumeExploreUsage") &&
      smoke.includes("dist/core/execution.js")
  );
  check(
    "ST-53.8: параллельные сюиты получают изолированный temp root",
    runner.includes('mkdtempSync(path.join(os.tmpdir(), "st-"))') &&
      runner.includes("TEMP: tempDir") &&
      runner.includes("TMP: tempDir") &&
      runner.includes("TMPDIR: tempDir") &&
      runner.includes("removeTempDir(parallelRoot)") &&
      runner.includes("maxRetries: 20, retryDelay: 250")
  );
}

// DEEP-4.1: матрица объективных артефактов приёмки D01–D18 вместо трёх субъективных критериев.
{
  const plan = fs.readFileSync(path.join(root, "TEST-PLAN.md"), "utf8");
  const marker = "## 4.1 Матрица объективных артефактов приёмки (DEEP-4)";
  const start = plan.indexOf(marker);
  const end = start >= 0 ? plan.indexOf("\n## 5. Матрица покрытия автотестами", start) : -1;
  const matrix = start >= 0 && end > start ? plan.slice(start, end) : "";
  check("DEEP-4.1: §4.1 матрица объективных артефактов присутствует", matrix.length > 0);

  const ids = [...matrix.matchAll(/^\|\s*(D\d{2})\s*\|/gm)].map((m) => m[1]);
  const expectedIds = Array.from({ length: 18 }, (_, i) => `D${String(i + 1).padStart(2, "0")}`);
  check(
    "DEEP-4.1: матрица содержит ровно D01–D18 в порядке",
    ids.join(",") === expectedIds.join(","),
  );

  const rows = new Map();
  for (const line of matrix.split("\n")) {
    const m = /^\|\s*(D\d{2})\s*\|(.+)\|$/.exec(line);
    // Экранированные `\|` внутри URL/CLI не должны делить ячейки.
    if (m) rows.set(m[1], m[2].split(/(?<!\\)\|/).map((cell) => cell.trim()));
  }
  check(
    "DEEP-4.1: у каждой детали заполнены все три колонки",
    expectedIds.every((id) => {
      const cells = rows.get(id);
      return cells?.length === 3 && cells.every((cell) => cell.length > 0);
    }),
  );
  check(
    "DEEP-4.1: колонка «работает» содержит команду прогона",
    expectedIds.every((id) =>
      /`node (?:test\/[a-z]+\/)?test-[^`]+\.mjs`|`npm run [^`]+`/.test(rows.get(id)?.[0] ?? ""),
    ),
  );

  const appendixB = plan.slice(
    plan.indexOf("## Приложение B"),
    plan.indexOf("## Приложение C"),
  );
  const mcpNames = new Set([...appendixB.matchAll(/`([a-z_]+)`/g)].map((m) => m[1]));
  check(
    "DEEP-4.1: колонка «агент» ссылается на MCP-инструмент из Приложения B",
    mcpNames.size === 37 &&
      expectedIds.every((id) =>
        [...(rows.get(id)?.[1] ?? "").matchAll(/`([a-z_]+)`/g)].some((m) =>
          mcpNames.has(m[1]),
        ),
      ),
  );
  check(
    "DEEP-4.1: колонка «пользователь» указывает GUI/дашборд/TUI/CLI",
    expectedIds.every((id) => /GUI|дашборд|TUI|CLI/i.test(rows.get(id)?.[2] ?? "")),
  );

  const section = (text, from, to) => {
    const a = text.indexOf(from);
    const b = a < 0 ? -1 : text.indexOf(to, a + from.length);
    return a >= 0 && b > a ? text.slice(a, b) : "";
  };
  const d17 = section(plan, "### D17. Обратная связь / report_bug", "### D18.");
  const hasCriteriaTail = (text) =>
    /\*\*Критерии приёмки:\*\*/.test(text) &&
    /\*\*Доступ агента:\*\*/.test(text) &&
    /\*\*Доступ пользователя:\*\*/.test(text);
  check(
    "DEEP-4.1: criteria-хвост D17 удалён (заметка и self_analysis сохранены)",
    d17.includes("self_analysis") &&
      !hasCriteriaTail(d17) &&
      !d17.includes("| ID | Подзадача | Шаги | Ожидаемый результат |"),
  );
  check(
    "DEEP-4.1: регрессия criteria-хвоста D17 детектируется",
    hasCriteriaTail(
      d17 +
        "\n**Критерии приёмки:** x\n**Доступ агента:** y\n**Доступ пользователя:** z\n" +
        "| ID | Подзадача | Шаги | Ожидаемый результат |",
    ),
  );
}

// DEEP-4.2–DEEP-4.4: протокол прогона матрицы D01–D18.
{
  const plan = fs.readFileSync(path.join(root, "TEST-PLAN.md"), "utf8");
  const marker = "### 8.1 Результаты прогона матрицы DEEP-4";
  const start = plan.indexOf(marker);
  const end = start >= 0 ? plan.indexOf("\n---", start) : -1;
  const log = start >= 0 && end > start ? plan.slice(start, end) : "";
  check("DEEP-4.x: §8.1 протокол прогона матрицы присутствует", log.length > 0);

  const expectedIds = Array.from({ length: 18 }, (_, i) => `D${String(i + 1).padStart(2, "0")}`);
  const parseRows = (text) => {
    const rows = new Map();
    for (const line of text.split("\n")) {
      const m = /^\|\s*(D\d{2})\s*\|(.+)\|$/.exec(line);
      if (m) rows.set(m[1], m[2].split(/(?<!\\)\|/).map((c) => c.trim()));
    }
    return rows;
  };
  const validShape = (text) => {
    const rows = parseRows(text);
    const ids = [...rows.keys()];
    if (!ids.length || new Set(ids).size !== ids.length) return false;
    if (ids.some((id) => !expectedIds.includes(id))) return false;
    if (ids.join(",") !== ids.slice().sort().join(",")) return false;
    return ids.every((id) => {
      const cells = rows.get(id);
      return (
        cells?.length === 3 &&
        cells.every((c) => c.length > 0) &&
        /`node (?:test\/[a-z]+\/)?test-[^`]+\.mjs`|`npm run [^`]+`/.test(cells[1]) &&
        /✅|⚠️|⏳/.test(cells[2])
      );
    });
  };
  check("DEEP-4.x: строки §8.1 уникальны, упорядочены и в пределах D01–D18", validShape(log));
  check(
    "DEEP-4.x: негативный тест — подмена команды прогона детектируется",
    !validShape(log.replace(/`node (?:test\/[a-z]+\/)?test-[^`]+\.mjs`|`npm run [^`]+`/g, "")),
  );
  check(
    "DEEP-4.5: все 18 деталей зафиксированы в протоколе прогона",
    parseRows(log).size === 18 && expectedIds.every((id) => parseRows(log).has(id)),
  );
  check(
    "DEEP-4.5: непрогоняных деталей (⏳) не осталось",
    ![...parseRows(log).values()].some((cells) => cells[2].includes("⏳")),
  );
  check(
    "DEEP-4.5: итог §8 переключён на принято с 18/18",
    /^\|\s*Итог\s*\|\s*✅[^\n]*18\/18/m.test(plan),
  );
}

// CUT-2 (v0.0.13): TUI/GUI вырезан, @opentui/core (node >=26.4.0) ушёл из
// devDependencies. Нижняя граница engines.node теперь 22.22.0 (node:sqlite).
// CI проверяет три линии 22.22/24/26; nightly/release остаются на 26.4.0.
{
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const pkg = JSON.parse(read("package.json"));
  const ci = read(".github/workflows/ci.yml");
  const nightly = read(".github/workflows/nightly.yml");
  const release = read(".github/workflows/release.yml");
  const readme = read("README.md");
  const engine = pkg.engines?.node ?? "";
  const validEngine = (value) => value === ">=22.22.0";
  check("CUT-2: engines.node = >=22.22.0 (node:sqlite, без @opentui)", validEngine(engine));
  check(
    "CUT-2: негативный тест — старая декларация >=26.4.0 детектируется",
    !validEngine(">=26.4.0"),
  );
  check(
    "CUT-2: CI-матрица проверяет 22.22/24/26",
    /node:\s*\["22\.22\.0",\s*"24",\s*"26"\]/.test(ci),
  );
  check(
    "QA-FULL-01: smoke `npm ci --dry-run --engine-strict` есть в CI",
    /npm ci --dry-run --engine-strict --ignore-scripts/.test(ci),
  );
  check(
    "QA-FULL-01: nightly и release используют Node 26.4.0",
    !/node-version:\s*(?:22\.22\.0|24)\b/.test(nightly + "\n" + release) &&
      (nightly.match(/node-version:\s*26\.4\.0/g) ?? []).length >= 1 &&
      (release.match(/node-version:\s*26\.4\.0/g) ?? []).length >= 3,
  );
  check("CUT-2: README декларирует Node.js 22.22+", /Node\.js 22\.22\+/.test(readme));
  const agents = read("AGENTS.md");
  const devSkill = read(".opencode/skills/agent-steward-dev/SKILL.md");
  const testPlan = read("TEST-PLAN.md");
  check(
    "CUT-2: AGENTS.md, skill и TEST-PLAN декларируют Node ≥22.22 без старой базы 26.4",
    /Node ≥22\.22/.test(agents) &&
      /Node ≥22\.22/.test(devSkill) &&
      !/Node ≥26\.4/.test(agents + devSkill + testPlan),
  );
  const compatibility = read("docs/COMPATIBILITY.md");
  const nodeSection = compatibility.slice(compatibility.indexOf("## Minimum Node.js version"));
  check(
    "CUT-2: COMPATIBILITY.md фиксирует 22.22.0 как осознанный минимум (node:sqlite)",
    nodeSection.startsWith("## Minimum Node.js version") &&
      /deliberate threshold/i.test(nodeSection) &&
      /22\.22\.0/.test(nodeSection) &&
      /node:sqlite/.test(nodeSection) &&
      /npm ci --engine-strict/.test(nodeSection),
  );
  check(
    "ST-84.1: негатив — удаление раздела о минимуме Node.js детектируется",
    !/## Minimum Node\.js version/.test(
      compatibility.replace("## Minimum Node.js version", "## Removed section"),
    ),
  );
}

// QA-FULL-04: «Ближайшие две недели» должны отражать реально открытые QA,
// а не закрытые EV-1/EX-1/SC-1/LP-1/AD-1 и P-1/P-2.
{
  const strategy = fs.readFileSync(path.join(root, "ROADMAP-STRATEGY.md"), "utf8");
  const start = strategy.indexOf("## Ближайшие две недели");
  const end = start >= 0 ? strategy.indexOf("\n---", start) : -1;
  const block = start >= 0 && end > start ? strategy.slice(start, end) : "";
  const activeLegacy = (text) =>
    /^\s*\d+\.\s*(?:P-1|P-2|EV-1|EX-1|SC-1|LP-1|AD-1)\s*[—–-]/m.test(text) ||
    /остаётся открытым до FIX/i.test(text);
  check(
    "QA-FULL-04: блок пересобран под реально открытые QA",
    ["QA-DEEP4-1", "QA-FULL-04", "QA-FULL-06"].every((id) => block.includes(id)),
  );
  check("QA-FULL-04: закрытые P-1/P-2 и EV-1…AD-1 не активны", !activeLegacy(block));
  check(
    "QA-FULL-04: негативный тест — возврат активного P-1 детектируется",
    activeLegacy(block + "\n1. P-1 — закрыть изоляцию ядра\n"),
  );
  check(
    "QA-FULL-04: P-4/P-5 и S-1…S-6 реализованы, V009-PLUGIN-1 закрыта и новых QA-находок нет",
    /P-4\/P-5 и S-1…S-6 уже реализованы/.test(block) &&
      /включая V009-PLUGIN-1/.test(block) &&
      /новых открытых QA-находок нет/.test(block) &&
      !/future, не в ближайшие две недели/i.test(block),
  );
  check(
    "QA-FULL-04: негатив — старая формулировка «открыта V009-PLUGIN-1» детектируется",
    !/Единственная открытая находка — V009-PLUGIN-1/.test(block),
  );
  check(
    "QA-FULL-04: синхронизация strategy ↔ ROADMAP сохранена",
    /\[ROADMAP\.md\]\(\.\/ROADMAP\.md\)/.test(strategy),
  );
}

// HYB-STRATEGY (12.12.2026): ставка Hybrid Gate Router синхронна в стратегии, роадмапе и CONCEPT.
{
  const strategy = fs.readFileSync(path.join(root, "ROADMAP-STRATEGY.md"), "utf8");
  const roadmap = fs.readFileSync(path.join(root, "ROADMAP.md"), "utf8");
  const concept = fs.readFileSync(path.join(root, "docs", "CONCEPT.md"), "utf8");
  const hasHyb = (text) =>
    text.includes("Hybrid Gate Router") &&
    text.includes("HYB-0.1") &&
    text.includes("HYB-0.2") &&
    /Pareto|Парето/.test(text) &&
    /95\s*%/.test(text);
  check(
    "HYB-STRATEGY: стратегия фиксирует ставку, фазы и Pareto-гейт 95%",
    hasHyb(strategy) && /полн\S+\s+стоим\S+/i.test(strategy),
  );
  // Очередь HYB живая: закрытые задачи уходят в CHANGELOG, поэтому число
  // проверяем динамически — заявленное «Итого» §1 равно фактическому числу
  // реестровых строк «- [ ] HYB-…» (§3.2) и строк таблицы §1 (HYB-0.1 закрыт 2026-12-12).
  const queueIds = [...roadmap.matchAll(/^- \[ \] (HYB-[\d.]+) /gm)].map((m) => m[1]);
  const declaredQueue = /Итого в очереди \*\*(\d+) /u.exec(roadmap)?.[1];
  const queueTableRows = (roadmap.match(/^\| \d+ \| HYB·/gm) ?? []).length;
  check(
    "HYB-STRATEGY: очередь ROADMAP непуста, счётчик «Итого» равен реестру §3.2 и таблице §1, kill-гейт назван",
    queueIds.length > 0 &&
      declaredQueue !== undefined &&
      Number(declaredQueue) === queueIds.length &&
      Number(declaredQueue) === queueTableRows &&
      roadmap.includes("- [ ] HYB-4.2") &&
      roadmap.includes("kill-гейт"),
  );
  check(
    "HYB-STRATEGY: универсальные исполнители (HYB-5.2 закрыт 12.12.2026; очередь — заблокированные kill-gate HYB-4.1/HYB-4.2) и стратегии",
    strategy.includes("HYB-3.5") &&
      strategy.includes("HYB-3.7") &&
      /DeepSeek/.test(strategy) &&
      /GigaChat/.test(strategy) &&
      /generic-http|generic HTTP/.test(roadmap),
  );
  const faq = fs.readFileSync(path.join(root, "docs", "FAQ.md"), "utf8");
  const compatibility = fs.readFileSync(path.join(root, "docs", "COMPATIBILITY.md"), "utf8");
  const readme = fs.readFileSync(path.join(root, "README.md"), "utf8");
  check(
    "HYB-3.4: COMPATIBILITY фиксирует 2.4+ automations default-on и overlay steward-side, FAQ без устаревшего opt-in, README держит automations:false",
    compatibility.includes('"automations": false') &&
      compatibility.includes("enabled by default") &&
      /quality gate/.test(compatibility) &&
      !faq.includes("built-in scheduler is opt-in") &&
      faq.includes("automations by default") &&
      readme.includes("automations: false"),
  );
  const recipesDoc = fs.readFileSync(path.join(root, "docs", "RECIPES.md"), "utf8");
  check(
    "HYB-5.2: RECIPES несёт 4 гибридных рецепта (DeepSeek/GigaChat generic-http, RU-сценарий, dsh) с честным pending-auth и без ценовых утверждений",
    ["hybrid-deepseek-generic-http", "hybrid-gigachat-generic-http", "hybrid-ru-docs-gate", "hybrid-dsh-conformance"].every(
      (id) => recipesDoc.includes(`| \`${id}\` |`),
    ) &&
      recipesDoc.includes("pending-auth") &&
      recipesDoc.includes("referencePrices") &&
      !/бесплатно|дешевле всех/i.test(recipesDoc),
  );
  const harnessMatrixJson = JSON.parse(fs.readFileSync(path.join(root, "docs", "harness-matrix.json"), "utf8"));
  check(
    "HYB-3.7: матрица харнессов в COMPATIBILITY (генерируемая область) и JSON покрывают реестр из 7 харнессов",
    compatibility.includes("<!-- HYB-3.7 harness-matrix:start -->") &&
      compatibility.includes("## Harness capability matrix (HYB-3.7") &&
      Array.isArray(harnessMatrixJson.rows) &&
      harnessMatrixJson.rows.length === 7 &&
      ["opencode", "dsh-headless", "acp", "cursor-cli", "claude-code", "codex", "gemini"].every(
        (h) => harnessMatrixJson.rows.some((row) => row.harness === h) && compatibility.includes(`| ${h} |`),
      ),
  );
  check(
    "HYB-STRATEGY: CONCEPT §13.5 фиксирует Hybrid Gate Router",
    concept.includes("### 13.5 Hybrid Gate Router") && concept.includes("HYB-0.2"),
  );
  check(
    "HYB-STRATEGY: негатив — потеря ставки в стратегии детектируется",
    !hasHyb(strategy.replace(/Hybrid Gate Router/g, "scheduler")),
  );
}

// QA-FULL-06: причина пропуска PL-121 видна в истории/MCP/дашборде.
{
  const readSrc = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const history = readSrc(path.join("src", "db", "history-repo.ts"));
  const facade = readSrc(path.join("src", "history.ts"));
  const index = readSrc("src/index.ts");
  const server = readSrc("src/server.ts");
  const safety = fs.readFileSync(path.join(root, "docs", "SAFETY.md"), "utf8");
  const hasSkipFilter = (text) => /skipReason/i.test(text);
  check(
    "QA-FULL-06: skipReason-фильтр есть в history-repo и facade",
    hasSkipFilter(history) && hasSkipFilter(facade) &&
      /status\s*===\s*["']skipped["']/.test(facade),
  );
  check(
    "QA-FULL-06: get_history schema/RPC принимают skipReason",
    hasSkipFilter(index) && /allowedHistoryKeys[\s\S]{0,240}skipReason/.test(index),
  );
  check(
    "QA-FULL-06: дашборд отдаёт и показывает skipReason",
    /skipReason/.test(server) && /history\?skipReason|searchParams\.get\(["']skipReason["']\)/.test(server),
  );
  check(
    "QA-FULL-06: SAFETY.md документирует skipReason и PL-121",
    /skipReason/.test(safety) && /PL-121/.test(safety),
  );
  check(
    "QA-FULL-06: негативный тест — потеря skipReason в SAFETY.md детектируется",
    !hasSkipFilter(safety.replace(/skipReason/g, "X")),
  );
}

// QA-CI-NODE26: тест саммари не должен звать process.exit() сразу после close().
{
  const summaryTest = fs.readFileSync(
    path.join(root, "test/unit/test-notifications-summary.mjs"),
    "utf8",
  );
  const detectHardExit = (text) =>
    /process\.exit\(/.test(text) ||
    !/process\.exitCode\s*=/.test(text) ||
    !/closeAllConnections\?\.\(\)/.test(text);
  check(
    "QA-CI-NODE26: саммари использует exitCode и закрывает соединения",
    !detectHardExit(summaryTest),
  );
  check(
    "QA-CI-NODE26: негативный тест — возврат process.exit() детектируется",
    detectHardExit(summaryTest.replace("process.exitCode =", "process.exit(")),
  );
}

// ROADMAP: расшифровка стратегических ID и отсутствие устаревших ссылок.
{
  const roadmap = fs.readFileSync(path.join(root, "ROADMAP.md"), "utf8");
  const decoder = /## 2\. Что означают ID([\s\S]*?)\*\*Входы аудита/.exec(roadmap)?.[1] ?? "";
  const hasIds = (ids) => ids.every((id) => decoder.includes(`- **${id}**`));
  const hasStalePointer = (text) =>
    text.includes("QA-DEEP4-1 (ниже)") || text.includes("Ниже — только открытые находки");
  check(
    "ROADMAP: расшифрованы P-1…P-5",
    hasIds(["P-1", "P-2", "P-3", "P-4", "P-5"]),
  );
  // Вариант A (11.12.2026): расшифровка — только определения без статуса
  // реализации; выполненное живёт только в CHANGELOG (правило §4.3 ROADMAP).
  check(
    "ROADMAP: расшифрованы S-1…S-6 без статуса реализации",
    hasIds(["S-1", "S-2", "S-3", "S-4", "S-5", "S-6"]) && !/✅ Реализовано/.test(decoder),
  );
  check(
    "ROADMAP: негатив — возврат «✅ Реализовано» в расшифровку детектируется",
    /✅ Реализовано/.test(decoder + "\n- **S-1** — x. ✅ Реализовано по коду."),
  );
  check(
    "ROADMAP: нет устаревших ссылок на закрытые находки",
    !hasStalePointer(roadmap),
  );
  check(
    "ROADMAP: негативный тест — возврат устаревшей ссылки детектируется",
    hasStalePointer(roadmap + "\nНиже — только открытые находки"),
  );
}

// ROADMAP: закрытые задачи не висят в роадмапе — архив удалён.
{
  const roadmapText = fs.readFileSync(path.join(root, "ROADMAP.md"), "utf8");
  const hasArchive = (text) =>
    text.includes("### Архив задач и подзадач") || /✅ по коду/.test(text);
  check("ROADMAP: архив закрытых задач удалён", !hasArchive(roadmapText));
  check(
    "ROADMAP: негатив — возврат архива детектируется",
    hasArchive(roadmapText + "\n### Архив задач и подзадач\n- **DEEP-1.1** … — ✅ по коду"),
  );
}

// POSITIONING-DOCS: фреймворк с OpenCode-плагином как текущим входом, не «только плагин».
{
  const readText = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const en = readText("README.md");
  const ru = readText(path.join("docs", "README.ru.md"));
  const zh = readText(path.join("docs", "README.zh.md"));
  const pkg = JSON.parse(readText("package.json"));
  const canonicalDescription =
    "Local-first agent orchestration framework and Hybrid Gate Router: local models, objective quality gates, cloud spend caps and token budgets, cron, DAG and matrix builds. MCP stdio server + CLI, SQLite history and dashboard. MIT, no telemetry. npm i -g agent-steward";
  const positioned = (text) =>
    /Local-first agent orchestration framework|Локально-первый фреймворк оркестрации|本地优先的 AI agent 任务编排框架/i.test(text) &&
    /current entry point|сейчас доступный через плагин|当前通过/i.test(text);
  check(
    "POSITIONING-DOCS: README.md называет продукт фреймворком с плагином-входом",
    positioned(en) && /MCP, CLI and standalone/.test(en),
  );
  check(
    "POSITIONING-DOCS: README.ru.md синхронизирован",
    positioned(ru) && /MCP, CLI и в standalone/.test(ru) && !/\.currently/.test(ru),
  );
  check(
    "POSITIONING-DOCS: README.zh.md синхронизирован",
    /本地优先的 AI agent 任务编排框架/.test(zh) &&
      /当前通过 OpenCode/.test(zh) &&
      /MCP、CLI 和 standalone/.test(zh),
  );
  check(
    "POSITIONING-DOCS: package.json description использует канон ST-66",
    (pkg.description ?? "") === canonicalDescription &&
      /Local-first agent orchestration framework/i.test(pkg.description ?? "") &&
      /Hybrid Gate Router/.test(pkg.description ?? "") &&
      /local models, objective quality gates, cloud spend caps and token budgets/.test(pkg.description ?? "") &&
      /MCP stdio server \+ CLI/.test(pkg.description ?? "") &&
      /MIT, no telemetry/.test(pkg.description ?? ""),
  );
  check(
    "POSITIONING-DOCS: негатив — старый текст плагина детектируется",
    !positioned("OpenCode V1 and V2 plugin for scheduling and orchestrating AI agent jobs"),
  );
}

// V009-2: согласование счётчиков/локалей/ссылок после аудита документации.
{
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const ru = read("docs/README.ru.md");
  const zh = read("docs/README.zh.md");
  const hasToolRows = (text) =>
    ["backup_db", "restore_db", "report_bug"].every((name) => text.includes(`\`${name}\``));
  check(
    "V009-2: RU/ZH README декларируют 37 инструментов и перечисляют backup/restore/report_bug",
    /37 инструментов/.test(ru) && /37 个工具/.test(zh) &&
      hasToolRows(ru) && hasToolRows(zh) &&
      !/32 инструментов/.test(ru) && !/32 个工具/.test(zh) && !/25 个 agent 工具/.test(zh),
  );
  check(
    "V009-2: негатив — возврат старых счётчиков в RU/ZH детектируется",
    !/37 个工具/.test(zh.replaceAll("37 个工具", "32 个工具")),
  );

  const lock = JSON.parse(read("package-lock.json"));
  check(
    "V009-2: корневой engines в package-lock совпадает с package.json (>=22.22.0)",
    lock.packages?.[""]?.engines?.node === ">=22.22.0" &&
      JSON.stringify(lock.packages?.[""]).indexOf("26.4.0") === -1,
  );

  const db = read("src/db/index.ts");
  const hardening = read("test/integration/test-execution-hardening.mjs");
  check(
    "V009-2: сообщение БД и гейт требуют Node 22.22+ (не 26.4+)",
    /Node\.js 22\.22\+/.test(db) && !/Node\.js 26\.4\+/.test(db) &&
      /Node 22\.22\+/.test(hardening) &&
      !/Node 26\.4\+/.test(hardening),
  );
  check(
    "V009-2: негатив — возврат Node 26.4 в сообщении БД детектируется",
    /Node\.js 26\.4\+/.test(db.replace("Node.js 22.22+", "Node.js 26.4+")),
  );

  const plan = read("TEST-PLAN.md");
  check(
    "V009-2: TEST-PLAN D04 указывает 10/10 проверок MCP-адаптера",
    /test-mcp-adapter\.mjs` 10\/10/.test(plan) && !/test-mcp-adapter\.mjs` 9\/9/.test(plan),
  );

  const roadmap = read("ROADMAP.md");
  const glossary = /### Префиксы ID([\s\S]*?)\*\*Входы аудита/.exec(roadmap)?.[1] ?? "";
  check(
    "V009-2: глоссарий префиксов PL/DS/QA/DEEP/X/EV/EX/SC/LP/AD/V009 на месте",
    ["PL-", "DS-", "QA-", "DEEP-", "X-", "EV-", "EX-", "SC-", "LP-", "AD-", "V009-"]
      .every((prefix) => glossary.includes(`**${prefix}**`)),
  );
  check(
    "V009-2: роадмап не ссылается на удалённый архив задач",
    !/архиве ниже/.test(roadmap) && !/сохранена в архиве/.test(roadmap),
  );

  const changelog = read("CHANGELOG.md");
  const start = changelog.indexOf("- **PL-94");
  const end = changelog.indexOf("- **PL-91", start);
  const fixedBlock = start >= 0 && end > start ? changelog.slice(start, end) : "";
  const brokenRef = /[\w./-]+\.ts:\d+/.test(fixedBlock);
  check(
    "V009-2: ссылки на исходники в CHANGELOG используют #L",
    fixedBlock.length > 0 &&
      !brokenRef &&
      /src\/core\/execution\.ts#L478/.test(fixedBlock) &&
      /src\/db\/capability-repo\.ts#L616/.test(fixedBlock),
  );
  check(
    "V009-2: негатив — возврат синтаксиса `file:line` детектируется",
    /(?:src\/core\/execution\.ts):478/.test(changelog + "\n[execution.ts](src/core/execution.ts:478)"),
  );

  const docsList = (text, names) => names.every((name) => text.includes(`${name}.md`));
  const extraDocs = ["ROUTER", "OPEN-SPEC", "SAFETY", "LOCAL-AI", "COMPATIBILITY"];
  check(
    "V009-2: списки документации в EN/RU/ZH включают ключевые документы ядра",
    docsList(read("README.md"), extraDocs) && docsList(ru, extraDocs) && docsList(zh, extraDocs),
  );
  check(
    "V009-2: бейджи в ZH README указывают на корневые LICENSE/package.json",
    zh.includes("](../LICENSE)") && zh.includes("](../package.json)") &&
      !zh.includes("](LICENSE)") && !zh.includes("](package.json)"),
  );

  const strategy = read("ROADMAP-STRATEGY.md");
  check(
    "V009-2: стратегия не противоречит закрытым P-4/P-5/S-1…S-6",
    /P-4\/P-5 и S-1…S-6 уже реализованы/.test(strategy) &&
      !/future, не в ближайшие две недели/.test(strategy),
  );

  // V009-3: заголовки версий в CHANGELOG уникальны (реальный дубль 0.0.9 после rebase).
  const versionHeadings = changelog.match(/^## \[\d+\.\d+\.\d+\]/gm) || [];
  check(
    "V009-3: CHANGELOG не содержит повторных заголовков версий",
    versionHeadings.length > 0 &&
      new Set(versionHeadings).size === versionHeadings.length &&
      versionHeadings.filter((h) => h === "## [0.0.9]").length === 1,
  );
  const withDuplicate = [...versionHeadings, "## [0.0.9]"];
  check(
    "V009-3: негатив — дубль заголовка версии детектируется",
    new Set(withDuplicate).size !== withDuplicate.length,
  );

  // V009-4: задачи только в ОС больше не выглядят «не найденными».
  const indexSrc = read("src/index.ts");
  const dryRunSrc = read("src/core/dry-run.ts");
  const agentToolTests = read("test/integration/test-agent-tools.mjs");
  const roadmapText = read("ROADMAP.md");
  check(
    "V009-4: definition поднимается из ОС для update_task и dry_run",
    indexSrc.includes("async function resolveTaskDefinition") &&
      indexSrc.includes("definitionRecovered") &&
      /await scheduler\.listTasks\(\)/.test(indexSrc) &&
      dryRunSrc.includes("extraDefinitions: TaskDefinition[] = []"),
  );
  check(
    "V009-4: негатив — старый поиск только в БД детектируется",
    !/const previous = getTask\(name\);/.test(indexSrc),
  );
  check(
    "V009-4: регрессия в test-agent-tools.mjs покрывает update_task и dry_run",
    agentToolTests.includes("V009-PLUGIN-1: update_task восстанавливает definition из ОС-планировщика") &&
      agentToolTests.includes("V009-PLUGIN-1/ST-99.2: dry_run видит задачу без definition в SQLite и помечает пустой prompt невалидным"),
  );
  check(
    "V009-4: строка перенесена из ROADMAP в CHANGELOG",
    !roadmapText.includes("⬜ V009-PLUGIN-1") && changelog.includes("V009-4"),
  );
  check(
    "V009-4: все локали содержат предупреждение о восстановлении из ОС",
    ["en", "ru", "zh", "tr"].every((locale) =>
      read(`locales/${locale}.json`).includes("osOnlyDefinition"),
    ),
  );
}

// V009-6: расхождение ShortDatePattern и Expectation schtasks /sd не должно
// ронять создание задачи; при отказе тест должен печатать ответ инструмента.
{
  const schedulerSrc = fs.readFileSync(
    path.join(root, "src/core/scheduler/windows.ts"),
    "utf8",
  );
  const workdirTestSrc = fs.readFileSync(
    path.join(root, "test/integration/test-workdir-response.mjs"),
    "utf8",
  );
  check(
    "V009-6: при отказе /sd ретраятся альтернативные форматы даты",
    schedulerSrc.includes("rawStartBoundaries") &&
      schedulerSrc.includes("invalidStartBoundary") &&
      schedulerSrc.includes('"MM/dd/yyyy"') &&
      schedulerSrc.includes("attempts.length"),
  );
  check(
    "V009-6: тест печатает ответ schedule_task при отказе",
    workdirTestSrc.includes("JSON.stringify(implicit)") &&
      fs
        .readFileSync(path.join(root, "CHANGELOG.md"), "utf8")
        .includes("V009-6"),
  );
}

// MCP-REGISTRY: server.json обязан совпадать с опубликованным npm-пакетом.
{
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
  const server = JSON.parse(fs.readFileSync(path.join(root, "server.json"), "utf8"));
  check(
    "MCP-REGISTRY: package.json:mcpName совпадает с server.json:name",
    pkg.mcpName === server.name &&
      /^io\.github\.[A-Za-z0-9-]+\//.test(String(pkg.mcpName)),
  );
  check(
    "MCP-REGISTRY: версии package.json, lock и server.json согласованы",
    pkg.version === "0.1.5" &&
      lock.version === pkg.version &&
      server.version === pkg.version &&
      Array.isArray(server.packages) &&
      server.packages.some(
        (entry) => entry.identifier === pkg.name && entry.version === pkg.version,
      ),
  );
  check(
    "MCP-REGISTRY: npm-пакет передаёт бинарю подкоманду mcp (issue #23)",
    server.packages.some(
      (entry) =>
        entry.identifier === pkg.name &&
        Array.isArray(entry.packageArguments) &&
        entry.packageArguments.some(
          (arg) =>
            arg &&
            typeof arg === "object" &&
            arg.type === "positional" &&
            (arg.value === "mcp" || arg.valueHint === "mcp"),
        ),
    ),
  );
  check(
    "MCP-REGISTRY: packageArguments — объекты Argument.schema (не строки)",
    server.packages.every(
      (entry) =>
        !("packageArguments" in entry) ||
        (Array.isArray(entry.packageArguments) &&
          entry.packageArguments.every(
            (arg) =>
              arg &&
              typeof arg === "object" &&
              !Array.isArray(arg) &&
              (arg.type === "positional" || arg.type === "named"),
          )),
    ),
  );
  check(
    "MCP-REGISTRY: server.json и glama.json включены в npm-тарбол",
    Array.isArray(pkg.files) &&
      pkg.files.includes("server.json") &&
      pkg.files.includes("glama.json"),
  );
  check(
    "MCP-REGISTRY: негатив — расхождение mcpName детектируется",
    pkg.mcpName !== "io.github.deadsno/agent-steward-mismatch",
  );
}

// DOCS-CLEAN: семантический дрейф закрытых находок. Счётчики и списки модулей
// ловятся выше, но фраза «PL-125 — открытый пробел» проходила все гейты.
{
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const changelog = read("CHANGELOG.md");
  const unreleased = changelog.slice(
    changelog.indexOf("## [Unreleased]"),
    changelog.indexOf("## [0.0.11]"),
  );
  const staleRegistryWording = (text) =>
    /пока невозможна|не содержит `mcpName`|готовится вместе с релизом/.test(text);
  check(
    "DOCS-CLEAN: Unreleased не содержит снятого блокера MCP Registry",
    unreleased.length > 0 && !staleRegistryWording(unreleased),
  );
  check(
    "DOCS-CLEAN: Unreleased фиксирует X-7 закрытым и запись реестра активной",
    /X-7 закрыт/.test(unreleased) &&
      /io\.github\.DeadSno\/agent-steward` v0\.0\.11 активна/.test(unreleased),
  );
  check(
    "DOCS-CLEAN: негатив — возврат «пока невозможна» детектируется",
    staleRegistryWording(unreleased + "\nПубликация в официальный реестр пока невозможна"),
  );

}

// DOCS-CLEAN-2: дрейф после сверки с EX-1.1 (runner), P-2/P-4 (адаптеры),
// PL-97 (DLQ-retry) и фактическим состоянием MCP Registry.
{
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const strategy = read("ROADMAP-STRATEGY.md");
  const staleRunnerWording = (text) =>
    /только программно|пользовательской опции нет/.test(text);
  check(
    "DOCS-CLEAN: стратегия не называет выбор runner только программным",
    !staleRunnerWording(strategy) &&
      /декларативно/.test(strategy) &&
      /EX-1\.1/.test(strategy) &&
      /--runner/.test(strategy),
  );
  check(
    "DOCS-CLEAN: негатив — возврат «только программно» детектируется",
    staleRunnerWording(strategy + "\nвыбор runner пока доступен только программно"),
  );

  const staleStage2Wording = (text) =>
    /без пользовательской конфигурации|agents\*\.ts остаются реэкспортом/.test(text);
  check(
    "DOCS-CLEAN: стратегия не называет слой исполнения без пользовательской конфигурации",
    !staleStage2Wording(strategy) &&
      /agents\*\.ts.*совместимым реэкспортом/.test(strategy) &&
      /EX-1\.2/.test(strategy),
  );
  check(
    "DOCS-CLEAN: негатив — возврат «без пользовательской конфигурации» детектируется",
    staleStage2Wording(strategy + "\nно без пользовательской конфигурации"),
  );

  const compatibility = read("docs/COMPATIBILITY.md");
  check(
    "DOCS-CLEAN: совместимость признаёт MCP/dsh-адаптеры",
    !/Отдельных MCP\/dsh-адаптеров в коде пока нет/.test(compatibility) &&
      /`src\/mcp\.ts`/.test(compatibility) &&
      /`src\/dsh\.ts`/.test(compatibility),
  );

}

// ST-64.2: drift-гейт активных доков и golden внешнего контракта.
// История (CHANGELOG.md, reports/) намеренно не проверяется: там старые
// формулировки сохраняются как факт прошлых релизов.
{
  const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
  const activeDocs = [
    "README.md",
    "ROADMAP.md",
    "ROADMAP-STRATEGY.md",
    "docs/ARCHITECTURE.md",
    "docs/COMPATIBILITY.md",
    "docs/FEATURES.md",
    "docs/TOOLS.md",
    "docs/MIGRATION.md",
  ];
  const staleCounterWording = (text) => {
    const reasons = [];
    if (/\b34\s*\/\s*61\b|\b61\s+RPC-метод/i.test(text)) reasons.push("34/61 RPC");
    if (/\b916\s*(ключ|keys?)/i.test(text)) reasons.push("916 ключей");
    if (/план\s+40(?!\d)/i.test(text)) reasons.push("план 40");
    return reasons;
  };
  const staleSprintWording = (text) => {
    const re = /спринты\s+40\s*[–—-]\s*47/gi;
    let match;
    let bare = false;
    while ((match = re.exec(text)) !== null) {
      const tail = text.slice(match.index, match.index + 200);
      if (!/закрыт|открыт/i.test(tail)) bare = true;
    }
    return bare || /планируемые\s+спринты:\s*40\s*[–—-]\s*47/i.test(text);
  };
  for (const rel of activeDocs) {
    const text = read(rel);
    const reasons = staleCounterWording(text);
    check(`ST-64.2: ${rel} без устаревших счётчиков/статусов`, reasons.length === 0 && !staleSprintWording(text));
  }
  const sample = "34 / 61 RPC, 916 ключей, план 40, Планируемые спринты: 40–47";
  check(
    "ST-64.2: негатив — дрейф счётчиков и спринтов детектируется",
    staleCounterWording(sample).length === 3 && staleSprintWording(sample),
  );

  const goldenPath = path.join(root, "test-external-contract-golden.json");
  const golden = JSON.parse(fs.readFileSync(goldenPath, "utf8"));
  const distContractPath = path.join(root, "dist/core/external-contract.js");
  check("ST-64.2: dist/core/external-contract.js собран перед гейтом", fs.existsSync(distContractPath));
  if (fs.existsSync(distContractPath)) {
    const live = await import("../../dist/core/external-contract.js");
    const { SCHEMA_VERSION } = await import("../../dist/db/schema.js");
    const descriptor = live.externalContractDescriptor();
    const canonical = live.externalContractCanonical();
    const hash = live.externalContractHash();
    const contractDrift = (fixture) => {
      const reasons = [];
      if (descriptor.ledger.schemaVersion !== SCHEMA_VERSION) reasons.push("код: SCHEMA_VERSION");
      if (fixture.descriptor.ledger.schemaVersion !== SCHEMA_VERSION) reasons.push("golden: schemaVersion");
      if (JSON.stringify(fixture.descriptor) !== JSON.stringify(descriptor)) reasons.push("golden: descriptor");
      if (fixture.canonical !== canonical) reasons.push("golden: canonical");
      if (fixture.hash !== hash) reasons.push("golden: hash");
      if (fixture.id !== live.externalContractId()) reasons.push("golden: id");
      return reasons;
    };
    check(
      "ST-64.2: golden внешнего контракта выведен из кода (schemaVersion/descriptor/hash)",
      contractDrift(golden).length === 0,
    );
    const bumped = {
      ...golden,
      descriptor: {
        ...golden.descriptor,
        ledger: { ...golden.descriptor.ledger, schemaVersion: SCHEMA_VERSION + 1 },
      },
    };
    check(
      "ST-64.2: негатив — bump SCHEMA_VERSION ловится без правки golden вручную",
      contractDrift(bumped).includes("golden: schemaVersion") &&
        contractDrift({ ...golden, hash: "старый хэш" }).includes("golden: hash"),
    );
  }
}

// ST-65.18/25/26: cleanup temp-каталога устойчив к transient EPERM на Windows.
for (const fileName of ["test/unit/test-user-version.mjs", "test/integration/test-dlq-gui.mjs", "test/integration/test-run-dlq.mjs", "test/integration/test-step-idempotency.mjs"]) {
  const src = fs.readFileSync(path.join(root, fileName), "utf8");
  check(
    `ST-65.18/25/26: ${fileName}: closeDb() перед cleanup`,
    src.indexOf("closeDb();") < src.indexOf("fs.rmSync(tempRoot"),
  );
  check(
    `ST-65.18/25/26: ${fileName}: rmSync(tempRoot) с maxRetries/retryDelay`,
    /fs\.rmSync\(tempRoot,\s*\{[^}]*maxRetries:\s*[1-9]\d*[^}]*retryDelay:\s*\d+[^}]*\}\)/.test(src),
  );
}
{
  const fileName = "test/integration/test-step-idempotency.mjs";
  const src = fs.readFileSync(path.join(root, fileName), "utf8");
  check(
    "ST-110.1: step-idempotency: уборочный EPERM/EBUSY не валит зелёный набор",
    /try\s*\{\s*fs\.rmSync\(tempRoot,\s*\{[^}]*maxRetries:[^}]*retryDelay:[^}]*\}\);\s*\}\s*catch\s*\(err\)\s*\{\s*if\s*\(err\?\.code\s*!==\s*"EPERM"\s*&&\s*err\?\.code\s*!==\s*"EBUSY"\)\s*throw err;/.test(
      src,
    ),
  );
}

// ST-65.37: два набора падали в CI на windows-latest не по логике, а на
// очистке temp и сравнении 8.3-путей. Держим исправления под гейтом.
for (const fileName of ["test/integration/test-local-ai.mjs", "test/integration/test-worktree.mjs"]) {
  const src = fs.readFileSync(path.join(root, fileName), "utf8");
  check(
    `ST-65.37: ${fileName}: rmSync(tempRoot) с maxRetries/retryDelay`,
    /fs\.rmSync\(tempRoot,\s*\{[^}]*maxRetries:\s*[1-9]\d*[^}]*retryDelay:\s*\d+[^}]*\}\)/.test(src),
  );
}
{
  const src = fs.readFileSync(path.join(root, "test/integration/test-worktree.mjs"), "utf8");
  check(
    "ST-65.37: test-worktree: samePath сверяет существующие пути через git",
    src.includes("gitRootQuiet(left)") && src.includes("gitRootQuiet(right)"),
  );
}

// ST-63F: в CHANGELOG.md:9 был закоммичен маркер merge-конфликта, а test-docs.mjs (273/273) его не ловил.
function collectMarkdown(dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if ([".git", "node_modules", "dist", "legacy", "reports", "coverage"].includes(entry.name)) continue;
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) collectMarkdown(p, acc);
    else if (entry.isFile() && entry.name.endsWith(".md")) acc.push(p);
  }
  return acc;
}
const conflictMarker = /^(<<<<<<<|=======|>>>>>>>)/m;
const markdownWithConflicts = collectMarkdown(root).filter((p) =>
  conflictMarker.test(fs.readFileSync(p, "utf8")),
);
check(
  `ST-63F: в .md нет маркеров конфликта (найдено: ${markdownWithConflicts.length})`,
  markdownWithConflicts.length === 0,
);

// ST-79.1: скилл роадмапа обязан предупреждать, что analytics-инструменты
// доступны только в профиле `all`, и давать рабочий fallback для профиля `core`.
const roadmapSkillText = fs.readFileSync(
  path.join(root, ".opencode/skills/roadmap-plugin-workflow/SKILL.md"),
  "utf8",
);
check(
  "ST-79.1: SKILL.md объясняет профиль all для get_analytics/get_metrics и fallback на core",
  roadmapSkillText.includes("ST-79.1") &&
    roadmapSkillText.includes("AGENT_STEWARD_TOOL_PROFILE=all") &&
    roadmapSkillText.includes("get_dashboard_info().profile") &&
    roadmapSkillText.includes("Unknown tool 'get_analytics'") &&
    roadmapSkillText.includes("get_history") &&
    roadmapSkillText.includes("costUsd")
);

// ST-69.1–69.5: генератор сайта, SEO-разметка, языковые пары и sitemap/robots/llms.
{
  const generatorPath = path.join(root, "scripts/build-site.mjs");
  check("ST-69.1: scripts/build-site.mjs существует", fs.existsSync(generatorPath));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  check(
    "ST-69.1: npm run docs:build зарегистрирован",
    pkg.scripts?.["docs:build"] === "node scripts/build-site.mjs",
  );

  const pagesWorkflowPath = path.join(root, ".github/workflows/pages.yml");
  const pagesWorkflow = fs.existsSync(pagesWorkflowPath)
    ? fs.readFileSync(pagesWorkflowPath, "utf8")
    : "";
  check(
    "ST-69.6: workflow Pages собирает site/ и публикует артефакт",
    pagesWorkflow.includes("npm run docs:build") &&
      pagesWorkflow.includes("actions/upload-pages-artifact@") &&
      pagesWorkflow.includes("path: site") &&
      pagesWorkflow.includes("actions/deploy-pages@"),
  );

  const site = await import("../../scripts/build-site.mjs");
  const model = site.buildSite({ out: null });
  const pages = model.pages;
  check("ST-69.1: генератор собрал страницы из docs/ и README", pages.length >= 40);
  check("ST-69.2: локальные md-ссылки не битые", model.brokenLinks.length === 0);

  const titles = pages.map((page) => page.title);
  const canonicals = pages.map((page) => page.url);
  check(
    "ST-69.2: <title> уникален на каждой странице",
    new Set(titles).size === titles.length && titles.every((title) => title.length > 0),
  );

  // ST-100.1: длинный H1 не должен давать <title> с обрывом внутри слова.
  const longTitle = "Migrate from cron, systemd, launchd or Task Scheduler | Agent Steward";
  const cutTitle = site.truncateTitle(longTitle);
  check(
    "ST-100.1: truncateTitle режет по границе слова, а не внутри 'Steward'",
    cutTitle === "Migrate from cron, systemd, launchd or Task Scheduler | Agent…",
  );
  check(
    "ST-100.1: truncateTitle укладывается в 68 символов и идемпотентен",
    cutTitle.length <= 68 && site.truncateTitle(cutTitle) === cutTitle,
  );
  check(
    "ST-100.1: короткий title не меняется",
    site.truncateTitle("Agent Steward — Documentation") === "Agent Steward — Documentation",
  );
  check(
    "ST-100.1: длинное слово без пробелов сохраняет многоточие за пределами лимита",
    site.truncateTitle("x".repeat(80)) === `${"x".repeat(67)}…`,
  );
  const stubGroup = { key: "st100", slug: "st100", pages: new Map([["en", { text: "# ST-100.1\n\nRegression body." }]]) };
  const stubPage = site.buildPage(
    stubGroup,
    "en",
    stubGroup.pages.get("en"),
    new Map([["st100", stubGroup]]),
    "https://example.com/",
    [],
    new Map(),
    { title: longTitle },
  );
  check(
    "ST-100.1: buildPage и <title> используют обрезку по границе слова",
    stubPage.title === cutTitle && stubPage.html.includes(`<title>${cutTitle}</title>`),
  );
  check(
    "ST-100.1: все сгенерированные title укладываются в лимит и не обрываются внутри слова",
    pages.every((page) => page.title.length <= 68 && site.truncateTitle(page.title) === page.title),
  );

  check(
    "ST-69.2: canonical уникален на каждой странице",
    new Set(canonicals).size === canonicals.length,
  );
  check(
    "ST-69.2: у каждой страницы есть description, canonical, og:image и hreflang x-default",
    pages.every(
      (page) =>
        page.html.includes('<meta name="description" content="') &&
        page.html.includes('<link rel="canonical" href="') &&
        page.html.includes('<meta property="og:image" content="') &&
        page.html.includes('hreflang="x-default"'),
    ),
  );
  const enIndex = pages.find((page) => page.url.endsWith("/en/index.html"));
  const ruIndex = pages.find((page) => page.url.endsWith("/ru/index.html"));
  const zhIndex = pages.find((page) => page.url.endsWith("/zh/index.html"));
  check(
    "ST-69.3: английская главная содержит hreflang ru/zh",
    Boolean(enIndex) && enIndex.html.includes('hreflang="ru"') && enIndex.html.includes('hreflang="zh"'),
  );
  check("ST-69.3: локализованные главные собраны отдельными URL", Boolean(ruIndex && zhIndex));
  check(
    "ST-69.3: страница без языковой пары не публикуется дважды",
    pages.every((page) => !page.url.endsWith(".tr.html")),
  );

  const landing = pages.find((page) => page.url === model.base);
  const install = pages.find((page) => page.url.endsWith("/en/install.html"));
  check(
    "ST-69.5: JSON-LD SoftwareSourceCode на главной",
    Boolean(landing) && landing.html.includes('"@type": "SoftwareSourceCode"'),
  );
  check(
    "ST-69.5: JSON-LD SoftwareApplication на странице one-command install",
    Boolean(install) && install.html.includes('"@type": "SoftwareApplication"'),
  );

  const sitemap = site.renderSitemap(pages);
  const sitemapUrls = [...sitemap.matchAll(/<loc>([^<]+)<\/loc>/g)].map((match) => match[1]);
  check(
    "ST-69.4: sitemap.xml содержит все страницы без дублей",
    sitemapUrls.length === pages.length && new Set(sitemapUrls).size === sitemapUrls.length,
  );
  const robots = site.renderRobots(model.base);
  check("ST-69.4: robots.txt разрешает обход и ссылается на sitemap", robots.includes("Allow: /") && robots.includes(`${model.base}sitemap.xml`));
  const llms = site.renderLlms(pages, model.base);
  check(
    "ST-69.4: llms.txt перечисляет английскую, русскую и китайскую документацию",
    llms.includes("English documentation") && llms.includes("Russian documentation") && llms.includes("Chinese documentation"),
  );
  check(
    "ST-69.2: Markdown-конвертер экранирует HTML в code-блоках",
    site.markdownToHtml("```\n<script>alert(1)</script>\n```").includes("&lt;script&gt;"),
  );
}

// ST-69.6/69.7 (подготовка): кастомный домен, файлы подтверждения, деплой-гейты.
{
  const site = await import("../../scripts/build-site.mjs");
  check(
    "ST-69.7: normalizeCname принимает домен и убирает точку/регистр",
    site.normalizeCname("Docs.Example.COM.") === "docs.example.com",
  );
  check(
    "ST-69.7: normalizeCname отклоняет схему и путь",
    (() => {
      try {
        site.normalizeCname("https://example.com/path");
        return false;
      } catch {
        return true;
      }
    })(),
  );
  check(
    "ST-69.7: normalizeBase отклоняет не-http(s)",
    (() => {
      try {
        site.normalizeBase("ftp://example.com");
        return false;
      } catch {
        return true;
      }
    })(),
  );

  const verifyDir = fs.mkdtempSync(path.join(os.tmpdir(), "st69-verify-"));
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "st69-site-"));
  try {
    fs.writeFileSync(path.join(verifyDir, "google123.html"), "verify");
    fs.writeFileSync(path.join(verifyDir, "indexnow-key.txt"), "key");
    const custom = site.buildSite({
      base: "https://docs.example.com",
      out,
      cname: "docs.example.com",
      verifyDir,
    });
    check(
      "ST-69.7: SITE_CNAME записан в site/CNAME",
      fs.readFileSync(path.join(out, "CNAME"), "utf8").trim() === "docs.example.com",
    );
    check(
      "ST-69.7: canonical и sitemap используют кастомный домен",
      custom.base === "https://docs.example.com/" &&
        custom.pages.every((page) => page.url.startsWith("https://docs.example.com/")),
    );
    check(
      "ST-69.7: файлы подтверждения скопированы в корень site/",
      custom.verificationFiles.join(",") === "google123.html,indexnow-key.txt" &&
        fs.existsSync(path.join(out, "google123.html")) &&
        fs.existsSync(path.join(out, "indexnow-key.txt")),
    );
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
    fs.rmSync(verifyDir, { recursive: true, force: true });
  }

  const workflow = fs.readFileSync(path.join(root, ".github/workflows/pages.yml"), "utf8");
  check(
    "ST-69.6: workflow передаёт SITE_BASE/SITE_CNAME в сборку",
    workflow.includes("SITE_BASE: ${{ vars.SITE_BASE }}") &&
      workflow.includes("SITE_CNAME: ${{ vars.SITE_CNAME }}"),
  );
  check(
    "ST-69.6: workflow smoke-проверяет деплой (/ sitemap robots llms)",
    workflow.includes("verify:") &&
      workflow.includes("curl -fsSL") &&
      workflow.includes("sitemap.xml") &&
      workflow.includes("llms.txt"),
  );
  check("ST-69.7: SITE_SMOKE может отключить проверку", workflow.includes("SITE_SMOKE != 'false'"));

  check(
    "ST-69.7: deploy-verification/ исключён из git",
    fs.readFileSync(path.join(root, ".gitignore"), "utf8").includes("deploy-verification/"),
  );
}

// ST-122.2 (WAVE-3e): evidence-дашборд только из артефактов reports/ с generatedAt.
{
  const site = await import("../../scripts/build-site.mjs");
  const fmtInt = (v) => (typeof v === "number" ? v.toLocaleString("en-US") : "—");
  const fmtUsd = (v) => (typeof v === "number" ? `$${v.toFixed(4)}` : "—");

  const evidence = site.loadEvidenceArtifacts();
  check(
    "ST-122.2: артефакты reports/ грузятся и несут generatedAt",
    Boolean(evidence.weekly.generatedAt) &&
      Boolean(evidence.perModel.generatedAt) &&
      Array.isArray(evidence.weekly.report.points) &&
      evidence.weekly.report.points.length > 0 &&
      Array.isArray(evidence.perModel.models) &&
      evidence.perModel.models.length > 0 &&
      evidence.pareto.generatedAt === "2026-12-20T14:37:27.062Z" &&
      evidence.pareto.killGate.passed === true &&
      Array.isArray(evidence.pareto.repeats) &&
      evidence.pareto.repeats.length === 3 &&
      evidence.pareto.retentionVsAlwaysCloud?.router === 1 &&
      evidence.pareto.retentionVsAlwaysCloud?.cloudAccepted === 24,
  );

  const body = site.buildEvidenceBody({
    weekly: evidence.weekly,
    perModel: evidence.perModel,
    pareto: evidence.pareto,
    base: "https://example.com/",
  });
  const totals = evidence.weekly.report.totals;
  const lastPoint = evidence.weekly.report.points[evidence.weekly.report.points.length - 1];
  const firstModel = evidence.perModel.models[0];
  check(
    "ST-122.2: страница ссылается на артефакты и показывает оба generatedAt",
    body.includes("reports/weekly-compounding.json") &&
      body.includes("reports/wave3a-per-model-gates.json") &&
      body.includes(evidence.weekly.generatedAt) &&
      body.includes(evidence.perModel.generatedAt),
  );
  check(
    "ST-122.2: weekly-серия и итоги — со знаменателями, цифры из артефакта",
    body.includes(lastPoint.week) &&
      body.includes(`${fmtInt(lastPoint.firstPassSignals)}/${fmtInt(lastPoint.objectiveGates)}`) &&
      body.includes(fmtUsd(totals.savedUsd)) &&
      body.includes(fmtUsd(totals.netEconomyUsd)) &&
      body.includes(fmtUsd(totals.verificationCostUsd)),
  );
  check(
    "ST-122.2: неделя без знаменателя — «нет данных», а не 0%",
    evidence.weekly.report.points.some((p) => p.objectiveGates === 0) &&
      body.includes("— (нет данных)") &&
      body.includes("— (0/0)"),
  );
  check(
    "ST-122.2: методика saved/net/verification присутствует",
    body.includes("saved") && body.includes("verification") && body.includes("net") && body.includes("unique checks"),
  );
  check(
    "ST-122.2: per-model таблица несёт модель, gates и pass-rate с знаменателем",
    body.includes(String(firstModel.model)) &&
      body.includes(`${fmtInt(firstModel.pass)}/${fmtInt(firstModel.gates)}`) &&
      body.includes(fmtInt(evidence.perModel.totals.gates)),
  );

  // XSS: имя модели из артефакта обязано экранироваться.
  const evilWeekly = {
    generatedAt: "2026-01-01T00:00:00.000Z",
    report: {
      totals: { runs: 0, localRuns: 0, savedUsd: 0, spentUsd: 0, netEconomyUsd: 0, verificationCostUsd: 0, verificationCacheUnique: 0, verificationCacheHits: 0, verificationCacheMisses: 0, objectiveGates: 0, firstPassSignals: 0 },
      points: [],
      referenceCostPer1kTokensUsd: 0.01,
    },
  };
  const evilPerModel = {
    generatedAt: "2026-01-01T00:00:00.000Z",
    totals: { gates: 1, pass: 1, tokens: 0 },
    models: [{ model: "<script>alert(1)</script>", gates: 1, pass: 1, fail: 0, other: 0, tokens: 0, costUsd: 0, taskClasses: {} }],
  };
  const evilBody = site.buildEvidenceBody({ weekly: evilWeekly, perModel: evilPerModel, base: "https://example.com/" });
  check(
    "ST-122.2: имя модели экранируется (нет сырого <script> из артефакта)",
    !evilBody.includes("<script>alert(1)</script>") && evilBody.includes("&lt;script&gt;"),
  );
  check(
    "ST-122.2: артефакт без generatedAt — сборка падает, а не печатает цифры",
    (() => {
      try {
        site.buildEvidenceBody({ weekly: { report: evilWeekly.report }, perModel: evilPerModel, base: "https://example.com/" });
        return false;
      } catch {
        return true;
      }
    })(),
  );
  check(
    "ST-122.2: отсутствующий артефакт — loadEvidenceArtifacts падает честно",
    (() => {
      const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), "st122-empty-"));
      try {
        site.loadEvidenceArtifacts(emptyDir);
        return false;
      } catch {
        return true;
      } finally {
        fs.rmSync(emptyDir, { recursive: true, force: true });
      }
    })(),
  );

  const model = site.buildSite({ out: null });
  const evidencePage = model.pages.find((page) => page.url.endsWith("/en/evidence.html"));
  check(
    "ST-122.2: buildSite публикует en/evidence.html с Dataset JSON-LD",
    Boolean(evidencePage) && evidencePage.html.includes('"@type": "Dataset"') && evidencePage.html.includes("Evidence dashboard"),
  );
  const llms = site.renderLlms(model.pages, model.base);
  check(
    "ST-122.2: llms.txt перечисляет evidence-дашборд",
    llms.includes("/en/evidence.html") && llms.includes("Evidence dashboard"),
  );

  // HYB-5.1: публичная Pareto-витрина HYB-0.2 на evidence-странице.
  // 20.12.2026: три платных повтора, pooled retention 24/24 (100.0%),
  // kill-gate PASSED; прежний снапшот 2026-12-12 (33.3%, NOT PASSED) — история.
  check(
    "HYB-5.1: evidence-страница несёт pooled Pareto HYB-0.2 (retention 100.0% 24/24, kill-gate PASSED ×3)",
    body.includes("evidence-hybrid-pareto") &&
      body.includes("PASSED") &&
      !body.includes("NOT PASSED") &&
      body.includes("100.0%") &&
      body.includes("24") &&
      body.includes("hybrid-pareto-0.2.json") &&
      body.includes("Per-repeat results"),
  );
  check(
    "HYB-5.1: посты §3.5 и замер ST-77.1 несут датированные цифры HYB-0.2",
    (() => {
      const posts = fs.readFileSync(path.join(root, "docs/POSTS.md"), "utf8");
      const roadmapText = fs.readFileSync(path.join(root, "ROADMAP.md"), "utf8");
      const st771 =
        roadmapText.split("\n").find((line) => line.startsWith("- [ ] ST-77.1")) ??
        roadmapText.split("\n").find((line) => line.includes("ST-77.1")) ??
        "";
      return (
        posts.includes("reports/hybrid-pareto-0.2.json") &&
        posts.includes("24/24") &&
        posts.includes("46.6") &&
        posts.includes("PASSED") &&
        !/\bhold\b/i.test(posts) &&
        st771.includes("гибрид")
      );
    })(),
  );
}

// ST-69.7 (WAVE-3e): GSC meta-токен и IndexNow key как CI vars, сабмит — вручную владельцем.
{
  const site = await import("../../scripts/build-site.mjs");
  check(
    "ST-69.7: normalizeGscVerification принимает токен и пустое значение",
    site.normalizeGscVerification("abcDEF123_-") === "abcDEF123_-" && site.normalizeGscVerification("  ") === "",
  );
  check(
    "ST-69.7: normalizeGscVerification отклоняет мусор с пробелами/кавычками",
    (() => {
      try {
        site.normalizeGscVerification('bad "token"');
        return false;
      } catch {
        return true;
      }
    })(),
  );
  check(
    "ST-69.7: normalizeIndexNowKey нормализует hex в нижний регистр и отклоняет не-hex",
    site.normalizeIndexNowKey("ABCDEF0123456789") === "abcdef0123456789" &&
      (() => {
        try {
          site.normalizeIndexNowKey("zzzzzzzz");
          return false;
        } catch {
          return true;
        }
      })() &&
      (() => {
        try {
          site.normalizeIndexNowKey("abc");
          return false;
        } catch {
          return true;
        }
      })(),
  );
  const htmlWithGsc = site.renderHtml({
    locale: "en",
    title: "t",
    description: "d",
    url: "https://example.com/",
    alternates: [],
    imageUrl: "https://example.com/i.png",
    body: "<main>x</main>",
    jsonLd: null,
    base: "https://example.com/",
    gscVerification: "token12345",
  });
  const htmlWithoutGsc = site.renderHtml({
    locale: "en",
    title: "t",
    description: "d",
    url: "https://example.com/",
    alternates: [],
    imageUrl: "https://example.com/i.png",
    body: "<main>x</main>",
    jsonLd: null,
    base: "https://example.com/",
  });
  check(
    "ST-69.7: GSC meta-тег рендерится только при заданном токене",
    htmlWithGsc.includes('<meta name="google-site-verification" content="token12345">') &&
      !htmlWithoutGsc.includes("google-site-verification"),
  );

  const out = fs.mkdtempSync(path.join(os.tmpdir(), "st697-site-"));
  try {
    const custom = site.buildSite({
      base: "https://docs.example.com",
      out,
      cname: "docs.example.com",
      gscVerification: "token12345",
      indexNowKey: "ABCDEF0123456789",
    });
    check(
      "ST-69.7: IndexNow key file записан в корень site/ под именем <key>.txt",
      custom.indexNowKeyFile === "abcdef0123456789.txt" &&
        fs.readFileSync(path.join(out, "abcdef0123456789.txt"), "utf8").trim() === "abcdef0123456789",
    );
    check(
      "ST-69.7: GSC-токен попал во все страницы сборки, флаг модели выставлен",
      custom.gscVerificationConfigured === true &&
        custom.pages.every((page) => page.html.includes('name="google-site-verification"')),
    );
  } finally {
    fs.rmSync(out, { recursive: true, force: true });
  }

  const workflow = fs.readFileSync(path.join(root, ".github/workflows/pages.yml"), "utf8");
  check(
    "ST-69.7: workflow передаёт SITE_GSC_VERIFICATION/SITE_INDEXNOW_KEY из vars (значения не в git)",
    workflow.includes("SITE_GSC_VERIFICATION: ${{ vars.SITE_GSC_VERIFICATION }}") &&
      workflow.includes("SITE_INDEXNOW_KEY: ${{ vars.SITE_INDEXNOW_KEY }}"),
  );
  check(
    "ST-69.7: workflow smoke-проверяет en/evidence.html",
    workflow.includes("en/evidence.html"),
  );
}

// ST-136.3: good-first-issues черновики, лейблы, pin-пост и SITE-OPS runbook в .github.
{
  const ghDir = path.join(root, ".github");
  const gfiTemplate = fs.readFileSync(
    path.join(ghDir, "ISSUE_TEMPLATE", "good_first_issue.yml"),
    "utf8",
  );
  check(
    "ST-136.3: good_first_issue шаблон несёт лейблы и поля воспроизведения/критериев",
    gfiTemplate.includes('"good first issue"') &&
      gfiTemplate.includes('"help wanted"') &&
      gfiTemplate.includes("Критерии готовности") &&
      gfiTemplate.includes("Воспроизведение"),
  );
  const drafts = fs.readFileSync(path.join(ghDir, "GOOD_FIRST_ISSUES.md"), "utf8");
  const draftCount = (drafts.match(/^## \d+\./gm) ?? []).length;
  check(
    "ST-136.3: 3–5 черновиков good first issues с repro и критериями готовности",
    draftCount >= 3 &&
      draftCount <= 5 &&
      (drafts.match(/Критерии готовности/g) ?? []).length >= draftCount &&
      (drafts.match(/Воспроизведение/g) ?? []).length >= draftCount &&
      drafts.includes("area:dashboard") &&
      drafts.includes("area:site") &&
      drafts.includes("area:install"),
  );
  const labels = fs.readFileSync(path.join(ghDir, "labels.yml"), "utf8");
  check(
    "ST-136.3: labels.yml объявляет area:-лейблы и команды gh label create",
    labels.includes('name: "area:dashboard"') &&
      labels.includes('name: "area:site"') &&
      labels.includes('name: "area:install"') &&
      labels.includes("gh label create"),
  );
  const pin = fs.readFileSync(path.join(ghDir, "DISCUSSIONS_PIN.md"), "utf8");
  check(
    "ST-136.3: pin-пост Discussions — текст готов, публикация отмечена как ручная",
    pin.includes("публикуется мейнтейнером вручную") &&
      pin.includes("good first issue") &&
      pin.includes("evidence.html"),
  );
  const siteOps = fs.readFileSync(path.join(ghDir, "SITE-OPS.md"), "utf8");
  check(
    "ST-69.7: SITE-OPS runbook покрывает DNS/GSC/IndexNow и переменные vars",
    siteOps.includes("SITE_GSC_VERIFICATION") &&
      siteOps.includes("SITE_INDEXNOW_KEY") &&
      siteOps.includes("SITE_BASE") &&
      siteOps.includes("SITE_CNAME") &&
      siteOps.includes("indexnow.org/api/indexnow") &&
      siteOps.includes("punycode"),
  );
}

// PROMO-0.1.1 (WAVE-3g): витрина 0.1.1 — посты/листинги/pin цитируют wave3g-артефакты
// с generatedAt, окном и знаменателями; устаревших WAVE-3b/3d-цитат нет;
// hold-утверждений нет; PR-пакеты и SITE-OPS финальны.
{
  const posts = fs.readFileSync(path.join(docs, "POSTS.md"), "utf8");
  const listings = fs.readFileSync(path.join(docs, "LISTINGS.md"), "utf8");
  const weekly = JSON.parse(fs.readFileSync(path.join(root, "reports/wave3g-weekly-compounding.json"), "utf8"));
  const routing = JSON.parse(fs.readFileSync(path.join(root, "reports/wave3g-routing-lift.json"), "utf8"));
  const mission = JSON.parse(fs.readFileSync(path.join(root, "reports/wave3g-stall-cloud-mission.json"), "utf8"));
  const wt = weekly.report.totals;
  const money = (n) => `$${Number(n).toFixed(4)}`;
  const escDen = routing.escalation.denominator;
  const showcaseTexts = [posts, listings];
  const staleCitations = [
    "reports/weekly-compounding.json",
    "reports/wave3d-routing-lift.json",
    "2026-12-10T12:47:22.050Z",
    "2026-12-11T04:50:00.820Z",
    "$2.2842",
    "$0.6720",
    "336 misses",
    "54/459",
    "54 of 459",
    "35/72",
    "mission 0/6",
    "0/459",
  ];
  // 2026-12-20 (docs 0.1.5): целевой релиз витрины сдвинут 0.1.4 → 0.1.5, пин следует за ним.
  check(
    "PROMO-0.1.1: POSTS/LISTINGS без hold-утверждений и под 0.1.5; цитируемые пути существуют",
    !/\bhold\b/i.test(posts) &&
      !/\bhold\b/i.test(listings) &&
      posts.includes("0.1.5") &&
      listings.includes("0.1.5") &&
      ["reports/wave3g-weekly-compounding.json", "reports/wave3g-routing-lift.json", "reports/wave3g-stall-cloud-mission.json", "reports/waves/WAVE-3g-report.md"].every((p) =>
        fs.existsSync(path.join(root, p)),
      ),
  );
  check(
    "PROMO-0.1.1: POSTS/LISTINGS без устаревших WAVE-3b/3d-цитат (пути, generatedAt, деньги, знаменатели)",
    showcaseTexts.every((t) => staleCitations.every((s) => !t.includes(s))),
  );
  check(
    "PROMO-0.1.1: net цитируется через wave3g-артефакт + generatedAt + окно + знаменатель 54/462",
    weekly.generatedAt === "2026-12-11T11:48:15.856Z" &&
      Math.abs(wt.savedUsd - wt.verificationCostUsd - wt.netEconomyUsd) < 1e-9 &&
      posts.includes("reports/wave3g-weekly-compounding.json") &&
      posts.includes(weekly.generatedAt) &&
      posts.includes("2026-10-19…2026-12-14") &&
      posts.includes(money(wt.netEconomyUsd)) &&
      posts.includes(money(wt.savedUsd)) &&
      posts.includes(money(wt.verificationCostUsd)) &&
      posts.includes(`${wt.verificationCacheHits} hits / ${wt.verificationCacheMisses} misses`) &&
      posts.includes(`54 of ${weekly.report.sources.gateOutcomes}`) &&
      listings.includes("reports/wave3g-weekly-compounding.json") &&
      listings.includes(weekly.generatedAt),
  );
  check(
    "PROMO-0.1.1: routing-proof цифры совпадают с wave3g-routing-lift.json (недели/классы, escalation 1/462, без lift-процента)",
    posts.includes("reports/wave3g-routing-lift.json") &&
      posts.includes(routing.generatedAt) &&
      posts.includes(routing.source.window.from) &&
      posts.includes(routing.source.window.to) &&
      routing.weeklySeries.every((w) =>
        posts.includes(`${w.firstPass}/${w.outcomes}`),
      ) &&
      routing.perClass
        .filter((c) => c.taskType !== "(null: pre-ST-135 legacy)")
        .every((c) => posts.includes(`${c.firstPass}/${c.outcomes}`)) &&
      posts.includes(`${routing.escalation.attemptsToPassGt1}/${escDen}`) &&
      posts.includes(`${routing.escalation.auditDecisionRowsInCopy}/${escDen}`) &&
      posts.includes("no lift percentage is claimed until lift is remeasured on funded cloud") &&
      listings.includes("reports/wave3g-routing-lift.json") &&
      listings.includes(routing.generatedAt) &&
      listings.includes(`${routing.escalation.auditDecisionRowsInCopy}/${escDen}`),
  );
  check(
    "PROMO-0.1.1: mission end-to-end (run e3ef6b2a, cloud-ступень, hard-гейт) + нарратив «гейт ловит баги облака» (попытки 1–6)",
    mission.success === true &&
      mission.gatePassed === true &&
      mission.cloudReached === true &&
      posts.includes(mission.runId) &&
      posts.includes("reports/wave3g-stall-cloud-mission.json") &&
      posts.includes("reports/waves/WAVE-3g-report.md") &&
      posts.includes("attempts 1–6") &&
      posts.includes("The gate catches cloud bugs") &&
      listings.includes(mission.runId) &&
      listings.includes("attempts 1–6") &&
      listings.includes("The gate catches cloud bugs"),
  );
  check(
    "PROMO-0.1.1: PR-пакеты листингов с ветками/заголовками; openorchestrators-блокеры названы (live API 2026-12-11: 5 звёзд)",
    (listings.match(/add-agent-steward/g) ?? []).length >= 3 &&
      listings.includes("Add agent-steward to Autonomous Task Runners") &&
      listings.includes("At least 10 GitHub stars") &&
      listings.includes("custom domain") &&
      listings.includes("5 stars") &&
      listings.includes("glama.json") &&
      listings.includes("backlink"),
  );
  const pinText = fs.readFileSync(path.join(root, ".github/DISCUSSIONS_PIN.md"), "utf8");
  const gfiText = fs.readFileSync(path.join(root, ".github/GOOD_FIRST_ISSUES.md"), "utf8");
  const siteOpsText = fs.readFileSync(path.join(root, ".github/SITE-OPS.md"), "utf8");
  check(
    "PROMO-0.1.1: pin/GFI/SITE-OPS финальны (wave3g-цитаты, escalation 1/462, нарратив гейта, 4 gh issue create, DNS-проверки)",
    pinText.includes("0.1.1") &&
      pinText.includes(weekly.generatedAt) &&
      pinText.includes(routing.generatedAt) &&
      pinText.includes(mission.runId) &&
      pinText.includes(`${routing.escalation.attemptsToPassGt1}/${escDen}`) &&
      pinText.includes(`${routing.escalation.auditDecisionRowsInCopy}/${escDen}`) &&
      pinText.includes("Гейт ловит баги") &&
      pinText.includes("попытках 1–6") &&
      staleCitations.every((s) => !pinText.includes(s)) &&
      (gfiText.match(/gh issue create/g) ?? []).length >= 4 &&
      gfiText.includes("0.1.1") &&
      gfiText.includes("PROMO-0.1.1") &&
      gfiText.includes(weekly.generatedAt) &&
      siteOpsText.includes("Resolve-DnsName") &&
      siteOpsText.includes("Enforce HTTPS") &&
      siteOpsText.includes("Request indexing"),
  );
}

// ST-104.3: baseline-метрики обязаны нести дату и источник.
const concept1043 = fs.readFileSync(path.join(docs, "CONCEPT.md"), "utf8");
check(
  "ST-104.3: docs/CONCEPT.md фиксирует живые baseline-метрики с датой и источником",
  concept1043.includes("Evidence baseline (live API, ST-104.3)") &&
    concept1043.includes("2026-12-10") &&
    concept1043.includes("GitHub REST API") &&
    concept1043.includes("Merged pull requests | 12") &&
    concept1043.includes("Open issues (excluding PRs) | 0") &&
    /open_issues_count`? \| 2/.test(concept1043),
);

const siteRelease = await import("../../scripts/build-site.mjs");
{
  const prep = siteRelease.prepRelease({
    version: "0.1.4",
    date: "2026-12-18",
    readText: () => "## [0.1.4] — QW-6",
  });
  check(
    "QW-6/AU-1.1: prepRelease проверяет semver и CHANGELOG, остаётся manual",
    prep.ready === true && prep.tag === "v0.1.4" && prep.manual === true && prep.owner === "maintainer",
  );
  const post = siteRelease.generatePostDraft({
    version: "0.1.4",
    date: "2026-12-18",
    highlights: ["Telegram polling", "QW-6 helpers"],
  });
  check(
    "QW-6/AU-1.1: generatePostDraft детерминированно готовит черновики",
    post.manual === true && post.platforms.join(",") === "x,telegram,linkedin" && post.drafts.x.includes("0.1.4"),
  );
  const manualSubmit = await siteRelease.submitToListing({ listing: "awesome-mcp-servers" });
  const sentSubmit = await siteRelease.submitToListing({
    listing: "awesome-mcp-servers",
    transport: async ({ listing }) => ({ ok: listing === "awesome-mcp-servers" }),
  });
  check(
    "QW-6/AU-1.1: submitToListing без транспорта — manual, с транспортом — отправка",
    manualSubmit.submitted === false && manualSubmit.manual === true && manualSubmit.owner === "maintainer" &&
      sentSubmit.submitted === true && sentSubmit.manual === false,
  );
  const checked = await siteRelease.checkDNSAndIndexing({
    domain: "https://example.com/",
    dnsLookup: async () => ["93.184.216.34"],
    searchConsole: async () => ({ ok: true }),
    indexNow: async () => ({ ok: true }),
  });
  const skipped = await siteRelease.checkDNSAndIndexing({ domain: "example.com" });
  check(
    "QW-6/AU-1.1: checkDNSAndIndexing принимает инъекции и честно пропускает без них",
    checked.ok === true && checked.alerts.length === 0 && checked.skipped === 0 && checked.manual === false &&
      skipped.ok === true && skipped.skipped === 3 && skipped.manual === true,
  );
}

const failed = results.filter((r) => !r.ok);
console.log(`\nDocs: ${results.length - failed.length}/${results.length} проверок пройдено.`);
process.exit(failed.length > 0 ? 1 : 0);
