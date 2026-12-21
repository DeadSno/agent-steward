// Ручной тест исправлений Спринта 7.1:
//  - все /api/* и неизвестные пути отвечают строго JSON;
//  - ошибки API -> 500 { error }, а не HTML/картинка;
//  - фронтенд проверяет Content-Type;
//  - занятый чужим процессом порт не убивается, используется fallback;
//  - зомби node-процесс плагина снимается, порт переиспользуется.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { createTestHomeSync, removeTestHomeSync } from "../../scripts/test-home.mjs";

// Изолируем PLUGIN_DIR (history.json/metrics.json) ДО импорта сервера.
const { root: tempRoot } = createTestHomeSync("sched-json-test-");
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const {
  startDashboardServer,
  closeDashboardServer,
  getDashboardPort,
  isDashboardRunning,
  sortHistoryRecords,
  HISTORY_SORT_FIELDS,
} = await import("../../dist/server.js");
const { insertHistory } = await import("../../dist/db/history-repo.js");
const { incrementMetrics } = await import("../../dist/db/metrics-repo.js");
const { t } = await import("../../dist/i18n.js");

// Сид истории для проверки фильтров /api/history. Записи идут от старых к
// новым, сервер сортирует их сам по started_at DESC.
const historySeed = [
  ["alpha", "success"],
  ["alpha", "success"],
  ["alpha", "success"],
  ["alpha", "success"],
  ["alpha", "error"],
  ["alpha", "error"],
  ["beta", "partial"],
  ["beta", "partial"],
  ["beta", "partial"],
  ["beta", "success"],
  ["beta", "success"],
  ["beta", "success"],
];
const seedStart = Date.now() - historySeed.length * 60_000;
historySeed.forEach(([taskName, status], index) => {
  const startedAt = new Date(seedStart + index * 60_000).toISOString();
  insertHistory({
    taskName,
    status,
    startedAt,
    finishedAt: startedAt,
    durationMs: 1000 + index,
  });
  // Отдельно наполняем агрегированную таблицу metrics: /api/metrics читает
  // именно её, а не историю (история используется только для tokens/costUsd).
  incrementMetrics(taskName, status);
});

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL: " + msg);
    process.exitCode = 1;
  } else {
    console.log("OK: " + msg);
  }
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(url, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(700) });
      return res;
    } catch {
      await sleep(150);
    }
  }
  throw new Error("Не дождались ответа от " + url);
}

async function readJsonResponse(res) {
  return {
    status: res.status,
    contentType: (res.headers.get("content-type") || "").toLowerCase(),
    marker: res.headers.get("x-plugin-dashboard"),
    body: await res.json(),
  };
}

const normalDeps = {
  getTasks: async () => [
    {
      name: "json-task",
      schedule: "* * * * *",
      status: "success",
      nextRun: null,
      dependsOn: ["build"],
    },
  ],
  runTask: async () => ({}),
  deleteTask: async () => {},
};

// --- 1. Штатный сервер: JSON на всех маршрутах -------------------------
const started = await startDashboardServer(normalDeps, { preferred: 4340, fallback: 4341 });
assert(started && started.port === 4340, "сервер стартовал на тестовом порту 4340");
const base = "http://127.0.0.1:" + getDashboardPort();

