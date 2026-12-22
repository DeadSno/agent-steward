# CONCEPT — Verifiable locally-first orchestration of agent-tasks

Translations: [English](CONCEPT.md) · [Русский](CONCEPT.ru.md) · [中文](CONCEPT.zh.md) · [Türkçe](CONCEPT.tr.md).

> **Frozen translation (pivot 2026-12-22).** Target documentation languages are EN + RU; zh/tr are frozen and no longer developed. Read §13.6 of [CONCEPT.md](CONCEPT.md) (EN) / [CONCEPT.ru.md](CONCEPT.ru.md) for the current verified-delegation scope.

> Status: **agent-steward** projesinin north star'ı. Her özellik kararı buna göre doğrulanır.
> Sistem hibrit: kullanıcıya göre tetikleyiciyle **veya ad-hoc** misyonlar.

## TL;DR

Yerel modeller açık yaratıcı işlerde zayıftır, ancak sınırlı, doğrulanabilir işlerde yetkinliklidir. Objektif doğrulama ucuz ve güvenilir. Bu yüzden: ucuz yerel model **en fazla doğrulanabilir işi** yapmaya çalışır; objektif gate, kabul edilecek mi yoksa pahalı buluta mı eskalasyon kararı verir; her sonuç sistemi öğretir — routing daha doğru, yerel modeller özellikle senin işlerin için daha yetenekli. Zamanla yerel kurulum kişisel, özel, ucuz ve giderek daha zeki bir iş gücüne dönüşür.

Bu da ürün. Geri kalan her şey — takımlama, planlayıcı dahil.

---

## 1. Problem

Bir agent-çalışması istemeyen geliştirici için bugün üç kötü seçenek var:

1. **Otomasyonu yapma** — rutin elle kalır.
2. **Bulutta otomatikleştir** — her çalıştırmada token, kod dışarıda kalır, neyin çalıştırıldığı ve nereye akacağına kontrol yok.
3. **Naif biçimde yerelde otomatikleştir** — zayıf model sessizce kusur üretir, düşer, takılır; güven yok, iş bırakılır.

Üçünün de kökü: **agent-çalışmasını aynı anda ucuz, özel ve doğrulanabilir güvenilir yapan katman yok.**

- OpenCode agent verir, ama süperviziyon vermez: capability-routing, objektif gate, dürüst tasarruf, learning-loop.
- Bulut orchestratörleri ölçek verir, ama özelelilği ve yerel tasarrufu vermez.
- Swarm framework'leri iş birliği verir, ama güvenilirliği ve tasarrufu vermez.
- Planlayıcılar zamanlama verir, ama doğrulamayı ve zarar kontrolünü vermez.

Niş boş: **yerel-öncelikli, doğrulanabilir, birikimli orkestrasyon**.

## 2. Ana fikir

Yerel modellerin zayıflığı bir hüküm değil, mimariyle aşılabilen bir kısıttır:

- Yerel ajan, **sınırlı, iyi iskeletlenmiş, nesnel olarak doğrulanabilir**
  görevleri çeker. Bu da gerçek rutin işlerin kütlesi.
- **Nesnel gate** (testler / lint / şema / diff-applies / komut) ucuzdur ve
  yalan söylemez. Yerel ajanı en fazla sayıda görevde çalıştırmaya
  izin verir: arıza yakalanır ve yükseltilir, prod'a gitmez.
- Gate çıktısı — **ücretsiz etiketleme**: yönlendirme (routing) öğrenir ve
  gate-passed veri seti biriktirir, ağırlıkların geliştirilmesi için.

Doğrulama — denetim değil, **ekonomi ve öğrenmenin motoru**.

## 3. Bu nedir

**OpenCode üzerinde framework-supervisor**: yerel control plane, görevleri
**kullanıcı isteğiyle ad-hoc veya tetikleyici/planla** alır — bunları rolü olan
adımlara ayırır, her adımı **en ucuz yetenekli yürütücüye** atar (yerel ajan →
gate başarısız olursa bulut), sonucu nesnel biçimde doğrular, tasarrufu dürüst
olarak hesaplar ve biriktirir.

Metafor: karma bir ekibin şefi. Ucuz yerel kalfa sınırlı işi denetim altında
yapar; pahalı bulut uzmanları yalnızca denetim kalfayı reddettiğinde çağrılır;
her denetim kalfaları tam olarak kendi ustalık alanlarınızda daha iyi yapar.

