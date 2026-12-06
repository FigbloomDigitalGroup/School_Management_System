// Carries a school's homework, learning materials and announcements into apps/api, in that order. Called by applySchool
// after the classes, subjects and terms are in (and before the archiving).
//
// Safe to run again, three ways. (1) The ledger: a copied record is in it, and is not sent again. (2) Idempotency-Key
// `mig:<kind>:<source id>` on every create the API accepts one on (homework, materials and their publish step; the
// announcement routes take none, so for announcements the ledger and (3) are the only protection). (3) A lost ledger: the
// records the API already holds are matched to the planned ones by what they say (exact content, one for one), not
// duplicated. A record is copied once; an edit made in Supabase afterwards is not carried by a later run.
//
// A draft stays a draft. Only what Supabase had published is published here. Announcements always go in-app only.
import { forTenant } from "./attendance.mjs";
import {
  MAPPERS,
  announcementDigest,
  announcementRequestBody,
  homeworkDigest,
  homeworkRequestBody,
  materialDigest,
  materialRequestBody,
} from "./content.mjs";

const T = (tenantId) => `/v1/tenants/${tenantId}`;

/** One kind, one school: pass 1 counts what is already known, pass 2 creates the rest (a stream read twice, memory flat). */
async function copyKind(ctx, plan, spec) {
  const { api, ledger, tenantId, stat, readContent, log } = ctx;
  const s = stat(spec.kind);
  const rows = () => forTenant(readContent(spec.kind), plan.school.sourceId);
  const mapped = async function* () {
    for await (const row of rows()) {
      const m = MAPPERS[spec.kind](row, plan.content.ctx);
      if (!m.blocked) yield m.item; // what the plan already reported as blocked is not sent and not counted again
    }
  };

  const claimed = new Set();
  let pending = 0;
  for await (const item of mapped()) {
    if (ledger.has(item.key)) claimed.add(ledger.get(item.key));
    else pending += 1;
  }

  // A lost ledger: match what the API holds by content, one for one (never one API record for two planned ones).
  let pool = null;
  if (pending > 0) {
    pool = new Map();
    const existing = await api.listAll(`${T(tenantId)}${spec.listPath}`, spec.envelope, { tenantId });
    for (const e of existing) {
      if (claimed.has(e.id)) continue;
      const d = spec.existingDigest(e);
      if (!pool.has(d)) pool.set(d, []);
      pool.get(d).push(e);
    }
  }

  for await (const item of mapped()) {
    const known = ledger.has(item.key);
    if (known) {
      s.skipped += 1;
    } else {
      const ids = spec.ids(item, ledger);
      if (!ids) {
        s.parentFailed += 1; // the class, subject or term it hangs on is not in the API (see the earlier steps)
        continue;
      }
      const found = pool?.get(spec.plannedDigest(item, ids))?.shift();
      if (found) {
        ledger.set(item.key, found.id);
        s.adopted += 1;
        await spec.afterAdopt?.(item, found);
      } else {
        await ctx.ensure(spec.kind, item.key, () => spec.create(item, ids));
      }
    }
    if (spec.publish && item.publish && ledger.has(item.key)) await spec.publish(item);
  }
  log(`  ${spec.label}: ${s.created} new, ${s.adopted} already there, ${s.failed} failed`);
}

export async function applyContent(ctx, plan) {
  const { api, ledger, tenantId, ensure, readContent } = ctx;
  if (!readContent || !plan.content) return;
  const publishStep = (kind, ledgerKey, path) => async (item) => {
    if (ledger.has(ledgerKey(item))) return;
    await ensure(kind, ledgerKey(item), async () => {
      await api.request("POST", `${T(tenantId)}${path(ledger.get(item.key))}`, { tenantId, idempotencyKey: `mig:${ledgerKey(item)}` });
      return "done";
    });
  };

  await copyKind(ctx, plan, {
    kind: "homework",
    label: "homework",
    listPath: "/homework-items",
    envelope: "homework",
    ids: (item, l) => {
      const ids = { klass: l.get(item.classKey), subject: l.get(item.subjectKey), term: l.get(item.termKey) };
      return ids.klass && ids.subject && ids.term ? ids : null;
    },
    plannedDigest: (item, ids) => homeworkDigest({ class_id: ids.klass, subject_id: ids.subject, title: item.body.title, due_on: item.body.due_on, body: item.body.body }),
    existingDigest: homeworkDigest,
    create: async (item, ids) =>
      (await api.request("POST", `${T(tenantId)}/homework-items`, { tenantId, body: homeworkRequestBody(item, ids), idempotencyKey: `mig:${item.key}` })).body.homework.id,
  });

  await copyKind(ctx, plan, {
    kind: "materials",
    label: "learning materials",
    listPath: "/learning-materials",
    envelope: "materials",
    ids: (item, l) => {
      const ids = { klass: l.get(item.classKey), subject: l.get(item.subjectKey) };
      return ids.klass && ids.subject ? ids : null;
    },
    plannedDigest: (item, ids) =>
      materialDigest({ title: item.body.title, description: item.body.description ?? null, class_id: ids.klass, subject_id: ids.subject, url: item.body.url }),
    existingDigest: materialDigest,
    // An adopted material the API already shows as published needs no publish call.
    afterAdopt: (item, found) => {
      if (found.published_at) ledger.set(`material-published:${item.sourceId}`, "done");
    },
    create: async (item, ids) =>
      (await api.request("POST", `${T(tenantId)}/learning-materials`, { tenantId, body: materialRequestBody(item, ids), idempotencyKey: `mig:${item.key}` })).body.material.id,
    publish: publishStep("materials_published", (item) => `material-published:${item.sourceId}`, (id) => `/learning-materials/${id}/publish`),
  });

  await copyKind(ctx, plan, {
    kind: "announcements",
    label: "announcements",
    listPath: "/communications/announcements",
    envelope: "announcements",
    ids: (item, l) => {
      if (item.audience.kind !== "class") return {};
      const klass = l.get(item.audience.classKey);
      return klass ? { klass } : null;
    },
    plannedDigest: (item, ids) => announcementDigest({ ...item.body, audience: announcementRequestBody(item, ids.klass).audience }),
    existingDigest: announcementDigest,
    afterAdopt: (item, found) => {
      if (found.published_at) ledger.set(`announcement-published:${item.sourceId}`, "done");
    },
    // The announcement routes take no Idempotency-Key (the header is sent and ignored); the ledger and the content match protect a re-run.
    create: async (item, ids) =>
      (await api.request("POST", `${T(tenantId)}/communications/announcements`, {
        tenantId,
        body: announcementRequestBody(item, ids.klass),
        idempotencyKey: `mig:${item.key}`,
      })).body.announcement.id,
    publish: publishStep("announcements_published", (item) => `announcement-published:${item.sourceId}`, (id) => `/communications/announcements/${id}/publish`),
  });
}
