# OpenCode Sürüm Uyumluluğu

Translations: [English](COMPATIBILITY.md) · [Русский](COMPATIBILITY.ru.md) · [中文](COMPATIBILITY.zh.md) · [Türkçe](COMPATIBILITY.tr.md).

OpenCode sürümleri hedefleyen paket için tek bir sözleşme. README, CI ve testlerin doğruluk kaynağı: burada ve kodda sayılar uyuşmazsa — buradaki sayıları düzeltin ve diğerlerini senkronize edin.

## Sürüm Matrisi

| Satır | Minimum | Doğrulandı | Durum | Giriş noktası |
|---|---|---|---|---|
| **V1** (`1.x`) | `1.18.29` | `1.19.6` (`1.19.x` dalında en son; `1.19.5` geliştirme bağımlılıklarında sabitlenmiştir) | `1.5.6`'den beri destekleniyor | yapılandırmadaki `plugin`, SDK `@opencode-ai/plugin` |
| **V2** (`2.x`) | `2.2.7` | `2.2.7` ve `2.3.0` (CI işi `compat-v2`) | `1.0.0`'den beri destekleniyor | yapılandırmadaki `plugins`, SDK `@opencode/plugin` |

## V1 / V2 Yüzey Matrisi

| Yetenek | V1 (`>=1.18.29`) | V2 (`>=2.2.7`) | Yorum |
|---|---|---|---|
| 34 ajan aracı | evet, `tool()`; `options.codemode` olmadan | evet, `ctx.tool.transform`; `options: { codemode: true }` | adlar, şemalar ve işleyiciler eşleşiyor |
| Runner Code Mode kataloğu | 34 aracın 8'i | 34 aracın 8'i | bir köprü/runner sınırlaması, kayıt defteri sınırlaması değil: diğer 26'ı MCP, CLI ve HTTP RPC üzerinden adıyla çağrılıyor (QA-D316-19) |
| Kancalar (araç / oturum / olay / yapılandırma) | evet, `Hooks` içinde anahtarlı stringler | evet, tip alanları `ctx.*` | API var, ancak eklenti **bu API'yi kullanmıyor** — aşağıya bakın |
| TUI paneli "Scheduler" | evet, `src/tui-v1.tsx`; `/scheduler` rotası + yan panel anlık görüntüsü | evet, `src/tui.tsx`; reaktif mağaza | **her iki satır**, tek modül `./tui` |
| GUI paneli | **hayır** | evet | `@opencode/plugin/gui` alt yolu V1'de yok |
| RPC metodları (`get_platform` ve diğerleri) | **hayır** | evet | `@opencode/plugin/rpc` alt yolu V1'de yok |
| HTTP panosu | evet | evet | eklenti API'sine bağlı değil |
| DAG, matris, kapılar, geçmiş, bildirimler | evet | evet | ortak çekirdek |
| SQLite durumu | evet | evet | `<PLUGIN_DIR>/scheduler.db` |
| Yapılandırma anahtarı | `plugin` | `plugins` | satırınızın anahtarı; "Satıra göre yapılandırma" bölümüne bakın |

**Açıkça:** GUI ve RPC yalnızca V2'dir. TUI her iki satırda da vardır: `package.json` `exports["./tui"] = "./src/tui.tsx"` değerini bildirir (OpenCode dokümantasyonundaki eklenti paketleri için), ve modül `{ ...v2Tui, tui: tuiV1 }` değerini döndürür: V2 `setup`'u okur, V1 `tui`'yi okur. Paket V1'de GUI/RPC'i vaat etmez ve TUI panelini bir yer tutucuyla değiştirmez.

**Satıra göre yapılandırma.** Anahtar eklentiyi değil OpenCode yükleyicisini seçer: paket hem `plugin` hem de `plugins` alanlarını okumaz, bu yüzden dış alan kodunu bozamaz. V1, `opencode.jsonc` içindeki `plugin` anahtarıyla bağlanır; V2, `plugins` anahtarı veya `opencode plugin add agent-steward` komutuyla bağlanır. Her iki anahtar da aynı anda gerekmez. Her iki satır için örnekler README'de (en/ru/zh).

