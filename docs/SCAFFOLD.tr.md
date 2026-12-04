# Kapalı kalite kapısı geçmiş reçetelerden keşleme (Ayrıntı 3.19 / S-6)

Translations: [English](SCAFFOLD.md) · [Русский](SCAFFOLD.ru.md) · [中文](SCAFFOLD.zh.md) · [Türkçe](SCAFFOLD.tr.md).

Bu belgenin İngilizce versiyonu [SCAFFOLD.md](SCAFFOLD.md) dosyasındadır.

Tek bir komut, zaten objektif kalite kapısını geçmiş bir reçetten minimal bir proje oluşturur. Reçete [RECIPES.md](RECIPES.md) kütüphanesinden alınır; yazılmadan önce `verifyRecipe()` ile yeniden kontrol edilir, bu yüzden “örnek olmak üzere örnek” içerik yeni bir check-out’a düşmez.

<a id="methodology"></a>

## Kullanım

```sh
agent-steward scaffold open-spec --out ./my-project
agent-steward scaffold capability-router --out ./my-project --json
agent-steward scaffold reliability-scorecard --out ./my-project --force
```

`agent-steward/core`'daki genel API:

```js
import { scaffoldFromRecipe, scaffoldFromRecipeId } from "agent-steward/core";
const result = scaffoldFromRecipeId("open-spec", "./my-project");
```

CLI çıkış kodları: `0` — proje oluşturuldu, `1` — received bulunamadı/denetimi geçmedi veya dosyalar zaten mevcut, `2` — geçersiz argümanlar (`--out` yok).

## Oluşturulan Dosyalar

| Dosya | İçerik |
|---|---|
| `opencode.pipeline.yaml` | Reçetenin pipeline YAML'ı değişiklik yok |
| `README.md` | Reçetenin açıklaması, kalite kapısı kanıt tablosu, kontrol komutları, metodoloji |
| `verify-gates.mjs` | `child_process` üzerinden kalite kapısı komutlarının bağımsız çalıştırılması (veritabanı ve eklenti olmadan) |

`includeGateScript: false`, `verify-gates.mjs` oluşturmasını devre dışı bırakır.

## Güvenlik Kuralları

- Yazılmadan önce reçete `verifyRecipe()`'den geçmelidir: tüm beyan edilen kalite kapıları `objective/passed` kanıta sahip olmalıdır, komutlar `qualityGate` ile eşleşmeli, tarihler doğru olmalı ve kanıta sahip olmayan pipeline adımları reddedilmelidir.
- Mevcut dosyalar üzerine yazılmaz. Belli bir `overwrite: true` seçeneği veya `--force` bayrağı gerekir — böylece keşleme kullanıcı değişikliklerini yok etmez.
- Hedef yol özyinelemeli olarak oluşturulur; sonuç mutlak yol ve yazılan dosyaların sıralanmış listesini içerir.
- Oluşturulan dosyalar geçerli zamanı içermemelidir: aynı reçete bayt bazında aynı sonucu verir (determinizm testiyle doğrulanır).

## Dolaylı Sınırlama

Kalite kapısı kanıtları, received yayınlanıldığı anın objektif çalıştırmasının bir anlık görüdür, mevcut makinede çalışabilirlik garanti değildir. `verify-gates.mjs` komutları yeniden çalıştırır, ancak kurulu bağımlılıklar yoksa çalıştırma başarısız olabilir: bu ortam eksikliğidir, received’i yargılamaz. Keşleme gerçek çalıştırma sonuçlarını kopyalamaz ve kalite kapılarının yeniden denetlendiğini zannetmez.