const htmlRes = await fetch(base + "/");
const html = await htmlRes.text();
assert(htmlRes.headers.get("content-type").includes("text/html"), "GET / отдаёт HTML");
assert(html.includes("function readJson"), "фронтенд содержит readJson-проверку Content-Type");
// Дашборд локализуется во все четыре языка (PROD-24: zh/tr больше не откат на en).
assert(
  html.includes("Сервер вернул не JSON. Проверьте консоль.") ||
    html.includes("Server returned non-JSON. Check the console.") ||
    html.includes("服务器返回的不是 JSON。请查看控制台。") ||
    html.includes("Sunucu JSON olmayan bir yanıt döndürdü. Konsolu denetleyin."),
  "фронтенд показывает понятную ошибку вместо падения JSON.parse"
);
assert(html.includes("server-warn"), "на странице есть баннер с диагностикой ответа сервера");
const antivirusIntro = [
  "Похоже, ваш антивирус блокирует соединение. ",
  "Looks like your antivirus is blocking the connection. ",
  "你的杀毒软件似乎拦截了连接。",
  "Antivirüsünüz bağlantıyı engelliyor gibi görünüyor. ",
];
const antivirusOutro = [
  "Добавьте localhost в исключения или смените порт.",
  "Add localhost to exceptions or change the port.",
  "将 localhost 加入例外或更换端口。",
  "localhost’u istisnalara ekleyin veya portu değiştirin.",
];
assert(
  antivirusIntro.some((s) => html.includes(s)) &&
    antivirusOutro.some((s) => html.includes(s)),
  "фронтенд показывает подсказку про антивирус"
);
assert(html.includes("res.status === 499") && html.includes("ct.indexOf('image/') === 0"), "подсказка срабатывает на статус 499 и Content-Type image/*");
assert(html.includes("http://localhost:3782"), "футер по умолчанию указывает на новый порт 3782");
assert(html.includes('id="m-partial"'), "на странице есть отдельная карточка частичных запусков");

// Клиентский JS должен быть синтаксически валиден (ловит незаэкранированные
// переводы строк внутри строковых литералов, ломающие весь скрипт).
// Тег может нести nonce (CSP B3.4), поэтому атрибуты допускаются.
const scripts = Array.from(html.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)).map((m) => m[1]);
assert(scripts.length >= 2, "страница содержит клиентские скрипты");
scripts.forEach((code, index) => {
  try {
    new Function(code);
    assert(true, "клиентский скрипт #" + (index + 1) + " синтаксически валиден");
  } catch (err) {
    assert(false, "клиентский скрипт #" + (index + 1) + " содержит синтаксическую ошибку: " + err.message);
  }
});

const health = await readJsonResponse(await fetch(base + "/api/health"));
assert(health.status === 200 && health.contentType.includes("application/json"), "GET /api/health -> 200 JSON");
assert(health.body.ok === true && health.body.app === "agent-steward", "health подтверждает, что это дашборд плагина");
assert(health.marker === "agent-steward", "ответ содержит маркер-заголовок x-plugin-dashboard");

const tasksApi = await readJsonResponse(await fetch(base + "/api/tasks"));
assert(tasksApi.status === 200 && Array.isArray(tasksApi.body.tasks), "GET /api/tasks -> JSON с tasks");
assert(tasksApi.contentType.includes("application/json"), "GET /api/tasks Content-Type = application/json");

const metricsApi = await readJsonResponse(await fetch(base + "/api/metrics"));
assert(metricsApi.body.tokens === 0 && metricsApi.body.costUsd === 0, "метрики без токенов -> tokens/costUsd = 0");
assert(
  metricsApi.body.total === 12 &&
    metricsApi.body.success === 7 &&
    metricsApi.body.error === 2 &&
    metricsApi.body.partial === 3,
  "метрики разделяют success/error/partial: 7/2/3"
);

// Фильтры истории: имя задачи, статус и limit.
const historyAll = await readJsonResponse(await fetch(base + "/api/history?limit=500"));
assert(historyAll.status === 200 && Array.isArray(historyAll.body.records), "GET /api/history -> JSON с records");
assert(historyAll.body.total === 12 && historyAll.body.records.length === 12, "история без фильтров отдаёт все 12 записей");

const historyErrors = await readJsonResponse(await fetch(base + "/api/history?status=error"));
assert(historyErrors.body.total === 2 && historyErrors.body.records.length === 2, "?status=error отдаёт только 2 ошибки");
assert(historyErrors.body.records.every((r) => r.status === "error"), "?status=error не пропускает другие статусы");

const historyAlpha = await readJsonResponse(await fetch(base + "/api/history?taskName=ALPHA&limit=2"));
assert(historyAlpha.body.total === 6 && historyAlpha.body.records.length === 2, "?taskName=alpha&limit=2 -> total 6, returned 2");
assert(historyAlpha.body.limit === 2 && historyAlpha.body.records.every((r) => r.taskName === "alpha"), "фильтр по имени не зависит от регистра");

