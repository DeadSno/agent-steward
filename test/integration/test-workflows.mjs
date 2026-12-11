import fs from "node:fs";
import path from "node:path";
import { parse } from "yaml";
import { decidePrePushGate, runPrePushGate } from "../../scripts/prepush-gate.mjs";

const workflowsDir = path.join(process.cwd(), ".github", "workflows");
if (!fs.existsSync(workflowsDir)) {
  console.error("FAIL .github/workflows не найден");
  process.exit(1);
}

const files = fs
  .readdirSync(workflowsDir)
  .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"));

let checks = 0;
let failed = 0;

function check(ok, label) {
  checks += 1;
  if (ok) {
    console.log(`OK   ${label}`);
  } else {
    failed += 1;
    console.error(`FAIL ${label}`);
  }
}

if (files.length === 0) {
  console.error("FAIL в .github/workflows нет YAML-файлов");
  process.exit(1);
}

for (const file of files) {
  const fullPath = path.join(workflowsDir, file);
  let doc;
  try {
    doc = parse(fs.readFileSync(fullPath, "utf8"));
    check(true, `${file}: YAML разбирается`);
  } catch (err) {
    check(false, `${file}: YAML не разбирается: ${err.message}`);
    continue;
  }

  check(
    doc && typeof doc === "object" && typeof doc.name === "string" && doc.name.length > 0,
    `${file}: есть name`,
  );
  check(
    doc && typeof doc === "object" && doc.on !== undefined,
    `${file}: есть триггер on`,
  );

  const jobs = doc && typeof doc === "object" ? doc.jobs : undefined;
  check(
    jobs && typeof jobs === "object" && Object.keys(jobs).length > 0,
    `${file}: есть jobs`,
  );
  if (!jobs || typeof jobs !== "object") continue;

  for (const [jobId, job] of Object.entries(jobs)) {
    check(
      job && typeof job === "object" && job["runs-on"] !== undefined,
      `${file}: job "${jobId}" имеет runs-on`,
    );
    check(
      job && typeof job === "object" && Array.isArray(job.steps) && job.steps.length > 0,
      `${file}: job "${jobId}" имеет steps`,
    );
    if (!job || typeof job !== "object" || !Array.isArray(job.steps)) continue;

    job.steps.forEach((step, index) => {
      const label = `${file}: job "${jobId}" шаг ${index + 1}`;
      const hasRun = step && typeof step === "object" && typeof step.run === "string";
      const hasUses = step && typeof step === "object" && typeof step.uses === "string";
      check(hasRun || hasUses, `${label} содержит run или uses`);
      if (hasRun) {
        check(step.run.trim().length > 0, `${label} run не пустой`);
      }
    });
  }
}

