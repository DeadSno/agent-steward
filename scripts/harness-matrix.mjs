#!/usr/bin/env node
// Ручной инструмент (CR-7): не подключён в package.json scripts/CI, запуск только вручную.
/**
 * HYB-3.7: генерация матрицы возможностей харнессов одной командой.
 *
 * Режимы:
 *   node scripts/harness-matrix.mjs           — пересобрать docs/harness-matrix.json
 *                                               и таблицу в docs/COMPATIBILITY.md из реестра.
 *   node scripts/harness-matrix.mjs --probe   — дополнительно опросить живые бинари
 *                                               (версия + dsh shape) и вписать вердикты.
 *   node scripts/harness-matrix.mjs --check   — проверить, что закоммиченные JSON и
 *                                               таблица не разошлись с реестром (exit 1 при дрейфе).
 *
 * Источник правды: src/core/harness-matrix.ts (build поверх dist после `npm run build`).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const matrix = await import("../dist/core/harness-matrix.js");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const jsonPath = path.join(root, "docs", "harness-matrix.json");
const compatPath = path.join(root, "docs", "COMPATIBILITY.md");
const MATRIX_DATE = "2026-12-12";
const REGION_START = "<!-- HYB-3.7 harness-matrix:start -->";
const REGION_END = "<!-- HYB-3.7 harness-matrix:end -->";

const args = process.argv.slice(2);
const useProbe = args.includes("--probe");
const useCheck = args.includes("--check");

function buildRows(withProbe) {
  let rows = matrix.buildHarnessCapabilityMatrix();
  if (withProbe) {
    rows = matrix.applyHarnessProbeResults(rows, matrix.probeAllHarnesses());
  }
  return rows;
}

function renderRegion(markdown) {
  return `${REGION_START}\n${markdown}\n${REGION_END}`;
}

function sectionText(markdown) {
  return `## Harness capability matrix (HYB-3.7, ${MATRIX_DATE})

Machine-readable twin: \`docs/harness-matrix.json\`. Regenerate with \`node scripts/harness-matrix.mjs\` (add \`--probe\` to refresh live binary versions; \`--check\` verifies drift against the registry). The \`dsh-headless\` row is pinned to the DeepSeek Harness 0.1.x headless interface — any other version or a missing headless shape is reported as \`known-incompatible\`, never silently misparsed.

${renderRegion(markdown)}
`;
}

function writeArtifacts(rows) {
  const payload = {
    schemaVersion: matrix.HARNESS_MATRIX_SCHEMA_VERSION,
    generatedAt: MATRIX_DATE,
    source: "src/core/harness-matrix.ts",
    rows,
  };
  fs.writeFileSync(jsonPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  const markdown = matrix.formatHarnessMatrixMarkdown(rows, MATRIX_DATE);
  let compat = fs.readFileSync(compatPath, "utf8");
  if (compat.includes(REGION_START) && compat.includes(REGION_END)) {
    const start = compat.indexOf(REGION_START);
    const end = compat.indexOf(REGION_END) + REGION_END.length;
    compat = `${compat.slice(0, start)}${renderRegion(markdown)}${compat.slice(end)}`;
  } else {
    const anchor = "\n## Related documents";
    const at = compat.indexOf(anchor);
    if (at === -1) throw new Error("COMPATIBILITY.md: якорь '## Related documents' не найден");
    compat = `${compat.slice(0, at)}\n${sectionText(markdown)}${compat.slice(at)}`;
  }
  fs.writeFileSync(compatPath, compat, "utf8");
  return payload;
}

function registryFields(row) {
  return {
    harness: row.harness,
    binary: row.binary,
    headlessArgs: row.headlessArgs,
    worktreeIsolation: row.worktreeIsolation,
    sessionResume: row.sessionResume,
    structuredOutput: row.structuredOutput,
    usageTokens: row.usageTokens,
    usageCost: row.usageCost,
    toolPolicy: row.toolPolicy,
  };
}

function runCheck() {
  const failures = [];
  if (!fs.existsSync(jsonPath)) failures.push("docs/harness-matrix.json отсутствует (запустите node scripts/harness-matrix.mjs)");
  const fresh = matrix.buildHarnessCapabilityMatrix();
  let committedRows = null;
  if (!failures.length) {
    const committed = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    committedRows = committed.rows ?? [];
    if (committed.schemaVersion !== matrix.HARNESS_MATRIX_SCHEMA_VERSION) {
      failures.push(`harness-matrix.json: schemaVersion=${committed.schemaVersion}, ожидается ${matrix.HARNESS_MATRIX_SCHEMA_VERSION}`);
    }
    if (committedRows.length !== fresh.length) {
      failures.push(`harness-matrix.json: строк ${committedRows.length}, в реестре ${fresh.length}`);
    } else {
      for (let i = 0; i < fresh.length; i += 1) {
        const a = JSON.stringify(registryFields(committedRows[i]));
        const b = JSON.stringify(registryFields(fresh[i]));
        if (a !== b) failures.push(`harness-matrix.json: строка ${fresh[i].harness} разошлась с реестром\n  committed: ${a}\n  fresh:     ${b}`);
      }
    }
  }
  const compat = fs.readFileSync(compatPath, "utf8");
  if (!compat.includes(REGION_START) || !compat.includes(REGION_END)) {
    failures.push("COMPATIBILITY.md: нет генерируемой области HYB-3.7 (маркеры harness-matrix)");
  } else if (committedRows) {
    const expected = renderRegion(matrix.formatHarnessMatrixMarkdown(committedRows, MATRIX_DATE));
    const start = compat.indexOf(REGION_START);
    const end = compat.indexOf(REGION_END) + REGION_END.length;
    if (compat.slice(start, end) !== expected) {
      failures.push("COMPATIBILITY.md: таблица HYB-3.7 разошлась с docs/harness-matrix.json (перезапустите генератор)");
    }
  }
  if (failures.length) {
    console.error(`harness-matrix --check: FAIL (${failures.length})`);
    for (const failure of failures) console.error(`- ${failure}`);
    process.exit(1);
  }
  console.log(`harness-matrix --check: OK (${fresh.length} harness rows match registry)`);
}

if (useCheck) {
  runCheck();
} else {
  const rows = buildRows(useProbe);
  writeArtifacts(rows);
  console.log(`harness-matrix: ${rows.length} rows written to docs/harness-matrix.json + docs/COMPATIBILITY.md table${useProbe ? " (with live probe)" : ""}`);
  for (const row of rows) {
    console.log(`- ${row.harness}: ${row.binaryVersion ?? row.conformance}`);
  }
}