**V1'de TUI.** `src/tui-v1.tsx`, `TuiPluginModule`'ı uygular ve V2 ile aynı veride yaşar: `getJobsView`, `groupJobsForDisplay`, `statusIcon`, `formatJobLog`. V1 TUI yetenekleri:

- `/scheduler` rotası — tam görev listesi, seçim ve çalıştır / duraklat / devam / günlük işlemleri; her güncellemeden sonra rota yeniden kaydedilir, böylece veri taze kalır;
- `sidebar_content` yuvası — kayıt anındaki listenin anlık görüntüsü: V1 API'si yuvaya abonelikten çıkma fonksiyonu döndürmediği için yeniden çizilemez;
- palet komutları — işlemler, paneli açma, yenileme, listede gezinme (`Ctrl+Shift+J`, `Ctrl+Shift+↑/↓`, `Ctrl+Shift+Enter`);
- seçili görev `api.kv` içinde saklanır (`opencode-windows-scheduler.selected`);
- 5 saniyelik zamanlayıcı ve abonelikten çıkma işlemleri `api.lifecycle.onDispose` içinde kaldırılır.

Yuva sınırlaması bir geri dönüşüm değil, V1 API'sinin bir özelliğidir; V2'de panel `ctx.storage` reaktif mağazası üzerinden güncellenir.

**Kancalar kasıtlı olarak kullanılmıyor.** Eklenti V2'de `ctx.tool.hook`, `ctx.permission.hook` ve `ctx.event.subscribe`'ye abone olmaz; V1'de de `Hooks.tool.execute.before/after`, `Hooks.event` ve `Hooks.permission.ask`'e abone olmaz:

- denetim — `createToolSpecs` içindeki her araç için `withAudit` sarmalayıcı, böylece günlük kuralları her iki satırda da aynıdır ve kancalar API'sine bağlı değildir;
- izinler — arka plan çalışma ortamında `src/core/permissions.ts`'den `resolvePermissions`/`buildOpencodeConfig`, çağrıları kesintiye uğratmak yerine;
- olaylar — `createRuntime` içinde yükseltilen `emit_event` aracı, dosya izleyicisi ve git tetikleyici.

D3 için sonuç: V1 adaptörü kancalara ihtiyaç duymaz — ortak işleyiciler ve `createRuntime` yeterlidir. `test-docs`, ortak kodun bu bölümü güncellenmeden V2'ye özgü alanlara atıfta bulunmamasını sağlar.

**Birleşik kapatma.** Her iki satır da tek bir `createShutdownHandler(runtime, registrations)` kullanır: `shutdownGate.begin()` → kayıtları bırakma → `runtime.dispose()` → paneli kapatma → aktif yerel süreçte çalışan işlemleri bekleme → `closeDb()`. V2 bu temizlemeyi `setup(ctx)`'den sağlar, V1 `server()`'den (З3.1); sıralama ve `15_000` ms zaman aşımı ortaktır.

**Çift dışa aktarma.** `src/index.ts` içinde:

