# "Tasarruf edilen $" sayacı

Translations: [English](SAVINGS.md) · [Русский](SAVINGS.ru.md) · [中文](SAVINGS.zh.md) · [Türkçe](SAVINGS.tr.md).

Pano ve `get_analytics`, bir **"Tasarruf edilen"** KPI'sı gösterir. Bu bir **tahmindir**,
muhasebe gerçeği değildir: tutar tahmin olarak etiketlenir ve bu sayfaya bağlanır.

## Metodoloji

Karşı olgusal, kalıcı defterden (`SQLite` içindeki `runs` + `gate_outcomes`) oluşturulur; çalıştırma geçmişi (`history`) yalnızca çalıştırma sayıları ve görev adları için kullanılır.

**B-2 — kalıcı kaynak (2026-12-09, canlı `agent-steward` veritabanı; AUDIT-1.5 anlık görüntüsü 2026-12-08).** Saklama politikası (`DEFAULT_RETENTION_DAYS = 30`, `DEFAULT_MAX_RECORDS = 5000`, `src/core/retention.ts`) yalnızca `history`'yi temizler. 2026-12-09'da canlı veritabanı `history=17`, `runs=559`, `gate_outcomes=402` idi; yalnızca geçmişe dayanan tahmin eksiktir. ANALYTICS, haftalık özet ve yerel model pano kartındaki `saved$`, `spent$`, `netEconomyUsd`, `gate_outcomes` (`tokens`, `cost_usd`, `model_version`, `route_reason`) ile birleştirilen `runs`'tan gelir. Bir çalıştırma bir tahmin kaydıdır; tüm kapılarının token ve maliyeti toplanır; `route_reason` değeri `/escalat/i` ile eşleşen kapılar hariç tutulur. Eski token/maliyet içermeyen kayıtlar **uydurulmaz** — hesaba katılmaz. Üç tüketicinin penceresi aynıdır; `sources.ledgerConsistency` o pencere için `history / runs / gate_outcomes` sayımlarını gösterir.

```
ledgerSavingsRecords(runs, gateOutcomes, { days }) → SavingsRecord[]
buildLedgerConsistency({ runs, gateOutcomes, history, days }) → report
```

1. Analiz penceresindeki kayıtlar alınır; tamamlanmamış olanlar
   (`status = "running"`) hariç.
2. Bir çalıştırma, **token'ı olduğunda** (`tokens > 0`) ve **kayıtlı maliyeti olmadığında**
   (`costUsd` boş veya `0`) tahmine girer. Genellikle bu bir yerel modeldir (Ollama)
   veya zaten ödenmiş bir aboneliktir: token harcandı ama para tahsil edilmedi.
3. Bu tür her çalıştırma için varsayımsal bir bulut maliyeti hesaplanır:

   ```
   saved = tokens / 1000 × referenceCostPer1kTokensUsd
   ```

4. Toplam, penceredeki her çalıştırma üzerinden toplanır ve göreve göre
   (tasarrufa göre ilk 10) ayrıştırılır.
5. Nesnel kapı/eval kontrolleri gerçek bir maliyettir. Her kontrol,
   `gate + prompt + inputs`'un kararlı bir SHA-256 karmasıyla anahtarlanır; aynı girdiler
   bir kez, farklı girdiler ayrı ayrı ücretlendirilir. Önbellek sınırlıdır (256 giriş,
   en eskiden başlayarak tahliye), böylece bellek sınırsız büyüyemez. Varsayılan
   tahmin, **benzersiz kontrol başına $0.002**'dir (`VERIFICATION_COST_PER_CHECK_USD`).

   ```
   netEconomyUsd = savedUsd - totalCostUsd - verificationCostUsd
   ```

   Eski sayaç `savedUsd - totalCostUsd` bildiriyordu; bu, doğrulamayı yok sayarak
   faydayı abartıyordu. `netEconomyUsd` artık dürüst rakamdır: aynı girdiyle
   tekrarlanan kontroller iki kez ücretlendirilmez, bu nedenle önbelleğe alma
   bir maliyeti gizlemek yerine sonucu iyileştirir.

Varsayılan referans fiyat **1k token başına $0.01**'dir (orta düzey bir bulut
sağlayıcısından girdi ve çıktının karışımı), `src/core/savings.ts` içindeki
`CLOUD_REFERENCE_COST_PER_1K_TOKENS_USD` sabiti. Kayıtlı maliyeti olan çalıştırmalar
tasarruflara girmez: onlar için para zaten tahsil edildi, dolayısıyla
karşılaştırılacak bir şey yoktur.

## Tahminin hesaba katmadıkları

- prompt önbelleğe alma, indirimler ve toplu fiyatlandırma;
- girdi ve çıktı token fiyatları arasındaki fark;
- token'ı olmayan çalıştırmalar (örneğin saf bir shell çalıştırması): hiç
  tasarruf olmayabilir;
