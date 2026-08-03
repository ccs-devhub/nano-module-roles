/**
    .___   /\                    .___                    .__
  __| _/___)/     ____  ____   __| _/____   _______ __ __|  |   ____   ______
 / __ |\__  \   _/ ___\/  _ \ / __ |/ __ \  \_  __ \  |  \  | _/ __ \ /  ___/
/ /_/ | / __ \_ \  \__(  <_> ) /_/ \  ___/   |  | \/  |  /  |_\  ___/ \___ \
\____ |(____  /  \___  >____/\____ |\___  >  |__|  |____/|____/\___  >____  >
     \/     \/       \/           \/    \/                         \/     \/

eslint.config.mjs — nano-module-roles

Mirrors the nano-core ESLint gate exactly (the casing matrix, strict
TypeScript discipline, deterministic import architecture, ESLint-native
formatting). The only deltas are repository-shape ones:
- the import resolver maps @modules/roles/* to this repository root
  (the module files live at the root; tests keep their in-core
  specifiers unchanged)
- the core's src/tui React zone does not exist here and is omitted

Maintainer(s): Cristian D. Moreno – Kyonax
Cyber Code Syndicate (CCS) – 2026
*/
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import js from '@eslint/js';
import { defineConfig } from 'eslint/config';

import import_plugin from 'eslint-plugin-import';
import jsdoc_plugin from 'eslint-plugin-jsdoc';
import prefer_optional_chaining from 'eslint-plugin-prefer-optional-chaining';
import simple_import_sort from 'eslint-plugin-simple-import-sort';
import unicorn_plugin from 'eslint-plugin-unicorn';

import tseslint from 'typescript-eslint';

import globals from 'globals';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Constant Variables
const INDENTATION_SPACES = 2;

