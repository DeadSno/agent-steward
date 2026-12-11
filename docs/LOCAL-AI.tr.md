# Yerel asistan (triage)

Translations: [English](LOCAL-AI.md) · [Русский](LOCAL-AI.ru.md) · [中文](LOCAL-AI.zh.md) · [Türkçe](LOCAL-AI.tr.md).

Yerel asistan, çalışma sonuçları için isteğe bağlı ve tamamen çevrimdışı bir sınıflandırıcıdır.
Bir çalışma bittiğinde, planlayıcı yerel bir modeli çalıştırma sonucunu (kalite, zaman aşımı,
izin, ağ, bilinmiyor) sınıflandırmak ve kararı triage denetimine yazdırmak için kullanabilir.
**Opt-in**dir: bir model mevcut olmadığında planlayıcı önceki gibi tam olarak çalışmaya devam eder
ve bildirimler hiçbir zaman engellenmez.

Triage, kendi başına bir planlayıcı özelliği değildir — yalnızca bildirimleri etkiler. Çalışma
durumunu, yeniden denemeleri, Kalite Kapılarını, DAG bağımlılıklarını veya geçmişi hiçbir zaman
değiştirmez.

## Nasıl çalışır

```
run finished ──► triage chain ──► notify / skip / log-only (shadow)
                    │
                    ├─ llm   — local model classifies the failure
                    └─ rules - built-in patterns (timeout, permission, network, quality, cost, task)
```

- `off` — triyaj yok; tüm bildirimler gönderilir (varsayılan).
- `rules` — yalnızca yerleşik kurallar. Hiçbir model, hiçbir ağ çağrısı.
- `llm` — yalnızca yapılandırılmış yerel model.
- `auto` — önce model, ardından kurallar motoru (önerilen).

Kural semantiği: `rules` atlanırsa (`undefined`), yerleşik kural seti
etkindir. Açıkça boş bir dizi (`rules: []`) kurallar motorunu tamamen devre dışı
bırakır. Boş olmayan özel bir dizi yerleşik seti değiştirir; onu genişletmez.

### Yerleşik kurallar

Yerleşik set hataları metin, durum, maliyet ve görev adına göre sınıflandırır. Tüm
yerleşik kurallar yalnızca bildirimdir: hiçbir bildirim bastırmazlar.

| Kural | Eşleşme | Şiddet |
| --- | --- | --- |
| `error-timeout` | hata metnindeki timeout / deadline | high |
| `error-permission` | permission denied, access denied, forbidden | high |
| `error-network` | connection refused/reset, DNS, network error | high |
| `error-quality` | Quality Gate, failed tests, failed build, lint | high |
| `cost-high` | `costUsd >= 1` | high |
| `task-important` | görev adı deploy, release, publish, production, backup, restore veya migration içeriyorsa | high |
| `status-error` | durum `error` | high |
| `status-partial` | durum `partial` | medium |
| `status-success` | durum `success` | low |

Özel bir dizi yerleşik seti değiştirir. Örneğin, bu yapılandırma gürültülü
gece çalıştırmalarını bastırır ve 5 $ veya daha fazla maliyetli çalıştırmaları
yüksek olarak işaretler:

```json
"notifications": {
  "triage": {
    "mode": "rules",
    "rules": [
      { "id": "skip-nightly", "field": "task", "operator": "contains", "value": "nightly", "action": "skip", "priority": 50 },
      { "id": "expensive", "field": "cost", "operator": "gte", "value": 5, "severity": "high", "priority": 90 }
    ]
  }
}
```

Sonuç, sabit bir JSON şemasına karşı doğrulanır. Geçersiz JSON, ulaşılamayan uç nokta, zaman aşımı veya düşük güven tümü kurallar motoruna (fail-open) geri düşer. `fallback: "notify"` ile planlayıcı kurallar adımını atlar ve bildirimi yerine getirir. Eski ad `"skip"` hâlâ kabul edilir ve `"notify"` olarak normalize edilir.

