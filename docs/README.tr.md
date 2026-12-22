# agent-steward

Translations: [English](../README.md) · [Русский](README.ru.md) · [中文](README.zh.md) · [Türkçe](README.tr.md).

> Yerel öncelikli ajan orkestrasyon çerçevesi — coding ajanları için yerel süpervizör — güncel giriş noktası olarak OpenCode V1 (≥ 1.18.29)/V2 eklentisi. **Ürünün odağı Hybrid Gate Router**: nesnel kapılar, yerel modeller ve bulut harcama tavanları ve token bütçeleri, yerel kalınacağına veya buluta yükseltileceğine karar verir; cron, tek seferlik çalıştırmalar, DAG boru hatları, matris derlemeleri, SQLite geçmişi ve tek bir yerel web paneli de vardır. Aynı çekirdek ayrıca MCP, CLI ve bağımsız modda da kullanılabilir. Windows, macOS ve Linux üzerinde çalışır. Ücretsiz ve açık kaynak (MIT).

[![CI](https://github.com/DeadSno/agent-steward/actions/workflows/ci.yml/badge.svg)](https://github.com/DeadSno/agent-steward/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/agent-steward.svg)](https://www.npmjs.com/package/agent-steward)
[![npm downloads](https://img.shields.io/npm/dm/agent-steward.svg)](https://www.npmjs.com/package/agent-steward)
[![license](https://img.shields.io/npm/l/agent-steward.svg)](../LICENSE)
[![node](https://img.shields.io/node/v/agent-steward.svg)](../package.json)
[![MCP Registry](https://img.shields.io/badge/MCP%20Registry-v0.1.5-blue)](https://registry.modelcontextprotocol.io/v0.1/servers?search=agent-steward)

> Yayınlanan sürüm: **0.1.5** (npm `latest` ve Resmi MCP Kaydı `isLatest`, `v0.1.5` etiketiyle 20.12.2026 tarihinde yayınlandı). Önceki yayınlanan sürüm **0.1.4** (15.12.2026). Rozet canlı bir kayıt sorgusu değil, statik bir etikettir; sürümü yayın kontrol listesi tarafından güncellenir.

**Watch → [Tartışmalar](https://github.com/DeadSno/agent-steward/discussions) → [Sorunlar](https://github.com/DeadSno/agent-steward/issues)** — sürümler için depoyu takip edin, sorularınızı Tartışmalar'da sorun ve hataları Sorunlar üzerinden bildirin.

![Panel turu (demo verileri): istatistikler ve DAG, görevler ve geçmiş, analizler, yerel model ekonomisi](./demo/dashboard-tour.gif)

_Panel turu 2026-12-11 tarihinde `scripts/demo-dashboard.mjs` tohum demo verileriyle kaydedildi (gerçek görevlere dokunulmadı)._

## İş akışınızda deneyin

Üç tek-prompt başlangıç noktası — el yazısı yapılandırmaya gerek yok:

1. **Günlük rapor** — “'morning-report' görevini her gün 09:00'da planla: dünkü git commit'lerini özetle ve raporu ~/reports/ adresine yaz.” Görev, yerel OS planlayıcısına kaydedilir ve OpenCode kapalıyken bile çalışır; panel zaman çizgisinden izleyin.
2. **Kapılı pipeline** — “Yerel model testleri düzeltsin, kapı `npm test` olsun, yalnızca kapı başarısız olursa buluta yükselt.” Yükseltme, modelin görüşüne değil kapı artefaktına göre yapılır; her karar SQLite'a kaydedilir.
3. **Depolar arası matris** — “Bu kontrolü tüm çalışma alanlarımda paralel çalıştır ve ilk başarısızlıkta dur.” Tek şablon, çalışma alanı başına ayarlar ve tam matris kararına sahip bir toplayıcı görev.

Ekran görüntüsü yerine bayt mı? Kaydedilmiş terminal + HTTP demo transkripti: [demo-dashboard-transcript.md](../reports/demo-dashboard-transcript.md).

---

## 60 saniyelik hızlı başlangıç

```bash
npx -y agent-steward@latest install
```

OpenCode'yi V1'de yeniden başlatın veya V2'de yapılandırmayı yeniden yükleyin. Ardından ajanı ilk işinizi planlamaya davet edin — tek bir çağrı yeterlidir:

> "morning-report" adlı bir görev planlayın; her gün 09:00'da çalışsın ve şu promptla çalışsın: "Dünki git commit'lerini özetle ve raporu ~/reports/ adresine yaz."

Paneli açarak çalışmasını izleyin: görev oluşturulduğunda ajan URL'yi yazdırır (varsayılan `http://localhost:3782`), ya da daha sonra `get_dashboard_info` ile isteyin. OpenCode'yi kurmadan önizleme mı istiyorsunuz? `node scripts/demo-dashboard.mjs`, aynı adreste demo verisiyle paneli başlatır.

## Ne elde edersiniz

| Alan | Ne elde edersiniz |
|---|---|
| Planlama | cron ifadeleri, `runAt` / `delaySeconds` ile tek seferlik çalıştırma, yerel OS planlayıcı (Windows / macOS / Linux), IANA saat dilimleri, duraklat/kaldır, oturum sürekliliği (`new` / `reuse` / `last` ve `sessionMaxRuns` temizliği) |
| Güvenilirlik | kilid dosyası ile üst üste binme koruması, sert sonlandırma ile zaman aşımı, gecikmeli yeniden denemeler, çökme kurtarma |
| Kalite | Quality Gate komutu, önce/sonra hook'ları, görev başına izinli/engelli araç listeleri |
| Hibrit yönlendirme ve yerel modeller | Capability Map ve Hybrid Gate Router, nesnel kapı sonuçlarına göre local/cloud/review seçer; yerel model profili/probe'u, VRAM gölge seçimi, bulut harcama tavanları, token bütçeleri ve %80/%100 harcama uyarıları; her çalışmada karar izi (farklı görevlerde shadow-win'e kadar enforce kapalı) |
| Orkestrasyon | `dependsOn` DAG'ı, `nextTaskOnSuccess` / `nextTaskOnError` zincirleri, matris yayılımı (paralel/sıralı, `continue`/`stop`, eşzamanlılık, çalışma alanı başına üst ayarlar, toplayıcı görev) |
| Tetikleyiciler | cron, tek seferlik, git commit'leri, dosya değişiklikleri, MCP olayları, gelen webhook'lar (`POST /api/hooks/:task` ile HMAC) |
| Çoklu depo | yol doğrulaması olan çalışma alanları, çalışma alanı başına çalıştırma, tek ebeveyn görev üzerinde matris |
| Gözlemlenebilirlik | SQLite geçmişi, metrikler (süre, token, maliyet), JSONL çalışma günlüğü, Prometheus `/metrics`, OTLP dışa aktarımı, 14 günlük analitik ve CSV/JSON dışa aktarımı olan yerel panel |
| İşletme | kuru çalıştırma önizlemesi, dışa aktarma/içe aktarma, şablonlar, bildirimler (webhook, Telegram, yerel OS bildirimleri), sessiz saatler, şifreli sırlar, denetim günlüğü |
| Arayüzler | OpenCode GUI paneli, web paneli, 37 ajan aracı, yerleşik ajan becerisi |

Her şey kendi makinenizde çalışır. SaaS yok, telemetri yok, hesap yok. Tek GUI yüzeyi yerel web panelidir; CLI, MCP ve ajan araçları GUI dışı giriş noktalarıdır.

## Dürüst sayılar ve demo (2026-12-09)

Kaynak: 2026-12-09'da alınan yerel SQLite `gate_outcomes`/`history` anlık görüntüsü (denetim anlık görüntüsü 2026-12-08); yöntem [SAVINGS.md](SAVINGS.md#methodology) ve [LOCAL-AI.md](LOCAL-AI.md) içinde. Node.js ≥ 22.22 gerekir (`engines.node >=22.22.0`), çünkü `node:sqlite` ve chokidar 6 bunu ister.

| İddia | Dürüst değer | Nasıl ölçülür |
|---|---|---|
| Objektif gate'ler | ~400 | 2026-12-08 ledger anlık görüntüsünde 397 karar; model kendi kendini raporlamıyor |
| İlk-geçiş sinyali | ≈ %37,8 | Aynı örneklemde 150 pass / 397 karar; eski satırlarda ayrı `firstPass` yok, bu bir pass-rate vekilidir, sertifikalı ilk-geçiş metriği değildir |
| İsraf | `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` içinde yoğunlaşıyor | Aynı pencerede modele göre objektif gate başarısızlıkları; dışa vurum yok |
| Tasarruf | pencere başına kuruş | [SAVINGS.md](SAVINGS.md#methodology) içindeki `tokens/1000 × $0,01` referans karşı-olgusu; tahmindir, kaydedilmiş dolar değildir |

Mekanizmayı ve oranı yayımlıyoruz, **dolar tasarrufu vaadi değil**.

**Hibrit kanıtı (2026-12-20):** aynı 8 görevlik derlemede üç ücretli tekrar (`reports/hybrid-pareto-0.2.json`, generatedAt `2026-12-20T14:37:27.062Z`, kol başına 24 çalışma): always-cloud 24/24 kabul etti, router 24/24 kabul etti, first-pass 18/24 ve tam maliyet %62,6 daha düşük; üç deneyin toplam bulut harcaması $0.576136. Bu, tekrarlar üzerinde geçilmiş bir kill-gate'tir, **keyfi görevler için vaat değildir**: kapıyı geçmek anlamsal doğruluk demek değildir, tüm yerel hatalar 600 s infra zaman aşımıdır ve Router v2 enforce, farklı görevlerde shadow-win'e kadar kapalıdır (HYB-1.6). HYB-1.5 daha sonra bu tekrarlarda shadow-win aldı (Brier 0,2588'e karşı 0,2658); bu da enforce'u açmaz.

Adapter #1 (Claude Code): yerel mod canlı bir duman testiyle doğrulandı; bulut modu sözleşme testleriyle kapsanıyor; canlı bulut duman testi henüz yapılmadı. Görev sınıfı (`taskType`), görev adından değil araç politikası/profilden türetilir (ST-135). Adapter #2 (Codex CLI): yerel `--oss` modu (Ollama/LM Studio) canlı duman testiyle doğrulandı; oss modunda açık model zorunludur.

Demo dizisi — install → pipeline → local step → gate → escalation → savings — OpenCode kurmadan çalışır:

```bash
npx -y agent-steward@latest install --dry-run
node scripts/demo-dashboard.mjs
```

Demo verisini izlemek için `http://localhost:3782` adresini açın; panel tek GUI'dir.

### Dil

Arayüz Rusça, İngilizce, Basitleştirilmiş Çince ve Türkçe'de gelir. Varsayılan olarak dil seçici **Auto**'dur ve OpenCode arayüz dilini takip eder; çözülen yerel dil bildirimler, özetler ve panel tarafından kullanılır. Anahtar yeniden başlatmadan uygulanır. Rusça ve İngilizce panelde tamamen yerelleştirilmiştir; Çince ve Türkçe panelde şu anda İngilizceye düşer. Ajan araç açıklamaları ve şemaları tasarım gereği İngilizce kalır.

Kataloglar `locales/ru.json`, `locales/en.json`, `locales/zh.json` ve `locales/tr.json` dosyalarında bulunur; her anahtarın dört dosyada da olması gerekir, yoksa CI başarısız olur. Belgeleme arayüz yerelleştirmesinden ayrıdır: İngilizce belgeler birincil kaynaktır, Rusça (`docs/README.ru.md`), Basitleştirilmiş Çince (`docs/README.zh.md`) ve Türkçe (`docs/README.tr.md`) çevirileriyle birlikte gelir. Her ürün belgesi dört dilde de yayınlanır.

## Kurulum

OpenCode V1 ≥ 1.18.29 veya V2 ve Node.js 22.22+ gerektirir (`node:sqlite` ve chokidar 6 için 22.22+ gerekir). Sürüm desteği ve V1/V2 kapsamı için [COMPATIBILITY.md](COMPATIBILITY.md) dosyasına bakın (RPC yalnızca V2'de; ayrı bir TUI giriş noktası yoktur).

### Tek komut (önerilen)

```bash
npx -y agent-steward@latest install
```

Bu, Node.js'nin 22.22+ sürümünde olduğunu doğrular, paketi `npm install --engine-strict agent-steward` komutuyla (ve `npm_config_engine_strict=true` ile, böylece bir kullanıcı `.npmrc` motor kontrolünü zayıflataamaz) kurar ve `"agent-steward"` değerini `opencode.jsonc` dosyasındaki doğru anahtarına ekler — V2'de `plugins`, V1'de `plugin`. Yorumlar korunur ve tekrarlanan çalıştırmalar girişin çoğaltılmasını önler. Satır, yapılandırmadan otomatik algılanır veya varsayılan olarak V2 kullanılır; `--line 1` / `--line 2` ile değiştirilebilir veya başka bir dosyaya `--config <path>` ile işaret edilebilir.

Ağ çağrısı veya yazma yapmadan planı önizleyin:

```bash
npx -y agent-steward@latest install --dry-run --json
```

Çıkış kodları: `0` — başarı, `1` — Node.js 22.22 altında, npm hatası veya yapılandırma hatası, `2` — geçersiz argümanlar. V2'de yapılandırma otomatik yeniden yüklenir (`/reload` gerekirse); V1'de OpenCode'yi yeniden başlatın.

### Satıra göre yapılandırma anahtarı

| OpenCode satırı | `opencode.jsonc` içindeki anahtar |
|---|---|
| V1 (`1.18.29`–`1.19.x`) | `"plugin": ["agent-steward"]` |
| V2 (`≥ 2.2.7`) | `"plugins": ["agent-steward"]` |

Satırınızın anahtarını kullanın; ikisini de eklemenize gerek yoktur. V2'de CLI bunu sizin için de yapabilir: `opencode plugin add agent-steward`.

V1 — elle yapılandırma:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugin": ["agent-steward"]
}
```

V2 — eşdeğer manuel yapılandırma:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["agent-steward"],
  "experimental": {
    "schedules": false
  }
}
```

`automations: false` (OpenCode 2.4+; eski sürümler: `experimental.schedules: false`) yerleşik OpenCode automations/planlayıcısını devre dışı bırakır; böylece ajan bu eklentinin araçlarını yerleşik görev araçlarıyla karıştırmaz. OpenCode 2.x'te yapılandırma değişiklikleri otomatik yeniden yüklenir; değişiklik algılanmazsa `/reload` kullanın. 1.x'te yapılandırma düzenledikten sonra OpenCode'ı yeniden başlatın. Ayrı bir TUI giriş noktası yoktur: tek GUI yüzeyi, `src/server.ts` tarafından sunulan yerel web panelidir.

### Kaynaktan

```bash
git clone https://github.com/DeadSno/agent-steward.git
cd agent-steward
npm install
npm run build
```

## Diğer giriş noktaları

### MCP sunucusu

Aynı çekirdek, stdio üzerinden standart bir MCP sunucusudur: `agent-steward mcp` tüm 37 agent aracını ve `batch_call` taşıma yardımcısını, bir planlama en iyi uygulamaları kaynağını ve istemcisini açar. OpenCode gerekli değildir — herhangi bir MCP istemcisi bunu kullanabilir.

```json
{
  "mcpServers": {
    "agent-steward": {
      "command": "npx",
      "args": ["-y", "agent-steward", "mcp"]
    }
  }
}
```

Herhangi bir MCP istemcisi sunucuyu kullanabilir; OpenCode gerekli değildir.

### CLI ve bağımsız

CLI, boru hatlarını doğrular ve uygular, profilleri yönetir, panel sunucusunu çalıştırır ve taşınabilir derlemeleri dışa aktarır. Eklentiyle aynı SQLite deposunu ve görev modelini kullandığı için arayüzler arasında geçiş yapabilir, taşınma için göç yapmanıza gerek yoktur.

```bash
agent-steward pipeline validate opencode.pipeline.yaml
agent-steward pipeline apply opencode.pipeline.yaml --dry-run
agent-steward serve
```

[]() ve []() dosyalarını tam sözleşmeler için inceleyin.

## Dokümantasyon

**Buradan başlayın**

- []() — örneklerle tam özellik kataloğu.
- []() — 37 agent aracının, argümanlarının ve etkilerinin eksiksiz tablosu.
- []() — temel politikalar, görev başına üst ayarlar ve kapsam.
- []() — kapalı-OpenCode davranışı, oturum açma modu, sırlar, bildirimler ve kurtarma.
- []() — süreç modeli, modüller, arka uçlar, veri modeli.
- []() — kuzey yıldızı kavram: doğrulanabilir yerel öncelikli orkestrasyon.

**Operasyonlar**

- []() — pipeline-as-code: dosya biçimi, CLI, idempotent uygulama.
- []() — cron, systemd, launchd veya Task Scheduler'dan geçiş.
- [CROSS_PLATFORM.md](../CROSS_PLATFORM.md) ve []() — platform ve arka uç farkları.
- []() — güvenlik politikaları ve tanı kanalları.
- []() — kamuya açık skor kartı ve kalite barları.
- []() — “Saved $” tahmininin nasıl hesaplandığı.
- []() — yerel modeller, yönlendirme ve gün kapısı iş akışı.

**Çalıştırma ve kanıt**

- []() — çalışma sözleşmesinin açık spesifikasyonu.
- []() — yönlendirme, tırmanma ve yetenek haritası.
- [](), [](), []() — kapıyı geçen tarifler, doğrulanmış yanıtlar ve tek komutlu iskelet.
- []() — TTL, çöküş ve prompt-injection korumalarıyla dayanıklı yapılandırılmış bellek.

## Agent araçları

Agent, tam özellik setini alır — planlama, pipeline'lar, operasyonlar, gözlem ve yönetim alanını kapsayan 37 agent aracı. Argümanları ve etkileriyle eksiksiz tablo []() dosyasındadır.

Aynı kayıt, OpenCode eklentisini, MCP sunucusunu ve CLI köprüsünü besler. Araç açıklamaları ve şemaları tasarımı gereği İngilizce kalır; arayüz yerelleştirmesi araç sözleşmesini değiştirmez.

## Yetkiler

Planlanan agent çalıştırmaları `opencode run --auto` ile çalışır, bu yüzden araç politikaları açık olmalıdır. Küresel `permissions.defaultPolicy` ayarı temel politikayı seçer (`hybrid` varsayılan, ayrıca `secure` ve `legacy`); `deniedTools` her zaman kazanır ve boş olmayan `allowedTools`, yalnızca okuma dışı olmayan işlemler için izin listesidir.

Politika yalnızca **planlanan agent çalıştırmasını** yönetir. Eklentinin kendi araçları ve `qualityGate` / `beforeScript` / `afterScript` kabuk komutları dışında tutulur — bunları OpenCode araç yetkileriyle sınırlandırın. Tam tablo, kapsam ve önerilen desen için []() dosyasına bakın.

## SSS

Eklentinin uygun olup olmadığını belirleyen soruların kısa yanıtları:

- **OpenCode kapalıyken çalışır mı?** Evet, `cron` ve `once` için (yerel işletim sistemi planlayıcısı); `file`, `git`, `mcp-event` ve webhook tetikleyicileri eklenti sürecinin çalışmasını gerektirir.
- **Kimse oturum açmadığında görevler çalışır mı?** Sadece Windows'ta `runWhenLoggedOff: true` ile; Linux crontab oturum açmadan her zaman çalışır.
- **Verilerim nereye gider?** Hiçbir yere: SQLite, loglar ve ayarlar makinenizde kalır. Hiçbir telemetri yok.

Tam liste — Windows "Erişim reddedildi", Telegram, masaüstü bildirimleri, sessiz saatler, sırlar, denetim, `experimental.schedules`, diğer depolar — []() dosyasındadır.

## Topluluk ve keşif

- [npm paketi](https://www.npmjs.com/package/agent-steward) — sürümler ve kurulum talimatları.
- [OpenDock kataloğu](https://www.opendock.net/plugins/agent-steward/) ve [opencode.im listesi](https://opencode.im/plugin/agent-steward) — üçüncü taraf eklenti dizinleri.
- [GitHub Issues](https://github.com/DeadSno/agent-steward/issues) — hata bildirimleri ve özellik talepleri. Projeden bahsederken `DeadSno/agent-steward` ve npm bağlantısını kullanın: alakasız bir PyPI paketi aynı adla paylaşır.

## Geliştirme

```bash
npm install
npm run build        # tsc
npm test             # 172 test suites, 600+ checks
npm run test:en      # same suites with the English locale
```

`npm run test:chaos` `test/integration/test-chaos-dag.mjs` dosyasını ayrı ayrı çalıştırır; `test/integration/test-prod-install.mjs` de kendi script'i üzerinden çağrılır. `npm test` içindeki **166** sayısı, o scriptte listelenen test paketleriyle birebir eşleşir; diskteki her `test-*.mjs` dosyası en az bir npm script'i üzerinden erişilebilir.

`npm run test:en` tüm paketler için `OPENCODE_SCHEDULER_LOCALE=en` değerini ayarlar; değişken bir kullanıcı ayarı değil, servis kancasıdır. Detaylar için [CONTRIBUTING.md](../CONTRIBUTING.md) dosyasına bakın.

## Yol Haritası

- [ROADMAP.md](../ROADMAP.md) — sprint geçmişi ve yaklaşan sprintler.
- [ROADMAP-STRATEGY.md](../ROADMAP-STRATEGY.md) — konumlandırma ve 6 aylık plan.

## Lisans

[MIT](../LICENSE).
