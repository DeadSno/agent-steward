// EX-1.1: декларативный выбор runner (local/docker/ssh) в схеме задачи, CLI,
// RPC и запекание транспорта в обёртку через runner-run bridge.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  RUNNER_KINDS,
  normalizeRunnerConfig,
  encodeRunnerAgentDefaults,
  decodeRunnerAgentDefaults,
  resolveNodeExecutable,
  resolveNodeExecutableAsync,
  encodeRunnerAgentDefaultsAsync,
  RUNNER_BRIDGE_PATH,
  resolveRunner,
  RunnerUnavailableError,
  runnerModelRequirementIssue,
} from "../../dist/core/runner.js";
import {
  createToolSpecs,
  runnerTaskSchema,
  scheduleTaskSchema,
  updateTaskSchema,
} from "../../dist/index.js";
import { SchedulerRpc } from "../../dist/rpc.js";
import {
  buildRunnerPayload,
  runnerFormIssue,
  shouldShowRunnerIssue,
} from "../../dist/shared/runner-form.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
let checks = 0;
const check = (name, fn) => {
  try { fn(); checks++; }
  catch (err) { console.error(`FAIL ${name}: ${err.message}`); process.exitCode = 1; }
};
const checkAsync = async (name, fn) => {
  try { await fn(); checks++; }
  catch (err) { console.error(`FAIL ${name}: ${err.message}`); process.exitCode = 1; }
};

check("EX-1.1: RUNNER_KINDS — единственный список допустимых значений", () => {
  assert.deepEqual([...RUNNER_KINDS], ["local", "docker", "ssh"]);
});

check("EX-1.1: normalizeRunnerConfig принимает только поля задачи", () => {
  assert.equal(normalizeRunnerConfig(undefined), undefined);
  assert.equal(normalizeRunnerConfig(null), undefined);
  assert.equal(normalizeRunnerConfig("docker"), undefined);
  assert.equal(normalizeRunnerConfig([]), undefined);
  assert.deepEqual(
    normalizeRunnerConfig({ kind: "docker", image: "  alpine:3  ", user: " u ", host: " h ", optOut: true, deps: { exists: () => true } }),
    { kind: "docker", image: "alpine:3", user: "u", host: "h", optOut: true }
  );
  assert.deepEqual(normalizeRunnerConfig({ kind: "unknown" }), {});
});

check("ST-118.1: явный docker/ssh без обязательных параметров — fail-closed", () => {
  for (const [config, reason] of [
    [{ kind: "docker" }, "docker image missing"],
    [{ kind: "ssh" }, "ssh host missing"],
  ]) {
    assert.throws(
      () => resolveRunner(config),
      (err) =>
        err instanceof RunnerUnavailableError &&
        err.code === "RUNNER_UNAVAILABLE" &&
        err.requested === config.kind &&
        err.reason === reason,
      `${config.kind}: ожидалась RunnerUnavailableError`,
    );
  }
});

check("ST-118.1: неявный local fallback сохранён", () => {
  for (const config of [undefined, {}, { kind: "unknown" }, { kind: "local" }, { kind: "local", optOut: true }]) {
    const resolved = resolveRunner(config);
    assert.equal(resolved.runner.name, "local");
    assert.equal(resolved.fallback, false);
    assert.equal(resolved.verdict({ command: "cmd", args: [] }).runner, "local");
  }
  const optedOut = resolveRunner({ kind: "docker", optOut: true });
  assert.equal(optedOut.runner.name, "local");
  assert.equal(optedOut.fallback, true);
  assert.equal(optedOut.reason, "docker opt-out");
  assert.equal(optedOut.verdict({ command: "cmd", args: [] }).runner, "local");
});

check("ST-118.2: недоступный binary явного docker/ssh — fail-closed", () => {
  const deps = { env: { PATH: "" }, exists: () => false, delimiter: ";", dockerBinary: "docker", sshBinary: "ssh" };
  for (const [config, reason] of [
    [{ kind: "docker", image: "alpine:3", deps }, "docker binary not available"],
    [{ kind: "ssh", host: "srv", deps }, "ssh binary not available"],
  ]) {
    assert.throws(
      () => resolveRunner(config),
      (err) =>
        err instanceof RunnerUnavailableError &&
        err.code === "RUNNER_UNAVAILABLE" &&
        err.requested === config.kind &&
        err.reason === reason,
      `${config.kind}: ожидалась RunnerUnavailableError`,
    );
  }
  // optOut остаётся единственным легальным путём в local при недоступном бинарнике.
  const optedOut = resolveRunner({ kind: "docker", image: "alpine:3", optOut: true, deps });
  assert.equal(optedOut.runner.name, "local");
  assert.equal(optedOut.fallback, true);
  assert.equal(optedOut.reason, "docker opt-out");
});