Model yalnızca bir çalışmayı **sınıflandırır**: geçerli bir karar tek başına hiçbir zaman bildirimi bastırmaz. Teslimi yalnızca `action: "skip"` içeren eşleşen bir kural bastırabilir. Bu kasıtlıdır: belirsiz küçük bir model gerçek bir arızayı gizleyemez.

## Teslim gecikmesi (asenkron triyaj)

`llm` ve `auto` modlarında triyaj asenkron çalışır. `record-history` bildirimi anında iletir ve model çağrısı için ayrık bir işçi başlatır; işçi kararı `audit_log`'a `async: true` ile yazar. Yapılandırılan `timeoutMs`, bu arka plan isteğine uygulanır, teslimata değil: 40 saniye süren soğuk bir model webhook'u, zincir tetikleyicilerini veya görev kilidini geciktiremez.

Yalnızca `rules` modu senkron triyaj yapar, çünkü bildirim bastıran tek şey kurallardır. `llm`/`auto` modlarında model ve kurallar geri düşümü tavsiye niteliğindedir: bildirim zaten gönderildi, bu yüzden `audit` içindeki `action: "skip"` “atlandı” anlamına gelir, “bastırıldı” anlamına gelmez. Kuralların gerçekten teslimi bastırması gerekiyorsa `rules` modunu kullanın. GUI, bir model modu seçildiğinde bu uyarıyı gösterir.

Gölge modda işçi `shadow: true` ve `suppressed: false` kaydeder, böylece gölge raporu triyaj kararlarının güvenli bir önizlemesi kalır.

## Gereksinimler

