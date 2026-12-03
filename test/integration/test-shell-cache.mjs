// Деталь 4.8 / ST-85.2: TTL-кэш read-only shell-команд (ST-85.2).
// Запуск: node test-shell-cache.mjs (после npm run build).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let passed = 0;
let failed = 0;
const check = (message, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`OK   ${message}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${message}: ${error?.message ?? error}`);
  }
};
const checkAsync = async (message, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`OK   ${message}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${message}: ${error?.message ?? error}`);
  }
};
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const cache = await import("../../dist/core/shell-cache.js");
const integrity = await import("../../dist/core/gate-integrity.js");
const {
  DEFAULT_TTL_MS,
  MAX_ENTRIES,
  cachedShellResult,
  cachedShellResultAsync,
  clearShellCache,
  shellCacheKey,
  shellCacheStats,
} = cache;

const baseInput = (overrides = {}) => ({
  command: "git",
  args: ["remote", "-v"],
  cwd: process.cwd(),
  env: { PATH: "/usr/bin", FOO: "bar", IGNORED: "one" },
  ...overrides,
});
const envBaseline = process.env.AGENT_STEWARD_SHELL_CACHE;
const tempRoot = mkdtempSync(join(tmpdir(), "st85.2-shell-cache-"));

try {
  check("ST-85.2: константы кэша задают TTL в секундах и предел записей", () => {
    assert.equal(DEFAULT_TTL_MS, 3000);
    assert.equal(MAX_ENTRIES, 512);
  });

  check("ST-85.2: ключ стабилен и чувствителен к команде/cwd/env", () => {
    const input = baseInput();
    assert.equal(shellCacheKey(input), shellCacheKey(baseInput()));
    assert.notEqual(shellCacheKey(input), shellCacheKey(baseInput({ command: "git config" })));
    assert.notEqual(shellCacheKey(input), shellCacheKey(baseInput({ cwd: join(tempRoot, "other") })));
    assert.notEqual(shellCacheKey(input), shellCacheKey(baseInput({ env: { ...input.env, FOO: "baz" } })));
    assert.match(shellCacheKey(input), /^[a-f0-9]{64}$/);
  });

  check("ST-85.2: envKeys ограничивает набор env в ключе", () => {
    const left = baseInput({ env: { FOO: "bar", OTHER: "1" }, envKeys: ["FOO"] });
    const right = baseInput({ env: { FOO: "bar", OTHER: "2" }, envKeys: ["FOO"] });
    assert.equal(shellCacheKey(left), shellCacheKey(right));
    assert.notEqual(shellCacheKey(left), shellCacheKey(baseInput({ env: { FOO: "changed", OTHER: "1" }, envKeys: ["FOO"] })));
  });

  check("ST-85.2: попадание и промах учитываются в статистике", () => {
    clearShellCache();
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    const before = shellCacheStats();
    let loads = 0;
    const load = () => {
      loads += 1;
      return `value-${loads}`;
    };
    const input = baseInput();
    assert.equal(cachedShellResult(input, load), "value-1");
    assert.equal(cachedShellResult(input, load), "value-1");
    assert.equal(loads, 1);
    const after = shellCacheStats();
    assert.equal(after.hits - before.hits, 1);
    assert.equal(after.misses - before.misses, 1);
  });

  await checkAsync("ST-85.2: TTL истекает и выдаёт свежий результат", async () => {
    clearShellCache();
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    let loads = 0;
    const load = () => `value-${++loads}`;
    const input = baseInput({ args: ["config", "--get", "remote.origin.url"] });
    assert.equal(cachedShellResult(input, load, { ttlMs: 20 }), "value-1");
    assert.equal(cachedShellResult(input, load, { ttlMs: 20 }), "value-1");
    await delay(40);
    assert.equal(cachedShellResult(input, load, { ttlMs: 20 }), "value-2");
    assert.equal(loads, 2);
  });

  check("ST-85.2: разные cwd/env/команды не делят запись", () => {
    clearShellCache();
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    let loads = 0;
    const load = () => ++loads;
    const input = baseInput({ args: ["rev-parse", "--show-toplevel"] });
    assert.equal(cachedShellResult(input, load), 1);
    assert.equal(cachedShellResult(input, load), 1);
    assert.equal(cachedShellResult(baseInput({ ...input, cwd: join(tempRoot, "another") }), load), 2);
    assert.equal(cachedShellResult(baseInput({ ...input, env: { ...input.env, FOO: "new" } }), load), 3);
    assert.equal(cachedShellResult(baseInput({ ...input, command: "where" }), load), 4);
    assert.equal(loads, 4);
  });

  check("ST-85.2: изменение отслеживаемого файла инвалидирует запись", () => {
    const watched = join(tempRoot, "watched.lock");
    writeFileSync(watched, "first");
    clearShellCache();
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    const input = baseInput({ args: ["status", "--short"], watchPaths: [watched] });
    let loads = 0;
    const load = () => ++loads;
    assert.equal(cachedShellResult(input, load), 1);
    assert.equal(cachedShellResult(input, load), 1);
    const future = new Date(Date.now() + 5000);
    utimesSync(watched, future, future);
    assert.notEqual(shellCacheKey(input), shellCacheKey(baseInput({ args: ["status", "--short"], watchPaths: [] })));
    const afterTouch = shellCacheStats();
    assert.equal(cachedShellResult(input, load), 2);
    assert.equal(loads, 2);
    assert.equal(shellCacheStats().hits - afterTouch.hits, 0);
  });

  check("ST-85.2: env AGENT_STEWARD_SHELL_CACHE=0 и enabled:false отключают кэш", () => {
    clearShellCache();
    const before = shellCacheStats();
    let loads = 0;
    const load = () => ++loads;
    const input = baseInput({ args: ["branch", "--show-current"] });
    process.env.AGENT_STEWARD_SHELL_CACHE = "0";
    assert.equal(cachedShellResult(input, load), 1);
    assert.equal(cachedShellResult(input, load), 2);
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    assert.equal(cachedShellResult(input, load, { enabled: false }), 3);
    assert.equal(cachedShellResult(input, load, { enabled: false }), 4);
    assert.equal(loads, 4);
    const after = shellCacheStats();
    assert.equal(after.hits, before.hits);
    assert.equal(after.misses, before.misses);
    assert.equal(after.size, 0);
  });

  check("ST-85.2: clearShellCache очищает записи", () => {
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    const input = baseInput({ args: ["log", "-1"] });
    let loads = 0;
    const load = () => ++loads;
    cachedShellResult(input, load);
    assert.ok(shellCacheStats().size >= 1);
    clearShellCache();
    assert.equal(shellCacheStats().size, 0);
    assert.equal(cachedShellResult(input, load), 2);
    clearShellCache();
  });

  await checkAsync("ST-85.2: асинхронные вызовы с одним ключом объединяются", async () => {
    clearShellCache();
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    let loads = 0;
    let resolveLoad;
    const load = () => {
      loads += 1;
      return new Promise((resolve) => {
        resolveLoad = resolve;
      });
    };
    const input = baseInput({ args: ["describe", "--always"] });
    const first = cachedShellResultAsync(input, load);
    const second = cachedShellResultAsync(input, load);
    await delay(5);
    assert.equal(loads, 1);
    resolveLoad("shared");
    assert.equal(await first, "shared");
    assert.equal(await second, "shared");
    assert.equal(await cachedShellResultAsync(input, load), "shared");
    assert.equal(loads, 1);
  });

  await checkAsync("ST-85.2: асинхронный промах с истёкшим TTL перезагружается", async () => {
    clearShellCache();
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    let loads = 0;
    const load = async () => `async-${++loads}`;
    const input = baseInput({ args: ["rev-list", "--count", "HEAD"] });
    assert.equal(await cachedShellResultAsync(input, load, { ttlMs: 20 }), "async-1");
    assert.equal(await cachedShellResultAsync(input, load, { ttlMs: 20 }), "async-1");
    await delay(40);
    assert.equal(await cachedShellResultAsync(input, load, { ttlMs: 20 }), "async-2");
    assert.equal(loads, 2);
    clearShellCache();
  });

  check("ST-85.2: git status не кэшируется и видит правку рабочего дерева (ST-114.2)", () => {
    const repo = join(tempRoot, "repo");
    mkdirSync(repo);
    const git = (...args) =>
      execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        windowsHide: true,
        stdio: ["ignore", "pipe", "ignore"],
      });
    mkdirSync(join(repo, "src"));
    git("init");
    git("config", "user.email", "st85.2@example.invalid");
    git("config", "user.name", "ST-85.2 test");
    writeFileSync(join(repo, "src", "tracked.txt"), "one\n");
    git("add", "src/tracked.txt");
    git("commit", "-m", "init");
    clearShellCache();
    delete process.env.AGENT_STEWARD_SHELL_CACHE;
    const before = integrity.readWorktreeState(repo);
    assert.ok(before);
    assert.equal(before.status, "");
    writeFileSync(join(repo, "src", "tracked.txt"), "two\n");
    const after = integrity.readWorktreeState(repo);
    assert.ok(after);
    assert.match(after.status, /tracked\.txt/);
  });

  check("ST-85.2: кэш интегрирован в read-only вызовы ядра", () => {
    const read = (p) => readFileSync(p, "utf8");
    const workspaces = read(join(process.cwd(), "src/workspaces.ts"));
    const integrity = read(join(process.cwd(), "src/core/gate-integrity.ts"));
    const runner = read(join(process.cwd(), "src/core/runner.ts"));
    assert.match(workspaces, /cachedShellResult\(/);
    assert.match(integrity, /cachedShellResult\(/);
    assert.match(runner, /cachedShellResult\(/);
  });
} finally {
  if (envBaseline === undefined) delete process.env.AGENT_STEWARD_SHELL_CACHE;
  else process.env.AGENT_STEWARD_SHELL_CACHE = envBaseline;
  clearShellCache();
  rmSync(tempRoot, { recursive: true, force: true });
}

console.log(`ST-85.2 shell cache: ${passed} passed, ${failed} failed`);
if (failed > 0) process.exitCode = 1;
