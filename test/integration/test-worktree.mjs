/**
 * W-1.3 / W-2.3: тесты одноразового git worktree (без Docker), очистки и
 * интеграции с обёртками. Запуск: node test-worktree.mjs (после npm run build).
 */
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-worktree-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const {
  isGitRepository,
  createRunWorktree,
  mergeRunWorktree,
  removeRunWorktree,
  cleanupStaleWorktrees,
  isTransientGitError,
  removeDirectoryWithRetry,
  RM_RETRY_DELAYS_MS,
  WORKTREE_ROOT_DIR,
  DEFAULT_STALE_AFTER_MS,
  linkRuntimeDependencies,
  listRepositoryWorktrees,
  parseWorktreePorcelain,
  CHECKPOINT_MARKER,
  createCheckpoint,
  autoCheckpoint,
  listCheckpoints,
  resetToCheckpoint,
  cleanupOldCheckpoints,
  parseCheckpointList,
} = await import("../../dist/core/worktree.js");
const { parseImportJson } = await import("../../dist/task-transfer.js");
const {
  writeWrapperCmd,
  ensureWrapper,
  WORKTREE_CREATE_FAILURE_REASON,
  worktreeCreateFailureReason,
} = await import("../../dist/core/ps-wrapper.js");
const { buildBashWrapperScript } = await import("../../dist/core/wrappers/bash.js");
const { main: worktreeMain } = await import("../../dist/core/worktree-run.js");
const { probeGit } = await import("../../dist/core/git-trigger.js");

const results = [];
function check(name, cond) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "OK  " : "FAIL"} ${name}`);
}

function git(cwd, args) {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    windowsHide: true,
  }).trim();
}

/**
 * git возвращает канонический путь: на macOS /var/... → /private/var/...,
 * на Windows короткое имя RUNNER~1 → полное имя. Сравниваем реальные пути,
 * иначе корректный worktree кажется «чужим» только в CI.
 */
function samePath(left, right) {
  const norm = (value) => {
    let resolved = path.resolve(value);
    try {
      resolved = fs.realpathSync.native(resolved);
    } catch {
      try {
        resolved = fs.realpathSync(resolved);
      } catch {
        // Путь мог быть уже удалён — сравниваем как есть.
      }
    }
    // Node может вернуть extended-length путь (\\?\C:\...), git — обычный.
    resolved = resolved.replace(/^\\\\\?\\/, "");
    return process.platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const a = norm(left);
  const b = norm(right);
  if (a === b) return true;
  // Windows CI: realpath может сохранить короткое имя RUNNER~1, а git вернуть
  // длинное runneradmin. Сравниваем через сам git — он канонизирует путь так же,
  // как `git worktree list --porcelain`, и одинаково для обоих аргументов.
  if (!fs.existsSync(left) || !fs.existsSync(right)) return false;
  try {
    const leftRoot = gitRootQuiet(left);
    const rightRoot = gitRootQuiet(right);
    return process.platform === "win32"
      ? leftRoot.toLowerCase() === rightRoot.toLowerCase()
      : leftRoot === rightRoot;
  } catch {
    return false;
  }
}

/**
 * Канонический корень репозитория по мнению git. На Windows ни path.resolve,
 * ни realpathSync не гарантируют совпадение с выводом git: короткое имя
 * RUNNER~1 и прямой слеш сохраняются по-разному. Сравниваем вывод git с выводом
 * git — это единственный надёжный способ на всех ОС.
 */
function gitRoot(cwd) {
  return git(cwd, ["rev-parse", "--show-toplevel"]);
}

/** То же, но без шума git в stderr: нужно только сравнение путей. */
function gitRootQuiet(cwd) {
  return execFileSync("git", ["-C", cwd, "rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    windowsHide: true,
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();
}

/** Пути всех зарегистрированных worktree из `git worktree list --porcelain`. */
function registeredWorktreePaths(cwd) {
  return git(cwd, ["worktree", "list", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.startsWith("worktree "))
    .map((line) => line.slice("worktree ".length).trim());
}

/** Создаёт настоящий git-репозиторий с одним коммитом. */
function makeRepo(name) {
  const dir = path.join(tempRoot, name);
  fs.mkdirSync(dir, { recursive: true });
  git(dir, ["init", "-q"]);
  git(dir, ["config", "user.email", "test@example.com"]);
  git(dir, ["config", "user.name", "Test"]);
  fs.writeFileSync(path.join(dir, "README.md"), `# ${name}\n`, "utf8");
  git(dir, ["add", "README.md"]);
  git(dir, ["commit", "-q", "-m", "init"]);
  return dir;
}

const repo = makeRepo("repo");
const notRepo = path.join(tempRoot, "plain");
fs.mkdirSync(notRepo, { recursive: true });
const worktreeRoot = path.join(tempRoot, "worktrees");
const helper = path.join(process.cwd(), "dist", "core", "worktree-run.js");

// 1. Определение репозитория.
{
  const root = await isGitRepository(repo);
  check("isGitRepository: настоящий репозиторий → корень", Boolean(root) && fs.existsSync(root));
  check("isGitRepository: обычный каталог → null", (await isGitRepository(notRepo)) === null);
  check("isGitRepository: пустой путь → null", (await isGitRepository("")) === null);
}

