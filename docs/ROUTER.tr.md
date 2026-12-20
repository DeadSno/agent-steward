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

### Statik kurallar (katman 1)

`STATIC_ROUTE_RULES`, yedi bilinen görev türünü içeren dondurulmuş bir tablodur.
`routeStaticStep()` girdiyi normalize eder (`Run Tests`, `run-tests`,
` RUN_TESTS ` → `run_tests`), böylece plan serbest biçimde gelebilir. Bilinmeyen
tür `undefined` döndürür ve katman 2'ye iletilir — yönlendirici asla tahmin etmez.

| Görev türü | Taşıma | Çalıştırıcı | Neden |
| --- | --- | --- | --- |
| `read_file` | doğrudan | yerel | Dosya okuma, model gerekmez |
| `write_file` | doğrudan | yerel | Dosya yazma, model gerekmez |
| `run_tests` | doğrudan | yerel | Testler yerel süreç olarak çalışır |
| `mission` | doğrudan | yerel | Ad-hoc görev, OS kaydı olmadan yerel sarmalayıcıyla çalışır |
| `apply_diff` | doğrudan | yerel | Yama yerel olarak uygulanır, dış çağrı yok |
| `github_create_pr` | mcp | yerel | Harici GitHub MCP üzerinden, yürütücü yerel |
| `jira_update_task` | mcp | bulut | Jira yalnızca MCP ve bulut yürütücüsü üzerinden |

Aynı tablo `docs/ARCHITECTURE.md` → “Katman 1 — statik kurallar” bölümünde de
yansıtılır. Kurallar modülü ne veritabanı, ne model, ne de taşıma katmanı içe
aktarır; bu yüzden sıcak yol fiziksel olarak token harcayamaz.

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

## Hibrit Pareto anlık görüntüsü (HYB-0.2, 2026-12-12)

HYB-0.1 taban sözleşmesi (`scripts/hybrid-bench.mjs`) ile, eklenti sarmalayıcısının canlı denemelerinden üretilen anlık görüntü; her yüzde paydasıyla belirtilir.

| Kol | Görevler (payda) | Kabul | İlk geçiş | Tam maliyet (kabul ort.) | p50 | p95 | Denemeler |
|-----|------------------|-------|-----------|--------------------------|-----|-----|-----------|
| always-local (`ollama/mimo-v2.6:9b`) | 2/6 denendi | 0/2 (%0) | 0/2 (%0) | — (0 bilinen / 0 bilinmeyen) | — | — | 2 (2 infra) |
| always-cloud (`opencode/muse-ember-1.1-free`) | 6 | 3/6 (%50) | 2/6 (%33) | — (0 bilinen / 3 bilinmeyen) | 114,6 sn | 399,7 sn | 9 (5 infra, 1 tool-invalid) |
| router (türetilmiş: local → cloud) | 2 eşli | 1/2 (%50) | 0/2 (%0) | — (0 bilinen / 1 bilinmeyen) | 971,8 sn | 971,8 sn | 5 (3 infra, 1 tool-invalid) |

always-cloud'a göre tutma: router için derleyici değeri, bulutça kabul edilen 3 görevlik payda üzerinden %33,3 (router yalnızca yerel denemesi olan 2 görevde türetilmiştir; eşli kapsam görünümü 1/1, n=1). Tam maliyet tasarrufu her kolda null'dır (tüm maliyetler bilinmiyor).

Kill-gate değerlendirmesi: Ölçüt 1 (en az %95 tutma ve en az %30 tam maliyet tasarrufu) gösterilemedi — tasarruf null. Ölçüt 2 (yerel first-pass ≥%60 ve tam maliyet kazancı olan bir sınıf) gösterilemedi — yerel first-pass 0/2. **Karar: kapı GEÇİLEMEDİ → hibrit daralır/durur; hiçbir sınıf yerel-öncelikli olarak kanıtlanmadı, varsayılan yönlendirme değişmez; HYB-4.1/HYB-4.2, yeniden bir koşu kapıyı geçene kadar yasaktır.** Deneme dökümü ve yöntem için bkz. `docs/ROUTER.md` ve `docs/hybrid-0.2-snapshot.md` (artifacts: `docs/hybrid-0.2-attempts.jsonl`, `docs/hybrid-0.2-snapshot.json`).

### Ücretli tekrar koşulları (HYB-0.2, 2026-12-20) — güncel genel kanıt

