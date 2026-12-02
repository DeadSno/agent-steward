import tseslint from "typescript-eslint";

/**
 * ESLint flat config (ESLint v10).
 * Проверяет только src/ — mjs/js тест-файлы не трогаем.
 * База: @typescript-eslint/recommended-type-checked + stylistic-type-checked
 * (eslint:recommended здесь не подключён — @eslint/js не является зависимостью).
 * ST-86.1: ESLint отвечает только за семантику; semi/quotes/indent/comma-dangle
 * перенесены в Prettier (.prettierrc.json, npm run format / format:check).
 * Семейство no-unsafe-* и prefer-nullish-coalescing — warn, а не error:
 * в коде много преднамеренных any/|| из до-ESLint эпохи; они не должны
 * падать CI, но подсвечиваются в редакторе.
 */
/**
 * O-3: запрет `any` в catch-параметрах. `@typescript-eslint/no-explicit-any`
 * здесь остаётся warn (легаси), а это правило — error: новым кодам придётся
 * сужать unknown через type guard, как это сделано в `src/core/*`.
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
    ignores: ["dist/", "node_modules/", "*.cjs", "*.mjs", "*.js", "scripts/"],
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
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/strict-boolean-expressions": "off",
      "@typescript-eslint/no-floating-promises": "warn",
      "@typescript-eslint/consistent-type-imports": "warn",
      "no-empty": ["error", { "allowEmptyCatch": true }],
      // Legacy-код (до появления ESLint) использует any и || намеренно — не падать CI:
      "@typescript-eslint/no-unsafe-member-access": "warn",
      "@typescript-eslint/no-unsafe-assignment": "warn",
      "@typescript-eslint/no-unsafe-call": "warn",
      "@typescript-eslint/no-unsafe-argument": "warn",
      "@typescript-eslint/no-unsafe-return": "warn",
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
  }
);
