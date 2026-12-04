# Güvenilirlik Skor Kartı (S-3)

Translations: [English](RELIABILITY.md) · [Русский](RELIABILITY.ru.md) · [中文](RELIABILITY.zh.md) · [Türkçe](RELIABILITY.tr.md).

İngilizce versiyonu [RELIABILITY.md](RELIABILITY.md) dosyasında.

Bir modelin başarılı olduğunu iddiası asla skoru yükseltmez. `agent-steward/core`, `buildReliabilityScorecard()` işlevini dışa aktarır. CLI, kod yazmadan aynı metriği sunar:

```bash
agent-steward scorecard reliability.json --json
agent-steward scorecard reliability.json
```

Girdi JSON tek bir nesnedir:

```json
{
  "runs": [
    { "taskName": "build", "status": "success", "startedAt": "2026-11-24T10:00:00Z", "tokens": 1000, "costUsd": 0 }
  ],
  "gates": [
    { "taskName": "build", "passed": true, "objective": true, "attempts": 1, "source": "test-build.mjs" },
    { "taskName": "review", "passed": true, "objective": true, "escalated": true },
    { "taskName": "review", "passed": true, "objective": false }
  ]
}
```

- `runs`, tasarruf defteriyle aynı şekle sahiptir (`SavingsRecord`).
- `gates[].objective: true`, kararın kod tarafından üretiltiği anlamına gelir (komut, test veya kaynak kontrolü). Kendiraporlar için bunu atlayın veya `false` olarak ayarlayın: `gates.total` / `gates.subjective` içinde sayılır ancak skor dışında tutulur.
- `attempts` isteğe bağlıdır; `1` (veya yokluk) ilk denemede başarılı olduğu anlamına gelir.
- `escalated` isteğe bağlıdır (ST-60.2). Bir hedef kapi/eskalasyon gerektiren objektif kapiyi işaretler (`executor: "cloud"` veya `routeReason` içindeki `escalated-to:`), `src/core/self-analysis.ts` ile eşleşir. Yalnızca `escalationRate`'i etkiler, asla `score`'u etkilemez.

## Çıktı

| Alan | Anlamı |
|---|---|
| `kind`, `version`, `format` | `scorecard`, `1.0`, `agent-steward.reliability-scorecard` |
| `gates.objective` / `gates.subjective` | Code-verified outcomes / self-reports |
| `gates.passRate`, `gates.firstPassRate` | `passed / objective`, first-pass successes / `objective` |
| `gates.byTask` | Deterministic per-task breakdown (by objective count, then name) |
| `tokens.counted` / `tokens.saved` / `tokens.paid` | Completed runs with tokens / counterfactual tokens / paid tokens |
| `tokens.savedShare` | `saved / counted` |
| `savings` | [SAVINGS.md](SAVINGS.md) üzerindeki tam tahmin (`kind: "estimate"`) |
| `escalationRate` | Escallated objective gates / objective gates (`0` with no gates); not part of `score` |
| `verificationCostUsd` | Cost of unique gate/eval checks, taken from `savings` (dedup by input) |
| `netEconomyUsd` | `savedUsd - totalCostUsd - verificationCostUsd`, taken from `savings` (no second formula) |
| `score` | `0..100` or `null` when there are fewer than 3 objective gates |
| `confidence` | `low` / `medium` / `high` by sample size |
| `sampleSize` | Number of objective gates, savings runs and counted tokens |
| `methodologyUrl` | Link to this section, always present next to the metric |

<a id="methodology"></a>

## Metodoloji

```
score = round(100 × (0.7 × gatePassRate + 0.3 × savedTokenShare))
```

1. **Yalnızca objektif kapılar sayılır.** `objective` tam olarak `true` olmalıdır. Kod doğrulayıcısı olmayan bir kapi subjektif olarak kaydedilir ve skoru yükseltemez.
2. **İlk deneme gizlenmez, bildirilir.** Yeniden denemeler sonrası başarılık hala `passed` olarak sayılır ancak `firstPassRate`'i düşürür; iki sayı da yayımlanır.
3. **Tokenler bir tahmindir.** `tokens.saved`, `savings.ts` içindeki contrfaktiften gelir: tokenleri olan ancak kaydedilen maliyeti olmayan çalışmalar referans bulut oranı ile fiyatlandırılır. Bu muhasebe değildir — önbellekler, abonelikler ve indirimler görünmez. `savings` bölümü her zaman `kind: "estimate"`dır ve `docs/SAVINGS.md#methodology` bağlantısına sahiptir.
4. **Örneklem yoksa skor yok.** `MIN_OBJECTIVE_GATES_FOR_SCORE` (3) dan az objektif kapi olduğunda `score` `null` ve `confidence` `low`dur. Bir veya iki kendi raporunuzun geçmesi güvenilirlik kanıtı değildir.
5. **Deterministik ve saf.** İşlev veritabanını, saati, işletim sistemini veya ağı okumaz, girdilerini değiştirmez ve diff ve CI eşyaları için uygun stabil JSON üretir.
6. **Ekonomi tek yerde kalır (ST-60.2).** `verificationCostUsd` ve `netEconomyUsd`, `computeSavings()` tarafından kopyalanır; skorkart asla net formülü yeniden türemez. Benzersiz kontrolleri [SAVINGS.md](SAVINGS.md) yapıldığı şekilde tam olarak fiyatlandırmak için `verificationChecks`, `verificationCostPerCheckUsd` ve `verificationCacheMaxEntries` seçenekleri ile geçirin.
7. **Eskalasyon bildirilir, puanlanmaz (ST-60.2).** `escalationRate`, `escalated` olarak işaretlenmiş objektif kapıların payıdır; skorun yanında yayımlanır ancak skoru değiştirmez.

Formül, `test-scorecard.mjs` tarafından sabit veriler üzerinde doğrulanır, boş girdi, örneklem büyüklük eşiği ve CLI sözleşmesi dahil.

## Bu nedenle bu bir model self-rating değildir

Bir LLM her zaman "tests passed" diyebilir. Skor kartı bu cümleyi görmez. Bir doğrulayıcıdan (`objective: true`) kapi sonucu ve çalışma düzeyinde token bilgisi gerekir. Açık işlem hattı spesifikasyonu ([OPEN-SPEC.md](OPEN-SPEC.md)), kapıların olmasının *niyetini* tanımlar; bu skor kartı gerçekte ne olduğunu bildirir.
