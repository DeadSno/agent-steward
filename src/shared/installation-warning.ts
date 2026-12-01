/**
 * DEEP-3: единое представление предупреждения о рассинхроне установки.
 *
 * Модуль намеренно не импортирует `version.ts` (там есть node:fs/path/url),
 * чтобы оставаться чистым и пригодным для самоанализа, RPC-слоя и GUI-бандла.
 * Поле `reason` повторяет машиночитаемую причину из `getPluginDiagnostics()`.
 */
export interface InstallationDiagnosticsInput {
  /** Версия загруженного плагина. */
  version: string;
  /** Абсолютный путь загруженного модуля. */
  modulePath: string;
  /** Версия package.json в рабочем каталоге, если он — чек-аут плагина. */
  workspaceVersion: string | null;
  /** Рабочий каталог харнесса. */
  workspaceRoot: string;
  /** Признак рассинхрона из само-диагностики плагина. */
  staleInstallation?: boolean;
  /** Машиночитаемая причина из само-диагностики плагина. */
  reason?: string | null;
  /** ST-65.24: было ли явное сравнение манифестов (fail-open != расхождение). */
  identityCompared?: boolean;
  /** ST-65.24: уточнение причины, например outside-workspace-no-manifest. */
  staleDetail?: string | null;
  /** ST-65.24: ожидаемая identity загруженного плагина. */
  expectedIdentity?: unknown;
  /** ST-65.24: фактическая identity рабочего каталога (null, если манифеста нет). */
  actualIdentity?: unknown;
  /** ST-65.24: путь к проверенному manifest рабочего каталога. */
  identityPath?: string | null;
}

export type InstallationWarningReason = "identity-mismatch" | "stale-installation";

/** Структурное предупреждение: текст строится один раз и переиспользуется всеми потребителями. */
export interface InstallationWarning {
  reason: InstallationWarningReason;
  loadedVersion: string;
  workspaceVersion: string | null;
  loadedFrom: string;
  workspaceRoot: string;
  message: string;
  /** ST-65.24: структурированное описание рассогласования identity. */
  identity?: {
    expected: unknown;
    actual: unknown;
    path: string | null;
    compared: boolean;
    detail: string | null;
  };
}

/**
 * Возвращает предупреждение только для реального рассинхрона установки.
 * `no-workspace-manifest` и отсутствие диагностики — норма, warning = null.
 */
export function buildInstallationWarning(
  diagnostics: InstallationDiagnosticsInput | null | undefined,
): InstallationWarning | null {
  if (!diagnostics) return null;
  const mismatch = diagnostics.reason === "identity-mismatch";
  const stale = diagnostics.staleInstallation === true;
  if (!mismatch && !stale) return null;

  const loadedVersion = diagnostics.version || "unknown";
  const workspaceVersion = diagnostics.workspaceVersion ?? "unknown";
  // PL-146: отсутствие манифеста — не расхождение версий. Честно говорим,
  // что рабочий каталог не является чек-аутом, вместо совета перезапустить
  // OpenCode (перезапуск ничего не изменит).
  const message =
    diagnostics.workspaceVersion === null
      ? `Loaded agent-steward ${loadedVersion} from ${diagnostics.modulePath} ` +
        `but ${diagnostics.workspaceRoot} is not an agent-steward checkout — ` +
        "using the loaded copy; pass the checkout as workingDirectory if its version matters."
      : `Loaded agent-steward ${loadedVersion} from ${diagnostics.modulePath} ` +
        `but the workspace has ${workspaceVersion} — restart OpenCode to use the current checkout.`;
  return {
    reason: mismatch ? "identity-mismatch" : "stale-installation",
    loadedVersion,
    workspaceVersion: diagnostics.workspaceVersion,
    loadedFrom: diagnostics.modulePath,
    workspaceRoot: diagnostics.workspaceRoot,
    message,
    identity: {
      expected: diagnostics.expectedIdentity ?? null,
      actual: diagnostics.actualIdentity ?? null,
      path: diagnostics.identityPath ?? null,
      compared: diagnostics.identityCompared === true,
      detail: diagnostics.staleDetail ?? null,
    },
  };
}
