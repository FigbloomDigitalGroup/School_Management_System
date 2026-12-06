import { Alert, PermissionsAndroid, Platform } from "react-native";
import BackgroundService from "react-native-background-actions";
import Geolocation from "react-native-geolocation-service";
import { PERMISSIONS, RESULTS, check, request } from "react-native-permissions";
import { onApi } from "@figbloom/shared";
import { prepareApiSession } from "../../lib/apiSwitch";

/**
 * Free background GPS, no paid plugin. On Android, a foreground service with
 * a persistent notification — which Android requires for background location
 * access anyway, so it's the honest way to ask a driver's phone to keep
 * reporting position with the screen locked. On iOS, a background-mode
 * location watch (see startIosWatch below) — the two platforms need genuinely
 * different mechanisms, not just different permission prompts.
 */

const PING_MIN_INTERVAL_MS = 10_000;

export interface LocationTick {
  lat: number;
  lng: number;
  speedKmh?: number;
  heading?: number;
  /** When this fix was taken, captured here rather than when it's later sent or queued. */
  recordedAt: string;
}

export interface PermissionResult {
  ok: boolean;
  message?: string;
}

/** Android's "Allow all the time" is not a pop-up: the system sends the driver to a Settings page. Say so first (FIG-1491). */
const ALL_THE_TIME_EXPLAINED = "On the next screen choose \"Allow all the time\". Without it the bus stops being tracked as soon as the screen locks.";

function explainFirst(message: string): Promise<void> {
  return new Promise((resolve) => {
    Alert.alert("One more step", message, [{ text: "Continue", onPress: () => resolve() }], { cancelable: true, onDismiss: () => resolve() });
  });
}

export type LocationSwitch = "on" | "off" | "unknown";

/**
 * react-native-geolocation-service's error codes (its README): 2, POSITION_UNAVAILABLE, and 5, SETTINGS_NOT_SATISFIED. Asked
 * without its "turn on Location" box, its Android code answers 2 when the phone's Location switch is OFF and 5 when the
 * switch is on but the mode cannot do the job (FusedLocationProvider.java: `locationEnabled ? SETTINGS_NOT_SATISFIED :
 * POSITION_UNAVAILABLE`). Seen on a Galaxy A14 with Location off: 2.
 */
const POSITION_UNAVAILABLE = 2;
const SETTINGS_NOT_SATISFIED = 5;

/** What a failed position request says about the phone's Location switch. A timeout (no sky indoors) or a refused permission says nothing about it. */
export function locationSwitchFromError(code: number | undefined): LocationSwitch {
  return code === POSITION_UNAVAILABLE || code === SETTINGS_NOT_SATISFIED ? "off" : "unknown";
}

/**
 * Is the phone's Location switch on? Asks for one position quietly (without the system's "turn on Location" box):
 * with the switch off the library answers at once that no position is available. A timeout proves nothing about
 * the switch, so it is "unknown" and the trip may still start; the screen says so if no fix ever arrives. Android only:
 * on iOS the permission step already covers it. A trip that starts with the switch off goes live and never moves (FIG-1491).
 */
export function checkLocationSwitch(): Promise<LocationSwitch> {
  if (Platform.OS !== "android") return Promise.resolve("unknown");
  return new Promise((resolve) => {
    Geolocation.getCurrentPosition(
      () => resolve("on"),
      (error) => resolve(locationSwitchFromError(error.code)),
      { enableHighAccuracy: true, timeout: 8_000, maximumAge: 60_000, showLocationDialog: false, forceRequestLocation: false },
    );
  });
}

/** Foreground location must be granted before background can even be asked for. */
export async function ensureLocationPermissions(): Promise<PermissionResult> {
  if (Platform.OS === "ios") {
    const whenInUse = await request(PERMISSIONS.IOS.LOCATION_WHEN_IN_USE);
    if (whenInUse !== RESULTS.GRANTED) {
      return { ok: false, message: "Location permission was denied. Allow location access to track this trip." };
    }

    const always = await request(PERMISSIONS.IOS.LOCATION_ALWAYS);
    if (always !== RESULTS.GRANTED) {
      return {
        ok: false,
        message: "Set location access to \"Always\" in phone Settings so tracking keeps working with the screen locked.",
      };
    }

    return { ok: true };
  }

  const fine = await request(PERMISSIONS.ANDROID.ACCESS_FINE_LOCATION);
  if (fine !== RESULTS.GRANTED) {
    return { ok: false, message: "Location permission was denied. Allow location access to track this trip." };
  }

  const backgroundNow = await check(PERMISSIONS.ANDROID.ACCESS_BACKGROUND_LOCATION);
  if (backgroundNow !== RESULTS.GRANTED && backgroundNow !== RESULTS.UNAVAILABLE) await explainFirst(ALL_THE_TIME_EXPLAINED);
  const background = await request(PERMISSIONS.ANDROID.ACCESS_BACKGROUND_LOCATION);
  if (background !== RESULTS.GRANTED) {
    return {
      ok: false,
      message: "Set location access to \"Allow all the time\" in phone Settings so tracking keeps working with the screen locked.",
    };
  }

  // Not in react-native-permissions' Android map, and not yet in this RN
  // version's PermissionsAndroid.PERMISSIONS typings — the raw string is the
  // same constant either way. The OS check isn't redundant: it's what lets
  // TS narrow Platform.Version from string | number to number here.
  if (Platform.OS === "android" && Platform.Version >= 33) {
    const notif = await PermissionsAndroid.request("android.permission.POST_NOTIFICATIONS");
    if (notif !== PermissionsAndroid.RESULTS.GRANTED) {
      return { ok: false, message: "Notification permission is needed to show the tracking indicator while a trip is active." };
    }
  }

  return { ok: true };
}