// 2. Создание worktree.
let first;
{
  const result = await createRunWorktree({
    repoDir: repo,
    taskName: "Ночная сборка / fan-out",
    rootDir: worktreeRoot,
  });
  first = result;
  check("createRunWorktree: успех", result.ok === true);
  if (result.ok) {
    const wt = result.worktree;
    check("worktree: каталог существует", fs.existsSync(wt.path));
    check("worktree: файл из базового коммита на месте", fs.existsSync(path.join(wt.path, "README.md")));
    check("worktree: репозиторий определён", gitRoot(wt.repoRoot) === gitRoot(repo));
    check("worktree: базовая ветка agent-steward/", wt.branch.startsWith("agent-steward/"));
    check("worktree: baseCommit — 40 hex", /^[0-9a-f]{40}$/.test(wt.baseCommit));
    check("worktree: уникальный путь вне репозитория", !wt.path.startsWith(repo));
    check("worktree: sidecar для очистки записан", fs.existsSync(`${wt.path}.json`));
    const sidecar = JSON.parse(fs.readFileSync(`${wt.path}.json`, "utf8"));
    check("worktree: sidecar содержит имя задачи", sidecar.taskName === "Ночная сборка / fan-out");
    // P1-A: smoke «создал → путь существует → записал файл внутрь worktree».
    const p1aSmoke = path.join(wt.path, "p1a-smoke.txt");
    fs.writeFileSync(p1aSmoke, "ok\n", "utf8");
    check("worktree: файл записывается внутрь созданного worktree", fs.existsSync(p1aSmoke));
    check(
      "worktree: ветка видна в git worktree list",
      git(repo, ["worktree", "list", "--porcelain"]).includes(wt.branch),
    );
  }
}

// QA-WORKTREE-DEPS: свежий изолированный worktree наследует node_modules/dist
// от базового чек-аута, чтобы quality gate не падал с TS2591/TS2307.
{
  const depsRepo = makeRepo("repo-deps");
  fs.mkdirSync(path.join(depsRepo, "node_modules"), { recursive: true });
  fs.mkdirSync(path.join(depsRepo, "dist"), { recursive: true });
  fs.writeFileSync(path.join(depsRepo, "node_modules", "marker.txt"), "deps\n", "utf8");
  fs.writeFileSync(path.join(depsRepo, "dist", "marker.txt"), "build\n", "utf8");
  const result = await createRunWorktree({
    repoDir: depsRepo,
    taskName: "QA OS-bound deps",
    rootDir: path.join(tempRoot, "worktrees-deps"),
  });
  check("QA-WORKTREE-DEPS: worktree создан", result.ok === true);
  if (result.ok) {
    const wt = result.worktree;
    check(
      "QA-WORKTREE-DEPS: обе зависимости линкованы из базового чек-аута",
      Array.isArray(wt.linkedDependencies) &&
        wt.linkedDependencies.includes("node_modules") &&
        wt.linkedDependencies.includes("dist"),
    );
    check(
      "QA-WORKTREE-DEPS: маркеры читаются через ссылки",
      fs.readFileSync(path.join(wt.path, "node_modules", "marker.txt"), "utf8") === "deps\n" &&
        fs.readFileSync(path.join(wt.path, "dist", "marker.txt"), "utf8") === "build\n",
    );
    const again = await linkRuntimeDependencies(depsRepo, wt.path);
    check("QA-WORKTREE-DEPS: повторная линковка идемпотентна", again.length === 0);
    const missing = await linkRuntimeDependencies(path.join(tempRoot, "missing-root"), wt.path);
    check("QA-WORKTREE-DEPS: отсутствующий source — fail-open", missing.length === 0);
  }
}

// 3. Уникальность пути и ветки у повторного запуска.
{
  const second = await createRunWorktree({
    repoDir: repo,
    taskName: "Ночная сборка / fan-out",
    rootDir: worktreeRoot,
  });
  check("повторный запуск: успех", second.ok === true);
  check(
    "повторный запуск: другой путь и ветка",
    second.ok && first.ok && second.worktree.path !== first.worktree.path &&
      second.worktree.branch !== first.worktree.branch,
  );
}

// 4. Fan-out: параллельные запуски не мешают друг другу (W-1.3, без Docker).
{
  const parallel = await Promise.all(
    ["fan-a", "fan-b", "fan-c"].map((taskName) =>
      createRunWorktree({ repoDir: repo, taskName, rootDir: worktreeRoot }),
    ),
  );
  check("fan-out: все три запуска успешны", parallel.every((item) => item.ok));
  for (const item of parallel) {
    if (!item.ok) console.error(`fan-out: ошибка создания worktree: ${item.error}`);
  }
  const paths = parallel.filter((item) => item.ok).map((item) => item.worktree.path);
  const branches = parallel.filter((item) => item.ok).map((item) => item.worktree.branch);
  check("fan-out: пути уникальны", new Set(paths).size === 3);
  check("fan-out: ветки уникальны", new Set(branches).size === 3);
  check("fan-out: у каждого своя рабочая копия", paths.every((item) => fs.existsSync(item)));
}

// 5. Fail-closed: не репозиторий и пустые параметры.
{
  const notGit = await createRunWorktree({
    repoDir: notRepo,
    taskName: "broken",
    rootDir: worktreeRoot,
  });
  check("не git-репозиторий: ok=false", notGit.ok === false);
  check("не git-репозиторий: понятная ошибка", notGit.ok === false && notGit.error.includes("git"));

  const noDir = await createRunWorktree({ repoDir: "", taskName: "x" });
  check("пустая рабочая директория: ok=false", noDir.ok === false);
  const noName = await createRunWorktree({ repoDir: repo, taskName: "  " });
  check("пустое имя задачи: ok=false", noName.ok === false);
}

// 5b. W-2: отсутствующий baseRef — fail-closed сразу, без трёх попыток.
{
  check(
    "W-2: отсутствующий baseRef не считается транзиентной ошибкой",
    isTransientGitError("fatal: invalid reference: refs/heads/no-such-ref-xyz") === false,
  );
  check(
    "W-2: гонка index.lock остаётся транзиентной",
    isTransientGitError(
      "error: cannot lock ref 'refs/heads/x': Unable to create '.git/index.lock': No such file or directory",
    ) === true,
  );

  const realSetTimeout = globalThis.setTimeout;
  const retryDelays = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 50 || ms === 100) retryDelays.push(ms);
    return realSetTimeout(fn, ms, ...args);
  };
  let bad;
  try {
    bad = await createRunWorktree({
      repoDir: repo,
      taskName: "missing-base-ref",
      rootDir: worktreeRoot,
      baseRef: "refs/heads/no-such-ref-xyz",
    });
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  check("W-2: несуществующий baseRef → ok=false", bad.ok === false);
  check(
    "W-2: ошибка содержит текст git worktree add",
    bad.ok === false && bad.error.includes("git worktree add"),
  );
  check(
    "W-2: нет повторных попыток и задержек 50/100 мс",
    retryDelays.length === 0,
    `задержки: ${retryDelays.join(", ")}`,
  );
}

