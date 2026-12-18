import { apiListFareBands, type ApiFareBand } from "@figbloom/shared";

/**
 * Every fare band of the school, switched-on and switched-off, for the pickers in Fleet. Fare bands are money (the Fees right), while Fleet needs
 * only the Transport right, so a person who cannot read them gets null and the pickers are left out; nothing in Fleet breaks.
 */
export async function loadAllFareBands(tenantId: string): Promise<ApiFareBand[] | null> {
  try {
    const [on, off] = await Promise.all([apiListFareBands(tenantId, true), apiListFareBands(tenantId, false)]);
    return [...on, ...off];
  } catch {
    return null;
  }
}
