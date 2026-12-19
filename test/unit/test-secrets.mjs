/**
 * Тесты Спринта 26: зашифрованное хранилище секретов.
 * Запуск: node test-secrets.mjs (после npm run build).
 * Реальные секреты не записываются: конфиг-домен подменяется temp-директорией.
 */
import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ws-scheduler-secrets-"));
process.env.APPDATA = tempRoot;
process.env.OPENCODE_SCHEDULER_HOME = path.join(tempRoot, "opencode", "windows-scheduler");

const secrets = await import("../../dist/core/secrets.js");

const {
  setSecret,
  getSecret,
  hasSecret,
  deleteSecret,
  listSecrets,
  collectSecretNames,
  expandSecretRefs,
  resolveSecretRefs,
  redactSecretsInText,
  redactTaskDefinitionSecrets,
  SECRET_REF_RE,
  resetSecretsCache,
  chmodPrivateAsync,
  restrictWindowsAclAsync,
  rotateSecret,
  readSecretAudit,
  resolveSecretFromBackend,
  normalizeSecretBackend,
  SECRETS_AUDIT_FILE,
  injectSecretAtRuntime,
  getInjectedSecret,
  revokeInjectedSecret,
  listInjectedSecrets,
  resolveEphemeralSecretRefs,
  resetEphemeralSecrets,
  getSecretAgeInfo,
  recordSecretUsage,
  detectSecretUsageAnomalies,
  resolveSecretFromBackendAsync,
} = secrets;

const results = [];
function check(name, cond) {
  results.push({ name, ok: !!cond });
  console.log(`${cond ? "OK  " : "FAIL"} ${name}`);
}

const SECRET_NAME = "test_bot_token";
const SECRET_VALUE = "123456:ABCdefGhIJKlmNopQRSTUVWX";

// --- 1. set/get/delete -------------------------------------------------------
resetSecretsCache();
const item = setSecret(SECRET_NAME, SECRET_VALUE);
check("setSecret возвращает элемент с именем и превью", item.name === SECRET_NAME && item.preview === "••••UVWX" && item.updatedAt);
check("getSecret возвращает значение", getSecret(SECRET_NAME) === SECRET_VALUE);
check("hasSecret true после set", hasSecret(SECRET_NAME) === true);
check("hasSecret false для несуществующего", hasSecret("nonexistent") === false);
check("listSecrets содержит секрет", listSecrets().some((s) => s.name === SECRET_NAME && s.preview === "••••UVWX"));

const deleted = deleteSecret(SECRET_NAME);
check("deleteSecret возвращает true", deleted === true);
check("getSecret undefined после удаления", getSecret(SECRET_NAME) === undefined);
check("hasSecret false после удаления", hasSecret(SECRET_NAME) === false);
check("listSecrets пуст после удаления", listSecrets().length === 0);

// Имя секрета с точками и подчёркиваниями.
const dotted = "my.bot_token-v2";
setSecret(dotted, "supersecret123");
check("getSecret с точкой и дефисом", getSecret(dotted) === "supersecret123");
deleteSecret(dotted);

// --- 2. ${secret:NAME} refs expansion ---------------------------------------
setSecret("api_key", "sk-1234567890abcdef");
const expanded = expandSecretRefs("ключ=${secret:api_key} и конец");
check("expandSecretRefs подставляет значение", expanded.value === "ключ=sk-1234567890abcdef и конец");
check("expandSecretRefs не оставляет пропусков", expanded.missing.length === 0);

const embedded = expandSecretRefs("pref ${secret:api_key} suff");
check("expandSecretRefs встроенная ссылка", embedded.value === "pref sk-1234567890abcdef suff");

// Отсутствующий секрет → ссылка остаётся + имя в missing.
const missing = expandSecretRefs("${secret:missing_key} и ${secret:api_key}");
check(
  "expandSecretRefs отсутствующий → ссылка сохраняется",
  missing.value === "${secret:missing_key} и sk-1234567890abcdef"
);
check("expandSecretRefs missing содержит имя", missing.missing.includes("missing_key"));
check("expandSecretRefs missing не содержит найденный", !missing.missing.includes("api_key"));

