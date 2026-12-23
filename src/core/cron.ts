/**
 * Чистая математика расписаний (cron/окна/one-shot/watch-paths), перенесена из
 * schedule-v2.ts + task-next-run.ts + one-shot.ts + watch-paths.ts + cron-to-schtasks.ts
 * при удалении OS-бэкендов планировщика (SCOPE-3). Без I/O и без регистрации в ОС.
 */
import type { CronConversion } from "../types.js";
import { t } from "../i18n.js";
import { isAbsolute, normalize, relative, resolve } from "node:path";
import type { TaskDefinition } from "../task-transfer.js";

// --- convertCronToSchTasks (бывший cron-to-schtasks.ts, inline) ---
/**
 * Сообщение об ошибке, возвращаемое при встрече неподдерживаемого cron-выражения.
 * Содержит описание поддерживаемого подмножества.
 * Собрано конкатенацией, чтобы избежать последовательности закрывающего комментария внутри строк.
 */
const UNSUPPORTED_ERROR =
  "Неподдерживаемое cron-выражение.\n" +
  "\n" +
  "Поддерживаемое подмножество cron (5 полей: минута час день_месяца месяц день_недели):\n" +
  "  * * * * *              -> MINUTE, каждую минуту (/mo 1)\n" +
  "  */N * * * *            -> MINUTE, каждые N минут (/mo N)\n" +
  "  M * * * *              -> HOURLY, ежечасно в MM минут (/st 00:MM)\n" +
  "  M H * * *              -> DAILY, ежедневно в HH:MM (/st HH:MM)\n" +
  "  M H * * D              -> WEEKLY, по неделям в день D в HH:MM (/d D /st HH:MM)\n" +
  "  M H D * *              -> MONTHLY, первого числа каждого месяца (/d D /st HH:MM)\n" +
  "  M H D M *              -> MONTHLY в указанном месяце (/m JAN..DEC), раз в год\n" +
  "\n" +
  "Не поддерживаются: диапазоны (1-5), списки (1,2,3), комбинации месяца и дня недели,\n" +
  "*/N в поле дня месяца или дня недели, а также любые другие сложные выражения.\n" +
  "Выражение `M H */N * *` намеренно не превращается в DAILY /mo N: cron отсчитывает\n" +
  "дни от 1-го числа месяца, а /mo N — от даты создания задачи, поэтому расписания\n" +
  "не совпадают. Такие задачи выполняются в режиме минутного опроса (minute-poll).\n" +
  "Пожалуйста, упростите расписание, используя одно из поддерживаемых выше выражений.";

/** Дни недели для schtasks /d (0 и 7 = воскресенье). */
const DAY_OF_WEEK_MAP: Record<string, string> = {
  "0": "SUN",
  "1": "MON",
  "2": "TUE",
  "3": "WED",
  "4": "THU",
  "5": "FRI",
  "6": "SAT",
  "7": "SUN",
};

/**
 * PL-110: cron-месяц 1..12 -> токен `schtasks /m`.
 *
 * Реальный вызов `schtasks /create` на ru-RU (23.11.2026) показал, что `/m`
 * принимает ТОЛЬКО трёхбуквенные английские аббревиатуры JAN..DEC:
 *   /m DEC       -> успех (в XML: <ScheduleByMonth><December/>)
 *   /m 12        -> «ОШИБКА: Неправильное значение параметра /M»
 *   /m ДЕК       -> та же ошибка (имя месяца на языке системы не помогает)
 *   /m DECEMBER  -> та же ошибка (полное английское имя не помогает)
 * Именно эти токены перечислены и в локализованной справке `schtasks /create /?`,
 * поэтому они корректны для любой локали Windows (в т.ч. русской).
 *
 * PL-56 пытался обойти ошибку числом 1..12 — это было неверно и приводило к
 * PL-110. Правильный формат — аббревиатура, а не число и не полное имя.
 */
const MONTH_MAP: Record<string, string> = {
  "1": "JAN",
  "2": "FEB",
  "3": "MAR",
  "4": "APR",
  "5": "MAY",
  "6": "JUN",
  "7": "JUL",
  "8": "AUG",
  "9": "SEP",
  "10": "OCT",
  "11": "NOV",
  "12": "DEC",
};

/**
 * PL-57: форматирует стартовую границу schtasks в числовом формате DD.MM.YYYY,
 * совместимом с русской локалью Windows (ShortDatePattern = dd.MM.yyyy).
 *
 * schtasks /sd разбирает дату по локали ОС, поэтому единая ISO-строка не подходит
 * для всех локалей: на ANSI-сценарии «2026-12-01» может быть прочитано неверно. Явный формат
 * DD.MM.YYYY — числовой и однозначный для RU; для других локалей потребовался бы
 * XML-импорт с <StartBoundary> (там же можно выставить
 * <StartWhenAvailable>false</StartWhenAvailable> — schtasks CLI такого флага не
 * имеет). Сама по себе будущая /SD убирает условие «пропущенного старта», из-за
 * которого включённый catch-up («Run task as soon as possible...») догонял
 * задачу через несколько минут после создания.
 */
function formatStartBoundary(date: Date): string {
  return (
    String(date.getDate()).padStart(2, "0") +
    "." +
    String(date.getMonth() + 1).padStart(2, "0") +
    "." +
    String(date.getFullYear())
  );
}

/**
 * PL-57: ближайшая строго будущая дата первого срабатывания MONTHLY-задачи.
 *
 * @param dayOfMonth — день месяца 1..31 из cron-поля дня месяца.
 * @param month — номер месяца 1..12 для годового расписания, null — каждый месяц.
 * @param now — момент создания задачи (локальное время ОС).
 * @param hour — час тика cron (по умолчанию 0, обратная совместимость).
 * @param minute — минута тика cron (по умолчанию 0).
 * @returns дата DD.MM.YYYY для флага `/sd` schtasks.
 */
export function nextMonthlyStartBoundary(
  dayOfMonth: number,
  month: number | null,
  now: Date = new Date(),
  hour = 0,
  minute = 0,
): string {
  const maxYear = now.getFullYear() + 2;
  for (let year = now.getFullYear(); year <= maxYear; year++) {
    const firstMonth = year === now.getFullYear() && month === null ? now.getMonth() : 0;
    const lastMonth = month === null ? 11 : month - 1;
    for (let monthIndex = firstMonth; monthIndex <= lastMonth; monthIndex++) {
      // QW-8: граница — момент фактического тика, а не полночь. Иначе задача
      // `0 23 15 * *`, созданная 15-го в 10:00, получает /sd следующего месяца
      // и теряет сегодняшний запуск.
      const candidate = new Date(year, monthIndex, dayOfMonth, hour, minute, 0, 0);
      // new Date(year, m, 31) перетекает в следующий месяц — такие месяцы
      // не подходят: schtasks просто не сработает 31-го в 30-дневном месяце.
      if (
        candidate.getDate() !== dayOfMonth ||
        candidate.getMonth() !== monthIndex ||
        candidate.getTime() <= now.getTime()
      ) {
        continue;
      }
      return formatStartBoundary(candidate);
    }
  }
  // Для dayOfMonth 1..31 и любого месяца подходящий кандидат есть всегда.
  throw new Error("Не удалось вычислить стартовую границу для MONTHLY-задачи.");
}

/**
 * Проверяет, является ли строка звездочкой "*".
 */
function isStar(value: string): boolean {
  return value === "*";
}

/**
 * Проверяет, является ли строка шаблоном звездочка-слэш-N (N — положительное целое).
 * Возвращает N или undefined.
 */
function parseStep(value: string): number | undefined {
  const match = /^\*\/(\d+)$/.exec(value);
  if (!match) return undefined;
  const n = parseInt(match[1], 10);
  return n > 0 ? n : undefined;
}

/**
 * Проверяет, является ли строка одиночным целым числом в диапазоне [min, max].
 * Возвращает число или undefined.
 */
function parseIntInRange(value: string, min: number, max: number): number | undefined {
  if (!/^\d+$/.test(value)) return undefined;
  const n = parseInt(value, 10);
  return n >= min && n <= max ? n : undefined;
}

