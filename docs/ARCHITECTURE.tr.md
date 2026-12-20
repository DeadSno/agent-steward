# Mimari

Translations: [English](ARCHITECTURE.md) · [Русский](ARCHITECTURE.ru.md) · [中文](ARCHITECTURE.zh.md) · [Türkçe](ARCHITECTURE.tr.md).

Bu belge, `agent-steward` (plugin kimliği
`opencode-windows-scheduler`) bileşiminin nasıl kurulduğunu açıklar: süreç
modeli, modüller, veri modeli ve uzantı noktaları.

- [Tasarım ilkeleri](#design-principles)
- [Çalıştırma modeli](#execution-model)
- [Veri akışı](#data-flow)
- [Modüller](#modules)
- [Planlama arka uçları](#scheduling-backends)
- [Çalıştırma sarmalayıcı](#run-wrapper)
- [Geçmiş, metrikler ve toparlanma](#history-metrics-and-recovery)
- [Maliyet kontrolleri ve araç yüzeyi](#cost-controls-and-tool-surface)
- [Zincirler, yeniden denemeler ve DAG](#chains-retries-and-dag)
- [Matris derlemeleri](#matrix-builds)
- [Çalışma alanları](#workspaces)
- [Tetikleyiciler](#triggers)
- [Depolama](#storage)
- [Arayüzler](#interfaces)
- [Yerelleştirme](#localization)
- [Güvenlik modeli](#security-model)
- [Uzantı noktaları](#extension-points)

Hedef çalışma döngüsü — kayıt, OS tetikleyicisi, çalıştırma sarmalayıcı, Quality Gate ve
defter — [docs/PIPELINE.md](./PIPELINE.md) içinde açıklanır.

## Tasarım ilkeleri

1. **OS planlayıcısı zamanı sahipler.** Plugin, cron işleri için bellekte hiçbir zaman sayaç tutmaz. Her tekrarlayan görev gerçek bir OS girdisi olur (Task Scheduler, launchd, crontab), böylece işler yeniden başlatmalarda ve kapalı editör pencerelerinde hayatta kalır.
2. **Ana süreç arayüzü sahipler.** Agent araçları, yan panel GUI'si, RPC katmanı ve panel OpenCode plugin ana konak içinde yaşar. Bunlar veritabanı ve OS planlayıcısı etrafında durumumsuz sarmalayıcılardır.
3. **Çalıştırmalar bağımsız süreçlerdir.** Bir görev, zaman aşımı, tek örnek kilitlemesi, ön/son kancaları ve Quality Gate'i uygulayan bir sarmalayıcı üzerinden `opencode run`'ı çalıştırır. Sarmalayıcı sonucu plugin ana konak yerine veritabanına bildirir.
4. **Tanımlar için tek doğruluk kaynağı SQLite'dir.** OS girdileri türetilmiş ürünlerdir: her zaman veritabanından dışa aktarma/içe aktarma ile yeniden oluşturulabilirler.
5. **Önce yerel.** Varsayılan olarak hiçbir ağ servisi, telemetri veya hesap yok. Panel yalnızca localhost'a bağlanır. Yerel AI triyajı (Ollama) isteğe bağlıdır ve yalnızca `manage_local_ai` üzerinden açıkça etkinleştirildiğinde bağlanır.

## Çalıştırma modeli

agent-steward, isteğe bağlı tetikleyici kaydı olan bir çalışma motorudur — ekler takılı bir planlayıcı değildir. Dört farklı girdi türü aynı çalışma yoluna girer ve OS planlayıcısı bunlardan yalnızca biridir (KAVRAM §5, §8):

| Girdi | Örnekler | OS planlayıcısından geçer mi? |
| --- | --- | --- |
| anlık (OS kaydı yok) | HTTP paneli · CLI · RPC (`run_mission`) | Hayır |
| içi orkestrasyon (çekirdek tarafından sürülen, OS yok) | zincirler · DAG bağımlıları · yeniden denemeler · matris devamı · tırmanma · duraklama/kazadan sonra devam | Hayır |
| kayıtlı tetikleyiciler | `cron` / `once` | Evet — Task Scheduler / launchd / crontab ile kayıtlı |
| kayıtlı, süreç içi | `file` / `git` / `mcp-event` / webhook | Hayır — plugin sürecinin içinde izlenir |

Orkestrasyon (zincirler, DAG, yeniden denemeler, matris, tırmanma) çekirdek ve kayıtlayıcı tarafından **doğrudan sarmalayıcı başlatmaları** ile yapılır; OS planlayıcısı ile asla. OS planlayıcısı yalnızca kayıtlı `cron`/`once` tiklerini tetiklemekle sorumludur.

```
┌─────────────────────────────────────────────────────────────────────┐
│ ENTRIES                                                             │
│                                                                     │
│  ad-hoc (no OS registration)                                        │
│    HTTP paneli · CLI · RPC (`run_mission`)                             │
│                                                                     │
│  internal orchestration (core-driven, no OS)                        │
│    chains · DAG dependents · retries · matrix continuation ·        │
│    escalation · resume after pause/crash                            │
│                                                                     │
│  registered triggers                                                │
│    cron / once ────────────────▶ OS scheduler registration          │
│    file / git / mcp-event / webhook ▶ in-process watchers           │
└──────────────┬──────────────────────────────┬───────────────────────┘
               │                              │
               ▼                              ▼
   ┌───────────────────────┐      ┌───────────────────────────────────┐
   │ OS scheduler          │      │ Execution core                    │
   │ optional lane —       │      │ createRun → plan → route →        │
   │ cron/once ticks only  │      │ execute → GATE → ledger           │
   │ schtasks / launchd /  │      │ (today: run journal, resume, DLQ, │
   │ crontab (+ at;        │      │  router; full mission runtime —   │
   │  sleep fallback when  │      │  sprints 32/38)                   │
   │  at is unavailable)   │      └───────┬───────────────┬───────────┘
   └──────────┬────────────┘              │ direct launch │ registered
              │ fires                     │ (bypasses OS) │ tick
              │                           ▼               ▼
              │   ┌──────────────────────────────────────────────────┐
              └──▶│ Run wrapper (.cmd+.ps1 / .sh) — ONE execution    │
                  │ unit for BOTH lanes:                             │
                  │  • schedule-gate (child node process): poll-mode │
                  │    IANA timezone, launch window, defer/force     │
                  │    markers — BEFORE the lock                     │
                  │  • lock (.lock / .lock.d) + timeout watchdog     │
                  │  • env/secrets + permission policy               │
                  │    (OPENCODE_CONFIG_CONTENT)                     │
                  │  • opencode run --auto → Quality Gate →          │
                  │    before/after hooks → one-shot cleanup (POSIX) │
                  └─────────────────────┬────────────────────────────┘
                                        │ --start / --finish
                                        ▼
                  ┌──────────────────────────────────────────────────┐
                  │ recorder process (core/record-history.js)        │
                  │  • history / metrics → SQLite                    │
                  │  • retries ─────────────────┐                    │
                  │  • chains / DAG dependents ─┼─▶ direct wrapper   │
                  │  • matrix aggregation ──────┘   launches (no OS) │
                  │  • session rotation                              │
                  │  • one-shot cleanup (Windows) ─▶ OS scheduler    │
                  │  • notifications: webhook / Telegram / toasts    │
                  │    (+ async triage, optional local model)        │
                  └──────────────────────────────────────────────────┘
```

| Süreç | Ömür | Notlar |
| --- | --- | --- |
| Plugin host | OpenCode oturumu | agent araçları ve RPC; dashboard HTTP sunucusu (arayüz, `/api/*` köken korumasıyla, `/api/hooks` HMAC, `/metrics`); süreç içi tetikleyiciler (chokidar dosya izleyicisi, git sorgulama, MCP olayları, webhook alımı); durable-run yürütücüsü (devam etme / duraklatma / DLQ); başlangıç kurtarma |
| OS scheduler | sistem servisi | yalnızca `cron`/`once` tikleri için opsiyonel yol: Task Scheduler (Windows), launchd (macOS), crontab + `at` (Linux; `at` kullanımda değilse ayrılan `sleep` yedeği) |
| Run wrapper | her çalışma için bir tane | tek yürütme birimi; doğrudan başlatmalar ve kayıtlı tikler aynı saracı çalıştırır, böylece doğrudan çalıştırmalar aynı kapıyı, kilidi, zaman aşımını, hook'ları ve politikayı alır |
| schedule-gate | saniyeler, saracın çocuğu | ayrı `node` süreci; çıkış 3 = "şimdi değil" (atla veya ertele), geçersiz cron'da fail-closed |
| recorder | saniyeler, her çalışma için bir tane | saracın `--start` / `--finish` ile başlatan kısa ömürlü `node` süreci; plugin host'tan bağımsız |

### Neden doğrudan yayınlar güvenli

Sık sorulan bir soru: `run_task_now` / zincir devamı güvenlik mekanizmasını atlar mı? Hayır. Her iki yol da aynı sarmalayıcıya (wrapper) bağlanır; bu nedenle her doğrudan çalışma zaman planlama kapısından geçer, kilidi alır, zaman aşımı gözcüsü altında çalışır, görev yetki politikasıyla ortam değişkenlerini/sırları yükler ve geçmişi kayıtçının (recorder) üzerinden kaydeder. Tek fark *sarmalayıcıyı kim başlatıyor*: işletim sistemi planlayıcısı mı yoksa çekirdek mi.

### Birleşik yürütme yolu (AC-1)

`src/core/execution.ts` kayıtlı görevler ve
ad-hoc görevler için tek çekirdek yol: `createRun → plan → route → execute → GATE → ledger`. Kaynak
(`registered` veya `ad-hoc`) neyin olduğunu değil, bağlamın nereden geldiğini değiştirir.

- **`RunContext` (AC-1.1)** — giriş, tetikleyici, görev adı, misyon/prompt, cwd,
  profil (model, oturum politikası, çalışma alanı) ve güvenlik sözleşmesi
  (izin politikası, izinli/engellenen araçlar). `createRegisteredRunContext` onu
  bir görev tanımından oluşturur; `createAdHocRunContext` serbest biçimli bir
  misyondan oluşturur ve varsayılan olarak `ad-hoc` / `new` oturum / `hybrid`
  politikasını kullanır. `validateRunContext` boş alanları, bilinmeyen
  politikaları ve hem izinli hem de engellenen olarak listelenen araçları reddeder.
- **Plan ve dry-run izi (AC-1.3)** — `buildExecutionPlan` ya da açık görev
  tipini kullanır ya da heuristik planlayıcıyı misyonu parçalamak için çağırır,
  ardından her adımı yetenek haritasından geçirir. `describeExecutionPlan` sıralı
  adımları, yerel/bulut/görüntüleme hedeflerini ve yönlendirme kaynağını oluşturan
  bir çalışma satırı olmadan yazdırır; böylece aynı plan yürütmeden önce
  incelenebilir.
- **Yürütücü soyutlaması (AC-1.2)** — `StepExecutor`, desteklediği rotaları
  bildirir ve `{ step, context, plan }` alır. `createOpenCodeExecutor` OpenCode
  CLI'sini uyarlama yapar, ancak çekirdek artık bu taşıyıcıya bağlı değildir:
  başka bir yürütücü aynı planı sağlayabilir.
- **Yürütme ve GATE (AC-1.4)** — `executeExecutionPlan` tek bir defter
  çalışması oluşturur, adımları günlük üzerinden yürütür (böylece yeniden
  denemeler, kira sözleşmeleri ve çöküş kurtarma yine de uygulanır), her sonucu
  ardından isteğe bağlı GATE'yi çağırır ve ilk başarısızlıkta durur. Görev
  görüntüleme/keşif rotalarına yönlendirilen adımlar sessizce atılmak yerine
  yönlendirme nedeni ile `skipped` olarak kaydedilir.

`test-execution-pipeline.mjs` testi, reddeden bir GATE ve atlanan bir inceleme adımı dahil olmak üzere kayıtlı bir görevi ve özel bir görevi aynı yürütücü üzerinden sürer.

### Ad-hoc görev çalışma zamanı (AB-8)

`src/core/mission.ts` tek seferlik bir isteği işletim sistemi planlayıcısına hiçbir kayıt yapmadan bir `RunContext`'e dönüştürür. Aynı giriş noktası RPC yöntemi `run_mission` (ajan aracı olarak kaydedilmez), CLI komutu `agent-steward run` ve GUI paneli «Ad-hoc миссия» tarafından da sunulur.

- **MissionSpec (AB-8.1)** — `prompt` zorunludur; `cwd`, `taskName`,
  `taskType`, `model`, `session` (`new` / `reuse` / `last`), `sessionId`,
  `timeoutSeconds` (1–86400), `gate`, `gateTimeoutSeconds`, `policy`
  (`hybrid` / `secure` / `legacy`), `allowedTools`, `deniedTools` ve `dryRun`
  isteğe bağlıdır. `normalizeMissionSpec` prompt'u kırpır, `cwd`'yi mutlak
  hale getirir, bilinmeyen politikaları/timer'ları/sesleri ve hem izinli hem
  de yasaklı olarak listelenen araçları reddeder. Varsayılan görev türü
  `mission`'dır ve statik olarak `local`/`direct`'e yönlendirilir.
- **Güvenlik sözleşmesi** — görev, kendi izin politikası ve araç listesiyle
  normal bir `RunContext`'tir. GATE, bütçe, denetim veya defteri atlar;
  sarf edici, kayıtlı bir görev gibi gate komutunu ve izin yapılandırmasını
  alır. Çözümlenmiş çalışma alanına göre anahtarlanan süreç içi kilit, aynı
  dizinde ikinci bir görevi reddeder
  (`В workspace … уже выполняется миссия …`).
- **Planlama ve kuru çalıştırma** — `buildExecutionPlan` + `describeExecutionPlan`
  kayıtlı çalıştırmalarla aynı izi üretir. `dryRun: true` planı
  `status: "planned"` olarak döndürür ve defter satırı oluşturmaz.
- **Çalıştırma (AB-8.2/8.3)** — enjekte edilen bir yürütücü olmadan görev,
  prompt dosyasını, günlüğü, kilidi ve sarf ediciyi (`writeWrapperCmd`
  Windows'ta, `writeBashWrapper` POSIX'te) yazar, sarf ediciyi sert zaman
  aşımıyla başlatır ve çıktısını `executeExecutionPlan`'a besler; çalışma
  `metadata.adHoc = true` olarak saklanır ve görevler Windows Görev
  Planlayıcısı, launchd veya crontab'da hiç oluşturulmaz. Testler ve
  alternatif taşıyıcılar için enjekte edilen bir `StepExecutor` kullanılır.
- **Sonuçlar** — `MissionResult`, `success`, `dryRun`, `runId`, `status`
  (`planned` / `passed` / `failed`), `steps`, `error`, `logFile` ve
  okunabilir plan açıklamasını raporlar. `run_mission`, ham adım çıktısı
  hariç aynı veriyi döndürür.

`test-mission-run.mjs` testi, kuru çalışma (defter satırı yok), başarılı
ad-hoc çalışma, yürütücü hatası, çalışma alanı kilidi, giriş doğrulaması ve görev
yolunun işletim sistemi planlayıcısını hiç içermeyen statik kontrolü kapsar.

### Veri: her profil için tek bir SQLite

Her profilin kendi eklenti dizini, kendi SQLite veritabanı, kendi OS-görev namespace ve kendi dashboard portu vardır. `default` 3782'yi (yedek 4782) korur; adlandırılmış bir profil oluşturulduğunda 3783'ten başlayan ilk boş portu alır, bu değer `profile.json`'unda kaydedilir ve `default` veya başka bir profil tarafından zaten ayrılmış hiçbir port kullanılmaz. Her dashboard yanıtı `x-plugin-profile` taşır; böylece ikinci bir profil başka bir profilin sunucusunu hem yeniden kullanmaz hem de onu ölü bir süreç (zombie) olarak kabul etmez.

`SCHEMA_VERSION` şu anda **22**; göçler ekleyici ve idempotenttir,
açılışta `PRAGMA user_version` üzerinden uygulanır. Adım 11, `getHistory()`
filtreleri için işlevsel indeksler `idx_history_task_lower` /
`idx_history_status_lower` ekler.

| Tablolar | Amaç |
| --- | --- |
| `tasks`, `workspaces`, `templates`, `settings` | tanımlar ve yapılandırma |
| `history`, `metrics` | çalışma sonuçları, süre / token / maliyet, analiz; v8 `owner_pid` / `owner_host` / `owner_started_at` ekler böylece kurtarma canlı çalışmaları sürdürebilir |
| `audit_log` | mutasyon günlüğü (kim / ne / ne zaman / hangi arayüz) |
| `git_state` | git tetikleyici başlıkları ve sorgulama durumu |
| `notification_dedup`, `notification_embeddings` | kural tabanlı ve gömülü dedup; tokenizer, CJK büyük ikilileri üst üste bindirerek CJK mesajlara sıfırdan farklı vektörler üretir |
| `runs`, `run_steps`, `run_dlq`, `run_injections` | dayanıklı çalışmaları: durum makinesi, adım günlüğü, ölü mektup kuyruğu, duraklama anı bağlam enjeksiyonları; v9 `run_steps` içine `owner_id` / `lease_until` ekler |
| `capability_map` | yönlendirici katman 2: görev türü → model / başarı oranı / maliyetler / son çalışmaları; v10 `first_pass_count` ekler |

### Bilinen sınırlamalar (çalıştırma)

- AD-1.1: planör kaynağı `nativeScheduler.mode`
  (`polling` / `native` / `auto`) ile `settings.json` üzerinden seçilebilir. `auto`,
  yeteneği sunan ana makine (`OPENCODE_NATIVE_SCHEDULER`, yetenekler
  `ledger,dlq,budgets,approval,execution-loop`) yalnızca bunu duyurduğunda
  ana makine yerli tetikleyiciye geçer; aksi halde `schtasks`/`cron`/`launchd`
  üzerinde kalır. Yerli arka uç yalnızca aynı `TaskRegistry`'de kayıtlı olur ve
  tetiği mevcut yürütme döngüsüne devreder; defter, DLQ, bütçeler ve onay asla
  ana makinede yeniden uygulanmaz. `src/core/scheduler/native.ts` ve
  `test/integration/test-native-scheduler.mjs`'e bakın.

- AD-1.2: dış yüzey `agent-steward.external-contract@1.0` olarak sürümlenir (pipeline YAML v1 + SQLite `scheduler.db` şeması 22, `SCHEMA_VERSION` → `src/db/schema.ts`). MCP, API, pipeline ve native-scheduler girişlerinin hepsi aynı `RunContext -> buildExecutionPlan -> executeExecutionPlan` yoluna çözüm bulur; ikinci bir motor tanıtılmaz. Altın fixture, betiği hashini (`1e05a35afdc1feff`) sabitler ve `test-external-contract.mjs` her giriş için plan eşitliğini kontrol eder. `test-external-contract-golden.json` ve `test/integration/test-external-contract.mjs`'ye bakın.

- Başlangıç kurtarma (`recoverInterrupted*`) canlılık kontrolü olmadan bitmemiş satırları `error` olarak işaretler; bu nedenle canlı bir çalıştırma sırasında eklenti yeniden başlatması onu erken sonlandırabilir. v8 `owner_pid` / `owner_host` / `owner_started_at` ekledi ve `recoverStaleRunningOnRecorderStart` kayıt cihazı başlangıcında eski satırları kapatır; FAZA-A, ilk taramayı başlangıçta yapan ve ardından 30 saniyede bir çalışan arka plan reaper'ı ekledi; günlüğü olmayan satırları da kapatır, ancak günlük yazmaya devam eden çöken bir sarf (wrapper) geçmişi görev zaman aşımına kadar `running` bırakabilir (**PL-124**).
- Yetim kalan çalıştırmalar (**PL-138**) artık arka plan reaper'ı tarafından yerinde sonlandırılır (`startStaleRunReaper`, 30 s, hem V2 `setup` hem V1 `createV1Hooks` içinde başlatılır); `runTaskEntry()` bir sonraki başlatmada yedek hasat yapar. Bir çalıştırma, görev günlüğü `AGENT_STEWARD_STALE_RUN_LOG_SEC` saniye (varsayılan 180) boyunca değiştirilmediğinde yetim sayılır; günlük yoksa kaydı atlamak yerine `startedAt` esas alınır (FAZA-A). Kayıt `error` olarak açıkça-tekrar-deneme nedeni ile kapatılır. Canlı ama boşta kalan bir ajan sarfı açık tuttuğunda (**PL-134**), Windows tamamlama izleyicisi nedeni («агент не отвечает», boşta kalma penceresi ve log/CPU ilerlemesi yok) işarete ve `Write-Log`'a yazar; PL-124 çıkış uyumluluğunu korur (rapor zaten yazılmış, çıkış kodu 0 kalır).
- Kalıcı adımlar şu anda aynı sarf mekanizması üzerinden çalışır. Koşucu soyutlaması (`runner.ts` / `runner-docker.ts` / `runner-ssh.ts` / `runner-run.ts`, yerel hata açık) üretim yoluna `AgentInvoker` dikişi (P-3.2) üzerinden bağlanır: açıkça yapılan çağrılar `resolveRunner(...).runner.execute(...)` kullanır. Koşucu EX-1.1'den beri açıklayıcı biçimde seçilebilir — görev şemasının / RPC `create_task`/`update_task`/`run_mission`'ın `runner` alanı üzerinden; geçici çalıştırmalar için `agent-steward run --runner local|docker|ssh`
  (`--runner-image/--runner-host/--runner-user/--runner-opt-out` ile). `add` CLI alt komutu yoktur — kayıtlı görevler koşucuyu şema/RPC/GUI üzerinden alır. Seçim, kodlanmış bir `runner-run.js` köprüsü olarak kayıtlı işletim sistemi takvimi sarfına gömülüdür; böylece planlı çalıştırma etkileşimli olanın aynı taşıma katmanını kullanır. Geçersiz, eksik veya kullanılamayan koşucu yapılandırması `local`'a (hata açık) düşer; `docker`/`ssh` ayrıca görsel ve karşılık gelen ikiliyi gerektirir. EX-1.2'den beri rol devri ve otopsi politikaları `src/core/agents.ts`'den çalışma döngüsünün kendisinin bir parçasıdır: her adım `assignRole(...)` (`worker` → `reviewer`) ile `StepExecutionInput.agentRole` üzerinden alır ve hatalar `postmortem()` ile sınıflandırılır, `ExecutedStep.postmortem`'de kaydedilir. Kamuoyu yeniden dışa aktarım API uyumluluğu için kalır ancak artık politikaları etkinleştirmenin tek yolu değildir. Kendini düzeltme tekrar denemesi açıkça `ExecutePlanOptions.agentPolicies.retry.maxAttempts > 1` ile açılır; varsayılan tek denemedir, böylece mevcut çalıştırmalar deterministik kalır. Gizli anahtarlar, kota ve bilinmeyen nedenler asla tekrar deneme edilmez. `agents-advanced.ts`'deki gelişmiş temel bileşenler hâlâ saf yardımcı fonksiyonlardır ve döngüyü değiştirmez. EX-1.3 taşıma bağımsızlığını kanıtlar: `test-execution-pipeline.mjs`, farklı betimlemelere sahip iki `StepExecutor` üzerinden aynı değişmez planı ve görevi çalıştırır (doğrudan `opencode` ve `mission-wrapper`) ve adım sonucunun bayt-bayt aynı olduğunu ve adım başına izlerin eşit olduğunu doğrular; yalnızca `runId` ve taşıma kimliği farklıdır.
- `checkBudgetGate` / `checkRunBudgetGate`, araç/R

## Veri akışı

**Görev oluştur**

1. Agent tool / GUI / import çağrıları `schedulerCreateTask(...)` fonksiyonunu kullanır.
2. Tanımlar doğrulanır (cron, workspace yolu, matrix kuralları); eklenti dizini altında bir prompt dosyası ve bir wrapper scripti yazılır; görevin workspace'inde ortam değişkenleri varsa `<PLUGIN_DIR>/env/<sanitized>.env` yazılır (POSIX üzerinde `0600` mod).
3. Bir OS girişi platform backend üzerinden oluşturulur.
4. Tanım `tasks.definition_json` içinde saklanır.

**Bir görev çalıştır**

1. İşletim sistemi planlayıcısı sarıcıyı başlatır.
2. Görev zaman tabanına sahipse (poll-mode cron, yabancı saat dilimi veya bir
   başlatma penceresi), sarıcı önce `node dist/core/schedule-gate.js` çalıştırır:
   uzatılmış cronu görevin saat diliminde yeniden kontrol eder ve şu an başlatma
   penceresinin dışındaysa pencere açılana kadar bekler (postpone, bir defer dosyası
   ile deduplenir) veya sessizce atlamak için kod 3 ile çıkar.
3. Sarıcı kilidi alır (`locks/<task>.lock`), günlüğü yazar
   (`logs/<task>.log`), çalışma alanı ortamını `<PLUGIN_DIR>/env/<sanitized>.env`
   dosyasından yükler (Windows `-EnvFile`, POSIX `set -a; . "$ENV_FILE"; set +a`)
   ve prompt dosyasıyla `opencode run`'u başlatır. Prompt `--`'den sonra
   geçirilir, böylece `-` ile başlayan bir prompt hiçbir zaman bir seçenek olarak
   ayrıştırılmaz. Çıktı günlüğe akışkan biçimde yazılır.
4. Süreç bittiğinde sarıcı zaman aşımı sonucunu uygular, Quality Gate'i ve post-flight
   kancasını çalıştırır. Windows'ta gözcü süreç ağacını CIM üzerinden anlık görüntüler
   ve ardından WMI'ye, sonra `tasklist`/`Get-Process`'e düşer; hiç ağaç verisi
   mevcut değilse kapalı hata durumuna düşer ve kök süreç ağacını `taskkill /F /T`
   ile öldürür.
5. Sarıcı `node dist/core/record-history.js --finish ...` çağrısını durum, süre,
   token, maliyet, model ve kanca sonuçlarıyla birlikte yapar.
6. Kayıtçı `history` dosyasını yazar, `metrics`'i günceller, ardından tekrar denemeleri,
   görev zincirlerini, DAG bağımlılarını ve matris devamını değerlendirir.

**Okuma durumu**

`collectTasksView()` (araçlar, RPC ve GUI tarafından paylaşılan) tanımları, en son
geçmiş kaydı ve metrikleri bir `TaskItem` içinde birleştirir. Matrix ebeveynleri,
kendi son çalıştırmalarından değil, klonlarından toplanan bir durum alır.

## Router (3 katmanlı)

Rota, bilinen adım türleri için bir model kullanmadan her görev adımının *nasıl* çalıştığını belirler — doğrudan yerel çağrı, MCP taşıma katmanı veya bulut modeli.

### Katman 1 — statik kurallar (0 token, anında)

Görev türü → taşıyıcı + yürütücü eşleme tablosu. Çoğu işlem önceden bilinir; model gerekmez.

| Görev türü | Taşıma | Çalıştırıcı |
| --- | --- | --- |
| `read_file` | doğrudan | yerel |
| `write_file` | doğrudan | yerel |
| `run_tests` | doğrudan | yerel |
| `mission` | doğrudan | yerel |
| `apply_diff` | doğrudan | yerel |
| `github_create_pr` | mcp | yerel |
| `jira_update_task` | mcp | bulut |

Ajan bir dosya okumak istiyor → yönlendirici tabloya bakar → `direct + local` görür → MCP olmadan, model olmadan doğrudan çalıştırır.

Uygulama (Sprint 36.5.a): `src/core/router/rules.ts` — dondurulmuş tablo `STATIC_ROUTE_RULES`, `routeStaticStep(taskType)` (`Run Tests` / `run-tests` → `run_tests` değerlerini normalize eder), `isStaticTaskType`, `listStaticRouteRules`. Modül hem bir veritabanı, hem bir model, hem de bir taşıma katmanı içermiyor, bu yüzden sıcak yol fiziksel olarak token maliyeti oluşturamaz; bilinmeyen bir tür `undefined` döndürür ve Layer 2'ye iletilir. Kapsama — `test-router-rules.mjs` (22 kontrol, bunların arasında 50 ms'den hızlı 1000 yönlendirme).

### Katman 2 — Yetenek Haritası (0 token, hızlı)

SQLite tablosu `task_type → model / success_rate / first_pass_rate / avg_cost / avg_time / last_10_runs`. Kapı sonuçlarına göre eğitildi (CONCEPT §9 öğrenme döngüsü).

- `effective_success_rate ≥ 0.85` → yerel yönlendirme
- `effective_success_rate ≤ 0.30` → buluta tırmanma veya "incelemeye ihtiyaç var"

`effective_success_rate = 0.7 × decayed_success_rate + 0.3 × first_pass_rate`.
`decayed_success_rate`, `last_10_runs` üzerinde yarı ömürü 8 sonuç olan bir şekilde hesaplanır (taze bir sonuç 1 ağırlığındadır, her 8 adımda öncekilerin her biri yarısı kadar), bu nedenle yakın geçmişteki başarısızlıklar eski başarıları hızla ağırlıklı hale getirir. `first_pass_rate`, ilk denemede (`attempts = 1`) elde edilen başarı payıdır; açık bir `firstPass` bayrağı, belirli bir sonuç için bunu değiştirmeyi sağlar.

Bu öğrenme döngüsüdür: yönlendirici kapılardan öğrenir ve kararı kendisi için token harcamadan daha doğru hale gelir.

Uygulama (Sprint 36.5.b, B13): `src/db/capability-repo.ts`, `capability_map` tablosu (`SCHEMA_VERSION = 17`). `recordCapabilityOutcome` sayaçları (`runs_total`, `runs_passed`, `first_pass_count`), kümülatif `success_rate` ve kaydırılan maliyet/süre ortalamalarını günceller, `last_10_runs`'ı (JSON, en yeni sağda) depolar. `decideCapabilityRoute` kurallara göre karar verir: `MIN_RUNS_FOR_DECISION = 3` sonucu sayısından az → `explore` (Katman 3 karar verir), `effective_success_rate ≥ 0.85` → `local`, `≤ 0.30` → `cloud`, eşikler arasında → `review`. Eşikler parametre olarak geçirilir, böylece veri göçü olmadan politika değiştirilebilir. v9 → v10 göçünde eski kayıtlar `first_pass_count = runs_passed` değerini alır (eski başarılar ilk denemede başarı olarak sayılır). Kapsam — `test-capability-map.mjs`.

ST-121.2: yürütme, defteri ve öğrenmeyi doğrudan birbirine bağlar. Standart yol, her `gate_outcomes` yazmasından sonra `src/db/capability-repo.ts`'den `capabilityRouterLearn()` çağırır: `capability_map`'dan bir anlık görüntü oluşturur, herkese açık `CapabilityRouter.learn(outcome)` uygulamasını uygular ve sonucu kaydeder. Tırmanma (escalation) dalı aynı kararı `persist:false` ile hesaplar (yazma zaten `recordGateVerdict`'i yapar), böylece sonuç iki kez sayılmaz. Tırmanma yalnızca yerel model istatistiksel olarak çekmediğinde (`escalationAllowedByLearning`) `cloud`/`review`'e izin verir; güvenilir bir `local` durumunda bastırılır ve veri yoksa sınırlı keşif bütçesi uygulanır. `flake`/`infra_fail` öğrenmesi hiçbir şeyi etkilemez.

EV-2.3: Veri azsa ve harita `explore` üretirse, sınırsız araştırma yerine **sınırlandırılmış explore bütçesi** ve deterministik bir bandit etkinleştirilir. `src/core/router/capability-math.ts` içindeki `decideExploreBandit` saf bir fonksiyondur: `taskType`'nin FNV-1a hash'ine dayalı ε-greedy (hiçbir `Math.random` kullanılmadan), eşit ödüllerde yerel öncelikli; varsayılan limitler `maxRuns=3`, UTC penceresi başına `maxTokens=20000`. Katı sınır: token veya çalışma tüketildiğinde rota `review` olur ve nedeni `explore-token-budget-exhausted` / `explore-budget-exhausted` olur; sınırda `local`'a düşüş `explore-budget-near-limit` olur. Kullanım, `settings` altında `explore_budget_v1` anahtarında saklanır (`src/db/capability-repo.ts` içindeki `getExploreUsage`/`consumeExploreUsage`), başlatılmadan **önce** debiteden, şema göçü gerekmez. Kapsam — `test-router.mjs`, `test-router-dispatch.mjs`, `test-execution-pipeline.mjs`.

Detail 3.19 / S-2: formüller ve eşikler saf bir modüle taşındı `src/core/router/capability-math.ts` (ne DB ne de `@opencode-*`). Hem SQLite haritası hem de herkese açık alt yol `agent-steward/router` bunu kullanır; öğrenmeyi bellekte saklar ve deterministik bir anlık görüntüyle durumu aktarır (`version: 1`). Bu, yönlendiriciyi eklenti süreci dışında eğitmeyi ve kalıcı katman olmadan rota kalitesini kontrol etmeyi sağlar. Detaylar — [docs/ROUTER.md](ROUTER.md).

### Katman 3 — yerel model (çözümleme ve belirsizlik yalnızca)

Model her adımı yönlendirmiyor. Sadece:
1. Görevi türleri (planlama) içeren adımlara ayırır;
2. Belirsizliği çözer (Capability Map'de veri yoksa Explore modu).

Sonrasında her adım Layer 1 ve Layer 2'den geçer. Layer 3, **görev parçalamasıdır**, adım yönlendirmesi değildir: *ne* yapılacağını belirler, ancak *nerede* yürütüleceğini asla seçmez. `src/core/router/dispatch.ts:15` içindeki `RouteSource` yalnızca `static` ve `capability` değerlerini kabul eder; orada `model`/`planner` değerleri yoktur ve `routeStep`, `planner`'ı içe aktarmaz.

**Uygulama (Sprint 36.5.c):** `src/core/router/planner.ts`. `planMission(mission, { decomposer, maxSteps })` her görev için bir kez ayrıştırıcıyı — yerel bir model — çağırır ve türleri `normalizeTaskType` ile normalize eder; ayrıştırıcı yoksa `decomposeHeuristically` anahtar kelimeye göre çalışır, ağ veya model olmadan. `planMissionSync`, senkron konumlar için varyanttır. Bir plan adımı yalnızca `stepName` ve `taskType` içerir; rota seçimi hâlâ katmanlar 1–2'de kalır; statik kuralların dışındaki türler `ambiguousTaskTypes`'e `decideCapabilityRoute` için toplanır. Boş bir görev, boş veya bozuk bir model planı — sessiz bir plan değil, bir hata. Kapsam — `test-planner.mjs`.

**Uygulama (Sprint 36.5.d):** `src/core/router/escalation.ts` içindeki `escalateAfterGate(current, gate)` bir `passed` bayrağına ve `local → cloud → review → blocked` geçiş tablosuna dayanarak bir adımın kaderini belirler. Modül hem veritabanını hem modeli hem de ağ'ı içe aktarmaz: bunlar saf fonksiyonlardır (`nextGateTarget`, `isEscalationExhausted`, `escalationChain`), bu yüzden 1000 karar milisaniyenin bir kısmını maliyet eder. `blocked` durumuna geçmek, otomatik seviyelerin tükendiği ve bir insanın gerektiği anlamına gelir.

Katmanlar 1–2, `src/core/router/dispatch.ts` içindeki `routeStep(taskType, thresholds, options?)` ile birleştirilir: önce statik kural (0 token), ardından Capability Map. `options.exploreBudget.enabled` ayarlandığında ve harita kararı `explore` olduğunda EV-2.3'ten gelen bandit etkinleştirilir: `local`/`cloud`/`review` rotası banditin gerekçesiyle ve bir `exploreBandit` alanıyla birlikte döndürülür; seçenekler olmadan davranış önceki gibi kalır — transport ve executor olmadan `explore`. `review` için rota yine transport ve executor olmadan döndürülür — henüz hiçbir şey çalıştırılmayacak. Modül `planner`'ı içe aktarmaz, böylece bilinen bir görev tipi modelde yanlışlıkla ulaşamaz; bu, `test-router-dispatch.mjs` testi tarafından kilitlenir, bu test ayrıca statiklerin `capability_map` içinde kayıtlar bırakmadığını ve veritabanı başlatılmadan bile çalıştığını doğrular.

### Tırmanma

Kapı hatasında yönlendirici buluta **kural gereği** yükseltir, modelin katılımı olmadan.

---

## Modüller

| Path | Role |
| --- | --- |
| `src/index.ts` | Plugin yaşam döngüsü, 34 agent aracı (araç profiliyle filtrelendi), 63 RPC işleyicisi, görev CRUD, görünüm montajı; `dry_run`, `compact` geçmişi ve kısa çekirdek-aracı şemaları |
| `src/core/tool-profile.ts` | Araç profilleri `core` (11 okuma/kontrol aracı, `emit_event` ve eski görev temizliği için `delete_task` dahil), `admin` (+9 gelişmiş/yönetim aracı), `all` (tam 34); `AGENT_STEWARD_TOOL_PROFILE` arayüzü seçer |
| `src/rpc.ts` | Her RPC yöntemi için JSON şema sözleşmeleri |
| `src/server.ts` | Yerel web paneli HTTP sunucusu ve HTML renderleme (tek GUI yüzeyi) |
| `src/skill.ts` | Paketli agent becerisini yükler ve kaydeder |
| `src/task-transfer.ts` | Dışa aktarma/içe aktarma, doğrulama, `MatrixConfig` tipleri |
| `src/profiles.ts` | Profil dizini çözümleme: profil başına plugin dizini (`default` için base, adlı profiller için `<base>/profiles/<name>`); profil adı, işaretleme, port, oluşturma/silme/değiştirme |
| `src/workspaces.ts` | Çalışma alanı kaydı ve yol doğrulama; ortam çiftleri ve `.env` dosyası çözümleme ile gizli veri maskesi |
| `src/templates.ts` | Yeniden kullanılabilir görev şablonları |
| `src/settings.ts` | Plugin ayarları: bildirimler, geçmiş saklama süresi, denetim, arayüz dili (`auto`/`ru`/`en`/`zh`/`tr`) ve son bilinen arayüz dili, yerel AI/triasaj |
| `src/i18n.ts` | Arayüz dili modu (`auto` varsayılan, OpenCode'ı takip eder; `ru`/`en`/`zh`/`tr` açık), BCP 47 eşlemesi, `locales/` içinde dört JSON kataloğu, ICU alt kümesi (`{param}`, `plural`) yerleşik `Intl` ile, yedek kataloğu `ru` |
| `src/notifications.ts` | Çok kanallı teslimat (webhook, Telegram, yerel OS) yeniden denemeler/geri çekmeyle, şablonlar, görev filtreleri, sessiz saatler, matrix ve takılı-klon bildirimleri, günlük/haftalık özet |
| `src/core/telegram.ts` | Telegram Bot API `sendMessage`: parse-mode kaçışları, panel bağlantısı, token doğrulama ve maskesi |
| `src/core/native-notify.ts` | Yerel OS bildirimleri: Windows Toast (PowerShell/WinRT), macOS `osascript`, Linux `notify-send`; harici bağımlılık yok |
| `src/core/secrets.ts` | Şifreli gizli veri deposu (AES-256-GCM, `secrets.key` 0600, `${secret:NAME}` referansları, kırpma) |
| `src/core/audit.ts` | SQLite denetim günlüğü (`audit_log`), kırpılmış ayrıntılar, saklama süresi temizliği |
| `src/history.ts` | Geçmiş modeli ve durum tipleri |
| `src/version.ts` | Çalışma zamanı plugin sürümü (package.json'ı okur) |
| `src/core/retention.ts` | Günlük geçmiş budaması ve artımlı vacuum |
| `src/core/analytics.ts` | Saf 14 günlük analiz ve CSV dışa aktarma |
| `src/core/savings.ts` | Karşıt senaryo tasarruf raporu (`net_savings_usd`) analiz/CSV için |
| `src/core/reliability-scorecard.ts` | Kamuoyu güvenilirlik metriği: objektif kapı sonuçları, ilk geçiş oranı ve tasarruf edilen token payı, yöntem ve örneklem büyüklüğüyle (S-3) |
| `src/core/recipes.ts` | Kapıyı geçen tarif kütüphanesi: pipeline YAML plus objektif kapı kanıtı, saf `verifyRecipe()`/`verifyAllRecipes()` (S-4) |
| `src/core/verified-chat.ts` | Doğrulanmış sohbet: objektif kapı, kaynak alıntısı veya kapıyı geçen tarif bulunduğunda yalnızca o yanıt verir; aksi halde reddeder (S-5) |
| `src/core/scaffold.ts` | Kapıyı geçen tariflerden tek komut iskeletleme: doğrulanmış tarif → pipeline YAML, README ve kapı betiği (S-6) |
| `src/core/execution.ts` | Çalıştırma planı, adım yürütücü, kalite kapısı, defter yazımları ve tırmanma |
| `src/core/mission.ts` | Anlık görev → `RunContext`, `createRun`'dan önce onay ve bütçe kapıları |
| `src/core/scheduler/` | Platform arka uçları, kayıt, loglar |
| `src/core/ps-wrapper.ts` | PowerShell sarı film şablonu ve `.cmd` üretimi |
| `src/core/wrappers/bash.ts` | POSIX sarı film şablonu |
| `src/core/record-history.ts` | Kaydedici: geçmiş, yeniden denemeler, zincirler, DAG, matrix devamı, kullanım OpenCode DB'ye ve çevrimdışı tahminine düşer |
| `src/core/opencode-usage.ts` | Sadece okuma OpenCode DB kullanım sorgulaması (çalıştırmanın ±2 s penceresi) |
| `src/core/usage-surface.ts` | Sağlayıcı kullanımı yoksa deterministik çevrimdışı token/maliyet tahmini (`estimateRunUsage`) |
| `src/core/budget.ts` | Günlük/haftalık bütçe raporu ve `checkBudgetGate`, `get_metrics` için 14 günlük `tokenEfficiencyScore` |
| `src/core/approval-api.ts` | Onay kuyruğu arayüzü (`list_approvals` / `decide_approval`) ve onaylanan planların otomatik yeniden başlatılması |
| `src/core/agents.ts`, `src/core/agents-advanced.ts` | Agent yürütücü soyutlaması ve gelişmiş yönlendirme/çalıştırma yolları |
| `src/core/runner.ts`, `src/core/runner-docker.ts`, `src/core/runner-ssh.ts`, `src/core/runner-run.ts` | Yürütücü soyutlaması ve Docker/SSH uygulamaları (`resolveRunner`, yerel sunucuya açık hata; `AgentInvoker.invoke`'a bağlı — P-3.2 ve `runner-run.js` köprüsü üzerinden planlanmış sarı filmlere bağlı — EX-1.1) |
| `src/core/environment.ts` | Yürütücü/yürütücü seçimi için ortam çözümleyici |
| `src/core/matrix.ts` | Yayılım, toplama, senkronizasyon, iptal, yetim temizleme |
| `src/core/dry-run.ts` | Pipeline simülasyonu (topolojik sıra, komutlar, cwd, roller ve son çalıştırmalardan tahminler; hiçbir çalışma) |
| `src/core/lock.ts` | Tek örnek kilit yöneticisi |
| `src/core/file-watcher.ts` | chokidar tabanlı dosya tetikleyicileri |
| `src/core/local-ai.ts` | Yerel AI triyası: kurallı yedekli LLM sınıflandırıcı, gölge mod, açık hata, `manage_local_ai` desteği |
| `src/core/cron-to-schtasks.ts` | Cron → Görev Planlayıcı çevirisi |
| `src/core/schedule-v2.ts` | Genişletilmiş cron ayrıştırıcı/eşleyici, saat dilimi matematiği, başlatma pencereleri, anket modu kararları |
| `src/core/schedule-gate.ts` | Arayüz tarafı kapı: cron yeniden kontrolü (anket modu), pencere erteleme, erteleme dosyası |
| `src/db/` | SQLite erişimi: şema, göçler, depolar, toparlanma; `runs-repo.ts` kalıcı `runs`/`run_steps` durumunu korur, `run-journal.ts` her adımın çevresinde geçişleri yazar, `run-resume.ts` çökmüş zinciri devam ettirir, `step-idempotency.ts` adımları anahtarla yeniden oynatır, `run-dlq.ts` deterministik olarak başarıs

## Planlama arka uçları

`scheduler/registry.ts` bir görev adıyla işletim sistemi girişi arasındaki eşlemeyi korur.
`scheduler/index.ts` bir arka uç seçimi yapar `process.platform`.

| Platform | Backend | Notlar |
| --- | --- | --- |
| Windows | `schtasks.exe` | Cron, `MINUTE/HOURLY/DAILY/WEEKLY/MONTHLY` bayraklarına çevrilir; cron olmayan tetikleyiciler `31.12.2099` üzerinde **etkin** bir `ONCE` giriş olarak kaydedilir (Durum `Ready`, kendiliğinden hiç çalışmaz) |
| Linux | `crontab` | Plugin işareti olan görev satırları `crontab -` ile yeniden yazılır |
| macOS | `launchd` | `StartCalendarInterval` plist'leri |
| POSIX yedek | `crontab` | launchd kullanılamadığında kullanılır |

Dosya ve MCP tetikleyicileri zaman tabanlı değildir. Hâlâ uzak gelecekteki tek seferlik bir giriş olarak kaydedilirler ki `runMatrix`, DAG bağımlılıkları ve elle tetiklenen çalıştırmalar onları başlatabilsin; işletim sistemi bunları kendiliğinden hiç çalıştırmaz. Dosya tetikleyicileri ayrıca plugin host içinde chokidar tarafından izlenir.

## Çalıştırma sarmalayıcı

Sarmalayıcı görev başına üretilir ve yürütme politikasının uygulandığı tek yerdir:

| Konu | Uygulama |
| --- | --- |
| Çalışma dizini | Görevin `workingDirectory`, çalışma alanı yolu veya plugin dizini |
| Prompt | Prompt dosyasına yazılır, `opencode run`'a geçirilir |
| Süre sınırı | `timeoutSeconds`; süresi dolduğunda çocuk süreç ağacı durdurulur ve çalışma `timeout` olarak işaretlenir (Windows: CIM → WMI → `tasklist`/`Get-Process`, hata-yapan ağaç öldürme) |
| Çalışma alanı ortam değişkenleri | Çalışma alanının `.env` dosyasından değişkenler ve açıkça belirtilen çiftler, `opencode run`'dan önce enjekte edilir (sarmalayıcı `env:` / `export`); gizlilik gösteren anahtarlar loglarda maskeleme edilir; kapı paketleri miras alınan `AGENT_STEWARD_GATE_ALLOW_PATHS` / `AGENT_STEWARD_CHILD_RUN` değerlerini sıfırlamalıdır ki deterministik kalsın (PL-84) |
| Aşırı bindirme | Görev başına kilit dosyası; ikinci başlatma anında çıkış yapar ve `skipped` kaydeder |
| Ön uçuş | `beforeScript`; sıfırdan farklı çıkış `preFlight`'i başarısız olarak işaretler |
| Kalite kapısı | Başarılı bir çalıştırmadan sonra `qualityGate`; sıfırdan farklı çıkış çalıştırmayı hataya çevirir |
| Son uçuş | `afterScript`; sıfırdan farklı çıkış raporlanır ama bir başarıyı yeniden yazmaz |
| Kayıt | `logs/` altında görev başına yalnızca eklenen log |
| Geçmiş | Kaydediciye `--start` ve `--finish` ile çağırır |

**Prompt kodlaması (PL-139).** Prompt dosyası UTF-8 (Windows'ta PowerShell 5.1'in Kiril'i doğru çözmek için BOM gerektirdiği için BOM ile) yazılır ve sarmalayıcı tarafından `Get-Content -Raw -Encoding UTF8` ile okunur (`core/ps-wrapper.ts`). PowerShell konsolu veya `Win32_Process.CommandLine` üzerinden promptu yazdırırken gözlenen moji, dosyanın bozuk olduğu anlamına gelmez; terminalin kod sayfasının bir yan ürünü olabilir — dosyayı UTF-8 olarak geri okuyarak doğrulayın.

**Kapı girişi ve çalışma ağacı anlık görüntüleri.** `qualityGate`'i olan bir görev, oluşturulduğu anda kapı komutunun, promptun ve süre sınırının bir hash'ini saklar (`core/gate-integrity.ts`, `gate-snapshots/*.json`); kapı çalışmadan önce her iki sarmalayıcı da bu hash'i doğrular ve eşleşme yoksa hata-yapan davranır (G-1.2). **PL-25:** görev çalışırken paralel bir ajan `src/`'ı taahhüt etmeden düzenleyebilir, bu da başlangıç lint'ini yeşil ve son uçuş kapısını başkasının taahhüt edilmemiş kodunda başarısız yapardı. Sarmalayıcılar şimdi görev başlangıcında da bir çalışma ağacı anlık görüntüsü yakalar — `HEAD` ve koruma yolları üzerinden `git status --porcelain --untracked-files=no` — kardeş bir `*.worktree.json` dosyasına, ve kapıdan hemen önce bunu doğrular. Varsayılan koruma yolları `src`, `test-*.mjs` ve `test-docs.mjs`'tir (ST-61.1): kök testleri kapıyı kendisi tanımlar, bu yüzden `--start`'tan sonra düzenlemek yerine geçiren bir kapı olarak kabul edilir ve hata-yapan davranır. Bunlar `AGENT_STEWARD_GATE_GUARD_PATHS` (ayırıcı `|` veya `;`) ile tamamen değiştirilebilir, `AGENT_STEWARD_GATE_ALLOW_PATHS` ise görevin kendi açıkça bildirilen dosyalarını hariç tutar. Çalışma sırasında `HEAD` veya korunan çalışma ağacı değiştiyse kapı atlanır ve çalışma açık bir mesajla (değişen yolları adlandırarak) hata olarak işaretlenir (ST-61.2); git olmayan dizinler koruma altına alınmaz. Bu, başka bir görev tarafından değiştirilen kodun veya testlerin yeşil bir kapı ile sertifikalanmasını engeller.

**Tek tip lock-token formatı (B6).** Node (`src/core/lock.ts`), PowerShell
(`src/core/ps-wrapper.ts`) ve bash (`src/core/wrappers/bash.ts`) tek bir
kayıt sahibi formatı kullanır: `<pid>-<iso>` (Node token için `-<uuid>`
ekler). Üç taraf da eski biçimleri anlar:
`<iso>|<pid>` (legacy PowerShell), `<pid>-<epoch>-<uuid>` (legacy Node) ve
bash pid-dosyasından çıplak `<pid>`. Ortak parser — Node'daki
`parseLockToken()`, PS'deki `Get-LockOwnerPid` ve bash'deki
`parse_lock_pid` — önce `<pid>-…` kontrolünden önce legacy
`<iso>|<pid>`'i ayrıştırır: eskiden ISO yılı PID olarak kabul edilirdi,
bu yüzden canlı lock yerini kaybediyordu. `<lock>.d` önekine sahip bash
Node/PS dosyalı lock'ı kontrol eder ve sahibi canlıysa görevi başlatmaz.
`test-lock-format.mjs` parserleri ve iki yönlü interop'u kontrol eder.

**`.lock.d` kataloğunun devre dışı bırakılması (B7).** Plugin başlatıldığında `LockManager.initialize()` sahibi `<task>.lock.d/pid` dosyasından `.lock` ile aynı ayrıştırıcıyı kullanarak okur ve süreç canlı olduğu sürece kataloğa dokunmaz — 24 saatten eski olsa bile (çünkü `timeoutSeconds: 0` olan bir görev yasal olarak uzun süre çalışabilir). Yaş yalnızca yedekleme (fallback) olarak kullanılır: pid dosyası olmayan veya ölü PID içeren katalog, `.stale-*` hedefine atomik bir `rename` ile taşınır. Test — `test-stale-lock.mjs` (canlı PID korunur, ölü ve adsız katalog devre dışı bırakılır).

Windows PowerShell ve `.cmd` kısayollarını kullanır; POSIX ise bash kullanır. Her iki sarıcı da şablonlardan üretilir, böylece politika platformlar arasında aynı kalır.

## Tarihçe, metrikler ve toparlanma

`history` her çalışma başına bir satır saklar: durum (`running`, `success`, `error`, `timeout`,
`partial`), başlangıç/bitiş zaman damgaları, süre, hata metni, tokenlar, maliyet, model,
ön/son uçuş sonuçları, zincirleme sonraki görev, çalışma alanı ve araç kısıtlamaları.
`metrics` görev başına sayaçları ve toplamları tutar.

Kullanım (token/maliyet) çözümü hem kayıtçı modlarında da geçerlidir: açık wrapper argümanları önceliklidir ve `-` değeri aldıklarında kayıtçı son argüman olarak geçirilen log yolunu (`parseUsageFromLog`) kullanır. Bu, `--finish` (12. argüman) ve `--start` öncesi miras kalan moda (11. argüman, B10) için de geçerlidir; eksik/okunamayan bir log, kaydı başarısız kılmak yerine bir sonraki kaynağa düşer. Birçok OpenCode sağlayıcısı (örneğin hy4-flash-free ve yerel Ollama) hiç kullanım satırı yazmaz, bu yüzden yalnızca `parseUsageFromLog` tokenları sıfırda bırakır. Bu durumda `core/opencode-usage.ts`, OpenCode'un kendi SQLite veritabanını salt-okunur olarak okur (`~/.local/share/opencode/opencode.db`, `OPENCODE_USAGE_DB` ile değiştirilebilir) ve çalışma penceresi boyunca ±2 s aralığında `message.data` içindeki assistant-message `tokens`/`cost` değerlerini toplar; isteğe bağlı olarak görevin çalışma dizinine kısıtlıdır. `record-history.ts`, yalnızca hâlâ eksik alanları doldurur ve `usage.from_opencode_db` yapılandırılmış olayı yayar; eksik veya kilitli bir veritabanı yoksayılır. Çevrimdışı araç-yüzey ölçümü `core/usage-surface.ts` içinde yer alır: enjekte edilen bir tokenizer kabul eder (test `gpt-tokenizer` kullanır), böylece 34 araçlık kayıt defterinin bildirilen boyutu gerçek bir token sayımıdır, karakter heuristiği değil. Yukarıdaki kaynaklardan hiçbiri kullanım bildirmediğinde, `resolveUsageWithOfflineFallback`, `estimateRunUsage` (prompt + log kuyruğu, ~4 karakter/token) çalıştırır ve sonucu `usage.offline_estimate` olayıyla kaydeder; gerçek değerler asla üzerine yazılmaz.

Eğer host veya makine çalışırken ölürse, satır `running` durumunda kalır. Bir sonraki eklenti etkinleştirmesinde `db/recovery.ts`, eski `running` satırlarını `error` olarak işaretler; böylece arayüz kalıcı olarak çalışan bir görev göstermez.

Tarih kayıtları saklama süresiyle sınırlandırılır: `settings.json` içinde `history.retentionDays` ve
`history.maxRecords` (varsayılanlar 30 / 5000, `0` değerini devre dışı bırakır) taşınır. Temizleme, eklenti başlatıldığında en fazla bir kez çalışır (`core/retention.ts`); yalnızca tamamlanmış satırları `db/history-repo.ts` içindeki `pruneHistory` ile kırpıp ardından `PRAGMA incremental_vacuum` alanı boşaltır. `metrics` içindeki toplamlar hiç kırpılmaz. Dönem analitiği (günlük kutular, başarı oranı, jetonlar, maliyet, matris/model kırılımları) `core/analytics.ts` tarafından hesaplanır ve `get_analytics` / `GET /api/analytics` olarak sunulur; panel 14 günlük bir blok gösterir ve `GET /api/history/export` CSV/JSON sağlar.

## Mali kontrolleri ve araç arayüzü

3.10/3.11 çalışması, yürütme semantiğini değiştirmeden ajanın token faturasını azalttı:

- **Araç profilleri** (`src/core/tool-profile.ts`): `core` 11 araç sunar
  (`schedule_task`, `update_task`, `list_tasks`, `delete_task`, `run_task_now`,
  `get_history`, `get_task_logs`, `dry_run`, `get_dashboard_info`, `backup_db`, `emit_event`),
  `admin` 9 gelişmiş/yönetim aracını ekler ve `all` tüm 34 aracını sunar.
  `AGENT_STEWARD_TOOL_PROFILE` profili seçer ve
  `filterToolSpecsByProfile` kayıtlanma anında onu uygular. 17 "kalın" şema
  anahtarı (`matrix`, `guards`, `dependsOn`, `retry*`, `nextTaskOn*`,
  `watch*`, `git*`, `activeDays`, `windowPolicy`, `runWhenLoggedOff`,
  `sessionMaxRuns`, `workspaceId`) yalnızca `schedule_advanced` /
  `update_advanced` üzerinde tanımlanır; bu, her core-profil isteği için yaklaşık 4,5k jeton tasarruf sağlar.
  - **QA-PORT-4 / PL-129 — core profilde olay odaklı görevler**: `mcpEvent`
    `coreScheduleTaskSchema`'nın

Her çalışmada `tokenBudget` uygulandı (`evaluateTaskTokenBudgetGate`) tool/RPC/manuel
ve OS-scheduler yollarında. Maliyet tahmini (`forecastSpend`, E-4.1) ve Grafana JSON dışa aktarımı
(`buildGrafanaDashboard`, E-4.2) uygulandı ve metrikler üzerinden sunuldu. `tokenEfficiencyScore`
KPI'si (E-3.1) hesaplanıp raporlandı; ancak bu skoru çalışma kapısı olarak otomatik
uygulama bir tasarım kalebidir. Defter şeması (`SCHEMA_VERSION=22`) `tokens`/`cost_usd` değerlerini
`history` ve `gate_outcomes`'un ekonomik sütunlarında (ST-60.1) saklar.

## Zincirler, yeniden denemeler ve DAG

Üçü de bir çalışma tamamlandığında kayıt cihazı tarafından değerlendirilir:

- **Tekrar denemeleri** — `retryCount`/`retryDelay` ile tekrar deneme durumu dosyası, bir çökmenin sonsuza döngüye girmesini engeller. Tekrar denemeleri zincirlerden ve bağımlı görevlerden önce denenir.
- **Zincirler** — `nextTaskOnSuccess` / `nextTaskOnError` tam olarak bir takip görevi başlatır.
- **DAG** — `dependsOn`, her bağımlılığın en son çalışmasının başarılı olmasıyla karşılanır. Matris bağımlılığı için tüm klonlar başarılı olmalıdır; ebeveinin kendi toplu kaydı yeterli değildir.

`selectDependentsToTrigger(taskName, definitions, history)` saf bir fonksiyondur, bu da kuralları test edilebilir tutar.

**Bağımlılık tamamlanması bir olaydır, tek seferlik bir kilitleme değildir (PL-40).** Her seferinde bir bağımlılık bittiğinde, tamamlanması bağımlılıkların en son kayıtlarına karşı değerlendirilir. Tüm bağımlılıklar şu anda başarılıysa, bağımlı başlatılır — aynı neslin daha önceki bir çalışması zaten başlatmış olsa bile. İki ebeveynle bu, bağımlının ebeveyn tamamlamalarının her biri için bir kez çalışabileceği anlamına gelir (ör. `T5` ile `dependsOn: [T3, T4]`, `T3` bittiğinde `T4` hâlâ başarılıyken çalışır ve `T4` bittiğinde tekrar çalışır). Bu, eski ama başarılı bir kayda da uygulanır: eski bir başarı yine de kapıyı karşılar. Bağımlının kendi en son `startedAt` değeri yalnızca, en yeni bağımlılık `finishedAt` değerinden yeni olduğunda yeniden tetiklemeyi bastırır. Nesiller arasında dedupe yapmayın — `test-dag-latest-history.mjs` bunu kilitlemiştir. Tek tetik başına kesin tek çalışma için çok ebeveynli bir `dependsOn` yerine `nextTaskOnSuccess` kullanın.

## Matris yapıları

Matris görevi bir şablon, çalıştırılabilir bir görev değildir:

1. `expandMatrixTask(parent)` her çalışma alanı için bir klon üretir: `<parent>-matrix-<workspace>`, her biri kendi `workspaceId`, `matrixParentId`, dosya tetikleyici ve çalışma alanı başına uygulanmış geçersizliklerle.
2. `runMatrix(parent)` klonları `strategy` (`parallel`/`sequential`) ve `concurrency`'ye göre başlatır; ek klonlar ebeveyn üzerinde kalıcı olan `matrixQueue`'da bekler.
3. Her klon tamamlanmasında, kayıtlı `advanceMatrixAfterClone` (kuyruğu boşalt veya sıradaki sıralı klonu başlat) ve `finalizeMatrixIfComplete` çağrılır.
4. `aggregateMatrixResults(parent)` klon geçmişinden `success` / `error` / `partial` / `running` / `empty`'ı türetir.
5. `syncMatrixFamily(parent)` güncellemede mevcut klonları taze bir genişlemeden karşılaştırır: eksik klonlar oluşturulur, değişen klonlar güncellenir, fazladan klonlar kaldırılır. En son çalışması `running` olan klonlar hiçbir zaman dokunulmaz.

Ebeveyn yalnızca adıyla adreslenebilmesi için OS planlayıcısında uzak gelecekte tek seferlik bir giriş olarak kaydedilir; kendi kendine hiç çalışmaz.

## Çalışma Alanları

Çalışma alanı, bir kimlik, yol, isteğe bağlı uzak bağlantı ve renk olan adlandırılmış bir dizindir (genellikle bir git deposu). Çalışma alanları sağlar:

- bir görev için çalışma dizini (`workspaceId` yerine `workingDirectory`);
- matris hedefleri (`matrix.workspaceIds`);
- çalışma alanı başına geçersizlikler (`matrix.overrides`);
- pano gruplandırma;
- ortam değişkenleri: açık `KEY=VALUE` çiftleri ve isteğe bağlı bir `.env` dosyası (önce yüklenir, açık çiftler üstüne gelir), görev çalıştırmalarına sarıcı üzerinden enjekte edilir; gizlilik gösteren anahtarlar loglarda maskelenir.

Yollar, oluşturma, güncelleme ve içe aktarma sırasında doğrulanır: bir çalışma alanı mevcut bir dizine işaret etmelidir. Ortam anahtarları `^[A-Za-z_][A-Za-z0-9_]*$` düzenini karşılamalı; en fazla 100 çift.

## Tetikleyiciler

| Tetikleyici | Nasıl Çalışır |
| --- | --- |
| `cron` | Çevrilmiş programda OS planlayıcı |
| `file` | chokidar `watchPath`'ı izler; gecikmeli değişim görevi başlatır |
| `git` | Görev çalışma dizininde `HEAD`'ı sorgular; yeni commit'ler dal/yol/ihmal filtrelerine uyuyorsa çalışır |
| `mcp-event` | `emit_event` RPC/alet sunucu + olayı eşler ve abonentleri başlatır |

Cron ifadeleri standart 5 alanlıdır. Windows arka planı `schtasks`'ın ifade edebildiği alt kümeyi destekler; desteklenmeyen şekiller sessizce kaymaya bırakılmak yerine oluşturma sırasında açık bir hata ile reddedilir.

## Depolama

Her şey eklenti dizini altında yaşamaktadır:

| Platform | Yol |
| --- | --- |
| Windows | `%APPDATA%\opencode\agent-steward` (eski `windows-scheduler` otomatik olarak taşınır) |
| macOS/Linux | `$XDG_CONFIG_HOME/opencode/agent-steward` (varsayılan `~/.config/...`) |

```
scheduler.db      SQLite database (WAL; схема версионируется через PRAGMA user_version)
logs/             per-task run logs
locks/            lock files
wrappers/         generated .cmd / .sh wrappers
prompts/          prompt files
env/              per-workspace env files (<task>.env), mode 0600 on POSIX
```

Adlandırılmış profiller (Sprint 21) her biri bu ağacı
`<base>/profiles/<name>` altında kendi kopyasını taşır (`default` temel dizini kullanır). Profil dizini, veritabanı, ayarlar, loglar, wrapper'lar ve kilitler hepsi profil bazlı çözülür.

`OPENCODE_SCHEDULER_DB` ile veritabanı konumunu değiştirin (testler tarafından kullanılır). Tüm eklenti dizini (veritabanı, loglar, kilitler, sarmalayıcılar, promptlar) `OPENCODE_SCHEDULER_HOME` ile her platformda değiştirilebilir. Profil seçimi `OPENCODE_SCHEDULER_PROFILE` > `active-profile` işareti > `default` kullanır.

Şema evrimi ekleyicidir: `applySchema` her bağlantıda `CREATE TABLE IF NOT EXISTS` çalıştırır ve `PRAGMA table_info` sonrasında eksik sütunları ekler, böylece eklentinin yükseltilmesi için elle bir göç gerektirmez. `SCHEMA_VERSION` (şu anda `22`) `PRAGMA user_version` içinde saklanır; artımlı adımlar `MIGRATIONS` içinde yaşar.

### Dayanıklı çalışma durumu (Sprint 36.1)

Sprint 36.1, sürdürülebilir DAG çalıştırma katmanı için `runs` ve `run_steps`'i ekliyor:

| Tablo | Amaç |
| --- | --- |
| `runs` | Her çalıştırma için bir satır (`pending → running → passed/failed/cancelled`), `task_name`, `parent_run_id`, `workspace_id`, `started_at`, `finished_at`, `metadata_json` alanlarıyla |
| `run_steps` | Her adım için bir satır (`pending → running → passed/failed/skipped`), `position`, `attempt`, `idempotency_key`, `started_at`, `finished_at`, `error`, `output_json` alanlarıyla; `(run_id, step_name)` anahtarına göre benzersiz, çalıştırma ile birlikte kaskat silinir |

`src/db/runs-repo.ts` geçişleri sahiplendirir ve geçersiz olanları reddeder
(`InvalidTransitionError`). Başarısız bir adım açıkça yeniden denenebilir
(`retryStep`), bu da `attempt` sayacını artırır ve adımı `running` durumuna geri
döndürür. Tablolar süreç çöküşlerini ve yeniden bağlanmaları hayatta kalır, bu da
devam etme (36.2), idempotent adımlar (36.3) ve ölü mektup kuyruğu (36.4) için
ön koşuldur.

`src/db/run-journal.ts` (Sprint 36.1.b), adım gövdesini çalıştırmadan önce ve sonra her geçişi diske yazar: `beginStepAttempt`, gövde çalıştırılmadan önce `running` + `started_at`'ı commit eder; `recordStepSuccess`/`recordStepFailure` ise `passed`/`failed` (ve `finished_at`/`error`/`output_json`) commit'lerini gövdenin ardından yapar. Yüksek seviyeli sarmalayıcılar `runStepStatefully` / `runStepStatefullyAsync`, `body`'yi bu iki commit arasında çalıştırır ve hatasını yayarken yine de `failed`'i kaydeder. `recoverInterruptedSteps`, süreç çökmesinden sonra kalan her `running` adımı `failed` olarak işaretler — `attempt`'i koruyarak, böylece bir sonraki tekrar `attempt + 1` olur ve 1'den başlatılmaz. SQLite, `synchronous = NORMAL` ile WAL modunda çalışır; bu nedenle commit edilmiş bir geçiş `kill -9`'i hayatta kalır (yalnızca son devam eden commit bir güç kesintisinde kaybedilebilir).

### Adım kiraları (B12)

Şema v9, `run_steps`'e sahiplik ekler: `owner_id` (çalıştıran sürecin `hostname:pid:startedAt`) ve `lease_until`. `beginStepAttempt`, `running` durumunu taahhüt ettiğinde ikisini de yazarken, kira `STEP_LEASE_MS` (60 s) öncesinde başlar. `runStepStatefullyAsync`, kira üçte birinden bir kez daha yeniler; senkron zincirler uzun işten önce `renewStepLease(runId, stepName)` çağırır. `recoverInterruptedSteps`, kira eksik olan (eski satırlar) veya zaten süresi dolmuş yalnızca `running` adımlarını sonlandırır — canlı bir kira başka bir süreçte bulunur ve çalışmaya bırakılır. Bu nedenle `resumeRunSync` / `resumeRun`, canlı bir kira kaldığı sürece devam etmeyi reddeder; `recoverNow`, çağrırcının kirayı süresi dolmuş saymasını sağlar (testler ve gecikmeli kurtarma). Bu, yeniden başlatılan bir eklentinin canlı bir çalışanın adımını başarısız olarak işaretlemesini ve aynı adımı iki kez çalıştırmasını engeller.

### Ortanadan devam et (Sprint 36.2)

`src/db/run-resume.ts` bir çalışmayı çökmeden sonra devam ettirir. `run_steps.position`
(şema v3) doğrusal bir zincirin sırasını düzeltir — `created_at`, aynı işlemde eklenen
adımlar için aynı olabilir, bu yüzden sıralama için kullanılamaz; mevcut bir v2
veritabanında göç, `position` değerini ekleme sırasından geri doldurur.
`(run_id, position)` indeksi göçlerin ardından, `SCHEMA_SQL` içinde değil oluşturulur:
eski bir veritabanında sütun henüz mevcut değildir, bu yüzden erken bir `CREATE INDEX`
komutu `ALTER TABLE` adımından önce hata verir.
`findResumeStep`, `passed`/`skipped` olmayan ilk adımı döndürür.
`resumeRunSync` / `resumeRun` ardından:

1. `recoverInterruptedSteps` ile asılı kalan `running` adımlarını kurtar, böylece çökme mağduru `attempt + 1` ile yeniden denenir;
2. zaten geçmiş/atlanan adımları elleçicilerini çağırılmadan atla;
3. hiçbir yan etki gerçekleşmeden **önce** kalan her adımın elleçicisinin bulunduğunu doğrula;
4. `failed` bir çalışmayı yeniden aç (`reopenRun`, `failed → running` geçişinin tek yolu);
5. gerisini günlüğü üzerinden çalıştır ve çalışmayı `passed` veya `failed` olarak sonlandır.

Sonuç, `resumedFrom`, `resumedFromAttempt`, `executed`, `skipped`,
`failedStep` ve `error` alanlarını raporlar. `stopOnError: false` ile bir
başarısızlıktan sonra zincir devam eder, ancak çalışma yine de `failed`
durumunda biter. Bu, dört adımlı bir zincirin ortasında gerçek bir `kill -9`
içeren `test-run-resume.mjs` tarafından kapsanır.

Crash yolu ayrıca `test-chaos-dag.mjs` tarafından her gece test edilir: bir çocuk süreç dört adımlı bir zincir çalıştırır, ebeveyn, bir sonraki adım `running` olarak taahhüt ettikten hemen sonra `SIGKILL` gönderir ve test daha sonra kalıcı durumu doğrular (`passed` adımlar dokunulmamıştır, kurban `running` ile `attempt = 1`, sonraki adımlar `pending`), `PRAGMA integrity_check = ok`, `attempt = 1` ile `failed`'e dönüş, ve bir devam etme (resume) ki kurbanı `attempt = 2` ile yeniden dener ve tamamlanmış adımların `handlers`'larını asla yeniden çağırmaz. `.github/workflows/nightly.yml` Windows ve Ubuntu'da programlı olarak çalıştırır; yerel olarak `npm run test:chaos`'tır.

### İdempotent adımlar (Sprint 36.3)

`run_steps.idempotency_key` her çalışmada benzersizdir: şema v4 eski
çiftleri (ilk satırı koruyarak, gerisini null'layarak) eşleştirir ve eski
benzersiz olmayan indeksi `idx_run_steps_key_unique
(run_id, idempotency_key) WHERE idempotency_key IS NOT NULL` kısmi benzersiz
indeksiyle değiştirir. İndeks, eşleştirme sonrasında migrasyonda
oluşturulur — `position` ile aynı sıralama tuzağı.

`src/db/step-idempotency.ts` `runStepOnce` / `runStepOnceAsync`'i sunar:

1. aynı çalışmanın başka bir adımına ait bir anahtar `IdempotencyConflictError` ile reddedilir;
2. zaten `passed`/`skipped` olan bir adım `output_json` üzerinden **yeniden oynatılır** — gövde çağrılmaz, `attempt` artmaz ve yan etki tekrarlanmaz (`replayed: true`, `executed: false`);
3. `failed` olan bir adım `attempt + 1` ile yeniden denenir, böylece geçici bir hata kalıcı bir atlamaya dönüşmez;
4. `running` olan bir adım, ya da ilk çağrı henüz gövde içindeyken aynı anahtar için ikinci çağrı `StepInFlightError` yükseltir — süreç içi `inFlight` kümesi paralel asenkron çağrıları kapsar, benzersiz indeks ise veritabanını;
5. eksik bir adım anahtarıyla oluşturulur, ardından 36.1.b üzerinden defter üzerinden yürütülür.

Aynı anahtar farklı çalıştırmalarda da izin verilir; `test-step-idempotency.mjs` ilk çalıştırma, önbellekten yeniden oynatma (yeniden bağlanma sonrasında dahil), çakışmalar, yeniden deneme ve paralel deduplication'ı kapsar.

### Ölü mektup kuyruğu (Sprint 36.4)

Her denemede başarısız olan adım geçici değildir: çalışmayı yeniden sürdürmek başka bir deneme yakar ve gerçek sorunu gizler. Şema v5, deterministik olarak başarısız olan adımların kalıcı kuyruğu olan `run_dlq`'yı ekler:

| Sütun | Amaç |
| --- | --- |
| `run_id`, `step_name` | Hangi adımın dead-letter olarak işaretlendiği; run ile birlikte kaskat silinir |
| `status` | `open → retried` veya `open → discarded` |
| `reason` | `attempts-exhausted` (otomatik tarama) veya `manual` |
| `error`, `attempts` | Kuyruğa alınma anındaki başarısızlığın anlık görüntüsü |
| `resolved_at`, `resolution` | Kayıt ne zaman ve nasıl kapatıldı (`manual-retry`, `discarded`) |

`src/db/run-dlq.ts` şunları sağlar:

1. `scanDeadLetters({ runId?, minAttempts = 3, limit })` `status = failed` ve `attempt >= threshold` koşullarını sağlayan adımları seçer ve yalnızca yeni olanları kuyruğa alır. Kısmi benzersiz indeks `idx_run_dlq_open_unique (run_id, step_name) WHERE status = 'open'` kuyruklama işlemini idempotent kılar, böylece tekrarlanan bir tarama çiftleri oluşturmaz.
2. `retryDeadLetter(id)` elle tetiklenen yeniden denemeyi temsil eder: başarısız çalışmayı yeniden açar, `retryStep` çağırır (attempt + 1, adım `running` durumuna döner) ve kaydı `retried` olarak kapatır, `resolution = manual-retry`. Kapatılmış kayıtlar yeniden denenemez veya ikinci kez atılamaz.
3. `discardDeadLetter(id, resolution = "discarded")` adımı etkilemeden kaydı kapatır — çalışma başarısız olarak kalır.
4. `listDeadLetters` / `countDeadLetters` paneller (36.6) ve metrikler için `open` veya `all` filtresini uygular.

`retryDeadLetter` `reopenRun` ve `retryStep` çağrılarını yapar; her biri kendi
transaction'ını açar. `withTransaction` bu nedenle transaction zaten aktifken
`SAVEPOINT` üzerinden yığılmayı sağlar ve tüm retry'yi atomik tutar; bunun yerine
`cannot start a transaction within a transaction` hatasıyla bitmez. `test-run-dlq.mjs`
eşiği, idempotent taramaları, manuel retry, discard, cascade delete, yeniden bağlanma
ve v4 → v5 göçünü kapsar.

### GUI'deki dead letter kuyruğu (Sprint 36.6)

Yan panel, filtreyi normalleştiren ince bir facade olan `src/core/dlq-api.ts`
aracılığıyla kuyruğu açığa çıkarır; facade varsayılan olarak `open` filtresini
(`all`/`retried`/`discarded` dahil) uygular, limit değerini kıstırır ve ardından
`listDeadLetters` / `retryDeadLetter` / `discardDeadLetter` çağrılarını yapar. RPC
yöntemleri `list_dlq`, `retry_dlq` ve `discard_dlq` `src/rpc.ts` içinde tanımlanır ve
`src/index.ts` içinde işlenir; iki mutation `dlq.retry` ve `dlq.discard` olarak
denetlenir. `retry_dlq` yalnızca adımı hazırlar (reopen + `attempt + 1` + giriş
kapatılır) — işlem kendisi daha sonra bir yeniden başlatmada yürütülür, böylece panel
hiçbir adımı zaten çalıştırılmış gibi iddia etmez. Arayüz bölümü açık sayacı, durum
filtresini, oluşturma zamanını, run/adım, nedeni, denemeleri, hatayı ve durum farkındalığı
gerektiren eylemleri gösterir; retry ve discard onay ister ve aynı facade üzerinden
listeyi yeniler. `test-dlq-gui.mjs`, RPC/GUI bağlantısını, çeviri eşlemesini ve geçici
bir SQLite veritabanında facade davranışını kontrol eder.

### Bağlam enjeksiyonu ile duraklatma (Sprint 36.7)

Kalıcı run modeli yeni bir `run_injections` tablosu kazanır (`SCHEMA_VERSION = 7`,
göç adımı 7); sütunlar `id`, `run_id` (`runs` tablosundan cascade delete), `step_name`,
`kind` (`comment` / `file` / `artifact`), `content`, `author`, `metadata_json`,
`created_at`, `consumed_at`, `consumed_by_step`, `consumed_attempt` ve indeksler
`idx_run_injections_run(run_id, created_at)` ile kısmi indeks
`idx_run_injections_pending(run_id, step_name) WHERE consumed_at IS NULL` şeklindedir.

Run, adımlar arasında duraklatılabilir: `RunStatus` `paused` durumunu kazanır ve
geçişler `pending → running/paused/cancelled`, `running → paused/passed/failed/cancelled`,
`paused → running/passed/cancelled` olur. `pauseRunRecord(id)` `paused` değerini
doldurmadan ayarlar. `pauseRun(runId, input)` `src/db/run-context.ts` içinde, mevcut ve
terminal olmayan bir run ile şu anda `running` olmayan bir adım gerektirir; ilk
bitmemiş adımı (veya açıkça belirtilen `stepName`) hedefler, tamamlanmış/eksik hedefleri
reddeder ve her sağlanan yük için tek bir enjeksiyon depolar (`comment`, `file` ile
yol/içerik/başlık, `artifact` ile ad/içerik). Sırlar yazım sırasında maskelenir:
`redactSecretsInText` metin/comment/file içeriğini kapsar ve `SENSITIVE_KEY_RE` ile
geri sayımlı `redactValue`, hassas JSON anahtarlarının tüm değerlerini
(`*TOKEN*`, `*SECRET*`, `*PASSWORD*`, `*API_KEY*`, `*CREDENTIAL*`, `*AUTH*`, ...)
`***` değerine çevirir. Tek bir enjeksiyon `MAX_INJECTION_CONTENT` (100 kB) sınırına
bağlıdır.

`listRunInjections(runId, { pendingOnly })` tarih sırasına göre geçmiş döndürür ve
yazarı, maskelenmiş içeriği ve tüketim durumunu açığa çıkarır.
`pendingInjectionsForStep(runId, stepName)` bir adrese yönelik henüz tüketilmemiş
enjeksiyonları döndürür.

`StepHandler` artık `(step, context: StepContext)` alır ve `StepContext.injections`
o adım için enjeksiyonları tutar. `resumeRunSync` / `resumeRun`, her adımın yürütülmesinden
önce bunları geçirir ve başarılı bir adım sonrasında `consumeInjections(ids, stepName,
attempt)` çağrısı ile enjeksiyonları tam olarak bir kez tüketilir olarak işaretler
(yeniden deneme onları bir sonraki deneme için korur). `finalize`, tamamlanmış adımlara
adreslenmiş enjeksiyonların geçmişte bekçi gibi görünmemesi için
`consumeOrphanInjections` çağırır ve adım kalmadığında `paused → passed` durumunu
destekler. `ResumeResult` `injected: string[]` kazanır. `test-run-context.mjs` şema v7'yi,
başlangıç öncesi duraklatma / adım arası duraklatma / açık hedeflemeyi, sır maskelendiği
içerik + dosya + artifact ve yazar görünürlüğünü, yeniden başlatmadaki tek tüketimi,
yeniden başlatmada tekrar teslimi, bağlam olmadan duraklatmayı, doğrulama hatalarını
(eksik/tamamlanmış/çalışan hedef, terminal run, bitmemiş adım yok, boş yol, içeriksiz
artifact, aşırı büyük içerik), asenkron yeniden başlatmayı ve run kaldırmasındaki cascade
delete'i kapsar.

### GUI'de duraklatma ve yeniden başlatma (Sprint 36.8)

`src/core/run-panel-api.ts`, kalıcı çalışmaları için GUI'ye açılan arayüzdür. `listRunPanel({ filter, limit })`
`active` (bekleyen/çalışan/duraklatılmış/başarısız), `all` veya somut bir çalışma durumunu kabul eder,
limiti 1..100 aralığına normalleştirir ve kompakt `RunPanelRun` kayıtlarını döndürür: durum, ilerleme
(`doneSteps` / `totalSteps`), sabit bir `anchor` ile ilk bitmemiş `currentStep`, en fazla 20 bağlam
enjeksiyonu (içerik önizlemesi 500 karakterle sınırlı, yazar, zaman damgaları, tüketici) ve bekleyen
enjeksiyonların sayısı. `active`, ayrıca panel rozetinde raporlanır.

`pauseRunPanel(runId, { comment, author, stepName? })`, `pauseRun` çağrısını temsil eder; istisna
atmaz, bunun yerine `{ success: false, error }` döndürür, böylece GUI hata mesajını düğmenin yanında
gösterir. `resumeRunPanel(runId)` yalnızca çalışmayı hazırlar: `paused` veya `failed` durumlarını kabul
eder, `reopenRun` çağrısını yapar (durum `running` olur) ve `findResumeStep`'den bir sonraki bitmemiş
adımı döndürür. Gerçek adım çalışması `resumeRun` / DAG çalıştırıcı ile kalır; arayüz hiçbir zaman bir
adımın çalıştırıldığını iddia etmez.

RPC yöntemleri `list_durable_runs`, `pause_durable_run` ve `resume_durable_run`, `src/rpc.ts` içinde
belirlenir, `src/index.ts` içinde uygulanır ve `run.pause` / `run.resume` olarak denetlenir (hedef
çalışma kimliğidir). `src/server.ts` panelindeki «⏯️ Запуски DAG» bölümü, durum filtresiyle çalışma listesini,
ilerlemeyi, güncel adım bağlantısını, yorum alanını, onaylı duraklatma/devam etme düğmelerini, güncel
adım `running` iken duraklatmayı engeller ve uyarı gösterir; ayrıca yazar ve tüketiciyle bağlam
geçmişini çizer. Yerelleştirmeler ru/en/zh/tr senkron kalır. `test-pause-gui.mjs`, RPC sözleşmesini,
yerelleştirme eşlemesini, güncel adım/ilerleme çıktısını, maskelemiş yorum ve yazarlı duraklatmayı,
aktif/duraklatılmış filtrelerini, devam etme hazırlığını, tekrarlı devam etmenin reddini, `resumeRun`
üzerinden uçtan uca yorum teslimini, çalışan adımın reddini, başarısız çalışmanın devam etmesini ve
liste limitlerini doğrular.

## Arayüzler

| Arayüz | Kitle | Giriş noktası |
| --- | --- | --- |
| Agent araçları | AI ajan | `ctx.tool.transform` üzerinden kayıtlı 34 araç |
| Agent becerisi | AI ajan | `skills/scheduled-job-best-practices` |
| RPC | Yan panel GUI | `src/rpc.ts` sözleşmeleri, 63 yöntem |
| Web paneli | İnsan | `src/server.ts` |
| Web paneli | İnsan | `startDashboardServer` (yerel ağ, rastgele/sabit port) |

## Yerelleştirme

Kullanıcıda görünen metinler düz JSON kataloglarında yaşamaktadır: `locales/ru.json` (yedek),
`locales/en.json`, `locales/zh.json` ve `locales/tr.json` (A-5.1). Dört katalog da aynı 941 anahtarı
taşır. Anahtarlar nokta ayırmalıdır ve yüzeye göre gruplanır — `gui.*`, `notify.*`, `tool.*`,
`dryRun.*`, `matrix.*`, `schedule.*` — ve tüm kataloglar aynı anahtar kümesini boş olmayan değerlerle
taşımak zorundadır.

`src/i18n.ts`, katalogları bir kez yükler ve önbelleğe alır. `t(key, params)`, `setLocale(locale)`,
`messageIn(locale, key)` ve `hasKey(key, locale)` sunar. Arama sırası etkin yerelleştirme → `en` →
`ru` → anahtarın kendisidir, böylece eksik bir çeviri asla boş bir string olarak render edilmez.
`locale` ayarı (`auto` varsayılanı, OpenCode arayüzünün dilini takip eder; `ru`/`en`/`zh`/`tr` açık
seçimlerdir) OpenCode'ı yeniden başlatmadan anında uygulanır.
`auto`, GUI'de `ctx.locale.locale()` ile BCP 47 önek eşlemesiyle çözülür (`zh-CN` → `zh`, `en-GB` →
`en`); çözülür değer `uiLocale` olarak sunucuya gönderilir, çünkü sunucu süreci pencereyi göremez. Yan
panel GUI, katalogları derleme zamanında `registerCatalog` ile gömür, çünkü webview paketi çalışma
zamanında paket dosyalarını okuyamaz.

Şablon altkümesi kasıtlı olarak küçük ve bağımlılıksızdır:

- `{name}` — interpolasyon; çağrıyan değeri biçimlendirir (süre, para, tarih).
- `{count, plural, one {…} few {…} many {…} other {…}}` — etkin yerelleştirme için
  `Intl.PluralRules` üzerinden çoğul formları (`ru` bir/az/çok, `en` ve `tr` bir/diğer, `zh` yalnızca
  `other`).

Kurallar:

- kullanıcıda görünen bir mesaj, katalogda tam bir cümledir, noktalama işareti dahil; çevrili
  parçaları asla birleştirilmez;
- veritabanında çevrili metin değil, sabit kodlar saklanır; render sırasında çevrilir;
- ajan aracı açıklamaları, şemaları ve API yükleri İngilizce kalır; `console.*`
  tanımları Rusça kalır;
- her yeni anahtarı tüm kataloglara ekleyin. `test-docs.mjs` eşlemeyi ve boş olmayan değerleri
  uygular; `npm run test:en`, `npm run test:zh` ve `npm run test:tr`, `en`/`zh`/`tr` altında tüm
  testleri oynatır ve CI bunları çalıştırır. `OPENCODE_SCHEDULER_LOCALE` yalnızca testler ve
  servisler için başlangıç yerelleştirmesini değiştirir — kullanıcıya sunulan bir ayar değildir.

## Güvenlik modeli

- Panelde **hiçbir kimlik doğrulama yoktur** ve localhost'a bağlıdır. Dışa açmayın.
- **Panel kaynak güvenliği (QW-13).** Her `/api/*` isteği (HMAC ile doğrulanmış
  `/api/hooks/*` hariç) panelin kendisinden gelmelidir: bir tarayıcı `Origin`'i yalnızca
  hostu bir loopback adı **ve** portu panelin gerçekten dinlediği port eşitse kabul edilir
  (veya sunucu başlamadan önce eklentinin standart portlarından biri). İlgisiz yerel bir
  geliştirme sunucusu tarafından servis edilen bir sayfa (ör. `http://localhost:3000`) artık
  `/api/export-db`, geçmiş veya ayarları okuyamaz veya `/api/run`'ı tetikleyemez.
  `Origin` içermeyen istekler (curl, süreç içi fetch) loopback `Host` ile kontrol edilir,
  bu da DNS yeniden bağlama saldırısını da engeller. `X-Scheduler-Client` yalnızca
  tamamlayıcıdır: yabancı bir Origin hiçbir zaman bu sahtekarlık yapılabilen başlıktan
  kurtarılmaz. `test-dashboard-trust.mjs` hem saf öngörüyü hem canlı 200/403 yanıtlarını
  kapsar.
- **Panel XSS sertleştirme (B3):** her dinamik değer metin veya öznitelik bağlamına
  ulaşmadan önce `esc()` ile geçer; `&`, `<`, `>`, `"` ve `'` karakterlerini kaçırır
  (eski `div.innerHTML` hilesi tırnakları aynen bırakırdı). `GET /` ayrıca
  `Content-Security-Policy: default-src 'none'; script-src 'nonce-…'; style-src
  'unsafe-inline'; connect-src 'self'; img-src 'self' data:; base-uri 'none';
  form-action 'none'; frame-ancestors 'none'; object-src 'none'` başlığını gönderir.
  Her iki satır içi script de yanıt başına bir nonce taşır (16 rastgele bayt, base64).
  `test-dashboard-xss.mjs`, servis edilen sayfadan gönderilen `esc()`'ı çıkarır ve
  metin, `title=` ve `data-*=` bağlamlarında tırnak/köşeli parantez yüklerini, ayrıca
  nonce/CSP tutarlılığını kontrol eder.
- Bir görev tanımı **kod**dur: promptlar, hook'lar, Kalite Kapıları ve wrapper'lar
  sizin kullanıcı yetkilerinizle çalışır. Görev oluşturmayı kabuk erişimi vermek gibi
  düşünün.
- `allowedTools` / `deniedTools` **çalıştırma wrapper'ı seviyesinde** uygulanır
  (Sprint 29.2). Her `opencode run`'dan önce wrapper, `permissions` kurallarını
  `OPENCODE_CONFIG_CONTENT` üzerinden geçirir: `deniedTools`'daki her araç, karşılık
  gelen OpenCode eylemi için (`shell`, `edit`, `glob`, `grep`, `webfetch`,
  `websearch`, `question`, `subagent`, `skill`) `effect: "deny"` olarak haritalanır ve
  `allowedTools` (belirtilmişse) ayrıca listede olmayan tüm eylemleri reddeder. Hiçbir
  yapılandırma dosyası yazılmadığı için proje düzeyinde `opencode.jsonc` korunur ve aynı
  çalışma dizinindeki paralel görevler yarışmaz. Wrapper `--auto` seçeneğini geçirir,
  böylece reddedilmeyen izinler otomatik onaylanır. `allowedTools`/`deniedTools`
  meta verisi denetim için geçmişe kaydedilir.
- **Varsayılan politika (`src/core/permissions.ts`):** temel politika
  `permissions.defaultPolicy` — `hybrid` (varsayılan) `shell` ve `question`'u reddeder
  ancak read/edit/glob/grep/subagent/skill/webfetch/websearch'e izin verir; `secure`
  yalnızca read/glob/grep/skill'e izin verir; `legacy` her şeyi açar (1.5.x davranışı).
  Görev `legacyShell`, `hybrid` altında `shell`'i yeniden etkinleştirir; `deniedTools`
  yine geçerlidir. Politika reddi `tool.blocked` olarak denetlenir ve `reason:
  "default-policy"` ile birlikte, wrapper her çalıştırmadan önce
  `policy=<name>, denied=<actions>` kaydını yazdırır.
- **Reddedilen araçların denetimi (Sprint 29.4):** bir görev tanımı kaydedildiğinde,
  `deniedTools`'daki her giriş için bir `tool.blocked` denetim olayı yazan
  `recordTaskToolBlocks()` çalıştırılır (`target` = görev adı, `details.tool` = araç,
  ayrıca `allowedTools`, `deniedTools` ve `reason`). Beyaz liste modunda tek bir olayla
  `tool: "*"` her listede olmayan aracın reddedildiğini kaydeder. Olay, oluşturma ve
  güncelleme sırasında emit edilir, böylece görev politikasını değiştirmek denetlenen
  ayrıntıları da değiştirir. Wrapper `opencode`'ı harici bir süreç olarak çalıştırdığı
  için eklenti çalışma zamanında bireysel reddedilmiş denemeleri gözlemleyemez; denetim,
  uygulanan politayı yansıtır, her reddi değil.
- Görev promptları, hook'ları ve Kalite Kapısı scriptleri **sadece düz metin** olarak
  sizin kullanıcı yetkilerinizle çalışır; yalnızca sırlar (`secrets.json`, AES-256-GCM)
  şifrelenir. Çalışma alanı `env`'i sırları `${secret:NAME}` olarak referans
  edebilir; değerler loglarda, geçmişte ve denetimde gizlenir. Görev oluşturmayı kabuk
  erişimi vermek gibi düşünün.
- Sırlar `<PLUGIN_DIR>/secrets.json` içinde AES-256-GCM ile şifreli olarak saklanır ve
  32 baytlık bir anahtar dosyası olan `secrets.key` ile korunur (POSIX'te mod 0600;
  Windows'ta mirası kaldırıp yalnızca güncel kullanıcıya izin veren bir ACL — oluşturma
  sırasında `icacls` ile uygulanır ve 1.5.5'ten önce oluşturulan anahtarlar okuma
  sırasında yeniden uygulanır). Çalışma alanı `env`'i bunları `${secret:NAME}` olarak
  referans edebilir; değerler çalışma zamanında yerine konur ve loglarda, geçmişte ve
  denetimde gizlenir.
- Çalışma alanı yolları doğrulanır ancak hook'lar sandbox'lanmaz: yalnızca güvendiğiniz
  depolarından planlama görevleri oluşturun.

### Yetki modeli

Etkin politika şu sırayla çözülür (sonraki kazanır):

1. `permissions.defaultPolicy` — temel: `hybrid` (varsayılan, `shell`/`question` yok),
   `secure` (yalnızca okuma) veya `legacy` (her şey izinsiz, 1.5.x davranışı).
2. Görev `legacyShell` — yalnızca `hybrid` altında `shell`'i yeniden etkinleştirir.
3. Görev `allowedTools` — varsa, listede olmayan her işlem reddedilir; açıkça
   listelenen bir işlem bir politika reddini geçersiz kılabilir.
4. Görev `deniedTools` — her zaman reddedilir ve `allowedTools`'a öncelik verir.
5. Üretilen `OPENCODE_CONFIG_CONTENT` — sarf edici ortamda geçirilir; dosya yazılmaz
   ve proje yapılandırması dokunulmaz kalır.
6. Proje `opencode.json(c)` ve sistem yapılandırması — OpenCode tarafından birleştirilir;
   daha yakın veya sistem düzeyinde bir yapılandırma, görev kapsamındaki reddi zayıflatabilir
   (aşağıdaki sınırlamalar bkz.).
7. `--auto` — kalan her şeyi otomatik onaylar, böylece izinsiz bir çalıştırmayı
   etkileşimli uyarılar engeller.

Boş olmayan bir `allowedTools` izin listesi (örneğin yalnızca shell görevi olan
`allowedTools: ["shell"]`) ile birlikte güvenli okuma-yazma dışı işlemler `read`, `glob`,
`grep` ve `skill` her zaman izinlidir — child ajan kodu okuyabilir ve depo becerilerini
yükleyebilir; yalnızca açık bir `deniedTools` girişi bunları reddedebilir.

Her iki sarf edici tarafından kullanılan araç eşlemesi:

| Görev aracı | OpenCode işlemi |
| --- | --- |
| `bash`, `shell` | `shell` |
| `write`, `edit`, `apply_patch`, `remove` | `edit` |
| `glob`, `grep`, `webfetch`, `websearch` | aynı ad |
| `question`, `subagent`, `skill` | aynı ad |

Kancalar (hooks), Kalite Kapıları ve sarf edici betikleri bu modelin dışındadır: ajanın
öncesi veya sonrası, kullanıcının yetkileriyle çalışırlar ve araç politikası tarafından
filtrelenmezler.

### Yetki uygulaması — bilinen sınırlamalar (spike 29.1 bulguları)

- `opencode run` CLI'si (v2.2.3) yalnızca `--auto`'yu destekler (reddedilmeyen izinleri
  otomatik onaylar). `--allow-tool` / `--deny-tool` CLI bayrakları **yoktur**, bu yüzden
  görev bazlı kısıtlamalar argümanlarla geçirilemez. Uygulama, görev kapsamına sahip bir
  yapılandırma üretip onu `OPENCODE_CONFIG_CONTENT` üzerinden geçerek yapılır.
- Görev kapsamlı yapılandırma, `permissions`'a ek olarak OpenCode `policies` (`action: "tool.use"`, `effect: "deny"`, CR-32) katmanını içerir: reddedilen her eylem için bir `<action>:*` (`subagent:*` dahil), `skill` reddedildiğinde ise `skill.use` için hem `*` hem `*:*` (MCP beceri kimlikleri `<server>:<skill>` biçimindedir) üretilir. OpenCode bu üst düzey politikaları ajan/oturum izin kurallarından ve kayıtlı onaylardan sonra uygular; böylece ajan veya proje yapılandırması reddedilen eylemi yeniden izinli yapamaz — ancak izinli eylemleri de kısıtlayamaz.
- OpenCode, geçerli dizinden dosya sistemi köküne kadar `opencode.json(c)`'i birleştirir. Proje düzeyindeki `opencode.jsonc`, görev kapsamındaki **izinli** kuralları hâlâ ekleyebilir veya zayıflatabilir (son eşleşen kural kazanır, birleştirmede en yakın dizin kazanır). Sistem yapılandırması (`/etc/opencode`, `%ProgramData%\opencode`) proje yapılandırmasını üstelendirir; harici olarak yönetilen (konsol/sistem) politika katmanı bu eklentinin dışındadır.
- Yıkan ajan çağrıları (subagent'ler) veli izinlerinin alt kümesini değil, **kendi** izinlerini kullanır. `subagent`'i reddeden görev subagent başlatmayı engeller (`tool.use subagent:*` o süreçteki her ajan oturumuna uygulanır), fakat başlatılan subagent velinin izin verdiği diğer eylemlerle sınırlanmaz — çocuk izinleri veli kurallarıyla kesiştirilmez.
- Kancalar, Kalite Kapıları, sarf edici betikleri ve yürütücü süreç komutları araç politikasının dışında, kullanıcının yetkileriyle çalışır; sarf edici düzeyinde reddedilen araç çağrısı yakalama yoktur. **Yönetilen sistem düzeyinde `policies`** kurulumu harici OpenCode/konsol sorumluluğudur; eklenti sert-red `policies`'i yalnızca `OPENCODE_CONFIG_CONTENT` üzerinden sağlar.
- QW-6 yardımcıları dürüst sınırları korur: bağlam bütçeleme/özetleme varsayılan olarak deterministik sezgiseldir; Tier-0 seam `summarizeContextWithLocalModel` çağıranın açıkça verdiği `invoke` gerektirir ve eksik/hatalıysa deterministik yedeğe düşer (gömülü ağ/model yok); benzer çalışma/bellek araması süreç içi TF-IDF cosine'dir (sqlite-vec/gömme yok); dosya/ortam glob kontrolleri (`checkFilePathPermission`, `checkEnvPermission`) deny-önceliklidir ve analitiği süreç içinde tutar; port/protokol kontrolleri (`checkPortPermission`, `checkProtocolPermission`) SE-1.2'yi tamamlar; `executeInSandbox` sertleştirilmiş Docker argv'si üretir ve `network=none` altında `allowedDomains` için hata fırlatır (egress proxy haricidir), gerçek konteyner smoke'u hâlâ çalışan Docker daemon gerektirir; geçici `injectSecretAtRuntime` değerleri TTL ile süreç belleğinde kalır ve diske yazılmaz; `resolveSecretFromBackendAsync`, çağıranın verdiği `fetch`/env ile Vault KV v2, GCP Secret Manager ve AWS Secrets Manager (SigV4) protokollerini uygular; senkron `resolveSecretFromBackend` bulut arka uçlarını hâlâ dürüstçe reddeder; DX-1.1 `generateDebugTrace`/`debugStep`/`replayRun`/`diffReplays`/`startInteractiveDebugger`, DX-1.3 `setupDevEnvironment`/`generateFixtures`/`enableChaosMode`/`startHotReload`, AU-1.1 `prepRelease`/`generatePostDraft`/`submitToListing`/`checkDNSAndIndexing` sağlar; canlı DNS/search-console/listing çağrıları enjekte edilmiş geri çağrılar gerektirir ve sahip işlemleri manuel kalır.
- QW-3 taşıma ve checkpoint: `createTelegramPollingTransport`, çağıranın verdiği `fetch`/ayarlarla `getUpdates` çağırır, `offset`'i işleyicilerden önce ilerletir ve yalnızca açık `start()` sonrası yoklar; `verifyTelegramWebhookSecret` webhook sırrını sabit zamanda karşılaştırır. Herkese açık webhook HTTP rotası ve canlı Telegram yoklaması hâlâ harici sunucu/token gerektirir. `git-checkpoint` yardımcıları (`createCheckpoint`, `listCheckpoints`, `autoCheckpoint`, `resetToCheckpoint`, `cleanupOldCheckpoints`) `worktree.ts` içindedir; `autoCheckpoint` varsayılan olarak linked worktree'yi atlar ve zamanlayıcı cron otomatik checkpoint bağlantısı henüz eklenmedi.

## Extension points

| Amaç | Nerede başlamak |
| --- | --- |
| Yeni OS arka planı | `src/core/scheduler/` içinde `SchedulerBackend`'i uygulayın, `index.ts`'de kaydedin |
| Yeni tetikleyici türü | `schedulerCreateTask` ve sarf edicide bir `triggerType` dalı ekleyin |
| Yeni ajan aracı | Bir zod şeması + execute fonksiyonu ekleyin, `ctx.tool.transform` içinde kaydedin, bir RPC sözleşmesi ekleyin |
| Yeni dashboard paneli | `server.ts` rotalarını ve HTML şablonunu genişletin |
| Yeni matrix politikası | `task-transfer.ts` içindeki `MatrixConfig`'i ve `core/matrix.ts` içindeki mantığı genişletin |

## Mission runtime ve hibrit girişler (ARCH-1.1–1.3 ile gerçekleştirildi)

> Durum: ad-hoc giriş gerçekleştirildi (AB-8); internal orkestrasyon ve `gate_outcomes`
> ARCH-1.1/1.2/1.3 (ST-58) ile gerçekleştirildi. Kodda olanlar — [CHANGELOG.md](../CHANGELOG.md).

Sistem hibrittir: çekirdek (**mission runtime**) işletim sistemi planlayıcısını bilmez.
Planlayıcı bir giriş adaptörüdür; kayıt isteğe bağlıdır.

### Giriş sınıfları

| Sınıf | Giriş | OS'de kayıt | Gerçekleştirme |
|---|---|---|---|
| Ad-hoc | `run_mission` / CLI `run` / GUI / RPC | hayır | evet: `core/mission.ts` (AB-8) |
| Internal | chain / DAG / retry / escalation | hayır | runtime üzerinden gerçekleştirildi: `backend.runTask` + kayıtlı görevler için force işareti, ad-hoc — `createAdHocRunContext`/`executeExecutionPlan` (ARCH-1.1) |
| Registered | cron / once / file / git / mcp-event / webhook | evet (cron/once) | evet: `core/scheduler/*`, `file-watcher`, `git-trigger`, `integrations` |

### Nesneler

| Öğe | İçerik | Tablo |
|---|---|---|
| Misyon | amaç + kapsam + gate-spec + güvenlik + bütçe | `runs` metadata (AB-8); `missions` şablonu — plan 38 |
| Görev | misyon şablonu + tetikleyici | `tasks` (var) |
| Çalıştırma | durable-yürütme: adımlar, denemeler, kararlar | `runs` / `run_steps` (var, SCHEMA_VERSION 22) |
| Gate sonucu | karar + provenance + ekonomi | `gate_outcomes` uygulandı (ARCH-1.2/1.3, ST-60.1: `tokens`/`cost_usd`) |

### Yürütme yolu (hedef)

```
вход → intake (gate + safety → политика + бюджет) → createRun(trigger_kind)
     → planner → [route → context compile → execute → GATE]* → artifact → report
```

Mevcut planlayıcı yolu (`wrapper → opencode run → record-history → history`)
geriye dönük uyumluluk için korunur ve runtime'a bağlanır: `recordRegisteredRun`
kalıcı-run oluşturur, `writeGateOutcome` ise gateway sonuçlarını ledger'e yazar (ARCH-1.1/1.2, ST-58).

### Yeniden kullanılanlar

- Kalıcı durum: `db/runs-repo`, `run-journal`, `run-resume`, `step-idempotency`, `run-context`.
- Routing: `core/router/rules|dispatch|escalation|planner`, `db/capability-repo`.
- Yetkiler ve sırlar: `core/permissions`, `core/secrets` (scoped-injektion).
- Telemetri: `core/otel`, `core/prometheus`, `core/structured-log`.
- Enjektionlu duraklatma: `db/run-context` + `core/run-panel-api` → approval-gateway'in temeli.
- Scaffolding için retrieval: `notification_embeddings`'den bag-of-words yaklaşımı.
