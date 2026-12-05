import js from '@eslint/js';
import eslintConfigPrettier from 'eslint-config-prettier';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    ignores: [
      '**/dist/**',
      '**/dist-eval/**',
      '**/coverage/**',
      '**/node_modules/**',
      'docs/design/refresh-2026-12/**',
      'apps/desktop/src-tauri/target/**',
      'apps/web/public/ort/**',
      'apps/web/public/ocr-models/**',
      'apps/site/public/theme.js',
      'playwright-report/**',
      'test-results/**',
      // Local Worker state and bundles (wrangler dev, the real-Worker sync E2E).
      '**/.wrangler/**',
      '.wrangler-e2e/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    files: ['**/*.{js,mjs}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2022,
      globals: {
        ...globals.browser,
        ...globals.node,
      },
    },
    rules: {
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
    },
  },
  {
    files: ['apps/web/**/*.{ts,tsx}', 'packages/ui/**/*.{ts,tsx}'],
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
    },
  },
  {
    // A prescription photo may only be sent through `readPrescriptionForPatient`, which binds the
    // consent check to the ledger (ADR-024 section 9). The bare function takes the check from its
    // caller, so only the reading module and its tests may import it.
    files: ['apps/web/**/*.{ts,tsx}'],
    ignores: ['apps/web/src/reading/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/reading/cloud-client.js'],
              importNames: ['readPrescriptionInCloud'],
              message:
                'Use readPrescriptionForPatient (reading/prescription-read.ts): it binds the patient consent check.',
            },
          ],
        },
      ],
    },
  },
  eslintConfigPrettier,
);
