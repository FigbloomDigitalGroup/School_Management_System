import { type ClassGroup } from "@figbloom/shared";
import { PromoteClassOnApi } from "./PromoteClassOnApi";

type PromoteClassProps = {
  sourceClass: ClassGroup;
  allClasses: ClassGroup[];
  tenantId: string;
  authorId: string;
  onClose: () => void;
  onDone: () => void;
};

/**
 * The Promote window. A class is promoted by one call into classes of a later academic year (PromoteClassOnApi.tsx).
 */
export function PromoteClass(props: PromoteClassProps) {
  return <PromoteClassOnApi sourceClass={props.sourceClass} tenantId={props.tenantId} onClose={props.onClose} onDone={props.onDone} />;
}
