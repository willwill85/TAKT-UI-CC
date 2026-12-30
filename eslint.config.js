const globals = require('globals');

module.exports = [
  { ignores: ['node_modules/**', 'build/**', 'desktop/**', 'server/public/**', 'cloud/public/**', 'cloud/.wrangler/**'] },
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: {
      'no-undef': 'error',
      'no-unused-vars': 'off',
      'no-empty': 'off',
    },
  },
  {
    files: ['cloud/src/*.mjs'],
    languageOptions: { ecmaVersion: 2023, sourceType: 'module', globals: { ...globals.worker, ...globals.serviceworker, AbortSignal: 'readonly', WebSocketPair: 'readonly', WebSocketRequestResponsePair: 'readonly', FixedLengthStream: 'readonly', IdentityTransformStream: 'readonly' } },
    rules: { 'no-undef': 'error' },
  },
];
