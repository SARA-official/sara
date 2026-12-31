module.exports = {
  root: true,
  parser: '@typescript-eslint/parser',
  plugins: ['@typescript-eslint', '@next/eslint-plugin-next'],
  extends: [
    'eslint:recommended',
    'plugin:@typescript-eslint/recommended',
    'plugin:@next/eslint-plugin-next/recommended',
    'prettier'
  ],
  parserOptions: {
    ecmaVersion: 2024,
    sourceType: 'module',
    project: './tsconfig.json'
  },
  env: {
    node: true,
    es2024: true,
    browser: true
  },
  ignorePatterns: ['dist', 'node_modules', '.next', '.turbo'],
  rules: {
    '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_' }],
    '@next/next/no-html-link-for-pages': 'off'
  }
};