// SECRET_REF_RE находит ссылки.
check("SECRET_REF_RE находит ссылку", SECRET_REF_RE.test("${secret:foo}"));

// --- 3. resolveSecretRefs на env-объекте -------------------------------------
resetSecretsCache();
setSecret("db_pass", "P@ssw0rd!");
const envRes = resolveSecretRefs({ DB_URL: "postgres://user:${secret:db_pass}@host", PLAIN: "visible" });
check("resolveSecretRefs расшифровывает env", envRes.env.DB_URL === "postgres://user:P@ssw0rd!@host");
check("resolveSecretRefs оставляет обычное значение", envRes.env.PLAIN === "visible");
check("resolveSecretRefs missing пуст", envRes.missing.length === 0);

// --- 4. Спринт 29.3: scoped-инъекция секретов ---------------------
resetSecretsCache();
await setSecret("API_KEY", "sk-1234567890abcdef");
await setSecret("GH_TOKEN", "ghp_abcdef1234567890");

check(
  "collectSecretNames: извлекает имена из prompt",
  JSON.stringify(collectSecretNames("покажи ${secret:API_KEY} и ${secret:GH_TOKEN}")) ===
    JSON.stringify(["API_KEY", "GH_TOKEN"])
);

check(
  "collectSecretNames: из пустой строки — пусто",
  collectSecretNames("").length === 0
);

check(
  "collectSecretNames: без ссылок — пусто",
  collectSecretNames("просто текст без секретов").length === 0
);

check(
  "collectSecretNames: дедуплицирует",
  JSON.stringify(collectSecretNames("${secret:API_KEY} и ещё ${secret:API_KEY}")) ===
    JSON.stringify(["API_KEY"])
);

// expandSecretRefs без ограничений — подставляет все
const allRefs = expandSecretRefs("ключ=${secret:API_KEY}, токен=${secret:GH_TOKEN}");
check(
  "expandSecretRefs: без allowed подставляет все",
  allRefs.value === "ключ=sk-1234567890abcdef, токен=ghp_abcdef1234567890" &&
    allRefs.missing.length === 0
);

// expandSecretRefs с allowed — только разрешённые
const scopedRefs = expandSecretRefs(
  "ключ=${secret:API_KEY}, токен=${secret:GH_TOKEN}",
  ["API_KEY"]
);
check(
  "expandSecretRefs: с allowed подставляет только разрешённый",
  scopedRefs.value === "ключ=sk-1234567890abcdef, токен=${secret:GH_TOKEN}" &&
    scopedRefs.missing.length === 0
);

// resolveSecretRefs с allowed — только разрешённые секреты в env
const scopedEnv = resolveSecretRefs(
  { CMD: "запусти ${secret:API_KEY}", HOOK: "${secret:GH_TOKEN}" },
  ["API_KEY"]
);
check(
  "resolveSecretRefs: scoped инжектит только разрешённые",
  scopedEnv.env.CMD === "запусти sk-1234567890abcdef" &&
    scopedEnv.env.HOOK === "${secret:GH_TOKEN}" &&
    scopedEnv.missing.length === 0
);

// Задача без ссылок на секреты не получает ни одного значения
const noRefsEnv = resolveSecretRefs({ CMD: "просто команда" }, []);
check(
  "resolveSecretRefs: без ссылок — пустой env",
  noRefsEnv.env.CMD === "просто команда" && noRefsEnv.missing.length === 0
);

// --- 5. redactSecretsInText -------------------------------------------------
resetSecretsCache();
setSecret("telegram_token", "123456:ABCdefGhIJKlmNopQRSTUVWX");
setSecret("api_secret", "s3cr3t_k3y");

