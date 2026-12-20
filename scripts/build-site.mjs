/**
 * ST-69: генератор статического сайта документации с SEO-разметкой.
 * Запуск: npm run docs:build (или node scripts/build-site.mjs).
 * Вход: docs/**.md и корневой README*.md. Выход: site/ (игнорируется git).
 * Никаких внешних зависимостей: сайт собирается офлайн, без Jekyll и Node-пакетов.
 */
import fs from "node:fs";
import path from "node:path";
import url from "node:url";

export const root = path.resolve(path.dirname(url.fileURLToPath(import.meta.url)), "..");
export const docsDir = path.join(root, "docs");
export const outDir = path.join(root, "site");
export const defaultBase = "https://deadsno.github.io/agent-steward/";
export const locales = ["en", "ru", "zh"];
const localeNames = { en: "English", ru: "Русский", zh: "中文" };
const localeSuffix = /\.(ru|zh)\.md$/i;
const plainMd = /\.md$/i;

export function normalizeBase(raw) {
  const value = String(raw ?? "").trim() || defaultBase;
  if (!/^https?:\/\//i.test(value)) throw new Error(`SITE_BASE должен быть http(s)-URL: ${value}`);
  return value.endsWith("/") ? value : `${value}/`;
}

/** ST-69.7: домен для site/CNAME. Пусто = кастомный домен не настроен. */
export function normalizeCname(raw) {
  const value = String(raw ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!value) return "";
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/.test(value)) {
    throw new Error(`SITE_CNAME должен быть hostname без схемы и пути: ${value}`);
  }
  return value;
}

/**
 * ST-69.7: токен подтверждения Google Search Console (meta-тег). Пусто = не настроен.
 * Значение выдаёт GSC при создании property; публикуется только в собранном HTML,
 * в репозиторий токен не коммитится (задаётся через SITE_GSC_VERIFICATION в CI vars).
 */
export function normalizeGscVerification(raw) {
  const value = String(raw ?? "").trim();
  if (!value) return "";
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(value)) {
    throw new Error("SITE_GSC_VERIFICATION должен быть токеном GSC (8-128 символов A-Za-z0-9_-): задаётся через переменную окружения, не коммитится");
  }
  return value;
}

/**
 * ST-69.7: ключ IndexNow. Файл <key>.txt в корне сайта — согласованный протоколом
 * способ доказать владение хостом; тот же ключ уходит в ping-запрос к IndexNow.
 * Пусто = IndexNow не настроен. Ключ генерирует владелец (hex 8-128), не репозиторий.
 */
export function normalizeIndexNowKey(raw) {
  const value = String(raw ?? "").trim().toLowerCase();
  if (!value) return "";
  if (!/^[a-f0-9]{8,128}$/.test(value)) {
    throw new Error("SITE_INDEXNOW_KEY должен быть hex-ключом 8-128 символов: генерируется владельцем, задаётся через переменную окружения");
  }
  return value;
}

/**
 * ST-69.7: файлы подтверждения GSC / Яндекс.Вебмастер / IndexNow кладутся в
 * deploy-verification/ (не коммитятся) и копируются в корень site/.
 * Имена ограничены безопасным набором, чтобы исключить выход за пределы site/.
 */
export function collectVerificationFiles(dir = path.join(root, "deploy-verification")) {
  if (!fs.existsSync(dir)) return [];
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || entry.name.startsWith(".")) continue;
    if (!/^[A-Za-z0-9._-]+$/.test(entry.name)) {
      throw new Error(`Недопустимое имя файла подтверждения: ${entry.name}`);
    }
    files.push({ name: entry.name, abs: path.join(dir, entry.name) });
  }
  return files.sort((a, b) => a.name.localeCompare(b.name));
}

function toPosix(value) {
  return value.split(path.sep).join("/");
}

function slugFromRel(rel) {
  return rel === "README" ? "index" : rel.toLowerCase().replace(/[^a-z0-9\/._-]/g, "-");
}

