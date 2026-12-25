import type { ReactNode } from "react";
import { Link } from "react-router-dom";

/**
 * The name of a figure that opens the entries behind it (a line of the Income and expenditure report, a category of the budget), drawn as a learner's
 * name that opens their card is (LearnerName). With nothing behind it, it is plain text.
 */
export function EntriesLink({ to, children }: { to: string | null; children: ReactNode }) {
  if (to === null) return <>{children}</>;
  return (
    <Link to={to} className="font-medium text-forest underline decoration-[#9DB5A6] decoration-dotted underline-offset-[3px] hover:decoration-current hover:decoration-solid focus-visible:decoration-solid">
      {children}
    </Link>
  );
}