- [Ollama](https://ollama.com/) yerel olarak çalışıyor, ya da herhangi bir OpenAI uyumlu sunucu (`baseUrl` `/v1` ile bitiyorsa OpenAI protokolüne geçilir).
- Çekilmiş bir model, örneğin `qwen3:4b`.
- Model indirildikten sonra internet erişimi gerekmez.

```bash
ollama serve
ollama pull qwen3:4b
```

## Yapılandırma

Triage ayarları `notifications.triage` altında bulunur ve GUI yan panelinden ("Local assistant") veya `manage_local_ai` agent aracından düzenlenir.

Panel, **Bağlantıyı test et** yanında kalıcı bir bağlantı durumu gösterir:
gri "denetlenmediği" anlamına gelir, kehribar "denetleniyor", yeşil
"bağlı", kırmızı "bağlantı yok" ve sağlayıcı hatası. Test, bir sentetik
sınıflandırma isteği gönderir (kaydedilmez) ve modeli, protokolü ve gecikmeyi
bildirir. Durum, `mode`, `baseUrl` veya `model` değiştiğinde sıfırlanır, böylece
eski bir yeşil yeni bir uç noktayı gizleyemez. Kırmızı bir durum hiçbir zaman
bildirimleri engellemez: `llm`/`auto` triyaj asenkron ve hata durumunda açık
çalışır.

| Ayar | Değerler | Varsayılan | Anlam |
| --- | --- | --- | --- |
| `mode` | `off` / `rules` / `llm` / `auto` | `off` | Triage stratejisi. |
| `baseUrl` | URL | `http://127.0.0.1:11434` | Ollama veya OpenAI uyumlu uç nokta. |
| `model` | string | `""` | Model kimliği, örneğin `qwen3:4b`. |
| `timeoutMs` | 1000..120000 | `60000` | `llm`/`auto` için arka plan istek zaman aşımı süresi; teslimatı geciktirmez. |
| `fallback` | `rules` / `notify` | `rules` | Model başarısız olduğunda veya emin olmadığında davranış. |
| `confidenceThreshold` | 0..1 | `0.6` | Minimum model güveni; altında ise yedek (fallback) uygulanır. |
| `shadow.enabled` | boolean | `true` | Bildirimleri bastırmadan kararları günlüğe yaz. |
| `shadow.days` | 1..365 | `14` | Gölge dönemi uzunluğu. |
| `shadow.startedAt` | ISO string / null | `null` | Gölge döneminin başlangıcı; `null` onu yeniden başlatır. |

`fallback: "skip"` `notify` için eski bir takma ad olarak kabul edilir ve yükleme sırasında normalize edilir, böylece eski ayarlar düzenleme gerektirmeden çalışmaya devam eder.

## Mesaj özeti

`notifications.summary` bildirimi Telegram ve OS bildirimleri için en fazla üç kısa satıra dönüştürür. Aynı Ollama/OpenAI uyumlu sağlayıcı kullanılır, ancak istek triajdan bağımsızdır ve kendi zaman aşımı süresine sahiptir.

| Ayar | Değerler | Varsayılan | Anlam |
| --- | --- | --- | --- |
| `summary.enabled` | boolean | `false` | Şablon mesajı yerine model özetini kullanın. |
| `summary.maxLines` | 1..3 | `3` | En fazla satır sayısı. |
| `summary.maxCharsPerLine` | 20..500 | `120` | Satır başına sert kesme. |
| `summary.timeoutMs` | 1000..120000 | `8000` | Özet isteği zaman aşımı süresi. |

Model, kesin JSON `{"lines": ["...", "..."]}` biçiminde yanıt vermelidir. Herhangi bir
başarısızlık — sağlayıcı yok, HTTP hatası, zaman aşımı, geçersiz JSON veya şema —
belirli bir kısaltmaya düşer: durum ve görev adı, hata metni, ardından çalışma
süresi, jeton ve maliyet. Özet hiçbir zaman bildirimi engeller veya atlamaz:
teslimat en fazla `timeoutMs` süreyle bekler.

## Ajentten triyajı yönetme

`manage_local_ai` aracı üç eyleme sahiptir.

Güncel durumu okuyun:

```json
{ "action": "get" }
```

Bir veya daha fazla alanı güncelleyin (mevcut ayarlarla birleştirilir):

```json
{
  "action": "update",
  "mode": "auto",
  "baseUrl": "http://127.0.0.1:11434",
  "model": "qwen3:4b",
  "timeoutMs": 60000,
  "fallback": "rules",
  "confidenceThreshold": 0.6,
  "shadow": { "enabled": true, "days": 14 }
}
```

Aşağıdaki yapılandırılmış modelle (veya kaydetmeden bir aday yamayla) karşı tek bir sınıflandırma isteği gönderin:

```json
{ "action": "test", "model": "qwen3:4b", "timeoutMs": 60000 }
```

`get` ve `update` bir özet döndürür: `mode`, `baseUrl`, `model`, `timeoutMs`,
`fallback`, `confidenceThreshold`, `rules` (aktif kural sayısı veya `null`),
`shadow`, `llmReady`, `shadowActive` ve `protocol` (`ollama` veya `openai`).

## RAM'e göre model seçimi

Sınıflandırıcı küçük, yapılandırılmış bir görevdir: 4B model genellikle yeterlidir. Aşağıdaki
benchmark, mevcut makine için bir seviye (tier) yazdırır.

| RAM | Tier | Önerilen model | Notlar |
| --- | --- | --- | --- |
| < 8 GB | rules-only | `qwen3:0.6b` | `mode: "rules"` tercih edin; çok küçük bir model yavaş olabilir. |
| 8–15 GB | light | `qwen3:1.7b` | Hızlı, daha düşük doğruluk. |
| 15–30 GB | balanced | `qwen3:4b` | Önerilen varsayılan. |
| > 30 GB | max | `qwen3:8b` | Daha iyi doğruluk, daha fazla gecikme. |

## Bir makineyi benchmarklamak

`scripts/bench-local.mjs`, yapılandırılmış model için gecikmeyi, şema geçerliliğini ve
verimliliği (token/s) ölçer. Planlayıcıyla aynı triyaj promptunu ve JSON şemasını yeniden
kullanır.

```bash
npm run bench:local -- --model qwen3:4b --runs 3
npm run bench:local -- --model qwen3:4b --runs 5 --out bench.json
```

Seçenekler: `--base-url`, `--model`, `--runs` (1..50), `--timeout` (1000..600000),
`--out`, `--help`.

Rapor, kalabalıklaştırma sonuçlarına uygun, sürümlü bir JSON zarfıdır (`schemaVersion: "1"`):

```json
{
  "schemaVersion": "1",
  "generatedAt": "2026-11-15T12:00:00.000Z",
  "available": true,
  "machine": { "platform": "win32", "arch": "x64", "cpu": "…", "cpuCount": 16, "ramGb": 15.9, "nodeVersion": "v24.21.0" },
  "tier": { "id": "balanced", "recommendedModel": "qwen3:4b", "reason": "…" },
  "model": "qwen3:4b",
  "runs": 3,
  "metrics": {
    "schemaValid": 3,
    "schemaValidRate": 1,
    "jsonValid": 3,
    "jsonValidRate": 1,
    "avgLatencyMs": 23785,
    "p95LatencyMs": 26904,
    "avgTokPerSec": 28.7,
    "p95TokPerSec": 28.98
  },
  "results": []
}
```

Çıkış kodları: `0` en az %70 yanıtlar şema geçerliyse, `1` aksi halde,
`2` uç nokta veya model kullanılamadığında (JSON rapor yine de
`available: false` ile yazılır).

## Kararlılık benchmarkı (ST-95.1, 2026-12-09)

**ID:** W2D-ST95-20261209. **Kaynak:** canlı `scheduler.db` → `gate_outcomes`, sorgu 2026-12-09T13:30Z; çalıştırma ID'leri `reports/waves/WAVE-2d-report.md` içinde.

**Model ve pencere:** `ollama/hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`, Windows x64 / Node v26.4.0 / yerel Ollama; deney penceresi 2026-12-09T06:47:10.751Z…13:18:55.479Z (UTC). Tablodaki tüm rakamlar bu tek penceredendir; 2026-12-08 denetim anlık görüntüsü veya diğer dönemler karıştırılmaz.

**Yöntem:** payda = açık `firstPass` alanına sahip gate satırları (yeni 53 satırın 53'ü); `pass` = `verdict='pass'`; `first_pass` = pass, `firstPass=1` ve deneme 1. Ölçüm aracında yükseltme ve düşürme kapatıldı, dolayısıyla her çalıştırma tek objektif gate üretti. Token ve `cost_usd` aynı ledger satırındandır (B-1).

| Görev sınıfı | Gate | Pass | first_pass_rate | Token |
|---|---:|---:|---:|---:|
| triage | 18 | 4 | %22,2 | 82.800 |
| read_only | 17 | 13 | %76,5 | 120.583 |
| patch | 18 | 18 | %100 | 91.880 |
| **Toplam** | **53** | **35** | **%66,0** | **295.263** |

Her rakam: yukarıdaki penceredeki `gate_outcomes`, okuma 2026-12-09T13:30Z. Gözlenen `cost_usd` = `$0.00` (yerel çıkarım); karşı-olgusal `tokens/1000 × $0.01` = `$2,95`, [SAVINGS.md](SAVINGS.md#methodology) uyarınca bir tahmindir, **kaydedilmiş dolar tasarrufu değildir**. README'deki ~397 gate'lik geçmiş örnek farklı bir penceredendir ve burada karşılaştırılmaz.

**Sınırlar:** sınıflar çakışmayan alt aralıklarda sırayla çalıştırıldı (triage 06:47–06:55Z, read_only 06:57–13:07Z, patch 13:07–13:18Z). Tablo tek makinede tek oturumun betimlemesidir, kontrollü sınıf karşılaştırması değildir; modeller veya dönemler arası iddia yoktur. Aşağıdaki A/B tablosu 13:19–13:25Z'de ayrı bir gate gecikmesi kontrolüdür ve bu oranlara dahil edilmez.

## Gölge mod

Gölge mod, triajı değerlendirmenin güvenli yoludur. Kararlar kalıcı
denetim günlüğüne (`audit_log`, eylem `triage.decision`) yazılır, ancak
bildirim hiçbir yerde bastırılmaz. `llm`/`auto` modunda hüküm, teslimattan
sonra asenkron olarak gelir; `rules` modunda teslimattan önce hesaplanır.
`mode: "auto"` moduna geçmeden önce gölge raporu kontrol edin: kaç bildirimin
atlanacağını ve bunların arasında yanlış pozitif olup olmadığını gösterir.

Günlük yeniden başlatmalardan sonra da ayakta kalır ve kısa ömürlü
`record-history` sürecinde çalışır, eski bellek tabanlı sayaçlardan farklıdır.
Bireysel kararları `get_audit_log` ile okuyun (`action: "triage.decision"`);
rapor ayrıca `rpc.get_shadow_report` olarak da mevcuttur (son 50 karar dahil).
Rapor, yapılandırılan gölge penceresi `[startedAt, startedAt + days]` kapsamındadır;
sıfırlanması yalnızca gölge satırlarını siler ve sıradan karar geçmişini
korur.

`mode: "auto"`, `shadow.enabled: true` ve `shadow.days: 14` ile başlayın. Dönem
sonrası gölge raporunu inceleyin ve yalnızca sonra gölge modunu kapatın.

## Sorun Giderme

| Belirti | Sebep | Çözüm |
| --- | --- | --- |
| `connection refused` / `fetch failed` | Ollama çalışmıyor | `ollama serve` |
| `model not found` | Model çekilmedi | `ollama pull <model>`, ardından `ollama list` kontrol edin |
| İstekler zaman aşımına uğruyor | Model makine için çok büyük veya bağlam çok uzun | Model katmanını düşürün, `timeoutMs`'i artırın, bağlamı sınırlandırın (aşağıda) |
| `manage_local_ai` `get` içinde `llmReady: false` | Uç nokta veya model kullanılamıyor | `baseUrl` ve `model` değerlerini kontrol edin |
| İlk yanıt çok yavaş | Model soğuk yükleme | Modeli bir kez çalıştırarak ısıtın; benchmark sabit durum sayılarını gösterir |
| Modelden geçersiz JSON | Model çok küçük veya prompt kayması | Daha büyük bir model kullanın veya `mode: "rules"` kullanın |

### OLLAMA_CONTEXT_LENGTH

Ollama varsayılan olarak büyük bir bağlam penceresi tahsis eder; bu RAM
tüketir ve CPU çıkarımını yavaşlatır. Triaj için kısa bir bağlam yeterlidir.
Sunucuyu başlatmadan önce ortam değişkeninde ayarlayın:

```bash
# Windows (PowerShell)
$env:OLLAMA_CONTEXT_LENGTH = "2048"
ollama serve
```

```bash
# Linux / macOS
OLLAMA_CONTEXT_LENGTH=2048 ollama serve
```

Ollama'yı değişkeni değiştirdikten sonra yeniden başlatın. Model yine de uymuyorsa
daha küçük bir tier seçin veya `mode: "rules"` kullanın.

## Limitler

- Triage yalnızca bildirimleri etkiler. Çalıştırma sonuçlarını asla yeniden yazmaz.
- Model yerel olarak çalışır; promptlar ve loglar üçüncü bir tarafa gönderilmez.
- Eksik bir model planlamayı asla engellemez: kurallar veya doğrudan teslimat devreye girer.
- Sınıflandırıcı kasıtlı olarak tutucu davranır. Şüphe durumunda bildirim teslim edilir (fail-open).
- Benchmark tek bir makineyi ölçer; sonuçlar diğer donanımlar için bir garanti değildir.
