import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { LockManager, ownerPidFromToken, parseLockToken, withLockWait } from "../../dist/core/lock.js";
import { PS_LOCK_PID_FUNCTION, WRAPPER_SCRIPT } from "../../dist/core/ps-wrapper.js";
import { BASH_LOCK_PID_FUNCTION, buildBashWrapperScript } from "../../dist/core/wrappers/bash.js";

let passed = 0;
let failed = 0;

function check(ok, name, detail = "") {
  if (ok) {
    passed += 1;
    console.log(`ok - ${name}`);
  } else {
    failed += 1;
    console.log(`FAIL - ${name}${detail ? ` (${detail})` : ""}`);
  }
}

function eq(actual, expected, name) {
  check(
    JSON.stringify(actual) === JSON.stringify(expected),
    name,
    `got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`,
  );
}

const ISO = "2026-11-18T10:20:30.000Z";
const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

console.log("Lock token format (B6)");

// --- 1. Общий парсер: все известные форматы -------------------------------
eq(
  parseLockToken(`${4321}-${ISO}`),
  { pid: 4321, createdAt: ISO, format: "unified", owner: null },
  "parse: единый <pid>-<iso>",
);
eq(
  parseLockToken(`${4321}-${ISO}-${UUID}`),
  { pid: 4321, createdAt: ISO, format: "unified", owner: null },
  "parse: единый токен с uuid-суффиксом",
);
eq(
  parseLockToken(`4321-1731912345678-${UUID}`),
  { pid: 4321, createdAt: null, format: "node-legacy", owner: null },
  "parse: старый Node <pid>-<epoch>-<uuid>",
);
eq(
  parseLockToken(`4321-1731912345678-live-owner`),
  { pid: 4321, createdAt: null, format: "node-legacy", owner: null },
  "parse: старый Node с произвольным суффиксом",
);
eq(
  parseLockToken(`2026-11-18T10:20:30.1234567Z|8765`),
  { pid: 8765, createdAt: "2026-11-18T10:20:30.1234567Z", format: "ps-legacy", owner: null },
  "parse: legacy PS ISO|PID (PID, а не год)",
);
eq(
  parseLockToken("8765\n"),
  { pid: 8765, createdAt: null, format: "pid", owner: null },
  "parse: голый PID с переводом строки",
);
// ST-83.2/ST-96.5: имя владельца — последний суффикс, дефисы в имени допустимы.
eq(
  parseLockToken(`${4321}-${ISO}-owner=ST-83.2`),
  { pid: 4321, createdAt: ISO, format: "unified", owner: "ST-83.2" },
  "ST-96.5: парсим owner из единого токена",
);
eq(
  parseLockToken(`4321-1731912345678-${UUID}-owner=ST70 PR-BODIES`),
  { pid: 4321, createdAt: null, format: "node-legacy", owner: "ST70 PR-BODIES" },
  "ST-96.5: owner с пробелом и дефисом в legacy-токене",
);
eq(parseLockToken(String(Date.now())).pid, null, "parse: epoch без разделителя не владелец");
eq(parseLockToken("").pid, null, "parse: пустой токен");
eq(parseLockToken("not-a-lock").pid, null, "parse: мусор");
eq(parseLockToken(ISO).pid, null, "parse: ISO без PID не владелец");
eq(parseLockToken(`${ISO}|`).pid, null, "parse: legacy PS без PID");
eq(ownerPidFromToken(`2026-11-18T10:00:00Z|4242`), 4242, "ownerPidFromToken: legacy PS");

