import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { PLUGIN_DIR } from "../types.js";
import { safeStringify } from "../text.js";
import { isProcessAlive } from "./lock.js";
import { spawnWait } from "./async-shell.js";

/**
 * Зашифрованное хранилище секретов (Спринт 26).
 *
 * Зависимостей нет: ключ 32 байта лежит в `secrets.key` (права 0600 на POSIX,
 * на Windows — ACL только для текущего пользователя), сами
 * значения — в `secrets.json`, зашифрованные AES-256-GCM. Имя секрета
 * используется как AAD, поэтому перестановка записей между именами ломает
 * расшифровку. В открытом виде секреты не попадают ни в settings.json, ни в
 * tasks.json, ни в историю, ни в логи — для этого есть resolveSecretRefs()
 * и redactSecretsInText().
 *
 * Ссылка на секрет в env выглядит как `${secret:NAME}`. Ссылка может быть
 * частью значения: `Authorization=Bearer ${secret:GITHUB_TOKEN}`.
 */

export const SECRETS_FILE = path.join(PLUGIN_DIR, "secrets.json");
export const SECRETS_KEY_FILE = path.join(PLUGIN_DIR, "secrets.key");
/** SE-1.3: журнал операций только с именами/временем — никогда со значениями. */
export const SECRETS_AUDIT_FILE = path.join(PLUGIN_DIR, "secrets-audit.jsonl");
export const SECRET_REF_RE = /\$\{secret:([A-Za-z0-9_.-]{1,64})\}/g;
const SECRET_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const KEY_BYTES = 32;

/**
 * P2-20: межпроцессная блокировка записи секретов.
 *
 * setSecret/deleteSecret — это read-modify-write одного JSON. Каждое завершение
 * задачи может быть отдельным процессом, поэтому без лока параллельные записи
 * теряли секреты. Лок синхронный: API setSecret/deleteSecret синхронный и
 * используется из CLI/GUI/плагина, переписывать его на async нельзя.
 */
const SECRETS_LOCK_FILE = `${SECRETS_FILE}.lock`;
// icacls на Windows под параллельной нагрузкой CI может занять секунды;
// 5 с приводило к ложным «Не удалось получить блокировку» даже без краша.
const SECRETS_LOCK_TIMEOUT_MS = 30_000;
let secretsLockDepth = 0;

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** QA-A2.7: разбор внешнего JSON — сужаем unknown до записи перед чтением полей. */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function withSecretsLock<T>(fn: () => T): T {
  // Реентерабельность: loadKey()/readFileSafe() вызываются внутри setSecret.
  if (secretsLockDepth > 0) {
    secretsLockDepth += 1;
    try {
      return fn();
    } finally {
      secretsLockDepth -= 1;
    }
  }

  ensureDir();
  const deadline = Date.now() + SECRETS_LOCK_TIMEOUT_MS;
  for (;;) {
    try {
      const fd = fs.openSync(SECRETS_LOCK_FILE, "wx");
      try {
        fs.writeFileSync(fd, String(process.pid));
      } finally {
        fs.closeSync(fd);
      }
      secretsLockDepth = 1;
      break;
    } catch (err: unknown) {
      // PL-85: на Windows под параллельной нагрузкой/антивирусом создание лока
      // может вернуть transient EPERM вместо EEXIST. Раньше он перебрасывался
      // наружу и флейково ронял test-secrets.mjs в test:parallel; теперь
      // обрабатывается как обычная конкуренция с повтором до deadline.
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST" && code !== "EPERM") throw err;
      try {
        const stat = fs.statSync(SECRETS_LOCK_FILE);
        const rawOwner = fs.readFileSync(SECRETS_LOCK_FILE, "utf8").trim();
        const owner = /^\d+$/.test(rawOwner) ? Number(rawOwner) : NaN;
        // Мёртвый владелец — лок осиротел. PID проверяем независимо от времени
        // жизни файла: свежий лок упавшего процесса раньше блокировал запись
        // на 10 с (stale) + 5 с (timeout) и ложно падал на загруженном CI.
        if (Number.isInteger(owner) && owner > 0 && !isProcessAlive(owner)) {
          fs.rmSync(SECRETS_LOCK_FILE, { force: true });
          continue;
        }
        // Пустой/битый лок с только что созданным mtime может ещё не содержать
        // PID — даём процессу-создателю окно, прежде чем считать его осиротевшим.
        if (Date.now() - stat.mtimeMs > 1_000 && !Number.isInteger(owner)) {
          fs.rmSync(SECRETS_LOCK_FILE, { force: true });
          continue;
        }
        // Лок с живым владельцем не крадём, даже если он создан давно.
      } catch {
        // Лок исчез между stat и read — повторяем попытку.
      }
      if (Date.now() >= deadline) {
        throw new Error("Не удалось получить блокировку хранилища секретов за " + `${SECRETS_LOCK_TIMEOUT_MS} мс.`);
      }
      sleepSync(25);
    }
  }

  try {
    return fn();
  } finally {
    secretsLockDepth = 0;
    try {
      fs.rmSync(SECRETS_LOCK_FILE, { force: true });
    } catch {
      // Не критично: лок всё равно станет stale.
    }
  }
}

interface StoredSecret {
  /** IV в base64 (12 байт). */
  iv: string;
  /** Auth tag в base64 (16 байт). */
  tag: string;
  /** Шифротекст в base64. */
  data: string;
  updatedAt: string;
}

interface SecretsFile {
  version: 1;
  secrets: Record<string, StoredSecret>;
}

export interface SecretListItem {
  name: string;
  /** Маска вида `••••ABCD` — само значение никогда не возвращается. */
  preview: string;
  updatedAt: string;
}

interface CacheEntry {
  stamp: string;
  file: SecretsFile;
}

