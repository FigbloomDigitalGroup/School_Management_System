import type { MyClassRow } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";

/**
 * Whether "My classes" offers Promote on this row: only to the CLASS TEACHER of the class (a subject teacher is refused by the API, and the
 * refusal is written to the audit log, so the button is not shown), and only where the Promote window exists for a teacher (`canPromote`:
 * the API build with `setupCapabilities().promoteClass`). On the API a class the person leads carries their own sign-in id as
 * `class_teacher_id` (`apiFetchTeacherClasses`), which is what is compared here.
 */
export function mayPromoteMyClass(c: Pick<MyClassRow, "class_teacher_id">, profileId: string, canPromote: boolean): boolean {
  return canPromote && c.class_teacher_id !== null && c.class_teacher_id === profileId;
}

/** The buttons at the end of a row of "My classes": Attendance and Gradebook for every class, and Promote for the ones the person leads. */
export function TeacherClassActions({ canPromote, onAttendance, onGradebook, onPromote }: {
  canPromote: boolean;
  onAttendance: () => void;
  onGradebook: () => void;
  onPromote: () => void;
}) {
  return (
    <div className="flex justify-end gap-2">
      <Button onClick={onAttendance}>Attendance</Button>
      <Button onClick={onGradebook}>Gradebook</Button>
      {canPromote && <Button onClick={onPromote}>Promote</Button>}
    </div>
  );
}
