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
      '**/.crash-dist/**',
      '**/coverage/**',
      '**/node_modules/**',
      'docs/design/refresh-2026-12/**',
      'apps/desktop/src-tauri/target/**',
      'apps/desktop/voice-whisper/target/**',
      'apps/web/public/ort/**',
      'apps/web/public/ocr-models/**',
      'apps/invoice-reader/public/ort/**',
      'apps/invoice-reader/public/ocr-models/**',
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
    // caller, so outside the reading module nothing may import it: not by name (with or without the
    // extension), not as a namespace, not with a dynamic `import()`, not re-exported.
    files: ['apps/web/**/*.{ts,tsx}'],
    ignores: ['apps/web/src/reading/**'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/reading/cloud-client', '**/reading/cloud-client.js'],
              // The pack and invoice readers share the module; only the prescription read is bound.
              importNames: ['readPrescriptionInCloud'],
              message:
                'Use readPrescriptionForPatient (reading/prescription-read.ts): it binds the patient consent check.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: 'ImportExpression[source.value=/cloud-client/]',
          message: 'Do not import the cloud client dynamically: use readPrescriptionForPatient.',
        },
        {
          selector:
            'ExportNamedDeclaration[source.value=/cloud-client/], ExportAllDeclaration[source.value=/cloud-client/]',
          message: 'Do not re-export the cloud client.',
        },
      ],
    },
  },
  {
    // Inside the reading module nothing may re-export the bare function either (it would give the
    // screens a path around the bound check).
    files: ['apps/web/src/reading/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'ExportNamedDeclaration[source.value=/cloud-client/], ExportAllDeclaration[source.value=/cloud-client/]',
          message:
            'Do not re-export the cloud client: screens must use readPrescriptionForPatient.',
        },
      ],
    },
  },
  eslintConfigPrettier,
);