let redacted = redactSecretsInText("TOKEN=123456:ABCdefGhIJKlmNopQRSTUVWX");
check("redactSecretsInText маскирует TOKEN=", redacted === "TOKEN=***");

redacted = redactSecretsInText("api_secret=s3cr3t_k3y");
check("redactSecretsInText маскирует api_secret=", redacted === "api_secret=***");

redacted = redactSecretsInText("Без секретов здесь");
check("redactSecretsInText без изменений", redacted === "Без секретов здесь");

// JSON-ключи в кавычках: артефакты и файлы контекста паузы (36.7).
redacted = redactSecretsInText('{"token":"abc123","password":"hunter2","keep":"value"}');
check(
  "redactSecretsInText маскирует JSON-ключи",
  redacted === '{"token":"***","password":"***","keep":"value"}',
);

// ${secret:NAME} остаётся нетронутым (не маскируется как значение).
redacted = redactSecretsInText("USE ${secret:telegram_token}");
check("redactSecretsInText не трогает ${secret:NAME}", redacted === "USE ${secret:telegram_token}");

// Короткое значение (<4 символов) не заменяется по общему правилу.
setSecret("short", "abc");
redacted = redactSecretsInText("short=abc");
check("redactSecretsInText короткое значение не маскируется", redacted === "short=abc");

// --- 5.1 ST-53.2: маскировка определения задачи перед storage/export ----------
const definitionSample = {
  name: "ST53-secret-audit",
  prompt:
    'curl -H "Authorization: Bearer ${secret:telegram_token}" && TOKEN=123456:ABCdefGhIJKlmNopQRSTUVWX',
  beforeScript: "export API_KEY=s3cr3t_k3y",
  matrix: {
    workspaceIds: ["a", "b"],
    overrides: [{ prompt: "PASSWORD=hunter2" }],
  },
  timeoutSeconds: 90,
  paused: false,
};
const safeDefinition = redactTaskDefinitionSecrets(definitionSample);
check(
  "ST-53.2: известное значение секрета маскируется в prompt",
  safeDefinition.prompt.includes("TOKEN=***") &&
    !safeDefinition.prompt.includes("123456:ABCdefGhIJKlmNopQRSTUVWX"),
);
check(
  "ST-53.2: ссылка ${secret:NAME} и Bearer префикс не повреждены",
  safeDefinition.prompt.includes("Authorization: Bearer ${secret:telegram_token}"),
);
check(
  "ST-53.2: известное значение маскируется в beforeScript",
  safeDefinition.beforeScript === "export API_KEY=***",
);
check(
  "ST-53.2: общий шаблон маскируется во вложенных overrides",
  safeDefinition.matrix.overrides[0].prompt === "PASSWORD=***",
);
check(
  "ST-53.2: нестроковые поля и массив workspaceIds сохраняются",
  safeDefinition.timeoutSeconds === 90 &&
    safeDefinition.paused === false &&
    safeDefinition.name === "ST53-secret-audit" &&
    JSON.stringify(safeDefinition.matrix.workspaceIds) === '["a","b"]',
);
check(
  "ST-53.2: исходное определение не мутирует",
  definitionSample.beforeScript === "export API_KEY=s3cr3t_k3y" &&
    definitionSample.prompt.includes("123456:ABCdefGhIJKlmNopQRSTUVWX"),
);

