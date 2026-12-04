# Yönlendirici (`agent-steward/router`, Ayrıntı 3.19 / S-2)

Translations: [English](ROUTER.md) · [Русский](ROUTER.ru.md) · [中文](ROUTER.zh.md) · [Türkçe](ROUTER.tr.md).

İngilizce versiyonu [ROUTER.md](ROUTER.md) dosyasında.

Bu, adımlar yönlendirme ve flywheel öğrenimine sahip açık bir alt desen. Çözüm **modeli çağırmıyor ve veritabanını açmıyor**: birikmiş ağaç sonuçları üzerindeki saf fonksiyonlar, bu yüzden yönlendirme maliyeti 0 token.

```js
import { createCapabilityRouter } from "agent-steward/router";

const router = createCapabilityRouter();
router.route("run_tests"); // { target: "local", reason: "static-rule", transport: "direct", ... }
router.learn({ taskType: "audit", passed: true, attempts: 1 });
router.route("audit");     // explore → local 3 başarılı first-pass sonucundan sonra
const snapshot = router.snapshot();
const restored = createCapabilityRouter({}, snapshot); // öğrenmeye devam ediyor
```

## Katmanlar

| Katman | Ne yapar | Nerede |
| --- | --- | --- |
| 1. Statik kurallar | Known task type → taşıtıcılık + yürütücü, veri yok, model yok | [`src/core/router/rules.ts`](../src/core/router/rules.ts) |
| 2. Öğrenme | `first_pass_rate`, çöken success rate, local/cloud/review eşikleri | [`src/core/router/capability-math.ts`](../src/core/router/capability-math.ts) |
| 3. Model | Görevi türleriyle adımlara ayırır; yol zaten katmanlar 1/2 tarafından seçildi | `src/core/router/planner.ts` |

Statik kurallar varsayılan olarak kazanır (`reason: "static-rule"`, `source: "static"`, `transport` alanı). Öğrenilmiş metriğin bunları geçersiz kılabilmesi için kurucuya `{ learnedOverridesStatic: true }` geçilir — o zaman `minRuns` sonucundan sonra karar katman 2'den gelir (`source: "learned"`).

## Ölçümler ve eşikler

- `successRate = runsPassed / runsTotal` — kümülatif başarı.
- `firstPassRate = firstPassCount / runsTotal` — ilk denemede başarılı olanların oranı. Varsayılan olarak `firstPass = passed && (attempts === undefined || attempts === 1)`; açık `firstPass: true` sadece `passed: true` için izin verilir.
- `decayedSuccessRate` — son `RECENT_RUNS_LIMIT = 10` sonucun üstel ağırlıklı success rate, `half-life = SUCCESS_HALF_LIFE_RUNS = 8`.
- `effectiveSuccessRate = 0.7 × decayedSuccessRate + 0.3 × firstPassRate` (`DECAY_WEIGHT` / `FIRST_PASS_WEIGHT`) — tam olarak bu eşiklerle karşılaştırılır.

| Eşik | Varsayılan değer | Anlamı |
| --- | --- | --- |
| `LOCAL_SUCCESS_THRESHOLD` | 0.85 | daha yüksek — güvenilir, `local` |
| `CLOUD_FAILURE_THRESHOLD` | 0.30 | daha düşük — umutsuz, `cloud` |
| `MIN_RUNS_FOR_DECISION` | 3 | daha az sonuç — `explore` |
| eşikler arası | — | istikrarsız, `review` |

Tüm sabitler ve formüller dışa aktarılır; SQLite haritası [`src/db/capability-repo.ts`](../src/db/capability-repo.ts) `capability-math`'den **aynı** işlevleri kullanır, bu yüzden çevrimdışı yönlendirici ve dayanıklı haritaya uyumsuz değildir. Tek fark depolama: alt desen durumu bellekte tutar ve fotoğraf ile aktarır, harita `capability_map` tablosuna yazar.

## API

- `createCapabilityRouter(options?, initial?)` — yönlendirici oluştur; `initial` — fotoğraf.
- `route(taskType)` — durumu mutasyona uğratmadan karar.
- `learn(outcome)` — ağaç sonucunu kaydet (`passed`, `attempts?`, `firstPass?`) ve yeni kararı döndür. Önceki kayıt mutasyona uğratılmaz.
- `get(taskType)` — birikmiş kaydın kopyası veya `null`.
- `snapshot()` / `restore(snapshot)` — anahtarlar sıralanmış, sürüm ve eşik kontrolü ile belirleyici fotoğraf.
- `reset()` — öğrenilmiş istatistiği temizle.

Fotoğraf `version: 1` (`CAPABILITY_ROUTER_SNAPSHOT_VERSION`) vardır; başka sürüm veya eşik uyuşmazlığı açık bir hata ile reddedilir.

## capability map üzerindeki adaptörler (ST-51)

LoRA adaptörü aynı `capability_map` tablosunda `adapter:<adapterId>` anahtarı altında saklanır ve ağırlıkları `offline://adapter/<adapterId>` sembolik bağlantısı ile adreslenir. eval metrikleri haritanın mevcut sütunlarına dağıtılır: `runs_total = cases`, `runs_passed = round(successRate × cases)`, `first_pass_count = round(firstPassRate × cases)`, bu yüzden veritabanı şeması değişmez.

```js
import {
  decideCapabilityRouteWithLora,
  recordLoraAdapterCapability,
} from "agent-steward/db";

recordLoraAdapterCapability({
  adapterId: "abc123",
  metrics: { successRate: 0.92, firstPassRate: 0.81, netEconomyUsd: 3.5, cases: 40 },
});

const route = decideCapabilityRouteWithLora("run_tests", {
  adapterId: "abc123",
  evalResult, // LoraAdapterEval core/self-analysis'dan
});
route.base.target;        // normal harita kararı — değişmez
route.adapter.shadow;     // yalnızca pozitif eval-lift olduğunda true
route.adapter.trafficShare; // shadow'da her zaman 0
```

`eval-lift` (`computeLoraEvalLift`), başlangıçtasarımına göre success rate, first-pass rate ve net-ekonomi artışını hesaplar. Adaptörü yönlendirmeye yalnızca **shadow'da** bağlar: temel hedef (`local`/`cloud`/`review`/`explore`) değişmez, trafik payı 0. Reddedilme nedenleri `route.adapter.reason`'da görünür: `no-adapter`, `eval-missing`, `eval-failed`, `adapter-mismatch`, `no-lift`.

Shadow'dan canary'ye çıkış `gateLoraCanary` ve `advanceLoraRollout` ile gerçekleşir: sıfır shadow trafiği, pozitif karar, `next: "canary"` ile karşılaştırma ve `canaryShare: 0.05` gerekir. Herhangi bir başarısız kontrol 5% trafiği geçirmez ve `advanceLoraRollout` geri dönüş döndürür — paylar sıfırlanır, ana hat'a dönüş komutu korunur.

## Doğrulama

```bash
npm run build
npm run test:router          # formüller, flywheel, fotoğraflar, statik kurallar
npm run test:capability-map  # formüller çıkarıldıktan sonra SQLite harita regresyonu
npm run test:lora-capability  # ST-51: adaptörler, yalnızca-shadow ve canary ağacı
npm run test:docs
```

Alt desen sözleşmesi `test-router.mjs` tarafından doğrulanır: içe aktarma grafikinde `@opencode-*` ve `src/db`'nin olmaması, `capability-repo` ile formül eşitliği ve statik kural önceliği dahil.