/**
 * Валидирует и преобразует 5-полевое cron-выражение во флаги schtasks.
 * Возвращает CronConversion или выбрасывает Error с понятным сообщением.
 */
export function convertCronToSchTasks(cron: string): CronConversion {
  const fields = cron.trim().split(/\s+/);

  if (fields.length !== 5) {
    throw new Error(
      "Ожидалось 5 полей cron-выражения (минута час день_месяца месяц день_недели), получено " +
        fields.length +
        ".\n\n" +
        UNSUPPORTED_ERROR,
    );
  }

  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;

  // --- ПАТТЕРН 1: * * * * * -> MINUTE /mo 1 ---
  if (isStar(minute) && isStar(hour) && isStar(dayOfMonth) && isStar(month) && isStar(dayOfWeek)) {
    return {
      sc: "MINUTE",
      extraFlags: ["/mo", "1"],
    };
  }

  // --- ПАТТЕРН 2: */N * * * * -> MINUTE /mo N ---
  const stepN = parseStep(minute);
  if (stepN !== undefined && isStar(hour) && isStar(dayOfMonth) && isStar(month) && isStar(dayOfWeek)) {
    if (stepN > 1439) {
      throw new Error(
        "Интервал /mo " +
          stepN +
          " минут превышает максимально допустимый для schtasks (1439 минут).\n\n" +
          UNSUPPORTED_ERROR,
      );
    }
    // schtasks /mo Nanchors на момент создания задачи, а cron */N означает
    // минуты 0, N, 2N … внутри часа. Семантики совпадают только когда N
    // делит 60 без остатка И есть выровненный старт (00:00), поэтому ниже
    // добавляется startTime: "00:00". Для N, не делящих 60, выбрасывается
    // ошибка — задача уходит в минутный опрос с gate во враппере
    // (needsPollMode в windows.ts), а не конвертируется здесь нативно.
    if (60 % stepN !== 0) {
      throw new Error(
        "Интервал */" +
          stepN +
          " не делит час нацело: cron и schtasks понимают его по-разному.\n\n" +
          UNSUPPORTED_ERROR,
      );
    }
    return {
      sc: "MINUTE",
      extraFlags: ["/mo", String(stepN)],
      // schtasks /mo Nanchors на момент создания задачи; cron */N означает
      // минуты 0, N, 2N … внутри часа. Выровненный старт 00:00 делает
      // расписание идентичным cron для любого N, делящего 60.
      startTime: "00:00",
    };
  }

  // --- ПАТТЕРН 3: M * * * * -> HOURLY /mo 1 /st 00:MM (каждый час в минуту M) ---
  const mHourly = parseIntInRange(minute, 0, 59);
  if (mHourly !== undefined && isStar(hour) && isStar(dayOfMonth) && isStar(month) && isStar(dayOfWeek)) {
    return {
      sc: "HOURLY",
      extraFlags: ["/mo", "1"],
      startTime: "00:" + String(mHourly).padStart(2, "0"),
    };
  }

  // --- ПАТТЕРН 4: M H * * * -> DAILY /st HH:MM ---
  const m = parseIntInRange(minute, 0, 59);
  const h = parseIntInRange(hour, 0, 23);
  if (m !== undefined && h !== undefined && isStar(dayOfMonth) && isStar(month) && isStar(dayOfWeek)) {
    const startTime = String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
    return {
      sc: "DAILY",
      extraFlags: [],
      startTime,
    };
  }

  // --- ПАТТЕРН 4: M H * * D -> WEEKLY /d D /st HH:MM ---
  const d = parseIntInRange(dayOfWeek, 0, 7);
  if (m !== undefined && h !== undefined && isStar(dayOfMonth) && isStar(month) && d !== undefined) {
    const startTime = String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
    const dayName = DAY_OF_WEEK_MAP[String(d)];
    return {
      sc: "WEEKLY",
      extraFlags: ["/d", dayName],
      startTime,
      days: dayName,
    };
  }

  // --- ПАТТЕРН 5: M H D [*|M] * -> MONTHLY (/d D [/m JAN..DEC] /st HH:MM) ---
  // QV-10: годовое выражение `0 4 1 1 *` раньше не конвертировалось и уходило
  // в минутный опрос ОС. Теперь оно выражается нативно: schtasks MONTHLY с /m
  // фиксирует месяц, а /d — день, поэтому тик один раз в год без пустых опросов.
  // PL-110: /m получает аббревиатуру JAN..DEC. Число 1..12 (PL-56), русское имя
  // и полное английское имя отвергаются schtasks с «Неправильное значение /M».
  // PL-57: MONTHLY-задачи получают явную будущую стартовую границу /SD. Без неё
  // schtasks берёт дату создания как start boundary и «догоняет» пропущенный
  // старт — задача стартует через минуты после создания, хотя nextRun в будущем.
  const dom = parseIntInRange(dayOfMonth, 1, 31);
  if (m !== undefined && h !== undefined && dom !== undefined && isStar(dayOfWeek)) {
    const startTime = String(h).padStart(2, "0") + ":" + String(m).padStart(2, "0");
    const extraFlags: string[] = ["/d", String(dom)];
    let monthNumber: number | null = null;
    if (!isStar(month)) {
      // Числовой месяц нужен и для /m, и для расчёта /sd. Берём его из самого
      // поля cron, а не из строкового токена MONTH_MAP ('JAN' -> NaN).
      const parsedMonth = parseIntInRange(month, 1, 12);
      if (parsedMonth === undefined) {
        throw new Error("Неподдерживаемое поле месяца: " + month + ".\n\n" + UNSUPPORTED_ERROR);
      }
      extraFlags.push("/m", MONTH_MAP[String(parsedMonth)]);
      monthNumber = parsedMonth;
    }
    extraFlags.push("/sd", nextMonthlyStartBoundary(dom, monthNumber, undefined, Number(h), Number(m)));
    return {
      sc: "MONTHLY",
      extraFlags,
      startTime,
    };
  }

  // Ни один поддерживаемый паттерн не совпал.
  throw new Error(UNSUPPORTED_ERROR);
}

/**
 * Формирует массив флагов расписания для schtasks на основе CronConversion.
 * Включает /sc, /st (если есть), и дополнительные флаги (/mo, /d).
 */
export function buildScheduleFlags(conversion: CronConversion): string[] {
  const flags: string[] = ["/sc", conversion.sc];

  if (conversion.startTime) {
    flags.push("/st", conversion.startTime);
  }

  flags.push(...conversion.extraFlags);

  return flags;
}

// --- schedule-v2 (базовый cron/окна) ---
/**
 * Расширенный cron и окна запуска (Спринт 19).
 *
 * Два режима регистрации в ОС:
 *  - «родной» — системная таймзона и выражение, понятное адаптеру ОС:
 *    для Windows — подмножество флагов schtasks, для POSIX (crontab) —
 *    Vixie-совместимый cron (списки, диапазоны, шаги, имена месяцев/дней);
 *  - «опрос раз в минуту» (MINUTE /mo 1 или "* * * * *" + node-gate во
 *    враппере) — для чужой таймзоны, Quartz-расширений L/# и прочего, что
 *    адаптер ОС не понимает. Обёртка вызывает dist/core/schedule-gate.js,
 *    который сам решает, пора ли запускать.
 *
 * Здесь живёт только чистая математика: парсинг, совпадение, ближайший запуск.
 * Никакого I/O и обращения к ОС.
 */

/** Ограничение на поиск ближайшего запуска. */
const MAX_SEARCH_DAYS = 5 * 366;

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};
const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  ms: number;
  weekday: number; // 0=Вс..6=Сб
}

/** Кэш форматтеров Intl по таймзоне (создание Intl.DateTimeFormat недёшево). */
const dtfCache = new Map<string, Intl.DateTimeFormat>();

function getDtf(timeZone: string): Intl.DateTimeFormat {
  const cached = dtfCache.get(timeZone);
  if (cached) return cached;
  // hourCycle h23: 00..23, без «24».
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
    hourCycle: "h23",
  });
  dtfCache.set(timeZone, dtf);
  return dtf;
}