let cache: CacheEntry | null = null;
let keyCache: { stamp: string; key: Buffer } | null = null;

function warn(message: string, err: unknown): void {
  try {
    console.warn(`[secrets] ${message}: ${err instanceof Error ? err.message : String(err)}`);
  } catch {
    // console может быть недоступен — молча игнорируем.
  }
}

/** Проверяет имя секрета; возвращает trimmed-значение. */
export function validateSecretName(name: string): string {
  const value = String(name ?? "").trim();
  if (!SECRET_NAME_RE.test(value)) {
    throw new Error("Имя секрета: латиница, цифры, '_', '.', '-', от 1 до 64 символов.");
  }
  return value;
}

/** true, если значение содержит хотя бы одну ссылку `${secret:...}`. */
export function hasSecretRef(value: unknown): boolean {
  if (typeof value !== "string") return false;
  SECRET_REF_RE.lastIndex = 0;
  return SECRET_REF_RE.test(value);
}

function ensureDir(): void {
  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
}

let windowsAclWarned = false;

/**
 * Windows-учётка для ACL: `DOMAIN\user`, если домен известен, иначе имя
 * пользователя. icacls принимает оба варианта.
 */
function currentWindowsUser(): string {
  const user = process.env.USERNAME?.trim() || os.userInfo().username;
  const domain = process.env.USERDOMAIN?.trim();
  return domain ? `${domain}\\${user}` : user;
}

/**
 * Ограничивает доступ к файлу текущим пользователем на Windows.
 *
 * На POSIX права задаёт chmod, но на Windows mode из writeFileSync
 * игнорируется: без явного ACL файл наследует права каталога и может быть
 * прочитан другими локальными пользователями. `/inheritance:r` убирает
 * унаследованные ACE, `/grant:r` оставляет полный доступ только владельцу.
 * Ошибка не критична для работы, но один раз пишется в лог: молчаливое
 * понижение защиты недопустимо.
 */
function restrictWindowsAcl(file: string): void {
  try {
    const result = spawnSync("icacls", [file, "/inheritance:r", "/grant:r", `${currentWindowsUser()}:F`], {
      windowsHide: true,
      stdio: "ignore",
    });
    if (result.status === 0) return;
    throw new Error(result.error?.message ?? `icacls завершился с кодом ${result.status}`);
  } catch (err) {
    if (windowsAclWarned) return;
    windowsAclWarned = true;
    warn("не удалось ограничить ACL файла секретов; ключ может быть доступен другим локальным пользователям", err);
  }
}

function chmodPrivate(file: string): void {
  if (process.platform === "win32") {
    restrictWindowsAcl(file);
    return;
  }
  try {
    fs.chmodSync(file, 0o600);
  } catch {
    // ACL на некоторых ФС не поддерживают chmod — не критично.
  }
}

/**
 * ST-142.1: async-аналог restrictWindowsAcl на spawnWait (async-shell).
 * Синхронный setSecret/loadKey сохранены: хранилище спроектировано вокруг
 * синхронного файлового лока (см. шапку модуля), async-вариант — для уже
 * асинхронных серверных путей. Поведение при ошибке то же: один warn за процесс.
 */
export async function restrictWindowsAclAsync(file: string): Promise<void> {
  try {
    const status = await spawnWait("icacls", [file, "/inheritance:r", "/grant:r", `${currentWindowsUser()}:F`], {
      timeout: 5000,
    });
    if (status === 0) return;
    throw new Error(`icacls завершился с кодом ${status}`);
  } catch (err) {
    if (windowsAclWarned) return;
    windowsAclWarned = true;
    warn("не удалось ограничить ACL файла секретов; ключ может быть доступен другим локальным пользователям", err);
  }
}

/** ST-142.1: async-аналог chmodPrivate (Windows → icacls async, POSIX → chmod). */
export async function chmodPrivateAsync(file: string): Promise<void> {
  if (process.platform === "win32") {
    await restrictWindowsAclAsync(file);
    return;
  }
  try {
    await fs.promises.chmod(file, 0o600);
  } catch {
    // ACL на некоторых ФС не поддерживают chmod — не критично.
  }
}

