# GÜVENLİK — görev güvenlik sözleşmesi

Translations: [English](SAFETY.md) · [Русский](SAFETY.ru.md) · [中文](SAFETY.zh.md) · [Türkçe](SAFETY.tr.md).

> v2.1 döngüsünün 1. adımı. İlke: **insanlar için ürün** — repoyu bozmayın, veriyi birleştirip bozmayın, mahvetmeyin. Sütun sırası: güvenilir > gizli > ucuz > özellikler.
> Sözleşme **ad-hoc**, iç ve kayıtlı lansmanlar için aynıdır.

## 1. Risk sınıfları

| Sınıf | Ne yapar | Örnekler | Varsayılan |
|-------|-----------|---------|---------|
| **R0** salt-okunur | Salt-okunur, ağ yok ve yazma yok | analiz, rapor, inceleme | izni var |
| **R1** ağ-okunur | Okuma plus `webfetch`/`websearch`; Quality Gate R0'yu R1'e yükseltir | doküman araması, salt-okunur API kontrolleri | izni var |
| **R2** düzenle / alt ajan | Dosya yazmaları ve alt ajan başlatma; kabuk yasaktır | kod düzenleme, iskelet, devretme | **onay + ertelenmiş belirsiz etkiler** |
| **R3** kabuk / miras | Serbest kabuk komutları (kırıcı ve çıkış dahil) | `reset --hard`, dağıtım, dışarı gönderme | **onay + açık opt-in** |

Sınıf, görev açıklamasına göre değil, **gerçekten mevcut araçlara** göre (`classifyRiskClass`
in `src/core/permissions.ts`) belirlenir. Dış etkiler, çıkış (egress) ve blast-radius,
araç kapsamının üstünde ek bir katmandır (2. ve 5. bölümler).

## 2. Politika derlemesi (zorlama, değil beyan)

```
risk R2 → allowedTools:  [read, edit, glob, grep, webfetch, websearch, write, subagent]
          deniedTools:   [shell, question]
          egress:        runtime-allowlist (runEgressGuarded), не поле конфига OpenCode
          requiredGates: [tests, lint, approval]
          effects:       deferred (intents)
          budget:        из контракта
```

- Uygulama — mevcut `permissions` / `OPENCODE_CONFIG_CONTENT` araç yetkileri için; `egress`, OpenCode şema alanı değildir ve yalnızca çalışma düzeyinde (`runEgressGuarded`) ve denetimde geçerlidir.
- `policy_hash` deftere yazılır; misyon sırasında politika değiştirme → `fail` + denetim olayı.
- Dış politika motorları (OPA/Cedar) bu aşamada kullanılmıyor: tek yerel makine, az bağımlılık.

## 3. Adım başına yetenek dağıtımı

- Agent, görev için değil yalnızca **tek bir adımın** kapsamına sahip yapılandırma alır.
- Gizlilikler — yalnızca kullanılanların kısa ömürlü enjeksiyonu (`collectSecretNames`), adımın ardından temizlik.
- Görev ortamında uzun ömürlü token bulunmaz.

## 4. İzolasyon seviyeleri

| Level | Mechanism | When |
|---------|----------|-------|
| 1 (opt-in: `worktree: true`) | git worktree | R0/R1, when enabled for the task |
| 2 | OS-jail: filesystem/process limits | R1 with untrusted content |
| 3 | Docker runner (opt-in, sprint 46) | R2/R3, untrusted dependencies |

**Worktree ağ/API veritabanına karşı koruma sağlamaz** — bu nedenle bir sonraki bölüm zorunludur.

## 5. Terciye edilen dış etkiler

1. Kapıdan önce ajan **geri dönüşümsüz** bir işlem yapmaz, ancak `effect_intents` yazar.
2. Kapı, artemiği ve niyetlerin geçerliliğini (politika, çıkış, patlama yarıçapı) kontrol eder.
3. `pass` → uygulama, `effects_applied_at` işaretleme.
4. `fail` → atma; kısmi uygulama — telafi (saga).

Yani "yerellik" yalnızca dosya çakışmalarını değil, hasarı da gerçekten sınırlıyor.

## 6. Patlama yarıçapı