// --- 5.2 ST-53.4: Bearer в логах и артефактах --------------------------------
const bearerRef = "Authorization: Bearer ${secret:telegram_token}";
check(
  "ST-53.4: redactSecretsInText сохраняет Bearer перед ссылкой",
  redactSecretsInText(bearerRef) === bearerRef,
);
const mixedRef = `${bearerRef}; TOKEN=123456:ABCdefGhIJKlmNopQRSTUVWX`;
const mixedRedacted = redactSecretsInText(mixedRef);
check(
  "ST-53.4: известное значение маскируется рядом со ссылкой",
  mixedRedacted.includes("TOKEN=***") &&
    mixedRedacted.includes(bearerRef) &&
    !mixedRedacted.includes("123456:ABCdefGhIJKlmNopQRSTUVWX"),
);
const artifactJson = JSON.stringify({
  headers: { Authorization: "Bearer ${secret:telegram_token}" },
  note: "PASSWORD=hunter2",
});
const artifactRedacted = redactSecretsInText(artifactJson);
check(
  "ST-53.4: JSON-артефакт сохраняет Bearer, но маскирует шаблонный пароль",
  artifactRedacted.includes('Bearer ${secret:telegram_token}') &&
    artifactRedacted.includes("PASSWORD=***") &&
    !artifactRedacted.includes("hunter2"),
);
check(
  "ST-53.4: явный genericPatterns:true принудительно маскирует",
  redactSecretsInText("TOKEN=abc123; ref=${secret:api_key}", { genericPatterns: true }) ===
    "TOKEN=***; ref=${secret:api_key}",
);

// --- 6. Зашифрованный файл не содержит plaintext -----------------------------
const secretsFile = path.join(process.env.OPENCODE_SCHEDULER_HOME, "secrets.json");
const keyFile = path.join(process.env.OPENCODE_SCHEDULER_HOME, "secrets.key");
fs.mkdirSync(path.dirname(secretsFile), { recursive: true });

setSecret("hidden", "very_secret_value_12345");
const raw = fs.readFileSync(secretsFile, "utf8");
let parsedSecrets;
try {
  parsedSecrets = JSON.parse(raw);
} catch {
  parsedSecrets = null;
}
check("secrets.json не содержит plaintext значения", !raw.includes("very_secret_value_12345"));
check("секретное имя хранится как ключ JSON (только значение зашифровано)", raw.includes('"hidden"'));
check("secrets.json существует и валидный JSON", !!parsedSecrets && !!parsedSecrets.secrets && !!parsedSecrets.secrets.hidden);

// Ключ-файл существует, 32 байта.
const keyData = fs.readFileSync(keyFile);
check("secrets.key 32 байта", keyData.length === 32);

// 6. Права на ключ: POSIX 0600, Windows — ACL без наследования и только текущий пользователь.
if (process.platform === "win32") {
  const acl = spawnSync("icacls", [keyFile], { encoding: "utf8", windowsHide: true });
  const aclText = `${acl.stdout ?? ""}\n${acl.stderr ?? ""}`;
  const user = process.env.USERNAME ?? os.userInfo().username;
  check("secrets.key: ACL применён (icacls доступен)", acl.status === 0);
  check("secrets.key: наследование отключено", !aclText.includes("(I)"));
  check("secrets.key: доступ только текущему пользователю", aclText.includes(user));
  check(
    "secrets.key: BUILTIN\\Users не имеет доступа",
    !/BUILTIN\\Users/i.test(aclText)
  );
} else {
  const mode = fs.statSync(keyFile).mode & 0o777;
  check("secrets.key: режим 0600", mode === 0o600);
}

// --- 7. Несуществующий/повреждённый ключ -------------------------------------
resetSecretsCache();
const corruptedKey = path.join(process.env.OPENCODE_SCHEDULER_HOME, "secrets.key");
fs.writeFileSync(corruptedKey, "not-32-bytes");
try {
  getSecret("anything");
  check("getSecret с повреждённым ключом не бросает", true);
} catch {
  check("getSecret с повреждённым ключом не бросает", false);
}

// --- 8. Повреждённый secrets.json не затирается ------------------------------
resetSecretsCache();
fs.writeFileSync(corruptedKey, crypto.randomBytes(32));
fs.writeFileSync(secretsFile, "{ это не json");
let corruptReadThrew = false;
try {
  getSecret("hidden");
} catch {
  corruptReadThrew = true;
}
check("getSecret на битом secrets.json не бросает", corruptReadThrew === false);
const pluginDir = path.dirname(secretsFile);
const quarantined = fs
  .readdirSync(pluginDir)
  .filter((name) => name.startsWith("secrets.json.corrupt-"));
