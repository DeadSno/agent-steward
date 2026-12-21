/**
 * ST-56.3: guard контракта поверхности агента.
 *
 * Задача требует удержать контракт 37 инструментов / 65 RPC при изменении
 * OpenCode V2, MCP или dsh API. Отдельные тесты уже проверяют имена и схемы
 * (test-tool-specs.mjs), MCP-реестр (test-mcp-adapter.mjs), dsh-адаптер
 * (test-dsh-adapter.mjs) и golden внешнего контракта (test-external-contract.mjs).
 *
 * Этот тест — единая точка отказа на дрейф: он сверяет счётчики и хэши имён
 * инструментов/RPC с golden, версию схемы, внешний контракт и закреплённые
 * версии хостовых SDK в package.json, docs/COMPATIBILITY.md и CI. Плюс
 * фиксирует allowlist импортов из OpenCode/MCP: смена subpath или переезд
 * пакета ломает тест, а не релиз.
 *
 * Запуск: node test-surface-contract.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const golden = JSON.parse(read("test-surface-contract-golden.json"));
const pkg = JSON.parse(read("package.json"));

const { createToolSpecs } = await import("../../dist/index.js");
const { TOOL_NAMES } = await import("../../dist/core-entry.js");
const {
  CORE_TOOL_NAMES,
  ADMIN_EXTRA_TOOL_NAMES,
} = await import("../../dist/core/tool-profile.js");
const { SchedulerRpc } = await import("../../dist/rpc.js");
const { SCHEMA_VERSION } = await import("../../dist/db/schema.js");
const contract = await import("../../dist/core/external-contract.js");

let checks = 0;
const check = (name, fn) => {
  try {
    fn();
    checks++;
  } catch (err) {
    console.error(`FAIL ${name}: ${err.message}`);
    process.exitCode = 1;
  }
};

/** Хэш отсортированных имён — компактный golden без дублирования списков. */
const namesHash = (names) =>
  createHash("sha256")
    .update([...names].sort().join("\n"))
    .digest("hex");

check("ST-56.3: 37 инструментов — счётчик и хэш имён совпадают с golden", () => {
  assert.equal(TOOL_NAMES.length, golden.tools.count);
  assert.equal(new Set(TOOL_NAMES).size, golden.tools.count, "дубли в TOOL_NAMES");
  assert.equal(namesHash(TOOL_NAMES), golden.tools.sha256);
});

check("ST-56.3: профиль `all` отдаёт все 37 спек, `core`/`admin` — свои", () => {
  const all = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "all" });
  assert.equal(all.length, golden.tools.count);
  assert.deepEqual(
    all.map((spec) => spec.name).sort(),
    [...TOOL_NAMES].sort(),
    "createToolSpecs(all) разошёлся с TOOL_NAMES",
  );

  const core = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "core" });
  assert.deepEqual(core.map((spec) => spec.name).sort(), [...CORE_TOOL_NAMES].sort());

  const admin = createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "admin" });
  assert.deepEqual(
    admin.map((spec) => spec.name).sort(),
    [...CORE_TOOL_NAMES, ...ADMIN_EXTRA_TOOL_NAMES].sort(),
  );
});

check("ST-56.3: 65 RPC — id, счётчик и хэш имён совпадают с golden", () => {
  assert.equal(SchedulerRpc.id, golden.rpc.id);
  const methods = Object.keys(SchedulerRpc.methods);
  assert.equal(methods.length, golden.rpc.count);
  assert.equal(new Set(methods).size, golden.rpc.count, "дубли в RPC-методах");
  assert.equal(namesHash(methods), golden.rpc.sha256);
});

check("ST-56.3: SCHEMA_VERSION и внешний контракт не разъехались", () => {
  assert.equal(SCHEMA_VERSION, golden.schemaVersion);
  assert.equal(contract.externalContractId(), golden.externalContract.id);
  assert.equal(contract.externalContractHash(), golden.externalContract.hash);
  assert.equal(
    contract.externalContractDescriptor().entries.length,
    golden.externalContract.entries,
  );
  assert.equal(
    contract.externalContractDescriptor().ledger.schemaVersion,
    golden.schemaVersion,
  );
});

check("ST-56.3: версии OpenCode/MCP/Node закреплены в package.json", () => {
  const { pins } = golden;
  assert.equal(pkg.engines?.node, `>=${pins.node}`);
  assert.equal(pkg.dependencies?.["@opencode/plugin"], `^${pins.opencodeV2}`);
  assert.equal(pkg.dependencies?.["@opencode/schema"], `^${pins.opencodeV2}`);
  assert.equal(pkg.devDependencies?.["@opencode-ai/plugin"], pins.opencodeV1);
  assert.equal(pkg.dependencies?.["@modelcontextprotocol/sdk"], pins.mcpSdk);
});

check("ST-56.3: docs/COMPATIBILITY.md содержит те же закреплённые версии", () => {
  const doc = read("docs/COMPATIBILITY.md");
  const { pins } = golden;
  for (const version of [
    pins.opencodeV1,
    pins.opencodeV1Min,
    pins.opencodeV2,
    pins.opencodeV2Ci,
  ]) {
    assert.ok(doc.includes(version), `COMPATIBILITY.md не упоминает ${version}`);
  }
});

check("ST-56.3: CI держит те же версии Node и V2 SDK", () => {
  const ci = read(".github/workflows/ci.yml");
  const { pins } = golden;
  assert.ok(ci.includes(`node-version: "${pins.node}"`), "CI Node не совпадает с engines");
  assert.ok(
    ci.includes(`@opencode/plugin@${pins.opencodeV2Ci}`),
    `CI не ставит @opencode/plugin@${pins.opencodeV2Ci}`,
  );
  assert.ok(ci.includes("compat-v2"), "в CI нет job compat-v2");
  assert.ok(ci.includes("compat-v1"), "в CI нет job compat-v1");
});

check("ST-56.3: импорты из OpenCode/MCP идут только через allowlist subpath", () => {
  const allowed = new Set([
    "@opencode/plugin",
    "@opencode/plugin/tui",
    "@opencode-ai/plugin",
    "@opencode/schema/skill",
    "@opencode/schema/tool",
    "@modelcontextprotocol/sdk/server/mcp.js",
    "@modelcontextprotocol/sdk/server/stdio.js",
    // PROD-18: experimental MCP Tasks (in-memory store + типы handler'ов).
    "@modelcontextprotocol/sdk/experimental/tasks/stores/in-memory.js",
    "@modelcontextprotocol/sdk/experimental/tasks/index.js",
  ]);
  const files = ["src/index.ts", "src/mcp.ts"];
  const specifier = /(?:from|import)\s*\(?\s*["'](@(?:opencode|modelcontextprotocol)[^"']*)["']/g;
  const seen = new Set();
  for (const file of files) {
    for (const match of read(file).matchAll(specifier)) {
      seen.add(match[1]);
    }
  }
  for (const found of seen) {
    assert.ok(allowed.has(found), `незапланированный импорт ${found} — проверьте контракт SDK`);
  }
  assert.ok(seen.has("@opencode/schema/tool"), "allowlist перестал использоваться — обновите тест");
});

check("ST-56.3: публичные subpath-экспорты на месте", () => {
  for (const subpath of [".", "./core", "./mcp", "./dsh"]) {
    assert.ok(pkg.exports?.[subpath], `package.json не экспортирует ${subpath}`);
  }
});

console.log(`${checks} checks passed`);