export function isValidIanaTimeZone(tz: string): boolean {
  const t = (tz || "").trim();
  if (!t) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: t });
    return true;
  } catch {
    return false;
  }
}

/** Системная таймзона (IANA) или "UTC", если её не удалось определить. */
export function systemTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

/** Части даты в заданной инстанции (или в системной локали, если tz не задан). */
export function zonedParts(date: Date, timeZone?: string): ZonedParts {
  if (timeZone && timeZone !== Intl.DateTimeFormat().resolvedOptions().timeZone) {
    const parts = getDtf(timeZone).formatToParts(date);
    const bag: Record<string, number> = {};
    for (const p of parts) {
      if (
        p.type === "year" ||
        p.type === "month" ||
        p.type === "day" ||
        p.type === "hour" ||
        p.type === "minute" ||
        p.type === "second"
      ) {
        bag[p.type] = Number(p.value);
      }
    }
    const asUtc = new Date(Date.UTC(bag.year, bag.month - 1, bag.day));
    return {
      year: bag.year,
      month: bag.month,
      day: bag.day,
      hour: bag.hour,
      minute: bag.minute,
      second: bag.second,
      ms: date.getUTCMilliseconds(),
      weekday: asUtc.getUTCDay(),
    };
  }
  return {
    year: date.getFullYear(),
    month: date.getMonth() + 1,
    day: date.getDate(),
    hour: date.getHours(),
    minute: date.getMinutes(),
    second: date.getSeconds(),
    ms: date.getMilliseconds(),
    weekday: date.getDay(),
  };
}

/** Стенные часы → UTC, итеративно учитывая смещение (DST-safe). null — несуществующее время. */
export function wallToUtc(y: number, m: number, d: number, h: number, mi: number, timeZone?: string): Date | null {
  const tz = timeZone || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const target = Date.UTC(y, m - 1, d, h, mi);
  const matches = (ms: number): boolean => {
    const p = zonedParts(new Date(ms), tz);
    return p.year === y && p.month === m && p.day === d && p.hour === h && p.minute === mi;
  };
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const p = zonedParts(new Date(guess), tz);
    const actual = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    const delta = target - actual;
    if (delta === 0) break;
    guess += delta;
  }
  // При переходе на зимнее время настенное время существует дважды. Для
  // «следующего запуска» берём ПЕРВОЕ (более раннее) вхождение, а не то, к
  // которому сошлась итерация. Обычно совпадение одно, тогда результат тот же.
  const probes = [0, -30, 30, -60, 60, -90, 90, -120, 120].map((minutes) => guess + minutes * 60_000);
  let best: number | null = null;
  for (const ms of probes) {
    if (!matches(ms)) continue;
    if (best === null || ms < best) best = ms;
  }
  return best === null ? null : new Date(best);
}

function lastDayOfMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function nthWeekdayOfMonth(y: number, m: number, weekday: number, n: number): number | null {
  const firstDow = new Date(Date.UTC(y, m - 1, 1)).getUTCDay();
  const first = 1 + ((weekday - firstDow + 7) % 7);
  const dom = first + 7 * (n - 1);
  return dom <= lastDayOfMonth(y, m) ? dom : null;
}

function expandField(token: string, min: number, max: number, names?: Record<string, number>): Set<number> {
  const result = new Set<number>();
  const items = token.split(",");
  for (const raw of items) {
    let item = raw.trim().toUpperCase();
    if (!item) throw new Error(t("schedule.error.cronEmptyItem", { token }));
    if (names?.[item] !== undefined) item = String(names[item]);
    // шаг: a-b/n или */n
    const stepMatch = /^(.*)\/([0-9]+)$/.exec(item);
    let step = 1;
    if (stepMatch) {
      item = (stepMatch[1] ?? "").trim();
      step = Number(stepMatch[2]);
      if (!Number.isInteger(step) || step < 1) {
        throw new Error(
          t("schedule.error.cronStepInvalid", {
            step: stepMatch[2],
            raw,
          }),
        );
      }
      if (item === "") throw new Error(t("schedule.error.cronStepMissing", { raw }));
    }
    if (item === "*" || item === "") {
      for (let v = min; v <= max; v += step) result.add(v);
      continue;
    }
    const rangeMatch = /^([0-9A-Z]+)-([0-9A-Z]+)$/.exec(item);
    if (rangeMatch) {
      let aToken = rangeMatch[1];
      let bToken = rangeMatch[2];
      if (names?.[aToken] !== undefined) aToken = String(names[aToken]);
      if (names?.[bToken] !== undefined) bToken = String(names[bToken]);
      const a = Number(aToken);
      const b = Number(bToken);
      if (!Number.isFinite(a) || !Number.isFinite(b)) {
        throw new Error(t("schedule.error.cronRangeInvalid", { item }));
      }
      if (a < min || b > max || a > b) {
        throw new Error(t("schedule.error.cronRangeBounds", { item, min, max }));
      }
      for (let v = a; v <= b; v += step) result.add(v);
      continue;
    }
    if (stepMatch) {
      // Шаг для одиночного значения Vixie-совместимый cron не поддерживает:
      // раньше «5/15» молча превращалось в «только минута 5». Лучше явная
      // ошибка, чем тихо другая семантика.
      throw new Error(
        t("schedule.error.cronStepNeedsRange", {
          raw,
          step: stepMatch[2],
        }),
      );
    }
    const num = Number(item);
    if (!Number.isInteger(num) || num < min || num > max) {
      throw new Error(t("schedule.error.cronValueBounds", { raw, min, max }));
    }
    result.add(num);
  }
  return result;
}

export interface ParsedCron {
  /** Исходное выражение (после расширения @every). */
  raw: string;
  minute: Set<number>;
  hour: Set<number>;
  /** Дни месяца или null, если поле = «*» и не содержит L. */
  dayOfMonth: Set<number> | null;
  /** true — поле содержит «L» (последний день месяца). */
  lastDom: boolean;
  month: Set<number>;
  /** День недели 0(Вс)..6(Сб) или null, если поле = «*» и не содержит «#». */
  dayOfWeek: Set<number> | null;
  /** Пары {weekday, n} для «#». */
  nthWeekday: { weekday: number; n: number }[];
}

/** Разворачивает «@every 15m|2h|1d» в обычный cron. */
export function normalizeCron(expr: string): string {
  const trimmed = expr.trim();
  const match = /^@every\s+(\d+)([mhd])$/i.exec(trimmed);
  if (!match) return trimmed;
  const n = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (unit === "m" && n >= 1 && n < 60) return `*/${n} * * * *`;
  if (unit === "h" && n >= 1 && n <= 23) return `0 */${n} * * *`;
  if (unit === "d" && n >= 1 && n <= 31) return `0 0 */${n} * *`;
  throw new Error(t("schedule.error.everyInterval", { value: `${n}${unit}` }));
}