check("битый secrets.json отложен в .corrupt-*", quarantined.length === 1);
setSecret("after_corruption", "value12345");
check("после повреждения запись снова работает", getSecret("after_corruption") === "value12345");

// --- 9. P2-20: запись без окна потери и параллельный RMW --------------------
// Раньше writeFileSafe делал rmSync(secrets.json) перед rename: при краше
// между ними файл исчезал. Проверяем, что rm больше нет.
const secretsSource = fs.readFileSync(
  path.join(process.cwd(), "src", "core", "secrets.ts"),
  "utf8",
);
check(
  "writeFileSafe не удаляет secrets.json перед rename",
  !/fs\.rmSync\(SECRETS_FILE/.test(secretsSource),
);

// QA-CI-1: лок от упавшего процесса с «свежим» mtime раньше разблокировался
// только через 10 с stale + 5 с timeout. Проверяем, что мёртвый PID
// обнаруживается сразу, без ожидания таймаута.
const lockTimeoutMs = Number(
  /const SECRETS_LOCK_TIMEOUT_MS = ([\d_]+)/.exec(secretsSource)?.[1].replace(/_/g, ""),
);
check("таймаут лока секретов увеличен для медленного CI", lockTimeoutMs >= 30_000);
const lockFile = path.join(pluginDir, "secrets.json.lock");
fs.writeFileSync(lockFile, "999999", "utf8");
const lockStartedAt = Date.now();
setSecret("fresh_dead_owner_lock", "value-xyz");
const lockElapsedMs = Date.now() - lockStartedAt;
// ST-80.2: проверка мёртвого PID и удаление .lock под параллельной нагрузкой
// занимают до нескольких секунд; жёсткие 5 с давали ложный FAIL, при этом
// одиночная сюита проходила. Оставляем документированный запас, но требуем,
// чтобы путь был заметно короче полного таймаута лока (30 с).
check(
  "свежий лок с мёртвым PID снимается без ожидания таймаута",
  lockElapsedMs < 15_000,
  `elapsedMs=${lockElapsedMs}`
);
check(
  "свежий лок не ждёт полного таймаута лока",
  lockElapsedMs < lockTimeoutMs / 2,
  `elapsedMs=${lockElapsedMs} timeoutMs=${lockTimeoutMs}`
);
deleteSecret("fresh_dead_owner_lock");
check("после снятия осиротевшего лока .lock-файла нет", !fs.existsSync(lockFile));

// PL-85: transient EPERM при создании лока на Windows должен повторяться так же,
// как EEXIST. Проверяем исходный код напрямую — воспроизвести гонку с
// антивирусом в детерминированном тесте невозможно.
check(
  "PL-85: лок секретов повторяет transient EPERM наравне с EEXIST",
  /code !== "EEXIST" && code !== "EPERM"/.test(secretsSource),
);
check(
  "PL-85: комментарий к повтору EPERM содержит метку находки",
  /PL-85[\s\S]{0,260}EPERM|EPERM[\s\S]{0,260}PL-85/.test(secretsSource),
);

// Каждый setSecret — отдельный процесс (как завершение задачи). Без лока
// параллельные RMW теряли записи.
const childScript = path.join(tempRoot, "set-secret-child.mjs");
const secretsModuleUrl = pathToFileURL(
  path.join(process.cwd(), "dist", "core", "secrets.js"),
).href;
fs.writeFileSync(
  childScript,
  `import { setSecret } from ${JSON.stringify(secretsModuleUrl)};\n` +
    `const [name, value] = process.argv.slice(2);\n` +
    `setSecret(name, value);\n`,
  "utf8",
);

function spawnSetSecret(name, value) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [childScript, name, value], {
      env: {
        ...process.env,
        APPDATA: tempRoot,
        OPENCODE_SCHEDULER_HOME: process.env.OPENCODE_SCHEDULER_HOME,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    // Сохраняем вывод ребёнка: раньше stdio:'ignore' скрывал причину child exit 1 на CI.
    let output = "";
    child.stdout?.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.stderr?.on("data", (chunk) => {
      output += chunk.toString();
    });
    child.on("error", reject);
    child.on("exit", (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`child exit ${code}${output.trim() ? `: ${output.trim()}` : ""}`)),
    );
  });
}

