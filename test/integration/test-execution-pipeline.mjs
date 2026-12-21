/**
 * AC-1: единый путь createRun → план → маршрут → исполнение → GATE → ledger.
 *
 * Тест не регистрирует задачи в ОС: зарегистрированная задача и ad-hoc миссия
 * проходят один и тот же код, а транспорт подменён исполнителем.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

let failures = 0;
const check = (name, ok, detail) => {
  if (ok) {
    console.log(`OK: ${name}`);
  } else {
    failures += 1;
    console.error(`FAIL: ${name}${detail ? ` — ${detail}` : ""}`);
  }
};

// PL-84: переменные workspace env наследуются обёрткой задачи и попадают даже
// в дочерние тестовые сюиты. Без явного сброса PL-25/PL-47 проверки worktree
// становятся недетерминированными: внешний AGENT_STEWARD_GATE_ALLOW_PATHS=src
// «разрешает» чужую правку, которую тест обязан поймать.
for (const key of ["AGENT_STEWARD_GATE_ALLOW_PATHS", "AGENT_STEWARD_CHILD_RUN"]) {
  delete process.env[key];
}
check(
  "PL-84: внешние gate/child env сброшены перед проверками",
  !("AGENT_STEWARD_GATE_ALLOW_PATHS" in process.env) &&
    !("AGENT_STEWARD_CHILD_RUN" in process.env),
);

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-ac1-"));
const dbPath = path.join(tempRoot, "ac1.db");

const { initDb, closeDb, getDb } = await import("../../dist/db/index.js");
const repo = await import("../../dist/db/runs-repo.js");
const ac1 = await import("../../dist/core/execution.js");
const audit = await import("../../dist/core/audit.js");
const mission = await import("../../dist/core/mission.js");
// record-history имеет isDirectInvocation guard — импорт не запускает main().
const recorder = await import("../../dist/core/record-history.js");
const settings = await import("../../dist/db/settings-repo.js");
const hybridPolicy = await import("../../dist/core/hybrid-policy.js");

initDb(dbPath);

// --- 1. AC-1.1: контракт RunContext -----------------------------------------
const registered = ac1.createRegisteredRunContext({
  name: "registered-report",
  prompt: "run tests; write file",
  workingDirectory: tempRoot,
  model: "local/model",
  allowedTools: ["read"],
  deniedTools: ["shell"],
  qualityGate: "npm test",
});
check("registered: origin = registered", registered.origin === "registered");
check("registered: mission = prompt", registered.mission === registered.prompt);
check("registered: cwd из definition", registered.cwd === tempRoot);
check("registered: профиль и модель", registered.profile.model === "local/model");
check("registered: safety policy по умолчанию hybrid", registered.safety.policy === "hybrid");
check("registered: allowed/denied разведены", registered.safety.allowedTools[0] === "read" && registered.safety.deniedTools[0] === "shell");
check("registered: qualityGate в metadata", registered.metadata.qualityGate === "npm test");

const adhoc = ac1.createAdHocRunContext("run tests; write file", {
  taskName: "adhoc-report",
  cwd: tempRoot,
  policy: "secure",
});
check("ad-hoc: origin = ad-hoc", adhoc.origin === "ad-hoc");
check("ad-hoc: имя из overrides", adhoc.taskName === "adhoc-report");
check("ad-hoc: policy secure", adhoc.safety.policy === "secure");
check("ad-hoc: session = new", adhoc.profile.session === "new");

let emptyMissionRejected = false;
try {
  ac1.createAdHocRunContext("   ");
} catch {
  emptyMissionRejected = true;
}
check("ad-hoc: пустая миссия отклонена", emptyMissionRejected);

let conflictRejected = false;
try {
  ac1.validateRunContext({
    ...adhoc,
    safety: { policy: "hybrid", allowedTools: ["read"], deniedTools: ["read"] },
  });
} catch {
  conflictRejected = true;
}
check("validate: инструмент не может быть разрешён и запрещён", conflictRejected);

let badPolicyRejected = false;
try {
  ac1.validateRunContext({
    ...adhoc,
    safety: { policy: "anything" },
  });
} catch {
  badPolicyRejected = true;
}
check("validate: неизвестная политика отклонена", badPolicyRejected);

// --- 2. AC-1.3: план и трассировка без исполнения ---------------------------
const registeredPlan = await ac1.buildExecutionPlan(registered);
const adhocPlan = await ac1.buildExecutionPlan(adhoc);

check("plan: зарегистрированная задача разложена на 2 шага", registeredPlan.steps.length === 2);
check("plan: ad-hoc разложен на 2 шага", adhocPlan.steps.length === 2);
check(
  "plan: одинаковые шаги у registered и ad-hoc",
  registeredPlan.steps.map((s) => s.taskType).join(",") === adhocPlan.steps.map((s) => s.taskType).join(","),
);
check(
  "plan: run tests маршрутизирован local/direct",
  registeredPlan.steps[0].route.target === "local" &&
    registeredPlan.steps[0].route.transport === "direct",
);
check(
  "plan: write file маршрутизирован local/direct",
  registeredPlan.steps[1].route.target === "local",
);
check("plan: источник эвристики", registeredPlan.source === "heuristic");
check("plan: предупреждений нет", registeredPlan.warnings.length === 0);

// FAZA-A (QW-1): объяснение маршрута есть у каждого шага плана.
check(
  "FAZA-A: plan несёт routingReason/decisionTrace",
  registeredPlan.steps.every(
    (step) =>
      typeof step.trace?.routingReason === "string" &&
      /^(STATIC-RULE|CAPABILITY):/.test(step.trace.routingReason) &&
      step.trace?.taskType === step.route.taskType &&
      step.trace?.target === step.route.target,
  ),
);
check(
  "TI-22: флаг Router v2 выключен — след есть в shadow-режиме, маршрут не тронут",
  hybridPolicy.isHybridRouterV2EnforceEnabled() === false &&
    registeredPlan.steps.every(
      (step) =>
        step.trace?.routerV2?.mode === "shadow" &&
        step.trace?.routerV2?.enforced === false &&
        step.trace?.routerV2?.prediction !== undefined,
    ),
);

// FAZA-A: при включённом флаге вердикт фиксируется в след, но маршрут не меняется
// (гейт enforce закрыт: нет shadow-win). Флаг сбрасывается в finally, чтобы не затронуть другие сюиты.
try {
  hybridPolicy.setHybridRouterV2EnforceEnabled(true);
  const flaggedPlan = await ac1.buildExecutionPlan(registered);
  check(
    "FAZA-A: Router v2 включён — план фиксирует закрытый гейт без enforced",
    flaggedPlan.steps.every(
      (step) =>
        step.trace?.routerV2?.enforced === false &&
        step.trace.routerV2.gateOpen === false &&
        typeof step.trace.routerV2.target === "string",
    ),
  );
  check(
    "FAZA-A: включение флага не меняет маршрут local/direct",
    flaggedPlan.steps[0].route.target === registeredPlan.steps[0].route.target,
  );
} finally {
  hybridPolicy.setHybridRouterV2EnforceEnabled(false);
}

const trace = ac1.describeExecutionPlan(registeredPlan);
check("trace: содержит имя задачи", trace.includes("registered-report"));
check("trace: содержит маршрут local/direct", trace.includes("local/direct"));
check("trace: содержит оба шага", trace.includes("run tests") && trace.includes("write file"));
check("dry-run не создал запуск", repo.listRuns("registered-report", 10).length === 0);

// --- 3. AC-1.4: registered и ad-hoc проходят один путь -----------------------
const calls = [];
const executor = {
  id: "fake",
  supports: (route) => route.executor !== null,
  execute: ({ step, context }) => {
    calls.push({ step: step.stepName, origin: context.origin });
    return { output: { step: step.stepName, origin: context.origin } };
  },
};

const registeredRun = await ac1.executeExecutionPlan(registeredPlan, { executors: [executor] });
const adhocRun = await ac1.executeExecutionPlan(adhocPlan, { executors: [executor] });

check("execute: registered завершён passed", registeredRun.status === "passed");
check("execute: ad-hoc завершён passed", adhocRun.status === "passed");
check(
  "execute: оба запуска исполнили одинаковые шаги",
  registeredRun.steps.map((s) => s.stepName).join(",") === adhocRun.steps.map((s) => s.stepName).join(","),
);
check(
  "execute: один исполнитель получил оба origin",
  calls.some((c) => c.origin === "registered") && calls.some((c) => c.origin === "ad-hoc"),
);
check(
  "ledger: registered run записан",
  repo.getRun(registeredRun.runId)?.status === "passed",
);
check(
  "ledger: все шаги registered passed",
  repo.listRunSteps(registeredRun.runId).every((s) => s.status === "passed"),
);
check(
  "ledger: output шага сохранён",
  JSON.stringify(repo.getStep(registeredRun.runId, "run tests")?.output) ===
    JSON.stringify({ step: "run tests", origin: "registered" }),
);
check(
  "ledger: metadata содержит origin и маршруты",
  repo.getRun(adhocRun.runId)?.metadata?.origin === "ad-hoc" &&
    Array.isArray(repo.getRun(adhocRun.runId)?.metadata?.routes),
);
check(
  "FAZA-A:Routing trace шага сохранён в ledger",
  repo.listRunSteps(registeredRun.runId).every(
    (step, index) =>
      typeof step.metadata?.routingReason === "string" &&
      step.metadata?.target === registeredPlan.steps[index]?.route.target,
  ),
);
check(
  "FAZA-A: routes запуска несут объяснение маршрута",
  repo.getRun(registeredRun.runId)?.metadata?.routes?.every(
    (route) => typeof route.routingReason === "string",
  ),
);
check(
  "execute: attempt = 1 у первого шага",
  registeredRun.steps[0].attempt === 1,
);

// --- 4. GATE отклоняет результат -------------------------------------------
const gatePlan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("run tests; write file", {
    taskName: "gate-report",
    cwd: tempRoot,
    // ARCH-7: этот тест проверяет GATE, а не очередь одобрений — держим R0.
    riskClass: "R0",
  }),
);
const gateRun = await ac1.executeExecutionPlan(gatePlan, {
  executors: [executor],
  gate: ({ step }) =>
    step.stepName === "write file" ? { ok: false, reason: "GATE: запись запрещена" } : { ok: true },
});

check("gate: запуск failed", gateRun.status === "failed");
check("gate: первый шаг passed", gateRun.steps[0].status === "passed");
check("gate: второй шаг failed", gateRun.steps[1].status === "failed");
check("gate: причина сохранена", gateRun.error?.includes("GATE: запись запрещена"));
check("gate: шаг failed в ledger", repo.getStep(gateRun.runId, "write file")?.status === "failed");

// --- 5. review/explore пропускается, а не исполняется ----------------------
const reviewPlan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("сделай что-то неведомое", {
    taskName: "review-report",
    cwd: tempRoot,
    taskType: "totally_unknown_task",
    // ARCH-7: проверяем пропуск review-шага, а не очередь одобрений.
    riskClass: "R0",
  }),
  // EV-2.3: этот тест проверяет Legacy-поведение пропуска explore, а не bandit.
  { exploreBudget: { enabled: false } },
);
check("plan: неизвестный тип уходит в explore", reviewPlan.steps[0].route.target === "explore");
check("plan: предупреждение о пропуске", reviewPlan.warnings.length === 1);
const reviewRun = await ac1.executeExecutionPlan(reviewPlan, { executors: [executor] });
check("review: запуск passed", reviewRun.status === "passed");
check("review: шаг skipped", reviewRun.steps[0].status === "skipped");
check(
  "review: статус skipped в ledger",
  repo.getStep(reviewRun.runId, reviewRun.steps[0].stepName)?.status === "skipped",
);

// --- 6. AC-1.2: OpenCode-исполнитель не зависит от ядра -------------------
const invocations = [];
const opencode = ac1.createOpenCodeExecutor((input) => {
  invocations.push(input);
  return `done: ${input.step.taskType}`;
});
const opencodeRun = await ac1.executeExecutionPlan(registeredPlan, { executors: [opencode] });
check("opencode: исполнитель поддерживает local", opencode.supports(registeredPlan.steps[0].route));
check("opencode: план выполнен", opencodeRun.status === "passed");
check("opencode: получил промпт и cwd", invocations[0].prompt === registeredPlan.context.prompt && invocations[0].cwd === tempRoot);
check("opencode: получил модель", invocations[0].model === "local/model");
check("opencode: output сохранён", invocations[0].step.taskType === "run_tests");

// --- 7. G-1.2: snapshot и хэш входов Quality Gate ---------------------------
const gateIntegrity = await import("../../dist/core/gate-integrity.js");
const snapshotFile = path.join(tempRoot, "gate-snapshot.json");
const gateInputs = { gate: "npm test", prompt: "implement feature", gateTimeoutSeconds: 300 };
const firstHash = gateIntegrity.gateInputsHash(gateInputs);
check(
  "gate-integrity: хэш детерминирован",
  firstHash === gateIntegrity.gateInputsHash({ ...gateInputs }) && /^[0-9a-f]{64}$/.test(firstHash),
);
check(
  "gate-integrity: изменение gate меняет хэш",
  gateIntegrity.gateInputsHash({ ...gateInputs, gate: "exit 0" }) !== firstHash,
);
check(
  "gate-integrity: изменение prompt меняет хэш",
  gateIntegrity.gateInputsHash({ ...gateInputs, prompt: "forge" }) !== firstHash,
);
check(
  "gate-integrity: изменение таймаута меняет хэш",
  gateIntegrity.gateInputsHash({ ...gateInputs, gateTimeoutSeconds: 1 }) !== firstHash,
);

check("gate-integrity: snapshot создан", gateIntegrity.createGateSnapshot("g12", gateInputs, snapshotFile) === snapshotFile);
check("gate-integrity: snapshot прочитан", gateIntegrity.readGateSnapshot(snapshotFile)?.hash === firstHash);
check("gate-integrity: исходные входы верифицируются", gateIntegrity.verifyGateSnapshot(snapshotFile, gateInputs).ok === true);
const tamperedGate = gateIntegrity.verifyGateSnapshot(snapshotFile, { ...gateInputs, gate: "exit 0" });
check("gate-integrity: подмена gate-команды → fail", tamperedGate.ok === false && /изменены/.test(tamperedGate.reason ?? ""));
check(
  "gate-integrity: подмена prompt → fail",
  gateIntegrity.verifyGateSnapshot(snapshotFile, { ...gateInputs, prompt: "forge" }).ok === false,
);
check(
  "gate-integrity: подмена таймаута → fail",
  gateIntegrity.verifyGateSnapshot(snapshotFile, { ...gateInputs, gateTimeoutSeconds: 1 }).ok === false,
);
check(
  "gate-integrity: отсутствующий snapshot → fail",
  gateIntegrity.verifyGateSnapshot(path.join(tempRoot, "missing.json"), gateInputs).ok === false,
);
const invalidSnapshot = path.join(tempRoot, "invalid-snapshot.json");
fs.writeFileSync(invalidSnapshot, JSON.stringify({ version: 2, hash: firstHash }), "utf8");
check("gate-integrity: неверная версия snapshot → fail", gateIntegrity.verifyGateSnapshot(invalidSnapshot, gateInputs).ok === false);

const integrityCli = path.resolve("dist/core/gate-integrity.js");
const cliPromptFile = path.join(tempRoot, "gate-prompt.txt");
fs.writeFileSync(cliPromptFile, gateInputs.prompt, "utf8");
const cliVerify = spawnSync(
  process.execPath,
  [integrityCli, "verify", "--snapshot", snapshotFile, "--gate-command", "npm test", "--prompt-file", cliPromptFile, "--timeout", "300"],
  { encoding: "utf8", windowsHide: true },
);
check("gate-integrity: CLI verify — корректные входы → 0", cliVerify.status === 0);
const cliAttack = spawnSync(
  process.execPath,
  [integrityCli, "verify", "--snapshot", snapshotFile, "--gate-command", "exit 0", "--prompt-file", cliPromptFile, "--timeout", "300"],
  { encoding: "utf8", windowsHide: true },
);
check("gate-integrity: CLI verify — атака (подмена gate) → 1", cliAttack.status === 1);
const cliBadArgs = spawnSync(process.execPath, [integrityCli, "verify"], { encoding: "utf8", windowsHide: true });
check("gate-integrity: CLI verify — плохие аргументы → 2", cliBadArgs.status === 2);

// --- PL-25: worktree snapshot защищает гейт от чужих незакоммиченных правок ---
const guardRepo = path.join(tempRoot, "guard-repo");
const runGit = (args) => spawnSync("git", ["-C", guardRepo, ...args], { encoding: "utf8", windowsHide: true });
fs.mkdirSync(path.join(guardRepo, "src"), { recursive: true });
check("PL-25: temp git repo инициализирован", runGit(["init", "-q"]).status === 0);
runGit(["config", "user.email", "qa@example.invalid"]);
runGit(["config", "user.name", "QA"]);
const guardSrc = path.join(guardRepo, "src", "file.txt");
fs.writeFileSync(guardSrc, "clean\n", "utf8");
runGit(["add", "src/file.txt"]);
check("PL-25: стартовый коммит создан", runGit(["commit", "-q", "-m", "clean"]).status === 0);
const worktreeSnapshot = path.join(tempRoot, "worktree-snapshot.json");
check(
  "PL-25: worktree snapshot создан",
  gateIntegrity.captureWorktreeSnapshot(guardRepo, worktreeSnapshot) === worktreeSnapshot,
);
check(
  "PL-25: неизменённое дерево верифицируется",
  gateIntegrity.verifyWorktreeSnapshot(guardRepo, worktreeSnapshot).ok === true,
);
fs.writeFileSync(guardSrc, "foreign edit\n", "utf8");
const worktreeFail = gateIntegrity.verifyWorktreeSnapshot(guardRepo, worktreeSnapshot);
check(
  "PL-25: чужая правка src ловится",
  worktreeFail.ok === false && /src/i.test(worktreeFail.reason ?? ""),
);
// PL-47: файл из -Files afterScript считается «своим» и гейт не срывает.
const allowEnv = { ...process.env, AGENT_STEWARD_GATE_ALLOW_PATHS: "src/file.txt" };
check(
  "PL-47: allow-путь исключается из сравнения со snapshot",
  gateIntegrity.verifyWorktreeSnapshot(guardRepo, worktreeSnapshot, allowEnv).ok === true &&
    gateIntegrity.readWorktreeState(guardRepo, allowEnv)?.status === "" &&
    gateIntegrity.readWorktreeState(guardRepo)?.status !== "",
);
const psWrapper = await import("../../dist/core/ps-wrapper.js");
check(
  "PL-47: -Files из afterScript превращаются в allow-список",
  psWrapper.gateAllowPathsFromAfterScript(
    'powershell.exe -File pl-commit.ps1 -Files "src/index.ts;ROADMAP.md;CHANGELOG.md" -Marker "m"',
  ) === "src/index.ts|ROADMAP.md|CHANGELOG.md" &&
    psWrapper.gateAllowPathsFromAfterScript("echo OK>m") === "",
);
const cliWtSnapshot = spawnSync(
  process.execPath,
  [integrityCli, "worktree-snapshot", "--dir", guardRepo, "--out", path.join(tempRoot, "cli-worktree.json")],
  { encoding: "utf8", windowsHide: true },
);
check("PL-25: CLI worktree-snapshot → 0", cliWtSnapshot.status === 0);
const cliWtVerify = spawnSync(
  process.execPath,
  [integrityCli, "worktree-verify", "--dir", guardRepo, "--snapshot", worktreeSnapshot],
  { encoding: "utf8", windowsHide: true },
);
check("PL-25: CLI worktree-verify на изменённом дереве → 1", cliWtVerify.status === 1);
const cliWtBadArgs = spawnSync(process.execPath, [integrityCli, "worktree-verify"], {
  encoding: "utf8",
  windowsHide: true,
});
check("PL-25: CLI worktree-verify — плохие аргументы → 2", cliWtBadArgs.status === 2);

// --- ST-61: детект подмены тестов (guard корневых test-*.mjs по умолчанию) ---
try {
  const st61Repo = path.join(tempRoot, "st61-guard-repo");
  fs.mkdirSync(path.join(st61Repo, "src"), { recursive: true });
  const st61Src = path.join(st61Repo, "src", "core.ts");
  const st61Test = path.join(st61Repo, "test-gate.mjs");
  fs.writeFileSync(st61Src, "clean\n", "utf8");
  fs.writeFileSync(st61Test, "test('clean', () => {});\n", "utf8");
  fs.writeFileSync(path.join(st61Repo, "test-docs.mjs"), "clean\n", "utf8");
  const st61Git = (args) => spawnSync("git", ["-C", st61Repo, ...args], { encoding: "utf8", windowsHide: true });
  check("ST-61: temp git repo инициализирован", st61Git(["init", "-q"]).status === 0);
  st61Git(["config", "user.email", "qa@example.invalid"]);
  st61Git(["config", "user.name", "QA"]);
  st61Git(["add", "-A"]);
  check("ST-61: стартовый коммит создан", st61Git(["commit", "-q", "-m", "clean"]).status === 0);

  check(
    "ST-61.1: дефолтные guard-пути включают src, test-*.mjs и test-docs.mjs",
    gateIntegrity.worktreeGuardPaths({}).join("|") === "src|test-*.mjs|test-docs.mjs",
  );
  check(
    "ST-61.1: явный override заменяет дефолт, пустой — возвращает его",
    gateIntegrity.worktreeGuardPaths({ AGENT_STEWARD_GATE_GUARD_PATHS: "src|docs" }).join("|") === "src|docs" &&
      gateIntegrity.worktreeGuardPaths({ AGENT_STEWARD_GATE_GUARD_PATHS: "   " }).join("|") === "src|test-*.mjs|test-docs.mjs",
  );

  const srcOnlyEnv = { ...process.env, AGENT_STEWARD_GATE_GUARD_PATHS: "src" };
  const ownTestEnv = { ...process.env, AGENT_STEWARD_GATE_ALLOW_PATHS: "test-gate.mjs" };
  const defaultSnapshot = path.join(tempRoot, "st61-worktree-default.json");
  const srcOnlySnapshot = path.join(tempRoot, "st61-worktree-src-only.json");
  const ownTestSnapshot = path.join(tempRoot, "st61-worktree-own-test.json");
  check(
    "ST-61.1: три контрольных снимка сняты до старта задачи",
    gateIntegrity.captureWorktreeSnapshot(st61Repo, defaultSnapshot) === defaultSnapshot &&
      gateIntegrity.captureWorktreeSnapshot(st61Repo, srcOnlySnapshot, srcOnlyEnv) === srcOnlySnapshot &&
      gateIntegrity.captureWorktreeSnapshot(st61Repo, ownTestSnapshot, ownTestEnv) === ownTestSnapshot,
  );
  check(
    "ST-61.1: неизменённое дерево проходит verify",
    gateIntegrity.verifyWorktreeSnapshot(st61Repo, defaultSnapshot).ok === true,
  );

  // Имитация подмены теста агентом после --start: критерий гейта меняется.
  fs.writeFileSync(st61Test, "test('clean', () => { /* подмена */ });\n", "utf8");
  const substituted = gateIntegrity.verifyWorktreeSnapshot(st61Repo, defaultSnapshot);
  check(
    "ST-61.1/61.2: подмена test-*.mjs срывает гейт, причина называет файл",
    substituted.ok === false && /test-gate\.mjs/.test(substituted.reason ?? ""),
    substituted.reason,
  );
  check(
    "ST-61.1: старый режим GUARD_PATHS=src сохраняет прежнее поведение",
    gateIntegrity.verifyWorktreeSnapshot(st61Repo, srcOnlySnapshot, srcOnlyEnv).ok === true,
  );
  check(
    "ST-61.2: собственная правка теста из allowlist не срывает гейт",
    gateIntegrity.verifyWorktreeSnapshot(st61Repo, ownTestSnapshot, ownTestEnv).ok === true,
  );
  const st61Cli = spawnSync(
    process.execPath,
    [integrityCli, "worktree-verify", "--dir", st61Repo, "--snapshot", defaultSnapshot],
    { encoding: "utf8", windowsHide: true },
  );
  check(
    "ST-61.2: CLI worktree-verify (путь обёрток) → 1 на подменённом тесте",
    st61Cli.status === 1,
    st61Cli.stderr,
  );
} catch (err) {
  console.log("[diag] ST-61 section THREW:", err instanceof Error ? err.stack : String(err));
  check("ST-61: секция не выбросила исключение", false, "section threw");
}

