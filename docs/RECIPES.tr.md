# Kapıyı geçen tarifler (S-4)

Translations: [English](RECIPES.md) · [Русский](RECIPES.ru.md) · [中文](RECIPES.zh.md) · [Türkçe](RECIPES.tr.md).

Bir tarif, «örnekler güzel olduğu için» var olan bir kod parçası değildir. Bir pipeline YAML'ı **ve kapısının gerçekten geçtiğine dair objektif kanıttır**. Kitaplık yalnızca `verifyRecipe()` sınavından geçen tarifleri içerir: geçerli YAML, bir adımda bildirilen `qualityGate` ve tarih ile commit içeren eşleşen `objective: true` / `passed: true` kaydı.

`agent-steward/core` şu işlevleri dışa aktarır: `listRecipes()`, `getRecipe()`, `verifyRecipe()`,
`verifyRecipeById()` ve `verifyAllRecipes()`. CLI aynı kitaplığı sunar:

```bash
agent-steward recipes list --json
agent-steward recipes list --task-type routing --json
agent-steward recipes verify --json
agent-steward recipes verify open-spec
```

`recipes verify` yalnızca bildirilen her kapı kanıtla kapsandığında 0 ile çıkar.
Bilinmeyen bir kimlik, değiştirilmiş bir kapı veya kapsanmamış bir `qualityGate`
1'i, hatalı CLI bağımsız değişkenleri ise 2'yi döndürür.

## Kitaplık biçimi

| Alan | Anlamı |
|---|---|
| `kind`, `version`, `format` | `recipe-library`, `1.0`, `agent-steward.gate-passed-recipes` |
| `recipeCount` / `recipes` | Kayıt sayısı ve kayıtların kendisi (`id` göre sıralanır) |
| `recipes[].id`, `title`, `taskType`, `description`, `tags` | Kararlı kimlik ve amaç |
| `recipes[].yaml` | Eksiksiz `opencode.pipeline.yaml` belgesi (`parsePipelineYaml` ile doğrulanır) |
| `recipes[].gates[]` | Her objektif kapı için bir kayıt: `stepId`, `command`, `evidence` |
| `gates[].evidence` | `command`, `passed: true`, `objective: true`, `source`, `recordedAt`, isteğe bağlı `commit` |
| `methodologyUrl` | Bu bölüme bağlantı; her zaman doğrulama sonucunun yanında |

## Dahil edilen tarifler

| id | Görev türü | Objektif kapı | Kanıt commit'i |
|---|---|---|---|
| `open-spec` | `pipeline-spec` | `node test-open-spec.mjs` | `9db0d75` (S-1) |
| `capability-router` | `routing` | `node test-router.mjs` | `bb9f567` (S-2) |
| `reliability-scorecard` | `metrics` | `node test-scorecard.mjs` | `16e5606` (S-3) |

Gece çalıştırılan `opencode.pipeline.yaml` örneği kitaplığa **bilinçli olarak** dahil
edilmemiştir: `npm test` kapısı şu anda ilgisiz profil taban çizgileri nedeniyle
başarısız oluyor (B-3.1), bu yüzden onu kapıyı geçmiş saymak dürüst olmaz.

<a id="methodology"></a>

## Metodoloji

1. **Önce kanıt, sonra anlatı.** Bir tarif ancak kaydedilmiş bir kapı geçişiyle
   kabul edilir. Doğrulayıcı `passed === true` ve `objective === true` ister;
   modelin «çalıştı» demesi kanıt değildir.
2. **Komut özdeşliği.** `gates[].command`, YAML içindeki `steps[].qualityGate` ile
   ve `evidence.command` ile eşit olmalıdır. Boşluklar normalize edilir; anlam
   tahmin edilmez.
3. **Yetim kapı yok.** YAML'de bulunan her `qualityGate` için eşleşen bir kanıt
   kaydı olmalıdır. Kanıtsız yeni bir kapı eklemek `verifyRecipe()` çağrısını
   başarısız kılar.
