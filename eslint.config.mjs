import tseslint from "typescript-eslint";

export default [
  {
    // Linted by `npm run format:check`, which CI runs on every PR: the rules
    // below are the project's formatting contract, so style drift fails the
    // build instead of surfacing in review.
    files: ["src/**/*.ts", "test/**/*.ts", "eslint.config.mjs"],
    languageOptions: {
      parser: tseslint.parser,
    },
    rules: {
      semi: ["error", "always"],
      quotes: ["error", "double", { avoidEscape: true }],
      "eol-last": ["error", "always"],
      "no-trailing-spaces": "error",
      "no-tabs": "error",
    },
  },
  {
    files: ["src/**/*.ts"],
    rules: {
      // Direct console.log is forbidden outside the logger module; warn/error
      // remain allowed for startup failures and error reporting.
      "no-console": ["error", { allow: ["warn", "error"] }],
    },
  },
  {
    files: ["src/lib/logger.ts"],
    rules: {
      "no-console": "off",
    },
  },
];