/** Парсит cron-выражение; бросает Error с понятным сообщением. */
export function parseCron(expr: string): ParsedCron {
  const raw = normalizeCron(expr);
  const fields = raw.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(t("schedule.error.cronFields", { count: fields.length, raw }));
  }
  const [minF, hourF, domF, monthF, dowF] = fields;

  const minute = expandField(minF, 0, 59);
  const hour = expandField(hourF, 0, 23);
  const month = expandField(monthF, 1, 12, MONTH_NAMES);

  // dom: «*» + опциональный «L» в списке (например «15,L»).
  let dayOfMonth: Set<number> | null = null;
  let lastDom = false;
  {
    const tokens = domF
      .trim()
      .toUpperCase()
      .split(",")
      .map((s) => s.trim());
    const kept: string[] = [];
    for (const token of tokens) {
      if (token === "L") {
        lastDom = true;
        continue;
      }
      kept.push(token);
    }
    if (domF.trim() !== "*") {
      dayOfMonth = kept.length > 0 ? expandField(kept.join(","), 1, 31) : new Set();
    }
  }

  // dow: «*» + имена + «d#n».
  let dayOfWeek: Set<number> | null = null;
  const nthWeekday: { weekday: number; n: number }[] = [];
  {
    const tokens = dowF
      .trim()
      .toUpperCase()
      .split(",")
      .map((s) => s.trim());
    const kept: string[] = [];
    for (const token of tokens) {
      const hash = /^([0-9A-Z]+)#([1-5])$/.exec(token);
      if (hash) {
        let dToken = hash[1];
        if (DOW_NAMES[dToken] !== undefined) dToken = String(DOW_NAMES[dToken]);
        const weekday = Number(dToken);
        if (!Number.isInteger(weekday) || weekday < 0 || weekday > 7) {
          throw new Error(
            t("schedule.error.weekdayBounds", {
              value: hash[1],
              field: dowF,
            }),
          );
        }
        nthWeekday.push({ weekday: weekday % 7, n: Number(hash[2]) });
        continue;
      }
      if (token === "L") {
        throw new Error(t("schedule.error.lastDomOnly"));
      }
      kept.push(token);
    }
    if (dowF.trim() !== "*") {
      dayOfWeek = kept.length > 0 ? expandField(kept.join(","), 0, 7, DOW_NAMES) : new Set();
      // 0 и 7 — оба воскресенье.
      const mapped = new Set<number>();
      for (const d of dayOfWeek) mapped.add(d % 7);
      dayOfWeek = mapped;
    }
  }

  return { raw, minute, hour, dayOfMonth, lastDom, month, dayOfWeek, nthWeekday };
}

function domMatches(p: { year: number; month: number; day: number }, spec: ParsedCron): boolean {
  const last = lastDayOfMonth(p.year, p.month);
  if (spec.dayOfMonth?.has(p.day)) return true;
  if (spec.lastDom && p.day === last) return true;
  return false;
}

function dowMatches(p: { year: number; month: number; day: number; weekday: number }, spec: ParsedCron): boolean {
  if (spec.dayOfWeek?.has(p.weekday)) return true;
  for (const { weekday, n } of spec.nthWeekday) {
    const dom = nthWeekdayOfMonth(p.year, p.month, weekday, n);
    if (dom === p.day) return true;
  }
  return false;
}

/** true, если cron срабатывает в указанную минуту (в системной или заданной tz). */
export function cronMatches(spec: ParsedCron, date: Date, timeZone?: string): boolean {
  const p = zonedParts(date, timeZone);
  if (!spec.minute.has(p.minute)) return false;
  if (!spec.hour.has(p.hour)) return false;
  if (!spec.month.has(p.month)) return false;
  const domAny = spec.dayOfMonth === null && !spec.lastDom;
  const dowAny = spec.dayOfWeek === null && spec.nthWeekday.length === 0;
  const dm = domMatches(p, spec);
  const dw = dowMatches(p, spec);
  // Vixie OR-семантика: обе группы ограничены — достаточно совпадения одной.
  if (domAny && dowAny) return true;
  if (domAny) return dw;
  if (dowAny) return dm;
  return dm || dw;
}