/**
 * API build: the session token is read from the keychain into memory at app start (lib/apiSwitch.ts `prepareApiSession`), and every ping
 * is an authenticated call. The tracker runs in the app's own JavaScript (react-native-background-actions registers it as a headless task
 * of the same runtime), so it sees that same token store; but it must not take its first fix before the store has loaded, or the first
 * ping would go out with no token. `prepareApiSession` is the one shared promise the app's own start-up waits on, so this adds no second
 * read. It never rejects. Supabase builds have no such wait: the login library holds its own session.
 *
 * If the app's process is killed the tracker dies with it (the service is START_NOT_STICKY): nothing restarts it by itself, and opening the
 * app on a live trip starts it again (Trip.tsx, FIG-1488), after the same wait.
 */
export function sessionReadyForPings(): Promise<void> {
  return onApi() ? prepareApiSession().catch(() => {}) : Promise.resolve();
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getPositionOnce(): Promise<LocationTick | null> {
  return new Promise((resolve) => {
    Geolocation.getCurrentPosition(
      (position) => {
        const { latitude, longitude, speed, heading } = position.coords;
        resolve({
          lat: latitude,
          lng: longitude,
          speedKmh: speed != null ? speed * 3.6 : undefined,
          heading: heading ?? undefined,
          recordedAt: new Date().toISOString(),
        });
      },
      // A missed fix just means we try again next tick — not worth surfacing per-tick.
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 15_000, maximumAge: 5_000 },
    );
  });
}

interface TaskParams {
  onTick: (tick: LocationTick) => void;
  delay: number;
}

const task = async (params?: TaskParams) => {
  const onTick = params?.onTick;
  const delay = params?.delay ?? PING_MIN_INTERVAL_MS;
  await sessionReadyForPings();
  while (BackgroundService.isRunning()) {
    const tick = await getPositionOnce();
    if (tick && onTick) onTick(tick);
    await sleep(delay);
  }
};

// iOS has no foreground-service equivalent: react-native-background-actions'
// task loop is suspended once the app is actually backgrounded. Instead, iOS
// keeps delivering GPS fixes to a live watch while backgrounded, provided
// UIBackgroundModes has "location" and permission is "Always" — so iOS uses
// watchPosition instead of the Android polling loop above.
let iosWatchId: number | null = null;
let iosLastSentAt = 0;

function startIosWatch(deliver: (tick: LocationTick) => void): void {
  // A fix that arrives before the session is read waits for it (in the order they came).
  const onTick = (tick: LocationTick) => { void sessionReadyForPings().then(() => deliver(tick)); };
  iosLastSentAt = 0;
  iosWatchId = Geolocation.watchPosition(
    (position) => {
      const now = Date.now();
      if (now - iosLastSentAt < PING_MIN_INTERVAL_MS) return;
      iosLastSentAt = now;
      const { latitude, longitude, speed, heading } = position.coords;
      onTick({ lat: latitude, lng: longitude, speedKmh: speed != null ? speed * 3.6 : undefined, heading: heading ?? undefined, recordedAt: new Date().toISOString() });
    },
    // A missed fix just means we wait for the next one — not worth surfacing per-tick.
    () => {},
    {
      enableHighAccuracy: true,
      distanceFilter: 0,
      showsBackgroundLocationIndicator: true,
    },
  );
}

/** Starts background tracking. Call only after ensureLocationPermissions() succeeds. */
export async function startLocationTracking(onTick: (tick: LocationTick) => void): Promise<void> {
  if (Platform.OS === "ios") {
    startIosWatch(onTick);
    return;
  }

  await BackgroundService.start(task, {
    taskName: "FigbloomDriverTrip",
    taskTitle: "Trip in progress",
    taskDesc: "Figbloom is sharing this bus's location while the trip is active.",
    taskIcon: { name: "ic_launcher", type: "mipmap" },
    color: "#17402A",
    // Required from Android 14 (API 34) on top of the manifest's own
    // foregroundServiceType="location": the system rejects startForeground()
    // with "type none" if the running call doesn't also declare one, no
    // matter what the manifest says.
    foregroundServiceType: ["location"],
    parameters: { onTick, delay: PING_MIN_INTERVAL_MS } satisfies TaskParams,
  });
}

export async function stopLocationTracking(): Promise<void> {
  if (Platform.OS === "ios") {
    if (iosWatchId != null) {
      Geolocation.clearWatch(iosWatchId);
      iosWatchId = null;
    }
    return;
  }

  if (BackgroundService.isRunning()) await BackgroundService.stop();
}
