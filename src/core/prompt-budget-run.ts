/**
 * ST-129.11: prepares the real prompt file of a registered local run.
 *
 * Kept out of `src/index.ts` because that file has a hard <9000-line gate
 * (ST-88.1). The helper owns the file I/O and structured log; the pure budget
 * algorithm lives in `prompt-budget.ts`.
 */

import fs from "node:fs";
import { appendStructuredLog } from "./structured-log.js";
import {
  formatCtxBlockReason,
  inferTaskClassFromTools,
  preflightLocalContext,
  type LocalCtxFitResult,
} from "./local-ctx.js";
import { promptFilePath, writePromptFile } from "./ps-wrapper.js";
import { capTaskClassForProfile, resolveModelProfile, type LocalTaskClass } from "./model-profile.js";
import { isLocalModelRef } from "./local-progress.js";
import { applyPromptBudget, promptBudgetFromProfile, promptBudgetHistoryFields } from "./prompt-budget.js";

export interface PrepareBudgetedPromptInput {
  taskName: string;
  prompt: string;
  model: string | undefined | null;
  allowedTools?: string[] | null;
  /**
   * ST-130.1: явный класс задачи — тот же источник истины, что и в dry_run.
   * Без поля класс выводится из `allowedTools` (fallback `patch`) и при
   * неподдержке профилем снижается до triage/summary (QA-HYB-15).
   */
  taskClass?: LocalTaskClass;
  env: Record<string, string | undefined>;
}

export interface PrepareBudgetedPromptResult {
  fit: LocalCtxFitResult;
  /** Готовая причина skip, если запуск нельзя продолжать. */
  blocked?: string;
}

/**
 * Performs ctx preflight, compresses the prompt file under the model-profile
 * budget, logs the fields required by ST-129.11 and re-checks ctx afterwards.
 */
export async function prepareBudgetedLocalPrompt(
  input: PrepareBudgetedPromptInput,
): Promise<PrepareBudgetedPromptResult> {
  const requestedClass = input.taskClass ?? inferTaskClassFromTools(input.allowedTools);
  // QA-HYB-15: cap применяется только к выведенному классу; явный taskClass
  // (dry_run-матрица ST-130.1, миссии) проходит в preflight как есть и при
  // неподдержке получает честный отказ ST-129.10.
  const profileForCap =
    !input.taskClass && input.model && isLocalModelRef(input.model) ? resolveModelProfile(input.model) : null;
  const taskClass = input.taskClass ? requestedClass : capTaskClassForProfile(profileForCap, requestedClass);
  let fit = await preflightLocalContext({
    model: input.model,
    prompt: input.prompt,
    env: input.env,
    taskClass,
  });
  const block = (result: LocalCtxFitResult) => formatCtxBlockReason(result);
  if (fit.status === "overflow" || fit.status === "unsupported") {
    return { fit, blocked: block(fit) };
  }
  if (!fit.profile) return { fit };

  const promptPath = promptFilePath(input.taskName);
  const original = await fs.promises.readFile(promptPath, "utf8").catch(() => input.prompt);
  const budgeted = applyPromptBudget({
    prompt: original,
    promptBudget: promptBudgetFromProfile(fit.profile),
    taskClass,
    model: input.model ?? undefined,
  });
  appendStructuredLog({ event: "run.prompt_budget", task: input.taskName, ...promptBudgetHistoryFields(budgeted) });
  if (budgeted.status === "overflow") return { fit, blocked: budgeted.reason };
  if (budgeted.status !== "compacted") return { fit };

  await writePromptFile(input.taskName, budgeted.prompt);
  fit = await preflightLocalContext({
    model: input.model,
    prompt: budgeted.prompt,
    env: input.env,
    taskClass,
  });
  if (fit.status === "overflow" || fit.status === "unsupported") {
    return { fit, blocked: block(fit) };
  }
  return { fit };
}
