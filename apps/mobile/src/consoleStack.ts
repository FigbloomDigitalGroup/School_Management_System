import { createNativeStackNavigator } from "@react-navigation/native-stack";

/**
 * The one native stack the console shells share, so a console's own file can add `Stack.Screen`s for the phone's screens
 * (consoleShell.tsx puts them in its Home stack) without making a second navigator of its own.
 */
export const Stack = createNativeStackNavigator();
