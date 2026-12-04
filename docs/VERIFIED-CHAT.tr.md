# Doğrulanmış sohbet (S-5, Ayrıntı 3.19)

Translations: [English](VERIFIED-CHAT.md) · [Русский](VERIFIED-CHAT.ru.md) · [中文](VERIFIED-CHAT.zh.md) · [Türkçe](VERIFIED-CHAT.tr.md).

Bir sohbet yanıtı kullanıcıya **yalnızca** doğrulanabilir kanıtla birlikte
sunulursa **iletilir**. Kanıt olmadan — nazik bir ret ve yanıt metni
sonuca da CLI çıktısına da girmez. Bu bir "yalnızca kanıtla yanıtla" politikasıdır,
modeli sözle dürüst olmaya zorlama girişimi değildir.

Genel API: `agent-steward/core`'dan `verifyChatAnswer(input, options?)`
(kaynak — `src/core/verified-chat.ts`). Modül saftır: DB, disk,
ağ okumaz, komut çalıştırmaz ve `@opencode-*` içe aktarmaz.

## Karar formatı

```json
{
  "kind": "verified-chat",
  "version": "1.0",
  "format": "agent-steward.verified-chat",
  "methodologyUrl": "https://github.com/DeadSno/agent-steward/blob/main/docs/VERIFIED-CHAT.md#methodology",
  "delivered": true,
  "answer": "Gösterilebilecek yanıt",
  "refusal": null,
  "accepted": { "gates": 1, "sources": 0, "recipes": 0 },
  "evidenceCount": 1,
  "reasons": []
}
```

| Alan | Anlamı |
| --- | --- |
| `delivered` | Yalnızca yanıt iletildiğinde `true` |
| `answer` | Yanıt metni veya ret durumunda `null` |
| `refusal` | Ret nedeni veya `null` |
| `accepted.gates` | Kabul edilen nesnel kapılar |
| `accepted.sources` | Kabul edilen kaynak referansları |
| `accepted.recipes` | Kabul edilen kapıdan geçmiş tarifler (S-4) |
| `evidenceCount` | Ne kadar kanıt sunulduğu |
| `reasons` | Kanıtın neden kabul/red edildiği; başarıda boş |

## Kanıt türleri

### `gate` — nesnel kapı

```json
{
  "kind": "gate",
  "source": "test-open-spec.mjs",
  "command": "node test-open-spec.mjs",
  "passed": true,
  "objective": true,
  "recordedAt": "2026-11-24T10:00:00.000Z",
  "commit": "9db0d75"
}
```

Yalnızca `passed: true` **ve** `objective: true` kabul edilir; boş olmayan
`source`/`command`, geçerli bir ISO tarihi ve (verilmişse) en az 7 karakterlik
onaltılık bir commit ile. Bu en güçlü kanıt türüdür: karar kod tarafından verilmiştir.

### `source` — kaynak referansı

```json
{
  "kind": "source",
  "source": "docs/OPEN-SPEC.md",
  "locator": "#methodology",
  "quote": "Yanıtın dayandığı birebir alıntı.",
  "checkedAt": "2026-11-24T10:05:00.000Z"
}
```

Bir yol/URL, bağlantı veya satır numarası, birebir alıntı ve ISO kontrol tarihi gerektirir.

### `recipeId` — kapıdan geçmiş tarif

`recipeId` verilirse, S-4 kütüphanesinden `verifyRecipe()` çağrılır. Bir tarif
yalnızca YAML'ı geçerliyse ve bildirilen kapılar nesnel onaylara
sahipse kanıt sayılır. Örnek: `recipeId: "open-spec"`.

## Ret politikası

- hiç kabul edilmiş kanıt yok — ret;
- sunulan **herhangi bir** kanıt geçersiz — tam ret (doğrulanmamış girdiye
  kısmi güven yok);
- `objective: false` (modelin öz değerlendirmesi) kanıt sayılmaz;
- bilinmeyen kanıt türü, boş tarif, bozuk tarih veya yanlış
  commit — ret;
- `options.minEvidence` (varsayılan `1`) kabul edilen kanıt sayısı için eşiği belirler;
  geçersiz değer bir doğrulama hatasıdır.

Ret durumunda `answer` `null`'dır ve neden ilk `reasons`'tan gelir. CLI'de
neden `stderr`'a yazdırılır ve yanıt metni hiç yazdırılmaz.

<a id="methodology"></a>

## Methodology / Metodoloji

1. Yanıt formüle edilir ve dayandığı kanıtlar listelenir.
2. Her kanıt biçim ve nesnellik (kapı) açısından,
   ya da yol/bağlantı/alıntı varlığı (kaynak) açısından, ya da `verifyRecipe()` aracılığıyla kontrol edilir.
3. Tüm kanıtlar kabul edilirse ve sayıları eşiğin altında değilse — yanıt
   iletilir; aksi halde — yanıt metni olmadan gerekçeli ret.

### Dürüst sınırlamalar

- Doğrulayıcı **kaynağı yeniden okumaz** ve alıntının
  belirtilen bağlantıdaki dosyada gerçekten var olduğunu kanıtlamaz. Kanıtın
  yapısını kontrol eder. Bu çağıranın sorumluluğundadır; sıkı kontrol için
  komutlu nesnel bir kapı kullanın.
- Kanıt, `recordedAt`/`checkedAt` tarihindeki bir anlık görüntüdür, o commit'teki
  kodun hâlâ güncel olduğunun garantisi değildir.
- S-4'ten bir tarif, kapı komutunu yeniden çalıştırarak değil,
  kaydedilmiş kanıtlara göre doğrulanır.
- Modül modeli çağırmaz ve yanıt metninin esas olarak doğru olup olmadığını bilmez:
  **gerekçelerin** varlığını ve kalitesini kontrol eder, anlamı değil.

## CLI

```bash
agent-steward chat verify answer.json --json
agent-steward chat verify answer.json
```

Çıkış kodları: `0` — yanıt iletildi, `1` — ret/bozuk veri, `2` — geçersiz
argümanlar. Dosya, `answer`, `evidence` ve isteğe bağlı `recipeId` alanlarını
içeren bir JSON nesnesidir.