2026-12-20'de 8 görevlik derlemde üç tam ücretli tekrar koşuldu: bulut kolu `deepseek/deepseek-flash` (DeepSeek V4.1 Flash 1214; 2026-12-20 itibarıyla raporlanan fiyatlar input $0,15/M, output $0,6/M, cache read $0,003/M), yerel kol `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`, zaman aşımı 600 sn. Koşu başına: always-local 5/8, 7/8, 5/8; always-cloud her koşuda 8/8; router her koşuda 8/8 (first-pass 7/8, 6/8, 5/8). Birleştirilmiş (kol başına 24 görev-koşusu): always-local 17/24, always-cloud 24/24 (kabul başına ortalama tam maliyet $0,017473), router 24/24 (first-pass 18/24, ortalama $0,006533); always-cloud'a göre tutma %100 (24/24), birleştirilmiş tam maliyet tasarrufu %62,6 (koşu başına %76,5 / %65,6 / %46,6). Kill-gate kayıtlı kurala göre **her koşuda GEÇTİ** (en kötü koşudaki %46,6 hâlâ %30 eşiğinin üstünde); üç deneyin toplam bulut harcaması $0,576136, bilinmeyen maliyet/token sayısı sıfır. Önemli uyarılar: her yerel başarısızlık bir 600 sn infra zaman aşımıdır (kalite gate'i başarısızlığı 0); router'ın kabul edilmiş p95 süresi (birleştirilmiş 696,3 sn) esas olarak zaman aşımına uğramış yerel ayağın çift duvar saati maliyetidir; ve gate-pass ≠ anlamsal doğruluk — read-only/summary görevlerinde gate'ler `BENCH-NOTE.md` dosyasını hiç okumaz, anlamsal kontrol hâlâ beklemektedir (bkz. ROADMAP). Artefaktlar: `docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json` ve karşılık gelen JSONL dosyaları. Yukarıdaki 2026-12-12 anlık görüntüsü tarihli temel tarihçe olarak kalır.

## Usage/maliyet normalizasyonu (HYB-0.3, 2026-12-12)

Her invoker sonucu artık normalize edilmiş tek usage kaydı taşır (`NormalizedUsage`, `src/core/hybrid-usage.ts`, `BaseInvoker` tarafından `InvocationResult.usage` olarak eklenir): `tokensIn`/`tokensOut`/`tokensTotal` (raporlanmayan taraf `null` — uydurma sıfır asla), `latencyMs`, `costUsd` (USD veya `null` — sessiz `$0` asla), `costSource` (`reported` | `estimated` | `unknown`), `priceAsOf` (yalnızca `estimated`).

Kurallar: `unknown` HYB-3.2 tasarruf hesabına girmez ve açık unknown payı olarak görünür (`costUnknownShare`); `estimated` yalnızca tarihli fiyat defterinden (`ReferencePriceBook`, her kayıt `priceAsOf` + `source` gerektirir) — varsayılan defter HYB-3.5 sağlayıcı kaydını doldurana kadar boştur; sıfır/boş usage `null`/`unknown` olur.

Harness usage matrisi (`HARNESS_USAGE_MATRIX`, 8 satır):

| Harness | Usage sinyali | Maliyet sinyali |
|---|---|---|
| `claude-code` | yapılandırılmış JSON usage | reported |
| `codex` | JSONL `turn.completed` | yok → unknown |
| `gemini` | JSON stats | yok → unknown |
| `opencode` | metin regex yedeği | yok → unknown |
| `cursor-cli` | yok | unknown |
| `dsh-headless` | yok | unknown |
| `acp` | yok | unknown |
| `generic-http` | HYB-3.5 bekliyor | HYB-3.5 bekliyor |

Not: invoker dışındaki geçmiş/analitik yazıcıları raporlanmayan usage için hâlâ sessiz `$0` yazabilir (çevrimdışı katalog fiyatı tahmini) — ROADMAP R5'teki QA-HYB-8. HYB-3.2 yukarıdaki normalize invoker sözleşmesini tüketmelidir. Tam İngilizce/Rusça metin: [ROUTER.md](ROUTER.md).

## Özellik anlık görüntüsü (HYB-1.1 shadow, 2026-12-12)

Router v2'nin 2b katmanı saf bir **shadow kaydedici** olarak başlar: her öğrenme sonucundan sonra yönlendirici, yönlendirme anının özellik anlık görüntüsünü isteğe bağlı olarak yayınlar. Kararlar değişmez — `route()` saf kalır ve sink'li/sink'siz aynıdır; `learn()` kararı sonrası kaydeder ve sink hatalarını yutar. 20 alanın tümü nullable'dır (bilinmeyen = `null`, asla tahmin edilmiş `0`): `taskType`, `repoHash` (repo kimliğinin sha256'sı), `languages` (uzantıya göre), `toolPresetClass`, `budgeterContextTokens`, `gatePresent`, `gateType`, `sensitivity`, `localOnly`, `deadlineMs`, `modelResident`, `freeVramMb`, `probeTtftMs`, `probeTokPerSec`, `harnessId`, `providerId`, `modelId`, `egressAllowed`, `routedToCloud`, `providerCacheMark`; eklenen sonuç: `gatePassed`, `firstPass`, `accepted`, `attempts`, `durationMs`, `escalationReason`. `featureSink` yoksa no-op; DB geçişi yok (kalıcılık sink'e aittir, örn. bench JSONL'i); eski satırlar eksik alanlarla hoşgörülü okunur, bilinmeyen `schemaVersion` reddedilir; `hybridFeatureCompleteness()` kapsama ölçer. Bench her denemede `features` artı `stdoutTail`/`stderrTail` kaydeder (QA-HYB-3), ölçülemeyen alanlar dürüst `null` kalır. Tam İngilizce/Rusça metin: [ROUTER.md](ROUTER.md).

## Router v2 shadow tahmincisi (HYB-1.2, 2026-12-12)

Saf fonksiyon, modelsiz (`src/core/hybrid-router-v2.ts`): HYB-1.1 özelliklerinden `P(local first-pass)` ve beklenen tam maliyeti tahmin eder, shadow'da L2 `task_type` taban çizgisine karşı kalibre edilir; bir rapor kazanç gösterene kadar enforce yasaktır (HYB-1.3 ayrıca HYB-3.1 politikası ve HYB-0.2 kill-gate'inin tekrar koşuda geçmesini gerektirir). Sınıfta ≥3 yerel örnek varken yumuşatılmış oran `(k+1)/(n+2)` uygulanır; düzeltmeler: gate var +0.05 / yok −0.05, model resident değil −0.15, probe <5 tok/s −0.10, ≥20 +0.05, [0.01,0.99] aralığına sıkıştırılır; beklenen tam maliyet = yerel ortalama + (1−p)·bulut ortalaması, ortalamalardan biri bilinmiyorsa `null` (asla $0, HYB-0.3). Değerlendirme leave-one-out Brier'dır (sınıf başına + ISO hafta satırları); hükümler `win`/`no-win`/`insufficient-data`. Gerçek veri (HYB-0.2 anlık görüntüsü): yetersiz veri — 2 yerel örnek (read-only n=1, triage n=1), uygulanabilir sınıf yok; dürüst daraltma: aday sınıflar read-only/patch/triage, gerçek shadow verisi birikene dek tahminci yalnızca shadow'da kalır. Artefaktlar: `docs/hybrid-1.2-shadow-report.{md,json}`. Tam İngilizce/Rusça metin: [ROUTER.md](ROUTER.md).

## Yükseltme paketi v2 (HYB-2.1, 2026-12-12)

`buildHybridEscalationBundle()` (`src/core/hybrid-bundle.ts`, paket sürümü 1) başarısız bir durable denemesi için teslim paketini kurar; v1'deki `escalation-context.ts` yardımcılarını yeniden kullanır ve v1'e dokunmaz (üretim geçişi HYB-2.2'ye aittir). Sıralama stable-prefix-first'tir: başlık (görev/adım/hedef, gate komutu ve çıkış kodu, paket sürümü), SCOPE, özgün kısıtlar, yasak maskeler (`gateFiles` gate komutu yollarından türetilir; ayrıca `writeScope` sınırı ve tekilleştirilmiş `forbiddenPaths`), son 5 deneme özeti; ardından değişken kanıt gelir: yükseltme nedeni, stdout/stderr kuyrukları, başarısız test adları, `git diff --stat` ve sınırlı `git diff`. Kararlı baş ayrıca `stablePrefixText` olarak sunulur ve önbellek yeniden kullanımını kolaylaştırır. Bölüm başına bütçelerde açık kırpma işaretleri, genel bayt bütçesinde v1 tarzı sonek vardır — bütçe çok darsa önce değişken kuyruk kesilir, kararlı baş kalır. Paket kırpmadan önce tamamen sansürlenir (`${secret:NAME}` başvuruları korunur); yapılandırılmış `audit` doğrulanmış yükseltme nedenini (bilinmeyen değer `unknown` olur), görev/adım/hedefi, gate'i, sürümü, bölüm listesini, maskeleri, kırpma bayrağını ve üretim zamanını taşır. Tam İngilizce/Rusça metin: [ROUTER.md](ROUTER.md).

## Fix-not-redo yükseltme (HYB-2.2, 2026-12-12)

Yürütme döngüsü artık tek üretim çağrı noktasında (`src/core/execution.ts` içindeki `executeStepWithEscalation`) v2 yükseltme paketini kuruyor ve v1 paket kurucusunun yerini alıyor. Sonraki (bulut) basamak, paketi mevcut recompiled-context yoluyla isteminde alıyor ve sıfırdan yeniden çözmek yerine yerel denemenin mevcut artefaktını düzeltmesi talimatını görüyor (sabit önekin içindeki `Fix-not-redo` kısıtı). Adımın önceki denemeleri yükseltmeler boyunca birikiyor; `WriteScopePolicy` kökleri (`allowedRoot`+`extraRoots`) ve gate dosyaları paket içindeki maskeler oluyor; yükseltme nedeni HYB-0.1 sınıflandırıcısıyla sınıflandırılıp pakete ve denetime yazılıyor (`bundleVersion`/`escalationReason`/`masks`/`fixNotRedo`). Aynı gate bulut basamağından sonra yeniden koşuluyor (e2e gate çağrılarının 2 olduğunu doğruluyor). cloud-after-local ve cloud-from-scratch ölçümleri HYB-0.1 bench `router` koluyla ayrı ayrı ölçülüyor. Doğrulama: `test/integration/test-escalation-context.mjs` (15 denetim).

## Harness'lar arası bundle uyumluluğu (HYB-2.4, 2026-12-12)

`buildHybridBundleForHarness(bundle, harnessId)`, v2 bundle'ı belirli yürütücüye göre işler; `bundleVersion: 1` ve stable-prefix sırası tüm adaptörlerde aynıdır (tablo için İngilizce sürüme bakın). Modlar: `opencode`=full, `claude-code`/`codex`/`gemini`/`cursor-cli`=headless-prompt, `dsh-headless`/`acp`=session, `generic-http`=degrade-to-prompt (HYB-3.5 bekliyor, yalnızca anlık görüntü). Araç çağrısı olmayan plain-HTTP sağlayıcılar tam bundle + `PATCH-BEGIN`/`PATCH-END` talimatı alır; diff'i steward uygular ve aynı gate'i yeniden koşar. Düşürme asla sessiz değildir: audit `degradeToPrompt` işareti taşır, bilinmeyen harness hata fırlatır. Anlık görüntü: `docs/hybrid-2.4-generic-http-bundle.md`.

## Kullanıcı hibrit politikası (HYB-3.1, 2026-12-12)

`src/core/hybrid-policy.ts`: şema (`HYBRID_POLICY_JSON_SCHEMA`), sıkı
doğrulayıcı `validateHybridPolicy` ve saf karar fonksiyonu
`evaluateHybridPolicy`. Karar, tek bir successRate yerine beklenen tam
maliyet + saklama hedefiyle verilir. Alanlar: `retentionTarget` (varsayılan
0.95), `maxFullCostPerAcceptedUsd`, `localOnlyClasses` (bulut egress'i tamamen
yasak), `sensitiveClasses` (yalnızca allowlist sağlayıcıları), `costTier`
(economy/balanced/quality), `exploreShare` (kademeye göre 0.02/0.05/0.1),
`providerAllowlist`, `egressAllowlist` (tam ad veya `*.` eki),
`approvalBeforeCloudEscalation`, `referencePriceOverrides` (tarihli, HYB-0.3
fiyat defterini yeniden kullanır). Geçersiz bileşimler reddedilir: local-only
ve sensitive çakışması, sensitive varken provider allowlist yok, egress
dolu ama provider boş, tarihsiz fiyat override'ı, bilinmeyen anahtarlar.
Maliyet bilinmiyor + tavan varsa `ceilingUnverifiable: true` (bilinmeyen ≠
$0). Şema ile RPC aynası `HybridPolicySchema` testle zorlanır; CLI:
`node scripts/hybrid-bench.mjs policy --input <policy.json>`. GUI bu görevde
değişmez (şema hazır). Yönlendirmede uygulama (enforce) HYB-1.3'e aittir ve
hâlâ HYB-1.2/HYB-0.2 kapılarına tabidir. Ayrıntı: [ROUTER.md](./ROUTER.md).

## Pareto haftalık raporu (HYB-3.2, 2026-12-12)

`src/core/hybrid-weekly.ts`, HYB-0.1 bench deneme kayıtları (`HybridAttemptRecord[]`)
üzerinde haftalık Pareto raporu kurar; kayıtlar `recordedAt` alanının ISO
haftasına (UTC) göre gruplanır, geçersiz zaman damgalı kayıtlar yalnızca genel
dilimde sayılır ve `totals.invalidRecordedAt` artırılır. Her hafta dilimi
`buildHybridBenchReport`'u yeniden kullanır: kollar başına kabul/toplam
(paydalı), always-cloud karşı-olgusuna karşı eşli saklama, tam maliyet tasarrufu,
kabul edilen artefakta p50/p95, first-pass oranları, yükseltme-nedeni dağılımı ve
sınıf satırları. Tam maliyet double-pay'i içerir (router kolunda yerel başarısızlık
sonrası bulut kabulü = iki denemenin maliyeti); bilinmeyen maliyet ortalamaların
dışında tutulur ve görünür kalır, bilinen maliyet yoksa tasarruf `null`'dur,
asla $0 değildir. Yöntem uyarısı sayıların yanında aynen durur: «Контрфактическая
оценка ≠ бухгалтерская цифра» (karşı-olgusal tahmin ≠ muhasebe rakamı). CLI:
`node scripts/hybrid-bench.mjs weekly --input <attempts.jsonl> [--out <weekly.json>]`.
Gerçek-veri anlık görüntüsü: `docs/hybrid-3.2-weekly-report.{md,json}` (HYB-0.2
veri kümesinden: 1 hafta 2026-W50, always-cloud 3/6, tasarruf `null`). Ayrıntı:
[ROUTER.md](./ROUTER.md).

## Evrensel sağlayıcı kaydı ve generic HTTP (HYB-3.5, 2026-12-12)

`src/core/hybrid-providers.ts`: kayıt (hazır ayarlar deepseek: openai+anthropic, gigachat), katı yapılandırma doğrulaması (https zorunlu; metadata/link-local/özel ana bilgisayarlar engellenir; loopback yalnızca testler için açıkça izinli; URL kimlik bilgileri reddedilir; anahtarlar yalnızca `${secret:NAME}` başvuruları; tüm fetch'lerde `redirect: 'error'`), iki uyumluluk modunun istek kurucuları (çıktıda gizli bilgi yok) ve yetenek probu `probeHybridProvider` (modeller yanıttan; `contextTokens`/araçlar/streaming/structured dürüstçe `null`; `usageReturned` yalnızca açık bir completion ping ile; `isHybridProviderProbeFresh` varsayılan TTL 7 gün). `src/invokers/generic-http-invoker.ts` içindeki `GenericHttpInvoker`: `providerId` ayrı bir boyuttur, bu yüzden `HARNESS_VALUES`/`resolveInvoker`'a bilinçli olarak eklenmedi (yürütme döngüsü bağlantısı HYB-3.6'ya ait); ilk isteğden önce egress `evaluateHybridPolicy` ile denetlenir (ret/lokal-only → exit 2 ve sıfır istek; `approvalRequired` → ret); gizli değer yalnızca enjekte edilen çözümleyiciyle başvuru adından çözülür ve hatalarda `***` olarak maskelenir; usage, HYB-0.3 `normalizeParsedUsage` ile tarihli sağlayıcı defteri üzerinden normalize edilir (bilinmeyen maliyet `null` kalır, asla $0 değil). Hazır ayarlar bilerek `referencePrices: []` taşır — fiyatlar bloglardan veya bellekten sabitlenmez; tarihli girdiler (`priceAsOf`+`source`) sağlayıcı başına eklenebilir, `isSecondaryPriceEntry` doğrulanmamış ikincil kaynakları işaretler. Her iki hazır ayarın live-smoke durumu dürüstçe pending-auth (bu makinede anahtar yok). CLI: `node scripts/hybrid-bench.mjs providers [--input <provider.json>]`. Kabul kanıtı: `test/unit/test-hybrid.mjs` sahte `node:http` döngü sunucusu testleri (70 denetim: iki modda invoke+usage normalizasyonu, tarihli defterle estimated, prob/tazelik, egress reddinde değişmeyen hit sayacı, echo-secret 500 maskeleme). Ayrıntı: [ROUTER.md](./ROUTER.md).

HYB-1.3 gated enforce (2026-12-12, 2026-12-20 güncellemesi): `decideHybridRouterV2Enforce` katı politika→gate (shadow win + kill-gate)→tahminci uygulanabilirliği→retention rollback→canary slot (exploreShare)→beklenen tam maliyet katmanlarıyla karar verir; güncel gate kaydı insufficient-data + killGatePassed=true'dır (HYB-0.2 kill-gate'i 2026-12-20 ücretli tekrarlarında geçti, HYB-1.5 shadow'ı 78 ücretli denemede yeniden koştu: aynı 8 görevin tekrarlarında win (24/24 uygulanabilir, Brier 0.2588'e karşı 0.2658), ancak enforce farklı görevlerde win gerektirir (HYB-1.6); bu nedenle gate kaydı insufficient-data kalır), enforce kapalı, canaryShare 0 ve üretim router.ts değişmez. Ayrıntı: [ROUTER.md](./ROUTER.md).

## Router v2 kalibrasyonu ve eşik sweep'i (HYB-1.4, 2026-12-12)

`evaluateHybridRouterV2Calibration` (`src/core/hybrid-router-v2.ts`), HYB-1.2 tahmincisini shadow örneklerinde puanlar ve karar eşiklerini süpürür: tahmin edilen P(local first-pass) üzerinden 10 kalibrasyon bin'i (bin başına sayı, ortalama tahmin, gözlenen oran; null değerler — olarak, asla 0 olarak gösterilmez), toplam ve sınıf/hafta başına Brier ile ECE (paydalı). Tahminler örneklem içi değerlerdir (sınıf istatistikleri örneği de içerir; leave-one-out görünümü HYB-1.2 shadow raporundadır). Eşik ızgarası [0.3…0.8], always-cloud tarafından kabul edilen görevlerde yerel/cloud yönlendirmesini, retention proxy'yi, beklenen tam maliyeti (bilinmeyen maliyetli görevler dışlanır ve sayılır, asla $0 değil) ve always-cloud'a karşı tasarrufu raporlar; önerilen eşik, retention ≥ `retentionTarget` (varsayılan 0.95) koşuluyla tasarrufu en üstler. Explore ızgarası [0, 0.02, 0.05, 0.1, 0.2] bilgilendiricidir. Ardışık ISO haftaları (hafta başına ≥2 örnek) taskClass/dil/repoHash dağılımlarıyla TVD üzerinden karşılaştırılır; TVD > 0.3 işaretlenir. Öneri nesnesi her zaman `applied:false, requiresPolicy:true` taşır; güven düzeyleri uygulanabilir örnek sayısına göredir (<6 insufficient-data — öneriler zorla null —, <20 low, aksi halde ok). Yöntem uyarısı sayıların yanında aynen durur: «Контрфактическая оценка ≠ бухгалтерская цифра». CLI: `node scripts/hybrid-bench.mjs calibrate --input <attempts.jsonl> [--out <calibration.json>]`. Anlık görüntü: `docs/hybrid-1.4-calibration-report.{md,json}` (HYB-0.2 veri kümesi: 2 örnek, 0 uygulanabilir → insufficient-data). Ayrıntı: [ROUTER.md](./ROUTER.md).

## Adım başına hybrid hazır ayarları (HYB-2.3, 2026-12-12)

`resolveHybridStepPreset` (`src/core/hybrid-presets.ts`), görev/adım bayrağı `hybrid: true` ayarlıyken (araç-izin politikasıyla aynı adlı yönlendirme bayrağı — ikisi farklıdır) hazır ayarları adım adım çözer; gate her zaman `objective`'dir: planner/explore (read_file ve explore/planner takma adları) → `planner-explore-local-readonly` (local, read-only); edit (write_file/apply_diff/mission/run_tests) → `edit-local-patch` (local, diff-first/schema-first); review (review/github_create_pr/jira_update_task) → HYB-3.1 politikasına göre `review-policy`; diğerleri → `policy-fallback`. `hybridDegradationEnabled`, degrade merdivenini varsayılan olarak yalnızca hybrid modda açar (hybrid + escalation etkin); hybrid dışında önceki açık opt-in değişmez ve resolver null döndürdüğünde yürütme bayt baytı aynı davranır. Bayrak kaynakları: `TaskDefinition.hybrid` (tanımın bütünüyle saklanır) ve `MissionSpec.hybrid` (`metadata.hybrid` olarak iletilir; yürütme bunu okur). Dry-run önizlemesi: tanım `hybrid: true` taşıyorsa `DryRunTaskItem`'a additive `plannedRoute` {preset,target,toolsMode,gate,degradationDefaultOn,taskClass} eklenir; RPC şemasında `additionalProperties:false` olmadığından rpc.ts'e dokunulmadı. Run-panel yolu bu görevde bağlanmadı (çağıranlar `metadata.hybrid`'i doğrudan ayarlayabilir). Testler: `node test/unit/test-hybrid.mjs` (87/87). Ayrıntı: [ROUTER.md](./ROUTER.md).

