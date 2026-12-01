# Site deployment: GitHub Pages and custom domain

The documentation site is generated offline by `npm run docs:build` into `site/`.
`site/` is build output and is never committed. Deployment is handled by
`.github/workflows/pages.yml` through the official GitHub Pages artifact flow,
because Pages' "Deploy from a branch" mode only supports `/` and `/docs`, not
the generated `site/` directory.

## ST-69.6 — enable GitHub Pages

1. Push this repository and confirm `.github/workflows/pages.yml` is present on `dev`.
2. In the repository open **Settings → Pages → Build and deployment** and set
   **Source: GitHub Actions**. This is a repository-side action; it cannot be
   performed by an agent. Do not select "Deploy from a branch" with `main` +
   `/docs`: that mode cannot serve the generated site.
3. Trigger the workflow with `workflow_dispatch` or by pushing to `dev`. The
   `build` job runs `npm ci` and `npm run docs:build`, then uploads `site/` with
   `actions/upload-pages-artifact`; the `deploy` job publishes it with
   `actions/deploy-pages`. A push to `dev` deploys a preview at the same URL.
4. The `verify` job then requests `/`, `sitemap.xml`, `robots.txt` and `llms.txt`
   from the deployed URL with retries. Set the repository variable
   `SITE_SMOKE=false` only if you need to skip this check.
5. Check `https://deadsno.github.io/agent-steward/` and the localized entry
   pages (`/en/index.html`, `/ru/index.html`, `/zh/index.html`).

## Repository variables

Set these in **Settings → Secrets and variables → Actions → Variables**. All
are optional; empty values keep the defaults.

| Variable | Purpose | Example |
| --- | --- | --- |
| `SITE_BASE` | Canonical base URL used for canonical, Open Graph and sitemap | `https://docs.example.com/` |
| `SITE_CNAME` | Domain written to `site/CNAME` for GitHub Pages custom domains | `docs.example.com` |
| `SITE_URL` | Base URL for the post-deploy smoke check | `https://docs.example.com/` |
| `SITE_SMOKE` | Set to `false` to disable the smoke check | `true` |

`SITE_BASE` must be an absolute `http(s)` URL; the generator appends a trailing
slash when needed and fails the build on an invalid value. `SITE_CNAME` must be
a bare hostname without scheme or path.

## ST-69.7 — custom domain and search consoles

The domain itself and console accounts require a human with access to DNS and
the search services; everything agent-side is prepared as follows.

1. **DNS.** For a subdomain add a `CNAME` record pointing to
   `<owner>.github.io`. For an apex domain add `A` records to
   `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`.
2. Set `SITE_CNAME` to that hostname and `SITE_BASE` to its `https://` URL, then
   rerun the workflow. The generator writes `site/CNAME`, and every canonical,
   `og:url` and sitemap entry switches to the new base in the same build.
3. In **Settings → Pages → Custom domain** enter the same hostname and enable
   **Enforce HTTPS**. Wait for DNS propagation before requesting certificates.
4. **Verification files.** Put the files issued by Google Search Console,
   Yandex Webmaster and your IndexNow key into `deploy-verification/` in the
   repository root. The directory is gitignored; the generator copies every
   safe filename into the root of `site/`, next to `robots.txt`. Do not commit
   verification tokens. Names may contain only letters, digits, dot, dash and
   underscore.
5. **Google Search Console.** Add the property, verify it with the HTML file
   from step 4, submit `sitemap.xml` under **Sitemaps**, and use **URL
   Inspection → Request indexing** for the landing page and install page.
6. **Yandex Webmaster.** Add the site, verify with the HTML file, submit the
   same `sitemap.xml`, and request reindexing from the indexing diagnostics.
7. **IndexNow.** Host the key file from step 4 and submit changed URLs to the
   IndexNow endpoint. Repeat after a custom-domain switch, because the URLs
   change with `SITE_BASE`.
8. Confirm that every page has a single canonical on the new domain and that
   `hreflang` alternates still point to the translated pages.

## Local checks before publishing

```sh
npm run build
node test-docs.mjs        # includes site/SEO gates and workflow gates
node test-workflows.mjs
npm run docs:build        # emits site/ and validates local Markdown links
```

With a custom domain, also verify the generated artifacts directly:

```sh
SITE_BASE=https://docs.example.com/ SITE_CNAME=docs.example.com npm run docs:build
grep -R "docs.example.com" site/index.html site/sitemap.xml | head
cat site/CNAME
```