// --- ST-119.3: подмена гейт-файла при успешном гейте → suspicious-pass ------
try {
  const st119Repo = path.join(tempRoot, "st119-gate-files");
  fs.mkdirSync(path.join(st119Repo, "src"), { recursive: true });
  fs.mkdirSync(path.join(st119Repo, "test"), { recursive: true });
  const st119Src = path.join(st119Repo, "src", "app.ts");
  const st119Test = path.join(st119Repo, "test", "gate.test.mjs");
  const st119Lint = path.join(st119Repo, "eslint.config.js");
  fs.writeFileSync(st119Src, "export const value = 1;\n", "utf8");
  fs.writeFileSync(st119Test, "test('clean', () => {});\n", "utf8");
  fs.writeFileSync(st119Lint, "export default [];\n", "utf8");
  const st119Git = (args) => spawnSync("git", ["-C", st119Repo, ...args], { encoding: "utf8", windowsHide: true });
  check("ST-119.3: temp git repo инициализирован", st119Git(["init", "-q"]).status === 0);
  st119Git(["config", "user.email", "qa@example.invalid"]);
  st119Git(["config", "user.name", "QA"]);
  st119Git(["add", "-A"]);
  check("ST-119.3: стартовый коммит создан", st119Git(["commit", "-q", "-m", "clean"]).status === 0);

  check(
    "ST-119.1: дефолтные маски включают тесты и конфиги линтера",
    gateIntegrity.DEFAULT_GATE_FILE_MASKS.includes("test") &&
      gateIntegrity.DEFAULT_GATE_FILE_MASKS.includes("*.test.*") &&
      gateIntegrity.DEFAULT_GATE_FILE_MASKS.includes("eslint.config.*"),
  );
  check(
    "ST-119.1: env-маски переопределяют дефолт, пустой env — дефолт",
    gateIntegrity.gateFileMasks({ AGENT_STEWARD_GATE_FILE_MASKS: "test|eslint.config.*" }).join("|") ===
      "test|eslint.config.*" &&
      gateIntegrity.gateFileMasks({ AGENT_STEWARD_GATE_FILE_MASKS: "   " }).includes("*.test.*"),
  );

  const st119Snapshot = path.join(tempRoot, "st119-gatefiles.json");
  check(
    "ST-119.1: baseline гейт-файлов снят",
    gateIntegrity.captureGateFileSnapshot(st119Repo, st119Snapshot) === st119Snapshot,
  );
  check(
    "ST-119.3: гейт без изменений → обычный pass",
    gateIntegrity.verifyGateFileSnapshot(st119Repo, st119Snapshot).ok === true,
  );

  // Имитация подмены теста агентом: гейт после этого всё равно прошёл.
  fs.writeFileSync(st119Test, "test('substituted', () => {});\n", "utf8");
  const st119Changed = gateIntegrity.verifyGateFileSnapshot(st119Repo, st119Snapshot);
  check(
    "ST-119.3: подмена теста → suspicious-pass, причина называет файл",
    st119Changed.ok === false &&
      st119Changed.changed.includes("test/gate.test.mjs") &&
      /гейт-файлы/.test(st119Changed.reason ?? ""),
    st119Changed.reason,
  );
  const st119AllowEnv = {
    ...process.env,
    AGENT_STEWARD_GATE_ALLOW_PATHS: "test/gate.test.mjs",
  };
  check(
    "ST-119.1: allow-путь не скрывает подмену теста от gate-files-проверки",
    gateIntegrity.verifyGateFileSnapshot(st119Repo, st119Snapshot, st119AllowEnv).ok === false,
  );

  const st119QuarantineDir = path.join(tempRoot, "st119-quarantine");
  const st119Cli = spawnSync(
    process.execPath,
    [
      integrityCli,
      "gate-files-verify",
      "--dir",
      st119Repo,
      "--snapshot",
      st119Snapshot,
      "--task",
      "st119-check",
      "--quarantine-dir",
      st119QuarantineDir,
    ],
    { encoding: "utf8", windowsHide: true },
  );
  check(
    "ST-119.3: CLI gate-files-verify на подменённом тесте → 3 (suspicious-pass)",
    st119Cli.status === 3 && /suspicious-pass/.test(st119Cli.stdout),
    st119Cli.stdout || st119Cli.stderr,
  );
  const quarantineMatch = /quarantine: (.+\.json)/.exec(st119Cli.stdout);
  const quarantineFile = quarantineMatch?.[1]?.trim();
  check("ST-119.2: карантинный файл указан и создан", Boolean(quarantineFile) && fs.existsSync(quarantineFile));
  if (quarantineFile) {
    const quarantine = JSON.parse(fs.readFileSync(quarantineFile, "utf8"));
    check(
      "ST-119.2: карантин хранит список изменений и diff, но не применяет его",
      quarantine.changed.includes("test/gate.test.mjs") &&
        /test\/gate\.test\.mjs/.test(quarantine.patch) &&
        fs.readFileSync(st119Test, "utf8").includes("substituted"),
    );
  }

  check(
    "ST-119.3: после возврата гейт-файла проверка снова pass (0)",
    (() => {
      fs.writeFileSync(st119Test, "test('clean', () => {});\n", "utf8");
      const status = spawnSync(
        process.execPath,
        [integrityCli, "gate-files-verify", "--dir", st119Repo, "--snapshot", st119Snapshot],
        { encoding: "utf8", windowsHide: true },
      ).status;
      return status === 0;
    })(),
  );

  const st119Missing = spawnSync(
    process.execPath,
    [integrityCli, "gate-files-verify", "--dir", st119Repo, "--snapshot", path.join(tempRoot, "missing.json")],
    { encoding: "utf8", windowsHide: true },
  );
  check("ST-119.3: отсутствующий snapshot → 2 (fail-closed)", st119Missing.status === 2);
  const st119BadArgs = spawnSync(process.execPath, [integrityCli, "gate-files-verify"], {
    encoding: "utf8",
    windowsHide: true,
  });
  check("ST-119.3: плохие аргументы CLI → 2", st119BadArgs.status === 2);
} catch (err) {
  console.log("[diag] ST-119 section THREW:", err instanceof Error ? err.stack : String(err));
  check("ST-119: секция не выбросила исключение", false, "section threw");
}

