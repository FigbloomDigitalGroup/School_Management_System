import { randomUUID } from "node:crypto";
import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";

/**
 * Class promotion (roadmap W2.15, docs/CLASS-PROMOTION.md): at year end the school moves a class's learners into classes of
 * a LATER academic year and takes the leavers off the roll, in one transaction. Every learner named in the call is an
 * active member of the class; all of them have that membership ended; the movers get a membership in their target
 * class; the leavers are archived (the same change as `POST /learners/{id}/archive`, which also ends every other open
 * membership). A learner not named stays where they are. Nothing is half done: any refusal rolls the whole call back.
 */

/** Learners named in one call (movers and leavers together). The web client's 64 KiB body limit is far above this. */
export const PROMOTION_MAX_LEARNERS = 500;
/** Different target classes in one call. */
export const PROMOTION_MAX_DESTINATIONS = 50;

export interface PromotionMove {
  to_class_id: string;
  learner_ids: string[];
}

export interface PromotionRequest {
  moves: PromotionMove[];
  leavers: string[];
}

export interface PublicPromotion {
  promotion_id: string;
  class_id: string;
  moved: number;
  left: number;
  destinations: Array<{ class_id: string; count: number }>;
}

/**
 * The counts of a promotion are fixed by its request: the call either does all of it or none of it. A replay (same
 * Idempotency-Key, same request) is therefore answered from the request, with the id the first call stored. No promotion
 * row exists, and the audit table cannot be read by the API.
 */
export function promotionView(promotionId: string, classId: string, req: PromotionRequest): PublicPromotion {
  const destinations = req.moves.map((m) => ({ class_id: m.to_class_id, count: m.learner_ids.length }));
  return {
    promotion_id: promotionId,
    class_id: classId,
    moved: destinations.reduce((n, d) => n + d.count, 0),
    left: req.leavers.length,
    destinations,
  };
}

/** Ids compare as lower-case text (the schema accepts either case), so the same learner cannot be named twice by spelling. */
export function normalisePromotionRequest(req: PromotionRequest): PromotionRequest {
  return {
    moves: req.moves.map((m) => ({ to_class_id: m.to_class_id.toLowerCase(), learner_ids: m.learner_ids.map((l) => l.toLowerCase()) })),
    leavers: req.leavers.map((l) => l.toLowerCase()),
  };
}

const NOT_MEMBERS = "Some of these learners are not active members of this class. Reload the class and try again.";