// 6. CLI-помощник обёртки.
{
  const ok = spawnSync(
    process.execPath,
    [helper, "--repo", repo, "--task", "cli-task", "--root", worktreeRoot],
    { encoding: "utf8", windowsHide: true },
  );
  const output = (ok.stdout ?? "").trim();
  check("CLI: код 0", ok.status === 0);
  check("CLI: печатает только путь", output.length > 0 && !output.includes("\n"));
  check("CLI: путь существует", fs.existsSync(output));

  const json = spawnSync(
    process.execPath,
    [helper, "--repo", repo, "--task", "cli-json", "--root", worktreeRoot, "--json"],
    { encoding: "utf8", windowsHide: true },
  );
  let parsed = null;
  try {
    parsed = JSON.parse(json.stdout ?? "");
  } catch {
    parsed = null;
  }
  check("CLI --json: код 0 и структура", json.status === 0 && parsed?.path && parsed?.branch);

  const bad = spawnSync(
    process.execPath,
    [helper, "create", "--repo", notRepo, "--task", "cli-bad", "--root", worktreeRoot],
    { encoding: "utf8", windowsHide: true },
  );
  check("CLI: не репозиторий → код 1", bad.status === 1);
  check("CLI: ошибка в stderr", (bad.stderr ?? "").includes("[worktree]"));
  // PL-126: ошибка create должна давать понятную причину (без реального git worktree).
  check(
    "PL-126 CLI: create с явной подкомандой падает с кодом 1",
    bad.status === 1 && (bad.stderr ?? "").includes("PL-126"),
  );
  check(
    "PL-126 CLI: причина содержит имя задачи и репозиторий",
    (bad.stderr ?? "").includes("cli-bad") && (bad.stderr ?? "").includes(notRepo),
  );

  const missing = spawnSync(process.execPath, [helper, "--task", "x"], {
    encoding: "utf8",
    windowsHide: true,
  });
  check("CLI: нет --repo → код 1", missing.status === 1);

  const unknown = spawnSync(process.execPath, [helper, "--repo", repo, "--nope"], {
    encoding: "utf8",
    windowsHide: true,
  });
  check("CLI: неизвестный флаг → код 1", unknown.status === 1);

  // QA-PORT-12: в worktree dist/ — junction, import.meta.url указывает на
  // реальный путь, а argv[1] — на junction. Раньше main() не вызывался и helper
  // молча выходил с 0, теперь ошибка обязана дойти до stderr.
  const junction = spawnSync(process.execPath, [helper, "--repo", notRepo, "--task", "qa-port-12"], {
    encoding: "utf8",
    windowsHide: true,
  });
  check(
    "QA-PORT-12: helper запускается без --preserve-symlinks даже при junction dist/",
    junction.status === 1 && (junction.stderr ?? "").includes("[worktree]"),
  );
}

// 7. Windows-обёртка: worktree включается только по флагу.
{
  const common = [
    "wt-task",
    "wt task",
    path.join(tempRoot, "prompt.txt"),
    60,
    path.join(tempRoot, "lock"),
    repo,
    path.join(tempRoot, "run.log"),
  ];
  const recorder = path.join(tempRoot, "record-history.js");
  const withWt = await writeWrapperCmd(...common, recorder, undefined, undefined, undefined,
    undefined, undefined, undefined, undefined, undefined, undefined,
    "new", undefined, undefined, undefined, undefined, undefined, true, helper);
  const text = fs.readFileSync(withWt, "utf8");
  check("Windows .cmd: создаёт worktree", text.includes("AGENT_STEWARD_WORKTREE"));
  check("Windows .cmd: переходит в worktree", text.includes('cd /d "%AGENT_STEWARD_WORKTREE%"'));
  check("Windows .cmd: запоминает репозиторий", text.includes("AGENT_STEWARD_WORKTREE_REPO"));
  check(
    "PL-126 Windows .cmd: fail-closed с понятной причиной",
    text.includes("PL-126") && text.includes(WORKTREE_CREATE_FAILURE_REASON),
  );
  check("Windows .cmd: путь помощника", text.includes("worktree-run.js"));
  check(
    "Windows .cmd: очистка после прогона",
    text.includes('cleanup --path "%AGENT_STEWARD_WORKTREE%"'),
  );
  check(
    "Windows .cmd: исходный код возврата сохраняется",
    text.includes("AGENT_STEWARD_EXIT_CODE") && text.includes("exit /b %AGENT_STEWARD_EXIT_CODE%"),
  );
  check(
    "Windows .cmd: перед очисткой выходит из worktree",
    text.includes("set \"AGENT_STEWARD_EXIT_CODE=%errorlevel%\"") &&
      text.indexOf('cd /d "' + repo) < text.indexOf('cleanup --path "%AGENT_STEWARD_WORKTREE%"'),
  );

  // W-1: PowerShell-обёртка должна сама перейти в worktree. Иначе .cmd делает
  // cd, а Set-Location $Workdir возвращает процесс в основной репозиторий.
  const psText = fs.readFileSync(await ensureWrapper(), "utf8");
  check(
    "Windows PS: worktree подменяет Workdir",
    psText.includes(
      "if ($env:AGENT_STEWARD_WORKTREE) { $Workdir = $env:AGENT_STEWARD_WORKTREE }",
    ),
  );
  check(
    "ST-111.3: Windows PS и .cmd передают абсолютный путь worktree как каталог артефактов",
    psText.includes("ST-111.3: все артефакты") &&
      psText.includes("[agent-steward] ST-111.3") &&
      text.includes('set "AGENT_STEWARD_ARTIFACT_DIR=%AGENT_STEWARD_WORKTREE%"'),
  );
  check(
    "Windows PS: checkout-lock считается по checkoutLockRoot (worktree при изоляции, иначе исходный репозиторий; ST-143.7)",
    psText.includes("GetBytes($script:checkoutLockRoot)") &&
      psText.includes("$script:checkoutRoot = if ($env:AGENT_STEWARD_WORKTREE_REPO)"),
  );
  check(
    "Windows PS: quota-diff сохраняется в исходном репозитории",
    psText.includes("$quotaBase = $script:checkoutRoot"),
  );

  // PL-126: регрессии на первопричину зависания и на контракт вызова create.
  check(
    "PL-126 Windows .cmd: явная подкоманда create в контракте",
    text.includes(`node "${helper}" create --repo "${repo}" --task "wt task" > `),
  );
  check(
    "PL-126 Windows .cmd: нет for /f с 2>> внутри подстановки",
    !text.includes("for /f") && !text.includes("usebackq") && !text.includes("2>>"),
  );
  check(
    "PL-126 Windows .cmd: проверяется exit code создания",
    text.includes('set "WT_CREATE_CODE=%errorlevel%"') &&
      text.includes('if exist "%WT_RESULT%" set /p "AGENT_STEWARD_WORKTREE="< "%WT_RESULT%"') &&
      text.includes('if not "%WT_CREATE_CODE%"=="0" ('),
  );
  check(
    "PL-126 Windows .cmd: stderr помощника попадает в лог",
    text.includes('if exist "%WT_ERR%" type "%WT_ERR%"'),
  );
  check(
    "PL-126 Windows .cmd: причина пишется в историю через --skip",
    text.includes(
      `--skip "wt task" "${Buffer.from(worktreeCreateFailureReason("wt task"), "utf8").toString("base64")}"`,
    ),
  );
  const errorAt = text.indexOf("echo [agent-steward] ERROR: PL-126");
  const firstCleanupAt = text.indexOf('cleanup --path "%AGENT_STEWARD_WORKTREE%"');
  check(
    "PL-126 Windows .cmd: при ошибке create чистится созданный worktree",
    errorAt >= 0 && firstCleanupAt > errorAt && text.indexOf("exit /b 1", errorAt) > firstCleanupAt,
  );

  const withoutWt = await writeWrapperCmd(...common);
  const plain = fs.readFileSync(withoutWt, "utf8");
  check("Windows .cmd: без флага нет создания worktree", !plain.includes("AGENT_STEWARD_WORKTREE"));
}

