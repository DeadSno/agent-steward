# Cross-platform: Windows → macOS → Linux

Translations: [English](CROSS_PLATFORM.md) · [Русский](CROSS_PLATFORM.ru.md) · [中文](CROSS_PLATFORM.zh.md) · [Türkçe](CROSS_PLATFORM.tr.md).

Eklenti artık `schtasks` ile bağlı değil. Planlayıcı üç farklı implementasyona sahip soyut bir katmandır ve hedef işletim sistemi için çalışma sarmalayıcıları üretilir.

## Mimari

```
src/
  index.ts                     # tools, RPC, plugin lifecycle
  gui.tsx                      # GUI panel (title comes from RPC)
  server.ts                    # web dashboard (dynamic title)
  core/
    scheduler/
      types.ts                 # SchedulerBackend, CreateTaskOptions, RunTaskResult
      index.ts                 # factory createSchedulerBackend() + getSchedulerTitle()
      windows.ts               # WindowsScheduler  (schtasks)
      linux.ts                 # LinuxScheduler    (crontab)
      mac.ts                   # MacScheduler      (launchd / LaunchAgents)
      posix.ts                 # shared base for Linux/macOS (task registry)
      registry.ts              # persistent task registry for POSIX backends
      logs.ts                  # cross-platform task log reader
    wrappers/
      bash.ts                  # .sh wrapper generator for Linux/macOS
    ps-wrapper.ts              # .ps1/.cmd wrappers for Windows (unchanged)
    record-history.ts          # metrics/history + retry/chains (via backend)
    cron-to-schtasks.ts        # cron → schtasks (Windows only)
```

### Arayüz

```ts
interface SchedulerBackend {
  readonly platform: NodeJS.Platform;
  readonly title: string;              // "Windows Task Scheduler" / "OpenCode Scheduler"
  createTask(options: CreateTaskOptions): Promise<void>;
  deleteTask(name: string): Promise<void>;
  runTask(name: string): Promise<RunTaskResult>;
  listTasks(): Promise<ScheduledTaskInfo[]>;
  pauseTask(name: string): Promise<void>;
  resumeTask(name: string): Promise<void>;
}
```

Fabrika, `process.platform` değerinden bir uygulama seçer:
`win32 → WindowsScheduler`, `darwin → MacScheduler`, diğerleri → `LinuxScheduler`.

## Her işletim sisteminin çalışma biçimi

