# Sık Sorulan Sorular

Translations: [English](FAQ.md) · [Русский](FAQ.ru.md) · [中文](FAQ.zh.md) · [Türkçe](FAQ.tr.md).

Sık sorulan sorular ve kurtarma senaryoları. İngilizce sürüm: [FAQ.md](FAQ.md).

## İçindekiler

- [OpenCode kapalıyken çalışıyor mu?](#opencode-kapali-ken-calisiyor-mu)
- [Hiç kimse giriş yapmadığında işler çalışır mı?](#hic-kimse-giris-yapmadiginda-isler-calisir-mi)
- [Windows'ta "Erişim engellendi" hatası ile görev oluşturma başarısız oluyor mu?](#windowsta-erisim-engellendi-hatasiyle-gorev-olusturma-basarisiz-oluyor-mu)
- [Hangi platformlar destekleniyor?](#hangi-platformlar-destekleniyor)
- [Verilerim nereye gidiyor?](#verilerim-nereye-gidiyor)
- [Telegram bildirimlerini nasıl alırım?](#telegram-bildirimlerini-nasil-alirim)
- [Masaüstü bildirimleri için ek bir pakete ihtiyacım var mı?](#masaustu-bildirimleri-icin-ek-bir-pakete-ihtiyacim-var-mi)
- [Gece bildirimlerini susturabilir miyim?](#gece-bildirimlerini-susturabilir-miyim)
- [Gizli anahtarları nasıl saklarım?](#gizli-anahtarlari-nasil-saklarim)
- [Kim neyi değiştirdiğini görebilir miyim?](#kim-neyi-degistirdigini-gorebilir-miyim)
- [`experimental.schedules`'den farklı olarak?](#experimentalschedules-dan-farkli-olarak)
- [İşler diğer depolarda çalışabilir mi?](#isler-diger-depolarda-calabilir-mi)
- [`.corrupt-*` karantinadan sonra gizli anahtarları kurtarma](#corrupt--karantinadan-sonra-gizli-anahtarlari-kurtarma)
- [Webhook tetikleyicileri: bir istek tekrar edilebilir mi?](#webhook-tetikleyicileri-bir-istek-tekrar-edilebilir-mi)

## OpenCode kapalıyken çalışıyor mu?

Evet, cron ve tek seferlik işler için. Bunlar yerel İşletim Sistemi zamanlayıcısıyla kaydedilir, dolayısıyla açık bir OpenCode penceresi olmadan çalışır.

Dosya (`file`), git (`git`) ve MCP-oliş (`mcp-event`) tetikleyicileri eklenti işlemi tarafından izlenir (chokidar / git anketi / MCP olay otobüsü), bu tetikleyicilerin ateşlenmesi için OpenCode'un çalışması gerekir.

| Tetikleyici | OpenCode olmadan çalışıyor? | Mekanizma |
|---|---|---|
| `cron` | ✅ Evet | Yerel OS zamanlayıcısı (Görev Zamanlayıcısı / launchd / crontab) |
| `once` | ✅ Evet | Yerel OS zamanlayıcısı, tek seferlik kayıt |
| `file` | ❌ Hayır | Eklenti işlemi içindeki chokidar izleyici |
| `git` | ❌ Hayır | Eklenti işlemi içindeki Git anketi |
| `mcp-event` | ❌ Hayır | Eklenti işlemi içindeki MCP olay otobüsü |
| `webhook` (`/api/hooks/:name`) | ❌ Hayır | Eklenti işlemi içindeki HTTP sunucusu |

## Hiç kimse giriş yapmadığında işler çalışır mı?

Windows'ta, yalnızca `runWhenLoggedOff: true` ile kabul ederseniz: görev daha sonra `schtasks /ru SYSTEM` olarak kaydedilir ve profiliniz, eşlenen sürücüler veya kayıtlı kimlik bilgileriniz olmadan oturum 0'da çalışır. Varsayılan olarak yalnızca etkileşimlidir — iş kullanıcı giriş yapıyken çalışır. Linux crontab her zaman giriş yapmadan çalışır; macOS launchd ajanı yalnızca bir kullanıcı oturumu içinde çalışır.

## Windows'ta görev oluşturma "Erişim engellendi" ile başarısız oluyor mu?

Bazı makineler (sertlenmiş OEM imajları, iptal edilmiş "Görev olarak birden oturum açma" hakkı) görev kaydını yükseltilmemiş bir işlem için reddeder — hem `schtasks.exe` hem de COM API'si. Eklenti ardından aynı komutu bir Windows yükseltme istemiyle yeniden dener: bir işlem başına bir kez onaylarsınız ve OpenCode kendi üzerinde yönetici hakları olmadan çalışmaya devam eder. Yeniden deneme yalnızca zamanlayıcıyı değiştiren komutları kapsar (`/create`, `/delete`, `/change`, `/run`, `/end`), bir istem gösterilemediği yerlerde atlanır (hizmetler, oturum 0) ve `AGENT_STEWARD_NO_UAC=1` (CI, headless) ile kapatılır. İstemde reddetmek orijinal hata metnini değiştirmez. `cmd.exe` dahil değildir ve istem okunabilir: `schtasks.exe`'i ("Task Scheduler Command Line") ve işlemin tam argümanlarını gösterir, böylece şeffaf bir betik yerine belirli bir zamanlayıcı değişikliği onaylarsınız. Yükseltilmiş işlemin metin çıktısı yakalanmaz (ShellExecute'in borusu yok); hatalar çıkış kodundan açıklanır. İletişim kutusu 2 dakika içinde yanıtlanmazsa yeniden deneme vazgeçer; yükseltilmemiş bir işlem yükseltilmiş bir iletişim kutusunu kapatamaz, bu nedenle elinizle kapatın.

## Hangi platformlar destekleniyor?

Windows (Görev Zamanlayıcısı), macOS (launchd) ve Linux (crontab). Arka uç farklılıkları [CROSS_PLATFORM.md](../CROSS_PLATFORM.md) dosyasında belgelenmiştir.

## Verilerim nereye gidiyor?

Hiçbir yere. Geçmiş, günlükler, metrikler ve ayarlar yerel olarak SQLite'de saklanır. Telemetri yok, hesap yok, bulut yok.

## Telegram bildirimlerini nasıl alırım?

[@BotFather](https://t.me/BotFather) ile bir bot oluşturun, token'ı kopyalayın, bota bir mesaj gönderin ve `chat_id`'yi `getUpdates` üzerinden okuyun (veya grup/kanal ID'sini kullanın). İkisini de yan çubuk panelindeki alana yapıştırın veya `manage_settings` ile `notifications.telegram` (`enabled`, `botToken`, `chatId`, isteğe bağlı `parseMode`) ile ayarlayın. Gizli anahtarları `settings.json` dışında tutmak için `OPENCODE_SCHEDULER_TELEGRAM_BOT_TOKEN` ve `OPENCODE_SCHEDULER_TELEGRAM_CHAT_ID` ortam değişkenlerini ayarlayın — alanlar boş olduğunda ortam değişkeni değerleri kullanılır. Doğrulamak için `send_notification` ile `channel: "telegram"` kullanın.

## Masaüstü bildirimleri için ek bir pakete ihtiyacım var mı?

Hayır. Windows Toast (PowerShell/WinRT), macOS Bildirim Merkezi (`osascript`) ve Linux `notify-send` doğrudan çağrılır, bu nedenle `node-notifier` gerekli değildir. `notifications.native.enabled` ile etkinleştirin.

## Gece bildirimlerini susturabilir miyim?

Evet. `notifications.quietHours` ayarlayın (`enabled`, `from`, `to` `HH:MM` biçiminde). Pencere sırasında başarılı ve `partial` çalışmalar bastırılırken, hatalar ve zaman aşımları her zaman iletilir.

## Gizli anahtarları nasıl saklarım?

Şifreli bir gizli anahtar oluşturmak için `manage_secrets`'i (veya yan çubuktaki **🔐 Gizli Anahtarlar** panosunu) kullanın. Gizli anahtarlar `<PLUGIN_DIR>/secrets.json` dosyasında AES-256-GCM ve bir anahtar dosyasıyla (`secrets.key`; POSIX'de 0600 modu, Windows'ta yalnızca geçerli Windows kullanıcısı için bir ACL) saklanır. Görev `env`'inde bir gizli anahtarı `${secret:NAME}` olarak referans alın — değer çalışma zamanında yerine konur ve günlüklerde, geçmişte ve denette maskeleyin. Telegram token'ını `settings.json` dışında tutmak için `notifications.telegram.botToken`'ı boş bırakın ve bunun yerine `OPENCODE_SCHEDULER_TELEGRAM_BOT_TOKEN` (ve `OPENCODE_SCHEDULER_TELEGRAM_CHAT_ID`) değerlerini ortam değişkeni olarak ayarlayın — bkz. yukarıdaki Telegram sorusu.

## Kim neyi değiştirdiğini görebilir miyim?

Evet. Denetim günlüğü (`get_audit_log` aracı, **Denetim günlüğü** panosu, `GET /api/audit`) her mutasyonu kaydeder — görev oluşturma/güncelleme/silme/çalıştırma, ayarlar, şablonlar, profiller, çalışma alanları, gizli anahtarlar, içeri aktarma, geçmiş temizliği — aktör (mcp/gui/http), kaynak, zaman damgası ve maskeleyin ayrıntılarla. Tutma süresi varsayılan olarak 90 gün / 10 000 kayıttır.

## `experimental.schedules`'den farklı olarak?

OpenCode'un yerleşik zamanlayıcısı kabul etmeye bağlıdır ve sunucu çalışırken otomasyonları çalıştırır. Bu eklenti `cron` ve `once` görevlerini yerel İşletim Sistemi zamanlayıcısıyla kaydeder, dolayısıyla OpenCode kapalıyken de çalışır ve DAG işlem hatları, matris derlemeleri, kalite kapıları, webhook'lar ve SQLite çalışma geçmişi ekler. Uyumluluk matrisi için [COMPATIBILITY.md](COMPATIBILITY.md) dosyasına bakın.

## İşler diğer depolarda çalışabilir mi?

Evet. Çalışma alanları proje yollarına işaret eder ve bir matris derlemesi bir şablonu birden fazla çalışma alanında aynı anda çalıştırır.

## `.corrupt-*` karantinadan sonra gizli anahtarları kurtarma

Karantin, `secrets.json`'un ayrıştırılamadığı anda tetiklenir (kesintili bir yazma veya manuel düzenleme). Dosya **silinmez** — orijinalinin yanına `secrets.json.corrupt-<zaman_damgası>` olarak yeniden adlandırılır. Bu bir okuma işleminin yan etkisidir; kurtarma **tasarımla manueldir** böylece otomatik bir yeniden yazma veri yok edemez.

Kurtarma adımları:

1. Eklenti dizininde dosyayı bulun: `%APPDATA%\opencode\agent-steward\` (Windows) veya `~/.config/opencode/agent-steward/` (macOS/Linux, veya `$XDG_CONFIG_HOME`).
2. Bir düzenleyicide açın: genellikle kırpılmış bir JSON'dur. Söz dizimini düzeltin.
3. Düzeltildi dosyasını `secrets.json` olarak geri kopyalayın (`.corrupt-*` kopyasını yedek olarak tutun) ve `manage_secrets` (`action: "list"`) ile doğrulayın.
4. Dosya onarılamazsa gizli anahtarları tekrar ayarlayın (`manage_secrets`, `action: "set"`). Kayıp bir `secrets.key` ile şifrelenmiş değerler kurtarılamaz — tekrar girin.
5. Nadir durum: yeniden adlandırma başarısız olur ve yazımlar engellenir kalır ("Yeni gizli anahtarların yazılması engelleniyor"). Bozuk dosyayı elle taşıyın, ardından gizli anahtarları tekrar ayarlayın.

## Webhook tetikleyicileri: bir istek tekrar edilebilir mi?

Evet — her iki kalan kimlik doğrulama modunda da istekler yeniden oynatılabilir, bu nedenle yeniden oynatma koruması gönderenin sorumluluğundadır:

- **`timestampToleranceSeconds` olmadan imza (= 0, eski).** HMAC yalnızca gövdayı kapsar, bu nedenle yakalanan bir istek sonsuza dek yeniden oynatılabilir. Sıfır olmayan bir tolerans ayarlayın ve `X-Scheduler-Timestamp` gönderin: imza daha sonra `<timestamp>.<body>` yi kapsar ve pencere dışındaki bir istek reddedilir.
- **Yalnızca token modu.** Bir token de yeniden oynatılabilir — zamanlayıcı bir tekrardan saldırıyı ayırt edemez. İmzaya geçemiyorsanız: token'ı CI gizli anahtarlarında tutun, düzenli olarak döndürün, görev başına bir token verin ve görevi idempotent yapın.
- **GitHub Actions** kendi `X-Scheduler-Timestamp`'i göndermez, bu nedenle `X-Hub-Signature-256` eski modda çalışır. Paylaşılan gizli anahtar ile ayrı bir iş akışı adımında `<timestamp>.<body>` yi imzayın.
- Zamanlayıcı hiçbir yeniden oynatma önbelleği tutmaz — benzersiz isteklerin tekrarlanmasını önlemek gönderenin sorumluluğundadır.