const parallelNames = Array.from({ length: 6 }, (_, index) => `parallel_${index}`);
await Promise.all(
  parallelNames.map((name, index) => spawnSetSecret(name, `value-${index}-xyz`)),
);
resetSecretsCache();
const listedNames = new Set(listSecrets().map((item) => item.name));
check(
  "6 параллельных setSecret: все записи сохранены",
  parallelNames.every((name) => listedNames.has(name)),
);
check(
  "параллельные setSecret: значения расшифровываются",
  parallelNames.every((name, index) => getSecret(name) === `value-${index}-xyz`),
);
check(
  "после параллельной записи нет .lock-файла",
  !fs.existsSync(path.join(pluginDir, "secrets.json.lock")),
);

// --- 9b. ST-142.1: async ACL/chmod ---------------------------------------
check("ST-142.1: chmodPrivateAsync/restrictWindowsAclAsync экспортированы", typeof chmodPrivateAsync === "function" && typeof restrictWindowsAclAsync === "function");
const aclProbe = path.join(tempRoot, "acl-probe.txt");
fs.writeFileSync(aclProbe, "probe");
await chmodPrivateAsync(aclProbe);
check("ST-142.1: chmodPrivateAsync на существующем файле не бросает", fs.existsSync(aclProbe));
if (process.platform !== "win32") {
  check("ST-142.1: chmodPrivateAsync на POSIX ставит 0o600", (fs.statSync(aclProbe).mode & 0o777) === 0o600);
}
await restrictWindowsAclAsync(path.join(tempRoot, "no-such-file.txt"));
check("ST-142.1: restrictWindowsAclAsync на отсутствующем файле fail-open (не бросает)", true);

// --- 9c. SE-1.3: ротация, аудит без значений, честные backend'ы -------------
resetSecretsCache();
setSecret("rotate_target", "old-value-123456");
const beforeRotate = results.length;
const rotated = rotateSecret("rotate_target");
check("SE-1.3: rotateSecret возвращает имя и меняет значение", rotated.name === "rotate_target" && getSecret("rotate_target") !== "old-value-123456" && getSecret("rotate_target")?.length > 0);
check(
  "SE-1.3: аудит содержит set и rotate только с именем/временем",
  readSecretAudit(50).some((e) => e.action === "set" && e.name === "rotate_target") &&
    readSecretAudit(50).some((e) => e.action === "rotate" && e.name === "rotate_target"),
);
const auditRaw = fs.readFileSync(SECRETS_AUDIT_FILE, "utf8");
check("SE-1.3: аудит не содержит значений секрета", !auditRaw.includes("old-value-123456") && !auditRaw.includes(String(getSecret("rotate_target"))));
deleteSecret("rotate_target");
check("SE-1.3: delete пишется в аудит", readSecretAudit(50).some((e) => e.action === "delete" && e.name === "rotate_target"));
check("SE-1.3: аудит непустой и лимит работает", readSecretAudit(1).length === 1 && beforeRotate < results.length);

