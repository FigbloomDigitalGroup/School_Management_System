import type { Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Office: staff leave and the visitors' gate book. This module WRITES NOTHING, on purpose; it reads what is there and says why.
 *
 * Leave (POST /leave-requests): the request is always the CALLER's own (the body has no staff member), and a database rule refuses a
 * staff member reviewing their own leave. The head teacher is the only person the seeder can sign in as, and the only other staff
 * with a login (the demo teacher and the bursar) cannot be signed in as. So the only thing the API would allow is a pending request
 * of the head teacher's own that nobody could ever approve or decline: a trap on the leave-to-approve page, not demo data.
 *
 * Gate visits (POST /gate-visits): arrived_at is the database's now(), and so are reception_at / with_host_at / left_at when a
 * visit is advanced. The body cannot date a visit, so 30 to 50 visits "across the term" would all arrive and leave within the same
 * minute of the day the seeder runs (after the term, and perhaps in a holiday), which breaks the rule that records must be dated
 * inside the term. Nothing is created.
 */
const mod: DemoModule = {
  name: "office",
  about: "office: staff leave and the visitors' gate book (reads only: the API cannot date these)",
  async run(ctx) {
    const get = ctx.client.get as unknown as (path: string, opts: object) => Promise<any>;

    await ctx.step("staff leave", async () => {
      const r = await get("/v1/tenants/{tenantId}/leave-requests", { ...ctx.t, query: { limit: 200 } });
      const rows = (r.leave_requests ?? []) as Row[];
      const by = (s: string) => rows.filter((x) => x.status === s).length;
      return `skipped: a request is always the caller's own and nobody else can be signed in as to approve it (${rows.length} there: ${by("pending")} pending, ${by("approved")} approved, ${by("declined")} declined)`;
    });

    await ctx.step("gate visits", async () => {
      const r = await get("/v1/tenants/{tenantId}/gate-visits", { ...ctx.t, query: { limit: 200 } });
      const rows = (r.visits ?? []) as Row[];
      return `skipped: a visit cannot be dated (arrival and sign-out are the time of the call), so none can sit inside the term (${rows.length} there, ${rows.filter((v) => v.status !== "left").length} still in)`;
    });
  },
};
export default mod;
