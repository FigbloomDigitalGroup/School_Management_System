// Optional build settings (src/env.ts). react-native-dotenv replaces `process.env.*` with the values in .env while
// bundling.
declare const process: { env: { API_URL?: string; ERROR_REPORTING_DSN?: string } };
