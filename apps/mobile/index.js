/**
 * @format
 */

// Must be the first import: React Native's built-in URL implementation
// doesn't implement .protocol (throws "URL.protocol is not implemented"),
// which @supabase/supabase-js needs. This replaces the global with a
// spec-compliant one before anything else — including Supabase client
// creation in ./src/lib/client — runs.
import 'react-native-url-polyfill/auto';

// Calls and live classes (FIG-1291): sets up the WebRTC globals LiveKit needs.
import {registerGlobals} from '@livekit/react-native';

import {AppRegistry} from 'react-native';
import App from './App';
import {installPhonePollEnvironment} from './src/lib/pollEnv';
import {startPhoneErrorReporting} from './src/lib/errorReporting';
import {name as appName} from './app.json';

registerGlobals();

// Client error reporting: off unless the build's .env sets ERROR_REPORTING_DSN and a transport exists (FIG-1886).
startPhoneErrorReporting();

// Polling in place of realtime (the API build has no push channel): every poll pauses while the app is in the background.
installPhonePollEnvironment();

AppRegistry.registerComponent(appName, () => App);
