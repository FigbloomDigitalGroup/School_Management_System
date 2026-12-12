# Phone Apps — The UI Kit and Light/Dark Theme

This covers how the phone app (`apps/mobile`: parent, student, driver and teacher) is drawn: the shared kit, the design tokens, and how light and dark work. Read it before adding a screen.

## TL;DR

- Colours come from **one place**, `packages/shared/src/tokens.ts`, in two sets: `appSurface`/`brand`/`status` (light) and `appSurfaceDark`/`brandDark`/`statusDark` (dark). Every colour a screen uses is a key in those sets. `tokens.test.ts` holds both sets to WCAG AA (4.5:1 for text).
- A component gets its colours from **`useTheme()`**, never from a module constant: `const { t, s, scheme, accentInk, fieldLine } = useTheme();`. `t` is the colour tokens, `s` the shared styles (`s.card`, `s.h2`, ...), `scheme` is `"light"` or `"dark"`.
- Light or dark is chosen once, in `ThemeProvider` (mounted in each app's `App.tsx`): the person's pick from Account > Appearance (Same as phone / Light / Dark, remembered), else the phone's setting. Changing it re-renders live; nothing restarts.
- The kit lives in `src/theme.ts` and `src/ui/` and exists **once**, in `apps/mobile` (the teacher's app used to carry a second copy, kept in step by a sync test; the two were merged on 2026-11-06).

## The kit

| What | Where | Notes |
| --- | --- | --- |
| Tap target | `ui/Tap.tsx` | Pressable with an Android ripple clipped to rounded corners and a 0.98 press scale; role defaults to `button`. Skips the scale under "remove animations". |
| Button | `ui/Button.tsx` | `primary`, `secondary`, `quiet`; `loading` keeps the label's width. |
| Text field | `ui/Field.tsx` | Label above, 3:1 edge, error with an icon and a live-region announcement. |
| Empty / error state | `ui/StateView.tsx` | `EmptyState`, `ErrorState` (with a retry). |
| Skeleton | `components/Skeleton.tsx` | Pulses; still under reduced motion. |
| Bottom sheet | `ui/Sheet.tsx` | A Modal panel over a dimmed backdrop. Closes on backdrop tap, Android back and its own close control (all three off while `dismissable` is false). `scroll={false}` for a list inside it, `tall` to stop it resizing, `footer` pinned. Title announced on open; fade and rise skipped under reduced motion. Others build on it. |
| Confirm step | `ui/ConfirmSheet.tsx` | Title, plain-words body, Confirm and Cancel. `tone="destructive"` uses the `bad` tokens (a tinted button, because white on the dark `badInk` fails). `loading` turns both buttons off, keeps the label width and blocks dismissal. |
| Segmented control | `ui/SegmentedControl.tsx` | Two to four options as a radio group. Chosen segment has a check mark, heavier label, lifted card and stronger edge. 44dp segments. |
| Searchable select | `ui/SearchableSelect.tsx`, `ui/selectFilter.ts` | A Field-like trigger that opens a Sheet with a search box and a radio list. Search ignores case and accents and needs every word, in label or hint. Optional `clearLabel`, empty-result text. |
| Date / time field | `ui/DateTimeField.tsx`, `ui/dateTimeValue.ts` | `date`, `time`, `datetime`; value is an ISO string or null. Android: the system dialogs (date then time); elsewhere a Sheet with the system picker. Optional `min`/`max`, `clearable`. A dismissed dialog changes nothing. |
| Card list | `ui/CardList.tsx` | Rows as cards (title, subtitle, meta lines, trailing, optional `onPress`). Built-in `EmptyState`; skeleton cards on the first load only. A plain View, not a FlatList; `CardRowView` is exported for a screen that wants its own FlatList. |
| Load more | `ui/LoadMore.tsx` | Footer of a paged list: `{hasMore, loading, error, onLoadMore, onRetry}`. Button, spinner, inline retry, or nothing. No cursor here: the screen keeps the API's opaque cursor. |
| Wizard | `ui/Wizard.tsx`, `ui/wizardSteps.ts` | Steps with `canContinue`, "Step 2 of 4" and filled-versus-hollow progress, Back / Next / Finish. The parent owns the data; `onFinish` may be async. Fills its parent: give it a bounded height. |
| Re-authentication sheet | `ui/ReauthSheet.tsx` | Asks for the account password in a Sheet (`apiReauth`): wrong password under the field, throttled attempt shows the wait, cannot be dismissed while checking, rebuilt each time it opens so nothing typed lingers. `onConfirmed(validForSeconds)` / `onCancel`; also the handler body for the API client's `onReauthRequired`. |
| Lock-out countdown | `ui/lockout.ts`, `ui/useLockout.ts`, `ui/LockoutNotice.tsx` | After a 429 the countdown starts from `ApiError.retryAfterSeconds` (the `Retry-After` header; 30 s if the server sent none, never more than 15 min). Keeps the end time, not a count, so it is right after the phone slept. The words are a live region; the ticking time is not (it would be read every second). Announces "You can try again now." at the end. |
| QR code, recovery codes, copy | `ui/QrCode.tsx`, `ui/qrPath.ts`, `ui/RecoveryCodes.tsx`, `ui/CopyButton.tsx`, `ui/copyText.ts` | The QR is drawn with react-native-svg from the shared zero-dependency encoder, always dark on white (scanners do not read it inverted). `copyText` is the one place the phone uses the clipboard (RN's own `Clipboard`, deprecated: swap to `@react-native-clipboard/clipboard` there). The two-step screens themselves are `screens/auth/MfaEnrol.tsx` and `MfaChallenge.tsx` (props `onDone`, `onCancel`, `cancelLabel`). |
| Sign-in on an API build | `screens/ApiSignIn.tsx`, `lib/signInHold.ts`, `lib/signInErrors.ts` | `SignIn` hands an API build to `ApiSignIn` (the Supabase screen is untouched). A school is found by its exact address (the API has no search and no login-ID look-up), then ID + password, or an e-mail + password. After the password `continueSignIn()` says what is next and each step is shown in turn: `ChoosePassword` (its API branch asks for the given password too), `MfaEnrol`, `MfaChallenge`, until it answers `open` (the session is committed and App opens through `onSessionChange`) or `refused` (message, back to the form). Until then the token is only HELD in memory (`signInHold.ts`, in front of the keychain store): nothing is written to the keychain and the app does not open on a half sign-in. |
| Theme | `ui/ThemeContext.tsx`, `ui/scheme.ts` | Provider, `useTheme`, `themedStyles`, the pure light/dark decision. |
| Appearance control | `ui/AppearanceSetting.tsx` | The Account section. Radio group, check mark as well as colour. |
| Scale constants | `theme.ts` | `fontSize`, `radius`, `space`, `HIT` (44dp minimum), `motion`. Same in both schemes. |

## Adding a console

A console is one of the things a person can open once signed in: the teacher's own, other staff's, the school's admin console, an organization's, the platform's. One person can hold several (a teacher with admin areas holds two), and a switcher moves between them. To add one:

1. **Decide who holds it, in `packages/shared/src/consoles.ts`.** Add its id to `ConsoleId`, its label, one line and "Back to ..." words to `CONSOLE_INFO`, and the case that returns it from `consolesFor({ role, adminAreas })`. The first console in the list is where the phone opens. Extend `consoles.test.ts` (every role, and when the person can switch).
2. **Add a session type if the person needs more than the staff session has**, as `lib/outsideSession.ts` does for organization and platform administrators, and read it in `App.tsx`'s `readProfile` (the one place that decides who gets what). An account that holds no console and no screens of its own is still signed out with the "not on the phone yet" notice; don't add a console to avoid that without asking.
3. **List its areas in `src/<name>Screens.ts`, from the web console's own list** (`NAV` in `packages/shared/src/auth.ts`), with a blurb and icon for each page and, for a page the phone already has a screen for, the name of that screen (`phone`). `orgScreens.ts`, `platformScreens.ts` and `staffScreens.ts` are the models; their tests check the list against `NAV`, so a page added to the web shows up here and a missing blurb fails the test.
4. **Write `src/<name>Navigation.tsx` on `ConsoleShell`** (`consoleShell.tsx`): its title and context, the list, where each page is on the web, the phone's own screens (`Stack.Screen`s from `consoleStack.ts`, named as each row's `phone`), and what the Account tab shows. A page with no phone screen opens `NotOnPhone`, which names the area and sends the person to the web: that is what makes a console shippable before its screens exist. The school's admin console is older and has its own tabs (`adminNavigation.tsx`).
5. **Render it in `App.tsx`** under the `ConsoleSwitchProvider`, and give its tests the markers `App.test.tsx` uses for the others. Someone who holds more than one console gets the `ConsoleSwitcher` (a Sheet) on the console's home; the check mark and the word "Current" mark where they are.

The fingerprint lock is required only for the school's admin console today. Requiring it for the others is an open decision (FIG-1888), not part of adding a console.

## Writing a component that is right in both schemes

- **In a component:** `const { t, s } = useTheme();` and use `t.appSurface.ink`, `t.status.okBg`, `s.card` as before. Never import `t` or `s` from `theme.ts`; they are not exported, so a stray import will not compile.
- **A stylesheet with colours in it:** `const useStyles = themedStyles(({ t }) => ({ box: { backgroundColor: t.appSurface.card } }));` then `const styles = useStyles();` in the component. Each scheme's sheet is built once.
- **A module-level table of colours** (status to pill colours): `const TONE = perScheme((t) => ({ ok: { bg: t.status.okBg, ink: t.status.okInk } }));` and `TONE[scheme][key]` in the component.
- **A school's accent** (`accentFor(hex).deep`) is dark enough to carry a white label, which is why it cannot be read as text on a dark page. Use it as is for a **fill** (header band, primary button, bubble), and `accentInk(accent)` for the accent as **text, an icon, a spinner or an outline**. In light `accentInk` returns the colour unchanged. Anything that conveys data (a progress bar, a stripe) is ink, not a fill.
- **Every `<Text>` and `<TextInput>` sets its own colour.** Android's default text colour is resolved when a view is created, so unstyled text would keep the old scheme after a live switch. A `<Text>` nested inside another `<Text>` inherits, and should not set one. Do not write `color: x ? y : undefined`: `undefined` erases the colour.
- **Tests for a kit component live in `src/components/Kit<Name>.test.tsx`**, not next to it: Jest ignores `src/ui` (plain-Node helpers there are tested with Vitest, `npm run test:unit`). Import the component from `../ui/<Name>`; `components/kitTestUtils.tsx` has `lucideStandIns()` (lucide ships ES modules Jest does not transform; its icons draw a View with `testID="icon-<Name>"`) and `renderIn("light" | "dark", ui)`. Mock `../ui/useReducedMotion` to test reduced motion. RNTL hides elements marked `importantForAccessibility="no"` from `getBy*`; pass `{ includeHiddenElements: true }` to find a deliberately hidden one.
- **Under the status bar and the gesture line.** Android 15 and later draw the app behind both, whatever `edgeToEdgeEnabled` says (target SDK 36), so a screen has to make room. Use `s.header` for the coloured band at the top of a screen: `useTheme()` already adds the status-bar inset to it, so a screen does nothing. Use `useTabBarStyle()` (`navShared.tsx`) for a tab navigator's `tabBarStyle`: it adds the navigation-bar inset to the fixed bar height. Where the system keeps the app clear of the bars the inset is 0 and nothing changes. Something drawn above the screens at the very top of the window must take that room itself and hand the screens an inset of 0, as `SavedCopyFrame` does. A new full-screen page that is not a coloured header band (sign-in is one) is not covered, and needs its own.
- **Status colours** (`ok`, `warn`, `info`, `muted`, `bad`, `caution`, `live`) mean the same in every school and both schemes; add a token before inventing a hex. Hard-coded hex is for things that are the same in both schemes on purpose: white on an accent fill, signature paper, a map marker, the call screens.

## How dark reaches the parts the app does not draw

- `Appearance.setColorScheme` (React Native) sets Android's night mode for the app, so `Alert` dialogs and text-selection handles follow the pick (seen on the emulator: the dialog is dark). The on-screen keyboard does not: it follows the phone's own setting, which an app cannot override. This needs `AppTheme` to be DayNight (`res/values/styles.xml`), which is why that theme changed.
- `res/values/colors.xml` and `res/values-night/colors.xml` define `app_page`, the window background, so there is no light seam under a screen transition or the keyboard.
- React Navigation's own colours (transition page, tab bar card and edge) come from `NAV_THEME` in `navigation.tsx`.
- The bus map uses `components/mapStyle.ts` (a warm night style) in dark. That is the road map only: satellite photos, when a person switches to them, look the same in both schemes.
- The teacher charts' palette is `components/charts/tokens.ts` (`VIZ`, `BAND_COLORS`), per scheme.
- Following the phone: the app remembers what the phone was set to before it overrode it, so going from Dark back to "Same as phone" is instant instead of waiting for Android to report it.

## Not done on purpose, and why

- **Material You dynamic colour.** Each school's accent is its brand, so the phone's wallpaper colours would replace it. Revisit only if a school asks.
- **A dark splash on the parent app.** Its splash logo is dark green on white and would nearly vanish on dark. It needs a light variant of the logo.
- **Lifting accent fills in dark.** A school's primary buttons stay the school's deep colour with a white label (13:1 or better). On a dark page they are calmer than Material's light-tone buttons. If that is wanted, add an `accentFill` beside `accentInk`.
- **Edge-to-edge and predictive back, haptics, Reanimated.** Unchanged; see the notes in the PR that introduced the kit.

## Checking a change

- `npm run typecheck`, `npm run lint`, `npm run test:unit` (this includes the kit sync test and the contrast tests).
- Look at it in **both** schemes, on an emulator: Account > Appearance, or `adb shell cmd uimode night yes|no` with "Same as phone". Light should be pixel-identical to before for anything you did not mean to change.