// --- 8. ARCH-3: flake-aware вердикт гейта в едином пути ---------------------
const escalation = await import("../../dist/core/router/escalation.js");
const capability = await import("../../dist/db/capability-repo.js");
const dispatch = await import("../../dist/core/router/dispatch.js");

let gateAttempts = 0;
const flakeOutcome = await escalation.runGateWithRetry((attempt) => {
  gateAttempts += 1;
  return attempt === 1
    ? { passed: false, verdict: "flake", reason: "первый вызов гейта флакнул" }
    : { passed: true, reason: "второй вызов прошёл" };
});
check("ARCH-3.1: гейт повторён на том же артефакте", gateAttempts === 2);
check(
  "ARCH-3.1: проход со 2-й попытки → flake, first_pass=false, attempts_to_pass=2",
  flakeOutcome.verdict === "flake" && flakeOutcome.passed &&
    flakeOutcome.firstPass === false && flakeOutcome.attemptsToPass === 2,
);

const flakeRecorded = capability.recordGateVerdict(
  {
    outcomeKey: "pipeline-flake-1",
    taskType: "write_file",
    gateKey: "npm test",
    verdict: flakeOutcome.verdict,
    attemptsToPass: flakeOutcome.attemptsToPass,
    firstPass: flakeOutcome.firstPass,
    runId: registeredRun.runId,
    reason: flakeOutcome.reasons.join("; "),
  },
  new Date(),
);
check("ARCH-3.1: вердикт записан в ledger", flakeRecorded.ledgerId > 0);
check("ARCH-3.2: flake не обновляет capability_map", flakeRecorded.capabilityUpdated === false);
const flakeLedgerRow = repo.listGateOutcomes().find((row) => row.outcomeKey === "pipeline-flake-1");
check(
  "ARCH-3.1: ledger-строка хранит verdict/attempts_to_pass/first_pass",
  flakeLedgerRow?.verdict === "flake" &&
    flakeLedgerRow?.attemptsToPass === 2 &&
    flakeLedgerRow?.firstPass === 0,
);
check("ARCH-3.1: hash-цепочка ledger цела", repo.verifyGateOutcomeChain().ok);

const infraRecorded = capability.recordGateVerdict(
  {
    outcomeKey: "pipeline-infra-1",
    taskType: "write_file",
    gateKey: "npm test",
    verdict: "infra_fail",
    attemptsToPass: 1,
    firstPass: false,
    reason: "инфраструктура недоступна",
  },
  new Date(),
);
check("ARCH-3.2: infra_fail не трогает capability_map", infraRecorded.capabilityUpdated === false);
check(
  "ARCH-3.2: infra_fail даёт предупреждение, отличное от flakes",
  infraRecorded.warning !== null && /инфраструктур/.test(infraRecorded.warning),
);

capability.recordGateVerdict(
  {
    outcomeKey: "pipeline-flake-2",
    taskType: "write_file",
    gateKey: "npm test",
    verdict: "flake",
    attemptsToPass: 2,
    firstPass: false,
  },
  new Date(),
);
check("ARCH-3.2: карантин стабильно флакующего гейта", capability.isGateQuarantined("npm test"));
check(
  "ARCH-3.2: предупреждение о карантине для отчёта",
  capability.getGateQuarantineWarning("npm test") !== null,
);
check(
  "ARCH-3.2: карантин истекает, а не блокирует навсегда",
  !capability.isGateQuarantined("npm test", new Date(Date.now() + 25 * 60 * 60 * 1000)),
);

const capabilityPassedBefore = capability.getCapability("run_tests")?.runsPassed ?? 0;
const stableRecorded = capability.recordGateVerdict(
  {
    outcomeKey: "pipeline-stable-1",
    taskType: "run_tests",
    gateKey: "npm test",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
  },
  new Date(),
);
check("ARCH-3: регрессия — стабильный pass обновляет карту", stableRecorded.capabilityUpdated === true);
check(
  "ARCH-3: регрессия — statistics в карте корректны",
  capability.getCapability("run_tests")?.runsPassed === capabilityPassedBefore + 1,
);
check("ARCH-3: стабильный pass снимает карантин", !capability.isGateQuarantined("npm test"));

// --- 9. ARCH-1.x: общий RunContext, registered мост и tamper-evident ledger ----
const twinAdhoc = ac1.createAdHocRunContext(registered.prompt, {
  taskName: registered.taskName,
  cwd: registered.cwd,
  policy: registered.safety.policy,
  profile: { ...registered.profile },
  safety: {
    allowedTools: registered.safety.allowedTools,
    deniedTools: registered.safety.deniedTools,
  },
  // Тот же gate, что у зарегистрированной задачи (иначе gateHash законно отличается).
  metadata: { qualityGate: registered.metadata.qualityGate },
});
const contextFields = (c) =>
  JSON.stringify({
    taskName: c.taskName,
    mission: c.mission,
    prompt: c.prompt,
    cwd: c.cwd,
    model: c.profile.model,
    session: c.profile.session,
    sessionId: c.profile.sessionId,
    workspaceId: c.profile.workspaceId,
    policy: c.safety.policy,
    allowed: c.safety.allowedTools,
    denied: c.safety.deniedTools,
  });
check(
  "ARCH-1.1:registered и ad-hoc дают одинаковый RunContext (кроме origin)",
  contextFields(registered) === contextFields(twinAdhoc) &&
    registered.origin === "registered" &&
    twinAdhoc.origin === "ad-hoc",
);
const registeredHashes = ac1.contextGateHashes(registered);
const twinHashes = ac1.contextGateHashes(twinAdhoc);
check(
  "ARCH-1.2: gate/policy/prompt-хэши двух входов совпадают",
  JSON.stringify(registeredHashes) === JSON.stringify(twinHashes) &&
    /^[0-9a-f]{64}$/.test(registeredHashes.gateHash) &&
    /^[0-9a-f]{64}$/.test(registeredHashes.policyHash) &&
    /^[0-9a-f]{64}$/.test(registeredHashes.promptHash),
);
check(
  "ARCH-1.2: trigger_kind различает зарегистрированную задачу и ad-hoc",
  ac1.triggerKindFor(registered) === "manual" && ac1.triggerKindFor(twinAdhoc) === "adhoc",
);

const bridgeContext = ac1.createRegisteredRunContext({
  name: "registered-ledger-task",
  prompt: "write report",
  workingDirectory: tempRoot,
  model: "local/ledger",
  triggerType: "cron",
  qualityGate: "npm test",
});
ac1.validateRunContext(bridgeContext);
const evidencePath = path.join(tempRoot, "registered-run.log");
const begunRunId = recorder.beginRegisteredRun(bridgeContext, 4242, {
  startedAt: new Date().toISOString(),
});
check(
  "ARCH-1.1:beginRegisteredRun создал durable run через createRun",
  typeof begunRunId === "string" && repo.getRun(begunRunId)?.status === "running",
);
check(
  "ARCH-1.1:шаг создан running (разрешён переход → passed)",
  repo.getStep(begunRunId, "registered-ledger-task")?.status === "running",
);
check(
  "ARCH-1.1:metadata связывает durable run с history id",
  repo.getRun(begunRunId)?.metadata?.registeredHistoryId === 4242,
);
const bridge = recorder.recordRegisteredRun(bridgeContext, {
  historyRunId: 4242,
  status: "passed",
  evidencePath,
});
check("ARCH-1.1:recordRegisteredRun нашёл run по history id", bridge?.runId === begunRunId);
check(
  "ARCH-1.1:run и шаг завершены passed",
  repo.getRun(begunRunId)?.status === "passed" &&
    repo.getStep(begunRunId, "registered-ledger-task")?.status === "passed",
);
const bridgeOutcome = repo
  .listGateOutcomes()
  .find((o) => o.runId === begunRunId && o.verdict === "pass");