// 8. POSIX-обёртка: флаг, fail-closed и контекст промпта.
{
  const enabled = buildBashWrapperScript({
    sanitizedName: "wt-task",
    taskName: "wt task",
    promptFile: "/tmp/prompt.txt",
    timeoutSeconds: 60,
    lockFile: "/tmp/lock",
    workdir: repo,
    logFile: "/tmp/run.log",
    sessionMode: "new",
    worktree: true,
    worktreeHelper: helper,
  });
  check("bash: WORKTREE_MODE=1", enabled.includes("WORKTREE_MODE=1"));
  check("bash: помощник указан", enabled.includes("worktree-run.js"));
  check("bash: fail-closed", enabled.includes("не удалось создать git worktree"));
  check("bash: экспорт пути", enabled.includes("export AGENT_STEWARD_WORKTREE"));
  check("bash: cd в worktree", enabled.includes('cd "$AGENT_STEWARD_WORKTREE"'));
  check("bash: контекст в промпте", enabled.includes("одноразовый git worktree: $AGENT_STEWARD_WORKTREE"));
  check(
    "ST-111.3: bash передаёт абсолютный путь worktree как каталог артефактов",
    enabled.includes('export AGENT_STEWARD_ARTIFACT_DIR="$AGENT_STEWARD_WORKTREE"') &&
      enabled.includes("ST-111.3: все артефакты") &&
      enabled.includes("по абсолютному пути $AGENT_STEWARD_WORKTREE")
  );
  check("bash: очистка после прогона", enabled.includes("cleanup_worktree()"));
  check(
    "bash: очистка вызывается из trap",
    enabled.includes("cleanup() { cleanup_worktree;") &&
      enabled.includes("trap cleanup EXIT INT TERM"),
  );
  check(
    "bash: очистка выходит из worktree",
    enabled.includes('cd "$REPO_DIR" 2>/dev/null || true') &&
      enabled.includes('cleanup --path "$AGENT_STEWARD_WORKTREE"'),
  );
  check(
    "bash: исходный репозиторий запоминается отдельно",
    enabled.includes('REPO_DIR="$WORKDIR"') &&
      enabled.includes('export AGENT_STEWARD_WORKTREE_REPO="$REPO_DIR"') &&
      enabled.includes('--repo "$REPO_DIR"'),
  );
  check(
    "bash: WORKDIR переключается на worktree",
    enabled.includes('WORKDIR="$AGENT_STEWARD_WORKTREE"'),
  );
  check(
    "bash: quota-diff пишется в исходный репозиторий, diff — из worktree",
    enabled.includes('QUOTA_DIFF="$REPO_DIR/reports/') &&
      enabled.includes('git -C "$WORKDIR" diff > "$QUOTA_DIFF"'),
  );

  const disabled = buildBashWrapperScript({
    sanitizedName: "wt-task",
    taskName: "wt task",
    promptFile: "/tmp/prompt.txt",
    timeoutSeconds: 60,
    lockFile: "/tmp/lock",
    workdir: repo,
    sessionMode: "new",
  });
  check("bash: WORKTREE_MODE=0 по умолчанию", disabled.includes("WORKTREE_MODE=0"));
  check("bash: без флага WORKTREE_MODE=0 и ветка не активируется", disabled.includes("WORKTREE_MODE=0") && !disabled.includes("WORKTREE_MODE=1"));
}