setSecret("backend_local", "local-backend-value");
check("SE-1.3: backend local возвращает значение", resolveSecretFromBackend("backend_local", "local") === "local-backend-value");
process.env.AGENT_STEWARD_SECRET_ENV_ONLY = "env-backend-value";
check("SE-1.3: backend env читает переменную", resolveSecretFromBackend("env_only", "env") === "env-backend-value");
check("SE-1.3: backend auto идёт local→env", resolveSecretFromBackend("env_only", "auto") === "env-backend-value");
check("SE-1.3: отсутствующий env-секрет → undefined", resolveSecretFromBackend("missing_env_secret", "env") === undefined);
let cloudThrew = false;
try {
  resolveSecretFromBackend("backend_local", "vault");
} catch {
  cloudThrew = true;
}
check("SE-1.3: cloud backend честно бросает ошибку, а не fallback", cloudThrew);
check("SE-1.3: normalizeSecretBackend отклоняет неизвестное в auto", normalizeSecretBackend("bogus") === "auto");
delete process.env.AGENT_STEWARD_SECRET_ENV_ONLY;

// --- QW-6/SE-1.3: ephemeral injection, TTL, rotation age, usage anomaly ------
resetEphemeralSecrets();
setSecret(SECRET_NAME, SECRET_VALUE);
const ephNow = Date.now();
const handle = injectSecretAtRuntime(SECRET_NAME, "task-eph", { ttlMs: 60_000, now: ephNow });
check(
  "QW-6/SE-1.3: injectSecretAtRuntime возвращает handle без значения",
  handle.name === SECRET_NAME && handle.taskId === "task-eph" && handle.expiresAt === ephNow + 60_000 && !("value" in handle),
);
check(
  "QW-6/SE-1.3: getInjectedSecret отдаёт значение внутри TTL и только своей задаче",
  getInjectedSecret(SECRET_NAME, "task-eph", ephNow + 1000) === SECRET_VALUE &&
    getInjectedSecret(SECRET_NAME, "other-task", ephNow + 1000) === undefined,
);
check(
  "QW-6/SE-1.3: listInjectedSecrets только имена активных",
  listInjectedSecrets("task-eph", ephNow + 1000).includes(SECRET_NAME),
);
const refs = resolveEphemeralSecretRefs(
  { TOKEN: `\${secret:${SECRET_NAME}}`, MISSING: "${secret:not_injected_secret}" },
  "task-eph",
  ephNow + 1000,
);
check(
  "QW-6/SE-1.3: resolveEphemeralSecretRefs резолвит только injected, недостающие в missing",
  refs.env.TOKEN === SECRET_VALUE && refs.missing.includes("not_injected_secret"),
);
check(
  "QW-6/SE-1.3: TTL истекает и убирает секрет из списка",
  getInjectedSecret(SECRET_NAME, "task-eph", ephNow + 61_000) === undefined &&
    !listInjectedSecrets("task-eph", ephNow + 61_000).includes(SECRET_NAME),
);
injectSecretAtRuntime(SECRET_NAME, "task-eph", { ttlMs: 60_000, now: ephNow });
check(
  "QW-6/SE-1.3: revokeInjectedSecret убирает доступ",
  revokeInjectedSecret(SECRET_NAME, "task-eph") >= 1 &&
    getInjectedSecret(SECRET_NAME, "task-eph", ephNow + 1000) === undefined,
);
const ageInfo = getSecretAgeInfo(SECRET_NAME, { now: Date.now() });
const missingAge = getSecretAgeInfo("missing_secret_name", { now: Date.now() });
check(
  "QW-6/SE-1.3: getSecretAgeInfo — возраст существующего и null у отсутствующего",
  ageInfo.updatedAt !== null && ageInfo.ageMs !== null && ageInfo.ageMs >= 0 && missingAge.updatedAt === null && missingAge.ageMs === null,
);
for (let i = 0; i < 5; i++) recordSecretUsage(SECRET_NAME);
const anomalies = detectSecretUsageAnomalies({ maxUses: 3, windowMs: 60 * 60 * 1000 });
check(
  "QW-6/SE-1.3: detectSecretUsageAnomalies видит всплеск использований",
  anomalies.some((item) => item.name === SECRET_NAME && item.uses >= 5),
);
resetEphemeralSecrets();

