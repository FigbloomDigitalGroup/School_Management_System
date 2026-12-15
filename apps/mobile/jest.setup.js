// The theme (src/ui/ThemeContext.tsx) and the offline queue keep their settings in AsyncStorage, a native module that does
// not exist under Jest: the package ships an in-memory stand-in for exactly this.
jest.mock("@react-native-async-storage/async-storage", () => require("@react-native-async-storage/async-storage/jest/async-storage-mock"));

// The phone keeps the API session's token in the keychain (src/lib/keychainTokenStore.ts), a native module that does not exist
// under Jest. This is an in-memory stand-in with the same calls, so any test that reaches the store sees an empty keychain; the
// store's own test (keychainTokenStore.test.ts) installs a mock it controls.
jest.mock("react-native-keychain", () => {
  const items = new Map();
  return {
    ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "AccessibleAfterFirstUnlockThisDeviceOnly" },
    setGenericPassword: jest.fn(async (username, password, options) => {
      const service = (options && options.service) || "";
      items.set(service, { username, password, service, storage: "mock" });
      return { service, storage: "mock" };
    }),
    getGenericPassword: jest.fn(async (options) => items.get((options && options.service) || "") || false),
    resetGenericPassword: jest.fn(async (options) => items.delete((options && options.service) || "")),
  };
});