- Çalışma ağacında çalışın; kabul edilene kadar ana ağaç dokunulmaz.
- Tek seferlik çalışma ağacı, çalıştıktan sonra silinir; bir günden eski kalıntılar temizlenir, çalışma kopyası olmayan yan panel temizlenir; başkalarının dizinleri ve taze çalıştırmalar dokunulmaz.
- Korunan dallara itme yasaktır; dosya sayısında ve diff boyutunda sınırlar vardır.
- Katılımsal korumalar (W-3): kabuk `command` ve/veya `semantic` koşulları (`filesExist`/`filesMissing`, `branch` küresel eşleşme, `changedPaths` `changedSince..HEAD` içinde); herhangi bir hata veya karşılanmayan koşul — çalıştırma atlanır (fail-closed), görünür durum `skipped` — W-4'te.
- Atlanma nedeni (ör. `PL-121: başka bir görev zaten çıkışta çalışıyor`) `skipReason` olarak geçmişte korunur ve `get_history` (filtre `skipReason`) ile, panelin `/api/history?skipReason=PL-121` ile ve çalıştırmalar tablosundaki rozetle erişilebilir. Açık kil kalır değişmez: bir atlama bir kil hatası değildir, bir atlama olarak kalır.
- Çıkış yalnızca açık izin listesi üzerinden yapılır; her şey denetim günlüğüne gider.
- İrade beyanı olmadan yıkıcı komutlar sözleşmede yasaktır.

## 7. Görev bütçesi (canlı)

```yaml
budget:
  maxUsd: 0.50
  maxTokens: 200000
  maxMinutes: 30
  maxEscalations: 2
```

Açıklama sayacı `durable-run` içinde korunur ve **doğrulama ile tırmanmaları** kapsar. Limita yaklaşıldığında yönlendirme daha ucuz bir model veya `review` sunar; aşım → devre kesici, durum `review`, bildirim.

## 8. Onay matrisi

| Koşul | Gerekli |
|-----------|----------|
| Çalışma ağacında R0 / R1 | yok |
| R2 (dış etki) | onay + ertelenmiş etkiler |
| R3 (yıkıcı / çıkış) | onay + açık opt-in |
| Bütçe aşımı | durdur + inceleme |
| Yetenek haritası `review` üretir | kanıtla birlikte insan kuyruğuna |

`approval`, bir **kapı türüdür**. Çalıştırma — mevcut bir duraklatmayla enjeksiyonlar:
duraklatılmış bir görev **hesaplamayı tüketmez**, insanın yorumu yeniden başlatıldığında adıma iletilir.

## 9. En az yetki ve güvensiz içerik

- Görev yetki politikası (`hybrid` varsayılan) bir taban çizgisi, bir tavan değildir.
- Kapı dosyaları ve kapı komutu ajanın yazma kapsamının dışındadır.
- Dış içerik (web, issue, PR) varsayılan olarak güvensizdir: prompt-injection bir tehdit olarak ele alınır.
- Sırlar loglarda, geçmişte ve denetimde gizlenir.

## 10. Kill switch

- Görev her an durdurulabilir; çalışma ağacı geri alması temizdir, niyetler atılır.
- Küresel planlayıcı duraklatması yeni **kayıtlı** lansmanları durdurur;
  planlı olmayan görevler planlayıcı duraklatması sırasında bile lanslanabilir (bu farklı alt sistemlerdir).

## 11. Planlı olmayan görevler (AB-8)

Planlı olmayan bir lansman (`run_mission`, CLI `agent-steward run`, GUI, RPC), kayıtlı bir görevle aynı `RunContext`'i oluşturur: varsayılan olarak `hybrid` politikası,
`allowedTools` / `deniedTools`, Kalite Kapısı ve zaman aşımı sarfa geçirilir,
ve sonuç `runs` / `run_steps`'e `metadata.adHoc = true` ile yazılır. Task Scheduler, launchd veya crontab'a hiçbir kayıt oluşturulmaz. Tek çalışma alanı — tek aktif görev: aynı dizinde paralel bir lansman reddedilir. `dryRun`, bir çalışma oluşturmadan planı ve rotayı gösterir.

## 12. Yazma kapsamı koruması (SC-1.2)

Düzenleme/yazma işlemleri yalnızca bir **yazma kapsamı** görevi içinde izin verilir — varsayılan olarak bu, görevin çalışma dizini/çalışma ağacıdır (`process.cwd()` veya açık bir `baseDir`). `src/core/permissions.ts` içindeki koruma (`checkWriteScope`) kontrol etmeden önce yolu çözer ve tüm üst segmentleri `..` reddeder: `path.resolve` bunları izinsiz bir yola yeniden birleştirebilir ve kaçış denemelerini gizleyebilir.