const historyPartial = await readJsonResponse(await fetch(base + "/api/history?taskName=beta&status=partial"));
assert(historyPartial.body.total === 3 && historyPartial.body.records.every((r) => r.status === "partial"), "комбинация taskName + status фильтрует partial");

const historyPage = await readJsonResponse(await fetch(base + "/api/history?limit=5"));
assert(historyPage.body.total === 12 && historyPage.body.records.length === 5, "limit=5 режет выдачу, но total остаётся полным");

// ST-136.2: сортировка колонок + пагинация истории на сервере (без RPC-контракта).
assert(
  Array.isArray(HISTORY_SORT_FIELDS) && HISTORY_SORT_FIELDS.includes("startedAt") && HISTORY_SORT_FIELDS.includes("tokens"),
  "ST-136.2: белый список полей сортировки истории экспортируется"
);
{
  const sample = [
    { taskName: "b", status: "success", startedAt: "2026-01-02T00:00:00.000Z", durationMs: 20, tokens: 5 },
    { taskName: "a", status: "error", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 10 },
    { taskName: "c", status: "success", startedAt: "2026-01-03T00:00:00.000Z", durationMs: 30, tokens: 1 },
  ];
  const byTokensDesc = sortHistoryRecords(sample, "tokens", "desc");
  assert(
    byTokensDesc[0].tokens === 5 && byTokensDesc[1].tokens === 1 && byTokensDesc[2].tokens === undefined,
    "ST-136.2: sortHistoryRecords tokens desc ставит отсутствующие токены в хвост"
  );
  const byTokensAsc = sortHistoryRecords(sample, "tokens", "asc");
  assert(
    byTokensAsc[0].tokens === 1 && byTokensAsc[2].tokens === undefined,
    "ST-136.2: sortHistoryRecords tokens asc тоже ставит отсутствующие токены в хвост"
  );
  const byNameAsc = sortHistoryRecords(sample, "taskName", "asc");
  assert(byNameAsc.map((r) => r.taskName).join(",") === "a,b,c", "ST-136.2: sortHistoryRecords по имени asc");
  assert(sample[0].taskName === "b", "ST-136.2: sortHistoryRecords не мутирует исходный массив");
}

// Дополнительные записи с моделью/токенами/ценой и одной записью без них (хвост сортировки).
const gammaBase = seedStart + 20 * 60_000;
insertHistory({
  taskName: "gamma",
  status: "success",
  startedAt: new Date(gammaBase).toISOString(),
  finishedAt: new Date(gammaBase).toISOString(),
  durationMs: 5000,
  tokens: 300,
  costUsd: 0.03,
  model: "model-b",
});
insertHistory({
  taskName: "gamma",
  status: "error",
  startedAt: new Date(gammaBase + 60_000).toISOString(),
  finishedAt: new Date(gammaBase + 60_000).toISOString(),
  durationMs: 1000,
  tokens: 100,
  costUsd: 0.01,
  model: "model-a",
});
insertHistory({
  taskName: "gamma",
  status: "success",
  startedAt: new Date(gammaBase + 120_000).toISOString(),
  finishedAt: new Date(gammaBase + 120_000).toISOString(),
  durationMs: 3000,
});
// insertHistory обновляет и таблицу метрик: снимок metricsApi сделан выше,
// поэтому сдвигаем его на те же +3 (2 success, 1 error) — иначе поздний
// /api/summary честно не совпадёт со старым снимком, и это не маскировка,
// а фиксация момента вставки между двумя запросами.
metricsApi.body.total += 3;
metricsApi.body.success += 2;
metricsApi.body.error += 1;

