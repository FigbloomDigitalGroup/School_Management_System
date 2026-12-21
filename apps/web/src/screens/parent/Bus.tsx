import { ApiParentBus } from "./ApiBus";

/**
 * The family view: every one of this parent's children's buses on one map,
 * each in its own colour with that child's stop pinned, and a card per child
 * under the map saying how long until their bus gets there — no switching between children.
 * Only their own children's buses: other buses' routes would show where other
 * families' children are picked up. RLS enforces that too, not just this page.
 */
/** On the new API the page is ApiBus.tsx (the family read has no route stops or live feed); on Supabase it is the live map below. */
export function ParentBus() {
  return <ApiParentBus />;
}