// 9. Импорт определения сохраняет флаг worktree.
{
  const { tasks, errors } = parseImportJson(
    JSON.stringify({
      tasks: [
        {
          name: "imported wt",
          schedule: "0 3 * * *",
          prompt: "do work",
          worktree: true,
        },
        {
          name: "imported plain",
          schedule: "0 4 * * *",
          prompt: "do work",
        },
      ],
    }),
  );
  check("import: без ошибок", errors.length === 0 && tasks.length === 2);
  check("import: worktree=true сохранён", tasks[0]?.worktree === true);
  check("import: worktree по умолчанию не задан", tasks[1]?.worktree === undefined);
}

// 10. Корень по умолчанию — вне репозитория, рядом с данными плагина.
{
  const insideRepo = WORKTREE_ROOT_DIR.startsWith(repo);
  check("WORKTREE_ROOT_DIR: вне рабочего репозитория", !insideRepo);
  check("WORKTREE_ROOT_DIR: внутри данных плагина", WORKTREE_ROOT_DIR.includes("worktrees"));
}

// 11. W-2.1: удаление worktree после прогона.
let disposable;
{
  const created = await createRunWorktree({
    repoDir: repo,
    taskName: "cleanup-me",
    rootDir: worktreeRoot,
  });
  disposable = created;
  check("cleanup: worktree создан", created.ok === true);
  if (created.ok) {
    const wt = created.worktree;
    const removed = await removeRunWorktree({ path: wt.path, rootDir: worktreeRoot });
    check("cleanup: удаление успешно", removed.ok === true);
    check("cleanup: каталог удалён", !fs.existsSync(wt.path));
    check("cleanup: sidecar удалён", !fs.existsSync(`${wt.path}.json`));
    check(
      "cleanup: запись исчезла из git worktree list",
      !registeredWorktreePaths(repo).some((registered) => samePath(registered, wt.path)),
    );
    check("cleanup: ветка удалена", git(repo, ["branch", "--list", wt.branch]).trim() === "");
    check("cleanup: повторный вызов идемпотентен", (await removeRunWorktree({ path: wt.path, rootDir: worktreeRoot })).ok === true);
  }
}

// 11b. QA-D316-24: пустой остаток event-driven прогона — нет registration и sidecar.
{
  const created = await createRunWorktree({
    repoDir: repo,
    taskName: "qa-probe-event-code",
    rootDir: worktreeRoot,
  });
  check("QA-D316-24: worktree для остатка создан", created.ok === true);
  if (created.ok) {
    const target = created.worktree.path;
    // Снимаем git-регистрацию, но оставляем пустой каталог без sidecar —
    // именно так выглядит остаток после event-driven запуска.
    git(repo, ["worktree", "remove", "--force", target]);
    fs.mkdirSync(target, { recursive: true });
    fs.rmSync(`${target}.json`, { force: true });
    check(
      "QA-D316-24: каталог есть, registration и sidecar отсутствуют",
      fs.existsSync(target) && !fs.existsSync(`${target}.json`) &&
        !registeredWorktreePaths(repo).some((registered) => samePath(registered, target)),
    );
    const removed = await removeRunWorktree({ path: target, repoRoot: repo, rootDir: worktreeRoot });
    check("QA-D316-24: пустой остаток удалён, ok=true", removed.ok === true && !fs.existsSync(target));
    const repeated = await removeRunWorktree({ path: target, repoRoot: repo, rootDir: worktreeRoot });
    check("QA-D316-24: повторный вызов идемпотентен, ok=true", repeated.ok === true);
  }
}

// 11c. QA-D316-24: retry при EPERM/EBUSY на Windows.
{
  const probe = path.join(tempRoot, "qa-d316-24-rm-retry");
  fs.mkdirSync(probe, { recursive: true });
  let attempts = 0;
  const retries = [];
  await removeDirectoryWithRetry(probe, {
    remove: (dir) => {
      attempts += 1;
      if (attempts === 1) throw Object.assign(new Error("EPERM"), { code: "EPERM" });
      fs.rmSync(dir, { recursive: true, force: true });
    },
    onRetry: (info) => retries.push(info),
  });
  check(
    "QA-D316-24 retry: EPERM на первой попытке, успех на второй",
    attempts === 2 && !fs.existsSync(probe),
  );
  check(
    "QA-D316-24 retry: первая задержка 100 мс при 100/200/400",
    retries.length === 1 && retries[0].delay === 100 &&
      RM_RETRY_DELAYS_MS.join(",") === "100,200,400",
  );

  let busyAttempts = 0;
  const busyDelays = [];
  let busyError = null;
  try {
    await removeDirectoryWithRetry(probe, {
      remove: () => {
        busyAttempts += 1;
        throw Object.assign(new Error("EBUSY"), { code: "EBUSY" });
      },
      onRetry: (info) => busyDelays.push(info.delay),
    });
  } catch (err) {
    busyError = err;
  }
  check(
    "QA-D316-24 retry: постоянный EBUSY → 4 попытки и ошибка наружу",
    busyAttempts === 4 && busyError?.code === "EBUSY" &&
      busyDelays.join(",") === "100,200,400",
  );
  fs.rmSync(probe, { recursive: true, force: true });
}