const gammaDurAsc = await readJsonResponse(
  await fetch(base + "/api/history?taskName=gamma&sort=durationMs&order=asc")
);
assert(
  gammaDurAsc.status === 200 &&
    gammaDurAsc.body.records.map((r) => r.durationMs).join(",") === "1000,3000,5000" &&
    gammaDurAsc.body.sort === "durationMs" &&
    gammaDurAsc.body.order === "asc",
  "ST-136.2: ?sort=durationMs&order=asc сортирует на сервере"
);
const gammaDurDesc = await readJsonResponse(
  await fetch(base + "/api/history?taskName=gamma&sortBy=durationMs&order=desc")
);
assert(
  gammaDurDesc.body.records.map((r) => r.durationMs).join(",") === "5000,3000,1000",
  "ST-136.2: алиас sortBy работает, order=desc разворачивает порядок"
);
const gammaTokensDesc = await readJsonResponse(
  await fetch(base + "/api/history?taskName=gamma&sort=tokens&order=desc")
);
assert(
  gammaTokensDesc.body.records[0].tokens === 300 &&
    gammaTokensDesc.body.records[1].tokens === 100 &&
    gammaTokensDesc.body.records[2].tokens === undefined,
  "ST-136.2: сортировка по токенам ставит запись без токенов последней"
);
const gammaModelAsc = await readJsonResponse(
  await fetch(base + "/api/history?taskName=gamma&sort=model&order=asc")
);
assert(
  gammaModelAsc.body.records[0].model === "model-a" &&
    gammaModelAsc.body.records[1].model === "model-b" &&
    gammaModelAsc.body.records[2].model === undefined,
  "ST-136.2: сортировка по модели asc, отсутствующая модель — последней"
);
const gammaStartedAsc = await readJsonResponse(
  await fetch(base + "/api/history?taskName=gamma&sort=startedAt&order=asc")
);
assert(
  gammaStartedAsc.body.records[0].durationMs === 5000,
  "ST-136.2: сортировка по времени asc отдаёт самую старую запись первой"
);

const gammaPage2 = await readJsonResponse(
  await fetch(base + "/api/history?taskName=gamma&sort=startedAt&order=asc&limit=2&page=2")
);
assert(
  gammaPage2.body.total === 3 &&
    gammaPage2.body.records.length === 1 &&
    gammaPage2.body.page === 2 &&
    gammaPage2.body.pages === 2 &&
    gammaPage2.body.offset === 2 &&
    gammaPage2.body.hasMore === false &&
    gammaPage2.body.records[0].durationMs === 3000,
  "ST-136.2: page=2&limit=2 возвращает вторую страницу и метаданные пагинации"
);
const gammaOffset = await readJsonResponse(
  await fetch(base + "/api/history?taskName=gamma&sort=durationMs&order=asc&limit=1&offset=1")
);
assert(
  gammaOffset.body.records.length === 1 &&
    gammaOffset.body.records[0].durationMs === 3000 &&
    gammaOffset.body.offset === 1 &&
    gammaOffset.body.page === 2 &&
    gammaOffset.body.hasMore === true,
  "ST-136.2: offset работает как альтернатива page"
);
const gammaBeyond = await readJsonResponse(
  await fetch(base + "/api/history?taskName=gamma&page=99&limit=2")
);
assert(
  gammaBeyond.body.records.length === 0 && gammaBeyond.body.total === 3 && gammaBeyond.body.pages === 2 && gammaBeyond.body.hasMore === false,
  "ST-136.2: страница за пределами выборки — пустой records при честном total/pages"
);
const successPage = await readJsonResponse(
  await fetch(base + "/api/history?status=success&limit=2&page=1&sort=durationMs&order=desc")
);
assert(
  successPage.body.total === 9 && successPage.body.records.length === 2 && successPage.body.hasMore === true,
  "ST-136.2: фильтр status сочетается с пагинацией (total=9 после gamma)"
);

const badSort = await readJsonResponse(await fetch(base + "/api/history?sort=evilField"));
assert(badSort.status === 400 && String(badSort.body.error).includes("startedAt"), "ST-136.2: недопустимое поле сортировки -> 400 со списком допустимых");
const badOrder = await readJsonResponse(await fetch(base + "/api/history?sort=taskName&order=sideways"));
assert(badOrder.status === 400, "ST-136.2: недопустимое направление сортировки -> 400");
const badPage = await readJsonResponse(await fetch(base + "/api/history?page=0"));
assert(badPage.status === 400, "ST-136.2: page=0 -> 400");
const badOffset = await readJsonResponse(await fetch(base + "/api/history?offset=-1"));
assert(badOffset.status === 400, "ST-136.2: offset=-1 -> 400");