Şefi istediğiniz an elle çağırabilirsiniz — takvimin içinde yaşamaz.

## 4. Amaç ve kabul kriterleri (kuzey yıldızı)

Dört sütun — **Güvenilir, Özel, Ucuz, Birikimli** (aşağıdaki tablo).
Bu, sistemin bağımsız bir özellik listesi, öncelik sırası formülü değil.

Çakışmada öncelik sırası formülü başka bir şey:
**güvenilir > özel > ucuz > kısa vadeli özellikler**. Formülün son üyesi
**dördüncü sütun değil**: bu, en başta fedakârlık edilen şey. Dördüncü sütun
"birikimli" kısa vadeli özelliklerle karşı konmaz, kısa vadeli özelliklerin
ertelenmesi sayesinde birikir. `explore` — "bugün ucuz"ta "yarın birikimli"ye
yöneltilmiş kontrollü bir yatırım.

| **Sütun** | Ne anlama geliyor | Metrik |
|---|---|---|
| **Güvenilir** | sessiz arızalar / çift çalıştırmalar / fake-done / repo bozulması sıfır | trust-incidentleri = 0; gate bağımsız ve tamper-evident; denetim kapsamı |
| **Gizli** | control plane, veriler, denetim, triage yereldir | % yerel inferans/veri; cloud-egress yalnızca açık ve kayıtlı |
| **Ucuz** | yerel en fazla gate-able görevi kapatır | net tasarruf (doğrulama/escalasyon/overhead eksi), yerel pay, escalation oranı |
| **Birikir** | başarı oranı ve tasarruf kullanıcı altında büyür | yerel success_rate ve first_pass_rate ↑ eğilimi, adaptör eval-lift'i, scaffolding artışı |

Tek cümlelik hedef: **geliştirici rutinini AI-ajanlarına bırakır — istediği zaman ya da programlı olarak — ucuz, gizli ve güvenilir; ve yerel kurulumu her hafta kendi görevleri için daha iyi ve daha ucuz çalışır.**

## 5. Yetenekler (ne yapar)

- **Misyon** = amaç + kapsam + açık kabul kriterisi (gate). Kriteri olmadan —
  misyon değil, kura.
- **Hybrid girişler**: ad-hoc (araç/CLI/GUI/RPC), iç (zincir, DAG,
  retry, eskalasyon), registered (cron, once, file, git, mcp-event, webhook).
  İşletim sistemi planlayıcıya kayıt **isteğe bağlıdır**.
- **Adım/rol bazında (planner → implementer → reviewer …) dekompozisyon**.
- **Capability-aware yönlendirme (3 katman)**:
  - **Katman 1 — statik kurallar (0 token, anında):**
    ```json
    {
      "read_file": { "transport": "direct", "executor": "local" },
      "write_file": { "transport": "direct", "executor": "local" },
      "run_tests": { "transport": "direct", "executor": "local" },
      "apply_diff": { "transport": "direct", "executor": "local" },
      "github_create_pr": { "transport": "mcp", "executor": "local" },
      "jira_update_task": { "transport": "mcp", "executor": "cloud" }
    }
    ```
  - **Katman 2 — Capability Map (0 token):** SQLite `task_type → model /
    success_rate / first_pass_rate / avg_attempts / avg_cost / avg_time /
    last_10_runs`. Gate sonuçlarına göre öğrenilir, eski verilerde azalan etkiyle.
    Yüksek güvenilirlik → yerel; düşük → bulut veya inceleme.
  - **Katman 3 — yerel model (yalnızca dekompozisyon ve belirsizlik):**
    model her adımı yönlendirmiyor.
  - **Gate başarısızlığında eskalasyon — kurala göre, modelin katılımı olmadan.**
- **İkili sonuç yerine güvenilirlik**: «ilk denemede geçti» ≠ «üçüncüde»;
  first_pass_rate ve ortalama deneme sayısı yönlendirmeye katılır.
- **Objektif doğrulama** (keystone): başarısızlık → eskalasyon / retry / geri
  çekme; asla ajanın «tamam» sözüyle. Gate **her zaman hard**.