### Windows
- Görevler, `\OpenCode\agent-steward\` altında `schtasks` ile Windows Görev Planlayıcısına kaydedilir (profiller `\OpenCode\agent-steward-<profile>\` kullanır). Eski `\OpenCode\windows-scheduler\` klasörü hâlâ okunur, gerektiğinde yeniden adlandırılır ve silinir.
- İşletim sistemi işleme reddederse (`Access is denied` — görev kaydı için yükseltme gerektiren sıkılaştırılmış makineler), aynı komut bir Windows yükseltme isteminden (`ShellExecute` fiili `runas`) geçirilerek tekrar denetlenir; böylece OpenCode kendisi yönetici olarak çalışmak zorunda değildir. Yalnızca planlayıcıyı değiştiren komutlar bunu ister; okuma hiçbir zaman istemez. `AGENT_STEWARD_NO_UAC=1` ile kapatılır ve istem gösterilemeyeceği yerlerde (hizmetler, oturum 0) atlanır.
- Sarjör: `%APPDATA%\opencode\agent-steward\wrapper` altında `run-task.ps1` ve görev başına bir `run-<name>.cmd`. Eski `%APPDATA%\opencode\windows-scheduler` dizini ilk başlatmada göçürülür.
- Günlükler: `%APPDATA%\opencode\agent-steward\logs\<name>.log`.
- cron, schtasks'a çevrilir (`convertCronToSchTasks`) — öncekiyle aynı desen kümesi.
- İstem, `--`'den sonra `opencode run`'a aktarılır, böylece `-` ile başlayan bir istem bir bayrak olarak karıştırılamaz. Sarjör, `CreateProcess`'ten önce 30 000 karakterden uzun istemleri reddeder (32 767 karakterlik komut satırı sınırı).
- Süre sınırı gözcüsü: süreç ağacı `Get-CimInstance` ile okunur; CIM başarısız olursa veya hiçbir şey döndürürse sarjör `Get-WmiObject`'a düşer, ardından `tasklist`/`Get-Process`'i kontrol eder. Ağaç verisi yoksa kapalı hata durumuyla hata verir ve `taskkill /F /T /PID <root>` çalıştırır; böylece torun süreçler bırakılıp durmaz.

### Linux
- Görevler, yönetilen bir `crontab` bloğunda yaşar:

  ```
  # >>> opencode-scheduler:agent-steward >>>
  # task: my-task
  */5 * * * * /bin/bash '/…/wrapper/run-my-task.sh' >> '/…/logs/my-task.log' 2>&1
  # <<< opencode-scheduler:agent-steward <<<
  ```

`:<folder>` ekli olmayan eski bloklar hâlâ okunur ve kaldırılır.
- Duraklat = `# PAUSED: ` önekiyle başlayan bir satır (blok kayıt defterinden yeniden oluşturulur).
- `file` tetikleyicili görevler asla crontab'a ulaşmaz — eklentinin FileWatchManager onları başlatır.
- Sarınma: `~/.config/opencode/agent-steward/wrapper/run-<name>.sh` (chmod 0755).
- Tam cron sözdizimi (Windows'a kıyasla), çünkü crontab bunu yerinden anlar.
- Tek seferlik (`once`): `at -t`; `at` yüklü değilse eklenti ayrı bir `sleep && command` sürecine düşer (`pid:<pid>` kayıt defterinde). Bu yedek bir yeniden başlatmayı hayatta tutmaz — kalıcı tek seferlik çalıştırmalar için `at` paketini kurun. `at -t` dakikalık çözünürlüğe sahiptir, bu yüzden `runAt` içindeki saniyeler atılır (en fazla 59 s erken); macOS launchd `StartCalendarInterval.Second` ile saniyeleri tam korur.
- Silme/yeniden oluşturma yalnızca kendi bloğunu etkiler; diğer `crontab` satırları dokunulmaz bırakılır.
- Kapanmamış bir eklenti bloğu (başlangıç işareti, bitiş işareti olmadan) kapalı hata verir: eklenti hatayı bildirir ve crontab'ı yeniden yazmaz, böylece işarettin sonraki kullanıcı satırları hiçbir zaman kaybolmaz.

### macOS
- Görevler, `~/Library/LaunchAgents/com.opencode.scheduler.<name>.plist` LaunchAgent plist'leridir.
- Programlama: `* * * * *` ve `*/N` için `StartInterval`, `M * * * *`, `M H * * *` ve `M H * * D` için `StartCalendarInterval`.
- Duraklatma = `launchctl unload -w` (eski sürüm) veya `bootout gui/<uid> <plist>` + `launchctl disable gui/<uid>/<label>` (macOS 13+); devam ettirme = `launchctl load -w` veya `enable` + `bootstrap gui/<uid> <plist>`.
- Duraklatılmış bir görevin kurulması plist'i yazar ancak `load -w`'ı hiç çağırmaz (bu, duraklatmayı temizlerdi). Eski macOS sürümlerinde `unload -w`, geçersiz kılmalar veritabanına `Disabled` yazdığı için ajan bir sonraki oturum açtıktan sonra yine devre dışı kalır; macOS 13+ sürümlerinde `bootout` yalnızca ajanı boşaltır, bu nedenle eklenti ayrıca `launchctl disable` çağırır — aksi hâlde launchd bir sonraki oturum açtımda plist'i yüklerdi.
- `launchctl load` hataları yutulmaz: kurulum/devam ettirme hatası komutu, çıkış kodunu ve stderr'i taşır (örneğin bozuk bir plist için `Invalid property list`).
- Sarjör Linux'takiyle aynı `.sh` dosyasıdır; yapılandırma yolları:
  `~/.config/opencode/agent-steward/` (veya `$XDG_CONFIG_HOME`).

### Ortak POSIX sarmalayıcı (`.sh`)
- Çalışma dizinine `cd` yapın, prompt dosyadan okunarak `opencode run` çalıştırın.
  Prompt `--`'den sonra geldiği için baştaki `-` bir seçenek olarak yorumlanmaz.
- Argv yedekleyicisi `PROMPT_BYTES >= 131072` değerini reddeder: Linux `MAX_ARG_STRLEN`
  sonrasındaki NUL'u da içerir, bu yüzden en fazla 131 071 baytlık yük sığar.
- Günlükler `>>` ile eklenir ve zaman damgalarıyla başlar.
- Kilitleme atomik `mkdir` ile yapılır — paralel çalışmalara karşı koruma sağlar.
- Kilidi sahip eden, Node/PS/bash tarafından `<pid>-<iso>` biçiminde yazılır; eski
  `<iso>|<pid>` (PS) ve çıplak `<pid>` biçimleri de hâlâ okunur, böylece canlı bir kilit
  başka bir çalışma zamanı tarafından asla kovulmaz.
- Başlatmada eklenti hem `<task>.lock` hem de `<task>.lock.d/pid` sahiplerini okur:
  bir kilit dizini yalnızca PID'si ölü veya eksikse kovulur; yaş yalnızca yedektir.
- Zaman aşımı: çocuk süreç + gözcü (`TERM`, ardından `KILL`).
- Kalite kapısı: `bash -lc "<command>"` (Windows'ta `cmd.exe /c` eşdeğeri).
- Metrikler: `node "<record-history.js>" <task> <status> <started> <duration> <error> "-" "-"` —
  PowerShell sarmalayıcısı ile aynı sözleşme, böylece geçmiş/metrik/tekrar deneme/zincirler
  her yerde çalışır.
- `PATH` `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin`, `~/.bun/bin` ile genişletilir.

## Özellik matrisi

| Capability | Windows | Linux | macOS |
|---|---|---|---|
| Scheduler backend | `schtasks` | `crontab` | `launchd` LaunchAgents |
| Native cron subset | `* * * * *`, `*/N * * * *` (N ≤ 1439, 60 % N = 0), `M * * * *`, `M H * * *`, `M H * * D` | full cron | same subset as Windows |
| Other cron expressions | minute-poll + schedule gate | native cron | minute-poll + schedule gate |
| `*/N` in day-of-month / day-of-week | not native → poll | native | not native → poll |
| Pause / resume | `schtasks /change /disable` / `/enable` | `# PAUSED:` line in the managed block | legacy `unload -w` / `load -w`; macOS 13+ `bootout` + `disable` / `enable` + `bootstrap` |
| File triggers | in-process `FileWatchManager` | same | same |
| Task wrappers | `.cmd` + `.ps1` | `.sh` | `.sh` |
| Logs | `%APPDATA%\opencode\agent-steward\logs` | `~/.config/opencode/agent-steward/logs` | same as Linux |
| `secrets.key` protection | `icacls` (owner only) + `chmod` fallback | `chmod 0600` | `chmod 0600` |
| Dashboard | `127.0.0.1`, dynamic title | same | same |
| DAG / matrix / quality gates / notifications | in-plugin, OS-independent | same | same |

### Compromises

1. **Minute-poll.** Cron expressions outside the native subset, and tasks with a non-system
   IANA time zone, are started every minute by the OS scheduler; `schedule-gate` decides
   whether the run proceeds. The cost is one short-lived wrapper process per task per minute.
2. **`M H */N * *` is deliberately not converted to `schtasks /sc DAILY /mo N`.**
   Cron counts days from the 1st of each month and resets at month boundaries; `/mo N`
   counts days from the task creation date and does not reset. The two schedules are not
   equivalent, so the expression stays in poll mode. A native variant would require
   `MONTHLY` with an explicit `/d` list, not `DAILY /mo N`.
3. **DST.** The gate works with local wall-clock time. A nonexistent time (spring forward)
   is skipped; an ambiguous time (fall back) runs at the first occurrence.
4. **`*/N * * * *` on Windows** is native only when `60 % N = 0` and `N ≤ 1439`.
   Otherwise the task falls back to poll mode, because `schtasks /mo N` counts from the
   creation moment while cron counts from the start of the hour.
5. **POSIX wrappers, crontab and launchd have not been executed on real Linux/macOS hosts**
   (see Limitations); syntax and escaping are covered by tests only.

## GUI and dashboard
- The title is dynamic: "Windows Task Scheduler" on Windows, "OpenCode Scheduler" on macOS/Linux.
- The title comes from the `get_platform` RPC method → `{ platform, title }`.
- The title is used in the GUI panel, in the error fallback panel, and in the dashboard `<title>/<h1>`.
- Buttons, statuses, tables, DAG and metrics do not depend on the OS.
- Tool descriptions (`schedule_task` and others) substitute the actual scheduler name.

## Build and checks
- `npm run build` — OK, no errors.
- `npm run build:gui` — OK (`gui-experimental.cjs`, ~47.7 kB).
- Verified at runtime:
  - titles for win32/darwin/linux;
  - `cronToLaunchdSchedule` on several expressions;
  - live `listTasks()` on Windows — tasks come back with short names (no prefix);
  - `shellQuote` escaping (quotes, spaces, Cyrillic);
  - `dist/index.js` imports fine, `dist` does not pull `schtasks.js` directly.

## Limitations and what to verify on real machines
1. `.sh` wrappers and crontab/launchd were **never executed** — the current Windows box has no
   `bash`/WSL. Syntax and escaping were checked by hand; a run on Linux and macOS is still needed.
2. cron → launchd supports the same limited pattern set as Windows
   (`* * * * *`, `*/N * * * *`, `M * * * *`, `M H * * *`, `M H * * D`).
   Linux gets full cron.
3. The Windows task prefix is now `\OpenCode\agent-steward\` (legacy `\OpenCode\windows-scheduler\` is still recognized); the plugin id is kept for backwards compatibility.
4. `src/schtasks.ts` remains as a thin shim for old scripts (`test-create.cjs`, `test-run.cjs`);
   all logic now lives in `core/scheduler/windows.ts`.