/** Читает или создаёт ключ шифрования. */
function loadKey(): Buffer {
  ensureDir();
  try {
    const stat = fs.statSync(SECRETS_KEY_FILE);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (keyCache?.stamp === stamp) return keyCache.key;
    const raw = fs.readFileSync(SECRETS_KEY_FILE);
    if (raw.length !== KEY_BYTES) {
      throw new Error("повреждён файл ключа секретов");
    }
    // Миграция: ключи, созданные до 1.5.5, на Windows могли не иметь ACL.
    // Повторное ограничение доступа идемпотентно и выполняется один раз за процесс.
    chmodPrivate(SECRETS_KEY_FILE);
    keyCache = { stamp, key: raw };
    return raw;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw err;
    // Два процесса могли одновременно не найти ключ и сгенерировать разный.
    // Под локом перечитываем файл: побеждает первый, остальные используют его ключ.
    return withSecretsLock(() => {
      try {
        const raw = fs.readFileSync(SECRETS_KEY_FILE);
        if (raw.length !== KEY_BYTES) {
          throw new Error("повреждён файл ключа секретов");
        }
        keyCache = {
          stamp: `${fs.statSync(SECRETS_KEY_FILE).mtimeMs}:${raw.length}`,
          key: raw,
        };
        return raw;
      } catch (readErr: unknown) {
        if ((readErr as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw readErr;
      }
      const key = crypto.randomBytes(KEY_BYTES);
      fs.writeFileSync(SECRETS_KEY_FILE, key, { mode: 0o600 });
      chmodPrivate(SECRETS_KEY_FILE);
      keyCache = { stamp: `${fs.statSync(SECRETS_KEY_FILE).mtimeMs}:${KEY_BYTES}`, key };
      return key;
    });
  }
}

function emptyFile(): SecretsFile {
  return { version: 1, secrets: {} };
}

/**
 * Причина, по которой запись в secrets.json заблокирована: файл повреждён и
 * его не удалось отложить в сторону. Иначе первая же запись заменила бы
 * хранилище пустым объектом и уничтожила все секреты.
 */
let corruptedStore: string | null = null;

/**
 * Уносит повреждённый secrets.json в сторону, чтобы следующая запись не
 * затёрла его пустым хранилищем. Возвращает true, если файл удалось убрать.
 */
function quarantineCorruptStore(err: unknown): boolean {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const target = `${SECRETS_FILE}.corrupt-${stamp}`;
  cache = null;
  try {
    fs.renameSync(SECRETS_FILE, target);
    corruptedStore = null;
    warn(`secrets.json повреждён и перемещён в ${target}`, err);
    return true;
  } catch (renameErr) {
    corruptedStore = target;
    warn(
      `secrets.json повреждён, но его не удалось переместить в ${target}. ` +
        "Запись новых секретов заблокирована, чтобы не потерять данные.",
      renameErr,
    );
    return false;
  }
}

/** Читает secrets.json с кэшем по mtime/size. Битый файл откладывается в сторону. */
function readFileSafe(): SecretsFile {
  try {
    const stat = fs.statSync(SECRETS_FILE);
    const stamp = `${stat.mtimeMs}:${stat.size}`;
    if (cache?.stamp === stamp) return cache.file;
    const parsed: unknown = JSON.parse(fs.readFileSync(SECRETS_FILE, "utf8"));
    if (!isRecord(parsed)) {
      throw new Error("некорректный формат secrets.json");
    }
    const rawSecrets = parsed.secrets;
    const secrets: Record<string, StoredSecret> = {};
    if (rawSecrets && typeof rawSecrets === "object" && !Array.isArray(rawSecrets)) {
      for (const [name, entry] of Object.entries(rawSecrets)) {
        const record = entry as Partial<StoredSecret>;
        if (
          SECRET_NAME_RE.test(name) &&
          typeof record?.iv === "string" &&
          typeof record?.tag === "string" &&
          typeof record?.data === "string"
        ) {
          secrets[name] = {
            iv: record.iv,
            tag: record.tag,
            data: record.data,
            updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : new Date(0).toISOString(),
          };
        }
      }
    }
    const file: SecretsFile = { version: 1, secrets };
    cache = { stamp, file };
    return file;
  } catch (err: unknown) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return emptyFile();
    // Не глотаем повреждение молча: иначе setSecret запишет пустой файл поверх.
    quarantineCorruptStore(err);
    return emptyFile();
  }
}

/** Атомарная запись: temp + rename, права 0600. */
function writeFileSafe(file: SecretsFile): void {
  ensureDir();
  // Уникальный temp: два процесса не должны писать в один и тот же файл.
  const tmp = `${SECRETS_FILE}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(file, null, 2), { encoding: "utf8", mode: 0o600 });
  // Без предварительного rm: rename на POSIX и Windows атомарно заменяет файл,
  // а rm открывал окно, в котором secrets.json отсутствовал при краше.
  fs.renameSync(tmp, SECRETS_FILE);
  chmodPrivate(SECRETS_FILE);
  try {
    const stat = fs.statSync(SECRETS_FILE);
    cache = { stamp: `${stat.mtimeMs}:${stat.size}`, file };
  } catch {
    cache = null;
  }
}

function encryptValue(name: string, value: string, key: Buffer): StoredSecret {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(name, "utf8"));
  const data = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
  return {
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: data.toString("base64"),
    updatedAt: new Date().toISOString(),
  };
}

function decryptValue(name: string, entry: StoredSecret, key: Buffer): string {
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(entry.iv, "base64"));
  decipher.setAAD(Buffer.from(name, "utf8"));
  decipher.setAuthTag(Buffer.from(entry.tag, "base64"));
  return Buffer.concat([decipher.update(Buffer.from(entry.data, "base64")), decipher.final()]).toString("utf8");
}

export type SecretAuditAction = "set" | "rotate" | "delete" | "use";

export interface SecretAuditEntry {
  at: string;
  action: SecretAuditAction;
  name: string;
}

function appendSecretAudit(action: SecretAuditAction, name: string): void {
  try {
    // Локальный журнал: только имена и время, без значения и preview.
    fs.appendFileSync(SECRETS_AUDIT_FILE, `${JSON.stringify({ at: new Date().toISOString(), action, name })}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
  } catch (err) {
    warn("не удалось записать аудит секретов", err);
  }
}

/** SE-1.3: читает последние записи локального журнала (битые строки пропускаются). */
export function readSecretAudit(limit = 100): SecretAuditEntry[] {
  if (!fs.existsSync(SECRETS_AUDIT_FILE)) return [];
  const max = Number.isInteger(limit) && limit > 0 ? Math.min(limit, 10_000) : 100;
  const lines = fs.readFileSync(SECRETS_AUDIT_FILE, "utf8").split(/\r?\n/).filter(Boolean);
  const result: SecretAuditEntry[] = [];
  for (const line of lines.slice(-max)) {
    try {
      const entry: unknown = JSON.parse(line);
      if (
        isRecord(entry) &&
        typeof entry.at === "string" &&
        typeof entry.name === "string" &&
        (entry.action === "set" || entry.action === "rotate" || entry.action === "delete" || entry.action === "use")
      ) {
        result.push({ at: entry.at, action: entry.action, name: entry.name });
      }
    } catch {
      // Битая строка журнала не ломает чтение остальных.
    }
  }
  return result;
}

