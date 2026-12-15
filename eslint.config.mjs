import tseslint from "typescript-eslint";

/**
 * ESLint flat config (ESLint v10).
 * src/ проверяется TypeScript-правилами; TI-17 добавляет отдельный блок для
 * mjs-тестов и scripts (базовые правила корректности, без стилистики).
 * База: @typescript-eslint/recommended-type-checked + stylistic-type-checked
 * (eslint:recommended здесь не подключён — @eslint/js не является зависимостью).
 * ST-86.1: ESLint отвечает только за семантику; semi/quotes/indent/comma-dangle
 * перенесены в Prettier (.prettierrc.json, npm run format / format:check).
 * ST-86.2: правила корректности (floating promises, no-explicit-any, семейство
 * no-unsafe-*, consistent-type-imports) переведены в error — baseline
 * (`eslint-baseline.json`) нулевой, легаси-код уже не нарушает их. Остальные
 * warn-правила — стилистические подсказки, они не блокируют CI.
 */
/**
 * O-3: запрет `any` в catch-параметрах. ST-86.2 поднял и это правило, и
 * `@typescript-eslint/no-explicit-any` до error: новым кодам придётся сужать
 * unknown через type guard, как это сделано в `src/core/*`.
 */
const noAnyInCatch = {
  meta: {
    type: "problem",
    schema: [],
    messages: { forbidden: "В catch используйте unknown вместо any." },
  },
  create(context) {
    return {
      CatchClause(node) {
        const annotation = node.param?.typeAnnotation?.typeAnnotation;
        if (annotation?.type === "TSAnyKeyword") {
          context.report({ node: annotation, messageId: "forbidden" });
        }
      },
    };
  },
};

export default tseslint.config(
  {
    ignores: ["dist/", "node_modules/", "*.cjs", "*.js"],
    files: ["src/**/*.ts"],
    languageOptions: {
      parserOptions: { project: "./tsconfig.json" }
    },
    plugins: {
      "@typescript-eslint": tseslint.plugin
    },
    extends: [
      ...tseslint.configs.recommendedTypeChecked,
      ...tseslint.configs.stylisticTypeChecked
    ],
    rules: {
      // ST-86.1: форматирование — зона Prettier, здесь только семантика.
      // QW-14.1: у `@typescript-eslint` нет правила `no-console` — используется core-правило.
      "no-console": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { "argsIgnorePattern": "^_", "caughtErrorsIgnorePattern": "^_" }],
      // ST-86.2: правила корректности — error. Легаси уже приведён к нулевому baseline.
      "@typescript-eslint/no-explicit-any": "error",
      "@typescript-eslint/strict-boolean-expressions": "off",
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/consistent-type-imports": "error",
      "no-empty": ["error", { "allowEmptyCatch": true }],
      "@typescript-eslint/no-unsafe-member-access": "error",
      "@typescript-eslint/no-unsafe-assignment": "error",
      "@typescript-eslint/no-unsafe-call": "error",
      "@typescript-eslint/no-unsafe-argument": "error",
      "@typescript-eslint/no-unsafe-return": "error",
      "@typescript-eslint/prefer-nullish-coalescing": "off",
      "@typescript-eslint/require-await": "off",
      "@typescript-eslint/no-redundant-type-constituents": "warn",
      "@typescript-eslint/no-base-to-string": "warn",
      "@typescript-eslint/prefer-optional-chain": "warn",
      "@typescript-eslint/no-empty-function": "warn",
      "@typescript-eslint/await-thenable": "warn"
    }
  },
  {
    files: ["src/core/**/*.ts"],
    plugins: { local: { rules: { "no-any-in-catch": noAnyInCatch } } },
    rules: { "local/no-any-in-catch": "error" }
  },
  {
    // TI-17: статический контроль test/**/*.mjs и scripts/**/*.mjs. Только
    // базовые правила корректности: синтаксис, дублирующиеся ключи, недостижимый код,
    // неопределённые идентификаторы и неиспользуемые переменные (warn).
    // Форматирование остаётся за Prettier, стилистика mjs не блокирует CI.
    files: ["test/**/*.mjs", "scripts/**/*.mjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: Object.fromEntries(
        [
          "process", "console", "Buffer", "URL", "setTimeout", "clearTimeout", "setInterval", "clearInterval",
          "fetch", "AbortController", "AbortSignal", "Response", "Request", "Headers", "FormData", "File",
          "structuredClone", "TextEncoder", "TextDecoder", "performance", "queueMicrotask", "crypto",
          "WebSocket", "EventSource", "URLSearchParams", "Blob", "DOMException", "Event", "atob", "btoa",
        ].map((name) => [name, "readonly"])
      ),
    },
    rules: {
      "no-undef": "error",
      "no-dupe-keys": "error",
      "no-unreachable": "error",
      "no-self-assign": "error",
      "no-cond-assign": "error",
      "no-fallthrough": "error",
      "no-constant-condition": "warn",
      "no-unused-vars": "warn"
    }
  }
);
