import { accentFor } from "../../theme";
import { useStudentData } from "../../studentData";
import { FamilyBehaviourView } from "../../components/FamilyBehaviourView";
import { SubScreen } from "../../components/SubScreen";

/** A learner's own conduct record: merits, shared notes, and points balance. */
export function StudentBehaviour() {
  const { data, accent, tenantId } = useStudentData();
  const tint = accentFor(accent).deep;

  return (
    <SubScreen tint={tint} title="Behaviour" sub="Your merits and conduct record">
      <FamilyBehaviourView
        studentId={data.studentId}
        tenantId={tenantId}
        tint={tint}
        emptySubject="you"
      />
    </SubScreen>
  );
}
