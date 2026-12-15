/**
 * Jest for the parent, student and driver app: `npm test` inside apps/mobile.
 * The React Native preset supplies the native-module mocks. The libraries it names and the shared workspace package are
 * not plain JavaScript (untranspiled modules, TypeScript source), so they must go through Babel like our own files.
 */
module.exports = {
  preset: "react-native",
  setupFiles: ["<rootDir>/jest.setup.js"],
  testMatch: ["<rootDir>/src/**/*.test.{ts,tsx}"],
  // src/ui holds plain-Node helpers tested with Vitest from the repo root (npm run test:unit), not Jest
  testPathIgnorePatterns: ["/node_modules/", "<rootDir>/src/ui/"],
  transformIgnorePatterns: ["node_modules/(?!((jest-)?react-native|@react-native(-community)?|@figbloom)/)"],
  // FIG-1903 (phone M1): the phone is on React 19 and React Native 0.81 (apps/mobile/node_modules); web and packages/shared are on
  // React 18, hoisted to the repo root, and libraries hoisted there would load that copy. Two copies of React fail with "Invalid hook
  // call", so every import of these, from any file, goes to the phone's own copy. metro.config.js does the same for the bundle.
  moduleNameMapper: {
    "^react$": "<rootDir>/node_modules/react",
    "^react/(.*)$": "<rootDir>/node_modules/react/$1",
    "^react-test-renderer$": "<rootDir>/node_modules/react-test-renderer",
    "^react-test-renderer/(.*)$": "<rootDir>/node_modules/react-test-renderer/$1",
    "^react-native$": "<rootDir>/node_modules/react-native",
    "^react-native/(.*)$": "<rootDir>/node_modules/react-native/$1",
  },
  // FIG-1895: Jest's default is 5 s a test. On a machine with no Jest cache (every CI run, a first run here) Babel
  // transforms the screens and the shared package inside the first test of each file, and that alone can pass 5 s:
  // a cold run with 2 workers timed out 3 tests in 2 files that all pass on a warm cache. This is room for that,
  // not a way to forgive slow tests: a test that hangs still fails, only later.
  testTimeout: 20000,
};