- `const v2Plugin = Plugin.define({ id, setup

**V1'deki Araçlar.** `createV1Tools(runtime)` tüm 34 spesifikasyonu döndürür.
`args`, V1'in `tool()`'u gerektirdiği bir `z.ZodRawShape`'tır (`z.object(...).shape`);
şemalar kök `zod@4.6.7` ile birleştirilirken, V1 SDK'sından alınan bir `zod@4.1.8`
kopyası bunları doğrular — büyük sürüm uyumluluğu `test-dual-entry.mjs`'te kontrol edilir.
V1'in `tool()`'unda `options` parametresi yoktur, bu yüzden `codemode: true` V1'e geçirilmez:
araçlar normal şekilde çağrılır, kod modu üzerinden değil. Bu davranışı etkilemez —
işleyiciler, denetim ve sonuçlar paylaşılır; tek fark, ajanın araçları nasıl çağırdığıdır.

## Uyumluluk nasıl doğrulanır

| Kontrol | Ne kapsar |
|---|---|
| `test-dual-entry.mjs` | varsayılan dışa aktarımın şekli (`id`, `setup`, `server`), `createV1Hooks` → `tool` + `dispose`, 34 araç, V2 kayıt defteri `createToolHandlers` ile eşleşme, çapraz sürüm zod |
| `test-v1-integration.mjs` | gerçek V1 yolu: `server({ directory })`, izole `OPENCODE_SCHEDULER_HOME` ve dashboard portu, üç salt-okunur araç, tekrarlanan `dispose` |
| `test-docs.mjs` | dokümantasyonda ve kodda sözleşme: `exports["./tui"]`, `sidebar_content`, `plugin`/`plugins` anahtarları, durum değişmezleri |
| `test-surface-contract.mjs` | tek yüzey koruması: 34 araç ve 63 RPC (ad sayaç + SHA-256), `SCHEMA_VERSION`, `package.json` içindeki dış sözleşme ve Node/OpenCode V1/V2/MCP sürümleri, bu dosya ve CI; OpenCode/MCP alt yol içe aktarmalarının allowlist'i |
| CI `compat-v1` / `compat-v2` | ayrı görevler: V1 SDK `1.19.x` ve V2 SDK `2.3.0` (`2.2.7` üzerine kurulur); üç-OS matrisini engellemezler |

OpenCode CLI üzerinden tam yükleme bir model ve çalışan kimlik bilgileri gerektirdiği için CI'de çalıştırılmaz: `run` üretim anahtarlarıyla manuel bir kontrol olarak kalır. Giriş noktası seviyesi ve gerçek `server()` otomatik olarak kanıtlanır, SQLite, kurtarma ve araç kaydı dahil.

## Koşucu kullanılabilirliği

Açıkça belirtilen bir `docker` veya `ssh`, bir ipucu değil, izolasyon talebidir. ST-118.1/ST-118.2 sonrasında bu tür bir taşıma fail-closed çalışır: eksik bir `image` (docker), `host` (ssh) veya `docker`/`ssh` ikili, `RunnerUnavailableError` (`code: "RUNNER_UNAVAILABLE"`) hatası yükseltir; görev sıfırdan farklı bir kodla biter ve **komutunu çalıştırmaz**. Sessiz yerel düşüşe geçiş kabul edilemez. Tek açık yerel opt-out `runner.optOut: true`'dir; `runner` alanı ayarlanmamışsa önceki örtük yerel yapı korunur. Docker/SSH erişilebilirliği makineye bağlıdır ve paket uyumluluk matrisinin bir parçası değildir — hedef makinede kontrol edin. GUI ipuçları `src/shared/runner-form.ts` içinde yer alır ve aynı sözleşmeyi yansıtır.

## Sürümler sabitlendiğinde

| Ne | Nerede | Değer |
|---|---|---|
| V2, derleme ve çalışma zamanı | `dependencies["@opencode/plugin"]` | `^2.2.7` |
| V2, araç şemaları | `dependencies["@opencode/schema"]` | `^2.2.7` |
| V1, adaptör tipleri | `devDependencies["@opencode-ai/plugin"]` | `1.19.5` (sabitlenmiş) |

`peerDependencies` bilinçli olarak bildirilmez: eklenti API'sı paketin çalışma zamanı bağımlılığı değildir — OpenCode tarafından sağlanır. `devDependencies` içindeki V1 sabitlemesi, adaptörün "yaklaşık benzer" bir sürümün değil, gerçek V1 sürümünün tiplerine karşı derlenmesi için gereklidir. Bu üç değerden herhangi birini tabluyu güncellemek olmadan değiştirmek `test-docs`'u bozar.

## Neden minimum V1 1.18.29

Tek pakette çift uyumluluk, `{ ...Plugin.define({ id, setup }), async server() {...} }` nesnesiyle sağlanır: V2 `setup()` çağırır, V1 ise `server()` çağırır. Bu yaklaşım OpenCode `1.18.29` sürümünde ortaya çıkmıştır. Öncesinde V1 yalnızca `server()` yapabildiği için, V2 yalnızca `setup()` yapabildiği için tek bir varsayılan dışa aktarma her iki hattı da besleyemezdi. Daha eski sürümler ayrı bir eski giriş noktasına ihtiyaç duyar; `1.5.6` böyle bir giriş noktasına sahip değildir.

npm kayıt defteriyle doğrulandı: `1.18.29` sürümü yayımlanmış, en son V1 `1.19.6` (24.11.2026 tarihinde `npm view @opencode-ai/plugin versions` ile kontrol edildi).

## Neden minimum V2 2.2.7

`@opencode/plugin` yayımlanmış tiplerine göre doğrulandı (`2.x` hattının 47 sürümü):

| API | Introduced | Comment |
|---|---|---|
| `Plugin.define({ id, setup })` | `2.0.0` | plugin core |
| `ctx.tool.transform(editor => ...)` | `2.0.0` | tool registration |
| `ctx.*` domains (`location`, `storage`, `event`, `tool`, `session`, `permission`, `agent`, `shell`, `skill`, `command`, `mcp`, `worktree`, `rpc`) | `2.0.0` | the set is the same as in `2.2.7` |
| subpath `./gui` | `2.2.0` | absent in `2.1.4` still (`404`) |
| subpath `./tui`, `./rpc` (via `./*`) | `2.0.0` | |

Minimum is set to **2.2.7**, not `2.0.0`, deliberately:

1. GUI is part of the package surface (`exports` contains `./gui-experimental`), and the subpath `/gui` appeared only in `2.2.0`.
2. The package is built against the types of `2.2.7` and declares the dependency `^2.2.7`. Older versions are not checked, and therefore not supported — we cannot promise them.
3. Between `2.2.7` and `2.3.0` the `Plugin.define` and `ctx.tool.transform` contracts did not change, so `2.3.0` passes as a verification version.

The core (tools, hooks, SQLite, scheduler) technically works on `2.0.0` as well, but the GUI part will not load there. Supporting `2.0.0–2.1.x` is a separate decision; `1.5.6` does not have it.

## Minimum Node.js version

The supported minimum is **Node.js 26.4.0**, fixed in `engines.node: ">=26.4.0"`. This is a deliberate threshold, not an LTS line: the package intentionally requires 26.4.0 and does not promise operation on older Node.js branches.

The hard blocker is `@opentui/core@0.9.0`, which has `engines.node >=26.4.0` (the plugin's TUI stack). The other dependencies do not require this threshold: `chokidar@6` requires only `>=22.22`, and `node:sqlite` — `>=22.5`. So it is precisely TUI, not SQLite or the file watcher, that sets the lower bound.

Lowering the floor to the LTS line without replacing the TUI stack (`@opentui/core`) is impossible, so such a lowering is **not planned** — an attempt to pin `>=22.22.0` already led to `EBADENGINE`. CI checks exactly 26.4.0 and installs dependencies via `npm ci --engine-strict`, so a mismatch between `engines.node` and the actual dependency boundary immediately breaks the build.

## V1 Contract

Everything below is from `@opencode-ai/plugin@1.19.5` (the version pinned in `devDependencies`; the last published V1 is `1.19.6`).

**Package exports:** `.`, `./tool`, `./tui`, `./v2/*`. Subpaths `/gui` and `/rpc` are absent — the GUI panel and RPC methods are unavailable in V1.

**Module type:**

```ts
type PluginInput = {
  client; project; directory; worktree; serverUrl; $
  experimental_workspace: { register(type, adapter): void }
}
type Plugin = (input: PluginInput, options?: Record<string, unknown>) => Promise<Hooks>
type PluginModule = { id?: string; server: Plugin; tui?: never }
```

**Hooks (`Hooks`):** `dispose`, `event`, `config`, `tool` (tool map),
`tool.execute.before`, `tool.execute.after`, `permission.ask`, `chat.message`,
`chat.params`, `chat.headers`, `command.execute.before`, `shell.env`, `auth`,
`provider`, plus the `experimental.*` group.

**Araçlar:** `tool({ description, args, execute })`, burada `args`, bir Zod nesnesinin ham yapısıdır. `@opencode-ai/plugin@1.19.5`, `zod@4.1.8`'e bağlıdır, ancak paket `zod@^4.6.7`'ye bağlıdır: ana sürüm eşleşir, bu yüzden V1 için zod'un ayrı bir kopyasına ihtiyaç yoktur. `execute`, `(args, context)` alır ve ya `string` ya da `{ title, output, metadata, attachments }` döndürür.

**TUI:** ayrı bir alt yol `@opencode-ai/plugin/tui`; TUI modülü `setup(ctx)` üzerinden değil, TUI-API V1 (`api.slots`, `api.route`, `api.kv`, `api.command`) üzerinden kaydedilir. `1.5.6`'da bu `src/tui-v1.tsx`'tir ve V2 modülünün aynı `exports["./tui"]` üzerinden sunulduğu yerden servis edilir.

## V1'nin eksikleri

| Capability | Reason |
|---|---|
| GUI panel | `@opencode-ai/plugin/gui` alt yolu yok |
| RPC methods | `@opencode-ai/plugin/rpc` alt yolu yok |
| `ctx.storage` | V1 bağlamı depolama sağlamaz; durum paketin SQLite'sinde yaşıyor |
| Typed domains (`ctx.tool.hook`, `ctx.event.subscribe`) | V1'de hook'lar `Hooks` nesnesindeki string anahtarlarıdır; eklenti ikisini de kullanmaz |

## Durum değişmezleri

These values do not change when transitioning to dual-support in `1.5.6`, nor on
the rename to `agent-steward` (Д7): otherwise users lose their history, tasks,
settings, and records already created in the OS scheduler. The values are verified
by `test-docs` against the sources.

| Ne | Değer | Nerede |
|---|---|---|
| `plugin id` | `opencode-windows-scheduler` | `src/index.ts`, `Plugin.define({ id })` |
| Varsayılan durum kataloğu | Windows: `%APPDATA%\opencode\agent-steward`; macOS/Linux: `$XDG_CONFIG_HOME/opencode/agent-steward` veya `~/.config/opencode/agent-steward` | `src/profiles.ts` |
| Varsayılan olmayan profil kataloğu | `<state catalog>/profiles/<profile>` | `src/profiles.ts` |
| SQLite | `<PLUGIN_DIR>/scheduler.db`; `OPENCODE_SCHEDULER_DB` — yalnızca testler için | `src/db/index.ts` |
| Günlükler, sarmalayıcılar, kilitler | `<PLUGIN_DIR>/logs`, `<PLUGIN_DIR>/wrappers`, `<PLUGIN_DIR>/locks` | `src/types.ts` |
| Görev istemleri ve ortam dosyaları | `<PLUGIN_DIR>/prompts`, `<PLUGIN_DIR>/env` | `src/index.ts` |
| Gizli bilgiler | `<PLUGIN_DIR>/secrets.json`, `<PLUGIN_DIR>/secrets.key` | `src/core/secrets.ts` |
| Windows görev önek | `\OpenCode\agent-steward\` (yeni, profil: `\OpenCode\agent-steward-<profile>\`); eski `\OpenCode\windows-scheduler\` hâlâ tanınır (aliasing) | `src/core/scheduler/windows.ts` |
| Crontab bloğu | `# >>> opencode-scheduler:<folder> >>>` … `# <<< opencode-scheduler:<folder> <<<` (ekli olmayan eski blok okunur) | `src/core/scheduler/linux.ts` |
| launchd etiketi | `com.opencode.scheduler.<name>` | `src/core/scheduler/mac.ts` |

Rename (Д7) npm paket adını değiştirir (`agent-steward@0.0.2`), veri kataloğunu (`opencode/agent-steward`; eski `opencode/windows-scheduler` ilk başlatmada kopyalanır) ve Windows görevler klasörünü (`\OpenCode\agent-steward\`; eski klasör istendiğinde okunur ve kaldırılır). `plugin id`, SQLite/log dosya adları ve crontab/launchd işaretçileri değişmez (П7.2); `opencode-windows-scheduler.*` biçimindeki TUI depolama anahtarları da değişmez.

## Prompt önbellekleme ve statik araç şemaları (T-4)

OpenCode, prompt-cache'i sağlayıcı tarafında yönetir: bu özellik desteklenen rotalarda
(örneğin, Anthropic) kırılma noktaları **son araç tanımı, sistem promptu ve son mesaj**
üzerine otomatik olarak ayarlanır. Eklenti, `cache_control`'ı elle araç açıklamalarına
eklememelidir — bu, OpenCode'un davranışını çoğaltır ve otomatik olarak önbellek kullanan
(Gemini) veya hiç önbellek desteklemeyen sağlayıcılarla uyumluluğu bozar.

Plugin tarafında cache'ye yakın olanlar şunlardır:

1. **Statik şema.** `src/index.ts` içindeki `createToolSpecs()`, her başlatmada aynı tanımlar kümesini üretir; profil, kayıt aşamasında `AGENT_STEWARD_TOOL_PROFILE` üzerinden bir kez seçilir. Bu nedenle araç açıklamaları/girdileri çağrılar arasında değişmez ve önbelleği geçersiz kılmak yerine önbelleğe düşer. Dinamik kısımlar (görev listeleri, metrikler, raporlar) şema değil, araç verisidir.
2. **Adaptörler için tek bir kayıt defteri.** V1 ve V2 adaptörleri ortak `createToolSpecs()` kullanır. P-2 ve P-4, MCP adaptörünü (`src/mcp.ts`) ve dsh adaptörünü (`src/dsh.ts`, sürüm `dsh-developer-preview-2026-11`) ekledi: ikisi de her çağrıda şemaları yeniden inşa etmek yerine aynı statik kayıt defterini yeniden kullanır.
3. **Etkiyi ölçmek.** `src/core/opencode-usage.ts` içindeki `collectOpenCodeUsage()`, OpenCode veritabanından `cacheReadTokens` ve `cacheWriteTokens` değerlerini toplar (yerel biçim `tokens.cache.{read,write}` ve normalizelenmiş `usage.cacheReadInputTokens/cacheWriteInputTokens`). Okuma-yazma oranı, önbelleğin kendini amorti edip etmediğini gösterir; isteklerin kendisini değiştirmez.

Geçerlilik süresi yapılandırması eklentide değil, OpenCode'nin yapılandırmasında yapılır: sağlayıcı veya model düzeyinde `settings.cache.ttl` (örneğin Anthropic için `1h`) ve OpenAI uyumlu bir proxy arkasındaki Claude için — `compatibility.cacheFormat: "anthropic"`. Ayrıntılar: <https://opencode.ai/docs/models.md#prompt-caching>.

## İlgili belgeler

- V1/V2 uyumluluğunun nihai durumu: bu belgenin "Çift dışa aktarma" bölümü (tarihî çalışma planı eski sayıldığı için kaldırıldı: sürüm `1.5.6` ve 26 araç belirtir)
- İşletim sistemi ve yol taşınabilirliği: `CROSS_PLATFORM.md`
- OpenCode V1 → V2 kullanıcılarını taşımak: <https://opencode.ai/docs/migrate-v1>