function iterateDay(
  p: { year: number; month: number; day: number },
  delta: 1 | -1,
): { year: number; month: number; day: number } {
  const d = new Date(Date.UTC(p.year, p.month - 1, p.day + delta));
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function candidatesOnDay(
  spec: ParsedCron,
  y: number,
  m: number,
  d: number,
  notBefore: { hour: number; minute: number } | null,
  notAfter: { hour: number; minute: number } | null,
): { hour: number; minute: number }[] {
  const hours = [...spec.hour].sort((a, b) => a - b);
  const minutes = [...spec.minute].sort((a, b) => a - b);
  const result: { hour: number; minute: number }[] = [];
  for (const hour of hours) {
    for (const minute of minutes) {
      if (notBefore) {
        if (hour < notBefore.hour || (hour === notBefore.hour && minute < notBefore.minute)) continue;
      }
      if (notAfter) {
        if (hour > notAfter.hour || (hour === notAfter.hour && minute > notAfter.minute)) continue;
      }
      result.push({ hour, minute });
    }
  }
  return result;
}

/**
 * Ближайший запуск после `from` (или null, если найти не удалось за 5 лет).
 * `timeZone` — IANA; по умолчанию системная.
 */
export function nextRun(expr: string, from: Date, timeZone?: string): Date | null {
  const spec = parseCron(expr);
  const base = from.getTime();
  const origin = zonedParts(from, timeZone);
  let cursor = { year: origin.year, month: origin.month, day: origin.day };
  // Не считать время дня на первом дне: только строго после from.
  let firstDay = true;
  for (let i = 0; i < MAX_SEARCH_DAYS; i += 1) {
    if (dayMatches(cursor.year, cursor.month, cursor.day, spec)) {
      const nb = firstDay
        ? { hour: origin.hour, minute: origin.minute + 1 } // строго позже минуты from
        : null;
      const candidates = candidatesOnDay(spec, cursor.year, cursor.month, cursor.day, nb, null);
      for (const cand of candidates) {
        const at = wallToUtc(cursor.year, cursor.month, cursor.day, cand.hour, cand.minute, timeZone);
        if (at && at.getTime() > base) return at;
      }
    }
    firstDay = false;
    cursor = iterateDay(cursor, 1);
  }
  return null;
}

/** Последний запуск не позже `from` (или null). */
export function prevRun(expr: string, from: Date, timeZone?: string): Date | null {
  const spec = parseCron(expr);
  const base = from.getTime();
  const origin = zonedParts(from, timeZone);
  let cursor = { year: origin.year, month: origin.month, day: origin.day };
  let firstDay = true;
  for (let i = 0; i < MAX_SEARCH_DAYS; i += 1) {
    if (dayMatches(cursor.year, cursor.month, cursor.day, spec)) {
      const na = firstDay
        ? { hour: origin.hour, minute: origin.minute } // включая текущую минуту
        : null;
      const candidates = candidatesOnDay(spec, cursor.year, cursor.month, cursor.day, null, na);
      for (let i2 = candidates.length - 1; i2 >= 0; i2 -= 1) {
        const cand = candidates[i2];
        const at = wallToUtc(cursor.year, cursor.month, cursor.day, cand.hour, cand.minute, timeZone);
        if (at && at.getTime() <= base) return at;
      }
    }
    firstDay = false;
    cursor = iterateDay(cursor, -1);
  }
  return null;
}

function dayMatches(y: number, m: number, d: number, spec: ParsedCron): boolean {
  if (!spec.month.has(m)) return false;
  const domAny = spec.dayOfMonth === null && !spec.lastDom;
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekday = date.getUTCDay();
  const p = { year: y, month: m, day: d, weekday };
  if (domAny && spec.dayOfWeek === null && spec.nthWeekday.length === 0) return true;
  const dm = domMatches({ year: y, month: m, day: d }, spec);
  const dw = dowMatches(p, spec);
  const dowAny = spec.dayOfWeek === null && spec.nthWeekday.length === 0;
  if (domAny) return dw;
  if (dowAny) return dm;
  return dm || dw;
}

// ---------------------------------------------------------------------------
// Окна запуска (notBefore/notAfter, «дд:мм» 24ч, можно через полночь).

const DAILY_TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

export function isValidDailyTime(value: string): boolean {
  return DAILY_TIME_RE.test((value || "").trim());
}

function dailyTimeToMinutes(value: string): number {
  const [h, m] = value.trim().split(":").map(Number);
  return h * 60 + m;
}

/** Проверяет пару окна; возвращает текст ошибки или null. */
export function validateLaunchWindow(notBefore?: string | null, notAfter?: string | null): string | null {
  if (notBefore === undefined && notAfter === undefined) return null;
  const nb = notBefore?.trim() ?? "";
  const na = notAfter?.trim() ?? "";
  if (!nb && !na) return null;
  if (nb && !isValidDailyTime(nb)) return t("schedule.error.notBeforeFormat", { value: nb });
  if (na && !isValidDailyTime(na)) return t("schedule.error.notAfterFormat", { value: na });
  if (!nb || !na) return t("schedule.error.windowTogether");
  if (nb === na) return t("schedule.error.windowEmpty");
  return null;
}

function wallMinutes(date: Date, timeZone?: string): { minutes: number; seconds: number; ms: number } {
  const p = zonedParts(date, timeZone);
  return { minutes: p.hour * 60 + p.minute, seconds: p.second, ms: p.ms };
}

/** Мы внутри окна запуска? */
export function isInWindow(now: Date, notBefore?: string | null, notAfter?: string | null, timeZone?: string): boolean {
  if (validateLaunchWindow(notBefore, notAfter) !== null) return true; // невалидное окно не должно блокировать
  if (!notBefore?.trim() && !notAfter?.trim()) return true;
  const start = dailyTimeToMinutes(notBefore!);
  const end = dailyTimeToMinutes(notAfter!);
  const { minutes } = wallMinutes(now, timeZone);
  if (start < end) return minutes >= start && minutes < end;
  return minutes >= start || minutes < end; // через полночь
}

/** Сколько мс ждать до открытия окна (0 — уже открыто / окно не задано). */
export function windowDelayMs(
  now: Date,
  notBefore?: string | null,
  notAfter?: string | null,
  timeZone?: string,
): number {
  if (validateLaunchWindow(notBefore, notAfter) !== null) return 0;
  if (!notBefore?.trim() && !notAfter?.trim()) return 0;
  if (isInWindow(now, notBefore, notAfter, timeZone)) return 0;
  const start = dailyTimeToMinutes(notBefore!);
  const { minutes, seconds, ms } = wallMinutes(now, timeZone);
  const deltaMin = (start - minutes + 1440) % 1440;
  const deltaSec = deltaMin * 60 - seconds;
  return Math.max(0, deltaSec * 1000 - ms);
}

// ---------------------------------------------------------------------------
// Дни недели и политика вне окна (Спринт 27).

/** 0=Вс..6=Сб. Пустой/полный список трактуется как «все дни» (undefined). */
export function normalizeActiveDays(days?: number[] | null): number[] | undefined {
  if (!Array.isArray(days)) return undefined;
  const unique = [
    ...new Set(
      days
        .map((value) => Math.floor(Number(value)))
        .filter((value) => Number.isInteger(value) && value >= 0 && value <= 6),
    ),
  ].sort((a, b) => a - b);
  if (unique.length === 0 || unique.length === 7) return undefined;
  return unique;
}

/** Разрешён ли день недели (в поясе задачи). */
export function isActiveDay(now: Date, days?: number[] | null, timeZone?: string): boolean {
  const normalized = normalizeActiveDays(days);
  if (!normalized) return true;
  return normalized.includes(zonedParts(now, timeZone).weekday);
}

export interface ActiveWindowOptions {
  notBefore?: string | null;
  notAfter?: string | null;
  days?: number[] | null;
  timeZone?: string;
}

export interface ActiveWindowState {
  /** Можно запускать сейчас. */
  active: boolean;
  /** Почему нельзя (человекочитаемо, для dry-run и логов). */
  reason?: string;
  /** Ближайшее открытие окна; null — не требуется или не найдено. */
  nextOpenAt: Date | null;
}

const WINDOW_SCAN_MINUTES = 8 * 24 * 60;

/** Ближайшая минута, когда и день, и окно разрешают запуск. */
export function nextWindowOpenAt(now: Date, options: ActiveWindowOptions): Date | null {
  const { notBefore, notAfter, timeZone } = options;
  const normalizedDays = normalizeActiveDays(options.days);
  const hasWindow = Boolean((notBefore || "").trim() || (notAfter || "").trim());
  if (!hasWindow && !normalizedDays) return null;
  const invalidWindow = validateLaunchWindow(notBefore, notAfter) !== null;
  for (let i = 1; i <= WINDOW_SCAN_MINUTES; i++) {
    const candidate = new Date(now.getTime() + i * 60_000);
    const dayOk = !normalizedDays || normalizedDays.includes(zonedParts(candidate, timeZone).weekday);
    const windowOk = invalidWindow || isInWindow(candidate, notBefore, notAfter, timeZone);
    if (dayOk && windowOk) return candidate;
  }
  return null;
}

/** Состояние окна с учётом дней недели. */
export function activeWindowState(now: Date, options: ActiveWindowOptions = {}): ActiveWindowState {
  const normalizedDays = normalizeActiveDays(options.days);
  const dayOk = !normalizedDays || normalizedDays.includes(zonedParts(now, options.timeZone).weekday);
  const windowOk = isInWindow(now, options.notBefore, options.notAfter, options.timeZone);
  if (dayOk && windowOk) return { active: true, nextOpenAt: null };

  const reasons: string[] = [];
  if (!dayOk) {
    const days = (normalizedDays ?? []).map((d) => t(`schedule.weekday.${d}`)).join(", ");
    reasons.push(t("schedule.reason.dayNotAllowed", { days }));
  }
  if (!windowOk) {
    reasons.push(
      t("schedule.reason.outsideWindow", {
        notBefore: options.notBefore,
        notAfter: options.notAfter,
      }),
    );
  }
  return {
    active: false,
    reason: reasons.join("; "),
    nextOpenAt: nextWindowOpenAt(now, options),
  };
}

/** Сколько мс до следующего разрешённого окна (0 — можно запускать). */
export function nextWindowOpenDelayMs(now: Date, options: ActiveWindowOptions = {}): number {
  const state = activeWindowState(now, options);
  if (state.active) return 0;
  return state.nextOpenAt ? Math.max(0, state.nextOpenAt.getTime() - now.getTime()) : 0;
}

export interface CronWindowFeasibility {
  /** Будет ли хотя бы один запуск пропущен не из-за окна. */
  feasible: boolean;
  /** Сколько вхождений cron проверено. */
  checked: number;
  /** Ближайшее вхождение, которое окно/политика пропустят (ISO). */
  firstRun?: string;
  reason?: "never-fires" | "never-in-window" | "postpone-too-far";
}

/** Человекочитаемая причина недостижимости окна (P2-24). */
export function windowFeasibilityReasonText(reason: CronWindowFeasibility["reason"]): string {
  switch (reason) {
    case "never-fires":
      return t("dryRun.window.reason.neverFires");
    case "never-in-window":
      return t("dryRun.window.reason.neverInWindow");
    case "postpone-too-far":
      return t("dryRun.window.reason.postponeTooFar");
    default:
      return "";
  }
}

/**
 * P2-24: проверяет, не окажется ли cron навсегда отрезан окном запуска.
 *
 * `schedule-gate` откладывает запуск максимум на 12 ч. Если cron срабатывает
 * только в 09:00, а окно 22:00–06:00, то до открытия всегда ~13 ч → каждый тик
 * молча пропускается. Здесь это выявляется заранее (для предупреждения при
 * создании задачи и в dry_run).
 */
export function assessCronWindowFeasibility(
  expr: string,
  options: ActiveWindowOptions = {},
  policy: "skip" | "postpone" | "run" = "postpone",
  from: Date = new Date(),
  maxPostponeMs = 12 * 60 * 60 * 1000,
  maxOccurrences = 120,
): CronWindowFeasibility {
  if (policy === "run") return { feasible: true, checked: 0 };

  let cursor = from;
  for (let i = 0; i < maxOccurrences; i += 1) {
    const at = nextRun(expr, cursor, options.timeZone);
    if (!at) {
      return { feasible: false, checked: i, reason: "never-fires" };
    }
    const state = activeWindowState(at, options);
    if (state.active) {
      return { feasible: true, checked: i + 1, firstRun: at.toISOString() };
    }
    if (policy === "postpone" && state.nextOpenAt) {
      const waitMs = state.nextOpenAt.getTime() - at.getTime();
      if (waitMs <= maxPostponeMs) {
        return { feasible: true, checked: i + 1, firstRun: at.toISOString() };
      }
    }
    cursor = at;
  }
  return {
    feasible: false,
    checked: maxOccurrences,
    reason: policy === "skip" ? "never-in-window" : "postpone-too-far",
  };
}

// ---------------------------------------------------------------------------
// Проверка совместимости с schtasks (родной режим).

/**
 * true, если выражение умеет оформить Windows Task Scheduler «родными»
 * флагами (MINUTE/HOURLY/DAILY/WEEKLY) и парсится строгим конвертером.
 * Используется для выбора между флагами и минутным опросом.
 */
export function isNativeSchtasksExpr(expr: string): boolean {
  try {
    convertCronToSchTasks(normalizeCron(expr));
    return true;
  } catch {
    return false;
  }
}

/**
 * true, если выражение можно записать в crontab как есть (Vixie-совместимый
 * 5-полевой cron). В отличие от schtasks, crontab понимает списки, диапазоны,
 * шаги и имена месяцев/дней недели — их не нужно загонять в минутный опрос.
 * Quartz-расширения `L` / `d#n` и макросы вроде `@daily` (не 5 полей) crontab
 * не понимает: для них нужен poll-режим с gate во враппере.
 */
export function isNativePosixCronExpr(expr: string): boolean {
  try {
    const spec = parseCron(expr);
    return !spec.lastDom && spec.nthWeekday.length === 0;
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Политика планирования одной задачи (общий код для Windows-бека и index.ts).

/** Аргументы schedule-gate, которые запекаются во враппер (cron/tz/окно/пернос). */
export interface ScheduleGateSpec {
  /**
   * Cron-выражение для повторной проверки внутри обёртки. Задаётся только в
   * poll-режиме: при родном триггере ОС уже сработала точно по cron, и повторная
   * проверка ломала бы ручной запуск и catch-up.
   */
  cron?: string;
  tz?: string;
  notBefore?: string;
  notAfter?: string;
  /** Разрешённые дни недели (0=Вс..6=Сб); пусто — все дни. */
  days?: number[];
  /** Поведение вне окна: skip — пропустить, run — выполнить всё равно. */
  windowPolicy?: "skip" | "run";
  /**
   * BN-1: файл маркера последнего обработанного cron-тика (догон пропущенных
   * запусков в poll-режиме). Путь вычисляется в index.ts из lock-файла задачи.
   */
  catchupFile?: string;
  /**
   * ST-128.1: абсолютное время one-shot запуска (ISO-8601) и файл маркера claim.
   * Gate отсекает повторное срабатывание того же runAt, даже если ОС и
   * встроенный планировщик дёрнули обёртку дважды.
   */
  onceAt?: string;
  onceFile?: string;
}

/**
 * true, если ОС-триггер не выражает расписание (чужой IANA-таймзона или
 * не конвертируемо в флаги schtasks) — нужен минутный опрос + gate.
 */
export function needsPollMode(expr: string, timezone?: string | null): boolean {
  const tz = (timezone || "").trim();
  if (tz && tz !== systemTimeZone()) return true;
  return !isNativeSchtasksExpr(expr);
}

/**
 * Аналог needsPollMode для POSIX-бэков (crontab): чужой IANA-таймзона или
 * не-Vixie-синтаксис заставляет опрашивать каждую минуту, остальное crontab
 * выполняет сам. Списки/диапазоны/шаги/имена здесь родные.
 */
export function needsPosixPollMode(expr: string, timezone?: string | null): boolean {
  const tz = (timezone || "").trim();
  if (tz && tz !== systemTimeZone()) return true;
  return !isNativePosixCronExpr(expr);
}

/**
 * Аргументы schedule-gate для враппера, либо undefined — если врапперу гейт
 * не нужен (нативный cron + системный таймзона + окно не задано).
 * Окно запуска всегда требует gate (перенос реализует враппер).
 */
export function buildScheduleGate(
  expr: string,
  timezone?: string | null,
  notBefore?: string,
  notAfter?: string,
  days?: number[] | null,
  windowPolicy?: string | null,
  platform: NodeJS.Platform = process.platform,
): ScheduleGateSpec | undefined {
  const tz = (timezone || "").trim() || undefined;
  // QW-10: needsPollMode — schtasks-семантика Windows; на POSIX нативные
  // Vixie-выражения (списки/диапазоны/шаги) выполняет crontab сам.
  const poll = platform === "win32" ? needsPollMode(expr, tz) : needsPosixPollMode(expr, tz);
  const normalizedDays = normalizeActiveDays(days);
  const policy = windowPolicy === "skip" || windowPolicy === "run" ? windowPolicy : undefined;
  if (!poll && !(notBefore && notAfter) && !normalizedDays) return undefined;
  // cron проверяем только в poll-режиме (см. комментарий у ScheduleGateSpec).
  return {
    ...(poll ? { cron: expr } : {}),
    tz,
    notBefore,
    notAfter,
    ...(normalizedDays ? { days: normalizedDays } : {}),
    ...(policy ? { windowPolicy: policy } : {}),
  };
}

// --- task-next-run ---
/**
 * ST-126.1: единое поле ближайшего запуска в представлении задачи
 * (`list_tasks` / `get_tasks` / дашборд).
 *
 * Раньше у one-shot задач `schedule` пуст (`""`), а момент запуска жил
 * отдельно в `nextRun`/`runAt`, поэтому потребитель, смотрящий только на
 * `schedule`, не видел, когда задача стартует. Теперь каждое представление
 * задачи несёт `nextRunAt` — ISO-время ближайшего запуска для любого типа
 * триггера (значение совпадает с legacy-полем `nextRun`):
 * - `once` → `runAt` (даже если момент уже в прошлом; просрочку отдельно
 *   показывает флаг `stale` в представлении);
 * - `cron` → ближайшее совпадение с учётом окна (`windowPolicy`);
 * - `file`/`git`/`mcp-event` → null (расписания нет), если ОС не сообщила
 *   собственное время следующего запуска (`osNextRunTime` — fallback только
 *   для задач без доступного определения).
 *
 * `computeTaskNextRun` перенесён сюда из `src/index.ts` без изменения
 * логики (инвариант ST-88.1: точка входа < 9000 строк).
 */

/**
 * Спринт 27.5.2: ближайший запуск по определению задачи, без чтения ОС.
 *
 * - `once` → `runAt` (запланированный момент);
 * - пауза (`paused` или будущий `pausedUntil`) → null;
 * - `cron` → ближайшее совпадение cron с учётом окна и дней недели:
 *     * `run` — окно игнорируется;
 *     * `skip` — ищем следующее совпадение внутри окна;
 *     * `postpone` (по умолчанию) — перенос на открытие окна, как в schedule-gate;
 * - `file`/`git`/`mcp-event` → null (расписания нет).
 */
export function computeTaskNextRun(
  def:
    | Pick<
        TaskDefinition,
        | "schedule"
        | "triggerType"
        | "runAt"
        | "timezone"
        | "notBefore"
        | "notAfter"
        | "activeDays"
        | "windowPolicy"
        | "pausedUntil"
      >
    | undefined,
  options: { paused?: boolean; now?: Date } = {},
): string | null {
  if (!def) return null;
  if (options.paused) return null;

  const now = options.now ?? new Date();
  if (def.pausedUntil) {
    const until = Date.parse(def.pausedUntil);
    if (Number.isFinite(until) && until > now.getTime()) return null;
  }

  const type = def.triggerType ?? "cron";
  if (type === "once") {
    if (!def.runAt) return null;
    const at = Date.parse(def.runAt);
    return Number.isFinite(at) ? new Date(at).toISOString() : null;
  }
  if (type !== "cron") return null;

  const schedule = (def.schedule || "").trim();
  if (!schedule) return null;

  const timeZone = def.timezone?.trim() || undefined;
  const policy = def.windowPolicy === "skip" || def.windowPolicy === "run" ? def.windowPolicy : "postpone";
  const windowOptions = {
    notBefore: def.notBefore,
    notAfter: def.notAfter,
    days: Array.isArray(def.activeDays) ? def.activeDays : undefined,
    timeZone,
  };

  let tick: Date | null;
  try {
    tick = nextRun(schedule, now, timeZone);
  } catch {
    // Некорректное выражение не должно ломать ответ инструмента.
    return null;
  }

  // skip-политика может пропустить сколько угодно тиков вне окна;
  // ограничение защищает от бесконечного перебора (5-летнее окно cron).
  for (let guard = 0; tick && guard < 600; guard += 1) {
    if (policy === "run") return tick.toISOString();
    const state = activeWindowState(tick, windowOptions);
    if (state.active) return tick.toISOString();
    if (policy === "skip") {
      tick = nextRun(schedule, tick, timeZone);
      continue;
    }
    // postpone: gate ждёт открытия окна и запускает задачу тогда же.
    return state.nextOpenAt ? state.nextOpenAt.toISOString() : null;
  }
  return null;
}

/**
 * ST-126.1: значение единого поля `nextRunAt` в представлении задачи.
 * На паузе — всегда null; иначе вычисленный ближайший запуск, а если
 * его нет (нет определения / нет расписания), — время следующего
 * запуска из ОС, когда оно известно.
 */
export function taskViewNextRun(
  def: Parameters<typeof computeTaskNextRun>[0],
  options: { paused?: boolean; osNextRunTime?: string | number | Date | null } = {},
): string | null {
  if (options.paused) return null;
  const computed = computeTaskNextRun(def);
  if (computed !== null) return computed;
  const os = options.osNextRunTime;
  if (os instanceof Date) return Number.isFinite(os.getTime()) ? os.toISOString() : null;
  return os === null || os === undefined || os === "" ? null : String(os);
}

// --- one-shot ---
/**
 * One-shot расписание (Спринт 23).
 *
 * Задача с triggerType "once" выполняется ровно один раз в момент runAt.
 * Абсолютное время хранится в ISO-8601 (UTC), а delaySeconds — удобный
 * способ задать его относительно момента создания.
 *
 * Модуль намеренно не зависит от планировщика ОС: здесь только нормализация
 * времени и преобразование в родные форматы Windows/Linux/macOS. Это
 * позволяет тестировать one-shot без создания реальных задач.
 */

/** Максимальная задержка — 5 лет. Защита от опечаток вроде 999999999. */
export const MAX_ONESHOT_DELAY_SECONDS = 5 * 365 * 24 * 60 * 60;

/** Минимальная задержка — 1 секунда. */
export const MIN_ONESHOT_DELAY_SECONDS = 1;

/**
 * Точность триггера ОС: schtasks (`/st`) и `at -t` принимают только минуты,
 * launchd поддерживает секунды в StartCalendarInterval.
 */
export type OneShotPrecision = "minute" | "second";

export function oneShotPrecision(platform: NodeJS.Platform = process.platform): OneShotPrecision {
  return platform === "darwin" ? "second" : "minute";
}

/**
 * ST-128.1: округляет время запуска ВВЕРХ до точности ОС.
 *
 * Иначе `runAt` (с секундами/миллисекундами) расходится с StartBoundary,
 * который schtasks создаёт по минутам: `nextRun` и фактический запуск ОС
 * показывают разные моменты, а один и тот же запуск может стартовать дважды.
 * Округление вверх гарантирует, что ОС не сработает раньше объявленного
 * времени. Повторное применение идемпотентно.
 */
export function alignOneShotRunAt(runAt: string, precision: OneShotPrecision = "second"): string {
  const timestamp = Date.parse(runAt);
  if (!Number.isFinite(timestamp)) return runAt;
  const step = precision === "minute" ? 60_000 : 1_000;
  return new Date(Math.ceil(timestamp / step) * step).toISOString();
}

export interface OneShotInput {
  /** Абсолютное время запуска (ISO-8601). */
  runAt?: unknown;
  /** Задержка от текущего момента в секундах. */
  delaySeconds?: unknown;
}

export type OneShotNormalization =
  | {
      ok: true;
      /** Нормализованное абсолютное время в ISO-8601 (UTC). */
      runAt: string;
      /** Исходная задержка, если она была задана. */
      delaySeconds?: number;
    }
  | { ok: false; error: string };

function asDelaySeconds(value: unknown): number | undefined | "invalid" {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "number" || !Number.isFinite(value)) return "invalid";
  const seconds = Math.floor(value);
  if (seconds < MIN_ONESHOT_DELAY_SECONDS || seconds > MAX_ONESHOT_DELAY_SECONDS) {
    return "invalid";
  }
  return seconds;
}

/**
 * Приводит runAt/delaySeconds к абсолютному ISO-времени.
 *
 * Если заданы оба поля, приоритет у runAt: delaySeconds сохраняется только
 * как исходная подсказка. Так импорт экспортированной задачи с обоими полями
 * не меняет момент запуска.
 *
 * ST-128.1: при указанном `precision` результат выравнивается вверх по точности
 * ОС. Без precision поведение неизменно (в том числе round-trip импорта задач).
 */
export function normalizeOneShotRunAt(
  input: OneShotInput,
  nowMs: number = Date.now(),
  precision?: OneShotPrecision,
): OneShotNormalization {
  const align = (iso: string) => (precision ? alignOneShotRunAt(iso, precision) : iso);
  const rawRunAt = typeof input.runAt === "string" ? input.runAt.trim() : undefined;
  const delaySeconds = asDelaySeconds(input.delaySeconds);

  if (delaySeconds === "invalid") {
    return {
      ok: false,
      error:
        `delaySeconds должен быть целым числом от ${MIN_ONESHOT_DELAY_SECONDS} ` +
        `до ${MAX_ONESHOT_DELAY_SECONDS} секунд.`,
    };
  }

  if (rawRunAt) {
    const timestamp = Date.parse(rawRunAt);
    if (!Number.isFinite(timestamp)) {
      return {
        ok: false,
        error:
          "runAt должен быть датой в формате ISO-8601, например " + `2026-12-01T09:00:00Z (получено «${rawRunAt}»).`,
      };
    }
    if (timestamp <= nowMs) {
      return {
        ok: false,
        error: `runAt должен быть в будущем (получено «${rawRunAt}»). ` + "Для запуска сразу используйте run_task_now.",
      };
    }
    return {
      ok: true,
      runAt: align(new Date(timestamp).toISOString()),
      ...(delaySeconds !== undefined ? { delaySeconds } : {}),
    };
  }

  if (delaySeconds !== undefined) {
    return {
      ok: true,
      runAt: align(new Date(nowMs + delaySeconds * 1000).toISOString()),
      delaySeconds,
    };
  }

  return {
    ok: false,
    error: "Для однократного запуска укажите runAt (ISO-8601) или delaySeconds.",
  };
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

/**
 * Формат даты/времени для schtasks /sd и /st.
 *
 * Windows Task Scheduler ожидает дату в формате текущей локали. На русской
 * Windows — DD.MM.YYYY, на английской — M/d/yyyy и т.д. Жёсткий DD.MM.YYYY
 * ломает создание one-shot и file/git/mcp-задач на не-RU Windows (P1-8).
 * Вызывающий код (windows.ts) передаёт `dateFormat`, полученный из системной
 * локали через PowerShell `(Get-Culture).DateTimeFormat.ShortDatePattern`.
 *
 * @param runAt — ISO-8601 время запуска.
 * @param dateFormat — шаблон даты локали (например, "dd.MM.yyyy" или "M/d/yyyy").
 *                     Если не задан — используется DD.MM.YYYY (по умолчанию RU).
 * @param locale — имя культуры Windows (Get-Culture).Name для MMM/MMMM;
 *                 без него Intl берёт локаль Node (QW-14.3).
 *
 * ВАЖНО (QW-14.3): `schtasks /st` и `at -t` имеют разрешение только до минут —
 * секунды из runAt не передаются, поэтому запуск может произойти до 59 с раньше.
 * На launchd секунды сохраняются через StartCalendarInterval/Second и guard.
 */
export function buildWindowsOneShotFlags(
  runAt: string,
  dateFormat?: string,
  locale?: string,
): ["/sc", "ONCE", "/sd", string, "/st", string] {
  const date = new Date(runAt);
  const sd = dateFormat
    ? formatDateByLocalePattern(date, dateFormat, locale)
    : `${pad(date.getDate())}.${pad(date.getMonth() + 1)}.${date.getFullYear()}`;
  return ["/sc", "ONCE", "/sd", sd, "/st", `${pad(date.getHours())}:${pad(date.getMinutes())}`];
}

/**
 * Форматирует Date по шаблону локали Windows (.NET-формат, как возвращает
 * (Get-Culture).DateTimeFormat.ShortDatePattern). Поддерживает d/dd, M/MM,
 * MMM/MMMM (название месяца), y/yy/yyyy. Неизвестные символы копируются как есть.
 *
 * P2-26: раньше последовательные replace(/MM/) и replace(/M/) превращали
 * «MMM» в число месяца («2030. 011 2.»). Теперь разбор идёт одним проходом
 * по токенам, поэтому MMM/MMMM не пересекаются с MM/M.
 *
 * QW-14.3: `locale` — имя культуры Windows из `(Get-Culture).Name`; без него
 * названия месяцев берутся из локали Node, а не из ОС. Неподдерживаемый
 * Intl-локалью культура откатывается на системную (fail-open).
 */
export function formatDateByLocalePattern(date: Date, pattern: string, locale?: string): string {
  const pad2 = (v: number) => String(v).padStart(2, "0");
  const formatMonth = (options: Intl.DateTimeFormatOptions): string => {
    try {
      return new Intl.DateTimeFormat(locale, options).format(date);
    } catch {
      return new Intl.DateTimeFormat(undefined, options).format(date);
    }
  };
  const monthShort = formatMonth({ month: "short" });
  const monthLong = formatMonth({ month: "long" });
  return pattern.replace(/yyyy|yy|MMMM|MMM|MM|M|dd|d/g, (token) => {
    switch (token) {
      case "yyyy":
        return String(date.getFullYear());
      case "yy":
        return String(date.getFullYear()).slice(-2);
      case "MMMM":
        return monthLong;
      case "MMM":
        return monthShort;
      case "MM":
        return pad2(date.getMonth() + 1);
      case "M":
        return String(date.getMonth() + 1);
      case "dd":
        return pad2(date.getDate());
      case "d":
        return String(date.getDate());
      default:
        return token;
    }
  });
}

/**
 * Формат `at -t`: YYYYMMDDHHMM в локальном времени системы.
 * QW-14.3: `at` не принимает секунды — они отбрасываются (см. комментарий
 * к buildWindowsOneShotFlags); точность по секундам есть только в launchd.
 */
export function buildAtTimestamp(runAt: string): string {
  const date = new Date(runAt);
  return (
    `${date.getFullYear()}` +
    `${pad(date.getMonth() + 1)}` +
    `${pad(date.getDate())}` +
    `${pad(date.getHours())}` +
    `${pad(date.getMinutes())}`
  );
}

/**
 * Bash-команда для one-shot в launchd.
 *
 * StartCalendarInterval не поддерживает год: без защиты задача с runAt
 * дальше чем через год сработала бы в ближайшую годовщину, а после
 * выполнения — повторно через год. Гейт сравнивает now с runAt и ставит
 * маркер, привязанный ко времени запуска.
 */
export function buildOneShotGuardCommand(command: string, runAt: string, stampPath: string): string {
  const epoch = Math.floor(new Date(runAt).getTime() / 1000);
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  return [
    `stamp=${quote(stampPath)}`,
    '[ -f "$stamp" ] && exit 0',
    `[ "$(date +%s)" -lt ${epoch} ] && exit 0`,
    'mkdir -p "$(dirname "$stamp")" 2>/dev/null || true',
    ': > "$stamp" 2>/dev/null || true',
    command,
  ].join("; ");
}

/**
 * StartCalendarInterval для launchd. launchd не поддерживает год, поэтому
 * обёртка дополнительно проверяет runAt и ставит маркер выполнения
 * (см. buildOneShotGuardCommand).
 */
export function buildLaunchdCalendar(runAt: string): {
  Month: number;
  Day: number;
  Hour: number;
  Minute: number;
  Second: number;
} {
  const date = new Date(runAt);
  return {
    Month: date.getMonth() + 1,
    Day: date.getDate(),
    Hour: date.getHours(),
    Minute: date.getMinutes(),
    // QW-14.3: launchd поддерживает Second в StartCalendarInterval,
    // поэтому секунды runAt больше не теряются (guard всё равно проверяет epoch).
    Second: date.getSeconds(),
  };
}

/** Команда самоочистки launchd-агента после единственного запуска. */
export function buildLaunchdOneShotCleanup(sanitizedName: string, profile = "default"): string {
  const label = launchdLabel(sanitizedName, profile);
  return (
    'launchctl bootout "gui/$(id -u)" ' + `"$HOME/Library/LaunchAgents/${label}.plist" ` + ">/dev/null 2>&1 || true"
  );
}

/**
 * label launchd-агента задачи. Для default сохраняется историческое имя
 * `com.opencode.scheduler.<name>`; у не-default профиля свой префикс, чтобы
 * одноимённые задачи разных профилей не затирали plist друг друга.
 */
export function launchdLabel(sanitizedName: string, profile = "default"): string {
  const base = `com.opencode.scheduler.${sanitizedName}`;
  if (profile === "default") return base;
  const scope = profile.replace(/[^A-Za-z0-9_.-]/g, "-");
  return `com.opencode.scheduler.profile-${scope}.${sanitizedName}`;
}

// --- watch-paths ---
/**
 * Правила безопасности для файловых триггеров.
 *
 * `watchPath` может быть абсолютным — это осознанный выбор пользователя
 * (например, наблюдать за логом вне репозитория). Относительный путь
 * резолвится от рабочей директории задачи и не должен выходить за её пределы.
 *
 * `watchGlobs` / `watchIgnore` — маски относительно `watchPath`, поэтому
 * абсолютные пути и сегменты `..` в них запрещены.
 */

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function hasPathControlChars(value: string): boolean {
  return CONTROL_CHARS.test(value);
}

/** Проверяет и нормализует watchPath; возвращает абсолютный путь. */
export function normalizeWatchPath(watchPath: string, baseDir: string): string {
  const trimmed = (watchPath ?? "").trim();
  if (!trimmed) {
    throw new Error("Путь наблюдения не может быть пустым.");
  }
  if (hasPathControlChars(trimmed)) {
    throw new Error("Путь наблюдения не должен содержать управляющих символов и переводов строк.");
  }

  // Конфиг задач кросс-платформенный: на POSIX обратный слэш не является
  // разделителем, но пользователь мог вставить Windows-путь. Трактуем его
  // как разделитель до проверки traversal, иначе `..\evil` проскочит.
  const normalizedInput = process.platform === "win32" ? trimmed : trimmed.replace(/\\/g, "/");

  // Абсолютный путь — явное намерение пользователя, оставляем как есть.
  if (isAbsolute(trimmed) || /^[A-Za-z]:[\\/]/.test(trimmed)) {
    return normalize(normalizedInput);
  }

  const resolved = resolve(baseDir, normalizedInput);
  const rel = relative(baseDir, resolved);
  if (rel === ".." || rel.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`) || isAbsolute(rel)) {
    throw new Error(`Путь наблюдения выходит за пределы рабочей директории задачи: "${trimmed}".`);
  }
  return resolved;
}

/** Проверяет glob-маски файлового триггера. Возвращает исходный список. */
export function validateWatchGlobs(globs?: string[]): string[] | undefined {
  if (!Array.isArray(globs)) return undefined;
  for (const glob of globs) {
    if (typeof glob !== "string") continue;
    const value = glob.trim();
    if (!value) continue;
    if (hasPathControlChars(value)) {
      throw new Error("Glob-маска не должна содержать управляющих символов и переводов строк.");
    }
    const unified = value.replace(/\\/g, "/");
    if (unified.startsWith("/") || /^[A-Za-z]:\//.test(unified)) {
      throw new Error(`Glob-маска должна быть относительной: "${value}".`);
    }
    if (unified.split("/").includes("..")) {
      throw new Error(`Glob-маска не должна выходить за пределы watchPath: "${value}".`);
    }
  }
  return globs;
}