/** Сохраняет (или перезаписывает) секрет. Значение не логируется. */
export function setSecret(name: string, value: string): SecretListItem {
  if (corruptedStore) {
    throw new Error(
      `Хранилище секретов повреждено (${corruptedStore}). ` +
        "Устраните проблему с файлом перед записью новых секретов.",
    );
  }
  const secretName = validateSecretName(name);
  const text = String(value ?? "");
  return withSecretsLock(() => {
    const key = loadKey();
    const file = readFileSafe();
    file.secrets[secretName] = encryptValue(secretName, text, key);
    writeFileSafe(file);
    appendSecretAudit("set", secretName);
    return {
      name: secretName,
      preview: previewOf(text),
      updatedAt: file.secrets[secretName].updatedAt,
    };
  });
}

/** Читает секрет; undefined, если его нет или он не расшифровывается. */
export function getSecret(name: string): string | undefined {
  try {
    const secretName = validateSecretName(name);
    const file = readFileSafe();
    const entry = file.secrets[secretName];
    if (!entry) return undefined;
    return decryptValue(secretName, entry, loadKey());
  } catch (err) {
    warn("не удалось расшифровать секрет", err);
    return undefined;
  }
}

/** true, если секрет существует и расшифровывается. */
export function hasSecret(name: string): boolean {
  return getSecret(name) !== undefined;
}

/** Удаляет секрет; true — запись была. */
export function deleteSecret(name: string): boolean {
  const secretName = validateSecretName(name);
  return withSecretsLock(() => {
    const file = readFileSafe();
    if (!(secretName in file.secrets)) return false;
    delete file.secrets[secretName];
    writeFileSafe(file);
    appendSecretAudit("delete", secretName);
    return true;
  });
}

/**
 * SE-1.3: ротация значения. Без явного нового значения генерируется случайный
 * base64url (32 байта). Старое значение никуда не копируется и не логируется.
 */
export function rotateSecret(name: string, value?: string): SecretListItem {
  const secretName = validateSecretName(name);
  const next = value !== undefined ? String(value) : crypto.randomBytes(32).toString("base64url");
  const item = setSecret(secretName, next);
  appendSecretAudit("rotate", secretName);
  return item;
}

/**
 * SE-1.3: честный seam бэкендов. Локальное хранилище и env-переменные
 * работают физически; облачные бэкенды объявлены, но НЕ реализованы —
 * вызов бросает ошибку вместо молчаливого fall-back в локальный секрет.
 */
export const SECRET_BACKENDS = ["auto", "local", "env", "vault", "aws", "gcp"] as const;
export type SecretBackend = (typeof SECRET_BACKENDS)[number];

export function normalizeSecretBackend(value: unknown): SecretBackend {
  if (typeof value === "string" && (SECRET_BACKENDS as readonly string[]).includes(value)) {
    return value as SecretBackend;
  }
  return "auto";
}

export function resolveSecretFromBackend(name: string, backend: SecretBackend = "auto"): string | undefined {
  const secretName = validateSecretName(name);
  if (backend === "auto" || backend === "local") {
    const local = getSecret(secretName);
    if (local !== undefined) return local;
    if (backend === "local") return undefined;
  }
  if (backend === "auto" || backend === "env") {
    const envName = `AGENT_STEWARD_SECRET_${secretName.replace(/[.-]/g, "_").toUpperCase()}`;
    const envValue = process.env[envName];
    if (envValue !== undefined && envValue !== "") return envValue;
    if (backend === "env") return undefined;
  }
  if (backend === "vault" || backend === "aws" || backend === "gcp") {
    throw new Error(
      `Секретный backend ${backend} не реализован локально: нужен внешний провайдер и явная конфигурация. ` +
        "Используйте local/env или настройте интеграцию провайдера.",
    );
  }
  return undefined;
}

export interface SecretBackendResolveOptions {
  /** Инъекция сети для тестов; по умолчанию глобальный fetch. */
  fetchImpl?: typeof fetch;
  /** Окружение; по умолчанию process.env. */
  env?: Record<string, string | undefined>;
  /** Vault KV v2: адрес, токен, mount и путь. */
  vaultAddr?: string;
  vaultToken?: string;
  vaultMount?: string;
  vaultPath?: string;
  /** GCP Secret Manager: проект и OAuth access token. */
  gcpProject?: string;
  gcpAccessToken?: string;
  /** AWS Secrets Manager: регион, ключи, опциональный session token и endpoint. */
  awsRegion?: string;
  awsAccessKeyId?: string;
  awsSecretAccessKey?: string;
  awsSessionToken?: string;
  awsEndpoint?: string;
}

function backendEnv(options: SecretBackendResolveOptions, key: string): string {
  const env = options.env ?? process.env;
  const value = env[key];
  return typeof value === "string" ? value.trim() : "";
}

function sha256Hex(value: string): string {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function hmacSha256(key: Buffer | string, value: string): Buffer {
  return crypto.createHmac("sha256", key).update(value, "utf8").digest();
}

async function resolveVaultSecret(
  name: string,
  options: SecretBackendResolveOptions,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  const addr = (options.vaultAddr ?? backendEnv(options, "VAULT_ADDR") ?? "").trim().replace(/\/+$/, "");
  const token = (options.vaultToken ?? backendEnv(options, "VAULT_TOKEN") ?? "").trim();
  if (!addr || !token) {
    throw new Error("Vault backend: задайте vaultAddr/VAULT_ADDR и vaultToken/VAULT_TOKEN");
  }
  const mount = (options.vaultMount || backendEnv(options, "AGENT_STEWARD_VAULT_MOUNT") || "secret").trim();
  const basePath = (options.vaultPath || backendEnv(options, "AGENT_STEWARD_VAULT_PATH") || "agent-steward")
    .trim()
    .replace(/^\/+|\/+$/g, "");
  const url = `${addr}/v1/${encodeURIComponent(mount)}/data/${basePath ? `${basePath}/` : ""}${encodeURIComponent(name)}`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { "X-Vault-Token": token, Accept: "application/json" },
  });
  if (response.status === 404) return undefined;
  const raw = await response.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    throw new Error(`Vault backend: HTTP ${response.status} для секрета ${name}`);
  }
  const data =
    parsed && typeof parsed === "object" && "data" in parsed ? (parsed as { data?: unknown }).data : undefined;
  const inner = data && typeof data === "object" && "data" in data ? (data as { data?: unknown }).data : data;
  const value = inner && typeof inner === "object" ? (inner as Record<string, unknown>)[name] : undefined;
  if (value === undefined) return undefined;
  if (typeof value !== "string") throw new Error(`Vault backend: значение секрета ${name} не строка`);
  return value;
}

