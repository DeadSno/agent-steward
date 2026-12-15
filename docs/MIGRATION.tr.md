# Göç kılavuzu

Translations: [English](MIGRATION.md) · [Русский](MIGRATION.ru.md) · [中文](MIGRATION.zh.md) · [Türkçe](MIGRATION.tr.md).

Mevcut otomasyonları cron, systemd zamanlayıcılarından, launchd, Windows Görev Takvimi'nden veya başka bir zamanlayıcı eklentisinden `agent-steward` (eklenti kimliği
`opencode-windows-scheduler`) içine taşımak için nasıl yapılır.

- [Başlamadan önce](#before-you-start)
- [Cron / crontab'dan](#from-cron--crontab)
- [systemd zamanlayıcılarından](#from-systemd-timers)
- [launchd'dan](#from-launchd)
- [Windows Görev Takvimi'nden](#from-windows-task-scheduler)
- [Başka bir zamanlayıcı eklentisinden](#from-another-scheduler-plugin)
- [Toplu içe aktarma ve dışa aktarma](#bulk-import-and-export)
- [Doğrulama kontrol listesi](#verification-checklist)
- [Sık karşılaşılan hatalar](#common-pitfalls)
- [Geri alma](#rollback)

## Başlamadan önce

1. **Yükleme ve derleme.**

   ```bash
   npm install -g agent-steward
   ```

`opencode.json` dosyasına eklentiyi ekleyin ve OpenCode'yi yeniden yükleyin (V2 yapılandırmayı otomatik yeniden yükler; V1'de yeniden başlatın). OpenCode'nin yerleşik planlamaları etkinse, iki planlayıcının aynı işi çalıştırmaması için bunları kapatın.

2. **Node'u kontrol edin.** `node --version` 22.22+ olmalıdır (yerleşik SQLite sürücüsü 22.13'ten beri kararlıdır, chokidar 6 ise 22.22+ gerekir; bir zamanlar 26.4+ isteyen `@opentui/core` CUT-1'de kaldırıldı — bkz. [COMPATIBILITY.md](COMPATIBILITY.md)).

3. **Eski işleri sayım yapın.** Her iş için şunları yazın: ad, planlama, komut, çalışma dizini, ortam değişkenleri, zaman aşımı süresi ve "başarı"nın ne anlama geldiği. Sonuncusu Kalite Kapınız olur.

4. **Eski işleri henüz silmeyin.** İki planlayıcıyı birkaç gün yan yana çalıştırın, ardından eski girişleri kaldırın.

## cron / crontab'den

Cron ifadeleri uyumludur (beş alan). Farklar komuttadır.

**Önceki (crontab)**

```cron
0 2 * * * cd /srv/api && /usr/bin/git pull && /usr/bin/npm test >> /var/log/api.log 2>&1
```

**Sonra (agent aracı veya GUI)**

```json
{
  "name": "api-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/srv/api",
  "beforeScript": "git pull --ff-only",
  "prompt": "Inspect the repository, apply safe dependency updates, and explain every change you made.",
  "qualityGate": "npm test",
  "timeoutSeconds": 1800
}
```

Mapping tablosu:

| Cron kavramı | Scheduler karşılığı |
| --- | --- |
| `cd /path && command` | `workingDirectory` veya `workspaceId` |
| `>> file 2>&1` | log dosyası otomatik olarak yazılır (`logs/<task>.log`) |
| `&&` zincirleri | `beforeScript`, `prompt`, `qualityGate`, `afterScript` |
| çıkış kodu kontrolü | Quality Gate |
| `MAILTO` | webhook bildirimleri |
| `%` kaçışları | gerekmez; prompt'u normal metin olarak yazın |
| `@reboot` | desteklenmiyor; dosya/MCP tetikleyici veya sık bir cron kullanın |

Notlar:

- `@daily`, `@hourly` ve benzeri makrolar desteklenmiyor — `0 0 * * *`,
  `0 * * * *` ve benzeri ifadeleri yazın.
- `@reboot` ve `@yearly` için doğrudan karşılığı yoktur.
- Cron ortamları minimaldir. Wrapper, işletim sistemi scheduler girişinin
  kullanıcı ortamını devralır, etkileşimli kabuğunuzunkini değil. Mutlak yollar,
  `.bashrc`'tan gelen `PATH`'e güvenmekten daha güvenlidir.

## systemd zamanlayıcılarından

Eklenti Linux'ta kullanıcı crontab'ı üzerinden zamanlama yapar, bu nedenle systemd
takvim sözdizimi, göç sırasında cron ifadesine çevrilir.

**Önce**

```ini
# api-nightly.timer
[Timer]
OnCalendar=*-*-* 02:00:00
Persistent=true
```

```ini
# api-nightly.service
[Service]
WorkingDirectory=/srv/api
ExecStart=/usr/bin/npm run nightly
```

**Sonra**

```json
{
  "name": "api-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/srv/api",
  "prompt": "Run the nightly routine described in package.json and summarize the result.",
  "qualityGate": "npm test"
}
```

| systemd | Scheduler |
| --- | --- |
| `OnCalendar=*-*-* 02:00` | `0 2 * * *` |
| `OnUnitActiveSec=15min` | `*/15 * * * *` |
| `WorkingDirectory` | `workingDirectory` / `workspaceId` |
| `Environment=` | hook veya kullanıcı ortamında ayarlayın |
| `TimeoutStartSec` | `timeoutSeconds` |
| `Persistent=true` | kaçırılan cron pencereleri bir sonraki başlatmada telafi edilir (bkz. `src/core/catch-up.ts`) |
| `Requires=` / `After=` | `dependsOn` |

Eski birimleri yalnızca yeni görev en az bir kez başarıyla çalıştıktan sonra devre dışı bırakın (`systemctl --user disable --now api-nightly.timer`).

## launchd'den

**Önce**

```xml
<key>StartCalendarInterval</key>
<dict><key>Hour</key><integer>2</integer></dict>
```

**Sonra**

```json
{
  "name": "mac-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "/Users/me/projects/api",
  "prompt": "Run the nightly maintenance and report anything unusual."
}
```

| launchd | Planlayıcı |
| --- | --- |
| `StartCalendarInterval` | cron ifadesi |
| `StartInterval` (saniye) | `*/N * * * *` (dakika hassasiyeti) |
| `WorkingDirectory` | `workingDirectory` |
| `StandardOutPath` / `StandardErrorPath` | otomatik log dosyası |
| `RunAtLoad` | desteklenmiyor; elle bir çalışma veya dosya tetikleyici kullanın |

## Windows Görev Planlayıcısından

Mevcut görevler genellikle bir `.bat`/`.ps1` dosyasına veya komut satırına işaret eder.

**Sonra**

```json
{
  "name": "win-nightly",
  "schedule": "0 2 * * *",
  "workingDirectory": "C:\\projects\\api",
  "prompt": "Run the nightly maintenance for this repository.",
  "qualityGate": "npm test"
}
```

| Görev Planlayıcı | Scheduler |
| --- | --- |
| "Günlük" Tetikleyicisi | `0 2 * * *` |
| "Giriş yapınca" Tetikleyicisi | `runWhenLoggedOff: false` kullanın (varsayılan): görevler, görevi oluşturan kullanıcının etkileşimli oturumunda çalışır |
| "Kullanıcı giriş yapıyor mu?" | `runWhenLoggedOff: true`, görevi `schtasks /ru SYSTEM` ile kaydeder (oturum 0, kullanıcı profili veya haritalı sürücüler yok) |
| "Görevi ne kadar uzun çalışırsa çalışsın durdur" | `timeoutSeconds` |
| "Görev zaten çalışıyorsa" | kilitleme dosyası, ikinci çalıştırma `skipped` olarak işaretlenir |
| "Bir program başlat" Eylemi | hedefi bir komut yerine bir prompt ile açıklıyorsunuz |
| Birden fazla eylem | `beforeScript` + `prompt` + `qualityGate` + `afterScript` |

Yeni görevi doğruladıktan sonra eski görevi silin:
`schtasks /delete /tn "<old task>" /f`.

## Diğer bir planlayıcı eklentisinden

Evrensel bir içe aktarıcı yok, çünkü tanımlama biçimleri farklıdır. İş akışı:

1. Eski görevleri listele ve planlarını, isteklerini ve çalışma dizinlerini kopyalayın.
2. Onları `schedule_task` veya GUI ile yeniden oluşturun.
3. Eski eklenti JSON dışa aktarıyorsa, onu aşağıdaki içe aktarma biçimine dönüştürün ve
   `transfer_tasks`'ı `action: "import"` ile kullanın (RPC katmanı: `import_tasks`) — doğrulama
   kayıtlar başına hataları raporlar.
4. Eski eklentiyi ilk çakışan çalıştırmadan önce devre dışı bırakın.

## Toplu içe aktarma ve dışa aktarma

**Dışa aktarma biçimi**

```json
{
  "version": 1,
  "exportedAt": "2026-01-01T00:00:00.000Z",
  "tasks": [
    {
      "name": "api-nightly",
      "schedule": "0 2 * * *",
      "prompt": "Nightly maintenance.",
      "qualityGate": "npm test",
      "workspaceId": "ws-api"
    }
  ]
}
```

**İçe Aktar**

GUI'den `transfer_tasks` ajan aracını (`action: "import"`) kullanın veya doğrudan `import_tasks` RPC metodunu kullanın. Kurallar:

- `name` ve `prompt` zorunludur.
- `cron` görevleri bir zaman planı gerektirir; `file` görevleri `watchPath` gerektirir; `mcp-event` görevleri `mcpEvent.event` gerektirir.
- Matrix görevleri aynı zamanda `workspaceId` değerini ayarlayamaz ve `matrix.workspaceIds` boş olamaz.
- Çalışma alanı kimlikleri hedef kurulumda mevcut olmalıdır, yoksa kayıt reddedilir.
- Hatalar kayıt başına raporlanır; geçerli kayıtlar içe aktarılır.

Workspace'lar dizin olarak dışa aktarılmaz — önce `manage_workspaces` ile yeniden oluşturun, ardından eski yolları elle eşleyin.

## Doğrulama kontrol listesi

Her taşınan iş için:

1. Görev adıyla `dry_run` — sırayı, bağımlılıkları ve tahmini süreyi kontrol edin.
2. `run_task_now` — günlük beklenen işi gösterdiğinden emin olun.
3. `get_history` içinde Quality Gate sonucunu kontrol edin.
4. Bir sonraki planlanan çalışmanın doğru bir "next run" zaman damgasıyla göründüğünden emin olun.
5. Matris işleri için panoda ebeveyni açın ve her klonun doğru çalışma yoluna sahip olduğunu doğrulayın.
6. Eski tanımı silmeden önce en az bir doğal planlanan çalışmayı bekleyin.

## `opencode-windows-scheduler`'den `agent-steward`'e (paket adı değişikliği)

npm paketi `opencode-windows-scheduler` milat noktasında
**Д7** (sürüm `agent-steward@0.0.2`) itibarıyla `agent-steward` adına
değiştirildi. Bu bölüm yalnızca adlandırma göçünü kapsar — görev tanımları,
planlamalar, geçmiş ve ayarlar **değişmemiştir**.

### Ne değişiyor

| Öğe | Öncesi (`opencode-windows-scheduler`) | Sonrası (`agent-steward`) |
|------|--------------------------------------|-------------------------|
| npm paketi adı | `opencode-windows-scheduler` | `agent-steward` |
| GitHub deposu | `DeadSno/opencode-windows-scheduler` | `DeadSno/agent-steward` |
| Kurulum komutu | `opencode plugin add opencode-windows-scheduler` | `opencode plugin add agent-steward` |
| V1 yapılandırma anahtarı | `"plugin": ["opencode-windows-scheduler"]` | `"plugin": ["agent-steward"]` |
| V2 yapılandırma anahtarı | `"plugins": ["opencode-windows-scheduler"]` | `"plugins": ["agent-steward"]` |
| `plugin id` | `opencode-windows-scheduler` | aynı (değişmedi) |
| Durum yolları | `%APPDATA%\opencode\windows-scheduler` / `~/.config/opencode/windows-scheduler` | `%APPDATA%\opencode\agent-steward` / `~/.config/opencode/agent-steward` (otomatik olarak göç ettirilir) |
| Windows görev klasörü | `\OpenCode\windows-scheduler\` | `\OpenCode\agent-steward\` (eski klasör hâlâ tanınır) |

**npm paket adı, yapılandırma girişleri ve kullanıcıya yönelik veri/görev yolları değişti.**
Eklenti kimliği, SQLite dosya adı ve günlük dosya adları aynı kalır. İlk başlatmada
eski durum dizini yeni konuma kopyalanır ve ayarlardaki mutlak yollar yeniden yazılır;
mevcut görevler ve geçmiş korunur.

### Göç adımları

1. **OpenCode yapılandırmasını güncelle** (`opencode.jsonc`) — değer npm paketi
   adıdır, bu yüzden `agent-steward` olarak değişir:

V1:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugin": ["agent-steward"]
   }
   ```

V2:

   ```jsonc
   {
     "$schema": "https://opencode.ai/config.json",
     "plugins": ["agent-steward"]
   }
   ```

`plugin id` değeri plugin tarafından bildirilen değer olarak hâlâ `opencode-windows-scheduler` kalır.
OpenCode V2 yapılandırmayı otomatik olarak yeniden yükler (gerekirse `/reload` kullanın); V1'de kaydetmeden sonra OpenCode'ı yeniden başlatın.

2. **Yeni paketten yükle:**

   ```bash
   opencode plugin add agent-steward
   ```

Mevcut kurulumlar, ince yeniden dışa aktarma sarmalayıcısı (thin re-export wrapper) deprecation edilene kadar `opencode-windows-scheduler` listesini taşıyan kurulumlar sorunsuz çalışmaya devam eder.

3. **Eski paket (`opencode-windows-scheduler`)** — bir major sürüm boyunca `agent-steward` etrafında ince bir yeniden dışa aktarma sarmalayıcısı olarak yayımlanmaya devam eder. Yalnızca kritik yamalar alır. Zaten yüklüyse hiçbir işlem gerekmez; paket npm üzerinde deprecation edilmiştir (`Use agent-steward: npm i -g agent-steward`, 1.5.8/1.5.9/1.5.10 — bkz. `.opencode/skills/dev-to-release/SKILL.md`, X-1/X-2).

4. **Doğrula** — mevcut herhangi bir görevde `dry_run` çalıştırın ve çalıştığını doğrulayın. `get_history` son çalıştırmaları kontrol edin. Görev davranışı değişmemelidir; ilk başlatmadan sonra verileriniz yeni durum dizinine görünür.

5. **Otomatik dizin göçünden sonra OS girişlerini yeniden kaydedin (QW-15.1).**
   `.../opencode/windows-scheduler` → `.../opencode/agent-steward` tek seferlik kopyası, kopyalanan sarmalayıcı betiklerindeki mutlak yolları yeniden yazar; ancak `schtasks` / `crontab` / `launchd` girişlerini yeniden kaydeder: bunlar hâlâ eski sarmalayıcı yollarına işaret eder. Girişler yeniden oluşturulana kadar, planlı çalıştırmalar geçici durum dizinine yazarken eklenti yeni olanını okuyabilir. Göçü tamamlamak için mevcut **tüm** görevleri `update_task` ile yeniden kaydedin (silme + oluşturma yapar ve OS girişini yeniden üretir) veya silip yeniden oluşturun. `dry_run` yalnızca OS kaydını güncellemez. Girişi hemen yeniden kaydedemiyorsanız, geçici dizini aynen bırakın ve otomatik kopyayı tam olarak kusursuz bir göç değil, bir veri yedeği olarak kabul edin.

### Geri Yükleme

`plugin id`, SQLite dosya adı ve log adları yeniden adlandırmanın öncesinde ve sonrasında aynıdır, bu yüzden eklenti kendisi için geri yükleme gerekmez. Eski npm paket adını tercih ediyorsanız, ince yeniden dışa aktarma hâlâ yayımlanırken yapılandırma girişini `opencode-windows-scheduler` olarak geri değiştirin. `agent-steward` göçten sonra yetkili durum dizini: eski paket göç etmiş veriyi okumak zorundaysa onu eski yola kopyalayın.

## Yerel AI / triyaj göçü

Eğer bulut AI'ı hafif görev triyajı veya sınıflandırma için kullandığınız bir kurulumdan göç ediyorsanız, bu yükü jeton tasarrufu için yerel bir modele taşıyabilirsiniz:

1. Ollama'yı kurun: `ollama serve` ve `ollama pull qwen3:4b` (RAM kısıtlı makineler için daha küçük bir model — katman önerileri için `docs/LOCAL-AI.md`'ye bakın).
2. Triyajı `manage_local_ai({action: "update", mode: "auto", ...})` veya GUI bildirimler paneli üzerinden yapılandırın.
3. Kararlar kaydedilsin ama uygulanmasın diye `shadow` modunda başlayın, güven kabul edilebilir olduğunda `auto`'ya geçin.
4. Ollama isteğe bağlıdır — mevcut değilse, eklenti kurallara dayalı moda (fail-open) düşer ve bildirimleri hiçbir zaman engellemez.

## Yaygın tuzaclar

| Belirti | Sebep | Düzeltme |
| --- | --- | --- |
| Geçmişte `skipped` | önceki çalışma kilit hâlâ tutuyor | bekleyin veya `timeoutSeconds`'u düşürün |
| Her çalışmada `timeout` | ajan daha fazla zaman gerekiyor | `timeoutSeconds`'u artırın |
| Quality Gate başarısız ama iş iyi görünüyor | gate görev dizininde, alt dizinde değil çalışıyor | komutu `cd subdir && ...` önekiyle başlatın |
| Ajan projeyi bulamıyor | `workingDirectory`/`workspaceId` yok, bu yüzden eklenti dizininde çalıştı | çalışma dizinini ayarlayın |
| İçe aktarmada "Workspace path does not exist" | workspace id'leri başka bir makineye ait | workspace'leri yeniden oluşturun ve id'leri yeniden eşleyin |
| Göçten sonra iki çalışma aynı anda | eski planlayıcı hâlâ etkin | eski görevi devre dışı bırakın |
| Cron reddedildi | ifade `schtasks` tarafından ifade edilemiyor | desteklenen bir desen kullanın (`*/N`, sabit dakika/saat, hafta içi) |
| Gece promptlar farklı davranıyor | etkileşimli kabuk ortamı vs. planlayıcı ortamı | mutlak yollar kullanın, alias'a bağlı komutlardan kaçının |
| Yerel AI (Ollama) erişilemiyor | `manage_local_ai` testi başarısız veya triyaj kurallara düşüyor | `ollama serve`, `ollama pull <model>` çalıştırın, `OLLAMA_CONTEXT_LENGTH`'i kontrol edin |
| Yerel AI güveni çok düşük | LLM yerine kurallar tetikleniyor, beklenenden fazla token kullanılıyor | `manage_local_ai` içinde `confidenceThreshold`'u artırın, denetimde kural nedenlerini inceleyin |

## Geri Yükleme

Bir şeyler ters gidiyorsa:

1. Eski görevleri yeniden etkinleştirin (hiçbir zaman silinmemişler).
2. Göç etmiş olanları `pause_task` ile duraklatın veya silin.
3. Büyük değişikliklerden önce eklenti tanımlarını dışa aktarın: `transfer_tasks` ile `action: "export"` (RPC: `export_tasks`) herhangi bir makinede yeniden içe aktarabileceğiniz tek bir JSON dosyası verir.

Tanımlamalar `scheduler.db` içinde yaşamaktadır; eklenti dizini silinirse tüm durum gider.
Geri almak isterseniz önce dışa aktarın.