- **Gate bütünlüğü**: gate dosyaları ve komut ajanın write-scope'undan
  dışarıdadır; snapshot ve gate girişleri/politikası başlangıçta sabitlenir ve
  hüküm vermeden önce doğrulanır. Flake/infra sonuçları haritayı eğitmez.
  Shadow/canary — artefaktın kabulü için değil, yollar ve adaptörler için.
- **Gecikmiş dış etkiler**: gate öncesi ajan niyetleri bildirir
  (`effect_intents`), irreversible-aksiyonlar yerine. Uygulama — yalnızca
  pass sonrası; başarısızlıkta atılma veya telafi.
- **Misyona ait güvenlik sözleşmesi**: risk sınıfı, yürütmeden **önce**
  çalıştırılabilir politika (allow/deny, egress, zorunlu gate'ler, bütçe) olarak
  derlenir.
- **Dürüst ekonomi**: savings ledger (eskalamasyonlar, doğrulama ve overhead
  dikkate alınarak net kontrfaktik), adım ve model bazlı token/maliyet.
- **Tam denetim**: kim, hangi araçla, hangi dosya, ne zaman, neden
  eskalasyon yapıldı. Ledger — tamir-evident (hash zinciri), güvenlik sınırı
  değildir.
- **Learning-loop**: capability haritası → başarılı kararlardan scaffolding/few-shot
  → eval-harness → shadow → canary → (staged) LoRA gate-passed veri setinde.
- **Seçim bazlı otonomi**: ad-hoc veya program; yeniden başlatmayı
  aşar; bölünmez; takılıp kalmaz; leases/locks/timeout/bütçe.

## 6. Yönetici döngüsü (görevleri)

1. Görevi kabul et: hedef + scope + gate-spec + **güvenlik sözleşmesi**;
   politikayı derle (risk sınıfı → allow/deny + egress + zorunlu
   gate'ler + bütçe); risk sınıfı gerektiriyorsa approval.
2. Adımlara böl, rolleri ata (yerel model — yalnızca burada).
3. **Adım yönlendirmesi**: statik kurallar → reliability dikkate alınarak
   capability haritası (first_pass_rate, denemeler, decay), yerel first,
   explore sınırlı.
4. **Context derleme**: seçilen model penceresi ve token bütçesi için paket
   topla — ledger + repo-map'ten scaffolding/few-shot. Eskalasyonda yeniden
   derleme.
5. Adımı çalıştır: adım için capability issuance (TTL), least privilege,
   worktree/sandbox; dış etkiler — yalnızca niyetler.
6. **hard, bağımsız, tamper-evident, flake-aware** gate'i çalıştır.
   - Geç → niyetleri uygula → ledger (tasarruf + örnek + provenance) → haritayı güncelle.
   - Başarısız → canlı bütçe içinde eskalasyon / yeniden deneme / geri
     çekme; eskalasyon 3. adımıma döner.
7. Görevin çıktısını topla (worktree'den diff/PR, rapor, denetim izi).
8. Dürüstçe raporla: net tasarruf, başarı oranı, first_pass_rate, eskalasyon
   oranı, overhead.
9. Yönlendirmeyi/eval'i güncelle; periyodik olarak adaptörü yeniden eğit
   (staged, opt-in).

3–6. adımlar — her görev adımına ait iç döngü.
Katmanlar: telemetri (adım başına span), canlı bütçe, denetim, durable state.
Human review / approval — **gate türü**, her adımda kullanılabilir; bekleme
compute tüketmez.

## 7. Mimari (katmanlar)

```
[ ВХОДЫ-АДАПТЕРЫ ]
  ad-hoc:      run_mission / CLI / GUI / RPC        ← без регистрации в ОС
  внутренние:  chain / DAG / retry / escalation     ← без регистрации в ОС
  registered:  cron / once / file / git / mcp / webhook
        │
        ▼
[ MISSION RUNTIME — ядро ]
  intake: цель + scope + gate-спека + safety → компиляция политики + бюджет
        │
  createRun (durable, trigger_kind)
        │
  planner: декомпозиция на шаги/роли
        │
  router: capability-карта + reliability → локаль first; explore capped
        │        │ эскалация → возврат к router
        │        ▼
        │   [ облачные модели (fallback) ]
        ▼
  context compilation: окно модели + бюджет токенов (scaffolding + repo-map)
        │
  executor: OpenCode-агенты, capability issuance (TTL), worktree/sandbox
            внешние эффекты → intents (не применяются)
        │
  GATE: hard, независимый, tamper-evident, flake-aware   ← keystone
        │ pass                          │ fail
        ▼                               ▼
  применить intents → ledger      escalate / retry / rollback
        │
  learning: карта → scaffolding → eval → shadow/canary → LoRA (staged)
        │
  control plane: локальный, приватный, аудит, dashboard

[ РЕГИСТРАЦИЯ ТРИГГЕРА — опционально ]
  Task Scheduler / crontab / launchd — только для registered-входа
```

Objektlar: **misyon** — çalışma birimi; **görev** — misyon-şablonu + tetikleyici
(isteğe bağlı); **çalıştırma** — misyonun durable-çalıştırması.

Yerel-önce yaklaşım **control plane ve yönlendirme** ile başlar; çıkarım hibrittir.
Gizlilik = veri/audit/yönetim yereldir, «tek bulut tokeni yok» değil.

## 8. Sınırlar (NEŞİDİR)

- Açık uçlu AGI-swarm değil: misyonlar sınırlıdır ve açık bir kabul kriterine sahiptir.
- Karmaşık bir bulut modelinin yerine geçmek değil: bulut, eskalasyondur.
- Kritik insan incelemesini iptal etmek değil: kapı tabanı yükseltir, tavanı değil.
- Bulut SaaS ve çok makine değil: yerel control plane, tek makine.
- «planlayıcı eklentisi» değil: scheduler/bildirimler/analitik — tetikleyiciler ve çevre.
- **«yalnızca planlayıcı» değil**: programı olmayan ad-hoc misyon — tam haklı giriş.
  Planlayıcıya kayıt isteğe bağlıdır; erişilemezliği çekirdeği bloklamaz.

## 9. Ruh: flywheel

Daha fazla görev → daha fazla yerel deneme → daha fazla kapı sonucu → daha doğru
capability haritası ve daha fazla örnek → **örnekler bağlama enjekte edilir** → daha
yüksek yerel first_pass_rate → daha fazla tasarruf ve daha güçlü adaptörler → daha fazla
görev; yerelden geçirmek kârlıdır.

Kritik halka: örnekler yalnızca biriktirilmez, **kullanılır** (context compilation).
Bunun olmadan flywheel dönmaz.

## 10. Donanım gerçekliği (tasarımda dikkate alınan kısıt)

Hedef başlangıç konfigürasyonu tüketici sınıfıdır (örnek: RTX 3050 8 GB,
16 GB RAM). Buradan:
- çıkarım yereldir: QLoRA/kvant 3–8B;
- eğitim: yalnızca QLoRA 3–4B, low-rank, birikmiş gate-passed veri setiyle,
  paketler halinde, online değil;
- yükseltme staged: önce scaffolding/yönlendirme (ucuz, hemen), ağırlıklar — veri
  seti ve donanım izin verdiğinde;
- context compilation zorunludur: küçük pencere, bir görevden vazgeçme bahanesi değildir.

LP-1.1/1.2 veri seti kriterlerini ve zorunlu offline-eval'i sabitler: depo, dış
pazarın ağırlıklarına ait sürüm numaralı bir görüntüyü ve sembolik bir referansı
barındırır. Online eğitim format düzeyinde yasaktır; adaptörün dahil edilmesi yalnızca
önce sabitlenmiş referansla metrik karşılaştırmasından sonra mümkündür.

Tasarım belirli bir donanıma bağlı değildir: capability haritası ve kapılar hem zayıf
hem güçlü yerelde çalışır; değişen yalnızca yerelin çektiği görev payıdır.

## 11. Nasıl "geldik" diye anlayacağız (definition of done kavramı)

Dikey dilim uçtan uca çalışıyor ve ölçülebilir:

1. **ad-hoc** görev açık bir gate ve safety-contrat ile kabul edildi, politika derlendi, görev parçalara ayrıldı — **OS planlayıcıya kayıt olmadan**;
2. adımlar reliability dikkate alınarak capability haritası üzerinden yerel-first olarak yönlendirildi;
3. gate nesnel biçimde doğruladı; başarısızlık sessiz arızalar olmadan eskalasyonlandı/geri alındı; irreversible gerçekleşmedi;
4. ledger dürüst net-ekonomi ve escalation oranını gösterdi;
5. learning-loop capability haritasını güncelledi, örnek yerleştirdi ve onu **yeniden kullandı**;
6. eşitlik: aynı spec registered-giriş üzerinden aynı rotayı ve aynı verdicti verir;
7. N haftalık sabit görev seti için: local success_rate ve first_pass_rate ↑, kalite değişmeden net-ekonomi ↑ (eval degrade olmadı).

1–7 tekrarlanabilir olduğunda kavram ulaşılmıştır; bundan sonrası = ölçek.

## 12. Açık sorular / riskler (dürüstçe)

- Yerel kararın kalitesi sınır görevlerinde → kurallar/eşikler ve gölge modu, modelin körü körüne inancı değil.
- Doğrulama maliyeti → net ekonomide hesaba katılır, önbelleğe alınır.
- Keşif boş yere harcayabilir → sınırlı keşif bütçesi, görev türlerine göre bandit.
- Ağırlıklar için veri seti yavaş birikiyor → staged yükseltme, online LoRA'yı vaat etme.
- LP-1.2 çevrimdışı aday ekler (`buildLoraAdapterCandidate`, `evaluateLoraAdapter`, `promoteLoraAdapter`): success_rate veya first_pass_rate'te 0.02'den fazla düşüş ya da net ekonomide 1 USD'den fazla düşüş dahil etmeyi engeller. Ağırlıkları dış pipeline oluşturur, deposu yalnızca bağlantıyı ve gate kararlarını saklar.
- LP-1.3 gölge modu ekler: dahil olma sıfır trafik payıyla bir kayıtta sabitlenir (`LORA_SHADOW_TRAFFIC_SHARE`), %5 payla kanaryas moduna çıkma metriklerin referansla karşılaştırmasını gerektirir, geri çekilme her iki payı sıfırlar ve referans görüntüsünü geri verir. 25.11.2026 tarihli ölçülen görüntüye göre (183 satır, 122 vaka, success_rate 0.2593, first_pass_rate 0.4208, doğrulama maliyeti $0.244 dahil net 2.3389 USD) tam trafik dahil edilmedi: yükseltme staged olarak kalır, online eğitim yasaktır.
- ST-51 bu rollout'u yetenek haritasıyla bağlar: adaptör kayıtları `adapter:<id>` anahtarı altında `offline://adapter/<id>` bağlantısıyla yaşar, eval-lift yalnızca gölge modu üzerinden rotaya etki eder — temel hedef ve %0 trafik değişmez. Gölge %0 → kanaryas %5 geçişi `gateLoraCanary` üzerinden yapılır, gate başarısızlığı geri çekilme ve referans geri alma komutunu saklar (CONCEPT §10).
- Prompt-injection gate olsa bile → gate + denetim + allowedTools bir sınır olarak; dış içerik varsayılan olarak güvenilmez; kritik olan insan.
- **Reward hacking**: ajan testleri/gate'i düzeltir → görev oluşturulurken `src/core/gate-integrity.ts` gate girişlerinin snapshot'ını (komut/hook dosyası, prompt, zaman aşımı) SHA-256 ile `PLUGIN_DIR/gate-snapshots/` altına kaydeder; her iki sarınma gate başlatmadan hemen önce hash'i doğrular. Uyumsuzluk veya snapshot yokluğu → fail-closed: gate çalıştırılmaz, başlatma hata sayılır. Zorunlu test saldırısı (gate komutunun/hook'un taklidi) `npm test` içinde ve Windows, macOS ve Linux'taki CI'de vardır. Bu önlem **gate tanımını** korur, gate'in kontrol ettiği deposunun kaynak kodunu değil. Bu yüzden ST-119 ikinci katmanı ekler: her iki sarınma başlangıçta maskelere göre tüm gate dosyalarının SHA-256'larını alır (testler, `*.test.*`, `*.spec.*`, ESLint/Biome/TS/Vitest/Jest/Playwright yapılandırmaları) ve başarılı gate sonrasında bunları `gate-integrity.ts gate-files-verify` üzerinden bir kez daha karşılaştırır. Maskelerden herhangi bir dosyanın değişmesi `suspicious-pass` verdir: geçmiş açık bir işaretle `partial` olarak kalır, ledger `gate_outcomes` ayrı bir verdict alır (`pass`/`fail` gibi nesnel metriklerde yer almaz), dashboard ve `get_analytics` bayrağı gösterir, diff `PLUGIN_DIR/gate-quarantine/` karantinaya yazılır ve asla otomatik uygulanmaz. Maskeler `AGENT_STEWARD_GATE_FILE_MASKS` ile yeniden tanımlanır; `AGENT_STEWARD_GATE_ALLOW_PATHS` izin yolları bu kontrol için geçerli değildir, yoksa testin kendi düzeltmesi yine fark edilmeden geçerdi. write-scope dışındaki yetkiler plan olarak kalır; hash zincirli `gate_outcomes` (ARCH-1.2/1.3: `prev_hash` + `row_hash`, `verifyGateOutcomeChain()`) hayata geçirildi; bu tamper-evident bir denetimdir, güvenlik sınırı değildir. Durum: ✅ (gate snapshot'ı, gate

## 13. Gelişim Stratejisi: Plugin'den Framework'e

### 13.1 Yerel Zekâ

Yerel modellerle eşleştirme (kompanдинг) ile en fazla doğrulanabilir iş. Objektif
gate ucuzdur ve yalan söylemez; bu yüzden yerel en fazla sayıda görevi üstlenir:
hata yakalanır ve yükseltilir. Gate sonuçları — ücretsiz etiketleme.

### 13.2 Çok Ajanlı Orkestrasyon

Misyonların rol bazlı adım ayrıştırması. Her adım — en ucuz yetenekli
işçiyi; bulut yalnızca gate başarısız olduğunda.

### 13.3 Control Plane'ın Sürekli İyileştirilmesi

Mevcut işlevler (planlayıcı, DAG, matrisler, Quality Gates, GUI, denetim) —
güvenin temeli, ayrı bir ürün değil. Çekirdek ile eşit hızda geliştirilir.

### 13.4 Evrensellik Yolculuğu

- **Aşama 1 (mevcut):** OpenCode V1 ve V2 ile derin entegrasyon — tek paket,
  dual export, ortak çekirdek.
- **Aşama 2:** OS planlayıcısından bağımsız mission runtime'ın ve yürütme katmanı
  soyutlamasının (Agent Executor Interface) ayrıştırılması.
- **Aşama 3:** herhangi bir ajanla MCP veya standart API üzerinden uyumlu evrensel
  orkestrasyon framework'i; uyumluluk — katman şemalarına uyum değil, stabil
  formatlar (pipeline YAML, SQLite ledger) ve MCP üzerinden.

## 14. İnsanlar için Ürün (satış için değil)

- **Kullanıcının egemenliği.** Veriler yereldir ve dışa aktarılabilir; yönlendirme
  yeniden tanımlanabilir; eğitim kapatılabilir; hesap, SaaS ve telemetri yok.
- **Senaryo özgürlüğü.** Takvim olmadan yaşayabilirsiniz, takvimle yaşayabilirsiniz,
  ikisini karıştırabilirsiniz. Tek seferlik iş için görev kaydı gerekmez.
- **Dürüstlük.** «$ tasarruf edildi» — yanında metodolojiyle birlikte tutarlı
  (konservatif) bir değerlendirme; metrikler ledger'dan yeniden üretilebilir.
  Terim — tamper-evident, tamper-proof değil.
- **Düşük eşiğe sahip.** Modest donanımda çalışır, varsayılan olarak güvenli,
  anlaşılır varsayılanlar, birden fazla dilde dokümantasyon.
- **Dayanıklılık.** Sıkıcı teknolojiler, az bağımlılık, stabil formatlar,
  göç disiplin: yıllar sonra hâlâ çalışır.
- **Açıklık.** Açık pipeline ve ledger formatları, tarif (recipe) kütüphanesi,
  skill ekosistemi — topluluk maintainer'sız genişler.
- **Tavan değil, taban.** Gate ve approval, minimum kalite ve güvenlik barını
  yükseltir; kritik kararlar insana kalır.

---

*Herhangi bir değişiklik, §4'ten en az bir sütunu ileri taşımazsa ve §8 ile uyumlu değilse, bir hedef değil, gürültüdür.*