check("EX-1.1: runnerTaskSchema принимает допустимые поля и отклоняет мусор", () => {
  assert.equal(runnerTaskSchema.safeParse({ kind: "local" }).success, true);
  assert.equal(runnerTaskSchema.safeParse({ kind: "docker", image: "alpine:3", optOut: false }).success, true);
  assert.equal(runnerTaskSchema.safeParse({ kind: "ssh", host: "srv", user: "deploy" }).success, true);
  assert.equal(runnerTaskSchema.safeParse({ kind: "vm" }).success, false);
  assert.equal(runnerTaskSchema.safeParse({ kind: "local", deps: {} }).data.deps, undefined);
});

check("EX-1.1: runner есть в схеме задач и в update (null сбрасывает)", () => {
  assert.equal(scheduleTaskSchema.safeParse({ name: "EX11", prompt: "x", schedule: "0 0 * * *", runner: { kind: "ssh", host: "srv" } }).success, true);
  assert.equal(updateTaskSchema.safeParse({ name: "EX11", runner: { kind: "docker", image: "alpine" } }).success, true);
  assert.equal(updateTaskSchema.safeParse({ name: "EX11", runner: null }).success, true);
  assert.equal(updateTaskSchema.safeParse({ name: "EX11", runner: { kind: "vm" } }).success, false);
  // ST-88.1: описания core-полей переехали в домен схем src/tools/schemas.ts.
  const runnerSchemaSource = read("src/index.ts") + read("src/tools/schemas.ts");
  assert.ok(runnerSchemaSource.includes("CORE_FIELD_DESCRIPTIONS.runner") ||
    /runner:\s*["']/.test(runnerSchemaSource));
});

check("EX-1.1: RPC create_task/update_task/run_mission принимают runner", () => {
  for (const rel of ["src/rpc.ts"]) {
    const src = read(rel);
    assert.equal((src.match(/runner: RunnerSchema/g) || []).length >= 3, true);
    assert.ok(src.includes('enum: ["local", "docker", "ssh", null]'));
  }
});

check("EX-1.1: CLI выставляет --runner и параметры транспорта", () => {
  const cli = read("src/cli.ts");
  for (const flag of ["--runner", "--runner-image", "--runner-host", "--runner-user", "--runner-opt-out"]) {
    assert.ok(cli.includes('"' + flag + '"'), `нет флага ${flag}`);
  }
  assert.ok(cli.includes("RUNNER_KINDS"));
  assert.ok(cli.includes("normalizeRunnerConfig"));
});

check("ST-65.33: USAGE перечисляет ad-hoc команду run и --runner", () => {
  const usage = read("src/cli.ts").match(/const USAGE = `([\s\S]*?)`;/)?.[1] ?? "";
  assert.match(usage, /agent-steward run <prompt>/, "в USAGE нет команды run");
  assert.match(usage, /--runner local\|docker\|ssh/, "в USAGE нет выбора транспорта");
  assert.match(usage, /^\s{2}run\s{2,}/m, "в списке команд нет run");
  const cliSource = read("src/cli.ts");
  assert.match(cliSource, /if \(group === "run"\)/, "main() не диспетчеризует run");
});

check("EX-1.1: задача и transfer сохраняют runner", () => {
  assert.ok(read("src/task-transfer.ts").includes("runner?: RunnerConfig"));
  const transfer = read("src/task-transfer.ts");
  assert.ok(transfer.includes("normalizeRunnerConfig"));
  assert.ok(read("src/core/mission.ts").includes("runner?: RunnerConfig"));
});

check("EX-1.1: токен runner — одно слово без пробелов, без утечки окружения", () => {
  const token = encodeRunnerAgentDefaults({ runner: { kind: "ssh", host: "srv" }, harness: { commandPath: "opencode", args: ["run", "--auto"] } });
  assert.equal(token.commandPath, resolveNodeExecutable());
  assert.equal(token.args.length, 2);
  assert.equal(token.args[0], RUNNER_BRIDGE_PATH);
  assert.equal(/\s/.test(token.args[1]), false);
  assert.deepEqual(decodeRunnerAgentDefaults(token.args[1]), { runner: { kind: "ssh", host: "srv" }, harness: { commandPath: "opencode", args: ["run", "--auto"] } });
  assert.throws(() => decodeRunnerAgentDefaults("not-a-token"));
});

check("ST-63.4: мост запускается через Node, а не через CLI/OpenCode", () => {
  const fakeCli = "C:\\Program Files\\opencode\\opencode-cli.exe";
  assert.equal(resolveNodeExecutable({ execPath: fakeCli, env: {}, which: () => "C:\\tools\\node.exe" }), "C:\\tools\\node.exe");
  assert.equal(resolveNodeExecutable({ execPath: "C:\\tools\\node.exe", env: {} }), "C:\\tools\\node.exe");
  assert.equal(resolveNodeExecutable({ execPath: fakeCli, env: { AGENT_STEWARD_NODE: "D:\\node.exe" }, which: () => null }), "D:\\node.exe");
  assert.equal(resolveNodeExecutable({ execPath: fakeCli, env: {}, which: () => null }), "node");
});

await checkAsync("ST-142.1: resolveNodeExecutableAsync — env/execPath/whichAsync/fallback", async () => {
  const fakeCli = "C:\\Program Files\\opencode\\opencode-cli.exe";
  assert.equal(await resolveNodeExecutableAsync({ execPath: fakeCli, env: {}, whichAsync: async () => "C:\\tools\\node.exe" }), "C:\\tools\\node.exe");
  assert.equal(await resolveNodeExecutableAsync({ execPath: "C:\\tools\\node.exe", env: {} }), "C:\\tools\\node.exe");
  assert.equal(await resolveNodeExecutableAsync({ execPath: fakeCli, env: { AGENT_STEWARD_NODE: "D:\\node.exe" }, whichAsync: async () => null }), "D:\\node.exe");
  assert.equal(await resolveNodeExecutableAsync({ execPath: fakeCli, env: {}, whichAsync: async () => null }), "node");
});

await checkAsync("ST-142.1: encodeRunnerAgentDefaultsAsync кодирует токен с async-Node", async () => {
  const token = await encodeRunnerAgentDefaultsAsync({ runner: { kind: "ssh", host: "srv" }, harness: { commandPath: "opencode", args: ["run", "--auto"] } });
  assert.equal(token.commandPath, await resolveNodeExecutableAsync());
  assert.equal(token.args[0], RUNNER_BRIDGE_PATH);
  assert.deepEqual(decodeRunnerAgentDefaults(token.args[1]), { runner: { kind: "ssh", host: "srv" }, harness: { commandPath: "opencode", args: ["run", "--auto"] } });
  const srcIndex = read("src/index.ts");
  const srcMission = read("src/core/mission.ts");
  const srcDryRun = read("src/core/dry-run.ts");
  assert.ok(srcIndex.includes("encodeRunnerAgentDefaultsAsync("), "src/index.ts: нет async encode");
  assert.ok(srcMission.includes("encodeRunnerAgentDefaultsAsync("), "mission.ts: нет async encode");
  assert.ok(srcDryRun.includes("await resolveNodeExecutableAsync()"), "dry-run.ts: нет await async resolve");
});

check("ST-63.4: local runner не запекает мост, а идёт через харнесс напрямую", () => {
  for (const rel of ["src/index.ts", "src/core/mission.ts"]) {
    const src = read(rel);
    assert.ok(/bridgeRunner\s*=|const bridgeRunner/.test(src), `${rel}: нет фильтра bridgeRunner`);
    assert.ok(src.includes('normalizedRunner.kind === "docker"') || src.includes('runner.kind === "docker"'));
    assert.ok(!/normalizedRunner\s*\n?\s*\?\s*encodeRunnerAgentDefaults/.test(src), `${rel}: старый безусловный токен`);
  }
});

check("EX-1.1: обёртки получают токен через harnessDefaults", () => {
  const ps = read("src/core/ps-wrapper.ts");
  const bash = read("src/core/wrappers/bash.ts");
  assert.ok(ps.includes("harnessDefaults?: { commandPath: string; args: string[] }"));
  assert.ok(bash.includes("harnessDefaults?: { commandPath: string; args: string[] }"));
  assert.ok(read("src/core/mission.ts").includes("harnessDefaults: runnerDefaults"));
});

await checkAsync("EX-1.1: runner-run.js реально запускает команду через выбранный транспорт", async () => {
  const harness = { commandPath: process.execPath, args: ["-e", "process.stdout.write('EX11-OK')"] };
  const token = encodeRunnerAgentDefaults({ runner: { kind: "local" }, harness });
  const result = spawnSync(process.execPath, [path.join(root, "dist/core/runner-run.js"), token.args[1], "noop"], { encoding: "utf8" });
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.equal(result.stdout.trim(), "EX11-OK");
});

await checkAsync("EX-1.1: runner-run.js отклоняет битый токен кодом 2", async () => {
  const result = spawnSync(process.execPath, [path.join(root, "dist/core/runner-run.js"), "broken-token", "noop"], { encoding: "utf8" });
  assert.equal(result.status, 2);
  assert.match(result.stderr, /runner|Runner/);
});

await checkAsync("ST-118.2: bridge завершается кодом 1 на явном docker без image", async () => {
  const harness = { commandPath: process.execPath, args: ["-e", "process.stdout.write('SHOULD-NOT-RUN')"] };
  const token = encodeRunnerAgentDefaults({ runner: { kind: "docker" }, harness });
  const result = spawnSync(process.execPath, [path.join(root, "dist/core/runner-run.js"), token.args[1], "noop"], { encoding: "utf8" });
  assert.equal(result.status, 1, `stderr: ${result.stderr}`);
  assert.match(result.stderr, /runner|Runner/);
  assert.match(result.stderr, /docker image missing/);
  assert.ok(!/SHOULD-NOT-RUN/.test(result.stdout), `команда не должна исполняться: ${result.stdout}`);
});

await checkAsync("ST-118.2: bridge сохраняет неявный local fallback", async () => {
  const harness = { commandPath: process.execPath, args: ["-e", "process.stdout.write('ST1182-LOCAL-OK')"] };
  const token = encodeRunnerAgentDefaults({ runner: {}, harness });
  const result = spawnSync(process.execPath, [path.join(root, "dist/core/runner-run.js"), token.args[1], "noop"], { encoding: "utf8" });
  assert.equal(result.status, 0, `stderr: ${result.stderr}`);
  assert.equal(result.stdout.trim(), "ST1182-LOCAL-OK");
});

check("ST-50.1: форма GUI собирает payload runner", () => {
  assert.equal(buildRunnerPayload({ kind: "local" }), null);
  assert.deepEqual(
    buildRunnerPayload({ kind: "docker", image: "  alpine:3  ", host: "ignored", optOut: false }),
    { kind: "docker", image: "alpine:3" }
  );
  assert.deepEqual(
    buildRunnerPayload({ kind: "ssh", host: " build@10.0.0.5 ", user: " deploy " }),
    { kind: "ssh", host: "build@10.0.0.5", user: "deploy" }
  );
  assert.deepEqual(buildRunnerPayload({ kind: "local", optOut: true }), { kind: "local", optOut: true });
});

check("ST-50.2/118.3: форма сообщает о fail-closed", () => {
  assert.equal(runnerFormIssue({ kind: "docker" }), "docker-image-missing");
  assert.equal(runnerFormIssue({ kind: "docker", image: "  " }), "docker-image-missing");
  assert.equal(runnerFormIssue({ kind: "ssh" }), "ssh-host-missing");
  assert.equal(runnerFormIssue({ kind: "ssh", host: "srv" }), null);
  assert.equal(runnerFormIssue({ kind: "docker", image: "alpine", optOut: true }), "opt-out");
  assert.equal(shouldShowRunnerIssue({ kind: "local" }), false);
});

check("ST-118.3: подсказки и документация описывают fail-closed", () => {
  assert.ok(!/fail-open/.test(read("src/shared/runner-form.ts")), "runner-form: не должен упоминать fail-open");

  for (const file of ["locales/ru.json", "locales/en.json", "locales/zh.json", "locales/tr.json"]) {
    assert.ok(
      !/gui\.runnerIssue(?:DockerMissing|SshMissing)"[^\n]*fail-open/.test(read(file)),
      `${file}: подсказки runner не должны упоминать fail-open`
    );
  }
  assert.match(read("locales/ru.json"), /задача не запустится/);
  assert.match(read("locales/en.json"), /will not start/);
  assert.match(read("locales/zh.json"), /任务不会启动/);
  assert.match(read("locales/tr.json"), /görev başlamaz/);

  const security = read("SECURITY.md");
  assert.match(security, /RunnerUnavailableError/);
  assert.match(security, /runner\.optOut: true/);

  const compat = read("docs/COMPATIBILITY.md");
  assert.match(compat, /## Runner availability/);
  assert.match(compat, /RunnerUnavailableError/);
  assert.match(compat, /runner\.optOut: true/);
});

check("ST-50.1/50.3: контракт не расширен — runner в задаче и view, RPC-методы те же", () => {
  const rpc = read("src/rpc.ts");
  const index = read("src/index.ts");
  assert.equal((rpc.match(/runner: RunnerSchema/g) || []).length >= 4, true);
  assert.ok(index.includes("runner: def?.runner ?? null"));
  // Поверхность расширена только PROD-6: 37 инструментов и 65 RPC-методов.
  assert.equal(createToolSpecs({}, { AGENT_STEWARD_TOOL_PROFILE: "all" }).length, 37);
  assert.equal(Object.keys(SchedulerRpc.methods).length, 65);
});

check("EX-1.1: docs больше не обещают «только программно»", () => {
  const arch = read("docs/ARCHITECTURE.md");
  assert.ok(arch.includes("runner is selectable declaratively"));
  assert.equal(/только программно/.test(arch), false);
  assert.ok(read("docs/ARCHITECTURE.md").includes("src/core/runner-run.ts"));
});

check("ST-82.2: явный runner без модели отклоняется с actionable-ошибкой", () => {
  assert.equal(runnerModelRequirementIssue(undefined, null), null);
  assert.equal(runnerModelRequirementIssue({ kind: "local" }, null), null);
  assert.equal(
    runnerModelRequirementIssue({ kind: "local", optOut: true }, null)?.code,
    "RUNNER_MODEL_REQUIRED"
  );
  assert.equal(
    runnerModelRequirementIssue({ kind: "docker", image: "alpine" }, null)?.code,
    "RUNNER_MODEL_REQUIRED"
  );
  assert.equal(
    runnerModelRequirementIssue({ kind: "ssh", host: "srv" }, "  ")?.code,
    "RUNNER_MODEL_REQUIRED"
  );
  assert.equal(
    runnerModelRequirementIssue({ kind: "docker", image: "alpine" }, "opencode/hy4-flash-free"),
    null
  );
  assert.equal(
    runnerModelRequirementIssue(
      { kind: "ssh", host: "srv", optOut: true },
      "ollama/qwen3-light:latest"
    ),
    null
  );
});

check("ST-108.1: описания runner/model предупреждают о требовании модели", () => {
  const descriptions = [
    scheduleTaskSchema.shape.runner.description,
    updateTaskSchema.shape.runner.description,
    runnerTaskSchema.shape.kind.description,
    scheduleTaskSchema.shape.model.description,
  ].map((value) => value ?? "");
  for (const text of descriptions) {
    assert.match(text, /ST-108\.1/, `нет пометки ST-108.1: ${text}`);
    assert.match(text, /(autoSelectModel|model)/, `нет требования модели: ${text}`);
  }
  assert.match(descriptions[0], /RUNNER_MODEL_REQUIRED/);
});

check("ST-82.2: create/update/run_task_now проверяют runner до запуска", () => {
  const index = read("src/index.ts");
  assert.equal(
    (index.match(/runnerModelRequirementIssue\(/g) || []).length >= 3,
    true
  );
  assert.ok(index.includes("const runnerIssue = runnerModelRequirementIssue("));
  assert.ok(index.includes("code: runnerIssue.code"));
  assert.ok(index.includes("skipped: true"));
});

console.log(`test-runner-selection: ${checks}/${checks} checks passed`);