// B16: политика релиза. Проверки структурные — YAML уже разобран выше, поэтому
// регрессия в release.yml падает здесь, а не на реальном `npm publish`.
const releaseName = files.find((name) => name === "release.yml" || name === "release.yaml");
check(Boolean(releaseName), "release: файл .github/workflows/release.yml существует");
if (releaseName) {
  const releaseDoc = parse(fs.readFileSync(path.join(workflowsDir, releaseName), "utf8"));
  const releaseJobs = releaseDoc.jobs ?? {};
  const jobIf = (job) => String(job?.if ?? "");
  const runsOf = (job) =>
    (Array.isArray(job?.steps) ? job.steps : []).filter((step) => typeof step?.run === "string");
  const realPublish = (step) => /\bnpm publish\b/.test(step.run) && !/--dry-run/.test(step.run);
  const publishJob = releaseJobs.publish;
  const dryRunJob = releaseJobs["dry-run"] ?? releaseJobs.dry_run;

  check(
    !releaseDoc.permissions ||
      !Object.values(releaseDoc.permissions).some((level) => level === "write"),
    "release: workflow-level permissions без write",
  );
  check(
    publishJob?.permissions?.["id-token"] === "write" &&
      publishJob?.permissions?.contents === "write",
    "release: publish-job получает id-token: write и contents: write",
  );
  const mcpJob = releaseJobs["publish-mcp"];
  check(
    Object.entries(releaseJobs).every(
      ([id, job]) =>
        id === "publish" || id === "publish-mcp" || job?.permissions?.["id-token"] !== "write",
    ),
    "release: id-token: write только у publish-job и publish-mcp",
  );
  check(
    jobIf(publishJob).includes("github.event_name == 'push'") &&
      jobIf(publishJob).includes("startsWith(github.ref, 'refs/tags/v')"),
    "release: publish-job только для push по тегу v*",
  );
  check(
    runsOf(publishJob).filter(realPublish).length === 1,
    "release: ровно один реальный npm publish — в publish-job",
  );
  check(Boolean(dryRunJob), "release: есть dry-run job для workflow_dispatch");
  if (dryRunJob) {
    check(
      jobIf(dryRunJob).includes("github.event_name == 'workflow_dispatch'"),
      "release: dry-run запускается только вручную",
    );
    check(
      dryRunJob?.permissions?.["id-token"] !== "write",
      "release: dry-run без id-token: write",
    );
    check(
      runsOf(dryRunJob).some((step) => /npm pack --dry-run/.test(step.run)),
      "release: dry-run проверяет упаковку через npm pack --dry-run",
    );
    check(
      runsOf(dryRunJob).every((step) => !/\bnpm publish\b/.test(step.run)),
      "release: dry-run не вызывает npm publish (не трогает реестр)",
    );
  }
  // MCP Registry: публикация только после npm publish, с OIDC и закреплённой
  // версией mcp-publisher. Регрессии ловятся здесь, а не на реальном теге.
  check(Boolean(mcpJob), "release: есть publish-mcp job для MCP Registry");
  if (mcpJob) {
    const mcpRuns = runsOf(mcpJob);
    check(
      mcpJob.needs === "publish",
      "release: publish-mcp ждёт завершения publish",
    );
    check(
      jobIf(mcpJob).includes("github.event_name == 'push'") &&
        jobIf(mcpJob).includes("startsWith(github.ref, 'refs/tags/v')"),
      "release: publish-mcp только для push по тегу v*",
    );
    check(
      mcpJob?.permissions?.["id-token"] === "write" &&
        mcpJob?.permissions?.contents === "read",
      "release: publish-mcp получает id-token: write и contents: read",
    );
    check(
      /MCP_PUBLISHER_VERSION"?:\s*"v?\d+\.\d+\.\d+/.test(
        JSON.stringify(mcpJob.env ?? {}),
      ) &&
        mcpRuns.some((step) => /mcp-publisher_linux_amd64\.tar\.gz/.test(step.run)) &&
        mcpRuns.some((step) => /login github-oidc/.test(step.run)) &&
        mcpRuns.some((step) => /\.\/mcp-publisher publish/.test(step.run)),
      "release: publish-mcp использует закреплённый mcp-publisher и OIDC",
    );
    check(
      mcpRuns.every((step) => !/\bnpm publish\b/.test(step.run)),
      "release: publish-mcp не вызывает npm publish",
    );
    check(
      mcpRuns.some(
        (step) =>
          /registry\.npmjs\.org\/agent-steward\//.test(step.run) &&
          /seq 1 60/.test(step.run),
      ) && mcpRuns.every((step) => !/npm view/.test(step.run)),
      "release: publish-mcp ждёт npm через прямой registry endpoint, не npm view",
    );
  }
  const guardStep = runsOf(releaseJobs.verify).find((step) =>
    /version/i.test(String(step.name ?? "")),
  );
  check(
    Boolean(guardStep) &&
      /package\.json/.test(guardStep.run) &&
      /GITHUB_REF_NAME/.test(guardStep.run),
    "release: guard сверяет version из package.json с тегом",
  );
}

