import { type ClassGroup } from "@figbloom/shared";
import { PromoteClassOnApi } from "./PromoteClassOnApi";

const GRADUATE = "GRADUATE";
const WITHDRAWN = "WITHDRAWN";
const LEAVING = new Set([GRADUATE, WITHDRAWN]);

type PromoteClassProps = {
  sourceClass: ClassGroup;
  allClasses: ClassGroup[];
  tenantId: string;
  authorId: string;
  onClose: () => void;
  onDone: () => void;
};

/**
 * The Promote window. On the API build a class is promoted by one call into classes of a later academic year (PromoteClassOnApi.tsx); on
 * Supabase it is the window below, exactly as it was.
 */
export function PromoteClass(props: PromoteClassProps) {
  return <PromoteClassOnApi sourceClass={props.sourceClass} tenantId={props.tenantId} onClose={props.onClose} onDone={props.onDone} />;
}
