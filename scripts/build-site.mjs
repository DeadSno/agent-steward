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
    }),
  };
}

export function renderHtml({ locale, title, description, url, alternates, imageUrl, body, jsonLd, base }) {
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
    .filter((page) => /\/index\.html$/.test(page.url) || /\/install\.html$/.test(page.url))
    .map((page) => {
      const locale = locales.find((candidate) => page.url.includes(`/${candidate}/`)) ?? "en";
      const llmsLabels = { en: "English documentation", ru: "Russian documentation", zh: "Chinese documentation" };
      const label = page.url.includes("/install.html") ? "One-command install" : llmsLabels[locale];
      return `- [${label}](${page.url})`;
    });
  return `# Agent Steward

> Local-first agent orchestration framework and OpenCode scheduler: cron, one-shot, DAG, matrix builds and quality gates. MIT, no telemetry.

${links.join("\n")}

Source: https://github.com/DeadSno/agent-steward
Base URL: ${base}
`;
}

/** Полная сборка: возвращает модель и записывает файлы в site/. */
export function buildSite({
  base = defaultBase,
  out = outDir,
  cname = process.env.SITE_CNAME || "",
  verifyDir = path.join(root, "deploy-verification"),
} = {}) {
  const siteBase = normalizeBase(base);
  const domain = normalizeCname(cname);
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
      const overrides = group.key === "README" ? readmeMeta[locale] : {};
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
    body: `<main><h1>Agent Steward</h1><p>Local-first agent orchestration framework and OpenCode scheduler.</p><p><a href="${siteBase}en/index.html">Read the English documentation</a> · <a href="${siteBase}en/install.html">One-command install</a></p></main>`,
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
  };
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
      (model.verificationFiles.length ? `; файлы подтверждения: ${model.verificationFiles.join(", ")}` : ""),
  );
}