// 12. W-2.2: защита от удаления чужих каталогов и веток.
{
  const outside = path.join(tempRoot, "outside", "wt");
  fs.mkdirSync(outside, { recursive: true });
  const foreign = await removeRunWorktree({ path: outside, repoRoot: repo, rootDir: worktreeRoot });
  check("guard: путь вне корня не удаляется", foreign.ok === false && fs.existsSync(outside));

  const unowned = path.join(worktreeRoot, "not-ours");
  fs.mkdirSync(unowned, { recursive: true });
  const unownedResult = await removeRunWorktree({ path: unowned, repoRoot: repo, rootDir: worktreeRoot });
  check("guard: каталог без sidecar не удаляется", unownedResult.ok === false && fs.existsSync(unowned));

  const created = await createRunWorktree({ repoDir: repo, taskName: "wrong-branch", rootDir: worktreeRoot });
  check("guard: worktree для проверки ветки создан", created.ok === true);
  if (created.ok) {
    const wrong = await removeRunWorktree({
      path: created.worktree.path,
      branch: "main",
      rootDir: worktreeRoot,
    });
    check("guard: чужая ветка не удаляется", wrong.ok === false && fs.existsSync(created.worktree.path));
    check("guard: корректное удаление после отказа", (await removeRunWorktree({ path: created.worktree.path, rootDir: worktreeRoot })).ok === true);
  }

  const kept = await createRunWorktree({ repoDir: repo, taskName: "keep-branch", rootDir: worktreeRoot });
  check("guard: worktree с сохранением ветки создан", kept.ok === true);
  if (kept.ok) {
    const removed = await removeRunWorktree({
      path: kept.worktree.path,
      rootDir: worktreeRoot,
      deleteBranch: false,
    });
    check("guard: --keep-branch оставляет ветку", removed.ok === true && git(repo, ["branch", "--list", kept.worktree.branch]).trim() !== "");
    check(
      "guard: --keep-branch снимает регистрацию worktree",
      !git(repo, ["worktree", "list", "--porcelain"]).includes(kept.worktree.branch),
    );
    let branchDeleted = false;
    try {
      git(repo, ["branch", "-D", kept.worktree.branch]);
      branchDeleted = true;
    } catch (err) {
      console.error(`Не удалось удалить ветку ${kept.worktree.branch}: ${String(err)}`);
    }
    check("guard: ветка после --keep-branch удаляется вручную", branchDeleted);
  }
}

// 13. W-2.2: уборка остатков и защита от гонок.
{
  const staleRoot = path.join(tempRoot, "stale-worktrees");
  const old = await createRunWorktree({ repoDir: repo, taskName: "stale-old", rootDir: staleRoot });
  const fresh = await createRunWorktree({ repoDir: repo, taskName: "stale-fresh", rootDir: staleRoot });
  check("stale: оба worktree созданы", old.ok === true && fresh.ok === true);

  if (old.ok) {
    const sidecarPath = `${old.worktree.path}.json`;
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    sidecar.createdAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2), "utf8");
  }

  const ghost = path.join(staleRoot, "ghost");
  fs.writeFileSync(
    path.join(staleRoot, "ghost.json"),
    JSON.stringify({
      path: ghost,
      branch: "agent-steward/ghost",
      repoRoot: repo,
      createdAt: new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString(),
    }),
    "utf8",
  );
  fs.mkdirSync(path.join(staleRoot, "unknown"), { recursive: true });

  const summary = await cleanupStaleWorktrees({ rootDir: staleRoot });
  check("stale: старый worktree удалён", old.ok && summary.removed.includes(old.worktree.path));
  check("stale: свежий worktree не тронут", fresh.ok && summary.skipped.includes(fresh.worktree.path));
  check("stale: fresh-каталог на месте", fresh.ok && fs.existsSync(fresh.worktree.path));
  check("stale: sidecar без копии убран", summary.pruned.includes(ghost) && !fs.existsSync(path.join(staleRoot, "ghost.json")));
  check("stale: чужой каталог не удалён", fs.existsSync(path.join(staleRoot, "unknown")));
  check("stale: без ошибок", summary.errors.length === 0);

  const lockedCandidate = await createRunWorktree({ repoDir: repo, taskName: "locked-old", rootDir: staleRoot });
  if (lockedCandidate.ok) {
    const sidecarPath = `${lockedCandidate.worktree.path}.json`;
    const sidecar = JSON.parse(fs.readFileSync(sidecarPath, "utf8"));
    sidecar.createdAt = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2), "utf8");
  }
  const lockPath = path.join(staleRoot, ".cleanup-lock");
  fs.mkdirSync(lockPath, { recursive: true });
  const lockedSummary = await cleanupStaleWorktrees({ rootDir: staleRoot });
  check("stale: параллельная уборка уступает lock", lockedSummary.locked === true && lockedSummary.removed.length === 0);
  check("stale: кандидат жив, пока lock свежий", lockedCandidate.ok === true && fs.existsSync(lockedCandidate.worktree.path));

  const staleLockTime = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(lockPath, staleLockTime, staleLockTime);
  const recovered = await cleanupStaleWorktrees({ rootDir: staleRoot });
  check("stale: осиротевший lock перехватывается", recovered.locked === false);
  check("stale: кандидат удалён после снятия lock", lockedCandidate.ok && recovered.removed.includes(lockedCandidate.worktree.path));

  const cliCandidate = await createRunWorktree({ repoDir: repo, taskName: "cli-cleanup", rootDir: staleRoot });
  const cliCode = await worktreeMain([
    "cleanup", "--stale", "--root", staleRoot, "--max-age-hours", "0", "--json",
  ]);
  check("CLI cleanup --stale: код 0", cliCode === 0);
  check("CLI cleanup --stale: worktree удалён", cliCandidate.ok && !fs.existsSync(cliCandidate.worktree.path));
}

// 14. CLI очистки: успех и защитные ошибки.
{
  const created = await createRunWorktree({ repoDir: repo, taskName: "cli-path", rootDir: worktreeRoot });
  check("CLI cleanup: worktree создан", created.ok === true);
  if (created.ok) {
    const code = await worktreeMain([
      "cleanup", "--path", created.worktree.path, "--repo", repo, "--root", worktreeRoot, "--json",
    ]);
    check("CLI cleanup --path: код 0", code === 0);
    check("CLI cleanup --path: каталог удалён", !fs.existsSync(created.worktree.path));
  }

  check("CLI cleanup: нет --path → код 1", (await worktreeMain(["cleanup"])) === 1);
  check(
    "CLI cleanup: --stale и --path несовместимы",
    (await worktreeMain(["cleanup", "--stale", "--path", path.join(worktreeRoot, "x")])) === 1,
  );

  const outside = path.join(tempRoot, "outside", "wt");
  check(
    "CLI cleanup: путь вне корня → код 1",
    (await worktreeMain([
      "cleanup", "--path", outside, "--repo", repo, "--root", worktreeRoot,
    ])) === 1,
  );
}