assert(
  html.includes("data-hsort=") &&
    html.includes("['startedAt',") &&
    html.includes("loadHistoryPage") &&
    html.includes('id="history-page-size"') &&
    html.includes("history-prev") &&
    html.includes("history-next"),
  "ST-136.2: UI истории содержит кнопки сортировки колонок, пагинацию и селектор размера страницы"
);
assert(
  html.includes('data-tsort="name"') && html.includes('data-tsort="priority"') && html.includes("compareTasksForSort"),
  "ST-136.2: UI таблицы задач содержит сортировку колонок заголовками"
);
assert(!html.includes("history-toggle"), "ST-136.2: старый toggle «показать все» заменён серверной пагинацией");

const favicon = await fetch(base + "/favicon.ico");
assert(favicon.status === 204, "GET /favicon.ico -> 204 без 404 в консоли");

const summaryApi = await readJsonResponse(await fetch(base + "/api/summary"));
assert(
  summaryApi.status === 200 &&
    summaryApi.body.total === metricsApi.body.total &&
    summaryApi.body.partial === metricsApi.body.partial,
  "/api/summary отдаёт те же метрики, включая partial"
);

const wrongSummaryMethod = await readJsonResponse(await fetch(base + "/api/summary", { method: "POST" }));
assert(wrongSummaryMethod.status === 405, "POST /api/summary -> 405");

const nfApi = await readJsonResponse(await fetch(base + "/api/unknown"));
assert(nfApi.status === 404 && nfApi.contentType.includes("application/json"), "неизвестный /api/* -> 404 JSON");
assert(nfApi.body.error === t("server.notFound"), "неизвестный /api/* -> текст из каталога локалей");

const nfPage = await readJsonResponse(await fetch(base + "/no-such-page"));
assert(nfPage.status === 404 && nfPage.body.error === t("server.notFound"), "неизвестная страница -> JSON 404, а не HTML/PNG");

const wrongMethod = await readJsonResponse(await fetch(base + "/api/tasks", { method: "POST" }));
assert(wrongMethod.status === 405 && wrongMethod.body.error === t("server.methodNotAllowed"), "POST на GET-маршрут -> 405 JSON");

const wrongRunMethod = await readJsonResponse(await fetch(base + "/api/run/json-task"));
assert(wrongRunMethod.status === 405 && wrongRunMethod.contentType.includes("application/json"), "GET на POST-маршрут -> 405 JSON");

await closeDashboardServer();
await sleep(150);

// --- 2. Ошибка внутри API -> 500 JSON ----------------------------------
const brokenDeps = {
  ...normalDeps,
  getTasks: async () => {
    throw new Error("history.json: boom");
  },
};
const broken = await startDashboardServer(brokenDeps, { preferred: 4340, fallback: 4341 });
assert(broken && broken.port === 4340, "сервер с падающим getTasks стартовал");
const brokenBase = "http://127.0.0.1:" + broken.port;
const brokenApi = await readJsonResponse(await fetch(brokenBase + "/api/tasks"));
assert(brokenApi.status === 500, "ошибка API -> статус 500");
assert(brokenApi.contentType.includes("application/json"), "ошибка API -> Content-Type JSON");
assert(String(brokenApi.body.error).includes("boom"), "ошибка API -> { error: <текст ошибки> }");
await closeDashboardServer();