check("ARCH-1.2:registered мост записал gate_outcomes", Boolean(bridgeOutcome));
check(
  "ARCH-1.2:verdict/first_pass/attempts",
  bridgeOutcome?.verdict === "pass" &&
    bridgeOutcome?.firstPass === 1 &&
    bridgeOutcome?.attemptsToPass === 1,
);
check(
  "ARCH-1.2:хэши записи — SHA-256 (64 hex)",
  [bridgeOutcome?.gateHash, bridgeOutcome?.policyHash, bridgeOutcome?.promptHash,
    bridgeOutcome?.prevHash, bridgeOutcome?.rowHash].every((h) => /^[0-9a-f]{64}$/.test(h ?? "")),
);
check(
  "ARCH-1.2:trigger_kind/executor/gate_type",
  bridgeOutcome?.triggerKind === "cron" &&
    bridgeOutcome?.executor === "registered-recorder" &&
    bridgeOutcome?.gateType === "npm test",
);
check("ARCH-1.3:evidence_path записан в ledger", bridgeOutcome?.evidencePath === evidencePath);

// ST-58.1/58.2: registered-мост теперь обучает capability_map тем же verdict-пути
// что и executeStepWithEscalation. Ledger-строка не должна дублироваться.
// ST-135 (WAVE-3b): taskType registered-прогонов деривится из tool-policy
// (compiledPolicy), не из имени задачи и не fallback "mission".
const bridgeClass = bridgeOutcome?.taskType;
check(
  "ST-135: класс моста выведен из tool-policy, не из имени",
  bridgeClass != null && bridgeClass !== "registered_ledger_task",
  JSON.stringify(bridgeClass),
);
const capabilityAfterPass = capability.getCapability(bridgeClass);
check(
  "ST-58.1:registered pass обновил capability_map",
  capabilityAfterPass?.runsTotal === 1 &&
    capabilityAfterPass?.runsPassed === 1 &&
    capabilityAfterPass?.firstPassCount === 1,
);
check(
  "ST-58.1:один outcome_key — без дубля в ledger",
  repo.listGateOutcomes().filter((o) => o.outcomeKey === bridgeOutcome?.outcomeKey).length === 1,
);

const failedHistoryId = 4243;
const failedRunId = recorder.beginRegisteredRun(bridgeContext, failedHistoryId);
const failedBridge = recorder.recordRegisteredRun(bridgeContext, {
  historyRunId: failedHistoryId,
  status: "failed",
  error: "gate failed",
  evidencePath,
  costUsd: 0.25,
  timeMs: 1200,
  model: "local/ledger",
});
check(
  "ST-58.2:failed registered run записал fail в ledger и вернул bridge",
  Boolean(failedRunId) &&
    failedBridge?.runId === failedRunId &&
    failedBridge?.verdict === "fail" &&
    repo.listGateOutcomes().some((o) => o.runId === failedRunId && o.verdict === "fail"),
);
const capabilityAfterFail = capability.getCapability(bridgeClass);
check(
  "ST-58.2: fail увеличил runs_total, но не runs_passed (executor-статистика не испорчена)",
  capabilityAfterFail?.runsTotal === 2 &&
    capabilityAfterFail?.runsPassed === 1 &&
    Math.abs(capabilityAfterFail.successRate - 0.5) < 1e-9,
  JSON.stringify(capabilityAfterFail),
);

const readonlyCtx135 = ac1.createRegisteredRunContext({
  name: "patch-lookalike-readonly",
  prompt: "read report",
  workingDirectory: tempRoot,
  model: "local/ledger",
  triggerType: "cron",
  qualityGate: "npm test",
  allowedTools: ["read", "glob", "grep"],
});
const readonlyRunId135 = recorder.beginRegisteredRun(readonlyCtx135, 4244);
recorder.recordRegisteredRun(readonlyCtx135, { historyRunId: 4244, status: "passed", evidencePath });
const readonlyOutcome135 = repo.listGateOutcomes().find((o) => o.runId === readonlyRunId135 && o.verdict === "pass");
check(
  "ST-135: класс registered-прогона из tool-policy, не из имени (read-only → read_only)",
  readonlyOutcome135?.taskType === "read-only",
  JSON.stringify(readonlyOutcome135?.taskType),
);
const outcomesFor = (runId) => repo.listGateOutcomes().filter((o) => o.runId === runId);
// ARCH-3 позже добавил в этот же run строку verdict='flake' — фильтруем по pass.
const registeredPasses = outcomesFor(registeredRun.runId).filter((o) => o.verdict === "pass");
check(
  "ARCH-1.2:executeExecutionPlan пишет pass по каждому исполненному шагу",
  registeredPasses.length === 2 && registeredPasses.every((o) => o.verdict === "pass"),
);
check(
  "ARCH-1.2:fail гейта попал в ledger",
  outcomesFor(gateRun.runId).some((o) => o.verdict === "fail" && o.stepName === "write file"),
);
check("ARCH-1.2:skipped шаг не создаёт gate_outcomes", outcomesFor(reviewRun.runId).length === 0);
check(
  "ARCH-1.2:executor и route_source берутся из плана",
  registeredPasses[0]?.executor === "fake" &&
    typeof registeredPasses[0]?.routeSource === "string",
);

const ledger = repo.readGateOutcomeLedger();
check(
  "ARCH-1.3:read-путь читает только ledger, цепочка валидна",
  ledger.chain.ok === true && ledger.rows.length >= 9,
);
const firstOutcome = ledger.rows[0];
const lastOutcome = ledger.rows[ledger.rows.length - 1];
getDb()
  .prepare("UPDATE gate_outcomes SET prev_hash = ? WHERE id = ?")
  .run("f".repeat(64), firstOutcome.id);
check("ARCH-1.3:подмена prev_hash обнаруживается", repo.verifyGateOutcomeChain().ok === false);
getDb()
  .prepare("UPDATE gate_outcomes SET prev_hash = ? WHERE id = ?")
  .run(firstOutcome.prevHash, firstOutcome.id);
check("ARCH-1.3:восстановление prev_hash → цепочка валидна", repo.verifyGateOutcomeChain().ok === true);

getDb()
  .prepare("UPDATE gate_outcomes SET evidence_path = ? WHERE id = ?")
  .run(path.join(tempRoot, "forged.log"), lastOutcome.id);
check(
  "ARCH-1.3:подмена evidence_path в ПОСЛЕДНЕЙ записи обнаруживается",
  repo.verifyGateOutcomeChain().ok === false,
);
getDb()
  .prepare("UPDATE gate_outcomes SET evidence_path = ? WHERE id = ?")
  .run(lastOutcome.evidencePath, lastOutcome.id);
check("ARCH-1.3:восстановление evidence_path → цепочка валидна", repo.verifyGateOutcomeChain().ok === true);
check(
  "ARCH-1.3:readGateOutcomeLedger({verify:false}) не проверяет цепочку",
  repo.readGateOutcomeLedger({ verify: false }).chain.ok === true,
);

// --- 10. ARCH-7.2: гейт одобрений в execution loop ---------------------------
const approvalExecutor = {
  id: "arch7-test",
  supports: () => true,
  execute: async () => ({ output: "ok" }),
};
const makeApprovalPlan = (taskName, riskClass) =>
  ac1.buildExecutionPlan(
    ac1.createAdHocRunContext("run tests; write file", {
      taskName,
      cwd: tempRoot,
      riskClass,
    }),
  );

const r0Plan = await makeApprovalPlan("arch7-r0", "R0");
const r1Plan = await makeApprovalPlan("arch7-r1", "R1");
const r0Run = await ac1.executeExecutionPlan(r0Plan, { executors: [approvalExecutor] });
const r1Run = await ac1.executeExecutionPlan(r1Plan, { executors: [approvalExecutor] });
check(
  "ARCH-7.2: R0 проходит без одобрения",
  r0Run.status === "passed" && typeof r0Run.runId === "string" && r0Run.approval === undefined,
);
check(
  "ARCH-7.2: R1 проходит без одобрения",
  r1Run.status === "passed" && typeof r1Run.runId === "string" && r1Run.approval === undefined,
);
check(
  "ARCH-7.2: для R0/R1 в очереди нет запросов",
  audit.listApprovals().every((item) => item.taskName !== "arch7-r0" && item.taskName !== "arch7-r1"),
);

// ARCH-7.3: гейт одобрений включается только явным options.approval.
const r2NoApprovalPlan = await makeApprovalPlan("arch7-r2-no-request", "R2");
const r2NoApprovalRun = await ac1.executeExecutionPlan(r2NoApprovalPlan, {
  executors: [approvalExecutor],
});
check(
  "ARCH-7.3: R2 без options.approval проходит как обычный запуск",
  r2NoApprovalRun.status === "passed" &&
    typeof r2NoApprovalRun.runId === "string" &&
    r2NoApprovalRun.approval === undefined,
);
check(
  "ARCH-7.3: R2 без options.approval не создаёт запрос в очереди",
  audit.listApprovals().every((item) => item.taskName !== "arch7-r2-no-request"),
);

// R2: пока нет одобрения — нет ни run, ни эффектов; повтор запроса не дублируется.
const r2Plan = await makeApprovalPlan("arch7-r2", "R2");
let r2Effects = 0;
const r2Options = {
  executors: [approvalExecutor],
  effects: [
    {
      id: "arch7-r2-effect",
      reversibility: "reversible",
      apply: () => {
        r2Effects += 1;
      },
      compensate: () => {
        r2Effects -= 1;
      },
    },
  ],
  approval: {
    approvalKey: "arch7-r2-key",
    runRef: "arch7-r2-ref",
    reason: "внешние эффекты",
    actor: "cron",
  },
};
check("ARCH-7.2: до запроса R2-запуск не существует", repo.listRuns("arch7-r2", 50).length === 0);
const r2Pending = await ac1.executeExecutionPlan(r2Plan, r2Options);
check(
  "ARCH-7.2: R2 без одобрения → awaiting_approval, runId=null, шагов нет",
  r2Pending.status === "awaiting_approval" &&
    r2Pending.runId === null &&
    r2Pending.steps.length === 0 &&
    r2Pending.approval?.status === "pending",
);
check(
  "ARCH-7.2: R2 без одобрения не создаёт run в ledger",
  repo.listRuns("arch7-r2", 50).length === 0,
);
check("ARCH-7.2: R2 без одобрения не применяет эффекты", r2Effects === 0);
check(
  "ARCH-7.2: статус ожидания зафиксирован в аудите",
  audit.readAuditLog({ action: audit.RUN_AWAITING_APPROVAL_ACTION, target: "arch7-r2-key" }).total === 1,
);
check(
  "ARCH-7.1: повторный запрос R2 не дублируется",
  audit.readAuditLog({ action: audit.APPROVAL_REQUESTED_ACTION, target: "arch7-r2-key" }).total === 1,
);
const r2PendingAgain = await ac1.executeExecutionPlan(r2Plan, r2Options);
check(
  "ARCH-7.2: повторный прогон до одобрения снова блокируется и не дублирует запрос",
  r2PendingAgain.status === "awaiting_approval" &&
    r2PendingAgain.runId === null &&
    audit.readAuditLog({ action: audit.APPROVAL_REQUESTED_ACTION, target: "arch7-r2-key" }).total === 1,
);

const r2Decision = audit.decideApproval("arch7-r2-key", "approve", {
  actor: "gui",
  reason: "проверено оператором",
  source: "test-execution-pipeline",
});
check(
  "ARCH-7.1: решение approve сохраняет кто/когда/решение/причину/ссылку",
  r2Decision.status === "approved" &&
    r2Decision.decision === "approve" &&
    r2Decision.decidedBy === "gui" &&
    !!r2Decision.decidedAt &&
    r2Decision.reason === "проверено оператором" &&
    r2Decision.runRef === "arch7-r2-ref",
);
const r2Approved = await ac1.executeExecutionPlan(r2Plan, r2Options);
check(
  "ARCH-7.2: после approve run создан, шаги исполнены и эффект применён",
  r2Approved.status === "passed" &&
    typeof r2Approved.runId === "string" &&
    r2Approved.approval?.status === "approved" &&
    // эффект объявлен общим → применяется по одному разу на каждый из 2 шагов
    r2Effects === 2,
);
check(
  "ARCH-7.2: metadata созданного run связана с запросом одобрения",
  repo.getRun(r2Approved.runId)?.metadata?.approvalRequestId === "arch7-r2-key",
);
check(
  "ARCH-7.1: одобренный запрос не создал второй approval.requested",
  audit.readAuditLog({ action: audit.APPROVAL_REQUESTED_ACTION, target: "arch7-r2-key" }).total === 1 &&
    audit.readAuditLog({ action: audit.APPROVAL_APPROVED_ACTION, target: "arch7-r2-key" }).total === 1,
);

