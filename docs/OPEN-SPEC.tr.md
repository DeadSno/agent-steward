# Açık pipeline spesifikasyonu (S-1)

Translations: [English](OPEN-SPEC.md) · [Русский](OPEN-SPEC.ru.md) · [中文](OPEN-SPEC.zh.md) · [Türkçe](OPEN-SPEC.tr.md).

`opencode.pipeline.yaml` yazarlama formatıdır. **Açık spesifikasyon**, bu dosyanın
satıcıdan bağımsız izdüşümüdür: DAG'ın, nesnel kapıların ve bütçelerin,
zamanlayıcı iç işleyişini bilmeden okunabilen açıklaması.

```bash
agent-steward pipeline describe opencode.pipeline.yaml --json
```

Aynı izdüşüm programatik olarak da kullanılabilir:

```ts
import { parsePipelineYaml } from "agent-steward/core"; // veya dist/core/pipeline-io.js
import { toOpenPipelineSpec } from "agent-steward/core";

const parsed = parsePipelineYaml(source);
if (parsed.ok && parsed.spec) {
  const spec = toOpenPipelineSpec(parsed.spec);
}
```

## Şekil

```json
{
  "format": "agent-steward.open-pipeline",
  "version": "1.0",
  "source": { "format": "opencode.pipeline.yaml", "version": 1 },
  "dag": {
    "nodes": [
      {
        "id": "build",
        "taskName": "nightly build",
        "trigger": "cron",
        "needs": [],
        "gates": ["node test-docs.mjs"],
        "budget": { "timeoutSeconds": 300, "retries": 1, "priority": 5, "model": null },
        "tools": { "allowed": ["read", "shell"], "denied": [] }
      }
    ],
    "edges": [{ "from": "build", "to": "test" }]
  },
  "gates": [{ "stepId": "build", "kind": "qualityGate", "command": "node test-docs.mjs" }],
  "budgets": {
    "steps": 3,
    "maxTimeoutSeconds": 300,
    "totalTimeoutSeconds": 660,
    "maxRetries": 1,
    "gates": 2
  },
  "methodologyUrl": "..."
}
```

İzdüşüm kuralları:

- `nodes` ve `edges` yalnızca `id`/`needs`'ten gelir. Bilinmeyen `needs`
  hedefleri `edges`'ten düşürülür (YAML doğrulayıcı bunları zaten hata olarak bildirir).
- `budget` önce adım değerlerini, sonra `defaults`u çözer. Hiçbir seviye tanımlamazsa
  `timeoutSeconds` ve `priority` `null` kalır; `retries` varsayılan olarak 0'dır.
- `gates`, boş olmayan `qualityGate` içeren her adım için bir giriş içerir. Kapısı
  olmayan bir pipeline `gates: []` ve `budgets.gates: 0` içerir — nesnel
  doğrulama iddiasında sessizce bulunmaz.
- `budgets.totalTimeoutSeconds`, çözülen adım başına zaman aşımlarını toplar; bu
  bir bütçe açıklamasıdır, çalıştırmanın içinde kalacağının garantisi değildir.
- Çıktı deterministiktir (YAML adım sırası) ve PR'larda diff için uygundur.

<a id="methodology"></a>

## Metodoloji

Açık spesifikasyon niyeti tanımlar. Bir kalite kapısı değildir ve herhangi bir
kapının geçtiğini iddia etmez. Gerçek kapı sonuçları, ilk geçiş oranları ve token
tasarrufları güvenilirlik karne kartı (S-3) tarafından ayrıca raporlanır — kendi
metodolojisi için [RELIABILITY.md](RELIABILITY.md#methodology) bölümüne bakın.