## Local Lab doctor (HYB-3.3, 2026-12-12)

`runLocalModelDoctor` (`src/core/local-model-probe.ts`), ST-129.14 probunun üzerine kurulu onboarding ilk ekranıdır (her aday model için prob yeniden kullanılır, yinelenmez): `agent-steward local-model doctor [--json] [--load] [--tools-smoke]`, erişilebilirliği, VRAM bütçesi katmanını ve model başına satırları {numCtx–gerekli, GPU %, CPU-spill, ttft (ilk token ms), tok/s (eval_count/eval_duration'dan), isteğe bağlı tool-call smoke} raporlar. Katman, `recommendedTierForVramDoctor` ile local-vram politika baytlarına göre belirlenir (`AGENT_STEWARD_VRAM_BYTES`, varsayılan 8 GiB): small ≥8 GiB, medium ≥16 GiB, large ≥24 GiB; katman yalnızca probun kendisi spill'siz bir ok/not_loaded model gösterdiğinde doğrulanmış sayılır — dış benchmarklar hiçbir şeyi doğrulamaz. Önerilen `num_ctx`, ölçülen ilk istek tokenlarına belgelenmiş pay e (`LOCAL_MODEL_DOCTOR_CTX_MARGIN_TOKENS`=4096, 1024'e yukarı yuvarlanır) eklenerek bulunur ve Modelfile metni olarak sunulur; doctor hiçbir şey oluşturmaz veya uygulamaz (Modelfile yazmanın tek yolu yine `setup --create`'tir). Eksik adaylar `pullList`'e girer. Çıkış kodları: 0 herhangi bir model ok / 1 erişilebilir ama ok yok / 2 Ollama'ya ulaşılamıyor. Fiziksel koşu (varsayılan 8 GiB, `--load` yok): small doğrulanmadı (qwen3-light ctx_too_small, mimo medium ve yüklü değil), exit 1. Testler: `node test/unit/test-local-model-probe.mjs` (21 denetim, sahte Ollama yolları dahil). Ayrıntı: [ROUTER.md](./ROUTER.md).

## Sağlayıcı failover zincirleri ve cooldown defteri (HYB-3.6, 2026-12-12)

`src/core/hybrid-failover.ts`: `resolveHybridFailoverChain`, HYB-3.1 politikasından sıralı zinciri çözer (kayıt hazır ayar sırası [deepseek, gigachat] + bilinen custom sağlayıcılar; `providerAllowlist` varsa onunla süzülür — allowlist politika temizliğinde sıralandığı için zincir sırası bilinçli olarak kayıt sırasıdır). Zinciri yalnızca taşıma hataları ilerletir (`classifyHybridTransportFailure`: 402/429/5xx, zaman aşımı (timedOut/124), ağ hataları (exit 1 + ECONN*/ETIMEDOUT vb. işaretler)); her geçiş `onSwitch` ile denetime bildirilir (ST-143.4 deseni); gate-`fail` zincire girmez (çağıranın kararıdır, infra ≠ stable-fail); yerel ret (exit 2: egress/approval/secret/model) zinciri hemen durdurur. Tüm zincir taşıma hatasıyla düşerse sonuç `infraFail: true` olur (görev hatası değil, altyapı hatası). Cooldown: ardışık 3 taşıma hatasından sonra (`DEFAULT_HYBRID_FAILOVER_THRESHOLD`) sağlayıcı, `cooldownUntil`'a kadar atlanır (varsayılan 5 dakika, `DEFAULT_HYBRID_FAILOVER_COOLDOWN_MS`; ikisi de çağıran parametresidir); durum SQLite `provider_cooldown_ledger` tablosundadır (şema adımı to:19, `SCHEMA_VERSION=22`; `src/db/cooldown-ledger.ts`) ve matrix klonları tarafından paylaşılır — ölü uç nokta klon klon dövülmez; süre dolunca yarım açık tek deneme yapılır, başarı sayacı sıfırlar, yeni taşıma hatası cooldown'u o andan yeniden kurar. Zaman `now` ile enjekte edilir, testler deterministiktir. Girişler: `invokeWithHybridFailover` ve `createHybridFailoverExecutor` (ST-143.4'ü yansıtan StepExecutor sarmalayıcısı, yalnızca taşıma hatalarında ilerler). Testler: `node test/unit/test-hybrid.mjs` (93/93). Ayrıntı: [ROUTER.md](./ROUTER.md).

## Harness yetenek matrisi ve uygunluk probu (HYB-3.7, 2026-12-12)

`src/core/harness-matrix.ts`, yetenek matrisini çağıran kaydından (`HARNESS_VALUES`/`resolveInvoker`) kurar: ikili ve headless argümanlar `buildCommand({env:{}})`'den, usage/cost `HARNESS_USAGE_MATRIX`'ten (HYB-0.3, tek kaynak) gelir. `node scripts/harness-matrix.mjs` tek komutla `docs/harness-matrix.json`'u ve `docs/COMPATIBILITY.md`'deki tarihli tabloyu yeniden üretir; `--check` kayıt sapmasında başarısız olur. Prob `--version` çalıştırıp sürümü ayrıştırır; bu makinede canlı prob (2026-12-12): opencode 2.2.3, claude-code 2.1.337, gemini 0.73.0 `compatible`; codex/dsh-headless/acp/cursor-cli PATH'te yok ve dürüstçe `missing` işaretli. dsh ayrıca headless shape'ini doğrular ve 0.1.x'e sabitlidir: başka sürüm veya kaybolan shape `known-incompatible` olur, asla sessizce yanlış ayrıştırılmaz.

## Genel Pareto vitrini (HYB-5.1, 2026-12-20 güncellemesi)

`scripts/hybrid-pareto-showcase.mjs`, genel eseri `reports/hybrid-pareto-0.2.json` dosyasını 2026-12-20'nin üç tarihli ücretli HYB-0.2 tekrarından (`docs/hybrid-0.2-repeat-2026-12-20{,-r2,-r3}.json`, en güncel `generatedAt` 2026-12-20T14:37:27.062Z) görev-koşusu bazında birleştirerek türetir (8 görevlik derlem × 3 tekrar = kol başına 24 görev-koşusu) — bench yeniden çalıştırılmaz. Kill-gate kararı kayıtlı kurala göre **hesaplanır** (saklama ≥ %95 ile ≥ %30 tam maliyet tasarrufu veya yerel first-pass ≥ %60 olan bir görev sınıfı ile tam maliyet kazancı): birleştirilmiş olarak **PASSED** hesaplanır (tutma 24/24 = %100, tasarruf %62,6; koşu başına %46,6–%76,5; bilinmeyen maliyet asla $0 olarak gösterilmez — bu tekrarlarda bilinmeyen sayaç yoktur). 2026-12-12 anlık görüntüsünden türetilen önceki vitrin (payda 3 üzerinden %33,3 tutma, tasarruf `null`, NOT passed) genel kanıt olarak ücretli tekrarlarla yer değiştirmiştir; tarihli anlık görüntü artefaktlarının kendileri değişmez. Kanıt sayfası (`scripts/build-site.mjs`, ST-122.2) tarihli birleştirilmiş sayıları ve koşu başına tabloyu `evidence-hybrid-pareto` bölümünde gösterir (always-cloud'a göre saklama, tasarruf veya nedenleriyle birlikte `null`, sınıfa göre first-pass, yöntem); lansman yazısı metinleri (docs/POSTS.md, §3.5/ST-72.3) vaatler yerine aynı tarihli sayıları taşır ve ST-77.1'in 30 günlük yeniden ölçümü (~2027-01-09) artık başka bir günde ölçülmüş taze bir Pareto anlık görüntüsü içerir. Yayınlamanın kendisi §3.5'in manuel kuyruğu olarak kalır.

## Evrensel ve RU kanıt tarifleri (HYB-5.2, 2026-12-12)

HYB-5.1 Pareto vitrini üzerine `docs/RECIPES.md`, OpenCode dışı hibrit yollar
için dört gate-passed tarif ekler (`src/core/recipes.ts`, kütüphane 9 → 13):
DeepSeek direct generic-http, GigaChat generic-http, Rusça senaryo (gate RU
metinleri/yerelleştirmeyi denetler) ve `dsh` conformance senaryosu (pinlenmiş
0.1.x + shape denetimi, uyumsuzda dürüstçe `known-incompatible`). Yalnızca
gerçekten geçen yerel bacak kaydedilir (`passed: true`); DeepSeek/GigaChat
bulut bacakları pending-auth (dev makinesinde anahtar yok, 2026-12-12), canlı
`dsh` çalıştırma pending (binary yok, `docs/harness-matrix.json` verdict
`missing`). Registry tarihli referans fiyatı kayıt etmez
(`referencePrices: []`), tarifler fiyat iddiası içermez.

## Doğrulama

```bash
npm run build
npm run test:router          # formüller, flywheel, fotoğraflar, statik kurallar
npm run test:capability-map  # formüller çıkarıldıktan sonra SQLite harita regresyonu
npm run test:lora-capability  # ST-51: adaptörler, yalnızca-shadow ve canary ağacı
npm run test:docs
```

Alt desen sözleşmesi `test-router.mjs` tarafından doğrulanır: içe aktarma grafikinde `@opencode-*` ve `src/db`'nin olmaması, `capability-repo` ile formül eşitliği ve statik kural önceliği dahil.
