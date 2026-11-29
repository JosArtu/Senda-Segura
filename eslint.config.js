const { defineConfig } = require('eslint/config');
const expoConfig = require('eslint-config-expo/flat');

module.exports = defineConfig([
  expoConfig,
  {
    ignores: [
      'dist/**',
      '.expo/**',
      'playwright-report/**',
      'test-results/**',
      'backend/node_modules/**',
      'backend/data/**',
    ],
  },
  {
    // The backend is a separate Node.js service (ES modules), not part of the app bundle.
    files: ['backend/**/*.js'],
    languageOptions: {
      sourceType: 'module',
      globals: { Buffer: 'readonly', process: 'readonly', AbortSignal: 'readonly' },
    },
  },
]);