- **Varsayılan olarak reddet.** `allowedRoot` dışında ve açık
  `extraRoots` dışında bir mutlak yol yasaktır (`reason: outside-denied`), `hybrid`/`legacy`
  politikası `edit` aracını izin verse bile.
- **Açık opt-in.** Çıkış yalnızca kapsamlandırılmış yapılandırmanın içinde `allowOutside: true`
  ayarlanırsa (`reason: outside-allowed`) veya kök `extraRoots`'a eklendiyse izin verilir.
  Politika bir kez normalize edilir ve `compilePermissionPolicy` ile
  `resolvePermissions`'a akar; `OPENCODE_CONFIG_CONTENT`'e **yazılmaz** (QW-4'a göre yalnızca
  `$schema` ve `permissions` var), çünkü `writeScope` bir OpenCode
  yapılandırma anahtarı değildir.
- **Her kararın denetimi.** `src/core/audit.ts` (`recordWriteScopeDecision`,
  `runWriteScopeGuarded`) `audit_log`'a şu işlemleri yazar: `write_scope.denied`
  (reddetme, `..` atlatma, geçersiz yol), `write_scope.allowed_outside` (açık çıkış),
  `write_scope.allowed` (kapsam içinde normal eşleşme) ve
  `write_scope.conflict` (çakışan iddialar). Detaylar `redactAuditDetails` üzerinden geçer,
  böylece yollardaki ve parametrelerdeki sırlar loga ulaşmaz. Reddedilmede işlem
  çalıştırılmaz (`status: "denied"`).
- **Paralel çalışma ağaçları (DEEP-2).** Bir yazma iddiası bir üçlüdür:
  `worktree/session/id`. `src/core/worktree.ts` içindeki `detectCompetingWriteClaims`
  çalışma ağacı yolunu normalize eder, iddiaları eşleştirir ve bir çalışma ağacı için iki farklı
  iddia arasındaki ilk çifti deterministik olarak seçer; teslim sırası sonucu etkilemez.
  `checkWriteScope` yol analizi **öncesi** çakışmayı kontrol eder ve iki iddiayla birlikte
  `reason: conflicting-claims` döndürür. Çakışma varsayılan olarak reddedilir:
  `allowOutside`/`extraRoots` onu temizlemez. Aynı iddianın tekrarı idempottur.
  `write_scope.conflict` olayı `conflict.first`, `conflict.second`,
  `conflict.worktree`, `conflict.reason` ve her tarafın kimliğiyle `claimIds` içerir.
- Kapı dosyaları ve kapı komutu yazma kapsamı görevinin dışında kalır (§9): koruma
  süreç izolasyonunu yerine geçmez, ancak dışarı yazma denemelerini görünür kılar.

Dönüş testleri: `test-permissions-policy.mjs` (varsayılan reddetme, açık izin,
`..` reddi, denetim olayı, iddia çakışması ve denetimi).

## 13. Değişmezlikler (testlerle doğrulanır)

1. Kapı (gate) spesifikasyonu olmayan bir görev kabul edilmez.
2. Güvenlik sözleşmesi olmayan bir görev güvenli varsayılan değer (R1, worktree, bütçe) alır.
3. R2/R3 onay olmadan başlamaz.
4. Agent, derlenmiş politika tarafından yasaklanan bir enstrüman almaz.
5. Kapı dosyası/komut yerine geçirme (substitution) tespit edilir: wrapper, kapının lansmandan önce snapshot'ını ve giriş hash'ini doğrular ve kapalı hata (fail closed) davranır (`gate-integrity.ts`). Bu, karar öncesi tespittir, mutlak hak izolasyonu değildir: kapı kataloğu görevin yazım kapsamının dışında yer alır, ancak dosyalar kullanıcı yetkili bir süreçten korunmazdı.
6. `pass` öncesinde geri alınamaz bir işlem imkânsızdır.
7. Bütçenin aşılması görevi durdurur.
8. Her karar (verdict), tırmanış (escalation) ve etki uygulaması denetimde (audit) kaydedilir.
9. **Ad-hoc bir görev, kayıtlı bir görevle aynı politika, bütçe ve kapıdan geçer.**
10. **Ad-hoc bir görev OS planlayıcısında (scheduler) kayıt oluşturmaz.**
11. **Yazım kapsamı dışındaki bir yazım varsayılan olarak yasaktır; her çıkış denetimlenir.**
12. **Aynı worktree için rekabet eden yazım talepleri varsayılan olarak yasaktır; çakışmanın her iki tarafı `write_scope.conflict`'te kaydedilir.**