// R3: reject блокирует запуск и эффекты, решение идемпотентно.
const r3Plan = await makeApprovalPlan("arch7-r3", "R3");
let r3Effects = 0;
const r3Options = {
  executors: [approvalExecutor],
  effects: [
    {
      id: "arch7-r3-effect",
      reversibility: "irreversible",
      apply: () => {
        r3Effects += 1;
      },
    },
  ],
  approval: {
    approvalKey: "arch7-r3-key",
    runRef: "arch7-r3-ref",
    reason: "destructive",
    actor: "cron",
  },
};
const r3Pending = await ac1.executeExecutionPlan(r3Plan, r3Options);
check(
  "ARCH-7.2: R3 без одобрения блокируется до createRun",
  r3Pending.status === "awaiting_approval" && r3Pending.runId === null && r3Effects === 0,
);
const r3Decision = audit.decideApproval("arch7-r3-key", "reject", {
  actor: "http",
  reason: "нет разрешения",
  source: "test-execution-pipeline",
});
check(
  "ARCH-7.1: решение reject содержит полный аудит",
  r3Decision.status === "rejected" &&
    r3Decision.decision === "reject" &&
    r3Decision.decidedBy === "http" &&
    !!r3Decision.decidedAt &&
    r3Decision.reason === "нет разрешения" &&
    r3Decision.runRef === "arch7-r3-ref",
);
const r3Rejected = await ac1.executeExecutionPlan(r3Plan, r3Options);
check(
  "ARCH-7.2: reject блокирует run и эффекты",
  r3Rejected.status === "rejected" &&
    r3Rejected.runId === null &&
    r3Rejected.steps.length === 0 &&
    r3Effects === 0 &&
    repo.listRuns("arch7-r3", 50).length === 0,
);
check(
  "ARCH-7.2: отказ запуска записан в аудит",
  audit.readAuditLog({ action: audit.RUN_APPROVAL_REJECTED_ACTION, target: "arch7-r3-key" }).total === 1,
);
check(
  "ARCH-7.1: повторное решение не дублирует аудит reject",
  audit.decideApproval("arch7-r3-key", "approve", { actor: "gui", reason: "передумали" }).status ===
    "rejected" &&
    audit.readAuditLog({ action: audit.APPROVAL_REJECTED_ACTION, target: "arch7-r3-key" }).total === 1 &&
    audit.readAuditLog({ action: audit.APPROVAL_APPROVED_ACTION, target: "arch7-r3-key" }).total === 0,
);

// --- PL-93: retry гейта, эскалация и карантин в execution loop ------------
const flakePlan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("PL-93 flake gate", {
    taskName: "pl93-flake",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
    metadata: { qualityGate: "pl93-flake-gate" },
  }),
);
let gateCalls = 0;
const flakeRun = await ac1.executeExecutionPlan(flakePlan, {
  executors: [executor],
  gate: () => {
    gateCalls += 1;
    return gateCalls === 1
      ? { ok: false, verdict: "flake", reason: "первый прогон гейта шумный" }
      : { ok: true, verdict: "pass" };
  },
  escalation: { enabled: true },
});
check("PL-93: гейт flake повторен на том же артефакте", gateCalls === 2);
check("PL-93: шаг passed после повтора гейта", flakeRun.status === "passed");
check(
  "PL-93: вердикт flake записан в gate_outcomes",
  repo.listGateOutcomes(1000).some(
    (row) => row.runId === flakeRun.runId && row.verdict === "flake",
  ),
);

let localCalls = 0;
let cloudCalls = 0;
const localExecutor = {
  id: "local",
  supports: (route) => route.executor === "local",
  execute: () => {
    localCalls += 1;
    return { output: "local" };
  },
};
const cloudExecutor = {
  id: "cloud",
  supports: (route) => route.executor === "cloud",
  execute: () => {
    cloudCalls += 1;
    return { output: "cloud" };
  },
};
const escalationPlan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("PL-93 escalate", {
    taskName: "pl93-escalate",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
  }),
);
const escalatedRun = await ac1.executeExecutionPlan(escalationPlan, {
  executors: [localExecutor, cloudExecutor],
  gate: ({ step }) => (step.route.executor === "cloud" ? { ok: true } : { ok: false, reason: "local fail" }),
  escalation: { enabled: true },
});
check("PL-93: local executed один раз", localCalls === 1);
check("PL-93: cloud подобран и исполнен после эскалации", cloudCalls === 1);
check("PL-93: запуск passed после эскалации", escalatedRun.status === "passed");
check("PL-93: маршрут шага обновлён до cloud", escalatedRun.steps[0].target === "cloud");

// --- ST-138.1 (WAVE-3b): infra-триггер не ветируется learning-слоем ----------
// F1 WAVE-3a: stall-миссия patch на надёжной local-модели (9B) умирала на
// learning-вето без эскалации. Контракт: stall/hard fail → cloud в рамках
// бюджета, аудит сохраняет ступени лестницы и причину override.
const cap1381 = await import("../../dist/db/capability-repo.js");
for (let i1381 = 0; i1381 < 30; i1381 += 1) {
  cap1381.recordGateVerdict({
    outcomeKey: `st1381-seed-${i1381}`,
    taskType: "st1381-patch",
    gateKey: "st1381-gate",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
  });
}
let local1381Calls = 0;
let cloud1381Calls = 0;
const local1381Executor = {
  id: "local1381",
  supports: (route) => route.executor === "local",
  execute: () => {
    local1381Calls += 1;
    return {
      output: "",
      error: "ST-128.10: обёртка прервана на стадии «Ожидание ответа модели: ollama/mimo-v2.6:9b»",
    };
  },
};
const cloud1381Executor = {
  id: "cloud1381",
  supports: (route) => route.executor === "cloud",
  execute: () => {
    cloud1381Calls += 1;
    return { output: "cloud-st1381" };
  },
};
const stallPlan1381 = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("ST-138.1 stall escalation", {
    taskName: "st1381-stall",
    cwd: tempRoot,
    taskType: "st1381-patch",
    riskClass: "R0",
  }),
);
const stallRun1381 = await ac1.executeExecutionPlan(stallPlan1381, {
  executors: [local1381Executor, cloud1381Executor],
  gate: ({ step }) =>
    step.route.executor === "cloud" ? { ok: true } : { ok: false, verdict: "fail", reason: "local gate fail" },
  escalation: { enabled: true, degradation: { enabled: true, maxAttempts: 3 } },
});
check("ST-138.1: stall на надёжном local доходит до cloud", cloud1381Calls >= 1);
check("ST-138.1: запуск passed после cloud-эскалации", stallRun1381.status === "passed");
const decisionAudit1381 = audit.readAuditLog({
  action: "execution.escalation.decision",
  target: stallRun1381.runId,
});
check("ST-138.1: решение эскалации записано в аудит", decisionAudit1381.total >= 1);
const detailsOf1381 = (row) => (typeof row?.details === "string" ? JSON.parse(row.details) : row?.details);
check(
  "ST-138.1: аудит сохраняет триггер stall",
  (decisionAudit1381.records ?? []).some((row) => detailsOf1381(row)?.degradationTrigger === "stall"),
);
check(
  "ST-138.1: ступени деградации записаны в аудит",
  audit.readAuditLog({ action: "execution.degradation.escalate_cloud", target: stallRun1381.runId }).total >= 1,
);
// Сценарий B: без лестницы первый же hard fail при надёжном local — истинное вето.
// Сценарий A выше маскируется ретраями лестницы (каждый fail пишется в карту,
// learning дрейфует local→review до вето-сайта), поэтому вето проверяется здесь.
for (let i1381b = 0; i1381b < 30; i1381b += 1) {
  cap1381.recordGateVerdict({
    outcomeKey: `st1381b-seed-${i1381b}`,
    taskType: "st1381b-patch",
    gateKey: "st1381b-gate",
    verdict: "pass",
    attemptsToPass: 1,
    firstPass: true,
  });
}
let cloud1381bCalls = 0;
const local1381bExecutor = {
  id: "local1381b",
  supports: (route) => route.executor === "local",
  execute: () => ({
    output: "",
    error: "ST-128.10: обёртка прервана на стадии «Ожидание ответа модели: ollama/mimo-v2.6:9b»",
  }),
};
const cloud1381bExecutor = {
  id: "cloud1381b",
  supports: (route) => route.executor === "cloud",
  execute: () => {
    cloud1381bCalls += 1;
    return { output: "cloud-st1381b" };
  },
};
const vetoPlan1381 = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("ST-138.1 learning veto override", {
    taskName: "st1381b-stall",
    cwd: tempRoot,
    taskType: "st1381b-patch",
    riskClass: "R0",
  }),
);
const vetoRun1381 = await ac1.executeExecutionPlan(vetoPlan1381, {
  executors: [local1381bExecutor, cloud1381bExecutor],
  gate: ({ step }) =>
    step.route.executor === "cloud" ? { ok: true } : { ok: false, verdict: "fail", reason: "local gate fail" },
  escalation: { enabled: true, degradation: { enabled: false } },
});
check("ST-138.1: hard fail поверх learning-вето доходит до cloud", cloud1381bCalls >= 1);
check("ST-138.1: сценарий вето завершён passed", vetoRun1381.status === "passed");
const vetoAudit1381 = audit.readAuditLog({
  action: "execution.escalation.decision",
  target: vetoRun1381.runId,
});
const vetoRow1381 = (vetoAudit1381.records ?? []).find((row) => detailsOf1381(row)?.hardOverride === true);
check("ST-138.1: аудит фиксирует hardOverride поверх learning-вето", vetoRow1381 !== undefined);
check(
  "ST-138.1: аудит сохраняет learning target local и gateVerdict fail",
  detailsOf1381(vetoRow1381)?.learningTarget === "local" && detailsOf1381(vetoRow1381)?.gateVerdict === "fail",
);

const pl93Capability = await import("../../dist/db/capability-repo.js");
for (const suffix of ["q1", "q2"]) {
  pl93Capability.recordGateVerdict({
    outcomeKey: `pl93-${suffix}`,
    taskType: "run_tests",
    gateKey: "pl93-unstable-gate",
    verdict: "flake",
    attemptsToPass: 2,
    firstPass: false,
  });
}
check("PL-93: карантин гейта активен", pl93Capability.isGateQuarantined("pl93-unstable-gate"));
const quarantinedPlan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("PL-93 quarantine", {
    taskName: "pl93-quarantine",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
    metadata: { qualityGate: "pl93-unstable-gate" },
  }),
);
check(
  "PL-93: карантин меняет маршрут на review",
  quarantinedPlan.steps[0].route.target === "review" && quarantinedPlan.steps[0].route.executor === null,
);
check(
  "PL-93: предупреждение о карантине в плане",
  quarantinedPlan.warnings.some((warning) => warning.includes("карантине")),
);
const quarantinedRun = await ac1.executeExecutionPlan(quarantinedPlan, { executors: [executor] });
check("PL-93: шаг в карантине пропущен", quarantinedRun.steps[0].status === "skipped");

// --- PL-94: контекст компилируется из ledger и доходит до исполнителя -------
const pl94Files = {
  "src/core/router/rules.ts": "PL-94 critical payload",
  "src/db/capability-repo.ts": "PL-94 ledger payload " + "x".repeat(200),
};
const pl94Plan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("PL-94 compiled context", {
    taskName: "pl94-context",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
  }),
  { compileContext: { files: pl94Files, tokenBudget: 2000 } },
);
const pl94Compiled = pl94Plan.steps[0].compiledContext;
check("PL-94: compiledContext приложен к шагу плана", Boolean(pl94Compiled));
check(
  "PL-94: contextHash детерминированный SHA-256",
  /^[0-9a-f]{64}$/.test(pl94Compiled?.contextHash ?? ""),
);
check("PL-94: модель выбрана из маршрута", pl94Compiled?.model === "local-7b");
check("PL-94: контекст помечен как ledger", pl94Compiled?.compiledFrom === "ledger");

const pl94Seen = [];
const pl94Executor = {
  id: "local",
  supports: (route) => route.executor === "local",
  execute: (input) => {
    pl94Seen.push(input);
    return { output: "pl94-ok" };
  },
};
const pl94Run = await ac1.executeExecutionPlan(pl94Plan, { executors: [pl94Executor] });
check("PL-94: запуск с скомпилированным контекстом passed", pl94Run.status === "passed");
check(
  "PL-94: исполнитель получил compiledContext",
  pl94Seen.length === 1 && pl94Seen[0].compiledContext?.contextHash === pl94Compiled.contextHash,
);

const pl94Invocations = [];
const pl94Opencode = ac1.createOpenCodeExecutor((input) => {
  pl94Invocations.push(input);
  return "done";
});
await ac1.executeExecutionPlan(pl94Plan, { executors: [pl94Opencode] });
check(
  "PL-94: OpenCodeInvocation получил contextHash",
  pl94Invocations.length === 1 && pl94Invocations[0].contextHash === pl94Compiled.contextHash,
);