async function resolveGcpSecret(
  name: string,
  options: SecretBackendResolveOptions,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  const project = (options.gcpProject ?? backendEnv(options, "AGENT_STEWARD_GCP_PROJECT") ?? "").trim();
  const token = (options.gcpAccessToken ?? backendEnv(options, "AGENT_STEWARD_GCP_ACCESS_TOKEN") ?? "").trim();
  if (!project || !token) {
    throw new Error(
      "GCP backend: задайте gcpProject/AGENT_STEWARD_GCP_PROJECT и gcpAccessToken/AGENT_STEWARD_GCP_ACCESS_TOKEN",
    );
  }
  const url =
    "https://secretmanager.googleapis.com/v1/projects/" +
    `${encodeURIComponent(project)}/secrets/${encodeURIComponent(name)}/versions/latest:access`;
  const response = await fetchImpl(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
  });
  if (response.status === 404) return undefined;
  const raw = await response.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) throw new Error(`GCP backend: HTTP ${response.status} для секрета ${name}`);
  const payload =
    parsed && typeof parsed === "object" && "payload" in parsed ? (parsed as { payload?: unknown }).payload : undefined;
  const encoded =
    payload && typeof payload === "object" && "data" in payload ? (payload as { data?: unknown }).data : undefined;
  if (typeof encoded !== "string") return undefined;
  return Buffer.from(encoded, "base64").toString("utf8");
}

