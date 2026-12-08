/**
 * ST-129.13: юнит-тесты diff-first контракта.
 * Запуск: node test/unit/test-patch-contract.mjs (после npm run build).
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const {
  extractPatchBlocks,
  extractPatchBlock,
  parseUnifiedDiff,
  parseEditOps,
  applyPatchContractFromText,
  buildPatchContractInstruction,
  buildPatchRepairPrompt,
  patchOutputText,
  formatPatchResult,
} = await import("../../dist/core/patch-contract.js");

const execution = await import("../../dist/core/execution.js");
const { initDb } = await import("../../dist/db/index.js");

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

async function checkAsync(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`OK   ${name}`);
  } catch (error) {
    console.error(`FAIL ${name}`);
    throw error;
  }
}

async function withTemp(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "st12913-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

function policy(root) {
  return { allowedRoot: root, allowOutside: false, extraRoots: [], configured: true };
}

const dbRoot = await fs.mkdtemp(path.join(os.tmpdir(), "st12913-db-"));
initDb(path.join(dbRoot, "st12913.db"));

const UPDATE_PATCH = [
  "```patch",
  "--- a/a.txt",
  "+++ b/a.txt",
  "@@ -1,3 +1,3 @@",
  " one",
  "-two",
  "+TWO",
  " three",
  "```",
].join("\n");

const UPDATE_PATCH2 = [
  "```patch",
  "--- a/good.txt",
  "+++ b/good.txt",
  "@@ -1,2 +1,2 @@",
  " one",
  "-two",
  "+deux",
  "```",
].join("\n");

const BAD_PATCH = [
  "```patch",
  "--- a/good.txt",
  "+++ b/good.txt",
  "@@ -1,2 +1,2 @@",
  " nope",
  "-two",
  "+deux",
  "```",
].join("\n");

check("fenced patch распознаётся как patch", () => {
  const blocks = extractPatchBlocks(UPDATE_PATCH);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].format, "patch");
  assert.match(blocks[0].body, /@@ -1,3 \+1,3 @@/);
});

check("fenced EDIT_OPS распознаётся как edit_ops", () => {
  const text = '```json\n{"ops":[{"op":"delete","path":"a.txt"}]}\n```';
  const block = extractPatchBlock(text);
  assert.ok(block);
  assert.equal(block.format, "edit_ops");
});

check("unfenced unified diff распознаётся", () => {
  const block = extractPatchBlock("--- a/a.txt\n+++ b/a.txt\n@@ -1 +1 @@\n-a\n+b\n");
  assert.ok(block);
  assert.equal(block.format, "patch");
});

check("обычный текст без блока не считается патчем", () => {
  assert.equal(extractPatchBlock("просто ответ модели"), null);
  assert.deepEqual(extractPatchBlocks("просто ответ модели"), []);
});

check("parseUnifiedDiff видит файл, действие и хунки", () => {
  const parsed = parseUnifiedDiff(UPDATE_PATCH.replace(/```patch\n|```/g, ""));
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.files.length, 1);
  assert.equal(parsed.files[0].path, "a.txt");
  assert.equal(parsed.files[0].action, "update");
  assert.equal(parsed.files[0].hunks.length, 1);
  assert.equal(parsed.files[0].hunks[0].lines.length, 4);
});

check("parseEditOps понимает массив и oldText/newText", () => {
  const parsed = parseEditOps(
    JSON.stringify([{ op: "update", path: "a.txt", oldText: "two", newText: "2" }]),
  );
  assert.deepEqual(parsed.errors, []);
  assert.equal(parsed.ops.length, 1);
  assert.equal(parsed.ops[0].action, "update");
  assert.equal(parsed.ops[0].replacements[0].newText, "2");
});

check("неизвестное действие EDIT_OPS отклоняется", () => {
  const parsed = parseEditOps(JSON.stringify([{ op: "rename", path: "a.txt" }]));
  assert.equal(parsed.ops.length, 0);
  assert.match(parsed.errors.join(" "), /неизвестное действие/);
});

await checkAsync("unified diff обновляет файл и сохраняет EOL", async () => {
  await withTemp(async (dir) => {
    await fs.writeFile(path.join(dir, "a.txt"), "one\ntwo\nthree\n", "utf8");
    const result = await applyPatchContractFromText(UPDATE_PATCH, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "applied");
    assert.equal(result.format, "patch");
    assert.deepEqual(result.errors, []);
    assert.equal(await fs.readFile(path.join(dir, "a.txt"), "utf8"), "one\nTWO\nthree\n");
    assert.equal(result.applied[0].action, "update");
  });
});

await checkAsync("unified diff создаёт новый файл", async () => {
  await withTemp(async (dir) => {
    const text = [
      "```patch",
      "--- /dev/null",
      "+++ b/new.txt",
      "@@ -0,0 +1,2 @@",
      "+hello",
      "+world",
      "```",
    ].join("\n");
    const result = await applyPatchContractFromText(text, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "applied");
    assert.equal(await fs.readFile(path.join(dir, "new.txt"), "utf8"), "hello\nworld");
  });
});

await checkAsync("unified diff удаляет файл", async () => {
  await withTemp(async (dir) => {
    await fs.writeFile(path.join(dir, "a.txt"), "one\ntwo\nthree\n", "utf8");
    const text = [
      "```patch",
      "--- a/a.txt",
      "+++ /dev/null",
      "@@ -1,3 +0,0 @@",
      "-one",
      "-two",
      "-three",
      "```",
    ].join("\n");
    const result = await applyPatchContractFromText(text, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "applied");
    await assert.rejects(fs.stat(path.join(dir, "a.txt")));
  });
});

await checkAsync("EDIT_OPS делает точечную замену без перезаписи всего файла", async () => {
  await withTemp(async (dir) => {
    await fs.writeFile(path.join(dir, "a.txt"), "one\ntwo\nthree\n", "utf8");
    const text = '```json\n{"ops":[{"op":"update","path":"a.txt","oldText":"two","newText":"2"}]}\n```';
    const result = await applyPatchContractFromText(text, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "applied");
    assert.equal(await fs.readFile(path.join(dir, "a.txt"), "utf8"), "one\n2\nthree\n");
  });
});

await checkAsync("EDIT_OPS create и delete работают", async () => {
  await withTemp(async (dir) => {
    const create = '```json\n{"ops":[{"op":"create","path":"new.txt","content":"hello"}]}\n```';
    assert.equal((await applyPatchContractFromText(create, { cwd: dir, writeScope: policy(dir) })).status, "applied");
    assert.equal(await fs.readFile(path.join(dir, "new.txt"), "utf8"), "hello");
    const remove = '```json\n{"ops":[{"op":"delete","path":"new.txt"}]}\n```';
    assert.equal((await applyPatchContractFromText(remove, { cwd: dir, writeScope: policy(dir) })).status, "applied");
    await assert.rejects(fs.stat(path.join(dir, "new.txt")));
  });
});

await checkAsync("путь с .. отклоняется и файл не появляется", async () => {
  await withTemp(async (dir) => {
    const text = [
      "```patch",
      "--- /dev/null",
      "+++ b/../escaped.txt",
      "@@ -0,0 +1 @@",
      "+bad",
      "```",
    ].join("\n");
    const result = await applyPatchContractFromText(text, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "rejected");
    assert.match(result.errors.join(" "), /родительский сегмент|write-scope/);
    await assert.rejects(fs.stat(path.join(dir, "..", "escaped.txt")));
  });
});

await checkAsync("абсолютный путь вне write-scope отклоняется", async () => {
  await withTemp(async (dir) => {
    const outside = path.join(os.tmpdir(), `st12913-outside-${Date.now()}.txt`);
    const text = [
      "```json",
      JSON.stringify({ ops: [{ op: "create", path: outside, content: "bad" }] }),
      "```",
    ].join("\n");
    const result = await applyPatchContractFromText(text, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "rejected");
    assert.match(result.errors.join(" "), /вне write-scope/);
    await assert.rejects(fs.stat(outside));
  });
});

await checkAsync("битый контекст хунка не меняет файл", async () => {
  await withTemp(async (dir) => {
    const target = path.join(dir, "a.txt");
    await fs.writeFile(target, "one\ntwo\nthree\n", "utf8");
    const text = [
      "```patch",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1,3 +1,3 @@",
      " one",
      "-WRONG",
      "+TWO",
      " three",
      "```",
    ].join("\n");
    const result = await applyPatchContractFromText(text, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "rejected");
    assert.match(result.errors.join(" "), /ожидалось/);
    assert.equal(await fs.readFile(target, "utf8"), "one\ntwo\nthree\n");
  });
});

await checkAsync("ошибка во втором файле не применяет первый", async () => {
  await withTemp(async (dir) => {
    const target = path.join(dir, "a.txt");
    await fs.writeFile(target, "one\n", "utf8");
    const text = [
      "```patch",
      "--- a/a.txt",
      "+++ b/a.txt",
      "@@ -1 +1 @@",
      "-one",
      "+ONE",
      "--- /dev/null",
      "+++ b/../escape.txt",
      "@@ -0,0 +1 @@",
      "+bad",
      "```",
    ].join("\n");
    const result = await applyPatchContractFromText(text, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "rejected");
    assert.equal(await fs.readFile(target, "utf8"), "one\n");
  });
});

await checkAsync("несколько блоков отклоняются до записи", async () => {
  await withTemp(async (dir) => {
    const text = `${UPDATE_PATCH}\n\n${UPDATE_PATCH}`;
    const result = await applyPatchContractFromText(text, { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "rejected");
    assert.match(result.errors.join(" "), /более одного/);
  });
});

await checkAsync("нет патча — no_patch без изменений", async () => {
  await withTemp(async (dir) => {
    const result = await applyPatchContractFromText("просто текст", { cwd: dir, writeScope: policy(dir) });
    assert.equal(result.status, "no_patch");
    assert.equal(result.format, null);
    assert.equal(formatPatchResult(result), "ST-129.13: PATCH/EDIT_OPS не найден");
  });
});

check("repair prompt содержит ошибки и инструкцию", () => {
  const result = {
    status: "rejected",
    format: "patch",
    files: [],
    applied: [],
    errors: ["строка 3: ожидалось one"],
  };
  const prompt = buildPatchRepairPrompt(result);
  assert.match(prompt, /ST-129\.13/);
  assert.match(prompt, /ожидалось one/);
  assert.match(prompt, /PATCH\/EDIT_OPS/);
  assert.match(buildPatchContractInstruction(), /fenced-блоком/);
});

check("patchOutputText сериализует объект и сохраняет строку", () => {
  assert.equal(patchOutputText("abc"), "abc");
  assert.equal(patchOutputText(undefined), "");
  assert.equal(patchOutputText({ a: 1 }), '{"a":1}');
});

await checkAsync("formatPatchResult сообщает об успехе", async () => {
  await withTemp(async (dir) => {
    await fs.writeFile(path.join(dir, "a.txt"), "one\ntwo\nthree\n", "utf8");
    const result = await applyPatchContractFromText(UPDATE_PATCH, { cwd: dir, writeScope: policy(dir) });
    assert.match(formatPatchResult(result), /применён patch/);
  });
});

await checkAsync("executeExecutionPlan применяет PATCH и сохраняет patchFormat/patchApplied", async () => {
  await withTemp(async (dir) => {
    const target = path.join(dir, "good.txt");
    await fs.writeFile(target, "one\ntwo\n", "utf8");
    let calls = 0;
    const prompts = [];
    const localExecutor = {
      id: "local",
      supports: (route) => route.executor === "local",
      execute: ({ context }) => {
        calls += 1;
        prompts.push(context.prompt ?? "");
        return { output: calls === 1 ? UPDATE_PATCH2 : "done" };
      },
    };
    const plan = await execution.buildExecutionPlan(
      execution.createAdHocRunContext("ST-129.13 patch", {
        taskName: "st12913-patch",
        cwd: dir,
        taskType: "run_tests",
        riskClass: "R0",
      }),
    );
    const run = await execution.executeExecutionPlan(plan, {
      executors: [localExecutor],
      gate: () => ({ ok: true }),
      escalation: { enabled: true },
      patchContract: { enabled: true, allowOutside: true, repairRetry: 0 },
    });

    assert.equal(run.status, "passed");
    assert.equal(calls, 1);
    assert.equal(await fs.readFile(target, "utf8"), "one\ndeux\n");
    assert.equal(run.steps[0].patchApplied, true);
    assert.equal(run.steps[0].patchFormat, "patch");
    assert.match(prompts[0], /PATCH\/EDIT_OPS/);
  });
});

await checkAsync("битый PATCH не меняет FS и уходит в repair-retry", async () => {
  await withTemp(async (dir) => {
    const target = path.join(dir, "good.txt");
    await fs.writeFile(target, "one\ntwo\n", "utf8");
    let calls = 0;
    const prompts = [];
    const localExecutor = {
      id: "local",
      supports: (route) => route.executor === "local",
      execute: ({ context }) => {
        calls += 1;
        prompts.push(context.prompt ?? "");
        return { output: calls === 1 ? BAD_PATCH : UPDATE_PATCH2 };
      },
    };
    const plan = await execution.buildExecutionPlan(
      execution.createAdHocRunContext("ST-129.13 repair", {
        taskName: "st12913-repair",
        cwd: dir,
        taskType: "run_tests",
        riskClass: "R0",
      }),
    );
    const run = await execution.executeExecutionPlan(plan, {
      executors: [localExecutor],
      gate: () => ({ ok: true }),
      escalation: { enabled: true },
      patchContract: { enabled: true, allowOutside: true, repairRetry: 1 },
    });

    assert.equal(run.status, "passed");
    assert.equal(calls, 2);
    assert.match(prompts[1], /ST-129\.13/);
    assert.match(prompts[1], /repair|исправ/i);
    assert.equal(await fs.readFile(target, "utf8"), "one\ndeux\n");
    assert.equal(run.steps[0].patchApplied, true);
  });
});

console.log(`\n${passed} checks passed`);
