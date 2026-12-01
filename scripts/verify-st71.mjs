// ST-71: проверка карты каналов после ревизии реальных блокеров (01.12.2026).
// Документ должен отражать только подтверждённые живыми запросами факты:
// закрытые каналы — ⛔, внешние блокеры — ⏸️, актуальные версии — без v0.0.8.
import fs from "node:fs";

const doc = fs.readFileSync(new URL("../docs/ANNOUNCEMENTS.md", import.meta.url), "utf8");
const lines = doc.split(/\r?\n/);
const row = (name) => {
  const found = lines.find((line) => line.startsWith(`| ${name} |`));
  if (!found) throw new Error(`не найдена строка канала «${name}»`);
  return found;
};

let failed = 0;
const check = (name, cond) => {
  if (cond) {
    console.log(`OK   ${name}`);
  } else {
    failed += 1;
    console.error(`FAIL ${name}`);
  }
};

check("ST-71: PulseMCP помечен закрытым (⛔) с датой 2026-09-03", row("PulseMCP").includes("⛔") && row("PulseMCP").includes("2026-09-03"));
check("ST-71: Smithery помечен закрытым (⛔) и возвращает 404, а не 403", row("Smithery").includes("⛔") && row("Smithery").includes("404") && !row("Smithery").includes("возвращает 403"));
check("ST-71: Official Registry подтверждён (✅, v0.0.11, active)", row("Официальный MCP Registry").includes("✅") && row("Официальный MCP Registry").includes("v0.0.11") && row("Официальный MCP Registry").includes("активна"));
check("ST-71: OpenDock / opencode.im подтверждены на v0.0.11", row("OpenDock / opencode.im").includes("✅") && row("OpenDock / opencode.im").includes("v0.0.11"));
check("ST-71: Glama заблокирована внешним шагом (⏸️)", row("Glama").includes("⏸️"));
check("ST-71: punkpeye/awesome-mcp-servers ждёт Glama (⏸️)", row("punkpeye/awesome-mcp-servers").includes("⏸️"));
check("ST-71: mcp.so описан как живой каталог, а не недоступный", row("mcp.so / mcpservers.org / mcpmarket / cursor.directory").includes("🟡") && row("mcp.so / mcpservers.org / mcpmarket / cursor.directory").includes("$39") && !row("mcp.so / mcpservers.org / mcpmarket / cursor.directory").includes("недоступен"));
check("ST-71: есть раздел проверки реальных блокеров", doc.includes("### Проверка реальных блокеров (01.12.2026"));
check("ST-71: npm-загрузки зафиксированы (3618)", doc.includes("3618"));
check("ST-71: шаблон обновления OpenDock помечен историческим", doc.includes("историческое, не требуется"));

const stale = lines.filter((line) => line.includes("v0.0.8") && !line.includes("still shows v0.0.8"));
check("ST-71: вне исторического шаблона нет утверждений про v0.0.8", stale.length === 0);

if (failed > 0) {
  console.error(`\nST-71: ${failed} проверок провалено`);
  process.exit(1);
}
console.log("\nST-71-DOCS-OK: карта каналов соответствует живой проверке");
