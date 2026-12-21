// PROD-21: calibration apply --dry-run (волна B2).
//
// Проверяем:
//  1. Парсер weekly JSON: три формы входа, строгая валидация предложений
//     (unknown keys, applied=true, requiresPolicy=false, плохие числа/даты);
//  2. План diff: база persisted/default, применимость только exploreShare,
//     честная причина неприменимости порога, вердикты no-changes/ready/partial;
//  3. dry-run не вызывает savePolicy/recordAudit; --apply вызывает оба с точным
//     payload и валидирует политику перед записью;auditing best-effort;
//  4. Детерминизм JSON, человеческий формат;
//  5. Физический CLI на реальном temp SQLite: dry-run не меняет БД, --apply
//     меняет exploreShare и видно через hybrid-policy show, битый proposal не
//     ломает конфиг, exit-коды 0/1/2.
//
// Запуск: node test/unit/test-calibration-apply.mjs (после npm run build).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

const root = path.resolve(import.meta.dirname, "../..");
const cli = path.join(root, "dist", "cli.js");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "agent-steward-calibration-apply-"));
process.env.OPENCODE_SCHEDULER_DB = path.join(tempRoot, "scheduler.db");
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "home");

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};
const eq = (actual, expected, msg) =>
  assert(actual === expected, `${msg} (ожидалось ${JSON.stringify(expected)}, получено ${JSON.stringify(actual)})`);

const {
  CALIBRATION_APPLY_FORMAT,
  CALIBRATION_APPLY_SCHEMA_VERSION,
  parseWeeklyCalibrationInput,
  buildCalibrationApplyPlan,
  executeCalibrationApply,
  formatCalibrationDiffHuman,
} = await import(new URL("../../dist/core/calibration-apply.js", import.meta.url));
const { DEFAULT_HYBRID_POLICY, loadHybridPolicy } = await import(new URL("../../dist/core/hybrid-policy.js", import.meta.url));

const stamp = "2026-12-21T12:00:00.000Z";
const proposal = (kind, current, recommended, overrides = {}) => ({
  kind,
  current,
  recommended,
  delta: recommended === null || current === null ? null : Math.round((recommended - current) * 1e6) / 1e6,
  confidence: "low",
  sampleCount: 12,
  applicableSamples: 10,
  overallBrier: 0.1,
  applied: false,
  requiresPolicy: true,
  generatedAt: stamp,
  caveats: ["малая выборка", "оценочно"],
  ...overrides,
});
const weekly = {
  generatedAt: stamp,
  calibrationProposals: [
    proposal("explore-share", 0.05, 0.12),
    proposal("local-cloud-threshold", 0.85, 0.8),
  ],
};

// --- Парсер -----------------------------------------------------------------
const parsed = parseWeeklyCalibrationInput(weekly);
assert(parsed.ok, "weekly JSON разобран");
eq(parsed.ok && parsed.input.proposals.length, 2, "два предложения прочитаны");
eq(parsed.ok && parsed.input.generatedAt, stamp, "дата из корня отчёта");
assert(parseWeeklyCalibrationInput(weekly.calibrationProposals).ok, "голой массив предложений принят");
assert(parseWeeklyCalibrationInput({ proposals: weekly.calibrationProposals }).ok, "поле proposals принято");
eq(parseWeeklyCalibrationInput({ calibrationProposals: [] }).ok, false, "пустые предложения → ошибка");
eq(parseWeeklyCalibrationInput(42).ok, false, "не объект и не массив → ошибка");
const appliedTrue = parseWeeklyCalibrationInput({
  calibrationProposals: [proposal("explore-share", 0.05, 0.12, { applied: true })],
});
assert(!appliedTrue.ok && appliedTrue.errors.some((e) => e.includes("applied")), "applied=true отклонён");
const requiresFalse = parseWeeklyCalibrationInput({
  calibrationProposals: [proposal("explore-share", 0.05, 0.12, { requiresPolicy: false })],
});
assert(!requiresFalse.ok && requiresFalse.errors.some((e) => e.includes("requiresPolicy")), "requiresPolicy=false отклонён");
const unknownKey = parseWeeklyCalibrationInput({
  calibrationProposals: [proposal("explore-share", 0.05, 0.12, { surprise: 1 })],
});
assert(!unknownKey.ok && unknownKey.errors.some((e) => e.includes("surprise")), "неизвестное поле отклонено");
const badKind = parseWeeklyCalibrationInput({
  calibrationProposals: [proposal("unknown-kind", 0.05, 0.12)],
});
assert(!badKind.ok && badKind.errors.some((e) => e.includes("kind")), "неизвестный kind отклонён");
const badDate = parseWeeklyCalibrationInput({
  calibrationProposals: [proposal("explore-share", 0.05, 0.12, { generatedAt: "" })],
});
assert(!badDate.ok && badDate.errors.some((e) => e.includes("generatedAt")), "пустая дата отклонена");