export async function promoteClass(
  tx: Tx,
  input: { tenantId: string; classId: string; actorUserId: string; request: PromotionRequest; ip?: string | null },
): Promise<PublicPromotion> {
  const { moves, leavers } = normalisePromotionRequest(input.request);
  const learnerIds = [...moves.flatMap((m) => m.learner_ids), ...leavers];
  if (learnerIds.length === 0) throw validationError("Name at least one learner to move or to take off the roll");
  if (learnerIds.length > PROMOTION_MAX_LEARNERS) throw validationError(`At most ${PROMOTION_MAX_LEARNERS} learners can be promoted in one call`);
  if (new Set(learnerIds).size !== learnerIds.length) throw validationError("A learner can be named only once");
  const targetIds = moves.map((m) => m.to_class_id);
  if (new Set(targetIds).size !== targetIds.length) throw validationError("Each target class can be named only once");
  if (moves.some((m) => m.learner_ids.length === 0)) throw validationError("Each target class needs at least one learner");

  // The class being promoted. A missing id and another school's id are the same 404 (the query is filtered by school).
  const source = await tx.query<{ id: string; active: boolean; academic_year_id: string }>(
    `SELECT id, active, academic_year_id FROM classes WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.classId],
  );
  const sourceClass = source.rows[0];
  if (!sourceClass) throw notFound("Class not found");
  if (!sourceClass.active) throw validationError("The class is archived, so it has no learners to promote");

  // The target classes: held with a share lock so a class cannot be archived while learners are being placed in it
  // (archiveClass takes FOR UPDATE and then counts its learners). Years only ever go forward, so two promotions can
  // never wait on each other in a circle.
  if (targetIds.length > 0) {
    const targets = await tx.query<{ id: string; active: boolean; later: boolean }>(
      `SELECT c.id, c.active,
              y.starts_on > (SELECT s.starts_on FROM academic_years s WHERE s.tenant_id = $1 AND s.id = $3) AS later
         FROM classes c
         JOIN academic_years y ON y.tenant_id = c.tenant_id AND y.id = c.academic_year_id
        WHERE c.tenant_id = $1 AND c.id = ANY($2::uuid[])
        ORDER BY c.id
          FOR SHARE OF c`,
      [input.tenantId, targetIds, sourceClass.academic_year_id],
    );
    if (targets.rows.length !== targetIds.length || targets.rows.some((t) => !t.active)) {
      throw validationError("Every class to move learners into must be an active class of this school");
    }
    if (targets.rows.some((t) => !t.later)) {
      throw validationError("Learners can only be promoted into a class of a later academic year than the class they are in");
    }
  }

  // Every learner named is an active member of this class and an active learner. An unknown id, another school's
  // learner, a learner who already moved and a learner who left all get this one answer. The learner rows are locked
  // (in id order) before any membership row, the order `archiveLearner` takes them in.
  const members = await tx.query<{ learner_id: string }>(
    `SELECT l.id AS learner_id
       FROM learners l
       JOIN class_memberships m ON m.tenant_id = l.tenant_id AND m.learner_id = l.id
      WHERE l.tenant_id = $1 AND l.active = true AND l.id = ANY($3::uuid[])
        AND m.class_id = $2 AND m.active = true
      ORDER BY l.id
        FOR UPDATE OF l`,
    [input.tenantId, input.classId, learnerIds],
  );
  if (members.rows.length !== learnerIds.length) throw conflict(NOT_MEMBERS);

  const moverIds = moves.flatMap((m) => m.learner_ids);
  const moverTargets = moves.flatMap((m) => m.learner_ids.map(() => m.to_class_id));

  // A learner who already has a class in the target's year cannot get a second one (one open membership per learner per year).
  if (moverIds.length > 0) {
    const clash = await tx.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM unnest($2::uuid[], $3::uuid[]) AS u (learner_id, class_id)
         JOIN classes c ON c.tenant_id = $1 AND c.id = u.class_id
         JOIN class_memberships m ON m.tenant_id = $1 AND m.learner_id = u.learner_id
          AND m.academic_year_id = c.academic_year_id AND m.active = true`,
      [input.tenantId, moverIds, moverTargets],
    );
    const n = clash.rows[0]?.n ?? 0;
    if (n > 0) throw conflict(`${n} of these learners already ${n === 1 ? "has" : "have"} a class in the year they would move to`);
  }

  // End the membership in this class for everyone named.
  const ended = await tx.query(
    `UPDATE class_memberships SET active = false, archived_at = now(), updated_at = now()
      WHERE tenant_id = $1 AND class_id = $2 AND active = true AND learner_id = ANY($3::uuid[])`,
    [input.tenantId, input.classId, learnerIds],
  );
  if (ended.rowCount !== learnerIds.length) throw conflict(NOT_MEMBERS);

  if (moverIds.length > 0) {
    try {
      await tx.query(
        `INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id, created_by)
         SELECT $1, u.learner_id, u.class_id, c.academic_year_id, $4
           FROM unnest($2::uuid[], $3::uuid[]) WITH ORDINALITY AS u (learner_id, class_id, ord)
           JOIN classes c ON c.tenant_id = $1 AND c.id = u.class_id
          ORDER BY u.ord`,
        [input.tenantId, moverIds, moverTargets, input.actorUserId],
      );
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "23505") throw conflict("Some of these learners already have a class in the year they would move to");
      if (code === "23514") throw validationError("Class membership rejected");
      throw err;
    }
  }

  if (leavers.length > 0) {
    // As POST /learners/{id}/archive: the learner leaves the roll and every membership still open ends with it.
    const archived = await tx.query(
      `UPDATE learners SET active = false, archived_at = now(), updated_at = now()
        WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND active = true`,
      [input.tenantId, leavers],
    );
    if (archived.rowCount !== leavers.length) throw conflict(NOT_MEMBERS);
    await tx.query(
      `UPDATE class_memberships SET active = false, archived_at = now(), updated_at = now()
        WHERE tenant_id = $1 AND learner_id = ANY($2::uuid[]) AND active = true`,
      [input.tenantId, leavers],
    );
  }

  const promotionId = randomUUID();
  const view = promotionView(promotionId, input.classId, { moves, leavers });
  // Counts and class ids only: never a learner's name or id.
  await recordSecurityEvent(tx, {
    eventType: "academics.class.promoted",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      promotionId,
      classId: input.classId,
      moved: view.moved,
      left: view.left,
      destinations: view.destinations.map((d) => ({ classId: d.class_id, count: d.count })),
    },
    ip: input.ip,
  });
  return view;
}
