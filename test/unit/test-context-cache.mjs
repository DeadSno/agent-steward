/**
 * ST-129.17: юнит-тесты детерминированного кэша контекста.
 * Запуск: node test/unit/test-context-cache.mjs (после npm run build).
 */
import assert from "node:assert/strict";

const cache = await import("../../dist/core/context-cache.js");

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

check("константы кэша имеют ожидаемые значения", () => {
  assert.equal(cache.DEFAULT_CONTEXT_CACHE_TTL_MS, 600000);
  assert.equal(cache.DEFAULT_CONTEXT_CACHE_MAX_ENTRIES, 64);
});

check("один и тот же контекст даёт одинаковый contentHash и hit", () => {
  cache.resetContextCache();
  const input = {
    kind: "triage",
    system: "SYSTEM",
    tools: ["read", "grep"],
    task: "classify",
    payload: { task: "nightly", status: "error" },
  };
  const first = cache.getPreparedContext(input, { now: 1000 });
  const second = cache.getPreparedContext(input, { now: 2000 });
  assert.equal(first.hit, false);
  assert.equal(second.hit, true);
  assert.equal(first.contentHash, second.contentHash);
  assert.match(first.contentHash, /^[0-9a-f]{24}$/);
  assert.equal(cache.getContextCacheStats().hits, 1);
  assert.equal(cache.getContextCacheStats().misses, 1);
});

check("порядок инструментов и файлов не влияет на хэш", () => {
  cache.resetContextCache();
  const a = cache.getPreparedContext(
    { kind: "read", tools: ["grep", "read"], files: { "b.ts": "B", "a.ts": "A" }, task: "x" },
    { now: 1 },
  );
  const b = cache.getPreparedContext(
    { kind: "read", tools: ["read", "grep"], files: { "a.ts": "A", "b.ts": "B" }, task: "x" },
    { now: 2 },
  );
  assert.equal(a.contentHash, b.contentHash);
  assert.equal(b.hit, true);
});

check("TTL истекает и вызывает miss", () => {
  cache.resetContextCache();
  const input = { kind: "summary", system: "S", task: "T" };
  cache.getPreparedContext(input, { ttlMs: 100, now: 1000 });
  const expired = cache.getPreparedContext(input, { ttlMs: 100, now: 1101 });
  assert.equal(expired.hit, false);
  assert.equal(cache.getContextCacheStats().misses, 2);
});

check("изменение содержимого файла меняет хэш (инвалидация по файлам)", () => {
  cache.resetContextCache();
  const first = cache.getPreparedContext({ kind: "read", files: { "a.ts": "old" } }, { now: 1 });
  const changed = cache.getPreparedContext({ kind: "read", files: { "a.ts": "new" } }, { now: 2 });
  assert.notEqual(first.contentHash, changed.contentHash);
  assert.equal(changed.hit, false);
  assert.notEqual(first.packet.fileHashes["a.ts"], changed.packet.fileHashes["a.ts"]);
});

check("явная инвалидация по пути удаляет запись", () => {
  cache.resetContextCache();
  cache.getPreparedContext({ kind: "read", files: { "a.ts": "A" } }, { now: 1 });
  cache.getPreparedContext({ kind: "read", files: { "b.ts": "B" } }, { now: 2 });
  const removed = cache.invalidateContextCache(["a.ts"]);
  assert.equal(removed, 1);
  assert.equal(cache.getContextCacheStats().size, 1);
});

check("инвалидация без путей очищает кэш", () => {
  cache.resetContextCache();
  cache.getPreparedContext({ kind: "read", task: "1" }, { now: 1 });
  cache.getPreparedContext({ kind: "read", task: "2" }, { now: 2 });
  assert.equal(cache.invalidateContextCache(), 2);
  assert.equal(cache.getContextCacheStats().size, 0);
});

check("превышение maxEntries вызывает eviction", () => {
  cache.resetContextCache();
  for (let i = 0; i < 5; i++) cache.getPreparedContext({ kind: "read", task: `task-${i}` }, { now: i + 1, maxEntries: 2 });
  const stats = cache.getContextCacheStats();
  assert.equal(stats.size, 2);
  assert.equal(stats.evictions, 3);
});

check("в пакете нет секретов из файлов и payload", () => {
  cache.resetContextCache();
  const prepared = cache.getPreparedContext(
    {
      kind: "triage",
      files: { "secret.txt": "API_KEY=super-secret-value" },
      payload: { password: "plain-text-password" },
    },
    { now: 1 },
  );
  const serialized = JSON.stringify(prepared.packet);
  assert.equal(serialized.includes("super-secret-value"), false);
  assert.equal(serialized.includes("plain-text-password"), false);
  assert.match(prepared.packet.fileHashes["secret.txt"], /^[0-9a-f]{64}$/);
  assert.match(prepared.packet.payloadHash, /^[0-9a-f]{64}$/);
});

check("stats и hitRate считаются, reset обнуляет", () => {
  cache.resetContextCache();
  const input = { kind: "summary", task: "same" };
  cache.getPreparedContext(input, { now: 1 });
  cache.getPreparedContext(input, { now: 2 });
  assert.equal(cache.contextCacheHitRate(), 0.5);
  cache.resetContextCache();
  const stats = cache.getContextCacheStats();
  assert.equal(stats.hits, 0);
  assert.equal(stats.misses, 0);
  assert.equal(stats.evictions, 0);
  assert.equal(stats.size, 0);
  assert.equal(stats.hitRate, 0);
});

check("history-поля содержат hit/hash/hitRate", () => {
  cache.resetContextCache();
  const prepared = cache.getPreparedContext({ kind: "triage", task: "x" }, { now: 1 });
  const fields = cache.contextCacheHistoryFields(prepared);
  assert.equal(fields.contextCacheHit, false);
  assert.equal(fields.contextCacheHash, prepared.contentHash);
  assert.equal(fields.contextCacheHitRate, 0);
});

check("QW-6/AF-1.2: cacheContextPart — hit внутри per-part TTL и miss после него", () => {
  cache.resetContextCache();
  const part = { id: "part-1", text: "hello context", kind: "notes" };
  const first = cache.cacheContextPart(part, 5, { now: 1000 });
  const second = cache.cacheContextPart(part, 5, { now: 3000 });
  const expired = cache.cacheContextPart(part, 5, { now: 7001 });
  assert.equal(first.hit, false);
  assert.equal(second.hit, true);
  assert.equal(second.contentHash, first.contentHash);
  assert.equal(expired.hit, false);
});

check("QW-6/AF-1.2: pruneExpiredContextParts удаляет протухшие части", () => {
  cache.resetContextCache();
  cache.cacheContextPart({ id: "old", text: "stale", kind: "notes" }, 5, { now: 1000 });
  cache.cacheContextPart({ id: "fresh", text: "live", kind: "notes" }, 5000, { now: 4000 });
  const removed = cache.pruneExpiredContextParts(7000, 5000);
  assert.ok(removed >= 1, `removed=${removed}`);
  const fresh = cache.cacheContextPart({ id: "fresh", text: "live", kind: "notes" }, 5000, { now: 7001 });
  assert.equal(fresh.hit, true);
});

console.log(`\n${passed} checks passed`);
