// Expo substitutes public environment variables when Jest compiles the app.
process.env.EXPO_PUBLIC_API_BASE_URL = 'https://test.invalid';

module.exports = {
  preset: 'jest-expo',
  testMatch: ['<rootDir>/tests/**/*.test.[jt]s?(x)'],
  setupFiles: ['<rootDir>/tests/support/jest-setup.ts'],
  clearMocks: true,
  // The project's own files go through the React Compiler, as in a device bundle. This
  // pattern is tried before the preset's own, which transforms node_modules without it.
  transform: { '^(?!.*node_modules).*\\.[jt]sx?$': '<rootDir>/tests/support/jest-transform.cjs' },
  collectCoverageFrom: ['utils/**/*.{ts,tsx}', 'components/**/*.{ts,tsx}', 'app/**/*.{ts,tsx}'],
  coverageReporters: ['text', 'lcov', 'json-summary'],
  coverageThreshold: {
    './utils/receipt.ts': { branches: 90, functions: 100, lines: 95, statements: 95 },
  },
  reporters: [
    'default',
    ['jest-junit', { outputDirectory: 'test-results', outputName: 'jest.xml' }],
  ],
};
