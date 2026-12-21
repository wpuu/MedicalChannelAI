import js from '@eslint/js'
import globals from 'globals'
import reactHooks from 'eslint-plugin-react-hooks'
import tseslint from 'typescript-eslint'

export default tseslint.config(
  {
    ignores: ['dist/**', 'node_modules/**', 'coverage/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ['src/**/*.{ts,tsx,js,jsx}'],
    languageOptions: { globals: { ...globals.browser } },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      'react-hooks/rules-of-hooks': 'error',
      // Existing effects intentionally use mount-only deps with inline
      // disable comments; keep the rule visible as warnings, not gate errors.
      'react-hooks/exhaustive-deps': 'warn',
    },
  },
  {
    files: ['api/**/*.js', 'scripts/**/*.mjs', 'scripts/**/*.js', '*.config.js'],
    languageOptions: { globals: { ...globals.node } },
    rules: {
      'no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // The JS recommended set already covers this; avoid double-reporting
      // from the typescript-eslint recommended config on .js files.
      '@typescript-eslint/no-unused-vars': 'off',
    },
  },
)
