# Özellikler

Translations: [English](FEATURES.md) · [Русский](FEATURES.ru.md) · [中文](FEATURES.zh.md) · [Türkçe](FEATURES.tr.md).

Planlayıcının yapabildiği şeylerin eksiksiz bir kataloğu, örneklerle ve pratikte önem taşıyan sınırlamalarla birlikte.

- [Planlama](#scheduling)
- [Çalıştırma politikası](#execution-policy)
- [Orkestrasyon](#orchestration)
- [Çoklu depolu çalışma alanları](#multi-repository-workspaces)
- [Profiller (çoklu proje)](#profiles-multi-project-sprint-21)
- [Çalışma alanı ortam değişkenleri](#workspace-environment-variables-sprint-21)
- [Gözlemlenebilirlik](#observability)
- [Yönetim](#management)
- [Ajan arayüzü](#agent-interface)
- [Platform desteği](#platform-support)
- [Sınırlar ve hedefler dışı konular](#limits-and-non-goals)
- [Yerel modeller ve day-gate](#local-models-and-day-gate)
- [Belgeleme sitesi (GitHub Pages)](#documentation-site-github-pages)
- [Site dağıtımı: GitHub Pages ve özel alan adı](#site-deployment-github-pages-and-custom-domain)

## Planlama

### Cron zamanlamaları

Beş alanlı cron: `minute hour day-of-month month day-of-week`. Tüm alanlarda listeler, aralıklar ve adımlar desteklenir (`0 8-10,18 * * 1-5/2`), ay ve hafta içi gün adları (`0 9 * * MON-FRI`), `@every` şekerlemesi (`@every 15m`, `@every 2h`, `@every 1d`), ayın son günü anlamına gelen `L` ve `d#n` n. hafta içi günü biçimi (`0 9 * * FRI#3`).

| Pattern | Example | Meaning |
| --- | --- | --- |
| Her N dakika | `*/15 * * * *` | Her 15 dakikada bir |
| Sabit zaman | `0 9 * * *` | Günlük 09:00'de |
| Hafta içi | `30 8 * * 1-5` | Pazartesi–Cuma 08:30 |
| Aylık | `0 3 1 * *` | Ayın 1'inde 03:00 |
| Son gün | `0 3 L * *` | Ayın son gününde 03:00 |
| N. hafta içi | `0 9 * * FRI#3` | Üçüncü Cuma'da 09:00 |
| Şekerleme | `@every 15m` | Her 15 dakikada bir |

Windows arka planı, basit cron ifadelerini yerel Görev Planlayıcı tetikleyicilerine çevirir. `schtasks` ile ifade edilemeyen ifadeler (`L`, `#`, karmaşık listeler) veya sistem zaman dilimi dışında bir zaman dilimine sahip görevler, sorgulama modunda kaydedilir: işletim sistemi görevi her dakikada bir sarf ediciyi uyandırır ve `schedule-gate` ajanın çalışıp çalışmayacağını belirler.

### Tek seferlik çalıştırmalar

`triggerType: "once"` bir görevi belirli bir anda tam olarak bir kez çalıştırır. Ya `runAt` (ISO-8601 veya `2026-11-13 22:40` gibi yerel bir tarih stringi) ya da `delaySeconds` (şimdiki zamandan itibaren gecikme) kullanın:

```json
{
  "name": "deploy-once",
  "triggerType": "once",
  "runAt": "2026-11-13T22:40:00+03:00",
  "prompt": "Deploy the current main branch."
}
```

```json
{ "name": "remind-later", "triggerType": "once", "delaySeconds": 3600, "prompt": "..." }
```

`runAt` ikisi de varsa kazanır. `schedule` yoksayılır. Tek seferlik görevler
yerel olarak kaydedilir (`schtasks /sc ONCE`, Linux `at`, macOS launchd temizleme
ajanı), eklenti yeniden başlatıldıktan sonra tekrarlanmaz ve matrisle birleştirilemez.

> **Windows yerel ayar notu.** `schtasks /sd` yalnızca geçerli Windows yerel ayarının tarih biçimini kabul eder. Eklenti PowerShell'den `(Get-Culture).DateTimeFormat.ShortDatePattern` ve `(Get-Culture).Name` değerlerini okur ve tarihi (ay adlarını da dahil `MMM`/`MMMM` biçimleriyle) bu kültürle biçimlendirir; sabitlenmiş `DD.MM.YYYY` yalnızca yedektir.

> **Saniye çözünürlük (QW-14.3).** `schtasks /st HH:MM` ve `at -t YYYYMMDDHHMM`
> dakikalık çözünürlüğe sahiptir, bu nedenle sıfırdan farklı saniye içeren bir `runAt`
> Windows/Linux'ta en fazla 59 s erken çalıştırılabilir. macOS'ta launchd `StartCalendarInterval.Second`
> kullanır ve epoch koruması ekler, böylece saniyenin tam değeri sayılır.

### Oturum sürekliliği

Her planlanmış çalışma ya yeni bir OpenCode oturumu başlatabilir (`new`, varsayılan), görevde saklanan kalıcı bir oturumu yeniden kullanabilir ya da en son oturumu devam ettirebilir (`last`, `opencode --continue` ile eşlenir). `session` değerini görevde ayarlayın; `reuse` için `sessionId` görev tanımıyla birlikte otomatik üretilir ve görev tanımında saklanır — kullanıcı girdisinden asla kabul edilmez ya da düz metin olarak dışa aktarılmaz.

```json
{
  "name": "nightly-analyst",
  "schedule": "0 3 * * *",
  "session": "reuse",
  "sessionMaxRuns": 10,
  "prompt": "Refresh the analysis."
}
```

- `session`: `new` (varsayılan), `reuse` (`--session <id>` geç), `last` (`--continue` geç).
- `sessionMaxRuns` (yalnızca `reuse` için): yeniden kullanılan oturumun silinmesine kadar (`opencode session delete`) ve taze bir oturumun başlatılmasına kadar ne kadar çalışma kaldığını belirler. Ayarlanmamış/0 sınırsız demektir.
- `sessionId` makine/profil bazlıdır. İçerideki çalışma sayaçları (`sessionRunCount`) hiçbir zaman dışa aktarılmaz.
- Oturum alanları içermeyen eski dışa aktarma/içe aktarma dosyaları `new` olarak içe aktarılır.

### Saat dilimleri ve başlatma pencereleri

- `timezone` — her görev için IANA bölgesi (ör. `Europe/Moscow`). `nextRun`/`prevRun`,
  kuru çalıştırma sonraki çalışma tahminleri ve kapı bu bölgede cron'u değerlendirir;
  DST geçişleri işlenir (geçersiz ilkbahar ileri zamanlar atlanır).
- `notBefore` / `notAfter` — `HH:MM` cinsinden günlük başlatma penceresi (gece yarısı
  sınırını aşabilir, örn. `22:00`–`06:00`). Pencere dışında tetiklenen bir çalışma **ertelenir**
  ve pencere açılana kadar atlanmaz (bir kez, erteleme dosyası üzerinden).
- `activeDays` — izin verilen hafta içi günleri `0`=Pazar … `6`=Cumartesi (Sprint 27). Boş
  veya yedi günün tamamı her gün demektir. Cron ve olay tetikleyicilerine uygulanır.
- `windowPolicy` — pencere dışında veya izin dışı bir günde davranış (Sprint 27):
  `postpone` (varsayılan) bir sonraki açılışı bekler (en fazla 12 saat), `skip` çalışmayı
  atlar, `run` yine de çalıştırır.
- `pausedUntil` — bir görevi ISO anına kadar duraklatır. `pause_task` `until`
  kabul eder; eklenti görevi başlatmada ve 5 dakikalık zamanlayıcıda otomatik olarak
  yeniden etkinleştirir, `resume_task` ise erken devam ettirir.

### Dosya tetikleyicileri

```json
{
  "name": "regen-api-client",
  "triggerType": "file",
  "watchPath": "C:\\projects\\api\\openapi.yaml",
  "prompt": "Regenerate the API client from openapi.yaml and run contract tests."
}
```

Dosya, eklenti ana konaklayıcısında chokidar ile izlenir; değişiklikler geciktirilir (debounced). Dosya tetikleyicileri `schedule`'ı yoksayar.

#### Dosya tetikleyicileri için Glob maskeleme (Sprint 27)

`watchGlobs` ve `watchIgnore`, hangi değişikliklerin bir tetikleyici sayılacağını kısıtlar:

Maskeler `*` ( `/`'i geçmez), `**` (sıfır segment dahil tüm segmentler), `?` (tek karakter), `[abc]` / `[a-z]` (sınıflar), `{a,b}` (alternatifler) ve `!` (negasyon) ifadelerini destekler. Boş `watchGlobs`, "herhangi bir değişiklik" anlamına gelir. Yollar POSIX biçimine normalize edilir (`\` → `/`), karşılaştırma Windows'ta büyük/küçük harf duyarsızdır.

### Git tetikleyicileri (Sprint 27)

```json
{
  "name": "deploy-on-push",
  "triggerType": "git",
  "workingDirectory": "C:\\projects\\api",
  "gitBranch": "main, release/*",
  "gitPaths": ["src/**", "package.json"],
  "gitIgnore": ["**/*.md", "CHANGELOG.md"],
  "gitPollSeconds": 60,
  "prompt": "Deploy the changed services to staging."
}
```

`triggerType: "git"` olan bir görev, çalışma dizininde yeni bir commit belirdiğinde başlar. İlk sorgulama yalnızca geçerli `HEAD`'i (başlangıç noktası) kaydeder ve hiçbir şeyi başlatmaz. Sonraki sorgulamalar `git diff --name-only <last>..HEAD` ile karşılaştırır ve maskeler `gitPaths` (boş — herhangi bir dosya) eşleştiğinde ve `gitIgnore` tarafından hariçlenmediğinde görevi başlatır. `gitBranch` filtresi dalları sınırlar (virgülle ayrılmış, `*` ve `?` destekler).

Sorgulama aralığı `gitPollSeconds` — minimum 5 saniye, varsayılan 60. Durum (işlenen son commit) SQLite tablosu `git_state` içinde saklanır, böylece eklenti yeniden başlatılması tekrarlı çalıştırmaya yol açmaz.

### MCP olay tetikleyicileri

```json
{
  "name": "on-pr-opened",
  "triggerType": "mcp-event",
  "mcpEvent": { "server": "github", "event": "pull_request.opened", "filter": "repo=acme/api" },
  "prompt": "Review the newly opened pull request."
}
```

Olaylar `emit_event` RPC yöntemi üzerinden yayınlanır. Çıkış kiliti (`PL-121`) veya eski-görev koruyucusu (`PL-99`) tarafından engellenen bir abone, `triggered` yerine `code:"skipped"` olarak `skipped` dizisinde raporlanır: kilit çalışma öncesi senkron olarak kontrol edilir ve doğrudan atlanma kararı geçmiş anlık görüntülerinden (PL-147) önceliklidir. Bu, geçmiş kaydındaki ters `startedAt`/`finishedAt` zaman damgalarını da kapsar.

### Manuel çalıştırmalar ve duraklatma

- `run_task_now` görevi aynı sarmalayıcı üzerinden (timeout, kilit,
  hook'lar, Quality Gate) anında başlatır. Yanıt, yeni geçmiş kaydı (ST-65.35) için
  `runId`, `status` ve `startedAt` içerir; böylece görev adına göre polling yapmak yerine
  tam olarak bu çalıştırma için `get_history` / `get_task_logs` çağrılabilir. Sarmalayıcı
  kısa bekleme penceresi içinde kaydı yazmamışsa, yanıt `runIdDeferred: true` ile birlikte
  `deferred: true`, okunabilir bir `reason` (görev, tetikleyici türü, bekleme penceresi,
  doğrulama yöntemi) ve `nextRun` taşır — `once` görevleri için planlanan zaman veya bir sonraki
  cron oluşumu (ST-80.3). Bu, kaybedilmiş bir başlatmadan, kabul edilmiş ama henüz
  onaylanmamış bir başlatmayı ayırt eder.
- Ajan logu sessiz kalıyorsa ilerleme gözcüsü çalıştırmayı durdurur. Yerel modeller için
  (`ollama/`, `lmstudio/`, `local/`, `llamacpp/`, `vllm/`) duraklama eşiği 180 s yerine 90 s'dir,
  eğer `AGENT_STEWARD_PROGRESS_STALL_SEC` bunu geçersiz kırıyorsa (minimum 30 s). Bir
  duraklama, son anlamlı log satırını içeren ve devredilen hatayı adlandıran bir `ST-82.1`
  nedeni ile `partial` olarak kaydedilir; böylece zaten toplanan çıktı kaybolmaz (ST-82.1).
- `pause_task` / `resume_task`, OS girişini devre dışı bırakır ve yeniden etkinleştirir.
  Bir matris ebeveyni için her klon duraklatılır.

### Giriş modu (Windows)

Varsayılan olarak bir görev **yalnızca etkileşimli**dir: görev planlayıcısı, onu oluşturan kullanıcı oturum açmışken çalıştırır. Bu güvenli varsayılan — görev, kullanıcının profilini, eşlenmiş sürücülerini, projenin `opencode.json` dosyasını ve kayıtlı kimlik bilgilerini görür.

Bazı görevler iş saatleri dışında veya kilitli/çıkış yapılmış bir makinede çalıştırılmalıdır. Görevi `schtasks /ru SYSTEM` olarak kaydetmek için `runWhenLoggedOff: true` değerini geçin (agent aracı `schedule_task` / `update_task` veya yan panel). Çalıştırma, kullanıcının profili, haritalı sürücüler, ağ paylaşımları veya kayıtlı kimlik bilgileri olmadan 0 oturumunda gerçekleşir. Kullanıcı ortamına bağlı görevler `Access is denied` hatasıyla veya eksik dosyalarla başarısız olabilir; bu nedenle önce `dry_run` ile kontrol edin ve mutlak yolları tercih edin.

`runWhenLoggedOff` yalnızca Windows'ta geçerlidir: Linux crontab'ı oturum açmış bir kullanıcı olmadan zaten çalışır,
ve macOS launchd ajanı yalnızca bir kullanıcı oturumu içinde çalışır. `list_tasks` hem işletim sistemi değerini
(`logonMode`) hem de eklenti ayarını (`runWhenLoggedOff`) raporlar; `dry_run`, görev kaydedilmeden önce aynı çifti gösterir.

### Penceresiz görev başlatma (QA-CONSOLE-1)

Windows'ta Task Scheduler, `/tr` alanına çıplak bir `.cmd` yolu alır; bu yüzden her kayıtlı çalışma masaüstünde siyah bir `cmd.exe` penceresi açardı. Yeni görevler artık pencereli olmayan bir WSH katmanıyla kaydedilir: `/tr`, `wscript.exe //B //Nologo "<launcher>" "<command>"` şeklindedir; burada `run-hidden.vbs` sarmalayıcıyı pencere stili 0 ile başlatır ve çıkış kodunu bekler. Tam launcher yolu 261 karakterlik `/tr` sınırını aşarsa (uzun CI checkout), aynı katman kısa `h.vbs` takma adıyla da yazılır ve `/tr` bu takma adın kullanıldığına geçer; mevcut görevler eski adıyla da çalışmaya devam eder. PowerShell sarmalayıcı ve hook katmanları da `-WindowStyle Hidden` kullanır. Tek seferlik bir başlangıç göçü, eski sürümler tarafından kayıtlı görevlerin `/tr` değerini yeniden yazar (tetikleyici ve ayarlar dokunulmaz bırakılır), böylece mevcut planlamalar da artık yanıp sönmez. Windows'ta üretilen her yardımcı süreç için `windowsHide: true` geçilir; Linux/macOS'ta gizlenecek bir konsol penceresi yoktur, ancak tutarlılık için aynı seçenek yine de ayarlanır.

### DAG çalışma paneli: yalnızca canlı çalışmalara "aktif" denir (QA-DAG-1)

The “DAG runs” paneli, `list_durable_runs` / `listRunPanel()` tarafından beslenir; bu, kalıcı SQLite çalışma kayıtlarını okur — OS planlayıcıdaki görev tanımlamalarını değil. Bir çökme veya sonlandırılmış görevden sonra `pending`, `running`, `paused` veya `failed` durumunda kalan eski çalışmaları eskiden sonsuza dek aktif sayılırdı. Bir çalışma artık yalnızca durumu bu dört durumların birisi **ve** `updatedAt` değeri `AGENT_STEWARD_STALE_RUN_MS` (varsayılan 6 saat) değerinden eskisi olmamak koşuluyla aktif sayılır; hem “aktif” sayaç hem de `active` filtresi aynı `isActiveRun()` kontrolünü kullanır. Kayıtlar kendileri silinmez — geçmiş çalışma geçmişi diğer filtreler altında hâlâ kullanılabilir. Ayrıca, bir çalışma satırındaki mevcut adım artık adım çapa noktasına kaydıran bir düğmedir; `href="#..."` bağlantısının yerine geçmiştir: OpenCode renderleyicisinin içindeki URL hash değişikliği `Error: Unrecognised route!` hatasına yol açardı.

### Arşivlenmiş çalışmalara görev listesinden gizlenir (QA-GHOST-1)

`list_tasks` ve GUI görev paneli, çalışma geçmişinde bulunan ancak hem tanımlar veritabanında hem de OS planlayıcısında olmayan tüm görev adlarını `archived: true` olarak giriş olarak eklemek için kullanılırdı. Bir temizlikten sonra bu, “No scheduler entry” etiketli ve eski bağımlılık listeleriyle dolu onlarca boş kart üretti. Geçmişe özgü girişler artık varsayılan `collectTasksView()` sonucundan hariç tutuluyor; tanı için açıkça talep edilebilirler ve alttaki geçmiş `get_history` ve DAG çalışma paneli üzerinden hâlâ erişilebilir.

## Çalıştırma politikası

### Zaman aşımı ve üst üste binme yok

Her çalışmanın `timeoutSeconds` değeri vardır (varsayılan 3600). Süre sonunda süreç ağacı durdurulur ve çalışma `timeout` olarak kaydedilir. Kilitleme dosyası, aynı görevin iki çalışmasının üst üste binmesini engeller; ikinci başlatma anında çıkış yapar ve `skipped` olarak kaydedilir.

### Ön uçuş, kalite kapısı, uçuş sonrası

```json
{
  "name": "nightly-deps",
  "schedule": "0 2 * * *",
  "beforeScript": "git pull --ff-only",
  "prompt": "Update dependencies, fix breaking changes, keep the diff minimal.",
  "qualityGate": "npm test",
  "afterScript": "git push",
  "timeoutSeconds": 2400
}
```

| Hook | When | Effect of non-zero exit |
| --- | --- | --- |
| `beforeScript` | agent başlamadan önce | run iptal edilir, pre-flight başarısız olarak işaretlenir |
| `qualityGate` | başarılı bir yanıtın ardından | run bir Quality Gate başarısızlığı (hata) olarak işaretlenir |
| `afterScript` | run sonrasında, hata durumunda bile | history'de raporlanır, bir başarıyı yeniden yazmaz |

Hook stdout ve stderr başarı ve başarısızlık durumunda **hem** `logs/<task>.log`'a (ST-65.36) hem de yapılandırılmış `preFlight*`/`postFlight*`/`qualityGate*` history alanlarına yazılır. Hook çıktısı yalnızca teşhis amaçlıdır — hiçbiri content gate tarafından kullanılan ajanın cevabının bir parçası olmaz.

### Yeniden denemeler

`retryCount` ve `retryDelay` (saniye) başarısız bir run'u yeniden denemeye çalışır. Yeniden deneme durumu kalıcı hale getirilir, böylece bir çökme sonsuz bir yeniden deneme döngüsü üretemez. Yeniden denemeler chains ve dependents'lerden önce gerçekleşir.

### Model ve öncelik

`model`, bir OpenCode modeli seçer (örneğin `anthropic/claude-3-5-sonnet`); atlanırsa OpenCode varsayılanı kullanılır. `priority` `0..10` aralığındadır ve scheduler girişine geçirilir.

`schedule_task` ve `update_task`, modeli `opencode models` (ST-65.25) ile karşılaştırır. Sağlayıcı yerel (`ollama`, `lmstudio`, `llamacpp`, `vllm`, `local`) olduğunda ve onun bir modeli kurululu değilse, çağrı `code:"MODEL_PROVIDER_UNAVAILABLE"` ile birlikte `provider`, `fallbackModel`, `availableModels`, `hint` ve `retryable:true` ile başarısız olur; `Model unavailable` ile ölecek bir görev oluşturulmaz. Uzak bir eksik model çağrıyı engellemez: `modelAvailability` nesnesi olarak (`code:"MODEL_UNAVAILABLE"`) ve bir uyarı olarak döner, mümkünse ücretsiz bir fallback verilir. Boş bir model listesi (CLI kullanılamıyor) açıkça başarısız olur. `dry_run`, daha önceki `PL-76` uyarı davranışını korur.

Bilinçli bir non-OS çalıştırıcı (`runner.optOut: true` veya `runner.kind` `docker`/`ssh`) için etkili bir `model` (veya `autoSelectModel: true`) gerekir: `schedule_task`, `update_task` ve anında-run preflight'i bunu `code:"RUNNER_MODEL_REQUIRED"` ve bir hint ile reddeder; OpenCode `default` modeliyle başlatıp iki dakika içinde teşhissiz `PL-138`'de bitmek yerine. (ST-82.2)

### Araç kısıtlamaları

Temel politika `permissions.defaultPolicy`'den gelir: `hybrid` (varsayılan) read/edit/glob/grep/subagent/skill/webfetch/websearch'i izinsiz kılmaz ve `shell` ile `question`, `secure` yalnızca read/glob/grep/skill'i izinsiz kılmaz; `legacy` ise her şeyi izinsiz kılan 1.5.x davranışını geri getirir. Görev seviyesindeki `legacyShell: true`, eski sürümlerden taşınan işler için `hybrid` altında `shell`'i yeniden etkinleştirir; `legacy` ise kalın bir alternatiftir.

> **Otonom görevler ve `tool.blocked`:** varsayılan `hybrid` politikası altında ajan `shell` ve `question`'a reddedilir, bu yüzden `git status` çalıştırmaya (veya aydınlatıcı bir soru sormaya) çalışan izinsız bir görev `tool.blocked` kaydeder ve bu adımı tamamlayamaz. Bu kasıtlıdır — bunu yalnızca susturmak için `defaultPolicy`'yi küresel olarak `legacy`'ye çevirmeyin. Yeteneği belirli göreve verin: `allowedTools`'a `shell`'i (ve gerçekten gerekirse `question`'u) ekleyin, taşınmış işler için `legacyShell: true` kullanın veya komutu `beforeScript` / `qualityGate` / `afterScript` içine taşıyın; bunlar sizin kullanıcı yetkilerinizle çalışır ve ajan araç kısıtlamalarına tabi değildir. Scriptler içindeki `shell` komutları önerilen yoldur.

`allowedTools` ve `deniedTools`, görev sarfıflaması başlatan `opencode run` süreci için uygulanır. Sarfıflama, üretilen `permissions` kurallarını `OPENCODE_CONFIG_CONTENT` üzerinden sürece geçirir; görev workdir'ine dosya yazılmaz, böylece proje seviyesindeki `opencode.jsonc` hiçbir zaman üzerine yazılmaz. Her `deniedTools` girdisi, eşleşen OpenCode eylemi için `effect: "deny"` kuralı olur ve `allowedTools` (belirlendiğinde) listede olmayan her eylemi reddeder. Sarfıflama `opencode`'ı `--auto` ile çalıştırır, bu yüzden yalnızca reddedilmeyen izinler otomatik onaylanır. Kısıtlamalar ajan sürecine uygulanır, hook'lara, Quality Gates'e veya script'lere değil; bunlar hâlâ sizin kullanıcı yetkilerinizle çalışır. Etkin eylem eşlemesi ve bilinen sınırlamalar (proje/sistem yapılandırması, yuva alt ajanlar) için [ARCHITECTURE.md](ARCHITECTURE.md#permission-enforcement--known-limitations-spike-291-findings) bakın.

### Tek seferlik git worktree (W-1)

`worktree: true` değerini ayarlayarak her tick'i `workingDirectory`'nin kendi `agent-steward/...` dalında taze bir `git worktree` içinde çalıştırın. Wrapper, zamanlama kapısından sonra ve `opencode`'den önce worktree'yi oluşturur; yolu prompt ön sözü ve `AGENT_STEWARD_WORKTREE` üzerinden ajanın kendisine iletir; oluşturma başarısızsa (örneğin dizin bir git deposu değilse) çalıştırma kapanır. Yollar ve dallar her çalıştırmada benzersizdir, böylece matrix klonları ve paralel görevler ana checkout'a veya birbirine dokunmadan dosya yazabilir — Docker olmadan güvenli fan-out.

Worktree'ler `PLUGIN_DIR/worktrees` altında yaşar ve temizlik tarafından kullanılan bir `.json` yan dosyaya sahiptir. Çalıştırmadan sonra wrapper, görev başarısız olsa bile worktree'yi ve `agent-steward/...` dalını kaldırır (W-2.1). Çökme artıkları bir sonraki çalıştırmada fırsatçı biçimde temizlenir: 24 saatten eski worktree'ler kaldırılır, checkout'suz yan dosyalar kırpılır ve `.cleanup-lock` eşzamanlı temizlikleri sıralar (W-2.2). Temizlik yalnızca yan dosyası ve `agent-steward/` dalı bulunan, worktree kökü altındaki yolları dokunur; böylece yabancı dizinler ve taze aktif çalıştırmalar asla silinmez. Worktree ağ, API veya veritabanı erişimini izole etmez ve Quality Gates yine sizin kullanıcı yetkilerinizle çalışır.

ST-65.19: yardımcı CLI, OpenCode oturum dizine bağımlı olmadan bir deposu da inceleyebilir —
`node dist/core/worktree-run.js list --repo <repo-dir> --json` komutunu çalıştırın.
Her worktree için `{ ok, repoRoot, worktrees[] }` döndürür; `git worktree list --porcelain` tarafından kayıtlı her worktree için `path`, `head`, `branch`, `detached`, `bare`, `locked` ve `prunable` alanlarını içerir, bunlar shell'de elle oluşturulanlar dahil.
`create` hataları git stderr'ini ve bu komuta işaret eder; `opencode.worktree_list()` boşsa oturum projesi kendi deposu olmadığında güvenilir alternatiftir.

### Guard koşulları (W-3)

Bir görevde `guards` ayarlayarak çalıştırmadan önce gereken koşulları isteyin: isteğe bağlı shell `command` (çıkış 0 — пройден, sıfırdan farklı — скип, `timeoutSeconds` 1..3600) ve/veya `semantic` koşullar — `filesExist` / `filesMissing` (göreli yollar, worktree veya cwd içinde çözülür), `branch` (glob) ve `changedPaths` (glob, `changedSince..HEAD` diff'inde en az bir yol, varsayılan `HEAD~1`). Tüm koşullar AND'lanır: herhangi bir kontrol başarısız olursa veya hata verirse, çalıştırma görünürlükle atlanır; geçmişte ve GUI'de (`record-history --skip`) görünür bir `skipped` durumu oluşur (bildirim ve başarı/hata zinciri yok). Guard'lar worktree oluşturulduktan sonra değerlendirilir; `worktree: true` ile birleştirildiğinde taze worktree içinde çalışırlar; `guard-run.js` yardımcı `src/core/guard-run.ts` altında bulunur ve `src/core/guard.ts` normalizasyonu, değerlendirmeyi ve çıkış kodu konvensiyonunu (4 = skip) sağlar.

## Orchestration

### Zincirler

```json
{ "name": "build", "nextTaskOnSuccess": "deploy", "nextTaskOnError": "notify-failure" }
```

Bir çalışmadan tam olarak bir takip görevi başlatılır.

### DAG bağımlılıkları

```json
{ "name": "smoke-tests", "dependsOn": ["deploy"], "schedule": "0 * * * *" }
```

Bir bağımlı, her bağımlılığın en son çalışması başarılı olduğunda başlar. Bir bağımlılık matris ise, **tüm klonlar** başarılı olmalıdır — `partial` bir matris bağımlıları engeller.

### Matris yapıları (fan-out)

Bir tanım, her çalışma alanı için bir klon:

```json
{
  "name": "deploy",
  "schedule": "0 3 * * *",
  "prompt": "Build, test and deploy this repository. Report what changed.",
  "matrix": {
    "workspaceIds": ["ws-frontend", "ws-backend", "ws-mobile"],
    "strategy": "parallel",
    "failureMode": "continue",
    "concurrency": 2,
    "overrides": {
      "ws-mobile": { "qualityGate": "flutter test", "prompt": "Use the Flutter toolchain." }
    }
  }
}
```

| Alan | Varsayılan | Anlam |
| --- | --- | --- |
| `strategy` | `parallel` | `sequential`, öncekinden önce bitmeden bir sonraki klonu başlatır |
| `failureMode` | `continue` | `stop`, ilk hatadan sonra kalan klonları iptal eder |
| `concurrency` | sınırsız | Aynı anda çalışan maksimum klon sayısı (`sequential` için dikkate alınmaz) |
| `aggregation` | `summary` | `summary`, ebeveyn için tek bir toplu kayıt yazar |
| `createAggregator` | `false` | Her klon için `<parent>-matrix-complete` de oluşturur |
| `overrides` | yok | Çalışma alanı başına prompt/model/Quality Gate/kancalar |

Bilinmesi gereken davranış:

- Klonlar `<parent>-matrix-<workspace>` adıyla adlandırılır, ebeveyn tanımını miras alır ve kendi çalışma dizinine sahiptir.
- Ebeveyn asla kendisi çalışmaz; durumu kümüldür: `success`, `error`, `partial` (bazı klonlar `continue` altında başarısız oldu) veya `running`.
- Ebeveyni düzenlemek (çalışma alanları, prompt, override'ler, eşzamanlılık) **senkronize** klon kümesini günceller: eksik klonlar oluşturulur, değişenler güncellenir, kaldırılanlar silinir. Çalışan bir görevi olan klonlar asla dokunulmaz.
- Bir matrisi iptal etmek (`matrix_control` ile `action: "cancel"`) bekleyen klonları iptal olarak işaretler ve çalışanları durdurur. Ebeveyn silindiğinde tüm ailesi silinir.
- `matrix_control` ile `action: "cleanup"` ebeveyni kaybolmuş yetim klonları kaldırır; aynı temizlik eklenti başlangıcında da çalışır.

### Kod olarak pipeline

`opencode.pipeline.yaml` içindeki tüm bir DAG, kod olarak tanımlanabilir ve kod olarak uygulanabilir:

- `version: 1`, bir `name` pipeline, isteğe bağlı `defaults` ve 1..200 `steps`.
- Her adımın sabit bir `id`, bir `prompt` ve isteğe bağlı `needs` listesi vardır; bu liste
  `dependsOn` olarak dönüşür.
- `trigger: cron` (varsayılan) bir `schedule` gerektirir; `trigger: once` bir `runAt`
  gerektirir; `trigger: dag` yalnızca `needs` başarıldıktan sonra çalışır.
- `matrix.workspaces`, bir adımı çalışma alanı adlarına veya id'lerine yayar.
- `agent-steward pipeline validate|apply|export` ve `pipeline_validate`,
  `pipeline_apply`, `pipeline_export` araçları yaşam döngüsünü kapsar; apply idempotenttur,
  değişmemiş adımları atlar ve eski görevleri asla silmez.
- Tam biçim ve sınırlar: [PIPELINE.md](PIPELINE.md).

### Ajan orkestrasyon yardımcıları

`src/core/agents.ts` içindeki saf yardımcı fonksiyonlar (`src/core/execution.ts`'ten yeniden dışa aktarılan) bir pipeline adımının etrafında birleştirilebilir:

- `buildContextArtifact` önceki adım sonuçlarından metni, gizli bilgiler toplama
  öncesinde redaksiye uğratılarak, sabit, deduplenmiş ve boyut sınırlandırılmış bir
  bağlama toplar.
- `assignRole` `worker` ve `reviewer` değerlerini deterministik olarak
  sırayla atar ve hiçbir zaman bir reviewer adımından önceki worker adımını
  atlamadan atamaz.
- `postmortem` başarısız bir adımı sınıflandırır ve düzeltme önerir;
  `retryWithPostmortem` ise artan deneme sayısıyla ve deneme sınırıyla birlikte
  güncellenmiş bir spec üretir; yalnızca düzeltilebilir hatalar tekrar denenir ve
  giriş spec'i hiçbir zaman değiştirilmez.
- `fallbackModel`, güven eşiğin altına düştüğünde başka bir kullanılabilir modele
  geçer; uygun bir yedek model bulunamazsa birincil modele açık hata ile
  düşer.

### Gelişmiş orkestrasyon yardımcıları

`src/core/agents-advanced.ts` içindeki saf yardımcı fonksiyonlar (ayrıca `src/core/execution.ts` üzerinden yeniden dışa aktarılan) orkestrasyon primitiflerini genişletir:

- `tournament` aday modelleri veya promptları dışarıdan sağlanan bir skorlama
  fonksiyonuyla sıralar ve kazananı ile deterministik bir sonuç tablosunu döner.
- `runTournamentWithBudget` aynı karşılaştırmayı açık aday, çalıştırma, maliyet ve
  token bütçeleriyle çalıştırır; neden durduğunu raporlar (`no-candidates`,
  `invalid-input`, `budget-exhausted`, `early-lead` veya `complete`) ve her aday için
  izole artifact yollarını döner.
- `planTournamentArtifacts`, manifest özetini (digest) içeren deterministik ve
  temizlenmiş bir artifact düzeni hesaplar:
  `artifacts/tournament/<runId>/<safeCandidateId>/`.
- `shouldPromoteTournamentWinner` terfiyi denetler: yalnızca kazananın skor taban
  çizgisinin üzerinde olduğu, kapı kararı kararlı (`pass` veya `fail`) olduğu,
  yetenek haritasının güncellendiği ve bütçenin tüketlenmediği durumlarda `promote`
  döner; `flake`/`infra_fail` hiçbir zaman terfi ettirmez. Tam protokol için
  `docs/TOURNAMENT-AB-PROTOCOL.md`'ye bakın.
- `matchEventPattern` bellek içinde olay dizilerini, sınırlı pencereleri veya
  sayısal toplamları eşler — arka plan zamanlayıcıları veya dış hizmetler yoktur.
- `rememberRun`, anonimleştirilmiş kimlikler ve sayısal metriklerin sınırlı,
  azalan bir çapraz çalıştırma hafızasını saklar; serbest biçimli metin ve
  sırlar atılır.
- `suggestRecipe`, geçmiş çalıştırma metriklerinden deterministik bir pipeline
  yapılandırması türetir ve boş geçmişte dengeli varsayılan değerlere düşer.

### LoRA adapter yetenek haritası (ST-51)

`src/core/lora-capability.ts` ve kalıcı yetenek haritası, bu repodaki eğitim
ağırlıkları olmadan sahnelenmiş adapterleri yönlendirmeye bağlar:

- adapter girişleri `adapter:<id>` biçiminde saklanır ve sembolik ağırlık
  referansı `offline://adapter/<id>` olarak tutulur; değerlendirme metrikleri
  mevcut yetenek sütunlarını doldurur, böylece veritabanı şeması değişmez;
- `computeLoraEvalLift` başarı oranını, ilk geçiş oranını ve net ekonomik kazançları
  temel çizgiye karşı ölçer; `decideCapabilityRouteWithLora` bunları yalnızca %0
  trafikli `shadow` meta verisi olarak sunarak temel hedefi değiştirmez;
- `gateLoraCanary` / `advanceLoraRollout`, geçen bir gölge karşılaştırmasından
  sonra yalnızca %5 canary'yi izinsiz açar ve her başarısız denetimde temel çizgiyi
  geri yükleme komutuyla sıfır paya geri döner.

API için `docs/ROUTER.md`'ye ve regresyon paketi için `npm run test:lora-capability`
komutuna bakın.

## Çok-repo çalışma alanları

Bir çalışma alanı, adlandırılmış bir dizindir: id, name, path, isteğe bağlı git
remote ve renk.

```json
{ "id": "ws-api", "name": "API", "path": "C:\\projects\\api", "color": "#3b82f6" }
```

`workspaceId` kullanın, görevi bir çalışma alanında çalıştırmak için `workingDirectory` yerine. Yollar ekleme/güncelleme/içe aktarma sırasında doğrulanır ve pano görevleri ve çalıştırmaları çalışma alanına göre gruplar. Çalışma alanları, matrix yapılarının dağıldığı birimdir.

## Profiller (çok projeli, Sprint 21)

Profiller, tek eklenti içinde bağımsız birkaç planlayıcı kurulumunu çalıştırmanıza olanak tanır; her biri kendi SQLite veritabanı, ayarları, günlükleri, wrapper'ları ve pano portuna sahiptir. Bu, projeleri, müşterileri veya ortamları (ör. `default` ve `work`) birbirlerinin verisini görmeden ayırmak için kullanışlıdır.

- `default` profili eklentinin temel dizinine kullanır (göçürme yok, Sprint 21'den önceki davranışa tam olarak benzer). Adlandırılmış profiller `<base>/profiles/<name>` altında bulunur.
- Profil seçimi sırası: `OPENCODE_SCHEDULER_PROFILE` ortam değişkeni → temel dizindeki `active-profile` dosyası → `default`. Profil değiştirme işaretiyi yazar ve eklenti dizinleri modül yükleme anında çözüldüğü için OpenCode yeniden başlatması gerekir.
- Profil başına pano portu: `OPENCODE_SCHEDULER_PORT` ortam değişkeni → `profile.json`'deki port → sunucu varsayılanı (3782, ardından 4782/5782 yedek). Yeni bir profil, 3783'ten başlayan ilk boş portu alır; 3782/4782 atlar, diğer profillerin `profile.json`'lerinde kayıtlı portları ve `OPENCODE_SCHEDULER_PORT`'u atlar.
- RPC: `get_profiles` profilleri dizin, port ve etkin bayrağıyla listeler; `set_profile` etkin profili değiştirir (yeniden başlatma ipucu); `create_profile` / `delete_profile` adlandırılmış profilleri yönetir (`default` silinemez).

### Çalışma alanı ortam değişkenleri (Sprint 21)

Her çalışma alanı, o çalışma alanındaki her görev çalıştırmasına enjekte edilen ortam değişkenleri taşıyabilir:

- `env` — SQLite'da JSON olarak saklanan açık `KEY=VALUE` çiftleri;
- `envFile` — değişkenleri önce yüklenen, ardından açık çiftler bunları üstüne yazan isteğe bağlı bir `.env` dosyası yolu;
- Dosya biçimi: `KEY=value` satırları, `#` yorumları, boş satırlar, önde gelen `export `, eşleşen alıntılarla değerler alıntısız;
- Anahtar doğrulama: `^[A-Za-z_][A-Za-z0-9_]*$`, çalışma alanı başına en fazla 100 çift;
- Teslimat: görev oluşturma/güncellemede eklenti gerçek değerlerle `<PLUGIN_DIR>/env/<temizlenmiş>.env` dosyasını yazar (POSIX'te mod `0600`) ve bunu wrapper'a geçirir (Windows: `-EnvFile "<path>"`; POSIX: `opencode run` çağrısından önce `set -a; . "$ENV_FILE"; set +a`);
- Gizli maskelendirme: `/(TOKEN|SECRET|PASS|PASSWORD|KEY|CREDENTIAL|AUTH)/i` ile eşleşen anahtarlar günlüklere `***` olarak gösterilir ve maskeli API yanıtlarında gizlenir — değerler hiçbir zaman günlüklere sızmaz.
- Dikkat (PL-84): bu değişkenler, Quality Gate tarafından başlatılan tüm test paketleri dahil olmak üzere tüm görev sürecine enjekte edilir. Özellikle, çalışma alanından `AGENT_STEWARD_GATE_ALLOW_PATHS` ayarlamak, `test-execution-pipeline.mjs` içindeki PL-25/PL-47 çalışma ağacı kontrollerinin sonucunu değiştirir. Bu nedenle gate paketleri miras alınan gate/çocuk değişkenlerini açıkça temizlemelidir; temiz etkileşimli kabuklara güvenmeyin.

### Ortam profilleri ve çalışma çıktıları

Görev ve çalışma spec'leri açık bir ortam profili taşır: `dev`, `staging` veya `prod`. Profiller katı yalıtımlıdır — her biri yalnızca kendi değişkenlerini ve paylaşılan çapraz ortam reddedilme listesini (tokenlar, kimlik bilgileri, veritabanı URL'leri) gösterir. Açık seçim yoksa hem görev hem de çalışma `dev` varsayılanına döner; uyumsuzluk bir çalışma oluşturulmadan önce çalıştırmayı engeller, `execution.environment.mismatch` denetim kaydını yazar ve iki profili ve nedeni içeren bir karar döndürür.

Çalışma çıktıları, rapor/kapaklama çıktıları için (`reports/`, `coverage/`, `*.lcov`, `*.info`, kapaklama JSON/XML) belirlenen bir `{path, sha256, size}` giriş listesi olarak kaydedilir. Kayıt, sağlanan yollar ve içerikler üzerine saf bir fonksiyondur: girişler normalize edilir, sıralanır ve benzersizleştirilir; hash'ler UTF-8 baytlarının SHA-256'ıdır ve dosya sistemi saati veya dosya okumaları dahil değildir. Liste, çalışma kaydının metadata'sında saklanır ve çalışma sonucunda döndürülür, böylece testler gerçek dosya oluşturmadan bunu çalıştırabilir.

## Gözlemlenebilirlik

### Geçmiş

Her çalışma bir satır olur: durum, başlangıç/bitiş, süre, hata, tokenlar, maliyet, model, ön/son uçuş sonuçları, sonraki zincirli görev, çalışma alanı ve araç kısıtlamaları. Durumlar:

| Durum | Anlamı |
| --- | --- |
| `running` | başlatıldı, bitmedi |
| `success` | bitti, Quality Gate başarısızlığı yok |
| `error` | ajan hatası, hook hatası veya Quality Gate başarısızlığı |
| `timeout` | zaman aşımına uğradı |
| `partial` | hem başarı hem de başarısızlık içeren matrix toplamı |

### Metrikler

Görev bazlı sayaçlar ve toplamlar: çalıştırma sayısı, başarılar, hatalar, tokenlar, maliyet. Bunlar `get_history` ile, RPC katmanı ve panel başlığı üzerinden erişilebilir. 14 günlük analiz dilimi —
Günlük kutular (UTC), başarı oranı, token tabanlı maliyet tahmini, en yüksek maliyetli görevler, matris ve model kırılımları — `get_analytics` /
`GET /api/analytics` ve panelin **Dönem için analiz** bloğu üzerinden erişilebilir.
Pruning otomatik olarak yapılır (yaş ve boyut sınırları, bkz. Ayarlar) ve CSV/JSON olarak (`GET /api/history/export`) veya OpenTelemetry için OTLP/JSON olarak (`GET /api/history/export?format=otlp`) dışa aktarılabilir.

Aynı dilim, **"Kaydedilen"** sayaçını da taşır: maliyet kaydedilmemiş token harcayan çalıştırmalar (yerel modeller, ön ödemeli planlar) $0.01 / 1k token referans bulut oranına göre fiyatlandırılır. KPI tahmin olarak etiketlenir ve tam metodolojiyle [docs/SAVINGS.md](SAVINGS.md) bağlantısına gider; `report.savings` `savedUsd`, `runs`, `tokens` ve görev bazlı kırılımı açığa çıkarır.

Günlük ve haftalık **bütçeler** (Economy v2) `manage_settings` (`budgets: { enabled, dailyUsd, weeklyUsd }`, USD; `0` sınırı yok anlamına gelir) veya `get_settings`/`save_settings` RPC yöntemleri üzerinden yapılandırılır. Harcamalar, aynı maliyet kuralıyla, güncel UTC günü / UTC haftası (Pazartesi başlangıç) içindeki bitmiş history satırlarından hesaplanır; bitmemiş çalıştırmalar dikkate alınmaz. `get_analytics` (ve `GET /api/analytics`) `report.budgets` ile `day`/`week` kullanımını (`spentUsd`, `runs`, `limitUsd`, `remainingUsd`, `ratio`, `exceeded`, `disabled`) ve birleşik `exceeded` bayrağını açığa çıkarır. Bir sınır etkinleştirildiğinde ve ulaşıldığında, yeni çalıştırmalar otomatik olarak duraklatılır: `run_task`, `run_mission`, `run_task_now` ve RPC/GUI, dosya tetikleyici ve MCP giriş noktaları hepsi bir sonraki döneme kadar başlamayı reddeder, okunabilir bir nedeneyle. Bir çalıştırma engellendiğinde uyarı, yapılandırılmış bildirim kanallarına (webhook/Telegram/yerel) gönderilir; aynı nedene sahip tekrarlayan uyarılar 24 saat boyunca bastırılır. Bütçeler fail-open çalışır: devre dışı gruplar ve sıfır sınırlar hiçbir zaman bir çalıştırmayı engellemez, hesaplama her koşulda görünür kalır.

### Prometheus

`GET /metrics` Prometheus metin formatını (0.0.4) açığa çıkarır: `opencode_scheduler_info`,
`up`, `queue_depth`, `history_records`, `runs_total{task,status}`,
`errors_total{task}`, `tokens_total{task}`, `cost_usd_total{task}` ve
`run_duration_seconds` histogramı (1 s … 3600 s + `+Inf`). `runs_total` ayrı `success`, `error` ve `partial` durumlarına sahiptir; `errors_total` yalnızca hataları ve zaman aşımını sayar, bu yüzden `partial` bu değeri şişirmez. Değerler tarama anında SQLite'ten okunur, bu yüzden ek agent veya exporter süreci gerekmez.

### Yapılandırılmış loglar

Her çalıştırma başlangıcı/bitişi ve her webhook kararı `<PLUGIN_DIR>/logs/runs.jsonl` dosyasına eklenir (satır başına tek JSON nesnesi, 10 MiB dönüşüm `runs.jsonl.1`'e). `GET /api/logs` en yeni kayıtları önce gösterir ve `task`,
`status`, `event`, `since`, `until`, `limit` ve `format=jsonl` destekler. `history` tablosu toplamlar için tek gerçek kaynaktır; JSONL log taşıma ve hata ayıklama içindir ve yazma hatası bir çalıştırmayı asla engellemez.

### Gelen webhook'lar

`POST /api/hooks/:task?token=…` görevi GitHub Actions, GitLab CI veya herhangi bir
dış sistemden başlatır. İstek, ham gövdenin HMAC-SHA256'ını `X-Scheduler-Signature: sha256=<hex>` içinde taşımak zorundadır (GitHub'ın `X-Hub-Signature-256`'sı ve çıplak hex özet de kabul edilir). Token ayrıca `X-Scheduler-Token` veya `X-Gitlab-Token`'dan gelebilir. Opsiyonel `X-Scheduler-Timestamp`, `timestampToleranceSeconds` ile karşılaştırılır. Webhook'lar varsayılan olarak kapalıdır; boş kimliklerle etkinleştirilirse token ve gizli anahtar otomatik üretilir. Hatalar: 401 (geçersiz token/imza/timestamp), 403 (kanal kapalı veya kimlik eksik), 404 (bilinmeyen görev), 413 (gövde `maxBodyBytes`'i aşıyor). Panel yalnızca localhost'a bağlanır, bu yüzden dış CI için tünel veya kendi kendine barındırılan koşucuya ihtiyaç vardır.

#### Göndericiler için yeniden oynatma koruması rehberi

Kalan iki kimlik doğrulama modu da taşıma katmanında yeniden oynatılabilir, bu yüzden göndericiler bu gerçeği göz önünde bulundurarak seçilmelidir:

- **`timestampToleranceSeconds = 0` (legacy) ile imza.** HMAC yalnızca gövdeyi kapsar, bu yüzden her kesilen istek sonsuza dek birebir yeniden oynatılabilir. Sıfırdan farklı bir tolerans belirleyip `X-Scheduler-Timestamp` (unix saniye veya milisaniye) gönderin: imza artık `<timestamp>.<body>` kapsamına girer ve yakalanan istek pencere dışında çalışmayı bırakır.
- **Yalnızca token modu.** Sorgu parametresinde veya başlıktaki bearer token de yeniden oynatılabilir — scheduler, tekrarı bir yeniden oynatımdan ayırt edemez. Zaman damgalı HMAC'a geçemiyorsanız azaltıcı önlemler alın: tokenı CI sırlarında tutun (kodda değil), düzenli olarak döndürün, görev başına tek token kullanın ve hedef görevi idempotent hale getirin ki yanlış bir yeniden oynatma zarursuz olmasın.
- **GitHub Actions.** GitHub kendisi `X-Scheduler-Timestamp` göndermez, bu yüzden yalnızca `X-Hub-Signature-256` legacy (yeniden oynatılabilir) modda çalışır. `<timestamp>.<body>`'yi paylaşılan sır ile imzalayan bir workflow adımı tercih edin ya da kısa ömürlü workflow çalıştırmaları ve idempotent görevlere güvenin.
- Scheduler kendisi yeniden oynatma önbelleği yapmaz; benzersiz istek eşleştirme (ör. olay kimlikleri) gönderenin sorumluluğundadır.

### OpenTelemetry

Geçmiş, OTLP/JSON olarak dışa aktarılabilir: her çalışma için bir span, deterministik 32-hex `traceId` ve 16-hex `spanId`, nanosaniye zaman damgaları, görev/durum/süre/token/maliyet/model/hata öznitelikleri ve OK/ERROR durumları. Çıktı bir OpenTelemetry Collector'a gönderilebilir veya doğrudan incelenebilir.

### Logs

Her çalışma `logs/<task>.log` dosyasına eklenir — pre/post hook'ları, Quality Gate çıktısı ve agent'ın stdout/stderr'i. `get_task_logs`, kuyruğun sonunu (1–1000 satır) döndürür. Son satır, son kayıt kararından sonra yazılır, bu yüzden durumu `get_history` ile eşleşir: `error`, `partial`, `timeout` ve `success`, yanlışlıkla "успешно завершена" olarak raporlanmaz. Özellikle, `code: 126`'lı bir ilerleme/bekleme süresi gözcüsü (watchdog) ve geçilmiş Quality Gate, başarı satırı yerine gözcü nedenini içeren bir hata satırı üretir (PL-149). `completed without a text response` veya `Response still truncated after two output token limit continuations` içeren bir çalışma, Quality Gate geçse bile `ST-65.29` nedenli olarak `partial` olarak işaretlenir: metinli rapor döndürmeyen bir alt-agent, devri tamamlamamıştır.

### Dry run

`dry_run`, tek bir görevi veya tüm görevleri simüle eder: çalışma sırası, DAG ön koşulları, matrix fan-out ve tahmini süre. Hiçbir şey çalıştırılmaz ve hiçbir şey oluşturulmaz.

Maliyet tahminleri, aynı görevin başarılı çalıştırmalarından gelir; yoksa küresel geçmişten gelir (`PL-123` uyarısıyla işaretlenir). Yerel bir model (`ollama/…`) için, ücretsiz bir sağlayıcı modeli (`…-free`) veya sıfır kataloğu fiyatı olan bir modelde tahmin `0 USD`'dir: ödenen geçmiş, faturalandırılmayan bir görev için geçerli bir fiyat kaynağı değildir (PL-148, ST-98.1). Uyarı, her sıfır maliyetli modeli yerel olarak adlandırmak yerine tam nedeni adlandırır — yerel model, ücretsiz sağlayıcı modeli veya sıfır kataloğu fiyat — ve süre/token tahminleri korunur, neden uyarılara eklenir.

Ad-hoc görev API'si (`runMission` / `agent-steward run --dry-run`) kendi `dryRun` sözleşmesine sahiptir: adım planını ve açıklamasını oluşturur, ancak `activeWorkspaces` kilidini almaz ve `runs`/`run_steps`'i deftere yazmaz. Bu kasıtlıdır — aynı `cwd` içindeki birden fazla dry run paralel çalışır ve geçmişte iz bırakmaz. Yalnızca gerçek bir görev aynı anda tek bir workspace'e kilitlenir.

### Dashboard

Yerel bir web dashboard görevleri, matrix sekmelerini, workspace başına özetleri, DAG işaretçilerini, metrikleri, 14 günlük analitik bloğunu (KPI'lar, günlük sütun grafiği, maliyet başına en çok kullanılan görevler, matrix'ler), son çalıştırmaları ve CSV/JSON geçmiş dışa aktarımını gösterir. localhost'a bağlanır ve kimlik doğrulaması yoktur — onu dışa açmayın. `GET /api/health`, dış izleme için eklenti sürümünü, scheduler arka planını, kuyruk derinliğini ve veritabanı durumunu raporlar.

## Management

### Templates

Tanımı yeniden kullanılabilir bir şablon olarak kaydedin, ardından tek tıkla veya tek araç çağrısıyla görevler oluşturun.

### Export and import

`export_tasks`, matrix yapılandırmasını ve `matrixParentId`'i içeren tanımları barındıran sürümlü bir JSON belgesi üretir. `import_tasks`, her kaydı doğrular ve tüm batch'ı başarısız kılmak yerine kayıt başına hata raporlar. Bilinmeyen workspace'ler ve geçersiz matrix kombinasyonları açıkça reddedilir.

### Notifications

Çalışma tamamlanması bildirimleri üç bağımsız kanal üzerinden — webhook, Telegram ve yerel OS bildirimleri — ayarlar üzerinden yapılandırılabilir ve `test_notification` ile test edilebilir.

- **Webhook teslimi:** görev başına tamamlanma (başarı/hata/zaman aşımı) Discord/Slack uyumlu bir webhook üzerinden (`{ content, text }`). `webhook.timeoutMs` (varsayılan 10 000), `webhook.retryCount` (varsayılan 2) ve `webhook.retryDelayMs` (varsayılan 1000) isteği kontrol eder; ağ hataları, zaman aşımları, HTTP 5xx ve 429 üstel geri çekilme (30 s üst sınır) ile tekrar denenir, diğer 4xx'ler tekrar edilmez.
- **Telegram:** `chat_id`, `parse_mode` (`HTML`, `MarkdownV2`, `Markdown` veya düz metin), isteğe bağlı sessiz mod, forum konusu (`messageThreadId`) ve bir pano bağlantısı (`includeDashboardLink`) içeren Bot API `sendMessage`. GUI'de veya `manage_settings` → `notifications.telegram` ile yapılandırılır. `botToken` ve `chatId` bunun yerine `OPENCODE_SCHEDULER_TELEGRAM_BOT_TOKEN` ve `OPENCODE_SCHEDULER_TELEGRAM_CHAT_ID` ortam değişkenlerinden gelebilir; böylece hiçbir sır `settings.json` içinde saklanmaz; token her hata mesajında ve log satırında gizlenir.
- **Yerel OS bildirimleri:** Windows Toast (PowerShell/WinRT), macOS Bildirim Merkezi (`osascript`) ve Linux `notify-send`. Ek bağımlılık yok: `node-notifier` gereklidir değil. `notifications.native.sound` desteklenen yerlerde sesi açar/kapatır.
- **Şablonlar:** `templates.success` ve `templates.error` yer tutucuları kabul eder `{task}`, `{status}`, `{duration}`, `{error}`, `{emoji}`, `{cost}` ve `{tokens}`. Token/maliyet verisi varsa mesaj ` · 1500 tok · $0.0060` ekine sahip olur.
- **Filtreler:** `filters.include` / `filters.exclude`, `*` yabancısı karakterleri olan görev adı desenleridir; boş include listesi tüm görevleri anlamına gelir, exclude önceliklidir.
- **Sessiz saatler:** `quietHours.enabled` ile `from`/`to` `HH:MM` biçiminde (22:00 → 08:00 gibi gece yarısı aralıkları desteklenir). Bu pencere boyunca `success` ve `partial` bastırılırken `error` ve `timeout` hâlâ teslim edilir.
- **Eşleştirme (31.2):** `notifications.dedup.enabled`, aynı görev + durum bildirimlerini `windowMinutes` (varsayılan 60) içinde gruplar. `suppressDuplicates` ile önemli olmayan tekrarlar bastırılır; `importantStatuses` içinde listelenen durumlar (varsayılan `error`, `timeout`) her zaman teslim edilir ve yerelleştirilmiş bir tekrar ekine sahip olur, örn. `(repeat 3)`. Sayac SQLite `notification_dedup` tablosunda tutulur, böylece kısa ömürlü `record-history` süreçlerinde de kalır; `maxCount` sayacı sınırlandırır.
- **Matrix bildirimleri:** aile tamamlamasında — başarı, `partial` (`onPartial`) ve tüm klonların başarısız olması (`onAllFailed`). Takılıp kalan algılayıcı, bir çalışmada bir kez `matrix.stuckAfterMinutes` (varsayılan 60, `0` devre dışı) süresinden uzun çalışan klonları raporlar.
- **Özet:** `digest.enabled`, günlük (`frequency: "daily"`, `digest.time` saatinde) veya haftalık (Pazartesi, ardından kovalama) bir özet gönderir: çalıştırma sayısı, başarı oranı, maliyet, token ve en sık hatalar her etkin kanaldan. Ayrıca `send_digest` RPC'si ve GUI'nin **Send digest now** düğmesi olarak da kullanılabilir (manuel gönderimler programı kaydırmaz).
- **Test düğmesi:** `all`, `webhook`, `telegram` veya `native` adresine bir test mesajı gönderir ve kanal bazlı başarı/başarısızlığı raporlar. Bir kanalındaki hatalar diğerlerini asla engellemez ve görev çalıştırmasına asla karışmaz.

### Telegram bot komutları

`notifications.telegram.enabled` açıkken bot, sohbet içinde duraklatma/devam komutlarını kabul eder. Her komut, çalışma kimliği ve oluşan durumla kısa bir düz metin yanıtı döndürür.

| Komut | Takma adlar | İşlem |
| --- | --- | --- |
| `/pause [runId]` | `/p`, `/hold` | Verilen çalışmayı duraklatır; kimlik atlanırsa en yeni etkin çalışmayı. |
| `/resume [runId]` | `/r`, `/unpause`, `/continue`, `/play` | Duraklatılmış/başarısız bir çalışmayı devam ettirir; kimlik atlanırsa en yeni etkin çalışmayı. |

- Komutlar büyük/küçük harf duyarlı değildir ve ayrıca `/pause@BotName <runId>` biçimini kabul eder. Çalışma kimliği isteğe bağlıdır, UUID olabilir ve yalnızca harf, rakam, `_` veya `-` içerebilir (en fazla 128 karakter); hatalı kimlikler reddedilir.
- Yalnızca adreslenen çalışma durumu değişir; diğer çalışmalar dokunulmaz kalır. Zaten duraklatılmış bir çalışmayı duraklatmak veya zaten çalışan bir çalışmayı devam ettirmek, onay yanıtıyla birlikte bir işlemden ibarettir.
- Reddolar (telegram kapalı, bilinmeyen komut, bilinmeyen çalışma kimliği, etkin çalışma yok, yanlış durum) okunabilir bir yanıtla döner ve hata fırlatmaz. İşleyici hiçbir Telegram API çağrısı yapmaz ve mevcut çalışma paneli duraklatma/devam API'sini kullanır.

### Sırlar (Sprint 26)

`<PLUGIN_DIR>/secrets.json` içinde AES-256-GCM ile şifrelenmiş gizli depolama ve 32 baytlık bir anahtar dosyası `secrets.key` (POSIX üzerinde 0600 modu; Windows üzerinde yalnızca mevcut kullanıcıya izin veren bir ACL, `icacls` ile uygulanır). `manage_secrets` aracı (ve **Secrets** GUI paneli) `list`, `set` ve `delete`'yi destekler. Gizli adları `[A-Za-z0-9_.-]` eşleşir ve en fazla 64 karakterdir; liste yalnızca adı, maskeleme önizlemesini (`••••` + son 4 karakter) ve güncelleme zamanını gösterir — hiçbir zaman değeri.

Görev çalışma alanındaki `env` içinde bir gizliyi `${secret:NAME}` olarak referanslayın. Değer çalışma zamanında yerine konur (eksik gizliler boş bir string'e çözülür ve yalnızca ad uyarısı verilir). Gizli referansları maskelemeye dayanıklıdır — GUI env editöründe birebir gösterilirler — ancak harf harf gizli benzeri değerler (`TOKEN=`, `PASSWORD=`, …) loglarda, yapılandırılmış loglarda, geçmişte ve denetimde `***` olarak maskeleyilir.

#### Karantinaya alınan gizli deposunun kurtarılması

`secrets.json` ayrıştırılamazsa silinmez, karantinaya alınır: dosya orijinalinin yanında `secrets.json.corrupt-<timestamp>` adıyla yeniden adlandırılır. Bu bir okuma işleminin yan etkisidir — kurtarma **bilerek elle yapılır** böylece hiçbir otomatik yeniden yazım veri yok edemez:

1. Eklenti dizininde karantinaya alınan dosyayı bulun: `secrets.json.corrupt-*` (Windows: `%APPDATA%\opencode\agent-steward\`, macOS/Linux: `~/.config/opencode/agent-steward/` veya `$XDG_CONFIG_HOME`).
2. Dosyayı inceleyin: bozukluk genellikle kesilmiş JSON (kesilen yazma) veya elle düzenlemedir. JSON sözdizimini bir metin editöründe düzeltin.
3. Düzeltilmiş dosyayı `secrets.json` olarak geri kopyalayın (`.corrupt-*` kopyasını yedek olarak bırakın) ve `manage_secrets` ile doğrulayın (`action: "list"`).
4. Dosya onarılamıyorsa gizliler `manage_secrets` ile yeniden ayarlanır (`action: "set"`); kaybolan bir `secrets.key` ile şifrelenmiş değerler kurtarılamaz — yeniden girin.
5. Daha nadir bir durumda yeniden adlandırma bile başarısız olursa, yazımlar engellenmeye devam eder (`corruptedStore` ayarlanır) — `.corrupt-*` yolu elle temizlenene kadar; kırık dosyayı siz taşıyın, ardından gizlileri yeniden ayarlayın.

### Denetim günlüğü (Sprint 26)

Her mutasyon — görev oluşturma/güncelleme/silme/çalıştırma, ayarlar, şablonlar, profiller, çalışma alanları, gizliler, içe aktarma, geçmiş temizliği — SQLite'te bir `audit_log` tablosunda, eylem, hedef türü/hedef, aktör (`mcp`/`gui`/`http`), kaynak, kısaltılmış ayrıntılar ve uzak adres ile birlikte kaydedilir. `ts` ve `action` üzerinde indeksler; saklama süresi varsayılan olarak 90 gün / 10 000 kayıt ile otomatik temizlik.

`get_audit_log` aracı (ve **Audit log** GUI paneli) `action`, `target`, `actor`, `since`/`until` ve `limit` filtreleriyle günlüğü okur. Ayrıca RPC `get_audit` ve HTTP `GET /api/audit` olarak da kullanılabilir. Ayrıntılardaki gizli değerler kısaltılır; `${secret:NAME}` referansları birebir korunur.

### Çökme kurtarılması

Çökmeden sonra `running` kalan görevler, bir sonraki eklenti başlatımında `error` olarak işaretlenir, böylece zaman çizelgesi asla yalan söylemez. Yetimleşen matrix klonları başlatmada da temizlenir.

### Ayarlar

Küresel varsayılanlar (zaman aşımı, eşzamanlılık, bildirimler, geçmiş saklama süresi) `settings.json` içinde yaşar ve GUI/RPC katmanından düzenlenebilir. Geçmiş saklama süresi ham çalışma logunu sınırlı tutar: `history.retentionDays` (varsayılan 30) ve `history.maxRecords` (varsayılan 5000); `0` ilgili sınırı devre dışı bırakır. Temizlik eklenti başlatımında günde en fazla bir kez çalışır, `lastCleanupAt` / `lastCleanupDeleted`'i kaydeder ve ayrıca `cleanup_history` RPC'si ile GUI'nin **Clear now** düğmesi olarak da kullanılabilir. `metrics.json` içindeki toplamlar saklama süresinden etkilenmez.

## Ajan arayüzü

Otuz dört araç: `schedule_task`, `list_tasks`, `update_task`, `schedule_advanced`, `update_advanced`, `delete_task`,
`run_task_now`, `pause_task`, `resume_task`, `get_history`, `get_task_logs`, `dry_run`,
`manage_workspaces`, `matrix_control` (results/cancel/cleanup/preview), `get_metrics`,
`get_analytics`, `self_analysis` (health score, anomalies, trends), `manage_settings`,
`manage_local_ai`, `manage_templates`, `manage_profiles`,
`transfer_tasks`, `send_notification`, `report_bug`, `get_dashboard_info`, `cleanup_history`,
`manage_secrets`, `get_audit_log`,
`emit_event`,
`pipeline_validate`, `pipeline_apply`, `pipeline_export`,
`backup_db`, `restore_db` (çevrim içi SQLite anlık görüntüsü, SHA-256 ve mantıksal geri yükleme).

**Yeniden derlemeden sonra yeniden başlatın (QA-PORT-16).** Çalışan bir eklenti süreci, başlangıçta araç kataloğunu ve yüklü `dist/` modüllerini önbelleğe alır. Yeni araçlara veya şema alanlarına güvenmeden önce eklentiyi yeniden başlatın/yenileyin. Bu arada oturum daha eski bir araç setini sunmaya devam edebilir — örneğin, `schedule_task`, `mcpEvent`'i "core profile'e dahil edilmemiş" olarak ele alarak `triggerType: "mcp-event"` değerini reddedebilir; `emit_event`, `schedule_advanced`, `get_analytics` veya `get_metrics` bilinmeyebilir. Bu, taze derlemede eksik bir yetenek değil, süregelen süreç içindeki eski bir durumdadır; yeniden başlattıktan sonra `list_tasks`/`get_dashboard_info` ile doğrulayın.

**Yenilenen bir dist'in tespiti (PL-150).** Bu sınırlama artık makine tarafından okunabilir:
`getPluginDiagnostics()` modül ilk yüklendiğinde `dist/version.js`'nin `mtime`'sini ve boyutunu kaydeder ve her çağrıda bunu diskteki dosya ile karşılaştırır. `get_dashboard_info().plugin` içindeki (ve `get_platform` RPC yükünde bulunan) `distStale: true` alanı, `npm run build` bu süreç başlatıldıktan sonra modülleri değiştirdiği anlamına gelir; dolayısıyla bu oturum boyunca canlı kontroller hâlâ eski kodu çalıştırır. Bir `emit_event`/`dry_run` sonucunu taze bir düzeltmenin doğrulaması olarak kabul etmeden önce OpenCode'yi yeniden başlatın veya yeniden yükleyin; ya da aynı workdir ve veritabanına karşı ayrı bir `node --input-type=module` süreci çalıştırın. `distStale`, `workspaceVersion`/`reason`'den bağımsızdır: eşleşen sürümlere sahip bir checkout hâlâ bellekte eski olabilir.

**Çalışmadan önce kurulum uyarısı (DEEP-3).** `getPluginDiagnostics()` raporladığında
`plugin.reason: "identity-mismatch"` veya `plugin.staleInstallation`, uyarı bir sonraki
görev başlamadan önce gösterilir: `self_analysis`, bir `installationWarning` alanı ve
yüksek öncelikli bir öneri döndürür; `schedule_task`/`run_task_now`, yanıt
`warnings` ve `installationWarning` alanlarında aynı uyarıyı içerir ve GUI paneli uyarıyı
arka uç göstergesinin altında gösterir. Uyarı, ortak saf bir yardımcı
(`src/shared/installation-warning.ts`) içinde mevcut tanımlardan türetilir; `get_platform`
RPC yükü yeni bir RPC yöntemi eklenmeden uzatılır ve başarısız bir tanımlama araması
asla planlamayı engellemez (fail-open). Bir çıkışta gerçek bir sürüm uyuşmazlığı varsa,
düzeltmenin doğrulanması için OpenCode'nin yeniden başlatılması gerekir, böylece o
çıkış yüklenmiş olsun.

**Çalışma dizini vs. harness cwd (PL-146).** `getPluginDiagnostics(workspaceDir?)` görevin `workingDirectory` alanını kabul eder; `schedule_task` ve `run_task_now` bunu geçirir, böylece güncel checkout için oluşturulan bir görev, harness `cwd` başka bir yerde olduğu için artık yabancı bir kurulum gibi görünmez. Tanılar, bir paket manifestini gerçek bir plugin checkout'undan ayırt etmek için `workspaceIsCheckout`'u ortaya çıkarır ve makine-okunabilir `reason` değerleri değişmez. Hiç manifest yoksa, `buildInstallationWarning()` hâlâ fail-open uyarısını korur ancak dizimin bir agent-steward checkout'u olmadığını söyler ve `workingDirectory`'ye işaret eder — artık OpenCode'yi yeniden başlatmayı önermez, bu hiçbir şeyi değiştirmeyecekti. İstisna (QA-HYB-1): yüklenen eklenti kendi checkout'undan geliyorsa (modülünün yanındaki manifest okunabiliyorsa) ve çalışma alanı manifest içermeyen harness ana diziniyse, tanılama fail-open identity-mismatch yerine `staleInstallation: false` / `reason: "no-workspace-manifest"` bildirir — ana dizin "proje seçilmedi" anlamına gelir (`resolveTaskDefaultDirectory()` ile aynı), yabancı bir checkout değildir; checkout dışındaki nötr bir dizin fail-open uyarısını korur.

### Kod Modu kataloğu ve işletim sistemi bağlaması (QA-BRIDGE-1)

Yukarıdaki 34 araç, eklentinin kendi kaydıdır. Ana bilgisayarın Code Mode kataloğu ayrı, ana bilgisayar tarafından kontrol edilen bir köprüdür: yalnızca bir alt kümeyi (belgeleme verilen kurulumda 8 araç: `schedule_task`, `update_task`, `list_tasks`, `run_task_now`, `get_history`, `get_task_logs`, `dry_run`, `get_dashboard_info`) açar. Bu bir köprü politikasıdır, eklenti bir geri adımdır — tüm 34 araç, MCP araçları, CLI ve HTTP RPC üzerinden adıyla çağrılmaya devam eder. Dışa aktarılan `CODE_MODE_BRIDGE_NOTE` sabiti aynı açıklamayı belgeliyor ancak araç açıklamalarına kasıtlı olarak eklenmiyor: 34 açıklamanın tümüne merkezi olarak eklenmesi B-3.1 açıklama bütçelerini ve core profili hash'lerini bozuyordu (QA-D316-25); dolayısıyla "Code Mode kataloğunda yok" ifadesi "araç eksik" anlamına gelmez, "MCP, CLI veya RPC kullan" anlamına gelir. Tam alt küme ana bilgisayara bağlıdır: gözlemlenen bir oturumda kataloğu eklenti araçlarının hiçbiri açarken `node dist/cli.js --help` ve kayıtlı araç listesi hâlâ çalışıyordu.

HTTP panosu (`src/server.ts`, varsayılan olarak 3782 portu) hem OS-bound hem de
non-OS-bound modlarda çalışır: `/api/health`, `/api/tasks`, `/api/history` ve
`/api/analytics?days=7` her ikisinde de yanıt verir. Non-OS-bound `/api/health`, scheduler
`agent-steward by DeadSno`, çözülür mod `polling` ve yerel ana bilgisayar yok bilgisiyle
raporlar; win32 üzerinde `OPENCODE_NATIVE_SCHEDULER=1` ve tam yetenek seti
(`ledger,dlq,budgets,approval,execution-loop`) ile `native-scheduler`, çözülür mod
`native` ve sözleşme sürümü 1.0 raporlar. Eksik yetenek setleri polling'e kapalı olarak
başarısız olur. Aynı anahtar, `dist/core-entry.js` üzerinden çekirdek API düzeyinde de
doğrulandı: `resolveSchedulerMode()`, `detectNativeSchedulerHost()`,
`externalContractDescriptor()` ve `buildExternalContractPlan()` HTTP görünümüne eşittir.

Bir paketli beceri, `scheduled-job-best-practices`, ajan için güvenli varsayılanları
öğretir: en düşük yetki, Quality Gates, zaman aşımı, matris eşzamanlılığı, DAG kuralları ve
oluştur → dry-run → şimdi çalıştır → incele döngüsü. Plugin tarafından otomatik olarak
kayıt edilir, kurulum adımı gerekmez.

`manage_local_ai` aracı, yerel triyaj ayarlarını okur, günceller ve test eder
(`action: "get" | "update" | "test"`); bkz. [LOCAL-AI.md](LOCAL-AI.md).

QA-SUB-1: bir bulut alt ajanı başarısız olduğunda (örneğin `Free usage limit reached`),
plugin bu hatayı yutmaz. `manage_local_ai({action: "test"})` ve `test_local_ai`, şeffaf bir
durum içeren bir `fallback` bloğu döndürür (`verified`, `configured-unreachable` veya
`recommended`), bir sebep, önerilen yerel sağlayıcı (`ollama`,
`http://127.0.0.1:11434`, model
`hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M`) ve açıklayıcı sonraki adımlar. Ajan bu durumu kullanıcıya
göstermelidir; görevi sessizce bırakmaz. Yerel ajanın değiştirilmesi açık bir eylemdir; plugin
çalıştırıcının onayı olmadan hiçbir işi Ollama'ya yönlendirmez.

## Yazar geri bildirimi (hata raporları)

`report_bug`, yapılandırılmış bir rapor gönderir plugin yazarına **yalnızca yazılabilir**
bir alıcı üzerinden (GitHub Issue açan bir Cloudflare Worker, `DeadSno/agent-steward`). npm
paketinde **hiçbir token yoktur**: ince ayarlı PAT (`issues: write` yalnızca) alıcının
sırlarında tutulur. Dağıtım için [infra/feedback-worker/README.md](../infra/feedback-worker/README.md)
bakın.

Argümanlar: `description` (zorunlu), `destination: "author" | "local" | "both"`
(varsayılan `author`), `dryRun` (önizleme yalnızca, ağ yok), `includeLogs` (varsayılan
**false**), `includeAnalytics` (varsayılan true), `contactEmail`, `taskName`, `channel`.

Yüklenmede gönderilenler (`schemaVersion: 1`): plugin/OS/Node sürümleri, dil, etkin profil,
isteğe bağlı görev adı, açıklama ve — açıkça izni verilmişse — kısaltılmış loglar ve
toplam metrikler. Varsayılan olarak **gönderilmeyenler**: loglar, e-postalar, ham ortam
değişkenleri. İstemci tarafında kısaltma `sk-`/`ghp_`/`xox*`/bot tokenlarını, `manage_secrets`
ile depolanan tüm değerleri, ana dizini (`~` ile değiştirilir) ve e-posta adreslerini
(`[EMAIL]` ile değiştirilir) kaldırır. `contactEmail`, yalnızca kullanıcı açıkça verdiğinde
dahildir.

Gizlilik kontrolleri: `feedback.enabled` varsayılan olarak **false**; `includeLogs` varsayılan
olarak **false**; uç nokta HTTPS olmalıdır (yalnızca localhost için HTTP) ve kaydedilirken
doğrulanır. Göndermeden önce tam yüklemeyi incelemek için `report_bug` ile
`dryRun: true` kullanın — plugin `schemaVersion`, `reportId`, OS, dil, profil, açıklama,
iletişim e-postası, loglar ve metrikleri gösterir (F-3.1). Arayüzde ayrı bir
**Author feedback** ayar bölümü vardır. Mesajlar ru/en/zh'ye yerelleştirilmiştir.

Teslimat fail-open'dır (F-1.6): alıcı kullanılamazsa, rapor yerel `feedback_outbox` tablosuna
kaydedilir ve plugin başlatıldığında yeniden denetlenir (maksimum 5 deneme); görev
çalıştırmasını hiçbir zaman engellemez. Açıklamanın bir hash'i, 5 dakikalık bir pencere ve
saatlik bir sınır (varsayılan 6) spam'ı önler; `feedback_spam`'da yalnızca hash'ler, rapor
metni asla saklanmaz.

## Yerel asistan (triyaj)

İsteğe bağlı çevrimdışı bir model, başarısız ve kısmi çalıştırmaları sınıflandırır
(kategori, şiddet, güven, sebep). Model hiçbir bildirim bastırmaz: bunu yalnızca
`action: "skip"` içeren eşleşen bir kurallar-mühürü kuralı yapabilir. İsteğe bağlıdır ve
fail-open'dır: model yoksa kurallar motoru veya doğrudan teslimat devreye girer ve
bildirimler kullanılamaz bir model tarafından asla engellenmez.
Çalıştırma durumunu, yeniden denemeleri, Quality Gates'i, DAG bağımlılıklarını veya
geçmişi hiçbir zaman değiştirmez.

- `mode`: `off` (varsayılan), `rules`, `llm` veya `auto` (model, sonra kurallar).
- `fallback`: `rules` (varsayılan) veya model başarısız olduğunda veya emin olmadığında `notify`.
  Eski değer `skip`, `notify` için bir alias olarak kabul edilir.
- `confidenceThreshold`: minimum model güveni (0..1).
- `rules` atlanırsa yerleşik kurallar kullanılır; `rules: []` onları devre dışı bırakır; özel
  bir dizi yerleşik kümeyi değiştirir.
- Yerleşik kurallar hataları, durumu, maliyeti ve görev adını
  (deploy/release/backup/migration) kapsar; hepsi yalnızca bildirime izin verir. Örnekler
  [LOCAL-AI.md](LOCAL-AI.md) içinde.
- GUI, renkli bir bağlantı durumu gösterir (kontrol ediliyor değil / kontrol ediliyor /
  bağlı / bağlantı yok) ve mod, URL veya model değiştiğinde sıfırlar.
- `llm`/`auto` modlarında triyaj asenkron çalışır: bildirim hemen iletilir ve ayrı bir
  işçi kararı denetim kaydına yazar. Yalnızca `rules` modu teslimat öncesi triyaj yapar,
  çünkü yalnızca kurallar bastırabilir.
- `notifications.embedding`, kesin eşleşme dedup'ünün üzerine anlamsal dedup ekler:
  mesajlar SQLite'da saklanan normalize edilmiş bag-of-words vektörlerine dönüştürülür,
  pencereyle kosinüs benzerliğiyle karşılaştırılır ve `threshold` (varsayılan 0.85)
  üzerindeki değerler bastırılır. Önemli durumlar asla bastırılmaz. Yeni bağımlılıklar
  ve harici bir gömme modeli gerekmez. CJK metni (Çince, Japonca, Korece) üst üste
  binen bigramlara ayrıştırılır; boşluk içermeyen mesajlar sıfırdan farklı vektörler
  üretir ve dedup'a katılır.
- `notifications.summary`, Telegram ve bildirimler için en fazla üç kısa satır
  oluşturur. Model kesin JSON `{"lines": [...]}` döndürür; herhangi bir hata
  deterministik kısaltmaya (durum, hata, çalışma süresi/tokener/maliyet) düşer ve
  teslimat en fazla `summary.timeoutMs` (varsayılan 8 s) bekler.
- Gölge mod, bildirimleri bastırmadan kararları kalıcı denetim günlüğüne

Kurulum, RAM'e göre model katmanları, `npm run bench:local` benchmark'ı, gölge akışı ve sorun giderme (şu da dahil olmak üzere `OLLAMA_CONTEXT_LENGTH`) [LOCAL-AI.md](LOCAL-AI.md) dosyasında belgelenmiştir.

## Platform desteği

| Yetenek | Windows | Linux | macOS |
| --- | --- | --- | --- |
| Cron zamanlaması | Task Scheduler | crontab | launchd |
| Yedek | — | — | crontab |
| Zaman aşımı ve kilitleme | PowerShell sarıcı | bash sarıcı | bash sarıcı |
| Dosya tetikleyicileri | chokidar | chokidar | chokidar |
| Geçmiş, metrikler, pano | evet | evet | evet |
| Agent araçları ve beceri | evet | evet | evet |
| Oturum açılmamış kullanıcı olmadan çalışır | isteğe bağlı (`runWhenLoggedOff`) | her zaman (crontab) | hayır (kullanıcıya özel agent) |

### Runner arka uçları (seçmeli)

Task çalıştırması küçük bir `Runner` arayüzünden geçer (`name`, `available`,
`buildCommand`, `execute`). Varsayılan `resolveRunner()` **yerel**
çalıştırıcıyı döndürür: Docker veya SSH ikiliği gerekmez ve mevcut kurulumlar
değişmeden çalışmaya devam eder. Docker (`docker run --rm ...`) ve SSH
(`ssh -o BatchMode=yes ...`) yapılandırmayla seçilen, seçmeli arka uçlardır;
konak işletim sistemi tarafından değil. Bunlar yalnızca çözümlenme/kur
çalıştırma sırasında deterministik bir komut üretir; CLI yalnızca açıkça
`execute` çağrıldığında çalıştırılır. Eksik bir ikili veya açıkça opt-out
durumunda fabrika `local`'a açık şekilde hata verir. Aynı spesifikasyon her
zaman aynı komutu ve sonucu üretir (saat veya rastgelelik yok), bu nedenle
sonuçlar bayt-sabit (byte-stable)dir. Yeni araç veya RPC yöntemi eklenmez.

QW-12 sertleştirme: SSH hedefleri (host ve kullanıcı) `-` ile başlamaz, böylece hedef `-oProxyCommand=...` gibi bir seçenek olarak `ssh` tarafından ayrıştırılamaz. Docker için `--workdir` yalnızca bir konteyner yoludır — deposu bağlamak için `volumes` geçin (örneğin `/repo:/repo:ro`). Değerler gizliyse `env` yerine `envFile` (Docker tarafından okunabilen bir `KEY=VALUE` dosyası, tercihen mod `0600`) geçin: eski `--env K=V` biçimi bunları `argv` ve `docker inspect` içine sızdırır. `env` ve `envFile` birbirinden bağımsızdır.

## Sınırlar ve hedef dışı konular

- **`triggerType: "once"` olmadan tek seferlik planlama yok.** Tek seferlik çalıştırma
  `runAt`/`delaySeconds` üzerinden mümkündür; anında çalıştırmada `run_task_now` kullanın.
- **Gömülü `session` modlarını aşan oturum sürekliliği yok.** `new`, `reuse` ve `last`
  yaygın durumları kapsar; mesaj başına oturum çatallandırma/şablonlama desteklenmez.
- **Sandbox yok.** Hook'lar, Quality Gates ve prompt'lar sizin kullanıcı yetkilerinizle
  çalışır.
- **Panelde kimlik doğrulama yok.** Tasarım gereği yalnızca localhost.
- **Sırlar AES-256-GCM ile durur halinde şifrelenmiştir** `<PLUGIN_DIR>/secrets.json`
  içinde (Sırlar bölümüne bakın). Anahtar `secrets.key` içinde bulunur; onu kaybetmek
  saklanan değerlerin kurtarılamaz olmasına yol açar. Daha yüksek hassasiyetli değerler
  için ortam değişkenleri veya harici bir sır yöneticisi tercih edin.
- **`allowedTools` / `deniedTools` ajan sürecini, tüm işi kısıtlamaz.** Hook'lar, Quality
  Gates ve sarf script'leri sizin kullanıcı yetkilerinizle çalışmaya devam eder ve görev
  kapsamındaki reddi zayıflatabilecek proje düzeyinde veya sistem düzeyinde bir
  `opencode.jsonc` kullanılabilir. ARCHITECTURE.md'deki yetki uygulama sınırlamalarına
  bakın.
- **Matrix klonları ayrı görevlerdir.** Görev listesinde (ana görevin altında gruplandırılmış
  olarak) görünürler ve diğer tüm çalıştırmalar gibi küresel eşzamanlılık slotlarını
  tüketirler.

## Yerel modeller ve day-gate

Planlayıcı, arka plan ve tetiklenen görevleri yalnızca yerel Ollama modellerinde çalıştırabilir;
bulut modelleri etkileşimli kullanım ve başarısız bir quality gate sonrası tırmanma için
ayrılır. Bu, `model` alanı üzerinden görev başına yapılandırılır ve plugin profili tarafından
uygulanır (`manage_*` araçları için `AGENT_STEWARD_TOOL_PROFILE=admin`; RPC eşdeğeri
`get_settings`/`save_settings`/`get_templates`/`save_template` üzerinden).

### Varsayılan yerel-model rolleri

| Модель | Квант | Роль |
|---|---|---|
| `qwen3-light:latest` | Q8_0 | дедуп / лёгкая классификация (пресет с `num_ctx 2048`, тот же blob, что 1.7B Q8_0) |
| `hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0` | Q8_0 | дедуп / лёгкая классификация |
| `hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M` | Q4_K_M | triage (`manage_local_ai`), candidate for small code edits |
| `mimo-v2.6:9b` | Q4_K_M (5.8 GB) | фоновые правки кода (day-gate) |

`gpt-oss-20b` varsayılan olarak **kurulu değildir ve yüklenmez.** Kullanıcı makineden uzakken
yalnızca `--n-cpu-moe` ile manuel başlatma için llama.cpp/LM Studio kullanın.
`docs/LOCAL-MODELS.md`'ye bakın.

### OpenAI uyumlu Ollama sağlayıcısı (`opencode.jsonc`)

```jsonc
"provider": {
  "ollama": {
    "npm": "@ai-sdk/openai-compatible",
    "name": "Ollama (local)",
    "options": { "baseURL": "http://localhost:11434/v1" },
    "models": {
      "mimo-v2.6:9b": { "name": "MiMo-V2.6-Distill-Qwen-9B Q4_K_M (local code edits)" },
      "hf.co/Qwen/Qwen3-4B-GGUF:Q4_K_M": { "name": "Qwen3-4B Q4_K_M (triage/code)" },
      "hf.co/Qwen/Qwen3-1.7B-GGUF:Q8_0": { "name": "Qwen3-1.7B Q8_0 (dedup/classification)" },
      "qwen3-light:latest": { "name": "qwen3-light (dedup preset, Q8_0)" }
    }
  }
}
```

### Günlük kapı döngüsü

`npm run test:daygate` = `test:validation && test:workflows && test:workspaces && test:guards`
(~8.6 s, 180 sn bütçenin çok altında). Arka planda tam `npm test` hiç çalıştırılmaz.

| İsim | Tetikleyici | Model | qualityGate | Zincir |
|---|---|---|---|---|
| `day-gate` | `git`, `gitPollSeconds=60`, `gitPaths=["src/**","locales/**","skills/**"]`, `gitIgnore=["**/*.md"]` | `ollama/mimo-v2.6:9b` | `npm run build && npm run test:daygate` | `nextTaskOnError=day-gate-escalate`, `timeoutSeconds=600`, `retryCount=0` |
| `day-gate-escalate` | `once` (uyuyan yer tutucu; yalnızca zincir üzerinden çalışır) | `opencode/big-pickle` | `npm run build && npm run test:daygate` | `allowedTools=["read","edit","glob","grep"]`, tanı tanımlama `get_task_logs` üzerinden |

Ayarlar: `maxConcurrent=2`, yerel bildirimler etkin, sessiz saatler kapalı. Bu eklama sürümünde triyaj yedek yalnızca `rules\|notify\|skip` — bulut bir model triyaj yedeği olarak ayarlanamaz; bulut yalnızca tırmanma görevi tarafından kullanılır.

Arka plan için OS planlayıcı kullanılmaz: `schedule_task`, git görevleri için pasif ONCE 2099 yer tutucu oluşturur (`nextRun=null`); git izleyicisi OpenCode açıkken eklamın içinde çalışır veya görevler `run_task_now` ile başlatılır.

### A/B deneyi: rolleri kapı belirler, benchmarklar değil

Beş gerçek backlog görevi eşli olarak çalıştırıldı (4B vs 9B, aynı prompt ve qualityGate, sıralı, `maxConcurrent=1`). Sonuç: **4B 2/5 (40%), 9B 2/5 (40%)** — ikisi de %80 eşiğine ulaşamadı. 9B dokümanlarda belirgin şekilde daha hızlıydı (ANNOUNCEMENTS'ta 42 s vs 420 sn timeout, README'de 298 s vs hata), 4B küçük SECURITY.md düzeltmesini kazandı (161 s vs hata), ikisi de i18n ve `src/index.ts` görevlerinde başarısız oldu (4B yerel dizinleri yok etti / TS sözdizimini bozdu, 9B geçersiz araç çağrısı JSON'u üretti / derlemeyi geçemedi).

Üç altyapı nedeni bulundu ve düzeltildi: (1) OpenCode V2, miras `provider`/`npm`/`options` bloğunu yoksaylar ve `providers` + `package: aisdk:@ai-sdk/openai-compatible` + `settings` gerektirir; Ollama keşif eklaması kapatılmalıdır; (2) `num_ctx 8192`, OpenCode'nin ~10.7k jetonluk sistem promptundan küçük olduğu için llama-server 1 ile çıktı — %100 GPU'da 16384'e çıkarıldı; (3) küresel `model` ve `agents.build/plan` hâlâ 4B'ye bağlıydı, dolayısıyla yardımcı çağrılar 9B ile 8 GB VRAM için yarıştı. PL-134 boşta bekleyen gözcüsü CPU süresini de sayar, GPU çıkarımında CPU boşta kalır; `AGENT_STEWARD_COMPLETION_IDLE_SEC=600` / `AGENT_STEWARD_PROGRESS_STALL_SEC=600` ortam değişkenleri ayarlandı ve OpenCode yeniden başlatmasından sonra uygulanır.

"Geçme oranı ≥%80 ve süre kabul edilebilirse sınıf 4B'de kalır, aksi halde 9B'ye geçer" kuralına göre: hiçbir sınıf 4B'ye hak kazanmıyor, ancak 9B de güvenilir değil — her yerel düzenleme kapıdan geçirilmeli ve başarısızlıkta tırmanmalıdır. Roller değişmedi: triyaj = 4B, arka plan düzenlemeleri = 9B. Tam sonuçlar, süreler ve jetonlar: `docs/LOCAL-MODELS.md`.

## Belgeleme sitesi (GitHub Pages)

`npm run docs:build` (alias: `node scripts/build-site.mjs`) bağımsız bağımlılık veya Jekyll olmadan `docs/` ağacını ve kök `README*.md` dosyalarını statik bir `site/` dizinine render eder. Üreteç, her kaynak ve yerelleme için tek bir sayfa üretir; her sayfada benzersiz bir `<title>` ve `<meta name="description">`, kanonik URL, Open Graph/Twitter kartları, mevcut ru/zh çiftleri için `hreflang` alternatifleri, JSON-LD (ana sayfada `SoftwareSourceCode`, tek komut kurulum sayfasında `SoftwareApplication`) bulunur; ayrıca `sitemap.xml`, `robots.txt` ve `llms.txt` üretilir. Yerel Markdown bağlantıları derleme sırasında çözülür ve doğrulanır: eksik bir dosyaya giden bağlantı derlemeyi başarısız yapar. İngilizce birincil kaynaktır; ru/zh sayfaları yalnızca yerelleştirilmiş kardeş bir dosya varken yayımlanır, böylece site hiçbir içeriği tekrarlamaz.

`SITE_BASE`, varsayılan `https://deadsno.github.io/agent-steward/` adresini devre dışı bırakır (kendi alan adınız için). `SITE_CNAME`, özel alan adını `site/CNAME` dosyasına yazar ve gitignore'lu `deploy-verification/` dizinindeki dosyalar Google Search Console, Yandex Webmaster ve IndexNow doğrulaması için site köküne kopyalanır. `site/` üretilmiş çıktıdır ve commit edilmez.

Çalışma kitabı:

1. Kaynağı doğrulayın ve siteyi yerel olarak oluşturun:

   ```sh
   npm run build
   node test-docs.mjs        # docs/meta-gate: parity, counters, ROADMAP rules, SEO gates
   npm run docs:build        # writes site/ and checks local links
   ```

2. `.github/workflows/pages.yml` `site/` dizinini derler ve `actions/upload-pages-artifact` + `actions/deploy-pages` üzerinden yayımlar. Depo ayarlarından **Settings → Pages → Build and deployment** sayfasını açın ve **Source: GitHub Actions** değerini seçin. "Deploy from a branch" modunu `main` + `/docs` ile kullanmayın: bu mod yalnızca `/` veya `/docs` desteklerken üretilen site `site/` altında bulunur. Pages'i etkinleştirmek, ajan tarafından otomatikleştirilemeyen depo tarafında bir işlemdir.
3. İlk başarılı workflow çalıştırmadan sonra `https://<owner>.github.io/<repo>/` adresini ve çevrilmiş giriş sayfalarını doğrulayın. `main` ve `dev` itişleri siteyi otomatik olarak yeniden derler (`dev` itişleri aynı adrese önizleme yayınlar). `/`, `sitemap.xml`, `robots.txt` ve `llms.txt` için duman testi `verify` görevi yapar; atlamamak için depo değişkenini `SITE_SMOKE=false` olarak ayarlayın.
4. Özel alan adı için depo değişkenlerini `SITE_CNAME` (çıplak ana bilgisayar adı) ve `SITE_BASE` (alan adının `https://` adresi) olarak ayarlayın, DNS kayıtlarını ekleyin ve **Settings → Pages → Custom domain → Enforce HTTPS** seçeneğini etkinleştirin. Workflow bu iki değişkeni üreteciye geçirir; alan adı değiştiğinde kod değişikliği gerekmez.
5. GSC/Yandex/IndexNow doğrulama dosyalarını `deploy-verification/` dizinine (gitignored) yerleştirin — üreteç bunları site köküne kopyalar. Ardından `sitemap.xml` dosyasını Google Search Console ve Yandex Webmaster'a gönderin ve yeniden indeksleme talebi oluşturun.