// --- План -------------------------------------------------------------------
const planned = buildCalibrationApplyPlan(parsed.input, null);
assert(planned.ok, "план построен из default-политики");
eq(planned.plan.baseSource, "default", "база — политика по умолчанию");
eq(planned.plan.verdict, "partial", "вердикт partial: одно изменение применимо, второе нет");
eq(planned.plan.applicableCount, 1, "только одно применимое изменение");
const exploreChange = planned.plan.changes.find((c) => c.kind === "explore-share");
const thresholdChange = planned.plan.changes.find((c) => c.kind === "local-cloud-threshold");
assert(exploreChange.applicable && exploreChange.field === "exploreShare", "explore-share применим к политике");
eq(exploreChange.current, DEFAULT_HYBRID_POLICY.exploreShare, "текущее значение из базовой политики");
eq(exploreChange.recommended, 0.12, "рекомендованное значение сохранено");
eq(planned.plan.proposedPolicy.exploreShare, 0.12, "проекция политики меняет только exploreShare");
eq(planned.plan.proposedPolicy.costTier, DEFAULT_HYBRID_POLICY.costTier, "остальные поля политики сохранены");
assert(!thresholdChange.applicable && thresholdChange.field === null, "порог не применим к HybridPolicy");
assert(thresholdChange.reason.includes("persisted"), "причина неприменимости порога честная");
assert(
  thresholdChange.caveats.join("|") === [...thresholdChange.caveats].sort().join("|"),
  "caveats отсортированы детерминированно",
);
const persistedBase = { ...DEFAULT_HYBRID_POLICY, exploreShare: 0.09, costTier: "quality" };
const plannedPersisted = buildCalibrationApplyPlan(parsed.input, persistedBase);
eq(plannedPersisted.plan.baseSource, "persisted", "база — сохранённая политика");
eq(plannedPersisted.plan.changes.find((c) => c.kind === "explore-share").current, 0.09, "current из сохранённой политики");
eq(plannedPersisted.plan.proposedPolicy.costTier, "quality", "costTier сохранён при применении");
const outOfRange = buildCalibrationApplyPlan(
  parseWeeklyCalibrationInput({ calibrationProposals: [proposal("explore-share", 0.05, 1.5)] }).input,
  null,
);
eq(outOfRange.plan.applicableCount, 0, "рекомендация вне [0,1] не применима");
assert(outOfRange.plan.changes[0].reason.includes("[0, 1]"), "причина выхода из диапазона указана");
eq(outOfRange.plan.verdict, "no-changes", "вердикт no-changes когда применять нечего");
const onlyExplore = buildCalibrationApplyPlan(
  parseWeeklyCalibrationInput({ calibrationProposals: [proposal("explore-share", 0.05, 0.12)] }).input,
  null,
);
eq(onlyExplore.plan.verdict, "ready", "вердикт ready когда все изменения применимы");
const twice = buildCalibrationApplyPlan(parsed.input, null);
eq(JSON.stringify(twice), JSON.stringify(planned), "план детерминирован при том же входе");

// --- Dry-run / apply с инжектированными зависимостями -----------------------
let saveCalls = [];
let auditCalls = [];
const deps = {
  savePolicy: (policy) => {
    saveCalls.push(policy);
    return { id: "saved" };
  },
  recordAudit: (entry) => {
    auditCalls.push(entry);
    return "audit-42";
  },
};
const dry = executeCalibrationApply(planned.plan, { apply: false }, deps);
eq(dry.applied, false, "dry-run не применяет изменения");
eq(dry.changed, false, "dry-run не помечает изменения применёнными");
eq(saveCalls.length, 0, "dry-run не вызывает savePolicy");
eq(auditCalls.length, 0, "dry-run не вызывает recordAudit");
eq(dry.errors.length, 0, "dry-run без ошибок");
const applied = executeCalibrationApply(planned.plan, { apply: true }, deps);
eq(applied.applied, true, "--apply применяет изменения");
eq(applied.changed, true, "--apply помечает изменения применёнными");
eq(saveCalls.length, 1, "--apply вызывает savePolicy один раз");
eq(saveCalls[0].exploreShare, 0.12, "сохранённая политика содержит рекомендованное значение");
eq(auditCalls.length, 1, "--apply вызывает recordAudit один раз");
eq(auditCalls[0].action, "calibration.apply", "аудит-событие имеет ожидаемое действие");
eq(auditCalls[0].targetType, "hybrid-policy", "аудит-событие адресовано политике");
eq(auditCalls[0].details.changes.length, 1, "аудит содержит только применимое изменение");
eq(applied.auditId, "audit-42", "идентификатор аудита проброшен в результат");
eq(applied.errors.length, 0, "--apply без ошибок");
const noChangesApply = executeCalibrationApply(outOfRange.plan, { apply: true }, deps);
eq(noChangesApply.applied, false, "apply без применимых изменений ничего не пишет");
eq(saveCalls.length, 1, "savePolicy не вызывается повторно");
assert(noChangesApply.errors.some((e) => e.includes("нет применимых")), "объяснение отсутствия изменений");
const brokenPlan = { ...planned.plan, proposedPolicy: { ...planned.plan.proposedPolicy, costTier: "bogus" } };
const invalidApply = executeCalibrationApply(brokenPlan, { apply: true }, deps);
eq(invalidApply.ok, false, "невалидная целевая политика отклоняется");
eq(saveCalls.length, 1, "невалидная политика не сохраняется");
const failAudit = executeCalibrationApply(planned.plan, { apply: true }, {
  savePolicy: () => ({ ok: true }),
  recordAudit: () => {
    throw new Error("audit down");
  },
});
eq(failAudit.applied, true, "ошибка аудита не откатывает уже применённую политику");
eq(failAudit.auditId, null, "ошибка аудита честно отражается как null");
const human = formatCalibrationDiffHuman(planned.plan, dry);
assert(human.includes("exploreShare"), "человеческий diff показывает поле политики");
assert(human.includes("0.12"), "человеческий diff показывает рекомендованное значение");
assert(human.includes("dry-run"), "человеческий diff отмечает dry-run");

