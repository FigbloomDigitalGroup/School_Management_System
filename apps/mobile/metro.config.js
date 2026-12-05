const path = require('path');
const {getDefaultConfig, mergeConfig} = require('@react-native/metro-config');

/**
 * Metro configuration
 * https://reactnative.dev/docs/metro
 *
 * @type {import('metro-config').MetroConfig}
 */

// npm workspaces monorepo: node_modules is hoisted to the repo root, two
// levels above this app. Metro's default resolver doesn't walk up that far
// on its own — it needs to be told about both locations explicitly, and to
// watch the root so changes to @figbloom/shared (also hoisted) are picked up.
const monorepoRoot = path.resolve(__dirname, '../..');

// watchFolders has to include the repo root (see above), which means Metro also
// crawls and watches everything else under it: the web app, the API, Supabase,
// docs, e2e output, and the Gradle and Pods build folders next to this app. A
// Metro left running on that tree once held a full CPU core for hours. The phone
// bundles only its own src/, packages/shared and node_modules, so the rest is
// blocked: Metro neither indexes those folders nor reacts to changes in them.
// node_modules, apps/mobile/src and packages/shared must NEVER be added here.
const escapeForRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Metro matches against native absolute paths, so any separator is accepted.
const underRoot = relative =>
  new RegExp(
    '^' +
      path
        .resolve(monorepoRoot, relative)
        .split(path.sep)
        .map(escapeForRegExp)
        .join('[/\\\\]') +
      '([/\\\\].*)?$',
  );
const blockedFolders = [
  // Other apps and the backend
  'apps/web',
  'apps/api',
  'apps/teacher-mobile',
  'supabase',
  'infra',
  'scripts',
  // Documents, tests and generated output
  'docs',
  'e2e',
  'tests',
  'test-results',
  'AUDITS',
  'store-assets',
  'School_Management_System',
  // Native build output inside this app
  'apps/mobile/android/.gradle',
  'apps/mobile/android/build',
  'apps/mobile/android/app/build',
  'apps/mobile/android/app/.cxx',
  'apps/mobile/ios/Pods',
  'apps/mobile/ios/build',
];

const config = {
  watchFolders: [monorepoRoot],
  resolver: {
    blockList: blockedFolders.map(underRoot),
    nodeModulesPaths: [
      path.resolve(__dirname, 'node_modules'),
      path.resolve(monorepoRoot, 'node_modules'),
    ],
    // react-native-screens is pinned to 4.5.0 here (package.json), but also
    // sits hoisted at the repo root as a newer peer dependency for some
    // other workspace — Node's upward resolution from a nested importer
    // (e.g. @react-navigation/*, itself hoisted to root) finds that root
    // copy first and pulls in TS component specs this RN version's codegen
    // can't parse. extraNodeModules doesn't help here: it's only a
    // fallback for names that fail to resolve, and this one already
    // resolves (just to the wrong copy) — resolveRequest is the one hook
    // that overrides resolution unconditionally.
    //
    // react-native-svg is the same story at runtime: this app pins 15.8.0 (the
    // native side that gets built), but lucide-react-native, hoisted at the
    // root, asks for ^15.15.5 and gets that copy. Two JS copies register the
    // same native views, and the app dies with "Tried to register two views
    // with the same name RNSVGCircle" as soon as our own code imports it too.
    //
    // react and react-native (FIG-1903, phone M1) are the same story, and the
    // dangerous one. The phone is on React 19.1 and React Native 0.81, which sit
    // in apps/mobile/node_modules; the web app and packages/shared are on React
    // 18.3 and one hoisted copy of every other library asks the ROOT for react
    // (and for react-native, where an older copy is still hoisted). Two copies of
    // React in one bundle fail with "Invalid hook call", so every import of react
    // or react-native, from anywhere in the repo, is sent to this app's own copy.
    // jest.config.js does the same for the tests.
    resolveRequest: (context, moduleName, platform) => {
      for (const pinned of ['react', 'react-native', 'react-native-screens', 'react-native-svg']) {
        if (moduleName === pinned || moduleName.startsWith(pinned + '/')) {
          const rest = moduleName.slice(pinned.length);
          return context.resolveRequest(
            context,
            path.resolve(__dirname, 'node_modules/' + pinned + rest),
            platform,
          );
        }
      }
      return context.resolveRequest(context, moduleName, platform);
    },
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