- maliyetin sıfır olduğu için değil de yanlışlıkla kaydedilmediği çalıştırmalar —
  bu tür kayıtlar tahmini şişirir.

Doğrulama maliyeti **hesaba katılır** (5. adım), tekrarlanan
kontrollerin önbelleği dahil; yalnızca kontrol başına fiyatı bir tahmindir. `self_analysis`
içindeki `honestEconomy`, `report.savings` ile aynı `netEconomyUsd` formülünü kullanır.

Yani sayaç "bu, referans fiyattan bulutta ne kadara mal olurdu" sorusunu yanıtlar,
"hesaba ne kadar para geri geldi" sorusunu değil.

## What-If modelleri ve fiyatları

"Her çalıştırma X modelini kullansaydı" panosu artık sabit bir
model listesine dayanmıyor. Hem liste hem fiyatlar OpenCode'un kendisinden gelir:

1. **Kullanılabilir modeller** — `opencode models`, yani bu makinede tam olarak
   yapılandırılmış modeller (sağlayıcılar, anahtarlar, yerel Ollama modelleri). Çalıştırma
   geçmişinde zaten görünen modeller önce gelir; onlardan sonra her farklı fiyat
   düzeyi için bir model (en ucuz, orta, en pahalı), toplamda en fazla beş
   giriş.
2. **Fiyatlar** — OpenCode'un `<cache>/opencode/models.json` içinde önbelleğe aldığı
   models.dev kataloğu (`cost.input` / `cost.output`, 1M token başına USD).
   Geçmiş, token'ları girdi ve çıktıya ayırmaz, bu nedenle tahmin
   iki fiyatın ortalamasını kullanır.

Fiyat arama sırası: `OPENCODE_SCHEDULER_MODEL_PRICES` (JSON) → OpenCode
kataloğu → yerleşik tablo → 1M token başına $3. Yerel sağlayıcılar (Ollama,
LM Studio) ve `*-free` modeller sıfır maliyetlidir.

| Değişken | Anlamı |
| --- | --- |
| `OPENCODE_SCHEDULER_WHAT_IF_MODELS` | açık JSON listesi, seçimi değiştirir |
| `OPENCODE_SCHEDULER_MODEL_PRICES` | açık fiyatlar, örneğin `{"openai/gpt-4o": 2.5}` |
| `OPENCODE_SCHEDULER_MODELS_CACHE` | başka bir `models.json` yolu |
| `OPENCODE_SCHEDULER_MODEL_SOURCE=static` | OpenCode'u asla çağırma, yalnızca yerleşik değerleri kullan |

OpenCode'a erişilemezse, blok yerleşik listeye ve
fiyatlara geri döner, böylece pano çalışmaya devam eder.

## API

`get_analytics`, `report.savings` döndürür:

| Alan | Değer |
| --- | --- |
| `kind` | her zaman `estimate` |
| `savedUsd` | tahmini tasarruf, USD |
| `runs` | karşı olgusal içindeki çalıştırmalar |
| `tokens` | bu çalıştırmalardaki token'lar |
| `actualCostUsd` | aynı çalıştırmaların kayıtlı maliyeti (genellikle 0) |
| `totalCostUsd` | penceredeki tüm çalıştırmaların kayıtlı maliyeti |
| `verificationCostUsd` | penceredeki benzersiz kapı/eval kontrollerinin maliyeti |
| `verificationCache` | `{ checks, unique, hits, misses, evicted, costUsd, receipts, costPerCheckUsd, maxEntries }` |
| `netEconomyUsd` | `savedUsd - totalCostUsd - verificationCostUsd` |

### Denetlenebilir makbuzlar (DEEP-1)

Her kontrol, `verificationCache.receipts` içinde bir `VerificationReceipt` üretir:
`index` (gönderim sırası), `key` (kanonik gate/prompt/inputs'un SHA-256'sı),
`decision` (`hit`, `miss` veya `evicted`), `costUsd` (bir hit için 0) ve
bir tahliye için `evictedKey`. Hem `verificationCache` hem de `netEconomyUsd`
bu makbuzlardan `recomputeSavingsFromReceipts()` aracılığıyla yeniden üretilebilir;
`test-budget.mjs`, sabit bir fikstürde `recompute(receipts) === report.savings` olduğunu
ve kurcalanmış bir makbuzun değişmezi bozduğunu doğrular.
| `referenceCostPer1kTokensUsd` | referans fiyat |
| `methodologyUrl` | bu sayfaya bağlantı |
| `byTask` | ayrıştırma `{ taskName, runs, tokens, savedUsd }` |

Metodoloji, `test-savings.mjs` (doğrulama önbelleği ve net-ekonomi
regresyonları dahil) ve `test-budget.mjs` (ANALYTICS maruziyeti ve MCP/RPC kablolaması)
içindeki sabit verilere karşı doğrulanır.
