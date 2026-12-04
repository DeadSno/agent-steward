# Aracı Araçları

Translations: [English](TOOLS.md) · [Русский](TOOLS.ru.md) · [中文](TOOLS.zh.md) · [Türkçe](TOOLS.tr.md).

Bu belgenin İngilizce versiyonu [TOOLS.md](TOOLS.md) dosyasındadır.

Aracı, planlama, işlem hatları, işletme, gözlenebilirlik ve yönetimi kapsayan 34 aracın tam özelliğini alır. Aşağıdaki tablo genel sözleşmedir; aynı adlar OpenCode eklentisi, MCP sunucusu ve CLI köprüsünde kayıtlıdır.

| Aç | Bağımsız Değişkenler | Ne Yapar |
|---|---|---|
| `schedule_task` | `name`, `prompt`, cron için `schedule` veya tek seferlik için `runAt` / `delaySeconds`, isteğe bağlı `session` / `sessionMaxRuns`, `timeoutSeconds`, `model`, `priority`, `beforeScript`, `afterScript`, `qualityGate`, `dependsOn`, `retryCount`, `retryDelay`, `nextTaskOnSuccess`, `nextTaskOnError`, `triggerType` (`cron`/`file`/`git`/`mcp-event`/`once`), `mcpEvent`, `watchPath`, `watchGlobs`, `watchIgnore`, `gitBranch`, `gitPaths`, `gitIgnore`, `gitPollSeconds`, `activeDays`, `windowPolicy` (`skip`/`postpone`/`run`), `workingDirectory`, `workspaceId`, `allowedTools`, `deniedTools`, `legacyShell`, `matrix` | İşletim sistemi scheduler’ında işi kaydeder (cron, tek seferlik, dosya, git veya MCP olayı tetikleyici) |
| `schedule_advanced` | tam `schedule_task` şeması: matrix, DAG, deneme, başlangıç pencereleri ve tüm tetikleyici türleri | Yönetici profilinde gelişmiş planlama |
| `list_tasks` | — | İşleri zamanlama, durum, sonraki çalışma, zincirler, çalışma alanı ve matrix özetiyle döndürür |
| `update_task` | `name` + değiştirilecek herhangi bir alan | Kısmi güncelleme; atlanan alanlar değerini korur, boş değerleri temizler, `matrix: null` matrix’i kaldırır |
| `update_advanced` | tam `update_task` şeması | Yönetici profilinde gelişmiş görev güncellemeleri |
| `delete_task` | `name` | Bir işi siler (matrix ebeveyni klonları ve toplayıcıyı siler) |
| `run_task_now` | `name` | Bir işi hemen çalıştırır (matrix ebeveyni fan-out’u başlatır) |
| `pause_task` | `name` | Bir işi duraklatır (matrix ebeveyni her klonu duraklatır) |
| `resume_task` | `name` | Duraklatılmış bir işi devam ettirir |
| `get_history` | `taskName?`, `status?`, `limit?` | Süre, token, maliyet, model, kalite kapısı ve kancalar ile son çalışmalar |
| `get_task_logs` | `name` veya `taskName`, `lines?` | Çalışma günlüğünün sonu |
| `dry_run` | `name?` | Bir işlem hattını (veya her görevi) simüle eder: sıralama, DAG, matrix fan-out, tahminler |
| `backup_db` | `file?` | Çevrimiçi SQLite anlık görüntüsünü `<db>.backup` dosyasına SHA-256 kontrol toplamı ve boyut ile alır |
| `restore_db` | `file`, `sha256?` | Doğrulanmış anlık görüntüyü kontrol paneli bağlantısını kapatmadan yerinde geri yükler |
| `manage_workspaces` | `action`, `id?`, `name?`, `path?`, `color?` | Çoklu depoları çalışma alanı: listele, ekle, güncelle, sil |
| `matrix_control` | `action`, `name?` | Matrix sonuçları, bekleyen klonları iptal et, yakatıları temizle, klonları önizle |
| `get_metrics` | — | Toplam çalışmalar, başarılar ve hatalar |
| `get_analytics` | `days?`, `topLimit?` | Dönem raporu: sayı, başarı oranı, süre, token, maliyet, en üst görevler |
| `self_analysis` | `days?`, `topLimit?`, `includeAnomalies?` | Dönem içinde kendi analizi raporu: sağlık skoru, anomali tespiti, trendler ve iyileştirme önerileri |
| `manage_settings` | `action`, `maxConcurrent?`, `winterMode?`, `notifications?`, `history?` | Genel ayarları oku/güncelle (eş zamanlılık, bildirimler, bekletme) |
| `manage_local_ai` | `action` (`get`/`update`/`test`), `mode?`, `baseUrl?`, `model?`, `timeoutMs?`, `fallback?`, `confidenceThreshold?`, `shadow?` | Yerel sınıflandırma asistanını oku, güncelle veya test et; `test` tek bir sentetik bildirim gönderir ve gecikme ile karar bildirir |
| `manage_templates` | `action`, şablon alanları | Yeniden kullanılabilir görev şablonlarını listele, kaydet veya sil |
| `manage_profiles` | `action`, `name?`, `port?` | Yalıtılmış profilleri listele, oluştur, değiştir veya sil |
| `transfer_tasks` | `action`, `data?` | Tüm görevleri JSON olarak dışa aktar veya geri içe aktar |
| `send_notification` | `action` (`test`/`digest`), `channel?` (`all`/`webhook`/`telegram`/`native`) | Bildirim kanallarını test et veya özet gönder |
| `get_dashboard_info` | — | Kontrol paneli portu/URL’si, platform, başlık, aktif profil |
| `cleanup_history` | `retentionDays?`, `maxRecords?` | Eski geçmişi yaşa ve/veya kayıt sınırına göre sil |
| `manage_secrets` | `action`, `name?`, `value?` | Görev `env` içinde kullanılan AES-256-GCM şifreli gizli dizileri oluştur, listele veya sil |
| `get_audit_log` | `action?`, `target?`, `actor?`, `since?`, `until?`, `limit?` | Mutasyon denetim günlüğü: kim neyi, ne zaman ve hangi arayüzle değiştirdi |
| `emit_event` | `eventName`, `payload?` | MCP olmasına abone olan görevleri başlat |
| `pipeline_validate` | `path?`, `source?` | `opencode.pipeline.yaml` dosyasını görevleri değiştirmeden doğrular |
| `pipeline_apply` | `path?`, `source?`, `dryRun?` | İşlem hattı görevlerini tekrarlanabilir şekilde oluşturur veya günceller; `dryRun` sadece farkı raporlar |
| `pipeline_export` | `pipeline` | İşlem hattı görevlerini tekrar YAML olarak dışa aktarır |
| `report_bug` | `description`, `taskName?`, `includeLogs?`, `includeAnalytics?`, `channel?` | agent-steward sorununu tanılama ve isteğe bağlı yeniden oluşturma bağlamı ile bildirir |

`schedule_task`, tam matrix yapılandırmasını da kabul eder (`workspaceIds`, `strategy`, `failureMode`, `aggregation`, `concurrency`, `overrides`, `createAggregator`).

MCP sunucusu aynı 34 aracıya ek olarak `batch_call` taşıma yardıcısını sunar. İstemci yapılandırması ve kaynak/istek sözleşmesi için [README.md](../README.md) dosyasına bakın.

Araç açıklamaları ve JSON şemaları, arayüz dili Rusça, Çince veya Türkçe olsa bile tasarım gereği İngilizce olarak kalır.