// 15. W-1.2: служебные git-вызовы не наследуют пользовательские хуки.
{
  const hookRepo = makeRepo("hook-repo");
  const hooksDir = path.join(tempRoot, "bad-hooks");
  fs.mkdirSync(hooksDir, { recursive: true });
  fs.writeFileSync(
    path.join(hooksDir, "post-checkout"),
    "#!/bin/sh\necho BAD-HOOK-RAN >&2\nexit 1\n",
    { mode: 0o755 },
  );
  git(hookRepo, ["config", "core.hooksPath", hooksDir]);
  check(
    "W-1: падающий post-checkout-хук настроен",
    git(hookRepo, ["config", "--get", "core.hooksPath"]) === hooksDir,
  );

  const isolated = await createRunWorktree({
    repoDir: hookRepo,
    taskName: "hook-isolation",
    rootDir: worktreeRoot,
  });
  check(
    "W-1: createRunWorktree игнорирует пользовательский хук",
    isolated.ok === true && !("error" in isolated && isolated.error.includes("BAD-HOOK-RAN")),
  );

  const probe = await probeGit(hookRepo);
  check(
    "W-1: probeGit игнорирует пользовательский хук",
    Boolean(probe) && probe.head === git(hookRepo, ["rev-parse", "HEAD"]),
  );
}

// 16. ST-65.19: структурированный список всех git-worktree репозитория.
{
  const parsed = parseWorktreePorcelain(
    [
      "worktree C:/repo",
      "HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      "branch refs/heads/main",
      "",
      "worktree C:/wt-dev",
      "HEAD bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      "branch refs/heads/dev",
      "locked",
      "",
      "worktree C:/bare",
      "HEAD cccccccccccccccccccccccccccccccccccccccc",
      "bare",
      "",
    ].join("\n"),
  );
  check("ST-65.19: parseWorktreePorcelain — 3 записи", parsed.length === 3);
  check(
    "ST-65.19: parseWorktreePorcelain — refs/heads/ сокращён",
    parsed[0]?.branch === "main" && parsed[1]?.branch === "dev",
  );
  check("ST-65.19: parseWorktreePorcelain — locked/bare разобраны", parsed[1]?.locked === true && parsed[2]?.bare === true);
  check("ST-65.19: parseWorktreePorcelain — detached по умолчанию false", parsed[0]?.detached === false);

  const listed = await listRepositoryWorktrees(repo);
  check("ST-65.19: listRepositoryWorktrees — ok", listed.ok === true);
  if (listed.ok) {
    check(
      "ST-65.19: список видит основной репозиторий",
      listed.worktrees.some((item) => samePath(item.path, repo)),
    );
    check(
      "ST-65.19: список видит созданный ранее worktree",
      Boolean(first?.ok) && listed.worktrees.some((item) => samePath(item.path, first.worktree.path)),
    );
    check("ST-65.19: repoRoot определён", gitRoot(listed.repoRoot) === gitRoot(repo));
  }

  const outside = await listRepositoryWorktrees(notRepo);
  check(
    "ST-65.19: не-репозиторий → структурированная ошибка",
    outside.ok === false && outside.error.includes("не является git-репозиторием"),
  );
  check(
    "ST-65.19: пустой путь → структурированная ошибка",
    (await listRepositoryWorktrees("")).ok === false,
  );

  check("ST-65.19: CLI list --repo → exit 0", (await worktreeMain(["list", "--repo", repo, "--json"])) === 0);
  check("ST-65.19: CLI list без --repo → exit 1", (await worktreeMain(["list"])) === 1);
  check(
    "ST-65.19: CLI list не-репозиторий → exit 1",
    (await worktreeMain(["list", "--repo", notRepo, "--json"])) === 1,
  );
}

// 17. ST-143.8: opt-in merge-back ветки worktree в базовую ветку.
{
  const mergeRepo = makeRepo("repo-merge1438");
  const mergeRoot = path.join(tempRoot, "worktrees-merge1438");
  const commitIn = (cwd, file, content, message) => {
    fs.writeFileSync(path.join(cwd, file), content, "utf8");
    git(cwd, ["add", file]);
    git(cwd, ["commit", "-q", "-m", message]);
  };

  // Happy path: ff-only merge, worktree удаляется вызывающим.
  const happy = await createRunWorktree({ repoDir: mergeRepo, taskName: "mergeprobe", rootDir: mergeRoot });
  check("ST-143.8: worktree для merge создан", happy.ok === true);
  if (happy.ok) {
    const wt = happy.worktree;
    commitIn(wt.path, "merged-file.txt", "merged by ST-143.8\n", "feature");
    const mr = await mergeRunWorktree({ path: wt.path, repoRoot: mergeRepo });
    check("ST-143.8: mergeRunWorktree ok и merged", mr.ok === true && mr.merged === true, mr);
    check(
      "ST-143.8: файл появился в базовом репозитории",
      fs.existsSync(path.join(mergeRepo, "merged-file.txt")),
    );
    check(
      "ST-143.8: removeRunWorktree после merge убирает каталог",
      (await removeRunWorktree({ path: wt.path, rootDir: mergeRoot })).ok === true && !fs.existsSync(wt.path),
    );
  }

  // Empty: нет коммитов впереди базы — no-op успех.
  const empty = await createRunWorktree({ repoDir: mergeRepo, taskName: "emptyprobe", rootDir: mergeRoot });
  check("ST-143.8: пустой worktree создан", empty.ok === true);
  if (empty.ok) {
    const mr = await mergeRunWorktree({ path: empty.worktree.path, repoRoot: mergeRepo });
    check(
      "ST-143.8: пустая ветка → merged:false reason empty",
      mr.ok === true && mr.merged === false && mr.reason === "empty",
      mr,
    );
    await removeRunWorktree({ path: empty.worktree.path, rootDir: mergeRoot });
  }

  // Dirty base: незакоммиченная правка в базе — отказ, worktree и ветка сохранены.
  const dirty = await createRunWorktree({ repoDir: mergeRepo, taskName: "dirtyprobe", rootDir: mergeRoot });
  check("ST-143.8: dirty-probe worktree создан", dirty.ok === true);
  if (dirty.ok) {
    const wt = dirty.worktree;
    commitIn(wt.path, "dirty-file.txt", "x\n", "feature dirty");
    fs.writeFileSync(path.join(mergeRepo, "README.md"), "uncommitted base change\n", "utf8");
    const mr = await mergeRunWorktree({ path: wt.path, repoRoot: mergeRepo });
    check("ST-143.8: грязная база → отказ", mr.ok === false, mr);
    check("ST-143.8: при dirty-отказе worktree сохранён", fs.existsSync(wt.path));
    git(mergeRepo, ["checkout", "--", "README.md"]);
    await removeRunWorktree({ path: wt.path, rootDir: mergeRoot });
  }

  // Conflict: база и worktree diverged по одному файлу — отказ, всё сохранено.
  const conflict = await createRunWorktree({ repoDir: mergeRepo, taskName: "conflictprobe", rootDir: mergeRoot });
  check("ST-143.8: conflict-probe worktree создан", conflict.ok === true);
  if (conflict.ok) {
    const wt = conflict.worktree;
    commitIn(wt.path, "README.md", "worktree version\n", "conflicting feature");
    commitIn(mergeRepo, "README.md", "base version\n", "conflicting base");
    const mr = await mergeRunWorktree({ path: wt.path, repoRoot: mergeRepo });
    check("ST-143.8: конфликт → отказ", mr.ok === false, mr);
    check("ST-143.8: при конфликте worktree сохранён", fs.existsSync(wt.path));
    check(
      "ST-143.8: при конфликте ветка сохранена",
      git(mergeRepo, ["branch", "--list", wt.branch]).includes(wt.branch),
    );
    check(
      "ST-143.8: при конфликте базовая версия не тронута",
      fs.readFileSync(path.join(mergeRepo, "README.md"), "utf8").trim() === "base version",
    );
    await removeRunWorktree({ path: wt.path, rootDir: mergeRoot });
  }
}

