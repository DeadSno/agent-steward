# Kod olarak pipeline

Translations: [English](PIPELINE.md) · [Русский](PIPELINE.ru.md) · [中文](PIPELINE.zh.md) · [Türkçe](PIPELINE.tr.md).

`opencode.pipeline.yaml` tüm bir iş akışını — tetikleyicileri, DAG bağımlılıklarını, varsayılanları ve matris fan-out'ı — tek bir gözden geçirilebilir dosya olarak tanımlar. Planlayıcı bunu doğrular, her adımı bir görev haline getirir ve idempotent biçimde uygular.

- [Dosya biçimi](#file-format)
- [Adımlar ve bağımlılıklar](#steps-and-dependencies)
- [Artifact tazeliği kontrolü](#artifact-tazeligi-kontrolu)
- [Tetikleyiciler](#triggers)
- [Varsayılanlar](#defaults)
- [Matris fan-out](#matrix-fan-out)
- [Doğrula, açıkla, uygula, dışa aktar](#validate-apply-export)
- [Uygulama semantiği](#apply-semantics)
- [Ajan araçları](#agent-tools)
- [Doğrulama kuralları](#validation-rules)
- [Sınırlamalar](#limitations)

Çalışmaya hazır bir örnek [`opencode.pipeline.yaml`](../opencode.pipeline.yaml) dosyasında yer alıyor.

## Dosya biçimi

```yaml
version: 1
name: nightly-release
description: Lint, test and build the repository every night.

defaults:
  timeoutSeconds: 1800
  retryCount: 1
  retryDelay: 120

steps:
  - id: lint
    schedule: "0 2 * * *"
    prompt: Run the linter and fix what it reports.
    qualityGate: npm run lint

  - id: test
    needs: [lint]
    trigger: dag
    prompt: Run the tests and fix failures.
    qualityGate: npm test
```

| Alan | Gerekli | Anlam |
| --- | --- | --- |
| `version` | evet | Biçim sürümü. `1` olmalıdır. |
| `name` | evet | Boru hattı adı, 1–120 karakter: harf, rakam, boşluk, `.`, `_`, `-`. |
| `description` | hayır | İnsanlar için serbest biçimli metin. |
| `defaults` | hayır | Her adımın devraldığı değerler (bkz. [Varsayılanlar](#defaults)). |
| `steps` | evet | 1–200 adım. |

Her adım bir planlayıcı görevine dönüşür. Adım `name` değerini belirlemedikçe, görev
`<pipeline> <step id>` adını alır — örneğin `nightly-release test`. Ad, normal
görev adı kurallarını (harf, rakam, boşluk, `.`, `_`, `-`) geçmelidir; bu nedenle
pipeline adlarını ve adım kimliklerini makul ölçüde kısa tutun.

## Adımlar ve bağımlılıklar

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | string | Kararlı adım kimliği, 1–64 karakter. Pipeline içinde benzersiz, büyük/küçük harf duyarlı değil. |
| `name` | string | Görev adı üstbilgisi. Varsayılan: `<pipeline> <id>`. |
| `prompt` | string | Ajant komutu. Zorunlu ve boş olamaz. |
| `needs` | string[] | Önce başarıyla bitirmesi gereken adım kimlikleri. `dependsOn` olarak dönüşür. |
| `schedule` | string | `trigger: cron` için cron ifadesi. |
| `trigger` | enum | `cron` (varsayılan), `once`, `dag`, `file`, `git`, `mcp-event`. |
| `runAt` | string | `trigger: once` için ISO-8601 başlangıç zamanı. |
| `qualityGate` | string | Çalıştırmanın başarılı olup olmadığını belirleyen komut. |
| `artifacts` | object[] | Gate'ten sonra doğrulanan isteğe bağlı çıktı beklentileri (bkz. [Artifact tazeliği kontrolü](#artifact-tazeligi-kontrolu)). |
| `beforeScript` / `afterScript` | string | Ajant çalıştırmasının etrafındaki hook'lar. |
| `model` | string | `provider/model` (isteğe bağlı olarak `provider/model#variant`). |
| `priority` | integer | 0–10, yüksek olanlar önce çalışır. |
| `timeoutSeconds` | integer | Kesin zaman aşımı süresi, en az 1. |
| `retryCount` / `retryDelay` | integer | Yeniden denemeler (≥ 0) ve aralarındaki gecikme. |
| `workingDirectory` | string | Adımın çalışma dizini. |
| `workspaceId` | string | Bir çalışma alanı içinde çalıştır. `matrix` ile birleştirilemez. |
| `allowedTools` / `deniedTools` | string[] | Adım başına araç politikası. Boş olmayan `allowedTools`, izin listesi (allowlist) anlamına gelir. |
| `matrix` | object | Adımı çalışma alanları üzerinde dağıt (bkz. [Matrix fan-out](#matrix-fan-out)). |
| `timezone` | string | IANA zaman dilimi, örn. `Europe/Moscow`. |
| `notBefore` / `notAfter` | string | Lansman penceresi `HH:MM` biçiminde; `notAfter` daha erken olabilir (gece yarısı sınırını aşar). |
| `activeDays` | integer[] | İzin verilen hafta içi günleri, `0` = Pazar. |
| `windowPolicy` | enum | Pencere dışında: `skip`, `postpone` (varsayılan) veya `run`. |

Bağımlılıklar deklarattır: `needs` içinde listelenen bir adım, her bağımlılığın en son çalıştırması başarılı olduktan sonra yalnızca başlar. Döngüler, bilinmeyen kimlikler ve kendine referanslar hiçbir şey oluşturulmadan önce reddedilir.

Kendi tetikleyicisi olmayan bir adım `trigger: dag` kullanır:

```yaml
steps:
  - id: lint
    schedule: "0 2 * * *"
    prompt: Lint the repository.

  - id: test
    needs: [lint]
    trigger: dag
    prompt: Run the tests.
```

`dag` adımları, matrix ebeveynleri gibi yalnızca bağımlılık görevleri olarak saklanır (`triggerType: "file"` ve boş bir
schedule ile): DAG motoru bunları başlatır, OS planlayıcısı değil.
`needs` alanları boş olamaz; aksi hâlde hiç çalışmazlardı.

### Artifact tazeliği kontrolü

`test -f report.md` gibi bir gate dünün dosyasında da geçebilir. `artifacts` bildirirseniz sarmalayıcı, kullanıcı gate'inden **sonra** raporun bu çalıştırmaya ait olduğunu doğrular:

```yaml
steps:
  - id: report
    schedule: "0 8 * * *"
    prompt: reports/daily.json dosyasına runId, period ve sonucu yaz; runId'yi AGENT_STEWARD_RUN_ID'den al.
    qualityGate: test -f reports/daily.json
    artifacts:
      - path: reports/daily.json
        format: json
        stampField: runId
        periodField: period
```

Sarmalayıcı `AGENT_STEWARD_RUN_ID` ve `AGENT_STEWARD_RUN_STARTED_AT` değerlerini hem ajana hem gate'e aktarır. Doğrulayıcı (`src/core/artifact-freshness.ts`, CLI: `src/core/artifact-freshness-cli.ts`) dosyanın varlığını, mtime'ın çalıştırma başlangıcından eski olmadığını, damganın mevcut runId ile eşleştiğini ve (belirtilirse) dönemi kontrol eder. `artifact-ledger/` içindeki SHA-256 defteri önceki çalıştırmanın dosyasının birebir kopyasını da engeller; meşru raporlar aynı olabiliyorsa `allowUnchangedHash: true` kullanın. Çıkış kodu 3 şüpheli geçiş (partial/karantin), 2 fail closed anlamına gelir. Alan yoksa davranış değişmez.

## Tetikleyiciler

| `trigger` | Requires | Davranış |
| --- | --- | --- |
| `cron` (varsayılan) | Adımdaki `schedule` veya varsayılanlar | Yerel işletim sistemi planlayıcısıyla kaydedilir. |
| `once` | `runAt` (ISO-8601) | Belirtilen anda bir kez çalışır; `schedule` yoksayılır. |
| `dag` | boş olmayan `needs` | Bağımlılıklar başarılı olduktan sonra DAG motoru tarafından başlatılır; `schedule` yoksayılır. |
| `file`, `git`, `mcp-event` | — | Doğrulayıcı tarafından kabul edilir, ancak bkz. [Limitations](#limitations). |

Cron ifadeleri, düzenli görevlerle aynı ayrıştırıcıyı kullanır: beş alan, listeler, aralıklar,
adım, ay ve hafta içi gün adları, `@every 15m`, `L` ve `FRI#3`. Doğrulayıcı bu ayrıştırıcıyı
çeker, böylece geçersiz bir ifade uygulanmadan önce raporlanır.

Tek seferlik bir boru hattı adımı:

```yaml
steps:
  - id: deploy
    trigger: once
    runAt: "2026-11-20T22:40:00+03:00"
    prompt: Deploy the current main branch.
```

## Varsayılanlar

`defaults`, alanı kendisi belirlemediği her adım tarafından miras alınır. Desteklenen
anahtarlar: `schedule`, `trigger`, `model`, `priority`, `timeoutSeconds`, `workingDirectory`,
`retryCount`, `retryDelay`, `allowedTools`, `deniedTools`, `timezone`.

Varsayılanlar `matrix`, kalite kapılarını, hook'ları, lansman pencerelerini veya
`workspaceId`'yi içermez — bunları adım başına ayarlayın. `defaults` altında bilinmeyen
anahtarlar uyarı üretir böylece yazım hataları görünür olur.

## Matrix fan-out

`matrix` içeren bir adım matrix ebeveyni olur: her çalışma alanı için bir klon, düzenli
matrix göreviyle aynı strateji, hata modu, eşzamanlılık ve agregasyon.

```yaml
steps:
  - id: deploy
    schedule: "0 3 * * *"
    prompt: Build, test and deploy this repository.
    matrix:
      workspaces: [frontend, backend]
      strategy: parallel
      failureMode: continue
      concurrency: 2
      aggregation: summary
      createAggregator: true
```

| `matrix` alanı | Varsayılan | Anlam |
| --- | --- | --- |
| `workspaces` | required | Çalışma alanası adları veya kimlikleri; boş olmayan ve benzersiz. |
| `strategy` | `parallel` | `sequential`, öncekinden sonra bir sonraki klonu başlatır. |
| `failureMode` | `continue` | `stop`, ilk başarısızlıktan sonra kalan klonları iptal eder. |
| `concurrency` | unlimited | Aynı anda çalışan maksimum klon sayısı. |
| `aggregation` | `summary` | `summary`, ebeveyn için tek bir toplu kayıt yazar. |
| `createAggregator` | `false` | Ayrıca `<parent>-matrix-complete` oluşturur. |

Çalışma alanası adları dosya uygulandığında çözülür. Bilinmeyen bir ad uyarı üretir ve adım uygulama zamanında reddedilir; bu yüzden önce çalışma alanaları oluşturun (veya kimliklerini kullanın). `matrix`, aynı adımda `workspaceId` ile birleştirilemez.

## Doğrula, uygula, dışa aktar

CLI, paketle birlikte gelir (`agent-steward` ikili):

```bash
agent-steward pipeline validate opencode.pipeline.yaml
agent-steward pipeline describe opencode.pipeline.yaml --json
agent-steward pipeline apply opencode.pipeline.yaml --dry-run
agent-steward pipeline apply opencode.pipeline.yaml
agent-steward apply -f opencode.pipeline.yaml
agent-steward pipeline export --pipeline nightly-release
agent-steward pipeline export --pipeline nightly-release --out opencode.pipeline.yaml
```

| Komut | Bayraklar | Sonuç |
| --- | --- | --- |
| `pipeline validate <file>` | `--json` | Analiz eder ve doğrular; hiçbir görevi değiştirmez. |
| `pipeline describe <file>` | `--json` | [açık pipeline spec](./OPEN-SPEC.md)'i yazar: DAG, kapılar, bütçeler. |
| `pipeline apply <file>` | `--dry-run`, `--json` | Görevler oluşturur ve günceller; `--dry-run` yalnızca planı yazdırır. |
| `apply -f <file>` | `--dry-run`, `--json` | `pipeline apply`'ın GitOps takma adı; `--file` de kabul edilir. |
| `pipeline export` | `--pipeline <name>`, `--out <file>` | YAML'i görevlerden yeniden oluşturur; `--out` verilmedikçe stdout'a yazılır. |

Çıkış kodları: `0` başarı, `1` doğrulama/uygulama hataları (veya export'ta bilinmeyen bir pipeline),
`2` hatalı argümanlar. Okunabilir çıktı Rusça'dır; kararlı makine çıktısı için `--json` ekleyin.

`validate --json` şu şekilde döner:

```json
{ "ok": true, "errors": [], "warnings": [], "steps": 3 }
```

`apply --json` plan özeti döndürür:

```json
{
  "pipeline": "nightly-release",
  "dryRun": false,
  "creates": ["nightly-release build"],
  "updates": ["nightly-release test"],
  "unchanged": ["nightly-release lint"],
  "stale": []
}
```

## Semantik uygula

Apply, körümden yazma değil, üç yönlü bir diff'tir:

1. Bu pipeline'ın görevleri, tanımlarında saklanan `pipelineName` + `pipelineStepId` işaretçileriyle eşleştirilir. Eşleştirme büyük/küçük harf duyarsızdır.
2. Eşleşen görevi olmayan bir adım **oluşturulur**.
3. Anlamlı alanları değişen bir adım **güncellenir**; karşılaştırma zaman planlamasını, prompt'u, tetikleyiciyi, DAG bağımlılıklarını, modeli, matrisi, kapıları, hook'ları, araç politikasını, lansman penceresini ve pipeline işaretçilerini kapsar.
4. Tanımı birebir aynı olan bir adım **değişmez** ve dokunulmaz.
5. Dosyada artık yer almayan aynı pipeline'a ait bir görev **eski** olarak raporlanır. Otomatik olarak silinmez — elle silin veya adımı dosyaya geri getirin.

Pipeline işareti taşımayan görevler asla okunmaz, güncellenmez veya silinmez.
`apply` iki kez üst üste çalıştırılması güvenlidir: ikinci çalıştırmada her adım için `unchanged` raporlanır.

`name` adının yeniden adlandırılması yeni bir pipeline kimliği başlatır. Eski görevler eski işaretçilerini korur, bu nedenle eşleşmezler, stale olarak raporlanmazlar ve elle kaldırılmalıdır.

`export` haritayı tersine çevirir: `needs` değerini `dependsOn`'dan, `matrix.workspaces` değerini `matrix.workspaceIds`'den ve tetikleyiciyi `triggerType`'den geri yükler.
Takvim planı, izleme yolu ve boş olmayan `dependsOn` içeren bir `file` görevi `trigger: dag` olarak dışa aktarılır. Pipeline dışına işaret eden bağımlılıklar uyarı vererek atlanır ve varsayılan `<pipeline> <step>` adı atlanır.

## Agent araçları

| Araç | Argümanlar | Ne yapar? |
| --- | --- | --- |
| `pipeline_validate` | `path?`, `source?` | Bir dosyayı veya satır içi YAML'ı doğrular. Pipeline adını, adım sayısını, hataları ve uyarıları döndürür. |
| `pipeline_apply` | `path?`, `source?`, `dryRun?` | Idempotent oluşturma/güncelleme. `dryRun: true` yalnızca farkı raporlar. |
| `pipeline_export` | `pipeline` | Pipeline'ı YAML olarak ve uyarılarla döndürür. |

`pipeline_apply`, `pipeline.apply` eylemiyle bir denetim kaydı yazar. `path` veya `source` değerlerinden birini geçin; ikisi de geçilmezse araç açık bir hata döndürür.

## Doğrulama kuralları

Geçerlilik asla hata fırlatmaz: `{ ok, errors, warnings }` döndürür; burada her sorun bir `path` (örneğin `steps[2].schedule`) ve okunabilir bir mesaj içerir. Hatalar uygulanır; uyarılar uygulanmaz.

| Alan | Kural |
| --- | --- |
| Format | En fazla 1 MiB'lık YAML, tekrarlanan anahtarlar reddedilir, takma adlar 100 ile sınırlıdır. |
| `version` | Tam olarak `1`. |
| `name` | Boş olmayan, ≤ 120 karakter, kontrol karakteri içermeyen, sınırlı alfabe. |
| `steps` | 1–200 giriş. |
| Step `id` | Boş olmayan, ≤ 64 karakter, harf veya rakamla başlamalı; ardından harf, rakam, `.`, `_`, `-`; küçük harf duyarlı olarak benzersiz. |
| `prompt` | Boş olmayan. |
| Görev adı | Açık `name` görev adı doğrulamasını geçmelidir; üretilen adlar küçük harf duyarlı olarak çakışmamalıdır. |
| `needs` | Tekrar yok, kendine atıf yok, her id mevcut olmalı, döngü yok. |
| Cron | Cron adımında `schedule` gerekir; ifade ortak cron analizleyicisiyle ayrıştırılmalıdır. |
| `once` | `runAt` geçerli ISO-8601 olmalıdır. |
| `dag` | `needs` boş olmamalı; `schedule` uyarı ile yoksayılır. |
| Diğer tetikleyiciler | `file`, `git` veya `mcp-event` üzerinde `schedule` uyarı ile yoksayılır. |
| Sayılar | `priority` 0–10; `timeoutSeconds` ≥ 1; `retryCount` ve `retryDelay` negatif olmayan tam sayılar; `concurrency` ≥ 1. |
| Araçlar | `allowedTools` boş olmayan, boş olmayan stringlerden oluşan bir dizi olmalıdır; `deniedTools` stringlerden oluşan bir dizi olmalıdır. |
| Matris | `workspaces` boş olmayan ve benzersiz; geçerli enum değerleri; aynı adımda `workspaceId` yok. |
| Saat dilimi | Geçerli IANA bölge adı. |
| Pencere | `notBefore`/`notAfter` geçerli `HH:MM`; `activeDays` 0–6 arası tam sayılar; `windowPolicy` enum değerlerinden biri. |
| Bilinmeyen anahtarlar | Kök, `defaults`, bir adım ve `matrix` içinde uyarı olarak raporlanır. |

## Sınırlamalar

- **Dosya, git ve MCP-event tetikleyicileri henüz tam olarak ifade edilemez.** Doğrulayıcı tetikleyici adlarını kabul eder, ancak biçimde `watchPath`, glob, git filtreleri veya bir MCP olay adı için alan yoktur. Bu görevler için v1'de `schedule_task` / `update_task` kullanın.
- **Otomatik silme yok.** Kaldırılan adımlar kasıtlı olarak eski görev olarak kalır, böylece kötü bir düzenleme çalışan bir programı yok edemez. Onları elle temizleyin.
- **Biçimde henüz yok:** oturum sürekliliği (`session` / `sessionMaxRuns`), `env` ve sırlar, zincirler (`nextTaskOnSuccess` / `nextTaskOnError`), gelen webhook'lar, `runWhenLoggedOff`, `paused` ve çalışma alanı bazlı `overrides` matrisi. Bunlar için `schedule_task` kullanın veya uygulandıktan sonra yönetin.
- **Bir seferde yalnızca bir profil.** Uygulama ve dışa aktarma işlemleri etkin profilin veritabanına karşı yapılır.
- **Bir boru hattı `name` ile tanımlanır.** Adı değişmez bir anahtar olarak ele alın; adlandırılması eski görev ailesini geride bırakır.
