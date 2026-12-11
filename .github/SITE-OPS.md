# SITE-OPS — runbook документации на GitHub Pages (ST-69.7)

Подготовка домена, верификации и сабмита. Всё, что требует внешних сервисов
(DNS, Google Search Console, IndexNow, Яндекс.Вебмастер), выполняется **вручную
мейнтейнером** — значения переменных никогда не коммитятся в git. Файл не собирается
в сайт (`docs/*.md` собираются, `.github/*.md` — нет), поэтому здесь можно держать
операционные детали.

## Что уже делает сборка (`scripts/build-site.mjs` + `.github/workflows/pages.yml`)

| Артефакт | Как получается |
|---|---|
| `site/CNAME` | переменная `SITE_CNAME`, нормализация `normalizeCname`: нижний регистр, хвостовой точки нет, только ASCII-хостнейм `a-z0-9.-` (IDN — только в punycode `xn--…`), без схемы и пути, иначе сборка падает |
| Canonical / sitemap / robots | переменная `SITE_BASE` (нормализация `normalizeBase`: только http(s), без query/fragment); `llms.txt` и `sitemap.xml` генерируются всегда |
| Мета-описания, Open Graph, hreflang, JSON-LD | в шаблоне каждой страницы |
| GSC meta verification | переменная `SITE_GSC_VERIFICATION` → `<meta name="google-site-verification">` на всех страницах; пусто = тега нет |
| IndexNow key file | переменная `SITE_INDEXNOW_KEY` (hex 8–128, нормализуется в нижний регистр) → файл `<key>.txt` в корне `site/` |
| Файлы подтверждения из корня | каталог `deploy-verification/` (в `.gitignore`) копируется в корень `site/` как есть |
| Smoke после деплоя | workflow `verify` дёргает `/`, `sitemap.xml`, `robots.txt`, `llms.txt`, `en/evidence.html`; отключается `SITE_SMOKE=false` |

## Ручная последовательность мейнтейнера

1. **DNS.** Для поддомена (например `docs.example.com`) создать CNAME-запись на
   `deadsno.github.io`. Для корневого домена — A/AAAA-записи на IP GitHub Pages
   (см. актуальные адреса в документации GitHub).
2. **GitHub Pages.** Settings → Pages → Source: **GitHub Actions**; Custom domain —
   тот же хост, **Enforce HTTPS** включён после выдачи сертификата.
3. **Переменные репозитория** (Settings → Secrets and variables → Actions → Variables):
   `SITE_BASE` (например `https://docs.example.com/`), `SITE_CNAME`
   (`docs.example.com`), `SITE_URL` (опционально), `SITE_GSC_VERIFICATION`,
   `SITE_INDEXNOW_KEY` (сгенерировать случайно, 32 hex-символа достаточно;
   сам ключ не секрет, секрет — только дисциплина не коммитить значения переменных).
4. **Push в `dev`** (или `workflow_dispatch` Pages) и проверка шага `verify` в Actions:
   smoke должен пройти для `/`, `sitemap.xml`, `robots.txt`, `llms.txt`, `en/evidence.html`.
5. **Google Search Console.** Добавить ресурс-домен/URL-префикс; подтвердить доступность
   (любой способ: meta-токен из шага 3, файл из `deploy-verification/` или DNS-TXT).
   Затем: Sitemaps → отправить `sitemap.xml`; URL Inspection для `/` и `en/evidence.html`.
6. **IndexNow.** После деплоя пинг через эндпоинт (ключ должен совпадать с именем файла
   `<key>.txt` в корне сайта):
   `https://www.indexnow.org/api/indexnow?url=<URL-страницы>&key=<SITE_INDEXNOW_KEY>`
   Либо POST на `https://api.indexnow.org/indexnow` с телом
   `{"host":"<хост>","key":"<ключ>","urlList":["<URL>"]}`. Bing подхватывает IndexNow автоматически.
7. **Яндекс.Вебмастер / Bing Webmaster** (опционально): добавить сайт, подтвердить
   доступность (мета-тег/файл/DNS), отправить `sitemap.xml`.

## Фактические шаги и проверки (после ручной последовательности выше)

Конкретные проверки по каждому внешнему шагу; журналы и значения переменных не коммитятся.

### DNS и сертификат

