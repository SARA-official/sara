const js = require('@eslint/js');
const tsParser = require('@typescript-eslint/parser');
const tsPlugin = require('@typescript-eslint/eslint-plugin');
const nextPlugin = require('@next/eslint-plugin-next');
const prettierConfig = require('eslint-config-prettier');
const globals = require('globals');

module.exports = [
  {
    ignores: [
      '**/dist/**',
      '**/node_modules/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/*.js',
      '**/*.cjs',
      '**/*.mjs',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      globals: {
        ...globals.es2024,
        ...globals.node,
        ...globals.browser,
      },
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      parser: tsParser,
      ecmaVersion: 2024,
      sourceType: 'module',
    },
    plugins: {
      '@typescript-eslint': tsPlugin,
      '@next/next': nextPlugin,
    },
    rules: {
      ...tsPlugin.configs.recommended.rules,
      ...nextPlugin.configs.recommended.rules,
      ...prettierConfig.rules,
      '@typescript-eslint/no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-require-imports': 'warn',
      '@typescript-eslint/no-empty-object-type': 'warn',
      'no-undef': 'off',
      'no-case-declarations': 'warn',
      'no-dupe-class-members': 'warn',
      'no-redeclare': 'warn',
      'no-constant-binary-expression': 'warn',
      'no-useless-escape': 'warn',
      '@next/next/no-html-link-for-pages': 'off',
    },
  },
  {
    files: ['apps/web/src/design-system/**/*.{ts,tsx}', 'apps/web/src/features/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'lucide-react',
              message: 'Use <SaraIcon name="..."/> from @/design-system.',
            },
            {
              name: '@phosphor-icons/react',
              message: 'Use <SaraIcon name="..."/> from @/design-system.',
            },
          ],
          patterns: [
            {
              group: ['@radix-ui/*'],
              message: 'Radix is owned by design-system primitives.',
              allowTypeImports: true,
            },
            {
              group: ['**/components/**'],
              message: 'Redesigned code must not import legacy components.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/web/src/design-system/primitives/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'lucide-react',
              message: 'Use <SaraIcon name="..."/> from @/design-system.',
            },
            {
              name: '@phosphor-icons/react',
              message: 'Use <SaraIcon name="..."/> from @/design-system.',
            },
          ],
          patterns: [
            {
              group: ['**/components/**'],
              message: 'Redesigned code must not import legacy components.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['apps/web/src/design-system/icons/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@radix-ui/*'],
              message: 'Radix is owned by design-system primitives.',
              allowTypeImports: true,
            },
            {
              group: ['**/components/**'],
              message: 'Redesigned code must not import legacy components.',
            },
          ],
        },
      ],
    },
  },
];