// QW-3/RF-1.3: git-checkpoint для запусков без worktree.
{
  const cpRepo = makeRepo("checkpoint-repo");
  const cleanAttempt = await createCheckpoint({ repoDir: cpRepo, taskName: "clean" });
  check(
    "QW-3: createCheckpoint на чистом дереве возвращает clean",
    cleanAttempt.ok === false && cleanAttempt.reason === "clean",
  );
  fs.writeFileSync(path.join(cpRepo, "README.md"), "# checkpoint change\n", "utf8");
  const firstCp = await createCheckpoint({ repoDir: cpRepo, taskName: "ночная сборка", runId: "run-42" });
  check(
    "QW-3: createCheckpoint создаёт снимок с маркером и не меняет рабочее дерево",
    firstCp.ok === true &&
      firstCp.checkpoint.message.includes(CHECKPOINT_MARKER) &&
      firstCp.checkpoint.message.includes("run-42") &&
      fs.readFileSync(path.join(cpRepo, "README.md"), "utf8").includes("checkpoint change"),
  );
  const listed = await listCheckpoints(cpRepo);
  check(
    "QW-3: listCheckpoints видит сохранённый checkpoint",
    firstCp.ok === true && listed.some((item) => item.id === firstCp.checkpoint.id),
  );
  check(
    "QW-3: parseCheckpointList отбрасывает обычные stash-записи",
    parseCheckpointList(
      `stash@{0}\tabc123\t1700000000\tOn main: ${CHECKPOINT_MARKER} test\nstash@{1}\tdef456\t1699999999\tOn main: manual`,
    ).length === 1,
  );
  const disabled = await autoCheckpoint({ repoDir: cpRepo, enabled: false });
  check("QW-3: autoCheckpoint уважает enabled=false", disabled.ok === false && disabled.reason === "disabled");
  fs.writeFileSync(path.join(cpRepo, "README.md"), "# after checkpoint\n", "utf8");
  if (firstCp.ok) {
    const reset = await resetToCheckpoint(cpRepo, firstCp.checkpoint.id);
    check(
      "QW-3: resetToCheckpoint восстанавливает содержимое снимка",
      reset.ok === true && fs.readFileSync(path.join(cpRepo, "README.md"), "utf8").trim() === "# checkpoint change",
    );
  }
  fs.writeFileSync(path.join(cpRepo, "README.md"), "# second change\n", "utf8");
  const secondCp = await autoCheckpoint({ repoDir: cpRepo, taskName: "auto", label: "second" });
  check("QW-3: autoCheckpoint создаёт снимок в основном дереве", secondCp.ok === true);
  const cleaned = await cleanupOldCheckpoints({ repoDir: cpRepo, keep: 1 });
  const remaining = await listCheckpoints(cpRepo);
  check(
    "QW-3: cleanupOldCheckpoints удаляет старые checkpoint, сохраняя keep",
    cleaned.ok === true && cleaned.removed.length >= 1 && remaining.length === 1,
  );
  const nonRepoCheckpoint = await createCheckpoint({ repoDir: notRepo, taskName: "x" });
  check(
    "QW-3: createCheckpoint вне git-репозитория возвращает not-a-git-repo",
    nonRepoCheckpoint.ok === false && nonRepoCheckpoint.reason === "not-a-git-repo",
  );
}

const failed = results.filter((entry) => !entry.ok);
console.log(`\nWorktree: ${results.length - failed.length}/${results.length} проверок пройдено.`);
if (failed.length > 0) {
  // Имена падающих проверок должны попадать в хвост лога CI (annotations
  // показывают только последние строки, а не весь вывод теста).
  console.error(`Не прошли проверки: ${failed.map((entry) => entry.name).join("; ")}`);
  process.exitCode = 1;
} else {
  // Не оставляем за собой временные репозитории и worktree.
  try {
    fs.rmSync(tempRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Windows может держать дескрипторы недолго — каталог в temp безопасен.
  }
}