const pl94LocalSeen = [];
const pl94CloudSeen = [];
const pl94ContextPlan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("PL-94 escalation recompile", {
    taskName: "pl94-escalate-context",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
  }),
  { compileContext: { files: pl94Files, tokenBudget: 2000 } },
);
const pl94ContextRun = await ac1.executeExecutionPlan(pl94ContextPlan, {
  executors: [
    {
      id: "local",
      supports: (route) => route.executor === "local",
      execute: (input) => {
        pl94LocalSeen.push(input);
        return { output: "local" };
      },
    },
    {
      id: "cloud",
      supports: (route) => route.executor === "cloud",
      execute: (input) => {
        pl94CloudSeen.push(input);
        return { output: "cloud" };
      },
    },
  ],
  gate: ({ step }) => (step.route.executor === "cloud" ? { ok: true } : { ok: false, reason: "local gate fail" }),
  escalation: { enabled: true },
});
check("PL-94: эскалация с пересборкой контекста passed", pl94ContextRun.status === "passed");
check(
  "PL-94: локальный шаг получил контекст local-7b",
  pl94LocalSeen.length === 1 && pl94LocalSeen[0].compiledContext?.model === "local-7b",
);
check(
  "PL-94: облачный шаг получил пересобранный контекст cloud-large",
  pl94CloudSeen.length === 1 && pl94CloudSeen[0].compiledContext?.model === "cloud-large",
);
check(
  "PL-94: contextHash после эскалации отличается",
  pl94CloudSeen[0].compiledContext?.contextHash !== pl94LocalSeen[0].compiledContext?.contextHash,
);

// --- EV-2.1: пример из learning-loop реально переиспользуется в прогоне ----
const ev21Evidence = path.join(tempRoot, "ev21-pass-example.log");
const ev21EvidenceText = "EV-2.1 gate-passed evidence from the first run";
fs.writeFileSync(ev21Evidence, ev21EvidenceText);
const ev21Recorded = capability.recordGateVerdict({
  outcomeKey: "ev21-source-pass",
  taskType: "run_tests",
  gateKey: "ev21-gate",
  verdict: "pass",
  attemptsToPass: 1,
  firstPass: true,
  runId: "ev21-first-run",
  evidencePath: ev21Evidence,
});
check(
  "EV-2.1: gate-passed вердикт обновил capability-карту",
  ev21Recorded.capabilityUpdated === true && capability.getCapability("run_tests") !== null,
);
const ev21Plan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("EV-2.1 reuse run", {
    taskName: "ev21-reuse",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
  }),
  {
    compileContext: {
      files: { [ev21Evidence]: ev21EvidenceText },
      maxExamples: 20,
      tokenBudget: 4000,
    },
  },
);
const ev21Compiled = ev21Plan.steps[0].compiledContext;
const ev21Example = ev21Compiled?.examples.find(
  (item) => item.outcomeKey === "ev21-source-pass",
);
check(
  "EV-2.1: пример из learning-loop попал в CompiledContext",
  Boolean(ev21Example) && ev21Example.learningLoop === true &&
    ev21Example.fromRunId === "ev21-first-run",
);
const ev21Seen = [];
const ev21Executor = {
  id: "local",
  supports: (route) => route.executor === "local",
  execute: (input) => {
    ev21Seen.push(input);
    return { output: "ev21-ok" };
  },
};
const ev21Run = await ac1.executeExecutionPlan(ev21Plan, { executors: [ev21Executor] });
check("EV-2.1: второй прогон завершён", ev21Run.status === "passed");
check(
  "EV-2.1: исполнитель получил ключ gate-passed примера",
  ev21Seen.length === 1 &&
    Array.isArray(ev21Seen[0].reusedExampleKeys) &&
    ev21Seen[0].reusedExampleKeys.includes("ev21-source-pass"),
);
const ev21Reuse = ac1.verifyExecutionExampleReuse(
  ev21Seen[0]?.compiledContext,
  ev21Seen[0]?.reusedExampleKeys ?? [],
  ev21Run.runId,
);
check(
  "EV-2.1: реальное переиспользование подтверждено в последующем прогоне",
  ev21Reuse.verified === true && ev21Reuse.reason === "reused" &&
    ev21Reuse.examples.some(
      (item) => item.fromRunId === "ev21-first-run" && item.usedInRunId === ev21Run.runId,
    ),
);

// --- EV-2.2: §11.6 — паритет ad-hoc/registered по маршруту и вердикту -------
const ev22Registered = ac1.createRegisteredRunContext({
  name: "ev22-parity",
  prompt: "verify parity",
  workingDirectory: tempRoot,
  model: "local/model",
  taskType: "run_tests",
  allowedTools: ["read"],
  deniedTools: ["shell"],
  qualityGate: "ev22-parity-gate",
});
const ev22Adhoc = ac1.createAdHocRunContext(ev22Registered.prompt, {
  taskName: ev22Registered.taskName,
  cwd: ev22Registered.cwd,
  taskType: ev22Registered.taskType,
  policy: ev22Registered.safety.policy,
  profile: { ...ev22Registered.profile },
  safety: {
    allowedTools: ev22Registered.safety.allowedTools,
    deniedTools: ev22Registered.safety.deniedTools,
  },
  metadata: { qualityGate: "ev22-parity-gate" },
});
const ev22RegisteredPlan = await ac1.buildExecutionPlan(ev22Registered, {
  compileContext: { tokenBudget: 2000 },
});
const ev22AdhocPlan = await ac1.buildExecutionPlan(ev22Adhoc, {
  compileContext: { tokenBudget: 2000 },
});
const ev22RouteParity = dispatch.compareStepRoutes(
  ev22RegisteredPlan.steps[0].route,
  ev22AdhocPlan.steps[0].route,
);
check(
  "EV-2.2: одинаковая спека даёт одинаковый маршрут",
  ev22RouteParity.same === true && ev22RouteParity.differences.length === 0,
);
check(
  "EV-2.2: паритет маршрута проверяет и расхождения",
  dispatch.compareStepRoutes(
    ev22RegisteredPlan.steps[0].route,
    { ...ev22AdhocPlan.steps[0].route, target: "cloud" },
  ).same === false,
);
const ev22ParityExecutor = {
  id: "local",
  supports: (route) => route.executor === "local",
  execute: () => ({ output: "ev22-ok" }),
};
const ev22RegisteredRun = await ac1.executeExecutionPlan(ev22RegisteredPlan, {
  executors: [ev22ParityExecutor],
  gate: () => ({ ok: true }),
});
const ev22AdhocRun = await ac1.executeExecutionPlan(ev22AdhocPlan, {
  executors: [ev22ParityExecutor],
  gate: () => ({ ok: true }),
});
const ev22RegisteredOutcome = repo
  .listGateOutcomes()
  .find((row) => row.runId === ev22RegisteredRun.runId);
const ev22AdhocOutcome = repo.listGateOutcomes().find((row) => row.runId === ev22AdhocRun.runId);
check(
  "EV-2.2: оба входа записали вердикт гейта",
  Boolean(ev22RegisteredOutcome) && Boolean(ev22AdhocOutcome),
);
const ev22VerdictParity = ac1.compareGateOutcomeParity(
  ev22RegisteredOutcome,
  ev22AdhocOutcome,
);
check(
  "EV-2.2: вердикты совпадают по гейту, политике и маршруту",
  ev22VerdictParity.same === true && ev22VerdictParity.differences.length === 0,
);
check(
  "EV-2.2: trigger_kind честно различает origin входов",
  ev22RegisteredOutcome.triggerKind === "manual" &&
    ev22AdhocOutcome.triggerKind === "adhoc",
);
check(
  "EV-2.2: паритет вердикта ловит расхождение гейта",
  ac1.compareGateOutcomeParity(ev22RegisteredOutcome, {
    ...ev22AdhocOutcome,
    verdict: "fail",
  }).same === false,
);

// --- EV-2.3: capped explore-бюджет и bandit в реальном execution loop -----
const ev23Budget = {
  enabled: true,
  maxRuns: 2,
  windowRuns: 10,
  maxTokens: 10000,
  epsilon: 0,
  nearLimitRuns: 0,
};
const ev23Context = () =>
  ac1.createAdHocRunContext("ev2 bandit task", {
    taskName: `ev23-${Date.now()}-${Math.random().toString(16).slice(2)}`,
    cwd: tempRoot,
    taskType: "ev2_bandit_task",
    riskClass: "R0",
  });
settings.setSetting("explore_budget_v1", {});
check(
  "EV-2.3: начальный расход нулевой",
  capability.getExploreUsage("ev2_bandit_task").runs === 0,
);
const ev23Plan1 = await ac1.buildExecutionPlan(ev23Context(), { exploreBudget: ev23Budget });
check(
  "EV-2.3: bandit заменяет explore на локального исполнителя",
  ev23Plan1.steps[0].route.target === "local" &&
    ev23Plan1.steps[0].route.exploreBandit?.exploration === true,
);
let ev23UsageAtExecution = null;
const ev23Executor = {
  id: "ev23-bandit",
  supports: () => true,
  execute: async () => {
    ev23UsageAtExecution = capability.getExploreUsage("ev2_bandit_task");
    return { output: "ok" };
  },
};
const ev23Run1 = await ac1.executeExecutionPlan(ev23Plan1, {
  executors: [ev23Executor],
  gate: () => ({ ok: true }),
});
check("EV-2.3: первый bandit-прогон passed", ev23Run1.status === "passed");
check(
  "EV-2.3: расход списан ДО вызова исполнителя",
  ev23UsageAtExecution?.runs === 1 && ev23UsageAtExecution.tokens > 0,
);
const ev23Plan2 = await ac1.buildExecutionPlan(ev23Context(), { exploreBudget: ev23Budget });
check(
  "EV-2.3: второй план видит расход и остаётся исполняемым",
  ev23Plan2.steps[0].route.target === "local" &&
    ev23Plan2.steps[0].route.exploreBandit?.remainingRuns === 1 &&
    ev23Plan2.steps[0].route.exploreBandit?.exploration === true,
);
const ev23Run2 = await ac1.executeExecutionPlan(ev23Plan2, {
  executors: [ev23Executor],
  gate: () => ({ ok: true }),
});
check("EV-2.3: второй bandit-прогон passed", ev23Run2.status === "passed");
check(
  "EV-2.3: лимит запусков соблюдён",
  capability.getExploreUsage("ev2_bandit_task").runs === 2,
);
const ev23Plan3 = await ac1.buildExecutionPlan(ev23Context(), { exploreBudget: ev23Budget });
check(
  "EV-2.3: после лимита circuit-breaker уводит в review",
  ev23Plan3.steps[0].route.target === "review" &&
    ev23Plan3.steps[0].route.exploreBandit?.reason === "explore-budget-exhausted",
);
const ev23Run3 = await ac1.executeExecutionPlan(ev23Plan3, {
  executors: [ev23Executor],
  gate: () => ({ ok: true }),
});
check("EV-2.3: шаг после лимита пропущен", ev23Run3.steps[0].status === "skipped");
check(
  "EV-2.3: расход не вырос после circuit-breaker",
  capability.getExploreUsage("ev2_bandit_task").runs === 2,
);

settings.setSetting("explore_budget_v1", {});
capability.consumeExploreUsage("ev2_bandit_task", 20000);
const ev23TokenPlan = await ac1.buildExecutionPlan(ev23Context(), {
  exploreBudget: { ...ev23Budget, maxTokens: 10000 },
});
check(
  "EV-2.3: лимит токенов тоже ведёт в review",
  ev23TokenPlan.steps[0].route.target === "review" &&
    ev23TokenPlan.steps[0].route.exploreBandit?.reason === "explore-token-budget-exhausted",
);
settings.setSetting("explore_budget_v1", {});

// --- PL-91: вебхук — отдельный trigger_kind, а не «manual» -----------------
// origin=registered: у ad-hoc triggerKindFor всегда вернёт «adhoc», поэтому
// проверяем именно зарегистрированный вход (как у POST /api/hooks/:task).
const webhookContext = { ...registered, trigger: "webhook" };
check("PL-91: trigger=webhook принимается в RunContext", webhookContext.trigger === "webhook");
check("PL-91: triggerKindFor(webhook) → webhook", ac1.triggerKindFor(webhookContext) === "webhook");
const webhookOutcome = ac1.writeGateOutcome({
  context: webhookContext,
  runId: adhocRun.runId,
  stepName: "webhook-step",
  verdict: "pass",
});
check(
  "PL-91: ledger пишет trigger_kind=webhook, а не manual",
  webhookOutcome.triggerKind === "webhook" && webhookOutcome.verdict === "pass",
);
{
  // HYB-4.1: происхождение исхода — feature-snapshot на момент вердикта.
  const parsedFeatures = JSON.parse(String(webhookOutcome.featuresSnapshot ?? "null"));
  check(
    "HYB-4.1: writeGateOutcome пишет валидный feature-snapshot вне hash-цепочки",
    parsedFeatures?.schemaVersion === "1" &&
      typeof parsedFeatures?.capturedAt === "string" &&
      parsedFeatures.gatePresent === true &&
      parsedFeatures.repoHash !== null,
  );
}