export default defineConfig([
  {
    ignores: ['dist/**', 'node_modules/**', '.cache/**'],
  },
  {
    files: ['**/*.{js,ts,tsx,mjs,cjs,mts,cts}'],
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        ...globals.node,
        ...globals.es2022,
      },
    },
    plugins: {
      jsdoc: jsdoc_plugin,
      unicorn: unicorn_plugin,
      'prefer-optional-chaining': prefer_optional_chaining,
      'simple-import-sort': simple_import_sort,
    },
    extends: [
      js.configs.recommended,
      ...tseslint.configs.recommended,
      import_plugin.flatConfigs.recommended,
    ],
    settings: {
      /* The core config also carries the legacy alias resolver; that
         resolver cannot read the ESM-only exports map of the linked
         @ccs-devhub/nano-core package (it throws instead of falling
         through), so this repo relies on the typescript resolver,
         which serves both the tsconfig paths alias and the linked
         package. */
      'import/resolver': {
        typescript: {
          project: path.resolve(__dirname, 'tsconfig.json'),
        },
        node: {
          extensions: ['.js', '.ts', '.mjs', '.cjs', '.mts', '.cts'],
        },
      },
    },
    rules: {
      'no-console': 'error',
      'no-dupe-else-if': 'warn',
      'no-import-assign': 'warn',
      'no-setter-return': 'warn',
      'consistent-return': 'error',
      'no-param-reassign': 'error',
      'no-shadow': 'error',
      eqeqeq: ['error', 'always'],
      'no-var': 'error',
      'prefer-const': 'warn',
      'prefer-optional-chaining/prefer-optional-chaining': 'warn',
      'no-unsafe-optional-chaining': 'error',
      'no-magic-numbers': ['warn', { ignore: [0, 1, -1] }],
      'no-empty': 'error',
      'no-multi-spaces': 'error',
      'no-irregular-whitespace': 'error',
      'no-nested-ternary': 'error',
      'no-else-return': ['error', { allowElseIf: false }],
      curly: ['error', 'all'],
      'brace-style': ['error', '1tbs', { allowSingleLine: false }],
      'arrow-body-style': ['error', 'always'],
      'prefer-template': 'error',
      'prefer-arrow-callback': 'error',
      'object-shorthand': ['error', 'always'],
      'array-bracket-spacing': ['error', 'never'],
      'block-spacing': ['error', 'always'],
      'newline-per-chained-call': ['error', { ignoreChainWithDepth: 2 }],
      'simple-import-sort/imports': [
        'error',
        {
          groups: [
            ['^node:'],
            ['^@eslint/', '^eslint($|/)'],
            ['^eslint-plugin-'],
            ['^typescript-eslint'],
            ['^[a-zA-Z]'],
            ['^@/'],
            ['^\\u0000'],
            ['^\\.\\.(?!/?$)', '^\\.\\./?$'],
            ['^\\./(?=.*/)(?!/?$)', '^\\.(?!/?$)', '^\\./?$'],
            ['^.+\\.s?css$'],
          ],
        },
      ],
      'simple-import-sort/exports': 'error',
      'padding-line-between-statements': [
        'error',
        { blankLine: 'never', prev: 'expression', next: 'return' },
      ],
      semi: ['error', 'always'],
      'keyword-spacing': ['error', { before: true, after: true }],
      'space-in-parens': ['error', 'never'],
      'object-curly-spacing': ['warn', 'always'],
      'comma-spacing': ['error', { before: false, after: true }],
      'eol-last': ['warn', 'always'],
      quotes: ['warn', 'single', { avoidEscape: true }],
      'max-len': ['warn', { code: 80 }],
      indent: ['warn', INDENTATION_SPACES, { SwitchCase: 1 }],
      'comma-dangle': [
        'error',
        {
          arrays: 'always-multiline',
          objects: 'always-multiline',
          imports: 'never',
          exports: 'always-multiline',
          functions: 'never',
        },
      ],
      'import/no-unresolved': 'error',
      'import/newline-after-import': 'error',
      'import/no-duplicates': 'error',
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            '../*',
            '../../*',
            '../../../*',
            '../../../../*',
            '../../../../**/*',
          ],
        },
      ],
      '@typescript-eslint/naming-convention': [
        'error',
        {
          selector: 'default',
          format: ['snake_case'],
          leadingUnderscore: 'allow',
          trailingUnderscore: 'allow',
        },
        { selector: ['function', 'method'], format: ['camelCase'] },
        { selector: 'variable', format: ['snake_case'] },
        {
          selector: 'variable',
          modifiers: ['const'],
          format: null,
          leadingUnderscore: 'require',
          filter: {
            regex: '^_+[a-zA-Z0-9]+$',
            match: true,
          },
        },
        {
          selector: 'variable',
          modifiers: ['const'],
          format: ['snake_case'],
          leadingUnderscore: 'allow',
          filter: {
            regex: '_+[a-z]+(_[a-z]+)*$',
            match: true,
          },
        },
        {
          selector: 'variable',
          modifiers: ['const'],
          format: ['UPPER_CASE'],
          leadingUnderscore: 'allow',
          filter: {
            regex: '_+[a-z]+(_[a-z]+)*$',
            match: false,
          },
        },
        { selector: 'parameter', format: ['snake_case'] },
        { selector: 'class', format: ['PascalCase'] },
        { selector: 'typeLike', format: ['PascalCase'] },
        {
          selector: ['property', 'typeProperty', 'objectLiteralProperty'],
          format: null,
        },
      ],
      '@typescript-eslint/explicit-function-return-type': [
        'error',
        {
          allowExpressions: false,
          allowTypedFunctionExpressions: false,
          allowHigherOrderFunctions: false,
        },
      ],
      '@typescript-eslint/typedef': [
        'error',
        {
          arrowParameter: true,
          memberVariableDeclaration: true,
          parameter: true,
          propertyDeclaration: true,
        },
      ],
      '@typescript-eslint/no-explicit-any': 'warn',
      '@typescript-eslint/consistent-type-imports': [
        'error',
        {
          prefer: 'type-imports',
          fixStyle: 'separate-type-imports',
        },
      ],
      'unicorn/filename-case': [
        'error',
        {
          cases: { kebabCase: true },
          ignore: [
            'index$',
            'index\\..*$',
            'config$',
            'config\\..*$',
            'eslint$',
            'eslint\\..*$',
            '[a-zA-Z0-9]+$',
          ],
        },
      ],
    },
  },
  {
    /* Tool config files import packages whose exports maps crash the
       static import resolver (e.g. vite-tsconfig-paths -> tsconfck). */
    files: ['**/*.config.{js,ts,mjs,cjs,mts,cts}'],
    rules: {
      'import/default': 'off',
      'import/export': 'off',
      'import/named': 'off',
      'import/namespace': 'off',
      'import/no-duplicates': 'off',
      'import/no-named-as-default': 'off',
      'import/no-named-as-default-member': 'off',
      'import/no-unresolved': 'off',
    },
  },
  {
    files: ['**/*.test.{js,ts}', '**/*.spec.{js,ts}', 'tests/**'],
    languageOptions: {
      globals: {
        describe: 'readonly',
        it: 'readonly',
        test: 'readonly',
        expect: 'readonly',
        vi: 'readonly',
        beforeEach: 'readonly',
        afterEach: 'readonly',
      },
    },
    rules: {
      'no-magic-numbers': 'off',
      'jsdoc/require-jsdoc': 'off',
      'jsdoc/require-param': 'off',
      'jsdoc/require-returns': 'off',
      'jsdoc/check-types': 'off',
      'jsdoc/valid-types': 'off',
    },
  },
]);
