import { accentFor } from "../../theme";
import { useChild, useChildren, useTenantId } from "../../data";
import { ChildSwitcher } from "../../components/ChildSwitcher";
import { FamilyBehaviourView } from "../../components/FamilyBehaviourView";
import { SubScreen } from "../../components/SubScreen";

/** A parent's view of their selected child's merits, incidents, and conduct points. */
export function ParentBehaviour() {
  const { child, index, setIndex, accent } = useChild();
  const kids = useChildren();
  const tenantId = useTenantId();
  const a = accentFor(accent);
  const tint = index === 0 ? a.deep : a.hex;

  return (
    <SubScreen
      tint={tint}
      title="Behaviour"
      sub={`${child.first}'s merits and conduct record`}
      headerRight={<ChildSwitcher children={kids} index={index} onChange={setIndex} tint={tint} />}
    >
      <FamilyBehaviourView
        studentId={child.id}
        tenantId={tenantId}
        tint={tint}
        emptySubject={`${child.first}'s family`}
      />
    </SubScreen>
  );
}