async function resolveAwsSecret(
  name: string,
  options: SecretBackendResolveOptions,
  fetchImpl: typeof fetch,
): Promise<string | undefined> {
  const region = (
    options.awsRegion ??
    backendEnv(options, "AWS_REGION") ??
    backendEnv(options, "AWS_DEFAULT_REGION") ??
    ""
  ).trim();
  const accessKeyId = (options.awsAccessKeyId ?? backendEnv(options, "AWS_ACCESS_KEY_ID") ?? "").trim();
  const secretAccessKey = (options.awsSecretAccessKey ?? backendEnv(options, "AWS_SECRET_ACCESS_KEY") ?? "").trim();
  const sessionToken = (options.awsSessionToken ?? backendEnv(options, "AWS_SESSION_TOKEN") ?? "").trim();
  if (!region || !accessKeyId || !secretAccessKey) {
    throw new Error(
      "AWS backend: задайте awsRegion/AWS_REGION, awsAccessKeyId/AWS_ACCESS_KEY_ID и awsSecretAccessKey/AWS_SECRET_ACCESS_KEY",
    );
  }
  const endpoint = (options.awsEndpoint ?? `https://secretsmanager.${region}.amazonaws.com`).replace(/\/+$/, "");
  const target = "secretsmanager.GetSecretValue";
  const body = JSON.stringify({ SecretId: name });
  const parsedUrl = new URL(endpoint);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const headers: Record<string, string> = {
    "content-type": "application/x-amz-json-1.1",
    host: parsedUrl.host,
    "x-amz-date": amzDate,
    "x-amz-target": target,
  };
  if (sessionToken) headers["x-amz-security-token"] = sessionToken;
  const signedHeaderNames = Object.keys(headers).sort();
  const canonicalHeaders = signedHeaderNames.map((key) => `${key}:${headers[key]}\n`).join("");
  const signedHeaders = signedHeaderNames.join(";");
  const canonicalRequest = [
    "POST",
    parsedUrl.pathname || "/",
    "",
    canonicalHeaders,
    signedHeaders,
    sha256Hex(body),
  ].join("\n");
  const scope = `${dateStamp}/${region}/secretsmanager/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmacSha256(
    hmacSha256(hmacSha256(hmacSha256(`AWS4${secretAccessKey}`, dateStamp), region), "secretsmanager"),
    "aws4_request",
  );
  const signature = crypto.createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  const response = await fetchImpl(parsedUrl.toString(), {
    method: "POST",
    headers,
    body,
  });
  const raw = await response.text().catch(() => "");
  let parsed: unknown = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (
    response.status === 404 ||
    (parsed && typeof parsed === "object" && (parsed as { __type?: string }).__type?.includes("ResourceNotFound"))
  ) {
    return undefined;
  }
  if (!response.ok) throw new Error(`AWS backend: HTTP ${response.status} для секрета ${name}`);
  if (!parsed || typeof parsed !== "object") return undefined;
  const record = parsed as { SecretString?: unknown; SecretBinary?: unknown };
  if (typeof record.SecretString === "string") return record.SecretString;
  if (typeof record.SecretBinary === "string") return Buffer.from(record.SecretBinary, "base64").toString("utf8");
  return undefined;
}

/**
 * SE-1.3: асинхронное чтение секрета из внешнего backend с явной
 * конфигурацией и инъекцией fetch. Sync-вариант выше остаётся для local/env
 * и честно отказывает для облака; этот вариант реализует протоколы
 * Vault KV v2, GCP Secret Manager и AWS Secrets Manager (SigV4).
 */
export async function resolveSecretFromBackendAsync(
  name: string,
  backend: SecretBackend = "auto",
  options: SecretBackendResolveOptions = {},
): Promise<string | undefined> {
  const secretName = validateSecretName(name);
  if (backend === "auto" || backend === "local" || backend === "env") {
    try {
      return resolveSecretFromBackend(secretName, backend);
    } catch {
      return undefined;
    }
  }
  const fetchImpl = options.fetchImpl ?? fetch;
  if (backend === "vault") return resolveVaultSecret(secretName, options, fetchImpl);
  if (backend === "gcp") return resolveGcpSecret(secretName, options, fetchImpl);
  if (backend === "aws") return resolveAwsSecret(secretName, options, fetchImpl);
  return undefined;
}

function previewOf(value: string): string {
  const text = String(value ?? "");
  if (!text) return "••••";
  const tail = text.length >= 4 ? text.slice(-4) : "";
  return tail ? `••••${tail}` : "••••";
}

/** Список секретов без значений (только имена, маски и время обновления). */
export function listSecrets(): SecretListItem[] {
  const file = readFileSafe();
  return Object.keys(file.secrets)
    .sort((a, b) => a.localeCompare(b))
    .map((name) => {
      let preview = "••••";
      try {
        const value = decryptValue(name, file.secrets[name], loadKey());
        preview = previewOf(value);
      } catch {
        preview = "••••";
      }
      return { name, preview, updatedAt: file.secrets[name].updatedAt };
    });
}

/** Подставляет все ссылки `${secret:NAME}` в строку. Если задан allowedSecretNames — заменяются только ссылки на имена из этого списка (scoped-инъекция), остальные оставляются без изменений. */
export function expandSecretRefs(value: string, allowedSecretNames?: string[]): { value: string; missing: string[] } {
  const missing = new Set<string>();
  const allowed = allowedSecretNames ? new Set(allowedSecretNames) : null;
  const result = String(value ?? "").replace(SECRET_REF_RE, (_match, name: string) => {
    if (allowed && !allowed.has(name)) {
      // Секрет не разрешён для этой задачи — оставляем ссылку как есть.
      return _match;
    }
    const secret = getSecret(name);
    if (secret === undefined) {
      // Не подменяем значение пустой строкой: молчаливая пустая переменная
      // маскирует ошибку. Ссылка остаётся как есть, имя попадает в missing.
      missing.add(name);
      return _match;
    }
    return secret;
  });
  return { value: result, missing: [...missing] };
}

/**
 * Разворачивает ссылки во всех значениях env. Отсутствующие секреты остаются
 * в виде `${secret:NAME}` и попадают в `missing` (только имена — без значений):
 * пустая подстановка скрывала бы ошибку конфигурации.
 * Если задан allowedSecretNames — инжектит в env только реально используемые секреты.
 */
export function resolveSecretRefs(
  env: Record<string, string>,
  allowedSecretNames?: string[],
): { env: Record<string, string>; missing: string[] } {
  const resolved: Record<string, string> = {};
  const missing = new Set<string>();
  for (const [key, value] of Object.entries(env ?? {})) {
    const result = expandSecretRefs(String(value ?? ""), allowedSecretNames);
    resolved[key] = result.value;
    for (const name of result.missing) missing.add(name);
  }
  return { env: resolved, missing: [...missing] };
}

/* ------------------------------------------------------------------------- *
 * QW-6 (SE-1.3.1–1.3.4): TTL/grace-возраст секрета, аудит использований с
 * детектом аномалий и эфемерная runtime-инъекция на время задачи.
 * Значение живёт только в памяти процесса до отзыва/истечения TTL и
 * НИКОГДА не пишется в secrets.json: в журнал попадают только имена.
 * ------------------------------------------------------------------------- */

export interface SecretAgeInfo {
  name: string;
  updatedAt: string | null;
  ageMs: number | null;
  dueForRotation: boolean;
  inGracePeriod: boolean;
}

export interface SecretRotationPolicyOptions {
  maxAgeMs?: number;
  graceMs?: number;
  now?: number;
}

/** SE-1.3: возраст секрета по `updatedAt`; ротацияdue после maxAge + grace. */
export function getSecretAgeInfo(name: string, options: SecretRotationPolicyOptions = {}): SecretAgeInfo {
  const secretName = validateSecretName(name);
  const file = readFileSafe();
  const entry = file.secrets[secretName];
  if (!entry) return { name: secretName, updatedAt: null, ageMs: null, dueForRotation: false, inGracePeriod: false };
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const updatedMs = Date.parse(entry.updatedAt);
  const ageMs = Number.isFinite(updatedMs) ? Math.max(0, now - updatedMs) : null;
  const maxAgeMs =
    typeof options.maxAgeMs === "number" && Number.isFinite(options.maxAgeMs) && options.maxAgeMs > 0
      ? options.maxAgeMs
      : 90 * 24 * 60 * 60 * 1000;
  const graceMs =
    typeof options.graceMs === "number" && Number.isFinite(options.graceMs) && options.graceMs >= 0
      ? options.graceMs
      : 7 * 24 * 60 * 60 * 1000;
  const dueForRotation = ageMs !== null && ageMs > maxAgeMs;
  return {
    name: secretName,
    updatedAt: entry.updatedAt,
    ageMs,
    dueForRotation,
    inGracePeriod: ageMs !== null && ageMs > maxAgeMs && ageMs <= maxAgeMs + graceMs,
  };
}

/** SE-1.3: фиксирует одно использование секрета (только имя, без значения). */
export function recordSecretUsage(name: string): void {
  appendSecretAudit("use", validateSecretName(name));
}

export interface SecretUsageAnomaly {
  name: string;
  uses: number;
  windowMs: number;
}

/** SE-1.3: аномалия = > maxUses использований одного секрета в окне. */
export function detectSecretUsageAnomalies(
  options: { windowMs?: number; maxUses?: number; now?: number; limit?: number } = {},
): SecretUsageAnomaly[] {
  const windowMs =
    typeof options.windowMs === "number" && Number.isFinite(options.windowMs) && options.windowMs > 0
      ? options.windowMs
      : 60 * 60 * 1000;
  const maxUses =
    typeof options.maxUses === "number" && Number.isFinite(options.maxUses) && options.maxUses >= 1
      ? Math.trunc(options.maxUses)
      : 100;
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  const counts = new Map<string, number>();
  for (const entry of readSecretAudit(10_000)) {
    if (entry.action !== "use") continue;
    const at = Date.parse(entry.at);
    if (Number.isFinite(at) && now - at <= windowMs && now - at >= 0) {
      counts.set(entry.name, (counts.get(entry.name) ?? 0) + 1);
    }
  }
  return [...counts.entries()]
    .filter(([, uses]) => uses > maxUses)
    .map(([name, uses]) => ({ name, uses, windowMs }))
    .sort((a, b) => b.uses - a.uses || a.name.localeCompare(b.name))
    .slice(
      0,
      typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
        ? Math.trunc(options.limit)
        : 20,
    );
}

export interface EphemeralSecretHandle {
  name: string;
  taskId: string;
  expiresAt: number;
  /** Имя env-переменной, в которую задача может подставить значение через getInjectedSecret. */
  envVar: string;
}

interface EphemeralSecretEntry {
  value: string;
  expiresAt: number;
}

const ephemeralSecrets = new Map<string, EphemeralSecretEntry>();

function ephemeralKey(name: string, taskId: string): string {
  return `${taskId}\0${name}`;
}

function pruneEphemeralSecrets(now: number): number {
  let removed = 0;
  for (const [key, entry] of ephemeralSecrets) {
    if (entry.expiresAt <= now) {
      ephemeralSecrets.delete(key);
      removed++;
    }
  }
  return removed;
}

/**
 * SE-1.3.4: `injectSecretAtRuntime(secretId, taskId)` — эфемерная инъекция:
 * значение читается из локального хранилища в память процесса под
 * (taskId, secretId) с TTL (по умолчанию 15 минут) и не сохраняется на диск.
 * Хэндл значения НЕ несёт; вызывающий получает его через getInjectedSecret.
 */
export function injectSecretAtRuntime(
  secretId: string,
  taskId: string,
  options: { ttlMs?: number; now?: number; allowedNames?: readonly string[] } = {},
): EphemeralSecretHandle {
  const name = validateSecretName(secretId);
  const task = String(taskId ?? "").trim();
  if (!task) throw new Error("injectSecretAtRuntime: taskId обязателен");
  const value = getSecret(name);
  if (value === undefined) throw new Error(`injectSecretAtRuntime: секрет ${name} не найден в локальном хранилище`);
  const now = typeof options.now === "number" && Number.isFinite(options.now) ? options.now : Date.now();
  pruneEphemeralSecrets(now);
  const ttlMs =
    typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? Math.trunc(options.ttlMs)
      : 15 * 60 * 1000;
  const expiresAt = now + ttlMs;
  ephemeralSecrets.set(ephemeralKey(name, task), { value, expiresAt });
  return {
    name,
    taskId: task,
    expiresAt,
    envVar: `AGENT_STEWARD_SECRET_${name.replace(/[.-]/g, "_").toUpperCase()}`,
  };
}

/** SE-1.3.4: значение эфемерной инъекции; undefined после отзыва/TTL. */
export function getInjectedSecret(secretId: string, taskId: string, now: number = Date.now()): string | undefined {
  const name = validateSecretName(secretId);
  const key = ephemeralKey(name, String(taskId ?? "").trim());
  const entry = ephemeralSecrets.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt <= now) {
    ephemeralSecrets.delete(key);
    return undefined;
  }
  return entry.value;
}

/** SE-1.3.4: отзыв одной эфемерной инъекции (или всех при пустом secretId). */
export function revokeInjectedSecret(secretId: string, taskId: string): number {
  const task = String(taskId ?? "").trim();
  if (!task) return 0;
  if (!secretId) {
    let removed = 0;
    for (const key of ephemeralSecrets.keys()) {
      if (key.startsWith(`${task}\0`)) {
        ephemeralSecrets.delete(key);
        removed++;
      }
    }
    return removed;
  }
  const name = validateSecretName(secretId);
  return ephemeralSecrets.delete(ephemeralKey(name, task)) ? 1 : 0;
}

/** SE-1.3.4: имена эфемерно инжектнутых секретов задачи (без значений). */
export function listInjectedSecrets(taskId: string, now: number = Date.now()): string[] {
  pruneEphemeralSecrets(Number.isFinite(now) ? now : Date.now());
  const task = String(taskId ?? "").trim();
  if (!task) return [];
  const names: string[] = [];
  for (const key of ephemeralSecrets.keys()) {
    const [keyTask, name] = key.split("\0");
    if (keyTask === task && name) names.push(name);
  }
  return names.sort();
}

/** SE-1.3.4: подставляет `${secret:NAME}` только из эфемерных инъекций задачи. */
export function resolveEphemeralSecretRefs(
  env: Record<string, string>,
  taskId: string,
  now: number = Date.now(),
): { env: Record<string, string>; missing: string[] } {
  const missing = new Set<string>();
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(env ?? {})) {
    resolved[key] = String(value ?? "").replace(SECRET_REF_RE, (_match, name: string) => {
      const secret = getInjectedSecret(name, taskId, now);
      if (secret === undefined) {
        missing.add(name);
        return _match;
      }
      return secret;
    });
  }
  return { env: resolved, missing: [...missing] };
}

export function resetEphemeralSecrets(): void {
  ephemeralSecrets.clear();
}

/** Все расшифрованные значения (для редактирования текста). Кэш на 5 секунд. */
let valuesCache: { at: number; values: string[] } | null = null;

function knownSecretValues(): string[] {
  const now = Date.now();
  if (valuesCache && now - valuesCache.at < 5_000) return valuesCache.values;
  const file = readFileSafe();
  const values: string[] = [];
  let key: Buffer;
  try {
    key = loadKey();
  } catch {
    return [];
  }
  for (const [name, entry] of Object.entries(file.secrets)) {
    try {
      const value = decryptValue(name, entry, key);
      if (value.length >= 4) values.push(value);
    } catch {
      // повреждённая запись пропускается
    }
  }
  // Длинные значения первыми, чтобы не оставить хвост после короткой замены.
  values.sort((a, b) => b.length - a.length);
  valuesCache = { at: now, values };
  return values;
}

/**
 * Вырезает из произвольного текста известные значения секретов и типовые
 * присваивания вида `TOKEN=...` / `password: ...`.
 */
export function redactSecretsInText(text: unknown, options?: { genericPatterns?: boolean }): string {
  const source = typeof text === "string" ? text : safeStringify(text ?? "");
  if (!source) return source;
  let result = source;
  const genericPatterns = options?.genericPatterns !== false;

  // ST-53.4: целиком защищаем присваивания, значение которых — ссылка на
  // секрет (`Authorization: Bearer ${secret:NAME}`, `TOKEN=${secret:NAME}`).
  // Общий шаблон `AUTH`/`TOKEN` хватал следующее слово: `Bearer` заменялся
  // на `***`, а в логах и артефактах терялся осмысленный префикс. Защита
  // фрагмента, а не всей строки, сохраняет маскировку остальных секретов.
  const protectedFragments: string[] = [];
  if (genericPatterns) {
    result = result.replace(
      /(["']?)\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|CREDENTIAL|AUTH)[A-Za-z0-9_]*)\b\1(\s*[=:]\s*)(["']?)(?:([^\s"',;]+)\s+)?(\$\{secret:[A-Za-z0-9_.-]{1,64}\})\4/gi,
      (match: string) => {
        const placeholder = `\u0000REF_FRAGMENT_${protectedFragments.length}\u0000`;
        protectedFragments.push(match);
        return placeholder;
      },
    );
  }

  // Защищаем оставшиеся ссылки ${secret:NAME} от общих правил маскировки:
  // слово "secret" попадает под чувствительные ключи и ломало бы ссылки.
  const protectedRefs: string[] = [];
  result = result.replace(SECRET_REF_RE, (_match: string, name: string) => {
    const placeholder = `\u0000SECRET_REF_${protectedRefs.length}\u0000`;
    protectedRefs.push(`\${secret:${name}}`);
    return placeholder;
  });

  for (const value of knownSecretValues()) {
    if (!value) continue;
    result = result.split(value).join("***");
  }

  if (genericPatterns) {
    result = result.replace(
      /(["']?)\b([A-Za-z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|APIKEY|CREDENTIAL|AUTH)[A-Za-z0-9_]*)\b\1(\s*[=:]\s*)(["']?)([^\s"',;]+)\4/gi,
      (_match: string, openQuote: string, key: string, sep: string, quote: string) =>
        `${openQuote}${key}${openQuote}${sep}${quote}***${quote}`,
    );
  }

  // Восстанавливаем защищённые ссылки и фрагменты со ссылками.
  for (let i = 0; i < protectedRefs.length; i++) {
    result = result.split(`\u0000SECRET_REF_${i}\u0000`).join(protectedRefs[i]);
  }
  for (let i = 0; i < protectedFragments.length; i++) {
    result = result.split(`\u0000REF_FRAGMENT_${i}\u0000`).join(protectedFragments[i]);
  }

  return result;
}

/**
 * ST-53.2: рекурсивная маскировка определения задачи перед сохранением и
 * экспортом. `tasks.json`/`definition_json` и экспортный JSON — единственные
 * места, куда пользовательский промпт и хуки попадают дословно; маскировка на
 * этом границе не даёт plaintext-токену осесть в хранилище или уйти в файл.
 * Ссылки `${secret:NAME}` сохраняются: `redactSecretsInText()` защищает их
 * отдельно, поэтому runtime-подстановка секретов не ломается.
 */
export function redactTaskDefinitionSecrets<T>(value: T): T {
  if (typeof value === "string") {
    // ST-53.4: решение о отключении общего шаблона принимается внутри
    // redactSecretsInText() по наличию ссылки — единая логика для storage,
    // логов и артефактов. Известные значения всё равно маскируются.
    return redactSecretsInText(value) as T;
  }
  if (Array.isArray(value)) {
    const items: unknown[] = value as unknown[];
    return items.map((item) => redactTaskDefinitionSecrets(item)) as T;
  }
  if (value && typeof value === "object" && !(value instanceof Date)) {
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      result[key] = redactTaskDefinitionSecrets(item);
    }
    return result as T;
  }
  return value;
}

/** Сбрасывает кэши (для тестов и после ручного изменения файлов). */
export function resetSecretsCache(): void {
  cache = null;
  keyCache = null;
  valuesCache = null;
}

/**
 * Собирает уникальные имена секретов из всех переданных строк, содержащих
 * ссылки вида ${secret:NAME}. Возвращает отсортированный список имён.
 * Используется для scoped-инъекции: только упомянутые секреты попадают в env задачи.
 */
export function collectSecretNames(...values: (string | undefined)[]): string[] {
  const names = new Set<string>();
  for (const value of values) {
    if (!value) continue;
    SECRET_REF_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = SECRET_REF_RE.exec(value)) !== null) {
      names.add(match[1]);
    }
  }
  return [...names].sort();
}