// --- 3. Чужой процесс на порту: не убиваем, уходим на fallback ----------
const foreignDir = fs.mkdtempSync(path.join(os.tmpdir(), "foreign-server-"));
const foreignScript = path.join(foreignDir, "server.mjs");
fs.writeFileSync(
  foreignScript,
  [
    "import http from 'node:http';",
    "const port = Number(process.argv[2]);",
    "http.createServer((req, res) => { res.writeHead(200, {'Content-Type': 'text/plain'}); res.end('foreign'); })",
    "  .listen(port, '127.0.0.1', () => console.log('READY'));",
  ].join("\n"),
  "utf8"
);
const foreign = spawn(process.execPath, [foreignScript, "4350"], {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
await waitFor("http://127.0.0.1:4350/");
const fallback = await startDashboardServer(normalDeps, { preferred: 4350, fallback: 4351 });
assert(fallback && fallback.port === 4351, "порт занят чужим node-процессом -> дашборд ушёл на fallback 4351");
const foreignAlive = await fetch("http://127.0.0.1:4350/")
  .then((r) => r.text())
  .catch(() => "");
assert(foreignAlive === "foreign", "чужой процесс НЕ убит и продолжает отвечать");
await closeDashboardServer();
foreign.kill();

// --- 4. Зомби процесса плагина: снимаем и занимаем порт -----------------
// Имя временной папки содержит "opencode-windows-scheduler" — по этому
// признаку killZombiePort отличает зомби плагина от чужого node-процесса.
const zombieDir = fs.mkdtempSync(path.join(os.tmpdir(), "opencode-windows-scheduler-zombie-"));
const zombieScript = path.join(zombieDir, "zombie.mjs");
fs.writeFileSync(
  zombieScript,
  [
    "import http from 'node:http';",
    "const port = Number(process.argv[2]);",
    "http.createServer((req, res) => { res.writeHead(200, {'Content-Type': 'text/plain'}); res.end('zombie'); })",
    "  .listen(port, '127.0.0.1', () => console.log('READY'));",
  ].join("\n"),
  "utf8"
);
const zombie = spawn(process.execPath, [zombieScript, "4360"], {
  stdio: ["ignore", "pipe", "pipe"],
  windowsHide: true,
});
await waitFor("http://127.0.0.1:4360/");

const afterZombie = await startDashboardServer(normalDeps, { preferred: 4360, fallback: 4361 });
assert(afterZombie && afterZombie.port === 4360, "зомби-процесс плагина снят, дашборд занял порт 4360");
const zombieGone = await fetch("http://127.0.0.1:4360/api/health")
  .then((r) => r.json())
  .catch(() => null);
assert(zombieGone && zombieGone.ok === true, "на освобождённом порту отвечает именно дашборд");
await closeDashboardServer();
if (!zombie.killed) zombie.kill();

// --- 5. PL-61: счётчики во время незавершённого прогона ------------------
// list_tasks/get_tasks во время прогона отдавали runsError=1, runsSuccess=0:
// запись `running` попадала в history-fallback как error. Проверяем JSON
// вывода задач: незавершённый запуск не считается ошибкой.
{
  insertHistory({
    taskName: "json-task",
    status: "running",
    startedAt: new Date().toISOString(),
    finishedAt: null,
    durationMs: 0,
  });

  const pl61Deps = {
    ...normalDeps,
    getTasks: async () => [
      {
        name: "json-task",
        schedule: "* * * * *",
        status: "running",
        nextRun: null,
        // Такой счётчик отдавал list_tasks во время прогона (PL-61).
        runsTotal: 1,
        runsSuccess: 0,
        runsError: 1,
        runsPartial: 0,
      },
    ],
  };
  const pl61 = await startDashboardServer(pl61Deps, { preferred: 4370, fallback: 4371 });
  assert(pl61 && pl61.port === 4370, "PL-61: сервер стартовал на тестовом порту 4370");
  const pl61Api = await readJsonResponse(
    await fetch("http://127.0.0.1:" + pl61.port + "/api/tasks")
  );
  const pl61Task = pl61Api.body.tasks.find((t) => t.name === "json-task");
  assert(
    pl61Task?.status === "running",
    "PL-61: задача во время прогона остаётся running"
  );
  assert(
    pl61Task?.runsError === 0 && pl61Task?.runsSuccess === 0 && pl61Task?.runsTotal === 0,
    "PL-61: незавершённый прогон не классифицируется как error (runsError=0)"
  );
  assert(
    pl61Task?.metrics?.running === 1 &&
      pl61Task?.metrics?.error === 0 &&
      pl61Task?.metrics?.total === 0,
    "PL-61: running учитывается отдельно и не входит в total/error"
  );
  await closeDashboardServer();
}

assert(isDashboardRunning() === false && getDashboardPort() === null, "после тестов сервер закрыт");

// Уборка временных файлов (с backoff: дочерние процесса могут ещё держать файлы).
removeTestHomeSync(tempRoot);
removeTestHomeSync(foreignDir);
removeTestHomeSync(zombieDir);

console.log(process.exitCode ? "\nЕсть падения теста." : "\nВсе проверки пройдены.");