4. **Saf ve deterministik.** `verifyRecipe()` YAML'ı paylaşılan ayrıştırıcıyla
   okur, bağımsız değişkenleri dışında veritabanı veya disk erişimi yapmaz, komut
   çalıştırmaz, girdileri değiştirmez ve CI çıktılarına uygun kararlı JSON üretir.
5. **Anlık görüntü, canlı iddia değil.** Gömülü kanıt, 24.11.2026 tarihinde bilinen
   bir commit'te geçen bir kapıyı kaydeder. Doğrulayıcı *tarif ile kanıtının
   uyumlu olduğunu* kanıtlar; komutu yeniden çalıştırmaz. Hedef projede ona
   güvenmeden önce kapıyı orada yeniden çalıştırın. `docs/RELIABILITY.md`, gerçek
   çalışmalarda olan biteni bildirir.

Yeni tarifler, birleştirilmiş bir değişiklikten gelen gerçek kapı sonucu ve hem
normal yolu hem de değiştirilmiş bir kopyayı sınayan `test-recipes.mjs` içindeki
bir testle eklenir. `test-docs.mjs`, test sayaclarını ve modül listelerini eşit
tutar.

## Akıllı tarifler / kendini yapılandıran pipeline'lar (ST-47)

Seçim ve üretim saf ve isteğe bağlıdır. Zamanlayıcıya, veritabanına veya işletim
sistemine hiçbir şey yazılmaz: `generateSmartRecipePipeline()` sonucu,
`planPipelineApply()` öğesinden gelen bir `PipelineApplyPlan` olduğundan, arayan
taraf uygulamaya karar vermeden önce hangi görevlerin **oluşturulacağını /
güncelleneceğini** tam olarak görür.

- `recipeSelectionCriteria(history)`, `first_pass_rate` değerini yalnızca açık
  ilk deneme sinyali olan çalışmalardan (`firstPass` veya `success` artı
  `attempts`/`retries`) türetir. Böyle veri yoksa alan `null` (sıfır değil) olur ve
  dürüst gerekçeler geri dönüşü açıklar. Düz bir dizi veya `RunMemory` kabul eder.
- `smartRecipeConfig(history)`, `RecipeConfig` değerini uyarlar: yüksek ilk geçiş
  oranı (`>= 0.9`, örnek `>= 3`) `fast`, düşük (`< 0.5`) `thorough` seçer. Seçilen
  strateji `defaults` içindeki zaman aşımını, yeniden denemeleri ve önceliği
  belirler.
- `selectSmartRecipe(history, { taskType })` yalnızca kapıyı geçen tarifleri
  değerlendirir ve eşitlikleri kimliğe göre çözer; böylece sonuç deterministiktir.
  Bilinmeyen görev türleri, sessizce tarif uydurmak yerine nedeniyle `ok: false`
  döndürür.
- `buildPipelineFromRecipe(recipe, config)`, tarif YAML'ını yeni varsayılanlarla
  yeniden serileştirir ve **her `qualityGate` değerini dokunmadan bırakır**, böylece
  kaydedilen kapı kanıtı geçerli kalır. Üretilen YAML döndürülmeden önce
  `parsePipelineYaml()` üzerinden gidiş-dönüş doğrulamasından geçer.
- `generateSmartRecipePipeline()` seçim → oluşturma → dry_run zincirini kurar ve
  her aşama için `reasons` döndürür. `executePipelineApply()` işlevini asla
  çağırmaz.

`test-recipes.mjs` (60 kontrol) ile doğrulanır: YAML geçerliliği, kapı/komut
özdeşliği, kanıt alanları, değiştirilemezlik, deterministik çıktı, kurcalama
durumları, CLI sözleşmesi, ilk geçiş seçimi ve yinelenebilir dry_run tekrarı.
