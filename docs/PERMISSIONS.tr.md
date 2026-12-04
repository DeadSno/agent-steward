# İzinler

Translations: [English](PERMISSIONS.md) · [Русский](PERMISSIONS.ru.md) · [中文](PERMISSIONS.zh.md) · [Türkçe](PERMISSIONS.tr.md).

Zamanlanmış ajan çalıştırmaları `opencode run --auto` ile yürütülür, bu nedenle araç politikaları açık olmalıdır. Bu sayfa varsayılanları, görev bazında geçersiz kılmaların bunlarla nasıl etkileştiğini ve politikanın kapsamı dışında kalanları açıklar.

## Temel politika

Global `permissions.defaultPolicy` ayarı (GUI → Settings veya `manage_settings`) her zamanlanmış ajan çalıştırması için temel çizgiyi seçer:

| Politika | Varsayılan olarak izinli | Varsayılan olarak yasak |
|---|---|---|
| `hybrid` (varsayılan) | read, edit, glob, grep, subagent, skill, webfetch, websearch | shell, question |
| `secure` | read, glob, grep, skill | edit, shell, question, webfetch, websearch, subagent |
| `legacy` | on eylemin tümü | — |

## Görev bazında geçersiz kılmalar

`deniedTools` her zaman kazanır. Boş olmayan `allowedTools`, salt okunur olmayan eylemler için bir izin listesidir: read, glob, grep ve skill otomatik olarak eklenir (PL-133), bu yüzden bunları yasaklamak için `deniedTools` içinde açıkça listelemelisiniz. Ayrıca politika tarafından yasaklanan bir eylemi (örneğin `shell`) açıkça yeniden etkinleştirebilir. `legacyShell: true`, eski sürümlerden taşınan görevler için `shell`i yalnızca `hybrid` altında yeniden etkinleştirir.

## Kapsam

Yukarıdaki tablo **zamanlanmış ajan çalıştırmasını** yönetir. Eklentinin kendi araçları (`schedule_task`, `run_task_now`, …) `defaultPolicy` kapsamında değildir — `qualityGate`, `beforeScript` ve `afterScript` politikanın ne dediğinden bağımsız olarak sarmalayıcıda shell komutları olarak çalışır. Bu nedenle shell'siz bir kurulum, yalnızca politika aracılığıyla değil, OpenCode araç izinleri aracılığıyla eklenti araçlarının kendisini de kısıtlamalıdır.

Engellenen eylemler denetim günlüğüne `tool.blocked` olarak `reason: "default-policy"` ve bir `hint` ile yazılır ve her çalıştırma etkin politikayı günlüğe kaydeder.

## Önerilen kalıp

`git commit`/`push`, derlemeler ve testleri ajanın dışında, `qualityGate` veya `afterScript` içinde tutun (sarmalayıcı bunları `bash -c` ile çalıştırır) ve ajana `read`/`edit` bırakın. Böylece çoğu iş hiç `shell` gerektirmez.

Onay, en az ayrıcalık ve yazma kapsamı tanılaması için [SAFETY.md](SAFETY.md) ve tam yürütme politikası kataloğu için [FEATURES.md](FEATURES.md) bölümlerine bakın.