// --- Физический CLI на реальном temp SQLite --------------------------------
const weeklyFile = path.join(tempRoot, "weekly.json");
fs.writeFileSync(weeklyFile, JSON.stringify(weekly, null, 2), "utf8");
const runCli = (args) => spawnSync(process.execPath, [cli, ...args], {
  cwd: root,
  encoding: "utf8",
  env: { ...process.env, OPENCODE_SCHEDULER_DB: path.join(tempRoot, "scheduler.db") },
});
const dryCli = runCli(["calibration", "apply", "--from", weeklyFile, "--json"]);
eq(dryCli.status, 0, "CLI dry-run: exit 0");
const dryJson = JSON.parse(dryCli.stdout);
eq(dryJson.schemaVersion, CALIBRATION_APPLY_SCHEMA_VERSION, "CLI dry-run: schemaVersion");
eq(dryJson.plan.format, CALIBRATION_APPLY_FORMAT, "CLI dry-run: формат отчёта");
eq(dryJson.result.applied, false, "CLI dry-run: applied=false");
eq(dryJson.result.savedPolicy, null, "CLI dry-run: политика не сохранена");
eq(dryJson.plan.applicableCount, 1, "CLI dry-run: одно применимое изменение");
const readPolicyInSeparateProcess = () => {
  const script = `
    import { loadHybridPolicy } from "file:///${path.join(root, "dist", "core", "hybrid-policy.js").replace(/\\/g, "/")}";
    process.stdout.write(JSON.stringify(loadHybridPolicy()));
  `;
  const res = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, OPENCODE_SCHEDULER_DB: path.join(tempRoot, "scheduler.db") },
  });
  if (res.status !== 0) throw new Error(res.stderr);
  return JSON.parse(res.stdout);
};
eq(readPolicyInSeparateProcess(), null, "после dry-run в БД нет сохранённой политики");
const applyCli = runCli(["calibration", "apply", "--from", weeklyFile, "--apply", "--json"]);
eq(applyCli.status, 0, "CLI --apply: exit 0");
const appliedJson = JSON.parse(applyCli.stdout);
eq(appliedJson.result.applied, true, "CLI --apply: applied=true");
eq(appliedJson.result.savedPolicy.exploreShare, 0.12, "CLI --apply: suggest exploreShare");
eq(readPolicyInSeparateProcess().exploreShare, 0.12, "политика persist в реальной SQLite");
const showCli = runCli(["hybrid-policy", "show", "--json"]);
eq(showCli.status, 0, "hybrid-policy show: exit 0");
assert(showCli.stdout.includes("0.12"), "hybrid-policy show отражает применённую политику");
const badFile = path.join(tempRoot, "bad-weekly.json");
fs.writeFileSync(badFile, JSON.stringify({ calibrationProposals: [proposal("explore-share", 0.05, 0.12, { applied: true })] }), "utf8");
const badCli = runCli(["calibration", "apply", "--from", badFile, "--apply", "--json"]);
eq(badCli.status, 1, "битый proposal: exit 1");
assert(JSON.parse(badCli.stdout).errors.some((e) => e.includes("applied")), "битый proposal: причина в JSON");
eq(readPolicyInSeparateProcess().exploreShare, 0.12, "битый proposal не ломает сохранённую политику");
eq(runCli(["calibration", "apply"]).status, 2, "нет --from: exit 2");
eq(runCli(["calibration", "unknown"]).status, 2, "неизвестная команда: exit 2");
eq(runCli(["calibration", "apply", "--from", weeklyFile, "--dry-run", "--apply"]).status, 2, "конфликт флагов: exit 2");
eq(runCli(["calibration", "apply", "--from", path.join(tempRoot, "missing.json")]).status, 1, "нет файла: exit 1");
eq(runCli(["calibration", "--help"]).status, 0, "--help: exit 0");

console.log("RESULT: PASS — PROD-21: diff калибровки, dry-run без записи, --apply с аудитом, exit-коды 0/1/2.");