```powershell
# Windows: CNAME поддомена должен указывать на deadsno.github.io
Resolve-DnsName docs.example.com -Type CNAME
# (альтернатива на любой ОС)   dig +short CNAME docs.example.com
```

- GitHub Pages (Settings → Pages): Custom domain = тот же хост, что в `SITE_CNAME`;
  DNS-проверка зелёная, сертификат выдан, **Enforce HTTPS** включён. Пока сертификат
  не выдан, HTTPS-запросы будут падать — это ожидание, а не поломка: подождать и повторить.

### GSC (Google Search Console)

1. Добавить ресурс (домен или URL-префикс) для хоста из `SITE_CNAME`.
2. Подтвердить владение одним способом: meta-токен `SITE_GSC_VERIFICATION` (уже
   встраивается сборкой во все страницы), HTML-файл из `deploy-verification/` или
   DNS-TXT. Предпочтительно DNS-TXT: не зависит от пересборки сайта.
3. Sitemaps → отправить `sitemap.xml`; URL Inspection для `/` и `en/evidence.html`
   → Request indexing.
4. Проверка: GSC показывает статус Submitted/Success по sitemap, а страницы
   `/` и `en/evidence.html` индексируются без ошибок покрытия.

### IndexNow (Bing подхватывает автоматически)

Ключ из `SITE_INDEXNOW_KEY` должен совпадать с именем файла `<key>.txt` в корне сайта
(нижний регистр — сборка нормализует; ключ из 8–128 hex-символов).

```bash
# GET-пинг одной страницы
curl -s "https://www.indexnow.org/api/indexnow?url=https://docs.example.com/en/evidence.html&key=$KEY"
# POST-пинг списка URL
curl -s -X POST "https://api.indexnow.org/indexnow" -H "Content-Type: application/json" \
  -d "{\"host\":\"docs.example.com\",\"key\":\"$KEY\",\"urlList\":[\"https://docs.example.com/\",\"https://docs.example.com/en/evidence.html\"]}"
```

Проверка: ответы `200` (GET) / `202` или `200` (POST); файл `https://<хост>/<key>.txt`
отдаёт сам ключ одной строкой. Ошибки `400/403` почти всегда означают несовпадение
хоста/ключа или отсутствующий key-файл.

### Post-deploy проверки живого сайта

```bash
for p in "" sitemap.xml robots.txt llms.txt en/evidence.html; do
  curl -fsSL "https://docs.example.com/$p" > /dev/null && echo "OK /$p" || echo "FAIL /$p"
done
curl -fsSL "https://docs.example.com/<key>.txt"   # IndexNow key file
```

Workflow `verify` в `pages.yml` делает первые пять проверок автоматически
(отключается `SITE_SMOKE=false`); key-файл проверяйте вручную по команде выше.

| Симптом | Вероятная причина | Что проверить |
|---|---|---|
| Сборка падает на нормализации CNAME/Base | Схема/путь в `SITE_CNAME`, пробелы, не-punycode IDN (нужен `xn--…`) | Значения переменных; см. таблицу сборки выше |
| `404` на custom domain после деплоя | DNS не распространился или домен не прикреплён в Settings → Pages | `Resolve-DnsName`/`dig`, поле Custom domain |
| HTTPS-ошибки сразу после привязки | Сертификат GitHub Pages ещё не выдан | Подождать, Enforce HTTPS включать после выдачи |
| GSC не видит meta-тег | Пустой `SITE_GSC_VERIFICATION` или деплой до установки переменной | Переменная → повторный деплой → `curl` главной страницы |
| IndexNow `403` | Ключ в запросе ≠ имени key-файла (регистр!) | Нижний регистр, файл в корне `site/` |

## Проверка сборки локально перед сабмитом

```powershell
$env:SITE_GSC_VERIFICATION = '<token>'
$env:SITE_INDEXNOW_KEY = '<32 hex>'
npm run docs:build
Select-String -Path site\en\index.html -Pattern 'google-site-verification'
Get-Content site\<key>.txt          # имя файла = значение ключа в нижнем регистре
node test/unit/test-docs.mjs        # doc-gate, включая ST-69.7/ST-122.2
```

Примечание: evidence-страница (`en/evidence.html`) при отсутствии артефактов
`reports/*.json` валит сборку намеренно (ST-122.2) — для превью без `reports/`
нужны настоящие артефакты, а не заглушки.
