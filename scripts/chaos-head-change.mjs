/**
 * TI-8 (2026-12-13): chaos-фаза HEAD-change-mid-run.
 *
 * Воспроизводит инцидент run1280 (2026-12-13): посреди запуска HEAD
 * чек-аута сменился параллельной сессией, и gate-integrity оборвал
 * прогон. Фаза на временном git-репозитории: snapshot рабочего дерева
 * на «старте задачи», затем (1) контроль без изменений — verify ok;
 * (2) незакоммиченная правка в защищённом пути — fail-closed с причиной
 * про защищённые пути; (3) коммит (HEAD сдвинулся, статус чист) —
 * fail-closed с причиной «HEAD изменился с момента старта задачи».
 * Самостоятельный скрипт фазы chaos-program, exit 0 = PASS.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "chaos-head-change-"));
const repoDir = path.join(tempRoot, "repo");
const snapshotFile = path.join(tempRoot, "worktree-snapshot.json");

let failures = 0;
function check(name, cond, detail = "") {
  if (cond) {
    console.log(`OK   ${name}`);
  } else {
    failures += 1;
    console.log(`FAIL ${name}${detail ? ` — ${detail}` : ""}`);
  }
}

function git(...args) {
  return execFileSync("git", args, { cwd: repoDir, encoding: "utf8" });
}

try {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "a.txt"), "one\n", "utf8");
  git("init", "-q");
  git("config", "user.email", "chaos@example.invalid");
  git("config", "user.name", "Chaos Probe");
  git("add", "src/a.txt");
  git("commit", "-q", "-m", "initial");

  // gate-integrity тянет db-модули при импорте: изолируем домашний каталог ДО импорта.
  process.env.APPDATA = tempRoot;
  const { captureWorktreeSnapshot, verifyWorktreeSnapshot } = await import(
    pathToFileURL(path.join(root, "dist", "core", "gate-integrity.js")).href
  );
  const env = {};

  const captured = captureWorktreeSnapshot(repoDir, snapshotFile, env);
  check("head-change: snapshot снят в git-репозитории", captured === snapshotFile);

  const control = verifyWorktreeSnapshot(repoDir, snapshotFile, env);
  check("head-change: без изменений verify ok", control.ok === true, control.reason ?? "");

  fs.writeFileSync(path.join(repoDir, "src", "a.txt"), "two\n", "utf8");
  const dirty = verifyWorktreeSnapshot(repoDir, snapshotFile, env);
  check(
    "head-change: незакоммиченная правка защищённого пути — fail-closed",
    dirty.ok === false && /защищённые пути/.test(dirty.reason ?? ""),
    dirty.reason ?? "",
  );

  git("add", "src/a.txt");
  git("commit", "-q", "-m", "move HEAD mid-run");
  const moved = verifyWorktreeSnapshot(repoDir, snapshotFile, env);
  check(
    "head-change: сдвиг HEAD посреди прогона — fail-closed (инцидент run1280)",
    moved.ok === false && /HEAD изменился/.test(moved.reason ?? ""),
    moved.reason ?? "",
  );
} catch (err) {
  failures += 1;
  console.log(`FAIL head-change: исключение — ${err instanceof Error ? err.message : String(err)}`);
} finally {
  fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

console.log(failures === 0 ? "head-change: PASS" : `head-change: FAIL (${failures})`);
process.exitCode = failures === 0 ? 0 : 1;