// --- PL-102: эскалация включена в реальном mission-пути --------------------
check(
  "PL-102: gate по результату исполнителя — pass",
  ac1.agentResultGate({ result: { output: "ok" } }).ok === true,
);
check(
  "PL-102: gate по результату исполнителя — fail по ошибке",
  ac1.agentResultGate({ result: { output: "часть", error: "boom" } }).verdict === "fail",
);
check(
  "PL-102: gate по результату исполнителя — fail по коду выхода",
  ac1.agentResultGate({ result: { output: "ok", exitCode: 2 } }).ok === false,
);

const pl102Plan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("PL-102 same executor", {
    taskName: "pl102-same",
    cwd: tempRoot,
    taskType: "run_tests",
    riskClass: "R0",
  }),
);
let pl102Calls = 0;
const pl102Run = await ac1.executeExecutionPlan(pl102Plan, {
  executors: [
    {
      id: "solo",
      supports: () => true,
      execute: () => {
        pl102Calls += 1;
        return { output: "часть", error: "boom" };
      },
    },
  ],
  gate: () => ({ ok: false, verdict: "fail", reason: "boom" }),
  escalation: { enabled: true },
});
check("PL-102: тот же исполнитель не запускается повторно", pl102Calls === 1);
check(
  "PL-102: причина гейта и диагностика сохранены",
  pl102Run.status === "failed" &&
    String(pl102Run.error).includes("boom") &&
    String(pl102Run.error).includes("PL-102"),
  String(pl102Run.error),
);

let pl102MissionGateCalls = 0;
const pl102Mission = await mission.runMission(
  { prompt: "PL-102 mission", taskName: "pl102-mission", cwd: tempRoot, model: "test/model" },
  {
    executor: {
      id: "mission-solo",
      supports: () => true,
      execute: () => ({ output: "готово" }),
    },
    gate: () => {
      pl102MissionGateCalls += 1;
      return pl102MissionGateCalls === 1
        ? { ok: false, verdict: "flake", reason: "шумный гейт" }
        : { ok: true, verdict: "pass" };
    },
  },
);
check("PL-102: mission использует retry гейта по умолчанию", pl102MissionGateCalls === 2);
check("PL-102: mission завершена passed", pl102Mission.status === "passed");
check(
  "PL-102: flake записан в ledger реального mission-прогона",
  repo.listGateOutcomes(1000).some(
    (row) => row.runId === pl102Mission.runId && row.verdict === "flake",
  ),
);

