import type { ComponentProps } from "react";
import { ApiSignIn } from "./ApiSignIn";

/**
 * The sign-in screen: ApiSignIn (a school's address, a login ID or an e-mail, then the steps the API asks for). Kept as its own
 * name because App.tsx and the tests import `SignIn`.
 */
export function SignIn(props: ComponentProps<typeof ApiSignIn> = {}) {
  return <ApiSignIn {...props} />;
}