/** Собирает все исходники: ключ = относительный путь без языкового суффикса. */
export function collectSources() {
  const found = [];
  const scan = (dir, relPrefix) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || ["node_modules", "dist", "site"].includes(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) scan(abs, rel);
      else if (entry.isFile() && plainMd.test(entry.name) && !/\.tr\.md$/i.test(entry.name)) found.push({ abs, rel });
    }
  };
  scan(docsDir, "");
  for (const name of fs.readdirSync(root)) {
    if (/^README(\.(ru|zh))?\.md$/i.test(name)) found.push({ abs: path.join(root, name), rel: name });
  }

  const sources = [];
  for (const { abs, rel } of found) {
    const localeMatch = localeSuffix.exec(rel);
    const locale = localeMatch ? localeMatch[1].toLowerCase() : "en";
    const withoutSuffix = localeMatch ? rel.slice(0, -localeMatch[0].length) : rel.replace(plainMd, "");
    const relBase = toPosix(withoutSuffix);
    const isRootReadme = /^README$/i.test(relBase);
    const relPath = isRootReadme ? "README" : relBase.replace(/^docs\//, "");
    sources.push({
      abs,
      rel: toPosix(rel),
      locale,
      key: relBase.replace(/^docs\//, ""),
      slug: slugFromRel(relPath),
      text: fs.readFileSync(abs, "utf8"),
    });
  }
  return sources.sort((a, b) => a.key.localeCompare(b.key) || a.locale.localeCompare(b.locale));
}

export function groupSources(sources) {
  const groups = new Map();
  for (const source of sources) {
    if (!groups.has(source.key)) groups.set(source.key, { key: source.key, slug: source.slug, pages: new Map() });
    groups.get(source.key).pages.set(source.locale, source);
  }
  return groups;
}

function escapeHtml(text) {
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function headingId(text) {
  return String(text)
    .toLowerCase()
    .replace(/[`*_\[\]()#]/g, "")
    .replace(/[^a-z0-9а-яё\s-]/gi, "")
    .trim()
    .replace(/\s+/g, "-");
}

/** Вырезает секцию между заголовком нужного уровня и следующим заголовком того же/выше уровня. */
export function extractSection(text, heading) {
  const lines = text.split(/\r?\n/);
  const level = (line) => {
    const m = /^(#{1,6})\s+(.*)$/.exec(line);
    return m ? { level: m[1].length, title: m[2] } : null;
  };
  let start = -1;
  let headingLevel = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const parsed = level(lines[i]);
    if (parsed && parsed.title.trim() === heading) {
      start = i + 1;
      headingLevel = parsed.level;
      break;
    }
  }
  if (start < 0) return "";
  const out = [];
  for (let i = start; i < lines.length; i += 1) {
    const parsed = level(lines[i]);
    if (parsed && parsed.level <= headingLevel) break;
    out.push(lines[i]);
  }
  return out.join("\n").trim();
}

function firstParagraph(text) {
  const lines = text.split(/\r?\n/);
  let paragraph = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || /^#{1,6}\s/.test(trimmed) || /^```/.test(trimmed) || /^\|/.test(trimmed) || /^[-*+]\s/.test(trimmed) || /^\d+\.\s/.test(trimmed) || /^>/.test(trimmed) || /^\[!\[/i.test(trimmed) || /shields\.io|badge\.svg/i.test(trimmed)) {
      if (paragraph) break;
      continue;
    }
    paragraph += (paragraph ? " " : "") + trimmed.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1").replace(/[`*_]/g, "");
    if (paragraph.length >= 180) break;
  }
  return paragraph.replace(/\s+/g, " ").trim();
}

function firstHeading(text) {
  const match = /^#\s+(.+)$/m.exec(text);
  return match ? match[1].trim() : "";
}

function inlineMarkdown(text, resolveLink) {
  let out = escapeHtml(text);
  out = out.replace(/`([^`]+)`/g, "<code>$1</code>");
  out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  out = out.replace(/!\[([^\]]*)\]\(([^)]+)\)/g, (full, alt, src) => {
    const resolved = resolveLink(src, "image");
    return `<img src="${escapeHtml(resolved)}" alt="${escapeHtml(alt)}" loading="lazy">`;
  });
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (full, label, href) => {
    const resolved = resolveLink(href, "link");
    return `<a href="${escapeHtml(resolved)}">${label}</a>`;
  });
  return out;
}

/**
 * Минимальный Markdown → HTML: заголовки с id, абзацы, списки, цитаты,
 * таблицы, code-блоки и инлайн-разметка. Достаточен для docs/ без зависимостей.
 */
export function markdownToHtml(markdown, resolveLink = (value) => value) {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out = [];
  let paragraph = [];
  let list = null;
  let code = null;

  const flushParagraph = () => {
    if (paragraph.length) {
      out.push(`<p>${inlineMarkdown(paragraph.join(" "), resolveLink)}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      out.push(`</${list}>`);
      list = null;
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (code) {
      if (/^```/.test(line.trim())) {
        out.push(`</code></pre>`);
        code = null;
      } else {
        out.push(escapeHtml(line));
      }
      continue;
    }
    const fence = /^```\s*([\w+-]*)\s*$/.exec(line.trim());
    if (fence) {
      flushParagraph();
      flushList();
      out.push(`<pre><code${fence[1] ? ` class="language-${escapeHtml(fence[1])}"` : ""}>`);
      code = true;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flushParagraph();
      flushList();
      const level = heading[1].length;
      const content = heading[2].trim();
      out.push(`<h${level} id="${escapeHtml(headingId(content))}">${inlineMarkdown(content, resolveLink)}</h${level}>`);
      continue;
    }
    if (/^\s*$/.test(line)) {
      flushParagraph();
      flushList();
      continue;
    }
    if (/^\|/.test(line) && /^\|[\s:|-]+\|$/.test(lines[i + 1] ?? "")) {
      flushParagraph();
      flushList();
      const cells = (row) => row.split("|").slice(1, -1).map((cell) => cell.trim());
      const header = cells(line);
      i += 2;
      const rows = [];
      while (i < lines.length && /^\|/.test(lines[i])) {
        rows.push(cells(lines[i]));
        i += 1;
      }
      i -= 1;
      out.push("<table><thead><tr>" + header.map((cell) => `<th>${inlineMarkdown(cell, resolveLink)}</th>`).join("") + "</tr></thead><tbody>");
      for (const row of rows) out.push("<tr>" + row.map((cell) => `<td>${inlineMarkdown(cell, resolveLink)}</td>`).join("") + "</tr>");
      out.push("</tbody></table>");
      continue;
    }
    const unordered = /^\s*[-*+]\s+(.+)$/.exec(line);
    const ordered = /^\s*\d+\.\s+(.+)$/.exec(line);
    if (unordered || ordered) {
      flushParagraph();
      const wanted = unordered ? "ul" : "ol";
      if (list !== wanted) {
        flushList();
        out.push(`<${wanted}>`);
        list = wanted;
      }
      out.push(`<li>${inlineMarkdown((unordered || ordered)[1], resolveLink)}</li>`);
      continue;
    }
    if (/^>\s?/.test(line)) {
      flushParagraph();
      flushList();
      out.push(`<blockquote>${inlineMarkdown(line.replace(/^>\s?/, ""), resolveLink)}</blockquote>`);
      continue;
    }
    flushList();
    paragraph.push(line.trim());
  }
  flushParagraph();
  flushList();
  if (code) out.push("</code></pre>");
  return out.join("\n");
}

/** Проверяет локальные md-ссылки и строит функцию перевода ссылок в URL сайта. */
export function createLinkResolver(source, groups, base, brokenLinks, assets) {
  const pagesByKey = groups;
  return (rawHref, kind) => {
    const href = String(rawHref).trim();
    const hashIndex = href.indexOf("#");
    const target = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
    const hash = hashIndex >= 0 ? href.slice(hashIndex) : "";
    if (/^(https?:|mailto:|#|\/\/)/i.test(target)) return href;
    if (!target) return hash;

    const candidates = [path.resolve(path.dirname(source.abs), target), path.resolve(root, target)];
    const filePath = candidates.find((candidate) => fs.existsSync(candidate));
    if (!filePath) {
      brokenLinks.push({ source: source.rel, href });
      return href;
    }
    if (kind === "image") {
      const name = path.basename(filePath);
      assets.set(name, filePath);
      return `${base}assets/${encodeURIComponent(name)}`;
    }

    if (!/\.md$/i.test(filePath)) {
      const relSource = toPosix(path.relative(root, filePath));
      return `https://github.com/DeadSno/agent-steward/blob/main/${relSource}`;
    }
    const rel = toPosix(path.relative(root, filePath));
    const withoutSuffix = rel.replace(/\.(ru|zh)\.md$/i, "").replace(/\.md$/i, "").replace(/^docs\//, "");
    const localeMatch = /\.(ru|zh)\.md$/i.exec(rel);
    const wantedLocale = localeMatch ? localeMatch[1].toLowerCase() : source.locale;
    const group = pagesByKey.get(withoutSuffix);
    const page = group?.pages.get(wantedLocale) ?? group?.pages.get("en");
    if (!page) {
      // Файл существует, но не входит в публикуемое дерево docs/: ведём на исходник на GitHub.
      return `https://github.com/DeadSno/agent-steward/blob/main/${rel}`;
    }
    const locale = group.pages.has(wantedLocale) ? wantedLocale : "en";
    return `${base}${locale}/${page.slug}.html${hash}`;
  };
}

function jsonLdScript(value) {
  const serialized = JSON.stringify(value, null, 2).replace(/</g, "\\u003c");
  return `<script type="application/ld+json">\n${serialized}\n</script>`;
}

/**
 * ST-100.1: укорачивает SEO-title до `limit` символов по границе слова.
 * Многоточие занимает один символ лимита и никогда не оказывается внутри слова:
 * режем по последнему пробелу перед лимитом, а для одного длинного слова —
 * сразу после последнего оставшегося символа.
 */
export function truncateTitle(raw, limit = 68) {
  const title = String(raw ?? "");
  if (title.length <= limit) return title;
  const head = title.slice(0, Math.max(0, limit - 1));
  const boundary = Math.max(head.lastIndexOf(" "), head.lastIndexOf("\u00a0"));
  const prefix = boundary > 0 ? head.slice(0, boundary) : head;
  return `${prefix.trimEnd()}…`;
}

/** Собирает модель одной HTML-страницы; используется и генератором, и тестом. */
export function buildPage(group, locale, source, groups, base, brokenLinks, assets, overrides = {}) {
  const url = `${base}${locale}/${group.slug}.html`;
  const alternates = locales
    .filter((candidate) => group.pages.has(candidate))
    .map((candidate) => ({ locale: candidate, url: `${base}${candidate}/${group.slug}.html` }));
  const heading = firstHeading(source.text);
  const suffix = locale === "en" ? "| Agent Steward" : `— ${localeNames[locale]} | Agent Steward`;
  const rawTitle = overrides.title || (heading ? `${heading} ${suffix}` : `Agent Steward — ${group.slug}`);
  const title = truncateTitle(rawTitle);
  const extracted = firstParagraph(source.text);
  const description =
    overrides.description ||
    (extracted.length >= 40 ? extracted : "Local-first agent orchestration framework for OpenCode: cron, DAG, matrix builds and quality gates. MIT, no telemetry.");
  const resolveLink = createLinkResolver(source, groups, base, brokenLinks, assets);
  const body = markdownToHtml(overrides.body || source.text, resolveLink);
  const imageUrl = `${base}assets/social-preview.png`;
  const languageSwitch = alternates
    .map((alt) => `<a href="${alt.url}"${alt.locale === locale ? ' aria-current="page"' : ""}>${localeNames[alt.locale]}</a>`)
    .join(" · ");
  return {
    locale,
    url,
    title,
    description,
    alternates: alternates.some((alt) => alt.locale === "en") ? alternates : [{ locale: "en", url }, ...alternates],
    body,
    html: renderHtml({
      locale,
      title,
      description,
      url,
      alternates: alternates.some((alt) => alt.locale === "en") ? alternates : [{ locale: "en", url }, ...alternates],
      imageUrl,
      body: `<nav class="langs">${languageSwitch}</nav>\n<main>${body}</main>`,
      jsonLd: overrides.jsonLd || null,
      base,
      gscVerification: overrides.gscVerification || "",
    }),
  };
}

export function renderHtml({ locale, title, description, url, alternates, imageUrl, body, jsonLd, base, gscVerification = "" }) {
  const links = [
    ...alternates.map((alt) => `<link rel="alternate" hreflang="${alt.locale}" href="${alt.url}">`),
    `<link rel="alternate" hreflang="x-default" href="${alternates.find((alt) => alt.locale === "en")?.url ?? url}">`,
  ].join("\n    ");
  return `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${escapeHtml(description)}">
  ${gscVerification ? `<meta name="google-site-verification" content="${escapeHtml(gscVerification)}">` : ""}
  <link rel="canonical" href="${url}">
  ${links}
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${escapeHtml(description)}">
  <meta property="og:url" content="${url}">
  <meta property="og:image" content="${imageUrl}">
  <meta property="og:locale" content="${locale === "en" ? "en_US" : locale === "ru" ? "ru_RU" : "zh_CN"}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${escapeHtml(description)}">
  <meta name="twitter:image" content="${imageUrl}">
  ${jsonLd ? jsonLdScript(jsonLd) : ""}
  <style>body{font:16px/1.6 system-ui,sans-serif;max-width:52rem;margin:0 auto;padding:1.5rem;color:#14213d}pre{overflow:auto;background:#f3f4f6;padding:1rem;border-radius:8px}code{background:#f3f4f6;padding:.1rem .3rem;border-radius:4px}table{border-collapse:collapse;width:100%}th,td{border:1px solid #d1d5db;padding:.4rem;text-align:left}.langs{margin-bottom:1rem;font-size:.9rem}a{color:#0b5fff}</style>
</head>
<body>
  <header><a href="${base}">Agent Steward</a> · <a href="${base}en/index.html">Docs</a></header>
  ${body}
  <footer><hr><small>Generated by <code>npm run docs:build</code> · <a href="https://github.com/DeadSno/agent-steward">Source on GitHub</a></small></footer>
</body>
</html>
`;
}

export function renderSitemap(pages) {
  const urls = [...new Set(pages.map((page) => page.url))].sort();
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((pageUrl) => `  <url><loc>${escapeHtml(pageUrl)}</loc></url>`).join("\n")}
</urlset>
`;
}

export function renderRobots(base) {
  return `User-agent: *
Allow: /

Sitemap: ${base}sitemap.xml
`;
}

export function renderLlms(pages, base) {
  const links = pages
    .filter((page) => /\/index\.html$/.test(page.url) || /\/install\.html$/.test(page.url) || /\/evidence\.html$/.test(page.url))
    .map((page) => {
      const locale = locales.find((candidate) => page.url.includes(`/${candidate}/`)) ?? "en";
      const llmsLabels = { en: "English documentation", ru: "Russian documentation", zh: "Chinese documentation" };
      const label = page.url.includes("/install.html")
        ? "One-command install"
        : page.url.includes("/evidence.html")
          ? "Evidence dashboard"
          : llmsLabels[locale];
      return `- [${label}](${page.url})`;
    });
  return `# Agent Steward

> Local-first agent orchestration framework and OpenCode scheduler: cron, one-shot, DAG, matrix builds and quality gates. MIT, no telemetry.

${links.join("\n")}

Source: https://github.com/DeadSno/agent-steward
Base URL: ${base}
`;
}

/**
 * ST-122.2: evidence-дашборд собирается ТОЛЬКО из артефактов reports/.
 * Нет файла, нет generatedAt или битый JSON — сборка падает, а не печатает
 * придуманные или вчерашние цифры под видом свежих.
 */
export const EVIDENCE_ARTIFACTS = ["weekly-compounding.json", "wave3a-per-model-gates.json", "hybrid-pareto-0.2.json"];

function evidenceFail(message) {
  throw new Error(`ST-122.2 evidence: ${message}`);
}

function assertEvidenceArtifactShape(weekly, perModel, pareto) {
  if (!weekly || typeof weekly !== "object") evidenceFail("weekly-compounding.json не объект");
  if (!weekly.generatedAt) evidenceFail("weekly-compounding.json без generatedAt — цифры без даты не публикуем");
  if (!weekly.report || !Array.isArray(weekly.report.points)) evidenceFail("weekly-compounding.json без report.points[]");
  if (!weekly.report.totals || typeof weekly.report.totals !== "object") evidenceFail("weekly-compounding.json без report.totals");
  if (!perModel || typeof perModel !== "object") evidenceFail("wave3a-per-model-gates.json не объект");
  if (!perModel.generatedAt) evidenceFail("wave3a-per-model-gates.json без generatedAt — цифры без даты не публикуем");
  if (!Array.isArray(perModel.models)) evidenceFail("wave3a-per-model-gates.json без models[]");
  if (!perModel.totals || typeof perModel.totals !== "object") evidenceFail("wave3a-per-model-gates.json без totals");
  // HYB-5.1: Pareto-витрина обязательна в сборке, но тело страницы может
  // вызываться без неё (тесты ST-122.2) — тогда секция просто не рендерится.
  if (pareto !== undefined) {
    if (!pareto || typeof pareto !== "object") evidenceFail("hybrid-pareto-0.2.json не объект");
    if (!pareto.generatedAt) evidenceFail("hybrid-pareto-0.2.json без generatedAt — цифры без даты не публикуем");
    if (!Array.isArray(pareto.arms)) evidenceFail("hybrid-pareto-0.2.json без arms[]");
    if (!Array.isArray(pareto.byClass)) evidenceFail("hybrid-pareto-0.2.json без byClass[]");
    if (!pareto.retentionVsAlwaysCloud || typeof pareto.retentionVsAlwaysCloud !== "object")
      evidenceFail("hybrid-pareto-0.2.json без retentionVsAlwaysCloud");
    if (!pareto.fullCostSavingVsAlwaysCloud || typeof pareto.fullCostSavingVsAlwaysCloud !== "object")
      evidenceFail("hybrid-pareto-0.2.json без fullCostSavingVsAlwaysCloud");
    if (!pareto.killGate || typeof pareto.killGate !== "object" || typeof pareto.killGate.passed !== "boolean")
      evidenceFail("hybrid-pareto-0.2.json без killGate.passed (boolean)");
  }
}

export function loadEvidenceArtifacts(reportsDir = path.join(root, "reports")) {
  const readJson = (name) => {
    const file = path.join(reportsDir, name);
    if (!fs.existsSync(file)) evidenceFail(`нет артефакта reports/${name} — evidence-страница не собирается из воздуха`);
    try {
      return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      evidenceFail(`reports/${name} не парсится: ${err.message}`);
      return null;
    }
  };
  const weekly = readJson("weekly-compounding.json");
  const perModel = readJson("wave3a-per-model-gates.json");
  const pareto = readJson("hybrid-pareto-0.2.json");
  assertEvidenceArtifactShape(weekly, perModel, pareto);
  return { weekly, perModel, pareto };
}

function fmtEvidenceInt(value) {
  return typeof value === "number" && Number.isFinite(value) ? value.toLocaleString("en-US") : "—";
}

function fmtEvidenceUsd(value) {
  return typeof value === "number" && Number.isFinite(value) ? `$${value.toFixed(4)}` : "—";
}

/** Rate с знаменателем: нет знаменателя — «нет данных», а не честные 0%. */
function fmtEvidenceRate(rate, numerator, denominator) {
  if (typeof denominator !== "number" || denominator <= 0 || typeof rate !== "number" || !Number.isFinite(rate)) {
    return "— (нет данных)";
  }
  return `${(rate * 100).toFixed(1)}% (${fmtEvidenceInt(numerator)}/${fmtEvidenceInt(denominator)})`;
}

function evidencePassRate(pass, gates) {
  return typeof gates === "number" && gates > 0 && typeof pass === "number" ? pass / gates : null;
}

/**
 * Тело evidence-страницы. Все числа берутся из переданных артефактов;
 * производные — только арифметика над ними (pass/gates, суммы), без констант.
 */
export function buildEvidenceBody({ weekly, perModel, pareto, base = defaultBase } = {}) {
  assertEvidenceArtifactShape(weekly, perModel, pareto);
  const report = weekly.report;
  const totals = report.totals;
  const siteBase = normalizeBase(base);
  const repoBase = "https://github.com/DeadSno/agent-steward";
  const artifactLink = (name) => `${repoBase}/blob/dev/reports/${name}`;
  const uniqueChecks = totals.verificationCacheUnique;
  const verificationCost = totals.verificationCostUsd;
  const costPerUniqueCheck =
    typeof uniqueChecks === "number" && uniqueChecks > 0 && typeof verificationCost === "number"
      ? verificationCost / uniqueChecks
      : null;
  const windowInfo = report.sources?.ledgerConsistency;
  const warnings = [...(Array.isArray(report.warnings) ? report.warnings : [])];
  const perModelCostTotal = perModel.models.reduce(
    (sum, model) => sum + (typeof model.costUsd === "number" && Number.isFinite(model.costUsd) ? model.costUsd : 0),
    0,
  );

  const weeklyRows = report.points
    .map((point) => {
      const runsCell = `${fmtEvidenceInt(point.runs)} <small>(${fmtEvidenceInt(point.localRuns)} local / ${fmtEvidenceInt(point.cloudRuns)} cloud)</small>`;
      const denominator =
        typeof point.objectiveGates === "number" && point.objectiveGates > 0
          ? `${fmtEvidenceInt(point.firstPassSignals)}/${fmtEvidenceInt(point.objectiveGates)}`
          : "— (0/0)";
      return (
        `<tr><td>${escapeHtml(point.week ?? "—")}</td><td>${runsCell}</td>` +
        `<td>${fmtEvidenceRate(point.firstPassRate, point.firstPassSignals, point.objectiveGates)}</td>` +
        `<td>${denominator}</td><td>${fmtEvidenceUsd(point.savedUsd)}</td>` +
        `<td>${fmtEvidenceUsd(point.verificationCostUsd)}</td><td>${fmtEvidenceUsd(point.netEconomyUsd)}</td></tr>`
      );
    })
    .join("\n              ");

  const totalsRate = evidencePassRate(totals.firstPassSignals, totals.objectiveGates);
  // В totals артефакта cloudRuns нет — выводим честно как runs − localRuns.
  const totalsCloudRuns =
    typeof totals.runs === "number" && typeof totals.localRuns === "number" ? totals.runs - totals.localRuns : totals.cloudRuns;
  const weeklyTotalsRow =
    `<tr><td><strong>Итого</strong></td>` +
    `<td><strong>${fmtEvidenceInt(totals.runs)}</strong> <small>(${fmtEvidenceInt(totals.localRuns)} local / ${fmtEvidenceInt(totalsCloudRuns)} cloud)</small></td>` +
    `<td><strong>${fmtEvidenceRate(totalsRate, totals.firstPassSignals, totals.objectiveGates)}</strong></td>` +
    `<td><strong>${typeof totals.objectiveGates === "number" && totals.objectiveGates > 0 ? `${fmtEvidenceInt(totals.firstPassSignals)}/${fmtEvidenceInt(totals.objectiveGates)}` : "— (0/0)"}</strong></td>` +
    `<td><strong>${fmtEvidenceUsd(totals.savedUsd)}</strong></td>` +
    `<td><strong>${fmtEvidenceUsd(totals.verificationCostUsd)}</strong></td>` +
    `<td><strong>${fmtEvidenceUsd(totals.netEconomyUsd)}</strong></td></tr>`;

  const modelRows = perModel.models
    .map((model) => {
      const classes =
        model.taskClasses && typeof model.taskClasses === "object"
          ? Object.entries(model.taskClasses)
              .map(([name, count]) => `${name}: ${count}`)
              .join(", ")
          : "—";
      return (
        `<tr><td>${escapeHtml(model.model ?? "—")}<br><small>${escapeHtml(classes)}</small></td>` +
        `<td>${fmtEvidenceInt(model.gates)}</td><td>${fmtEvidenceInt(model.pass)}</td><td>${fmtEvidenceInt(model.fail)}</td>` +
        `<td>${fmtEvidenceInt(model.other)}</td>` +
        `<td>${fmtEvidenceRate(evidencePassRate(model.pass, model.gates), model.pass, model.gates)}</td>` +
        `<td>${fmtEvidenceInt(model.tokens)}</td><td>${fmtEvidenceUsd(model.costUsd)}</td></tr>`
      );
    })
    .join("\n              ");

  const modelTotalsRate = evidencePassRate(perModel.totals.pass, perModel.totals.gates);
  const modelTotalsRow =
    `<tr><td><strong>Итого</strong></td>` +
    `<td><strong>${fmtEvidenceInt(perModel.totals.gates)}</strong></td>` +
    `<td><strong>${fmtEvidenceInt(perModel.totals.pass)}</strong></td><td>—</td><td>—</td>` +
    `<td><strong>${fmtEvidenceRate(modelTotalsRate, perModel.totals.pass, perModel.totals.gates)}</strong></td>` +
    `<td><strong>${fmtEvidenceInt(perModel.totals.tokens)}</strong></td>` +
    `<td><strong>${fmtEvidenceUsd(perModelCostTotal)}</strong></td></tr>`;

  // HYB-5.1: публичная Pareto-витрина HYB-0.2. Все числа — из
  // reports/hybrid-pareto-0.2.json; null-экономия рендерится как unknown,
  // никогда как $0.
  const fmtParetoSeconds = (ms) => (typeof ms === "number" && Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)} s` : "—");
  const fmtParetoRate = (rate) => (typeof rate === "number" && Number.isFinite(rate) ? `${(rate * 100).toFixed(1)}%` : "—");
  const paretoHtml = pareto
    ? (() => {
        const armRows = pareto.arms
          .map((arm) => {
            const costCell =
              typeof arm.avgFullCostUsd === "number" && Number.isFinite(arm.avgFullCostUsd)
                ? fmtEvidenceUsd(arm.avgFullCostUsd)
                : `— (unknown: ${fmtEvidenceInt(arm.costKnownAccepted)} known / ${fmtEvidenceInt(arm.costUnknownAccepted)} unknown accepted)`;
            return (
              `<tr><td>${escapeHtml(arm.arm ?? "—")}</td>` +
              `<td>${fmtEvidenceInt(arm.tasks)}</td>` +
              `<td>${fmtEvidenceRate(arm.passRate, arm.accepted, arm.tasks)}</td>` +
              `<td>${fmtEvidenceRate(arm.firstPassRate, arm.firstPassTasks, arm.tasks)}</td>` +
              `<td>${costCell}</td>` +
              `<td>${fmtParetoSeconds(arm.p50TimeToAcceptedMs)}</td>` +
              `<td>${fmtParetoSeconds(arm.p95TimeToAcceptedMs)}</td>` +
              `<td>${fmtEvidenceInt(arm.attempts)}</td></tr>`
            );
          })
          .join("\n              ");
        const classRows = Array.isArray(pareto.byClass)
          ? pareto.byClass
              .map((row) => {
                const firstPassCount =
                  typeof row.firstPassRate === "number" && typeof row.tasks === "number" && row.tasks > 0
                    ? Math.round(row.firstPassRate * row.tasks)
                    : undefined;
                return (
                  `<tr><td>${escapeHtml(row.taskClass ?? "—")}</td>` +
                  `<td>${escapeHtml(row.arm ?? "—")}</td>` +
                  `<td>${fmtEvidenceInt(row.tasks)}</td>` +
                  `<td>${fmtEvidenceRate(row.passRate, row.accepted, row.tasks)}</td>` +
                  `<td>${fmtEvidenceRate(row.firstPassRate, firstPassCount, row.tasks)}</td></tr>`
                );
              })
              .join("\n              ")
          : "";
        const retention = pareto.retentionVsAlwaysCloud;
        const saving = pareto.fullCostSavingVsAlwaysCloud;
        const savingText = (value) =>
          typeof value === "number" && Number.isFinite(value)
            ? `${(value * 100).toFixed(1)}%`
            : "null (all accepted costs unknown — unknown is never shown as $0)";
        const methodologyHtml = Array.isArray(pareto.methodology)
          ? `<ul>${pareto.methodology.map((line) => `<li>${escapeHtml(line)}</li>`).join("")}</ul>`
          : "";
        const repeatsHtml = Array.isArray(pareto.repeats) && pareto.repeats.length
          ? `<h3>Per-repeat results (dated paid repeats, pooled above)</h3>
<table>
<thead><tr><th scope="col">generatedAt</th><th scope="col">Cloud accepted</th><th scope="col">Router accepted</th><th scope="col">Retention (router)</th><th scope="col">Saving (router)</th><th scope="col">Kill-gate</th></tr></thead>
<tbody>
              ${pareto.repeats
                .map((repeat) => {
                  const cloudArm = Array.isArray(repeat.arms) ? repeat.arms.find((a) => a.arm === "always-cloud") : undefined;
                  const routerArm = Array.isArray(repeat.arms) ? repeat.arms.find((a) => a.arm === "router") : undefined;
                  return (
                    `<tr><td>${escapeHtml(String(repeat.generatedAt ?? "—").slice(0, 10))}</td>` +
                    `<td>${fmtEvidenceRate(cloudArm?.passRate, cloudArm?.accepted, cloudArm?.tasks)}</td>` +
                    `<td>${fmtEvidenceRate(routerArm?.passRate, routerArm?.accepted, routerArm?.tasks)}</td>` +
                    `<td>${fmtParetoRate(repeat.retentionVsAlwaysCloud?.router)}</td>` +
                    `<td>${savingText(repeat.fullCostSavingVsAlwaysCloud?.router)}</td>` +
                    `<td>${repeat.killGatePassed ? "PASSED" : "NOT PASSED"}</td></tr>`
                  );
                })
                .join("\n              ")}
</tbody>
</table>`
          : "";
        const gate = pareto.killGate;
        const repeatsNote = Array.isArray(pareto.repeats) && pareto.repeats.length
          ? ` Pooled over ${fmtEvidenceInt(pareto.repeats.length)} dated paid repeats (${escapeHtml(pareto.repeats.map((r) => String(r.generatedAt ?? "").slice(0, 10)).join(", "))}) — ${fmtEvidenceInt(pareto.corpus?.tasks)}-task corpus × ${fmtEvidenceInt(pareto.repeats.length)} repeats = ${fmtEvidenceInt(pareto.arms?.[0]?.tasks)} task-runs per arm (not independent tasks).`
          : "";
        return `<section>
<h2 id="evidence-hybrid-pareto">Hybrid Pareto snapshot (HYB-0.2, ${escapeHtml(String(pareto.generatedAt).slice(0, 10))})</h2>
<p>Fixed ${fmtEvidenceInt(pareto.corpus?.tasks)}-task corpus (${escapeHtml(Array.isArray(pareto.corpus?.classes) ? pareto.corpus.classes.join(", ") : "—")}), generatedAt <code>${escapeHtml(pareto.generatedAt)}</code>.${repeatsNote} Source: <code>${escapeHtml(typeof pareto.source === "string" && pareto.source ? pareto.source : "docs/hybrid-0.2-snapshot.json")}</code> via <code>node scripts/hybrid-pareto-showcase.mjs</code>; every percentage carries its denominator.</p>
<table>
<thead><tr><th scope="col">Arm</th><th scope="col">Tasks</th><th scope="col">Accepted</th><th scope="col">First-pass</th><th scope="col">Avg full cost (accepted)</th><th scope="col">p50 to accepted</th><th scope="col">p95 to accepted</th><th scope="col">Attempts</th></tr></thead>
<tbody>
              ${armRows}
</tbody>
</table>
<p>Retention vs always-cloud: router <strong>${fmtParetoRate(retention.router)}</strong> over the cloud-accepted denominator ${fmtEvidenceInt(retention.cloudAccepted)}; always-local <strong>${fmtParetoRate(retention.alwaysLocal)}</strong>. Full-cost saving vs always-cloud: router ${savingText(saving.router)}; always-local ${savingText(saving.alwaysLocal)}.</p>
${repeatsHtml}
<h3>First-pass by task class</h3>
<table>
<thead><tr><th scope="col">Class</th><th scope="col">Arm</th><th scope="col">Tasks</th><th scope="col">Accepted</th><th scope="col">First-pass rate</th></tr></thead>
<tbody>
              ${classRows}
</tbody>
</table>
<p><strong>Kill-gate: ${gate.passed ? "PASSED" : "NOT PASSED"}</strong> — ${escapeHtml(gate.decision ?? "")}</p>
<ul>
<li>Criterion 1 (≥30% full-cost saving at ≥95% retention): <strong>${gate.criterion1Passed ? "demonstrated" : "not demonstrated"}</strong>.</li>
<li>Criterion 2 (a class with local first-pass ≥60% plus a full-cost win): <strong>${gate.criterion2Passed ? "demonstrated" : "not demonstrated"}</strong>.</li>
</ul>
<h3>Methodology</h3>
${methodologyHtml}
<p><small>Showcase artifact: <a href="${artifactLink("hybrid-pareto-0.2.json")}">reports/hybrid-pareto-0.2.json</a>. Re-running the snapshot is a bench re-measurement, not an edit of these numbers.</small></p>
</section>`;
      })()
    : "";

  const warningsHtml = warnings.length
    ? `<section><h2 id="evidence-warnings">Warnings from the artifact</h2><ul>${warnings
        .map((warning) => `<li>${escapeHtml(warning)}</li>`)
        .join("")}</ul></section>`
    : "";

  return `<main>
<h1>Evidence dashboard</h1>
<p>Every number on this page comes from a committed artifact under <code>reports/</code> and is rendered at docs-build time. If an artifact is missing or has no <code>generatedAt</code>, the build fails instead of publishing stale or invented figures. Rates with a zero denominator are shown as “no data”, never as 0%.</p>
<section>
<h2 id="evidence-artifacts">Artifacts</h2>
<ul>
<li><a href="${artifactLink("weekly-compounding.json")}">reports/weekly-compounding.json</a> — generatedAt <code>${escapeHtml(weekly.generatedAt)}</code>${weekly.baselineHead ? ` · baseline <code>${escapeHtml(weekly.baselineHead)}</code>` : ""}</li>
<li><a href="${artifactLink("wave3a-per-model-gates.json")}">reports/wave3a-per-model-gates.json</a> — generatedAt <code>${escapeHtml(perModel.generatedAt)}</code></li>
${pareto ? `<li><a href="${artifactLink("hybrid-pareto-0.2.json")}">reports/hybrid-pareto-0.2.json</a> — generatedAt <code>${escapeHtml(pareto.generatedAt)}</code></li>
` : ""}</ul>
${windowInfo && windowInfo.from && windowInfo.to ? `<p>Ledger window: <code>${escapeHtml(windowInfo.from)}</code> … <code>${escapeHtml(windowInfo.to)}</code> (${fmtEvidenceInt(windowInfo.runs)} runs, ${fmtEvidenceInt(windowInfo.gateOutcomes)} gate outcomes, ${fmtEvidenceInt(windowInfo.gateOutcomesWithUsage)} with token usage).</p>` : ""}
</section>
<section>
<h2 id="evidence-methodology">Methodology: saved / verification / net</h2>
<ul>
<li><strong>saved</strong> = tokens / 1000 × reference price from the artifact (${typeof report.referenceCostPer1kTokensUsd === "number" ? `$${report.referenceCostPer1kTokensUsd} per 1k tokens` : "reference price recorded in the artifact"}), counted only for runs that carry token usage and no recorded cost; the ledger joins runs and gate outcomes.</li>
<li><strong>verification</strong> = cost of unique gate/eval checks. In this window: ${fmtEvidenceInt(uniqueChecks)} unique checks (cache hits ${fmtEvidenceInt(totals.verificationCacheHits)}, misses ${fmtEvidenceInt(totals.verificationCacheMisses)}) costing ${fmtEvidenceUsd(verificationCost)}${costPerUniqueCheck !== null ? `, i.e. ${fmtEvidenceUsd(costPerUniqueCheck)} per unique check` : ""}. Repeated checks hit the cache and are not charged again.</li>
<li><strong>net</strong> = saved − total recorded cost − verification. The previous counter omitted verification and overstated the benefit; <code>netEconomyUsd</code> in the artifact already subtracts it. In this window: saved ${fmtEvidenceUsd(totals.savedUsd)} − spent ${fmtEvidenceUsd(totals.spentUsd)} − verification ${fmtEvidenceUsd(verificationCost)} = net ${fmtEvidenceUsd(totals.netEconomyUsd)}.</li>
</ul>
<p>Full methodology: <a href="${siteBase}en/savings.html">Savings &amp; methodology</a> · <a href="${repoBase}/blob/dev/docs/SAVINGS.md">docs/SAVINGS.md on GitHub</a>.</p>
</section>
<section>
<h2 id="evidence-weekly">Weekly series (with denominators)</h2>
<table>
<thead><tr><th scope="col">Week</th><th scope="col">Runs</th><th scope="col">First-pass rate</th><th scope="col">Signals / Gates</th><th scope="col">Saved</th><th scope="col">Verification</th><th scope="col">Net</th></tr></thead>
<tbody>
              ${weeklyRows}
              ${weeklyTotalsRow}
</tbody>
</table>
</section>
<section>
<h2 id="evidence-per-model">Per-model gates</h2>
<table>
<thead><tr><th scope="col">Model</th><th scope="col">Gates</th><th scope="col">Pass</th><th scope="col">Fail</th><th scope="col">Other</th><th scope="col">Pass rate (pass/gates)</th><th scope="col">Tokens</th><th scope="col">Cost</th></tr></thead>
<tbody>
              ${modelRows}
              ${modelTotalsRow}
</tbody>
</table>
</section>
${paretoHtml}
${warningsHtml}
<p><small>Generated by <code>npm run docs:build</code> from <code>reports/weekly-compounding.json</code> (<code>${escapeHtml(weekly.generatedAt)}</code>) and <code>reports/wave3a-per-model-gates.json</code> (<code>${escapeHtml(perModel.generatedAt)}</code>)${pareto ? ` and <code>reports/hybrid-pareto-0.2.json</code> (<code>${escapeHtml(pareto.generatedAt)}</code>)` : ""}. Regenerate the artifacts, then rebuild the site — this page never edits numbers by hand.</small></p>
</main>`;
}

/** Полная сборка: возвращает модель и записывает файлы в site/. */
export function buildSite({
  base = defaultBase,
  out = outDir,
  cname = process.env.SITE_CNAME || "",
  verifyDir = path.join(root, "deploy-verification"),
  reportsDir = path.join(root, "reports"),
  gscVerification = process.env.SITE_GSC_VERIFICATION || "",
  indexNowKey = process.env.SITE_INDEXNOW_KEY || "",
} = {}) {
  const siteBase = normalizeBase(base);
  const domain = normalizeCname(cname);
  const gscToken = normalizeGscVerification(gscVerification);
  const indexNow = normalizeIndexNowKey(indexNowKey);
  const verification = collectVerificationFiles(verifyDir);
  const sources = collectSources();
  const groups = groupSources(sources);
  const brokenLinks = [];
  const assets = new Map();
  const pages = [];

  const readmeMeta = {
    en: {
      title: "Agent Steward — Documentation",
      description:
        "Local-first agent orchestration framework and OpenCode scheduler: cron, one-shot, DAG, matrix builds and quality gates. MIT, no telemetry.",
    },
    ru: {
      title: "Agent Steward — Документация",
      description:
        "Локальный фреймворк оркестрации агентов и планировщик OpenCode: cron, DAG, matrix-сборки и quality gates. MIT, без телеметрии.",
    },
    zh: {
      title: "Agent Steward — 文档",
      description:
        "本地优先的智能体编排框架与 OpenCode 调度器：cron、DAG、matrix 构建和质量门槛。MIT 许可，无遥测。",
    },
  };
  for (const group of groups.values()) {
    for (const locale of locales) {
      const source = group.pages.get(locale);
      if (!source) continue;
      const overrides =
        group.key === "README" ? { ...readmeMeta[locale], gscVerification: gscToken } : { gscVerification: gscToken };
      pages.push(buildPage(group, locale, source, groups, siteBase, brokenLinks, assets, overrides));
    }
  }

  const readme = sources.find((source) => source.key === "README" && source.locale === "en");
  const installSection = readme ? extractSection(readme.text, "One command (recommended)") : "";
  const version = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8")).version;
  if (installSection) {
    const installUrl = `${siteBase}en/install.html`;
    const installGroup = { key: "install", slug: "install", pages: new Map([["en", readme]]) };
    pages.push(
      buildPage(installGroup, "en", readme, groups, siteBase, brokenLinks, assets, {
        title: "One-command install | Agent Steward",
        description: "Install agent-steward with a single npx command, verify with --dry-run, and read the exit codes.",
        body: installSection,
        gscVerification: gscToken,
        jsonLd: {
          "@context": "https://schema.org",
          "@type": "SoftwareApplication",
          name: "agent-steward",
          applicationCategory: "DeveloperApplication",
          operatingSystem: "Windows, macOS, Linux",
          softwareVersion: version,
          url: siteBase,
          installUrl: "https://www.npmjs.com/package/agent-steward",
          offers: { "@type": "Offer", price: "0", priceCurrency: "USD" },
          license: "https://opensource.org/licenses/MIT",
        },
      }),
    );
  }

  // ST-122.2: evidence-дашборд из артефактов reports/ (en-only, как install.html).
  const evidence = loadEvidenceArtifacts(reportsDir);
  const evidenceUrl = `${siteBase}en/evidence.html`;
  const evidenceTitle = "Evidence dashboard | Agent Steward";
  const evidenceDescription =
    "Weekly compounding and per-model gate evidence rendered from committed reports/ artifacts: saved, verification cost and net economy with denominators, linked to generatedAt.";
  pages.push({
    locale: "en",
    url: evidenceUrl,
    title: evidenceTitle,
    description: evidenceDescription,
    alternates: [{ locale: "en", url: evidenceUrl }],
    html: renderHtml({
      locale: "en",
      title: evidenceTitle,
      description: evidenceDescription,
      url: evidenceUrl,
      alternates: [{ locale: "en", url: evidenceUrl }],
      imageUrl: `${siteBase}assets/social-preview.png`,
      body: `<nav class="langs"><a href="${siteBase}en/index.html">English documentation</a></nav>\n${buildEvidenceBody({
        weekly: evidence.weekly,
        perModel: evidence.perModel,
        pareto: evidence.pareto,
        base: siteBase,
      })}`,
      jsonLd: {
        "@context": "https://schema.org",
        "@type": "Dataset",
        name: "Agent Steward evidence dashboard",
        description: evidenceDescription,
        url: evidenceUrl,
        isBasedOn: [
          { "@type": "CreativeWork", name: "reports/weekly-compounding.json", url: "https://github.com/DeadSno/agent-steward/blob/dev/reports/weekly-compounding.json" },
          { "@type": "CreativeWork", name: "reports/wave3a-per-model-gates.json", url: "https://github.com/DeadSno/agent-steward/blob/dev/reports/wave3a-per-model-gates.json" },
        ],
      },
      base: siteBase,
      gscVerification: gscToken,
    }),
  });

  const landingUrl = siteBase;
  const landingHtml = renderHtml({
    locale: "en",
    title: "Agent Steward — local-first agent orchestration",
    description: "Cron, one-shot, DAG, matrix builds and quality gates for OpenCode. MIT licensed, no telemetry, works offline.",
    url: landingUrl,
    alternates: locales
      .map((locale) => ({ locale, url: `${siteBase}${locale}/index.html` }))
      .filter((alt) => groups.get("README")?.pages.has(alt.locale)),
    imageUrl: `${siteBase}assets/social-preview.png`,
    body: `<main><h1>Agent Steward</h1><p>Local-first agent orchestration framework and OpenCode scheduler.</p><p><a href="${siteBase}en/index.html">Read the English documentation</a> · <a href="${siteBase}en/install.html">One-command install</a> · <a href="${siteBase}en/evidence.html">Evidence dashboard</a></p></main>`,
    jsonLd: {
      "@context": "https://schema.org",
      "@type": "SoftwareSourceCode",
      name: "agent-steward",
      codeRepository: "https://github.com/DeadSno/agent-steward",
      programmingLanguage: "TypeScript",
      license: "https://opensource.org/licenses/MIT",
      version: version,
      url: landingUrl,
    },
    base: siteBase,
    gscVerification: gscToken,
  });
  pages.unshift({ locale: "en", url: landingUrl, title: "Agent Steward", description: "", alternates: [], html: landingHtml });

  if (brokenLinks.length) {
    const details = brokenLinks.map((link) => `${link.source} → ${link.href}`).join("\n  ");
    throw new Error(`Найдены битые локальные ссылки (${brokenLinks.length}):\n  ${details}`);
  }

  if (out) {
    fs.rmSync(out, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    fs.mkdirSync(out, { recursive: true });
    for (const page of pages) {
      const relative = page.url.startsWith(siteBase) ? page.url.slice(siteBase.length) : "index.html";
      const target = path.join(out, relative === "" ? "index.html" : relative);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, page.html, "utf8");
    }
    fs.writeFileSync(path.join(out, "sitemap.xml"), renderSitemap(pages), "utf8");
    fs.writeFileSync(path.join(out, "robots.txt"), renderRobots(siteBase), "utf8");
    fs.writeFileSync(path.join(out, "llms.txt"), renderLlms(pages, siteBase), "utf8");
    fs.mkdirSync(path.join(out, "assets"), { recursive: true });
    for (const [name, sourcePath] of assets) fs.copyFileSync(sourcePath, path.join(out, "assets", name));
    const preview = path.join(docsDir, "social-preview.png");
    if (fs.existsSync(preview)) fs.copyFileSync(preview, path.join(out, "assets", "social-preview.png"));
    if (domain) fs.writeFileSync(path.join(out, "CNAME"), `${domain}\n`, "utf8");
    // ST-69.7: IndexNow key file в корне сайта (<key>.txt — протокол IndexNow).
    if (indexNow) fs.writeFileSync(path.join(out, `${indexNow}.txt`), `${indexNow}\n`, "utf8");
    for (const file of verification) fs.copyFileSync(file.abs, path.join(out, file.name));
  }

  return {
    base: siteBase,
    sources,
    groups,
    pages,
    brokenLinks,
    assets,
    cname: domain,
    verificationFiles: verification.map((file) => file.name),
    gscVerificationConfigured: Boolean(gscToken),
    indexNowKeyFile: indexNow ? `${indexNow}.txt` : "",
    evidenceArtifacts: EVIDENCE_ARTIFACTS,
  };
}

/* ------------------------------------------------------------------------- *
 * QW-6 (AU-1.1): релизная автоматизация — честные pure/injectable хелперы.
 * Публикации, git-теги и внешние API не вызываются без явной зависимости;
 * owner=maintainer остаётся за человеком.
 * ------------------------------------------------------------------------- */

export function prepRelease(options = {}) {
  const version = String(options.version ?? "").trim();
  const tag = version ? `v${version.replace(/^v/i, "")}` : "";
  const semverOk = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version.replace(/^v/i, ""));
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  let changelogOk = false;
  let changelog = "";
  try {
    changelog =
      typeof options.readText === "function"
        ? String(options.readText("CHANGELOG.md") ?? "")
        : fs.readFileSync(path.join(process.cwd(), "CHANGELOG.md"), "utf8");
    changelogOk = Boolean(version) && changelog.includes(version.replace(/^v/i, ""));
  } catch {
    changelogOk = false;
  }
  const checks = [
    { id: "semver", ok: semverOk, detail: semverOk ? version : "нужен semver X.Y.Z" },
    { id: "changelog", ok: changelogOk, detail: changelogOk ? "запись версии найдена" : "версия не найдена в CHANGELOG.md" },
  ];
  return {
    version,
    tag,
    date,
    ready: checks.every((check) => check.ok),
    checks,
    nextSteps: [
      `git tag ${tag || "vX.Y.Z"}`,
      "git push origin " + (tag || "vX.Y.Z"),
      "release.yml публикует npm + MCP Registry (OIDC/provenance); локальный npm publish не запускается",
    ],
    manual: true,
    owner: "maintainer",
  };
}

export function generatePostDraft(options = {}) {
  const version = String(options.version ?? "").trim() || "0.0.0";
  const date = options.date ?? new Date().toISOString().slice(0, 10);
  const highlights = (Array.isArray(options.highlights) ? options.highlights : [])
    .map((item) => String(item ?? "").trim())
    .filter(Boolean);
  const lines = highlights.length ? highlights.map((item) => `- ${item}`) : ["- см. CHANGELOG.md"];
  const body = `agent-steward ${version} (${date})\n\n${lines.join("\n")}\n\nЛокальный планировщик / оркестратор для OpenCode: cron, DAG, quality gates, дашборд, MCP.`;
  const platforms = Array.isArray(options.platforms) && options.platforms.length
    ? options.platforms.map((item) => String(item))
    : ["x", "telegram", "linkedin"];
  return {
    version,
    date,
    body,
    platforms,
    drafts: Object.fromEntries(
      platforms.map((platform) => [
        platform,
        platform === "x" ? `${version}: ${highlights[0] ?? "релиз"} ${date}`.slice(0, 280) : body,
      ]),
    ),
    manual: true,
    owner: "maintainer",
  };
}

export async function submitToListing(options = {}) {
  const listing = String(options.listing ?? "").trim();
  const channel = String(options.channel ?? "manual").trim();
  const owner = "maintainer";
  if (!listing) {
    return { submitted: false, manual: true, owner, channel, reason: "listing не указан" };
  }
  if (typeof options.transport !== "function") {
    return {
      submitted: false,
      manual: true,
      owner,
      channel,
      listing,
      reason: "внешний транспорт не передан: отправка остаётся ручной (owner=maintainer)",
    };
  }
  const response = await options.transport({ listing, channel, payload: options.payload ?? null });
  return { submitted: response?.ok === true, manual: false, owner, channel, listing, response };
}

export async function checkDNSAndIndexing(options = {}) {
  const domain = String(options.domain ?? "").trim().replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  const alerts = [];
  const checks = [];
  const record = (id, ok, skipped, detail) => {
    checks.push({ id, ok, skipped, detail });
    if (!skipped && !ok) alerts.push(`${id}: ${detail}`);
  };
  if (!domain) {
    record("domain", false, false, "домен не указан");
  }
  const dnsLookup = options.dnsLookup ?? options.resolveDns;
  if (typeof dnsLookup === "function" && domain) {
    try {
      const result = await dnsLookup(domain);
      const addresses = Array.isArray(result) ? result : result?.addresses ?? [];
      record("dns", addresses.length > 0, false, addresses.length ? `адресов: ${addresses.length}` : "DNS не вернул адресов");
    } catch (error) {
      record("dns", false, false, error instanceof Error ? error.message : String(error));
    }
  } else {
    record("dns", false, true, "dnsLookup не передан");
  }
  const gsc = options.searchConsole ?? options.gsc;
  if (typeof gsc === "function" && domain) {
    try {
      const result = await gsc({ domain, url: options.url ?? `https://${domain}/` });
      const ok = result === true || result?.ok === true;
      record("gsc", ok, false, ok ? "Search Console подтверждён" : result?.detail ?? "Search Console не подтверждён");
    } catch (error) {
      record("gsc", false, false, error instanceof Error ? error.message : String(error));
    }
  } else {
    record("gsc", false, true, "searchConsole не передан: проверка вручную");
  }
  const indexNow = options.indexNow ?? options.requestIndexing;
  if (typeof indexNow === "function" && domain) {
    try {
      const result = await indexNow({ domain, url: options.url ?? `https://${domain}/`, key: options.indexNowKey ?? null });
      const ok = result === true || result?.ok === true;
      record("indexnow", ok, false, ok ? "IndexNow принят" : result?.detail ?? "IndexNow не подтверждён");
    } catch (error) {
      record("indexnow", false, false, error instanceof Error ? error.message : String(error));
    }
  } else {
    record("indexnow", false, true, "indexNow не передан: отправка вручную");
  }
  const failed = checks.filter((check) => !check.skipped && !check.ok).length;
  const skipped = checks.filter((check) => check.skipped).length;
  return { domain, ok: failed === 0, checks, alerts, skipped, manual: skipped > 0, owner: "maintainer" };
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === url.fileURLToPath(import.meta.url);
if (invokedDirectly) {
  const model = buildSite({
    base: process.env.SITE_BASE || defaultBase,
    cname: process.env.SITE_CNAME || "",
  });
  console.log(
    `ST-69: собрано ${model.pages.length} HTML-страниц, ${model.sources.length} md-источников, ` +
      `${model.assets.size} ассетов; sitemap.xml / robots.txt / llms.txt → ${path.join(root, "site")}` +
      (model.cname ? `; CNAME: ${model.cname}` : "") +
      (model.gscVerificationConfigured ? "; GSC meta verification: настроена" : "") +
      (model.indexNowKeyFile ? "; IndexNow key file: записан в корень site/" : "") +
      (model.verificationFiles.length ? `; файлы подтверждения: ${model.verificationFiles.join(", ")}` : ""),
  );
}
