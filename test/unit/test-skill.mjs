/**
 * Tests for the built-in agent skill `scheduled-job-best-practices`.
 * Run after `npm run build`: node test-skill.mjs
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const results = [];
function check(name, condition) {
  results.push({ name, ok: Boolean(condition) });
  console.log(`${condition ? "OK  " : "FAIL"} ${name}`);
}

const { SCHEDULER_SKILL_ID, SCHEDULER_SKILL_NAME, loadSchedulerSkill } = await import(
  "../../dist/skill.js"
);

const skill = loadSchedulerSkill();

check("skill id constant is kebab-case", /^[a-z0-9]+(-[a-z0-9]+)*$/.test(SCHEDULER_SKILL_ID));
check("skill id is scheduled-job-best-practices", SCHEDULER_SKILL_ID === "scheduled-job-best-practices");
check("skill name constant is set", SCHEDULER_SKILL_NAME === "Scheduled Job Best Practices");
check("loadSchedulerSkill returns a skill", Boolean(skill));

if (skill) {
  check("skill id matches constant", skill.id === SCHEDULER_SKILL_ID);
  check("skill has a display name", skill.name === SCHEDULER_SKILL_NAME);
  check(
    "skill description mentions discovery triggers",
    typeof skill.description === "string" &&
      skill.description.length > 80 &&
      /cron/i.test(skill.description) &&
      /matrix/i.test(skill.description)
  );
  check("skill path points to an existing file", fs.existsSync(skill.path));
  check(
    "QA-D319-1: skill is loaded from the source checkout cwd, not junction dist",
    skill.path.replace(/\\/g, "/").startsWith(`${process.cwd().replace(/\\/g, "/")}/`)
  );
  check(
    "skill path is skills/<id>/SKILL.md",
    skill.path.replace(/\\/g, "/").endsWith(`/skills/${SCHEDULER_SKILL_ID}/SKILL.md`)
  );
  check("skill content is body without frontmatter", !skill.content.startsWith("---"));
  check("skill content is substantial", skill.content.length > 3000);
  check("skill content references the creation tool", skill.content.includes("schedule_task"));
  check("skill content references dry_run", skill.content.includes("dry_run"));
  check("skill content references qualityGate", skill.content.includes("qualityGate"));
  check("skill content references matrix", skill.content.includes("matrix"));
  check("skill content references dependsOn", skill.content.includes("dependsOn"));
  check("skill content references diagnostics tools", skill.content.includes("get_task_logs"));
  check("IM-4: skill documents batch_call isolation", skill.content.includes("batch_call"));
  check(
    "ST-65.17: skill requires a report and glob/read verification from sub-agents",
    skill.content.includes("no textual report is NOT valid") &&
      skill.content.toLowerCase().includes("verify every path, symbol and") &&
      skill.content.includes("`glob`/`read` in the main agent")
  );
  check(
    "ST-101.1: skill documents the delegation result contract",
    skill.content.includes("Delegation result contract (ST-101.1)") &&
      skill.content.includes("`FINDING 1..N`") &&
      skill.content.includes("`VERDICT:") &&
      skill.content.includes("`READ:")
  );
  check(
    "ST-101.1: skill requires existence/non-emptiness/schema/relevance checks",
    /existence/.test(skill.content) &&
      /non-emptiness/.test(skill.content) &&
      /schema/.test(skill.content) &&
      /relevance/.test(skill.content) &&
      /require\s+`read` before the answer/i.test(skill.content)
  );
  check(
    "ST-101.1: skill forbids success on absent/empty/off-topic/truncated reports",
    skill.content.includes("off-topic or cut off by the output-token limit") &&
      skill.content.includes("`partial` with the reason (`delegationFailure`)")
  );
  check(
    "skill content links the recipes reference",
    skill.content.includes("references/recipes.md")
  );

  const recipes = path.join(path.dirname(skill.path), "references", "recipes.md");
  check("reference recipes.md exists", fs.existsSync(recipes));
  if (fs.existsSync(recipes)) {
    const text = fs.readFileSync(recipes, "utf8");
    check("recipes contain concrete JSON examples", (text.match(/```json/g) || []).length >= 4);
    check("recipes cover matrix overrides", text.includes("overrides"));
  }

  const requiredFields = ["id", "name", "description", "path", "content"];
  check(
    "registration payload has every Skill.Info field",
    requiredFields.every((field) => skill[field] !== undefined)
  );
}

const pkg = JSON.parse(
  fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")
);
check("package ships the skills directory", (pkg.files ?? []).includes("skills"));
check("package exposes a test:skill script", Boolean(pkg.scripts?.["test:skill"]));
check(
  "npm test includes the skill suite",
  String(pkg.scripts?.test ?? "").includes("test-skill.mjs")
);

const skillSource = fs.readFileSync(path.join(process.cwd(), "src", "skill.ts"), "utf8");
check(
  "QA-D319-1: loader prefers the source checkout cwd and guards missing process",
  skillSource.includes("typeof process") &&
    skillSource.includes("process.cwd()") &&
    skillSource.includes('fs.existsSync(path.join(cwd, "skills", SCHEDULER_SKILL_ID, "SKILL.md"))')
);
check(
  "ST-101.1: embedded fallback carries the delegation contract",
  skillSource.includes("ST-101.1: a delegated run must leave a machine-readable report") &&
    skillSource.includes("`partial` with a `delegationFailure` reason")
);

const skillCopy = path.join(
  process.cwd(),
  ".agents",
  "skills",
  "agent-steward",
  "SKILL.md"
);
check(
  "ST-101.1: both SKILL.md copies stay in sync",
  fs.existsSync(skillCopy) &&
    fs.readFileSync(skillCopy, "utf8") === fs.readFileSync(skill.path, "utf8")
);

const failed = results.filter((r) => !r.ok);
console.log(`\nSkill: ${results.length - failed.length}/${results.length} checks passed.`);
process.exit(failed.length > 0 ? 1 : 0);
