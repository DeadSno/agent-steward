#!/usr/bin/env node
/**
 * ST-129.8: установка и проверка локальной модели.
 *
 * Пример:
 *   node scripts/local-model-setup.mjs --model mimo-v2.6:9b --ctx 16384
 *   node scripts/local-model-setup.mjs --model qwen3-light --create qwen3-light:4k --ctx 4096
 *   node scripts/local-model-setup.mjs --dry-run --json
 *
 * Скрипт никогда не удаляет модели.
 */
import { formatSetupReport, parseLocalModelSetupArgs, runLocalModelSetup } from "../dist/core/local-model-setup.js";

const options = parseLocalModelSetupArgs(process.argv.slice(2));
if (process.argv.includes("--help") || process.argv.includes("-h")) {
  console.log(`agent-steward local-model setup (ST-129.8)

  --model <name>       модель (по умолчанию mimo-v2.6:9b)
  --ctx <n>            num_ctx (по умолчанию рекомендованный профилем)
  --base-url <url>     Ollama URL (по умолчанию http://127.0.0.1:11434)
  --fallback <model>   HF-fallback для ollama pull
  --create <name>      создать вариант с num_ctx из --ctx
  --from <model>       базовая модель для ollama create
  --skip-pull          не вызывать ollama pull
  --dry-run            показать план без действий
  --json               машинный вывод

Существующие модели не удаляются.`);
  process.exit(0);
}

const report = await runLocalModelSetup(options);
if (options.json) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(formatSetupReport(report));
}
process.exitCode = report.status === "error" ? 1 : 0;
