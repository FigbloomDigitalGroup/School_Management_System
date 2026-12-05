// Carries a school's attendance into apps/api: its settings, its registers (morning, then afternoon) and its
// early sign-outs. Called by applySchool after the learners, class placements, classes and terms are in.
//
// The register endpoint takes ONE learner, one day and one session, and it is an upsert: a second post of the same
// register changes nothing (outcome "unchanged"), and a copy older than what the API holds is ignored (outcome
// "stale_ignored", the API keeps the newer mark). So re-sending is always safe. The ledger is kept per CLASS-DAY, not per
// row, so its size follows the number of class-days (thousands), not the number of marks (hundreds of thousands).
import { forTenant, registerBatches, registerBody, shortHash, todayIn } from "./attendance.mjs";

const T = (tenantId) => `/v1/tenants/${tenantId}`;
const MAX_FAILURES_KEPT = 500;

async function inParallel(items, width, fn) {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const item = items[(next += 1) - 1];
        await fn(item);
      }
    }),
  );
}

/**
 * @param {object} ctx  { api, ledger, tenantId, stat, failures, describe, ensure, log, keepLearnersActive, readAttendance, now, concurrency }
 *   readAttendance(session) -> async iterable of the snapshot's register rows for that session (all schools); optional
 * @param {object} plan  the school's plan (plan.attendance, plan.school)
 */
export async function applyAttendance(ctx, plan) {
  const { api, ledger, tenantId, stat, failures, describe, ensure, log, keepLearnersActive, readAttendance, now = () => new Date(), concurrency = 4 } = ctx;
  const att = plan.attendance;
  if (!att) return;

  // ---- settings (PUT is an upsert; the ledger stops a second run changing the "updated" time) ----
  if (att.settings) {
    await ensure("attendance_settings", att.settings.key, async () => {
      await api.request("PUT", `${T(tenantId)}/attendance-settings`, { tenantId, body: att.settings.body });
      return "done";
    });
    log(`  attendance settings: ${stat("attendance_settings").created} set`);
  }
  // An afternoon register is refused while the school's setting is off, so it waits for the settings to be in.
  const settingsIn = !att.settings || ledger.has(att.settings.key);

  // ---- registers ----
  if (readAttendance) {
    for (const session of ["morning", "afternoon"]) {
      const kind = `attendance_${session}`;
      const s = stat(kind);
      const rows = forTenant(readAttendance(session), plan.school.sourceId);
      // What the plan already reported as blocked is not sent and not counted again here.
      const sink = { blocked() {}, warned() {} };
      for await (const batch of registerBatches(rows, att.ctx, session, sink)) {
        if (batch.items.length === 0) continue;
        if (session === "afternoon" && !settingsIn) {
          s.parentFailed += batch.items.length;
          continue;
        }
        if (ledger.get(batch.key) === batch.digest) {
          s.skipped += batch.items.length;
          continue;
        }
        const klass = ledger.get(batch.items[0].classKey);
        let allIn = true;
        await inParallel(batch.items, concurrency, async (item) => {
          const learner = ledger.get(item.learnerKey);
          const term = ledger.get(item.termKey);
          if (!klass || !term || !learner) {
            s.parentFailed += 1;
            keepLearnersActive.add(item.learnerKey);
            allIn = false;
            return;
          }
          const body = registerBody(item, session, { learner, klass, term });
          try {
            const res = await api.request("POST", `${T(tenantId)}/attendance-registers`, {
              tenantId,
              body,
              // The row's own id plus a hash of its content: the same row is the same request, a row that changed in
              // Supabase since an earlier run is a new one (the same key with a different body would be refused).
              idempotencyKey: `mig:attendance:${session}:${item.sourceId}:${shortHash([item.mark, item.note, item.markedAt, item.termKey, item.classKey])}`,
            });
            const outcome = res.body?.outcome;
            // A replay of a key the API still holds answers with what the FIRST request did ("applied"): it is not new.
            if (res.headers?.get?.("idempotent-replayed") === "true") s.adopted += 1;
            else if (outcome === "applied") s.created += 1;
            else if (outcome === "unchanged") s.adopted += 1;
            else if (outcome === "stale_ignored") stat("attendance_newer_on_api").skipped += 1;
            else s.created += 1;
          } catch (e) {
            s.failed += 1;
            allIn = false;
            keepLearnersActive.add(item.learnerKey);
            if (failures.length < MAX_FAILURES_KEPT) failures.push({ kind: kind, key: item.sourceId, ...describe(e) });
          }
        });
        if (allIn) ledger.set(batch.key, batch.digest);
      }
      log(`  attendance ${session}: ${s.created} new, ${s.adopted} already there, ${s.failed} failed`);
    }
  }

  // ---- early sign-outs: only ones from today (see attendance.mjs), and the API dates them itself ----
  for (const so of att.signOuts) {
    const learner = ledger.get(so.learnerKey);
    if (!learner) {
      stat("early_sign_outs").parentFailed += 1;
      continue;
    }
    if (!ledger.has(so.key) && todayIn(att.timezone, now()) !== so.takenOn) {
      // The plan was made on one day and this run is on another: the API would date it to the wrong day.
      stat("early_sign_outs").parentFailed += 1;
      log("  an early sign-out was planned for a day that has passed; run the plan again");
      continue;
    }
    const id = await ensure(
      "early_sign_outs",
      so.key,
      async () =>
        (await api.request("POST", `${T(tenantId)}/early-sign-outs`, {
          tenantId,
          body: { learner_id: learner, ...so.body },
          idempotencyKey: `mig:${so.key}`,
        })).body.sign_out.id,
      { conflictIsDone: true },
    );
    if (!id) keepLearnersActive.add(so.learnerKey);
  }
  if (att.signOuts.length) log(`  early sign-outs: ${stat("early_sign_outs").created} new`);
}
