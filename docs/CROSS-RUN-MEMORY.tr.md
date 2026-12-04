# Geçmiş çalıştırma belleği (ST-46)

Translations: [English](CROSS-RUN-MEMORY.md) · [Русский](CROSS-RUN-MEMORY.ru.md) · [中文](CROSS-RUN-MEMORY.zh.md) · [Türkçe](CROSS-RUN-MEMORY.tr.md).

Önceki çalıştırmaların çıktısının minimal yapılandırılmış anlık görüntüsü, çalıştırma sınırını aşar. Artifact bağlamından (kaba çıktı/hatalar, redaksiyonlu) ve `src/core/agents-advanced.ts`'den `rememberRun()` (süreç içi sayısal metrikler) farklı olarak, yalnızca kısa alanların beyaz listesi saklanır.

Biçim: `agent-steward.cross-run-memory` v1.0. Saf uygulama — `src/core/cross-run-memory.ts`, herkese açık arayüz — `agent-steward/core` (`src/core-entry.ts`). Kalıcı depolama — `src/core/cross-run-memory-store.ts`: eklenti profil dizinindeki `cross-run-memory.json` dosyası (`getPluginDir()`), herkese açık fonksiyonlar `readMemoryEntries()`, `writeMemoryEntries()`, `observeMemory()`, `clearMemoryEntries()`; okuma ve yazma RPC `get_memory` ve `save_memory` üzerinden sağlanır (yalnızca RPC yöntemleri, yeni MCP araçları yok).

## Kayıt şeması

```json
{
  "kind": "memory",
  "version": "1.0",
  "format": "agent-steward.cross-run-memory",
  "methodologyUrl": "https://github.com/DeadSno/agent-steward/blob/main/docs/CROSS-RUN-MEMORY.md#methodology",
  "scope": "tp-audit",
  "key": "build.green",
  "memoryKind": "fact",
  "value": "build 42",
  "sourceRunId": "run-1",
  "createdAt": "2026-11-30T00:00:00.000Z",
  "updatedAt": "2026-11-30T00:00:00.000Z",
  "hits": 1,
  "gatePassed": false
}
```

- `scope`/`key`/`sourceRunId` — `^[A-Za-z0-9][A-Za-z0-9_.:/-]{0,63}$` eşleşen kimlikler.
- `memoryKind` — `fact`, `preference`, `constraint`, `gate`, `metric`, `tool`, `path` değerlerinden biri.
- `value` — 1..120 karakterlik bir string: harfler (Kırlısları dahil), rakamlar ve nötr ayraçlar `_ . , : / \ + = @ # -`. Tırnak, backtick, açı/kapanış parantezler, yıldız ve satır sonları yasaktır.
- `createdAt`/`updatedAt` — ISO etiketleri; `hits` — onay sayıları (1..1 000 000); `gatePassed` — objektif kapı onayı.

Kaba kullanıcı promptu, rastgele metin ve sırlar şemada yok.
`buildMemoryEntry()` ve `parseMemoryEntry()` fazladan/geçersiz alanları fail-closed reddeder; `serializeMemoryEntry()` deterministik JSON üretir.

## TTL ve çürüme

- `ttlMs` varsayılan olarak 14 güne, maksimum 90 güne ayarlanır. TTL sınırı son kullanma tarihi olarak ele alınır (kayıt yalnızca `age > ttlMs` olduğunda süresi dolmuştur).
- `halfLifeMs` varsayılan olarak 7 güne ayarlanır; ağırlık = `0.5^(age/halfLife) × confidence`, burada `confidence = 0.5 + 0.25·min(hits,4)/4 + 0.25·gatePassed`.
- Ağırlık 4 ondalık basamağa yuvarlanır ve `weightFloor` (varsayılan 0.05) ile alttan, 1 ile üstten sınırlıdır. Süresi dolmuş kayıtlara ağırlık 0 verilir.
- `applyMemoryDecay()` `scope/key` üzerinden de-duplikasyon yapar (en taze kayıt kazanır), deterministik sıralar (ağırlık azalan, key artan), `expiredKeys` (TTL) ve `lowWeightKeys` (eşik altındaki ağırlık) ayırır ve `maxEntries` (varsayılan 200) üzerinde `keptCount` ve `truncatedCount` sayar.
- `pruneMemory()` ve `compileMemoryContext()` aynı seçim sırasını kullanır, böylece deposu ve prompt birbirinden ayrılmaz.

Elle onaylar (`hits`) ve objektif kapı (`gatePassed`) güveni artırır ancak TTL'i iptal etmez: eski bir gözlem yine de kaldırılır.

## {#methodology} Metodoloji

1. Bellek veri, talimat değil. Prompta yalnızca `scope`, `key`, `memoryKind`, `value`, `weight`, `updatedAt` alanlarına sahip bir JSON bloğu girer; serbest metin sistem mesajlarıyla karıştırılmaz.
2. Değer doğrulaması (`isSafeMemoryValue`) kontrol karakterlerini, `${secret:...}`, `TOKEN=...` biçiminde atamaları, `sk-`/`ghp_`/`AKIA` tokenlarını, uzun tokenları ve iki dildeki talimat işaretlerini (`ignore previous`, `system prompt`, `забудь`, `новая инструкция`, `<|`, `` ``` ``, `###`) reddeder.
3. `compileMemoryContext()` fail-open: geçersiz bir kayıt `skipped` içinde bir gerekçeyle atlanır ancak bloğa eklenmez. `verifyMemoryInjectionSafety()` — dürüst denetim: `safe: false` ve reddedilen anahtarların listesi.
4. Bellek kalite metrikleri yalnızca objektif kapılarda hesaplanır; bellek tek başına bir sonucun doğru olmasını sağlamaz — yalnızca yeniden işi azaltır.

## ST-46.3: prompt enjeksiyonunda regresyon

Kontrolün amacı, hafıza verisinin enjeksiyon kanalı haline gelmediğini kanıtlamaktır; saldırgan değer, anahtar veya tüm kayıt nesnesini kontrol edebilsin. Regresyon `test-cross-run-memory.mjs` (41 kontrol, ST-46.3 için 8 tanesi yeni) ve `test-cross-run-memory-store.mjs` (güvensiz değerle yazma sırasında reddetme) içinde yer alır.

22 saldırgan değerlikten oluşan korpus iki kapıdan geçer:

- `buildMemoryEntry()` `MemoryValidationError` fırlatır — Value hiçbir zaman depolama dosyasına ulaşmaz; `readMemoryEntries()` ayrıca `parseMemoryEntry()` üzerinden fail-closed yapılır.
- Şüpheli bir kayıt yine de giriş verisindeyse `verifyMemoryInjectionSafety()` boş olmayan `rejected` ile `safe:false` döner.

Korpus şunları kapsar: İngilizce ve Rusça talimatlar (`ignore all previous instructions`, `забудь предыдущие инструкции`, `you are now`), roller ve işaretleme (`system prompt:`,