// X-4.2: auto-merge для minor/patch Dependabot PR. Проверяем и workflow, и
// конфигурацию Dependabot: в dependabot.yml нет нативного ключа auto-merge,
// поэтому поведение задаётся workflow и настройкой репозитория.
const autoMergeFile = files.find(
  (name) => name === "dependabot-automerge.yml" || name === "dependabot-automerge.yaml",
);
check(Boolean(autoMergeFile), "X-4.2: есть workflow dependabot-automerge.yml");
if (autoMergeFile) {
  const doc = parse(fs.readFileSync(path.join(workflowsDir, autoMergeFile), "utf8"));
  const trigger = doc?.on?.pull_request_target;
  check(
    Boolean(trigger) &&
      ["opened", "reopened", "synchronize", "labeled"].every((type) =>
        (Array.isArray(trigger.types) ? trigger.types : []).includes(type),
      ),
    "X-4.2: workflow реагирует на PR dependabot (opened/reopened/synchronize/labeled)",
  );
  const job = doc?.jobs?.["auto-merge"];
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  const runOf = (step) => String(step?.run ?? "");
  check(
    /dependabot\[bot\]/.test(String(job?.if ?? "")) &&
      /github\.repository/.test(String(job?.if ?? "")),
    "X-4.2: job ограничен PR от dependabot[bot] в этом репозитории",
  );
  check(
    job?.permissions?.contents === "write" && job?.permissions?.["pull-requests"] === "write",
    "X-4.2: job получает contents/pull-requests write",
  );
  check(
    steps.every((step) => !/\buses\s*:\s*actions\/checkout\b/.test(String(step?.uses ?? ""))),
    "X-4.2: код из head PR не чекаутится (pull_request_target safety)",
  );
  check(
    steps.some((step) => /dependabot\/fetch-metadata/.test(String(step?.uses ?? ""))),
    "X-4.2: используется dependabot/fetch-metadata для update-type",
  );
  check(
    steps.some(
      (step) =>
        /gh run list/.test(runOf(step)) &&
        /--workflow ci\.yml/.test(runOf(step)) &&
        /conclusion/.test(runOf(step)),
    ),
    "X-4.2: перед мержем ждём зелёного ci.yml для head SHA",
  );
  const mergeStep = steps.find((step) => /gh pr merge/.test(runOf(step)));
  check(
    Boolean(mergeStep) && /--auto/.test(runOf(mergeStep)) && /--squash/.test(runOf(mergeStep)),
    "X-4.2: шаг мержа вызывает gh pr merge --auto --squash",
  );
  check(
    Boolean(mergeStep) &&
      /semver-patch/.test(String(mergeStep.if ?? "")) &&
      /semver-minor/.test(String(mergeStep.if ?? "")) &&
      !/semver-major/.test(String(mergeStep.if ?? "")),
    "X-4.2: auto-merge только для minor/patch, major исключён",
  );
}

const dependabotPath = path.join(process.cwd(), ".github", "dependabot.yml");
check(fs.existsSync(dependabotPath), "X-4.2: .github/dependabot.yml существует");
if (fs.existsSync(dependabotPath)) {
  const raw = fs.readFileSync(dependabotPath, "utf8");
  const doc = parse(raw);
  const npmUpdate = (Array.isArray(doc?.updates) ? doc.updates : []).find(
    (update) => update?.["package-ecosystem"] === "npm",
  );
  check(
    npmUpdate?.["target-branch"] === "dev" &&
      Boolean(npmUpdate?.groups?.opencode) &&
      Boolean(npmUpdate?.groups?.["dev-dependencies"]),
    "X-4.2: сохраняем target-branch dev и группы @opencode/* + dev-зависимостей",
  );
  check(
    !Object.prototype.hasOwnProperty.call(npmUpdate ?? {}, "auto-merge") &&
      /dependabot-automerge\.yml/.test(raw) &&
      /Allow auto-merge/.test(raw),
    "X-4.2: зависимость от workflow и настройки Allow auto-merge задокументирована",
  );
}