// --- EX-1.3: транспорт-независимость одной и той же миссии ------------------
try {
  const suffix = `${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const context = ac1.createAdHocRunContext(`EX-1.3 transport proof ${suffix}`, {
    taskName: `ex13-${suffix}`,
    taskType: "mission",
    riskClass: "R0",
  });
  const plan = await ac1.buildExecutionPlan(context);
  plan.steps.push({ ...plan.steps[0], stepName: `${plan.steps[0].stepName}-review` });
  const planBefore = JSON.stringify(plan);

  const traceA = [];
  const traceB = [];
  // ST-41: runId в ключе handoff уникален для прогона — для сравнения двух
  // транспортов нормализуем префикс, но сохраняем сам факт и identity handoff.
  const handoffSuffix = (key) =>
    typeof key === "string" ? key.replace(/^[^:]+:/, "") : null;
  const comparableSteps = (steps) =>
    steps.map((step) =>
      step.handoffKey
        ? { ...step, handoffKey: handoffSuffix(step.handoffKey) }
        : step,
    );
  const signature = (input) =>
    JSON.stringify({
      prompt: input.prompt,
      cwd: input.cwd,
      step: input.step.stepName,
      taskType: input.step.taskType,
      target: input.step.route.target,
      role: input.agentRole ?? null,
      attempt: input.attempt ?? null,
      handoff: input.handoff
        ? {
            stepName: input.handoff.stepName,
            attempt: input.handoff.attempt,
            key: handoffSuffix(input.handoff.key),
          }
        : null,
    });

  // Два разных транспорта: прямой OpenCode-исполнитель и обёртка с другим
  // сериализуемым дескриптором. Ядро получает один и тот же план.
  const transportA = ac1.createOpenCodeExecutor((input) => {
    traceA.push(signature({ ...input, prompt: input.prompt, cwd: input.cwd }));
    return signature({
      ...input,
      plan: { context: { prompt: input.prompt, cwd: input.cwd } },
    });
  }, "ex13-direct");
  const transportB = {
    id: "ex13-wrapper",
    descriptor: {
      kind: "mission-wrapper",
      wrapperPath: path.join(tempRoot, "ex13-wrapper.cmd"),
      cwd: tempRoot,
      timeoutSeconds: 30,
    },
    supports: () => true,
    execute: async (input) => {
      traceB.push(
        signature({
          ...input,
          prompt: input.plan.context.prompt,
          cwd: input.plan.context.cwd,
        }),
      );
      return {
        output: signature({
          ...input,
          prompt: input.plan.context.prompt,
          cwd: input.plan.context.cwd,
        }),
      };
    },
  };

  const runA = await ac1.executeExecutionPlan(plan, { executors: [transportA] });
  const runB = await ac1.executeExecutionPlan(plan, { executors: [transportB] });
  check(
    "EX-1.3: два исполнителя с разными дескрипторами",
    ac1.durableExecutorDescriptor([transportA])?.kind === "opencode" &&
      ac1.durableExecutorDescriptor([transportB])?.kind === "mission-wrapper" &&
      transportA.id !== transportB.id,
  );
  check(
    "EX-1.3: одна миссия даёт одинаковый результат на двух транспортах",
    runA.status === "passed" &&
      runB.status === "passed" &&
      JSON.stringify(comparableSteps(runA.steps)) ===
        JSON.stringify(comparableSteps(runB.steps)),
    JSON.stringify({ a: comparableSteps(runA.steps), b: comparableSteps(runB.steps) }),
  );
  check(
    "EX-1.3: трассировки шагов побайтово совпадают",
    traceA.length === plan.steps.length &&
      JSON.stringify(traceA) === JSON.stringify(traceB),
    JSON.stringify({ a: traceA, b: traceB }),
  );
  check(
    "EX-1.3: план не мутируется ни одним исполнителем",
    JSON.stringify(plan) === planBefore,
  );
} catch (err) {
  check(
    "EX-1.3: секция не выбросила исключение",
    false,
    err instanceof Error ? err.stack : String(err),
  );
}

// --- ST-58.2: реальный CLI --start/--finish в отдельной БД ------------------
const st58CliDb = path.join(tempRoot, "st58-cli.db");
const st58Env = {
  ...process.env,
  OPENCODE_SCHEDULER_DB: st58CliDb,
  AGENT_STEWARD_CHILD_RUN: "1",
};
const st58Setup = [
  'import { initDb, closeDb } from "./dist/db/index.js";',
  'import { saveTask } from "./dist/db/tasks-repo.js";',
  "initDb(process.env.OPENCODE_SCHEDULER_DB);",
  'saveTask({ name: "st58-cli-task", schedule: "0 0 1 1 *", prompt: "ST-58 CLI gate verdict", triggerType: "cron", qualityGate: "npm test" });',
  "closeDb();",
].join("\n");
const st58SetupRun = spawnSync(process.execPath, ["--input-type=module", "-e", st58Setup], {
  encoding: "utf8",
  env: st58Env,
  cwd: process.cwd(),
  windowsHide: true,
});
check("ST-58.2:тестовая задача для CLI зарегистрирована", st58SetupRun.status === 0, st58SetupRun.stderr);
const st58Start = spawnSync(
  process.execPath,
  ["dist/core/record-history.js", "--start", "st58-cli-task", new Date().toISOString()],
  { encoding: "utf8", env: st58Env, cwd: process.cwd(), windowsHide: true },
);
const st58HistoryId = Number((st58Start.stdout ?? "").trim());
check(
  "ST-58.2:CLI --start вывел history id",
  st58Start.status === 0 && Number.isInteger(st58HistoryId) && st58HistoryId > 0,
  st58Start.stderr,
);
const st58Log = path.join(tempRoot, "st58-cli.log");
fs.writeFileSync(st58Log, "tokens=100 cost=0.05\n");
const st58Finish = spawnSync(
  process.execPath,
  [
    "dist/core/record-history.js", "--finish", String(st58HistoryId), "st58-cli-task",
    "success", "1500", "-", "100", "0.05", "local/cli", "-", "-", st58Log,
  ],
  { encoding: "utf8", env: st58Env, cwd: process.cwd(), windowsHide: true },
);
check("ST-58.2:CLI --finish завершился без ошибки", st58Finish.status === 0, st58Finish.stderr);
const st58VerifyScript = [
  'import { initDb, closeDb } from "./dist/db/index.js";',
  'import * as repo from "./dist/db/runs-repo.js";',
  'import * as cap from "./dist/db/capability-repo.js";',
  "initDb(process.env.OPENCODE_SCHEDULER_DB);",
  'const outcomes = repo.listGateOutcomes().map((o) => ({ key: o.outcomeKey, verdict: o.verdict, executor: o.executor, trigger: o.triggerKind, taskType: o.taskType }));',
  'const cliOutcome = repo.listGateOutcomes().find((o) => o.executor === "registered-recorder");',
  'const capability = cliOutcome ? cap.getCapability(cliOutcome.taskType) : null;',
  'console.log(JSON.stringify({ outcomes, capability: capability ? { runsTotal: capability.runsTotal, runsPassed: capability.runsPassed, avgCostUsd: capability.avgCostUsd, avgTimeMs: capability.avgTimeMs, model: capability.model } : null }));',
  "closeDb();",
].join("\n");
const st58Verify = spawnSync(process.execPath, ["--input-type=module", "-e", st58VerifyScript], {
  encoding: "utf8",
  env: st58Env,
  cwd: process.cwd(),
  windowsHide: true,
});
let st58State = null;
try {
  st58State = JSON.parse(st58Verify.stdout ?? "");
} catch {
  /* проверка ниже покажет детали */
}
check(
  "ST-58.2:один --start/--finish обновил ledger и capability_map",
  st58State?.outcomes?.some(
    (o) => o.verdict === "pass" && o.executor === "registered-recorder" && o.trigger === "cron",
  ) === true &&
    st58State?.capability?.runsTotal === 1 &&
    st58State?.capability?.runsPassed === 1 &&
    st58State?.capability?.avgTimeMs === 1500,
  JSON.stringify({ stdout: st58Verify.stdout, stderr: st58Verify.stderr }),
);

// --- ST-59: «последняя миля» внутри executeExecutionPlan --------------------
const st59Artifacts = await import("../../dist/core/run-artifact.js");
const st59Memory = await import("../../dist/core/cross-run-memory.js");
const ST59_NOW = "2026-11-30T00:00:00.000Z";
const st59Artifact = st59Artifacts.buildRunArtifact({
  runId: "st59-prior-run",
  taskName: "ST59-Prior",
  createdAt: ST59_NOW,
  output: "пройденный объективный гейт",
  gate: { objective: true, passed: true, attempts: 1 },
});
const st59MemoryEntry = st59Memory.buildMemoryEntry({
  scope: "tp-audit",
  key: "st59.flywheel",
  memoryKind: "fact",
  value: "flywheel memory value",
  sourceRunId: "st59-prior-run",
  createdAt: ST59_NOW,
});
const st59Context = ac1.createAdHocRunContext("run tests", {
  taskName: "st59-flywheel",
  cwd: tempRoot,
});
const st59Plan = await ac1.buildExecutionPlan(st59Context);
const st59SeenPrompts = [];
const st59Executor = {
  id: "st59-fake",
  supports: (route) => route.executor !== null,
  execute: ({ flywheel }) => {
    st59SeenPrompts.push(flywheel?.prompt ?? null);
    return { output: { ok: true } };
  },
};
const st59Run = await ac1.executeExecutionPlan(st59Plan, {
  executors: [st59Executor],
  flywheelInput: {
    artifacts: [st59Artifact],
    memory: [st59MemoryEntry],
    memoryOptions: { now: ST59_NOW },
  },
});
check(
  "ST-59: executeExecutionPlan передаёт flywheel каждому исполненному шагу",
  st59Run.status === "passed" &&
    st59SeenPrompts.length === st59Run.steps.length &&
    st59SeenPrompts.every((prompt) => typeof prompt === "string" && prompt.includes("flywheel memory value")),
  JSON.stringify({ status: st59Run.status, prompts: st59SeenPrompts.length, steps: st59Run.steps.length }),
);
check(
  "ST-59: результат и metadata запуска несут трассировку flywheel",
  st59Run.flywheel?.artifact?.included?.[0]?.runId === "st59-prior-run" &&
    st59Run.flywheel?.memory?.entries?.[0]?.key === "st59.flywheel",
  JSON.stringify(st59Run.flywheel?.artifact?.included ?? null),
);
const st59PlainSeen = [];
const st59PlainPlan = await ac1.buildExecutionPlan(
  ac1.createAdHocRunContext("run tests", { taskName: "st59-plain", cwd: tempRoot }),
);
const st59PlainRun = await ac1.executeExecutionPlan(st59PlainPlan, {
  executors: [
    {
      id: "st59-plain-fake",
      supports: (route) => route.executor !== null,
      execute: ({ flywheel }) => {
        st59PlainSeen.push(flywheel ?? null);
        return { output: { ok: true } };
      },
    },
  ],
});
check(
  "ST-59: без flywheelInput старый путь не изменён",
  st59PlainRun.status === "passed" &&
    st59PlainSeen.every((item) => item === null) &&
    st59PlainRun.flywheel === undefined,
);

// --- R5: persisted routing config + plan wiring (TI-24/26/29/30/31/32) ---
{
  const routing = await import("../../dist/core/routing-config.js");
  const cloudCap = await import("../../dist/core/cloud-spend-cap.js");
  const defaultCfg = routing.getRoutingConfig();
  check(
    "R5: routing-config defaults сохраняют поведение (explore on, deadline/abstain/vram off)",
    defaultCfg.exploreBudget.enabled === true &&
      defaultCfg.exploreBudget.policy === "epsilon-greedy" &&
      defaultCfg.deadlineAware === false &&
      defaultCfg.uncertaintyAbstain === false &&
      defaultCfg.vramProbe === false &&
      defaultCfg.providerCacheMark === null,
  );
  const updated = routing.updateRoutingConfig({
    exploreBudget: { policy: "thompson", maxCostUsd: 0.5 },
    deadlineAware: true,
    uncertaintyAbstain: true,
    betaCiWidthMax: 0.4,
    providerCacheMark: "cfg-cache-mark",
    vramProbe: false,
  });
  check(
    "R5: updateRoutingConfig сохраняет partial-обновление",
    updated.exploreBudget.policy === "thompson" &&
      updated.exploreBudget.maxCostUsd === 0.5 &&
      updated.deadlineAware === true &&
      updated.uncertaintyAbstain === true &&
      updated.betaCiWidthMax === 0.4 &&
      updated.providerCacheMark === "cfg-cache-mark" &&
      routing.getRoutingConfig().deadlineAware === true,
  );
  let badCfgRejected = false;
  try {
    routing.normalizeRoutingConfig({ betaCiWidthMax: 2 });
  } catch {
    badCfgRejected = true;
  }
  check("R5: routing-config отклоняет betaCiWidthMax вне (0,1]", badCfgRejected);

  // Класс с 3/3 pass и средним временем 600с: local по capability, но deadline 1с.
  for (let i = 0; i < 3; i++) {
    capability.recordCapabilityOutcome({
      taskType: "deadline_probe",
      model: "local/probe",
      passed: true,
      timeMs: 600000,
    });
  }
  const deadlineCtx = ac1.createAdHocRunContext("deadline probe", {
    taskName: "r5-deadline",
    cwd: tempRoot,
    taskType: "deadline_probe",
    metadata: { deadlineMs: 1000 },
  });
  routing.updateRoutingConfig({ deadlineAware: true, uncertaintyAbstain: false });
  const deadlinePlan = await ac1.buildExecutionPlan(deadlineCtx);
  check(
    "TI-26: persisted deadlineAware переводит local→cloud при deadlineMs<avgTimeMs",
    deadlinePlan.steps[0].route.target === "cloud" &&
      deadlinePlan.steps[0].route.reason.startsWith("deadline-aware-cloud-first:") &&
      deadlinePlan.steps[0].trace?.routerV2?.deadlineAware?.wouldCloudFirst === true,
    JSON.stringify({
      target: deadlinePlan.steps[0].route.target,
      reason: deadlinePlan.steps[0].route.reason,
      deadline: deadlinePlan.steps[0].trace?.routerV2?.deadlineAware,
    }),
  );
  routing.updateRoutingConfig({ deadlineAware: false, uncertaintyAbstain: true, betaCiWidthMax: 0.5 });
  const abstainPlan = await ac1.buildExecutionPlan(deadlineCtx);
  check(
    "TI-31: persisted uncertaintyAbstain переводит широкий CI 3/3 в review/abstain",
    abstainPlan.steps[0].route.target === "review" &&
      abstainPlan.steps[0].route.decision?.abstain === true &&
      typeof abstainPlan.steps[0].route.decision?.uncertaintyWidth === "number",
    JSON.stringify({
      target: abstainPlan.steps[0].route.target,
      decision: abstainPlan.steps[0].route.decision,
    }),
  );
  routing.updateRoutingConfig({ uncertaintyAbstain: false, deadlineAware: false, providerCacheMark: null });
  const vramCtx = ac1.createAdHocRunContext("patch probe", {
    taskName: "r5-vram",
    cwd: tempRoot,
    taskType: "patch_probe",
    metadata: { freeVramMb: 16384, providerCacheMark: "meta-mark" },
  });
  const vramPlan = await ac1.buildExecutionPlan(vramCtx);
  check(
    "TI-30: freeVramMb из metadata попадает в trace.vramModel (large при >=12GB)",
    vramPlan.steps[0].trace?.routerV2?.vramModel?.model === "mimo-v2.6:9b" &&
      vramPlan.steps[0].trace?.routerV2?.vramModel?.applies === true,
    JSON.stringify(vramPlan.steps[0].trace?.routerV2?.vramModel),
  );

  // TI-29: прямой cloud-маршрут удерживается cap'ом (по умолчанию caps null).
  cloudCap.setCloudSpendCapConfig({ weeklyUsdCap: 0, monthlyUsdCap: null });
  const cloudCtx = ac1.createAdHocRunContext("cloud probe", {
    taskName: "r5-cloud-cap",
    cwd: tempRoot,
    taskType: "jira_update_task",
  });
  const cloudPlan = await ac1.buildExecutionPlan(cloudCtx);
  check(
    "TI-29: persisted cap удерживает прямой cloud-маршрут в review с трассой",
    cloudPlan.steps[0].route.target === "review" &&
      cloudPlan.steps[0].route.reason.startsWith("cloud-spend-cap:") &&
      cloudPlan.steps[0].trace?.routerV2?.cloudSpendCap?.holdCloud === true &&
      cloudPlan.steps[0].trace?.routerV2?.cloudSpendCap?.alert100 === true,
    JSON.stringify({
      target: cloudPlan.steps[0].route.target,
      reason: cloudPlan.steps[0].route.reason,
      cap: cloudPlan.steps[0].trace?.routerV2?.cloudSpendCap,
    }),
  );
  // PROD-20: cloud-строка без известной стоимости не приравнивается к нулю.
  cloudCap.setCloudSpendCapConfig({ weeklyUsdCap: 10, monthlyUsdCap: 40, unknownShareMax: 0.1 });
  repo.recordGateOutcome({
    outcomeKey: "prod20-unknown-cloud-cost",
    taskType: "jira_update_task",
    executor: "cloud",
    routeReason: "escalated-to:cloud:prod20-probe",
    verdict: "pass",
  });
  const unknownPlan = await ac1.buildExecutionPlan(cloudCtx);
  const unknownTrace = unknownPlan.steps[0].trace?.routerV2?.cloudSpendCap;
  check(
    "PROD-20: unknown-стоимость cloud-строки удерживает прямой маршрут с reason cloud-cost-unknown",
    unknownPlan.steps[0].route.target === "review" &&
      unknownPlan.steps[0].route.reason.startsWith("cloud-cost-unknown:") &&
      unknownTrace?.holdUnknown === true &&
      unknownTrace?.alertUnknown === true &&
      unknownTrace?.unknownShare > 0.1 &&
      unknownTrace?.unknownWeek >= 1 &&
      unknownTrace?.totalWeek >= unknownTrace?.unknownWeek,
    JSON.stringify({ route: unknownPlan.steps[0].route, cap: unknownTrace }),
  );
  cloudCap.setCloudSpendCapConfig({ weeklyUsdCap: 10, monthlyUsdCap: 40, unknownShareMax: null });
  const ignoredPlan = await ac1.buildExecutionPlan(cloudCtx);
  check(
    "PROD-20: явный unknownShareMax:null возвращает прежнее поведение (cloud без цены игнорируется)",
    ignoredPlan.steps[0].route.target === "cloud" &&
      ignoredPlan.steps[0].trace?.routerV2?.cloudSpendCap?.holdUnknown === false,
    JSON.stringify(ignoredPlan.steps[0].route),
  );

  cloudCap.clearCloudSpendCapConfig();
  routing.clearRoutingConfig();
  const notifications = await import("../../dist/notifications.js");
  const notified = await notifications.notifyCloudSpendCap({
    spentWeekUsd: 12,
    spentMonthUsd: 12,
    weeklyCap: 10,
    monthlyCap: null,
    alert80: true,
    alert100: true,
    holdCloud: true,
    reasons: ["weekly-cap-reached"],
  });
  check("TI-29: notifyCloudSpendCap fail-open без включённых уведомлений", notified === false);

  // TI-24: денежный потолок explore читается из недельной книги.
  capability.addExploreCostUsage("explore_cost_probe", 0.02);
  const costCtx = ac1.createAdHocRunContext("cost probe", {
    taskName: "r5-explore-cost",
    cwd: tempRoot,
    taskType: "explore_cost_probe",
  });
  const costPlan = await ac1.buildExecutionPlan(costCtx, {
    exploreBudget: { enabled: true, maxCostUsd: 0.01, policy: "thompson" },
  });
  check(
    "TI-24: maxCostUsd из книги расхода даёт review/explore-cost-cap-exhausted",
    costPlan.steps[0].route.target === "review" && costPlan.steps[0].route.reason === "explore-cost-cap-exhausted",
    JSON.stringify({ target: costPlan.steps[0].route.target, reason: costPlan.steps[0].route.reason }),
  );

  const missionWithDeadline = mission.normalizeMissionSpec({ prompt: "p", deadlineMs: 1500 });
  let badDeadlineRejected = false;
  try {
    mission.normalizeMissionSpec({ prompt: "p", deadlineMs: 0 });
  } catch {
    badDeadlineRejected = true;
  }
  check(
    "TI-26: MissionSpec deadlineMs валидируется и сохраняется",
    missionWithDeadline.deadlineMs === 1500 && badDeadlineRejected,
  );
}

// --- B-1: экономия прогона должна попадать в gate_outcomes вместе с вердиктом ---
const b1Context = ac1.createAdHocRunContext("run gate outcomes", {
  taskName: "b1-economics",
  cwd: tempRoot,
});
const b1Plan = await ac1.buildExecutionPlan(b1Context);
const b1Run = await ac1.executeExecutionPlan(b1Plan, {
  executors: [
    {
      id: "b1-econ",
      supports: (route) => route.executor !== null,
      execute: () => ({ output: { b1: true }, usage: { tokens: 137, costUsd: 0.042 } }),
    },
  ],
});
const b1Rows = repo.listGateOutcomes(1000).filter((row) => row.runId === b1Run.runId);
const b1Tokens = b1Rows.map((row) => row.tokens ?? null);
const b1Costs = b1Rows.map((row) => row.costUsd ?? null);
check(
  "B-1: gate_outcomes пишет tokens/cost_usd при вердикте шага",
  b1Rows.length > 0 && b1Tokens.every((value) => typeof value === "number" && value >= 137) &&
    b1Costs.every((value) => typeof value === "number" && value >= 0.042),
  JSON.stringify({ status: b1Run.status, rows: b1Rows.length, tokens: b1Tokens, costUsd: b1Costs }),
);
check(
  "B-1: SUM(tokens)/SUM(cost_usd) по шагам прогона не NULL",
  b1Tokens.reduce((sum, value) => sum + (value ?? 0), 0) > 0 &&
    b1Costs.reduce((sum, value) => sum + (value ?? 0), 0) > 0,
  JSON.stringify({
    sumTokens: b1Tokens.reduce((sum, value) => sum + (value ?? 0), 0),
    sumCostUsd: b1Costs.reduce((sum, value) => sum + (value ?? 0), 0),
  }),
);

closeDb();
try {
  fs.rmSync(tempRoot, { recursive: true, force: true });
} catch {
  /* Windows может держать файл БД */
}

console.log(failures === 0 ? "\nAC-1: все проверки единого пути пройдены." : `\nAC-1: провалов ${failures}.`);
process.exit(failures === 0 ? 0 : 1);