// --- QW-6/SE-1.3: асинхронные внешние backend-клиенты (только fake fetch) -----
const backendFetch = (handler) => async (url, init) => handler(String(url), init ?? {});
const jsonResponse = (status, body) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => JSON.stringify(body),
});
let vaultCall = null;
const vaultValue = await resolveSecretFromBackendAsync("db_pass", "vault", {
  vaultAddr: "https://vault.example",
  vaultToken: "vtoken",
  fetchImpl: backendFetch((url, init) => {
    vaultCall = { url, headers: init.headers };
    return jsonResponse(200, { data: { data: { db_pass: "vault-secret" } } });
  }),
});
check(
  "QW-6/SE-1.3: Vault KV v2 resolver читает data.data[name] с токеном",
  vaultValue === "vault-secret" &&
    vaultCall.url === "https://vault.example/v1/secret/data/agent-steward/db_pass" &&
    vaultCall.headers["X-Vault-Token"] === "vtoken",
);
const vaultMissing = await resolveSecretFromBackendAsync("missing_secret", "vault", {
  vaultAddr: "https://vault.example",
  vaultToken: "vtoken",
  fetchImpl: backendFetch(() => jsonResponse(404, {})),
});
check("QW-6/SE-1.3: Vault 404 даёт undefined", vaultMissing === undefined);
let gcpCall = null;
const gcpValue = await resolveSecretFromBackendAsync("api_key", "gcp", {
  gcpProject: "proj-1",
  gcpAccessToken: "gtoken",
  fetchImpl: backendFetch((url, init) => {
    gcpCall = { url, headers: init.headers };
    return jsonResponse(200, { payload: { data: Buffer.from("gcp-secret").toString("base64") } });
  }),
});
check(
  "QW-6/SE-1.3: GCP Secret Manager resolver декодирует base64 payload",
  gcpValue === "gcp-secret" &&
    gcpCall.url ===
      "https://secretmanager.googleapis.com/v1/projects/proj-1/secrets/api_key/versions/latest:access" &&
    gcpCall.headers.Authorization === "Bearer gtoken",
);
let awsCall = null;
const awsValue = await resolveSecretFromBackendAsync("aws_secret", "aws", {
  awsRegion: "eu-west-1",
  awsAccessKeyId: "AKID",
  awsSecretAccessKey: "SECRET",
  awsEndpoint: "https://secrets.example",
  fetchImpl: backendFetch((url, init) => {
    awsCall = { url, headers: init.headers, body: init.body, method: init.method };
    return jsonResponse(200, { SecretString: "aws-secret" });
  }),
});
check(
  "QW-6/SE-1.3: AWS Secrets Manager resolver подписывает SigV4 и читает SecretString",
  awsValue === "aws-secret" &&
    awsCall.url === "https://secrets.example/" &&
    awsCall.method === "POST" &&
    String(awsCall.headers.authorization).startsWith("AWS4-HMAC-SHA256 Credential=AKID/") &&
    JSON.parse(String(awsCall.body)).SecretId === "aws_secret" &&
    JSON.parse(String(awsCall.body)).__target === undefined &&
    String(awsCall.headers["x-amz-target"]).startsWith("secretsmanager."),
);
const awsMissing = await resolveSecretFromBackendAsync("missing_aws", "aws", {
  awsRegion: "eu-west-1",
  awsAccessKeyId: "AKID",
  awsSecretAccessKey: "SECRET",
  fetchImpl: backendFetch(() => jsonResponse(404, { __type: "ResourceNotFoundException" })),
});
check("QW-6/SE-1.3: AWS ResourceNotFoundException даёт undefined", awsMissing === undefined);

// --- 10. Итог ----------------------------------------------------------------
const failures = results.filter((item) => !item.ok);
console.log(`\nSecrets: ${results.length - failures.length}/${results.length} проверок пройдено.`);
if (failures.length > 0) {
  for (const item of failures) console.error(`FAIL: ${item.name}`);
  process.exit(1);
}