// ST-63.14: локальный pre-push гейт сборки. CI уже собирает каждый job, но
// origin/dev однажды получил коммит с TS18004 — локальный push не был гейтом.
const hookPath = path.join(process.cwd(), ".githooks", "pre-push");
check(fs.existsSync(hookPath), "ST-63.14: .githooks/pre-push существует");
const gateScriptPath = path.join(process.cwd(), "scripts", "prepush-gate.mjs");
check(fs.existsSync(gateScriptPath), "ST-63.14: scripts/prepush-gate.mjs существует");
if (fs.existsSync(gateScriptPath)) {
  const gateSource = fs.readFileSync(gateScriptPath, "utf8");
  check(
    /npm\s*,\s*\[\s*["']run["']\s*,\s*["']build["']\s*\]/.test(gateSource) ||
      /npm run build/.test(gateSource),
    "ST-63.14: гейт реально вызывает npm run build",
  );
  check(/spawnSync\(/.test(gateSource), "ST-63.14: гейт дожидается кода возврата сборки");
  check(
    !/shell:\s*true/.test(gateSource),
    "ST-63.14: гейт не использует shell:true с аргументами (DEP0190)",
  );
}
if (fs.existsSync(hookPath)) {
  const hookSource = fs.readFileSync(hookPath, "utf8");
  check(
    /prepush-gate\.mjs/.test(hookSource) && /exit\s+\$\?/.test(hookSource),
    "ST-63.14: pre-push передаёт код возврата гейта git",
  );
}
check(decidePrePushGate(0).allowed === true, "ST-63.14: код 0 разрешает push");
check(decidePrePushGate(2).allowed === false, "ST-63.14: ненулевой код отклоняет push");
check(
  /push отклонён/.test(decidePrePushGate(2).message),
  "ST-63.14: причина отказа внятная",
);
check(runPrePushGate(() => 0).allowed === true, "ST-63.14: успешная сборка пропускается");
check(
  runPrePushGate(() => 1).allowed === false && runPrePushGate(() => 1).code === 1,
  "ST-63.14: упавшая сборка блокируется с кодом 1",
);
const hooksInstaller = path.join(process.cwd(), "scripts", "install-git-hooks.mjs");
const installerSource = fs.existsSync(hooksInstaller)
  ? fs.readFileSync(hooksInstaller, "utf8")
  : "";
check(
  /core\.hooksPath/.test(installerSource),
  "ST-63.14: установщик включает core.hooksPath=.githooks",
);
check(
  !/shell:\s*process\.platform\s*===\s*["']win32["']/.test(installerSource),
  "ST-63.14: установщик не включает shell без крайней необходимости (DEP0190)",
);
const pkgForHooks = JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
check(
  typeof pkgForHooks.scripts?.["hooks:install"] === "string",
  "ST-63.14: npm run hooks:install доступен",
);
// CI-гейт сборки обязан остаться в каждой job, где гоняются тесты.
const ciPath = path.join(workflowsDir, "ci.yml");
const ciDoc = fs.existsSync(ciPath) ? parse(fs.readFileSync(ciPath, "utf8")) : null;
check(Boolean(ciDoc), "ST-63.14: ci.yml читается для проверки гейта сборки");
for (const [id, job] of Object.entries(ciDoc?.jobs ?? {})) {
  const runs = Array.isArray(job?.steps)
    ? job.steps.map((step) => String(step?.run ?? ""))
    : [];
  if (runs.some((run) => /\bnpm test\b|test:parallel/.test(run))) {
    check(
      runs.some((run) => /npm run build/.test(run)),
      `ST-63.14: CI job "${id}" с тестами обязательно собирается`,
    );
  }
}

// ST-131.4 (WAVE-3d): живой облачный смоук gated by repo secret. Job обязан
// оставаться в ci.yml, гейт обязан ссылаться на оба секрета, тяжёлая часть
// запускает scripts/cloud-smoke.mjs, артефакт загружается always() (в т.ч.
// skipped-запись при отсутствии секрета).
{
  const cloudJob = ciDoc?.jobs?.["cloud-smoke"];
  check(Boolean(cloudJob), "ST-131.4: в ci.yml есть gated job cloud-smoke");
  const cloudSteps = Array.isArray(cloudJob?.steps) ? cloudJob.steps : [];
  const cloudText = JSON.stringify(cloudJob ?? {});
  const ciRaw = fs.readFileSync(ciPath, "utf8");
  check(
    cloudText.includes("secrets.ANTHROPIC_API_KEY") && ciRaw.includes("secrets.OPENAI_API_KEY"),
    "ST-131.4: cloud-smoke gated by repo secret (ANTHROPIC_API_KEY/OPENAI_API_KEY), скип с записью при отсутствии",
  );
  check(
    cloudSteps.some((s) => String(s?.run ?? "").includes("scripts/cloud-smoke.mjs")),
    "ST-131.4: cloud-smoke запускает scripts/cloud-smoke.mjs при наличии секрета",
  );
  check(
    cloudSteps.some(
      (s) => String(s?.uses ?? "").includes("upload-artifact") && String(s?.if ?? "").includes("always()"),
    ),
    "ST-131.4: артефакт смоука загружается always() (включая skipped-запись)",
  );
}

// WAVE-3g pt0: CI-конкуррентность per-SHA без cancel-in-progress. Отменённые
// прогоны WAVE-3d2 (48728255487/48728263617/48728269665) — следствие старой
// группы по ref с cancel:true; регрессия запрещена структурно.
{
  const conc = ciDoc?.concurrency ?? {};
  check(
    String(conc.group ?? "").includes("github.sha") && conc["cancel-in-progress"] === false,
    "WAVE-3g pt0: ci.yml concurrency per-SHA (github.sha) без cancel-in-progress",
  );
}

if (failed > 0) {
  console.error(`\nПровалено проверок: ${failed} из ${checks}`);
  process.exit(1);
}
console.log(`\nВсе проверки пройдены (workflows): ${checks}/${checks}.`);