// --- 2. Node пишет единый формат -----------------------------------------
const home = await fs.mkdtemp(path.join(os.tmpdir(), "lock-format-"));
const lockDir = path.join(home, "locks");
try {
  const manager = new LockManager(lockDir);
  const token = await manager.acquire("alpha");
  check(typeof token === "string", "Node: lock захвачен");
  const tokenInfo = parseLockToken(token);
  eq(tokenInfo.pid, process.pid, "Node: токен начинается с PID");
  eq(tokenInfo.format, "unified", "Node: формат unified");
  const onDisk = await fs.readFile(manager.pathFor("alpha"), "utf8");
  eq(parseLockToken(onDisk).pid, process.pid, "Node: на диске читаемый PID");
  check(await manager.release("alpha", token), "Node: release удаляет свой lock");
  check(!(await manager.isLocked("alpha")), "Node: после release lock свободен");

  // --- 3. Interop: Node не вытесняет живой PS-lock -----------------------
  const writeOld = async (file, content) => {
    const full = path.join(lockDir, file);
    await fs.writeFile(full, content, "utf8");
    const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
    await fs.utimes(full, old, old);
    return full;
  };

  await writeOld("ps-live.lock", `2026-11-18T10:20:30.1234567Z|${process.pid}`);
  await writeOld("node-live.lock", `${process.pid}-${ISO}-${UUID}`);
  await writeOld("ps-dead.lock", `2026-11-18T10:20:30.1234567Z|4000000`);
  await writeOld("node-dead.lock", `4000000-${ISO}`);
  await manager.initialize();

  check(
    await fs.stat(path.join(lockDir, "ps-live.lock")).then(() => true, () => false),
    "interop: старый legacy-PS lock живого PID сохранён",
  );
  check(
    await fs.stat(path.join(lockDir, "node-live.lock")).then(() => true, () => false),
    "interop: старый Node lock живого PID сохранён",
  );
  check(
    !(await fs.stat(path.join(lockDir, "ps-dead.lock")).then(() => true, () => false)),
    "interop: legacy-PS lock мёртвого PID вытеснен",
  );
  check(
    !(await fs.stat(path.join(lockDir, "node-dead.lock")).then(() => true, () => false)),
    "interop: Node lock мёртвого PID вытеснен",
  );

  // --- QW-15.3: TOCTOU read→unlink / stat→rename -------------------------
  const swapToken = await manager.acquire("swap-race");
  const swapPath = manager.pathFor("swap-race");
  const otherToken = `4000000-${ISO}-${UUID}`;
  await fs.writeFile(swapPath, otherToken, "utf8");
  check(
    !(await manager.release("swap-race", swapToken)),
    "QW-15.3: release не удаляет lock, перехваченный после чтения токена",
  );
  check(
    (await fs.readFile(swapPath, "utf8")) === otherToken,
    "QW-15.3: чужой токен остался на диске после неудачного release",
  );
  await fs.rm(swapPath, { force: true });

  const liveStalePath = await writeOld("live-after-stat.lock", `${process.pid}-${ISO}-${UUID}`);
  await manager.initialize();
  check(
    await fs.stat(liveStalePath).then(() => true, () => false),
    "QW-15.3: initialize не вытесняет stale-lock живого владельца",
  );
  const lockSource = await fs.readFile(new URL("../../dist/core/lock.js", import.meta.url), "utf8");
  check(
    (lockSource.match(/readLockOwnerPid\(/g) ?? []).length >= 3,
    "QW-15.3: токен владельца проверяется повторно перед rename",
  );

  // --- 4. Текст обёрток ---------------------------------------------------
  check(
    WRAPPER_SCRIPT.includes(PS_LOCK_PID_FUNCTION),
    "PS: общий парсер вставлен в обёртку",
  );
  check(
    // ST-83.2/ST-96.5: unified-токен с owner пишут и lock, и checkout-lock — 4 места.
    (WRAPPER_SCRIPT.match(/GetBytes\(\$script:lockToken\)/g) ?? []).length === 4 &&
      WRAPPER_SCRIPT.includes('"$PID-$startedAtIso" + "-owner=$TaskName"'),
    "PS: все места пишут единый <pid>-<iso> с суффиксом -owner",
  );
  check(
    WRAPPER_SCRIPT.includes("function Get-LockOwnerName") &&
      WRAPPER_SCRIPT.includes("function Test-OurLock") &&
      WRAPPER_SCRIPT.includes("Test-OurLock -Path $script:checkoutLockFile"),
    "ST-83.2: обёртка проверяет владельца перед post-flight и снятием lock",
  );
  check(
    WRAPPER_SCRIPT.includes("владелец лока: задача «$checkoutHolderOwner»") &&
      WRAPPER_SCRIPT.includes("PID $checkoutHolderPid") &&
      WRAPPER_SCRIPT.includes("отдельном worktree"),
    "ST-96.5: причина PL-121 содержит имя владельца, PID и подсказку worktree",
  );
  check(!WRAPPER_SCRIPT.includes("$startedAtIso|$PID"), "PS: старый ISO|PID больше не пишется");

  const bashScript = buildBashWrapperScript({
    sanitizedName: "t",
    taskName: "t",
    promptFile: "C:/tmp/prompt.txt",
    timeoutSeconds: 10,
    lockFile: "C:/tmp/locks/t.lock",
  });
  check(bashScript.includes(BASH_LOCK_PID_FUNCTION), "bash: общий парсер вставлен в обёртку");
  check(
    bashScript.includes('if [ -f "$LOCK_FILE" ]'),
    "bash: проверяет файловый lock Node/PS",
  );
  check(
    bashScript.includes('"$$-$(date -u +%Y-%m-%dT%H:%M:%SZ)"'),
    "bash: pid-файл пишется в едином формате",
  );

  // --- 5. Реальные парсеры PS и bash -------------------------------------
  const tokens = [
    [`4321-${ISO}`, 4321],
    [`4321-${ISO}-${UUID}`, 4321],
    [`4321-${ISO}-owner=ST-83.2`, 4321],
    ["2026-11-18T10:20:30.1234567Z|8765", 8765],
    ["8765", 8765],
  ];

  if (process.platform === "win32") {
    const psFile = path.join(home, "lock-parse.ps1");
    const cases = tokens
      .map(([text, want]) => `  @{ Text = '${text}'; Want = ${want} }`)
      .join(",\n");
    await fs.writeFile(
      psFile,
      `\uFEFF${PS_LOCK_PID_FUNCTION}\n` +
        `$cases = @(\n${cases}\n)\n` +
        `foreach ($c in $cases) {\n` +
        `  $got = Get-LockOwnerPid -Content $c.Text\n` +
        `  if ($got -ne $c.Want) { Write-Output ("FAIL|" + $c.Text + "|" + $got); exit 1 }\n` +
        `}\n` +
        `if ((Get-LockOwnerPid -Content "$PID-${ISO}") -ne $PID) { Write-Output "FAIL|self"; exit 1 }\n` +
        `if ((Get-LockOwnerPid -Content "${ISO}") -ne 0) { Write-Output "FAIL|iso"; exit 1 }\n` +
        `Write-Output "OK"\n`,
      "utf8",
    );
    const res = spawnSync(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", psFile],
      { encoding: "utf8", timeout: 60000 },
    );
    check(
      res.status === 0 && /OK/.test(String(res.stdout ?? "")),
      "PS: реальный Get-LockOwnerPid читает все форматы",
      String(res.stderr ?? res.error?.message ?? res.stdout ?? "").slice(0, 200),
    );
  } else {
    console.log("skip - PS: powershell.exe доступен только на Windows");
  }

  // ST-53.8: без timeout зависший WSL bash (bash.exe из System32) подвешивал
  // всю сюиту и параллельный прогон до лимита раннера. Проба — короткая.
  const bashProbe = spawnSync("bash", ["-c", "exit 0"], {
    encoding: "utf8",
    timeout: 30000,
  });
  if (bashProbe.status === 0) {
    const cases = tokens
      .map(([text, want]) => `check '${text}' '${want}'`)
      .join("\n");
    const shSource =
      `#!/usr/bin/env bash\nset -u\n${BASH_LOCK_PID_FUNCTION}\n` +
      `check() {\n  local got\n  got="$(parse_lock_pid "$1")"\n` +
      `  if [ "$got" != "$2" ]; then echo "FAIL|$1|$got"; exit 1; fi\n}\n` +
      `${cases}\ncheck 'not-a-lock' ''\ncheck '${ISO}' ''\necho OK\n`;
    // Через stdin: Git Bash на Windows может не видеть временные файлы Node.
    const res = spawnSync("bash", ["-s"], {
      input: shSource,
      encoding: "utf8",
      timeout: 60000,
    });
    check(
      res.status === 0 && /OK/.test(String(res.stdout ?? "")),
      "bash: реальный parse_lock_pid читает все форматы",
      String(res.stderr ?? res.error?.message ?? res.stdout ?? "").slice(0, 200),
    );

    const syntax = spawnSync("bash", ["-n", "-s"], {
      input: bashScript,
      encoding: "utf8",
      timeout: 60000,
    });
    check(
      syntax.status === 0,
      "bash: сгенерированная обёртка синтаксически валидна",
      String(syntax.stderr ?? syntax.error?.message ?? "").slice(0, 300),
    );
  } else {
    console.log("skip - bash недоступен в PATH");
  }
} finally {
  await fs.rm(home, { recursive: true, force: true }).catch(() => {});
}

// X-4.3: конкуренция за один lock-файл. На Windows read/unlock параллельных
// владельцев даёт транзиентный EPERM на open(); он не должен пробрасываться
// наружу из release()/withLockWait().
{
  const lockDir = path.join(home, "x-4-3-locks");
  await fs.mkdir(lockDir, { recursive: true });
  const manager = new LockManager(lockDir);

  const results = await Promise.allSettled(
    Array.from({ length: 64 }, (_, i) =>
      withLockWait(
        manager,
        "registry-p2-16-parallel",
        async () => {
          await new Promise((resolve) => setTimeout(resolve, i % 3));
          return i;
        },
        { timeoutMs: 15000, staleMs: 60000 },
      ),
    ),
  );
  const rejected = results.filter((r) => r.status === "rejected");
  check(
    rejected.length === 0 && results.filter((r) => r.status === "fulfilled").length === 64,
    "X-4.3: 64 параллельных withLockWait завершаются без EPERM",
    rejected.slice(0, 2).map((r) => String(r.reason)).join("; "),
  );
  check(
    (await manager.isLocked("registry-p2-16-parallel")) === false,
    "X-4.3: все lock-файлы освобождены после параллельных операций",
  );

  const token = await manager.acquire("release-race");
  const releases = await Promise.allSettled(
    Array.from({ length: 32 }, () => manager.release("release-race", token)),
  );
  check(
    releases.every((r) => r.status === "fulfilled") &&
      releases.some((r) => r.value === true) &&
      (await manager.isLocked("release-race")) === false,
    "X-4.3: 32 параллельных release с одним токеном не падают и снимают lock",
    releases.filter((r) => r.status === "rejected").map((r) => String(r.reason)).join("; "),
  );
  await fs.rm(home, { recursive: true, force: true }).catch(() => {});
}

console.log(`\nLock format: ${passed} passed, ${failed} failed.`);
if (failed > 0) process.exit(1);
