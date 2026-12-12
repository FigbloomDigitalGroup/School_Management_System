import { randomUUID } from "node:crypto";
import type { Tx } from "../../db/sql.js";
import { conflict, forbidden, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { hasPermission, requirePermission, type AuthzContext } from "../rbac/authorize.js";
import { userIsClassTeacher } from "./attendance.js";
import type { EducationLevel, Pathway } from "./structure.js";
import { TEACHING_READ } from "./teaching.js";
import { sendPromotionNotices, type NoticeClass, type PromotionNoticeCounts } from "./promotionNotices.js";

/**
 * Class promotion (roadmap W2.15, docs/CLASS-PROMOTION.md): at year end the school moves a class's learners into classes of
 * a LATER academic year and takes the leavers off the roll, in one transaction. Every learner named in the call is an
 * active member of the class; all of them have that membership ended; the movers get a membership in their target
 * class; the leavers are archived (the same change as `POST /learners/{id}/archive`, which also ends every other open
 * membership). A learner not named stays where they are. Nothing is half done: any refusal rolls the whole call back.
 *
 * A learner taken off the roll is a `leaver` (reason `left`: withdrawn from the school) or a `graduate` (reason `graduated`: completed
 * their last class); both are archived the same way and the reason is stored on the learner (migration 148, owner decision of 5 Dec 2026).
 */

/**
 * OWNER QUESTION, NOT DECIDED (docs/CLASS-PROMOTION.md, question 1): may the CLASS TEACHER of a class take learners off the roll (leavers and
 * graduates) when promoting it, without also holding `resource.learner.write` (the People right that archiving a learner needs)?
 * The safe default is NO: a class teacher may move learners only, and is refused (403) if they name anyone to leave or graduate unless they
 * also hold the People right. Set this to `false` to let a class teacher do both. This constant is the only place that decides it.
 * (Someone who holds `resource.academics.write` is not affected: they always need the People right for leavers and graduates, as before.)
 */
export const CLASS_TEACHER_NEEDS_LEARNER_RIGHT_TO_TAKE_OFF_ROLL = true;

/** How the caller may promote this class: `academics` (the Academics right, today's rule) or `class_teacher` (their own class, owner decision of 5 Dec 2026). */
export type PromotionAuthority = "academics" | "class_teacher";

/**
 * Who may promote a class. A holder of `resource.academics.write` may, as before. Otherwise the CLASS TEACHER of this class may: a caller who
 * holds `resource.teaching.read` (a teacher, never a parent, student or driver; the membership must be live, which the sign-in already requires)
 * whose linked, active staff record is recorded as the class teacher of this active class (`userIsClassTeacher`, the rule early sign-outs
 * use). Holding a teaching assignment in the class is not enough: only the class teacher. Everyone else gets the same audited 403 as before,
 * whether the class exists or not. Called BEFORE the body is read.
 */
export async function authorisePromotion(tx: Tx, authz: AuthzContext, classId: string, ip: string | null): Promise<PromotionAuthority> {
  if (await hasPermission(tx, authz, "resource.academics.write")) return "academics";
  if (
    authz.tenantId &&
    (await hasPermission(tx, authz, TEACHING_READ)) &&
    (await userIsClassTeacher(tx, { tenantId: authz.tenantId, userId: authz.userId, classId }))
  ) {
    return "class_teacher";
  }
  await requirePermission(tx, authz, "resource.academics.write", { ip, deferAudit: true });
  throw forbidden("Missing permission"); // not reached: requirePermission has refused; fails closed if it ever did not
}

/**
 * Naming learners to take off the roll (leavers or graduates): archiving a learner needs `resource.learner.write`. A class teacher who
 * does not hold it is refused unless `CLASS_TEACHER_NEEDS_LEARNER_RIGHT_TO_TAKE_OFF_ROLL` is false. Called after the body is parsed, only
 * when it names at least one such learner.
 */
export async function authoriseTakingOffRoll(tx: Tx, authz: AuthzContext, authority: PromotionAuthority, ip: string | null): Promise<void> {
  if (authority === "class_teacher" && !CLASS_TEACHER_NEEDS_LEARNER_RIGHT_TO_TAKE_OFF_ROLL) return;
  await requirePermission(tx, authz, "resource.learner.write", { ip, deferAudit: true });
}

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
  /** Taken off the roll, reason `left` (withdrawn from the school). */
  leavers: string[];
  /** Taken off the roll, reason `graduated` (completed their last class). */
  graduates: string[];
  /** Tell each learner's guardians and the learner's own login what happened (migration 149, docs/CLASS-PROMOTION.md "Family notices"). Absent or false: nobody is told. */
  notify_families?: boolean;
}

export interface PublicPromotion {
  promotion_id: string;
  class_id: string;
  moved: number;
  /** Everyone taken off the roll: `departures.graduated + departures.left`. */
  left: number;
  departures: { graduated: number; left: number };
  destinations: Array<{ class_id: string; count: number }>;
  /** Only when `notify_families` was true: how many notices were written. A count, never a person. */
  notices?: { sent: number };
}

/**
 * The counts of a promotion are fixed by its request: the call either does all of it or none of it. A replay (same
 * Idempotency-Key, same request) is therefore answered from the request, with the id the first call stored. No promotion
 * row exists, and the audit table cannot be read by the API.
 */
export function promotionView(promotionId: string, classId: string, req: PromotionRequest, noticesSent?: number): PublicPromotion {
  const destinations = req.moves.map((m) => ({ class_id: m.to_class_id, count: m.learner_ids.length }));
  return {
    promotion_id: promotionId,
    class_id: classId,
    moved: destinations.reduce((n, d) => n + d.count, 0),
    left: req.leavers.length + req.graduates.length,
    departures: { graduated: req.graduates.length, left: req.leavers.length },
    destinations,
    ...(req.notify_families === true && noticesSent !== undefined ? { notices: { sent: noticesSent } } : {}),
  };
}

/**
 * What an Idempotency-Key is bound to. A call that names no graduates has the same fingerprint as before `graduates` existed (the field is
 * left out), so a retry of an old-shape call is still a retry. Likewise `notify_families` is part of it ONLY when it is true: a call that
 * leaves it out or sends false has the fingerprint it always had, and the same key with `notify_families: true` is a different request (422).
 */
export function promotionFingerprintBody(req: PromotionRequest): Record<string, unknown> {
  const body: Record<string, unknown> = { moves: req.moves, leavers: req.leavers };
  if (req.graduates.length > 0) body.graduates = req.graduates;
  if (req.notify_families === true) body.notify_families = true;
  return body;
}

/**
 * A promotion has no row, so the count of notices it wrote is kept where a replay can read it: in the type recorded with the Idempotency-Key
 * (`class_promotion` when nobody was to be told, `class_promotion:notices=N` when `notify_families` was true). A replay answers the same
 * `notices.sent` as the first call, and writes nothing.
 */
export const PROMOTION_RESOURCE_TYPE = "class_promotion";
export function promotionResourceType(noticesSent: number | undefined): string {
  return noticesSent === undefined ? PROMOTION_RESOURCE_TYPE : `${PROMOTION_RESOURCE_TYPE}:notices=${noticesSent}`;
}
export function noticesSentFromResourceType(resourceType: string): number | undefined {
  const m = /^class_promotion:notices=(\d{1,9})$/.exec(resourceType);
  return m ? Number(m[1]) : undefined;
}

/** Ids compare as lower-case text (the schema accepts either case), so the same learner cannot be named twice by spelling. */
export function normalisePromotionRequest(req: PromotionRequest): PromotionRequest {
  return {
    moves: req.moves.map((m) => ({ to_class_id: m.to_class_id.toLowerCase(), learner_ids: m.learner_ids.map((l) => l.toLowerCase()) })),
    leavers: req.leavers.map((l) => l.toLowerCase()),
    graduates: req.graduates.map((l) => l.toLowerCase()),
    ...(req.notify_families === true ? { notify_families: true } : {}),
  };
}

/**
 * The rules the write and the roster read share, so they cannot disagree (docs/CLASS-PROMOTION.md).
 *  - A TARGET is an ACTIVE class of a LATER academic year: one whose `starts_on` is after the start of the promoted class's year.
 *  - A MEMBER is an ACTIVE learner (not archived: the table's CHECK ties `active` to `archived_at`) with an ACTIVE membership in the class.
 * The member fragments use the parameter positions both queries use: $1 the school, $2 the promoted class.
 */
const targetClassIsActiveSql = (classAlias: string): string => `${classAlias}.active = true`;
const targetYearIsLaterSql = (yearAlias: string, tenantParam: number, sourceYearParam: number): string =>
  `${yearAlias}.starts_on > (SELECT s.starts_on FROM academic_years s WHERE s.tenant_id = $${tenantParam} AND s.id = $${sourceYearParam})`;
const MEMBER_FROM_SQL = `learners l JOIN class_memberships m ON m.tenant_id = l.tenant_id AND m.learner_id = l.id`;
const ACTIVE_MEMBER_OF_CLASS_SQL = `l.tenant_id = $1 AND l.active = true AND m.class_id = $2 AND m.active = true`;

const NOT_MEMBERS = "Some of these learners are not active members of this class. Reload the class and try again.";

export async function promoteClass(
  tx: Tx,
  input: { tenantId: string; classId: string; actorUserId: string; request: PromotionRequest; ip?: string | null },
): Promise<PublicPromotion> {
  const normalised = normalisePromotionRequest(input.request);
  const { moves, leavers, graduates } = normalised;
  const offRoll = [...leavers, ...graduates];
  const learnerIds = [...moves.flatMap((m) => m.learner_ids), ...offRoll];
  if (learnerIds.length === 0) throw validationError("Name at least one learner to move or to take off the roll");
  if (learnerIds.length > PROMOTION_MAX_LEARNERS) throw validationError(`At most ${PROMOTION_MAX_LEARNERS} learners can be promoted in one call`);
  if (new Set(learnerIds).size !== learnerIds.length) throw validationError("A learner can be named only once");
  const targetIds = moves.map((m) => m.to_class_id);
  if (new Set(targetIds).size !== targetIds.length) throw validationError("Each target class can be named only once");
  if (moves.some((m) => m.learner_ids.length === 0)) throw validationError("Each target class needs at least one learner");

  // The class being promoted. A missing id and another school's id are the same 404 (the query is filtered by school).
  const source = await tx.query<{ id: string; active: boolean; academic_year_id: string } & NoticeClass>(
    `SELECT id, active, academic_year_id, name, form_level, education_level FROM classes WHERE tenant_id = $1 AND id = $2 FOR UPDATE`,
    [input.tenantId, input.classId],
  );
  const sourceClass = source.rows[0];
  if (!sourceClass) throw notFound("Class not found");
  if (!sourceClass.active) throw validationError("The class is archived, so it has no learners to promote");

  // The target classes: held with a share lock so a class cannot be archived while learners are being placed in it
  // (archiveClass takes FOR UPDATE and then counts its learners). Years only ever go forward, so two promotions can
  // never wait on each other in a circle.
  const targetClasses = new Map<string, NoticeClass>();
  if (targetIds.length > 0) {
    const targets = await tx.query<{ id: string; active: boolean; later: boolean } & NoticeClass>(
      `SELECT c.id, ${targetClassIsActiveSql("c")} AS active, ${targetYearIsLaterSql("y", 1, 3)} AS later, c.name, c.form_level, c.education_level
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
    for (const t of targets.rows) targetClasses.set(t.id.toLowerCase(), { name: t.name, form_level: t.form_level, education_level: t.education_level });
  }

  // Every learner named is an active member of this class and an active learner. An unknown id, another school's
  // learner, a learner who already moved and a learner who left all get this one answer. The learner rows are locked
  // (in id order) before any membership row, the order `archiveLearner` takes them in.
  const members = await tx.query<{ learner_id: string }>(
    `SELECT l.id AS learner_id
       FROM ${MEMBER_FROM_SQL}
      WHERE ${ACTIVE_MEMBER_OF_CLASS_SQL} AND l.id = ANY($3::uuid[])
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

  if (offRoll.length > 0) {
    // As POST /learners/{id}/archive: the learner leaves the roll and every membership still open ends with it. The reason is stored
    // in the same UPDATE (migration 148): `left` for a leaver, `graduated` for a graduate.
    const archived = await tx.query(
      `UPDATE learners l SET active = false, archived_at = now(), updated_at = now(),
              departure_reason = CASE WHEN l.id = ANY($3::uuid[]) THEN 'graduated' ELSE 'left' END
        WHERE l.tenant_id = $1 AND l.id = ANY($2::uuid[]) AND l.active = true`,
      [input.tenantId, offRoll, graduates],
    );
    if (archived.rowCount !== offRoll.length) throw conflict(NOT_MEMBERS);
    await tx.query(
      `UPDATE class_memberships SET active = false, archived_at = now(), updated_at = now()
        WHERE tenant_id = $1 AND learner_id = ANY($2::uuid[]) AND active = true`,
      [input.tenantId, offRoll],
    );
  }

  // Tell the families, in THIS transaction and after every write above (the recipient function answers only for what this transaction wrote).
  // Any failure rolls the whole promotion back: a silent miss is worse than a retry.
  let notices: PromotionNoticeCounts | undefined;
  if (normalised.notify_families === true) {
    notices = await sendPromotionNotices(tx, {
      tenantId: input.tenantId,
      classId: input.classId,
      actorUserId: input.actorUserId,
      source: { name: sourceClass.name, form_level: sourceClass.form_level, education_level: sourceClass.education_level },
      targets: targetClasses,
      moves,
      leavers,
      graduates,
    });
  }

  const promotionId = randomUUID();
  const view = promotionView(promotionId, input.classId, normalised, notices?.sent);
  // Counts and class ids only: never a learner's name or id. `departures` is the count per reason. `notices` (only when the families were to
  // be told) is the count of notices written, in all and by what happened to the learner.
  await recordSecurityEvent(tx, {
    eventType: "academics.class.promoted",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      promotionId,
      classId: input.classId,
      moved: view.moved,
      left: view.left,
      departures: view.departures,
      destinations: view.destinations.map((d) => ({ classId: d.class_id, count: d.count })),
      ...(notices ? { notices: { sent: notices.sent, ...notices.by_kind } } : {}),
    },
    ip: input.ip,
  });
  return view;
}

// ── The roster read: everything the Promote window needs about a class, in one call ────────────────────────────────────────────────

/** Learners listed by the roster read: the most one promotion call may name. */
export const PROMOTION_ROSTER_MAX_LEARNERS = PROMOTION_MAX_LEARNERS;
/** Target classes listed by the roster read. */
export const PROMOTION_ROSTER_MAX_TARGETS = 500;
/** Later academic years listed by the roster read (a school has a handful). */
export const PROMOTION_ROSTER_MAX_YEARS = 100;

/** A class as the Promote window needs it: names and structure only (no class teacher, no timestamps). */
export interface PromotionRosterClass {
  id: string;
  name: string;
  academic_year_id: string;
  education_level: EducationLevel | null;
  form_level: number | null;
  pathway: Pathway | null;
  stream: string | null;
  room: string | null;
}

export interface PromotionRosterYear {
  id: string;
  label: string;
  starts_on: string;
  ends_on: string;
  is_current: boolean;
}

/** A learner as the Promote window needs it: who to show, nothing else (no gender, date of birth, health, guardian, contact or fee data). */
export interface PromotionRosterLearner {
  id: string;
  full_name: string;
  admission_no: string;
}

export interface PromotionRoster {
  class: PromotionRosterClass;
  current_academic_year_id: string | null;
  years: PromotionRosterYear[];
  targets: PromotionRosterClass[];
  learners: PromotionRosterLearner[];
  /** True when more than the limits above exist: the lists are then the first ones only. */
  truncated: boolean;
}

const ROSTER_CLASS_COLS = (alias: string): string =>
  `${alias}.id, ${alias}.name, ${alias}.academic_year_id, ${alias}.education_level, ${alias}.form_level, ${alias}.pathway, ${alias}.stream, ${alias}.room`;

/**
 * What the Promote window shows for one class: the class, the school's current year, the years after the class's year, the ACTIVE classes
 * of those years (the targets `promoteClass` accepts, by the same rules) and the ACTIVE learners of the class (the learners
 * `promoteClass` accepts). The caller has been authorised by `authorisePromotion` BEFORE this runs. A class that is not in this school is
 * the same 404 as in the write; an archived class is the write's 400 (it has nobody to promote). Nothing is written and nothing is locked.
 */
export async function getPromotionRoster(tx: Tx, input: { tenantId: string; classId: string }): Promise<PromotionRoster> {
  const source = await tx.query<PromotionRosterClass & { active: boolean }>(
    `SELECT ${ROSTER_CLASS_COLS("c")}, c.active FROM classes c WHERE c.tenant_id = $1 AND c.id = $2`,
    [input.tenantId, input.classId],
  );
  const own = source.rows[0];
  if (!own) throw notFound("Class not found");
  if (!own.active) throw validationError("The class is archived, so it has no learners to promote");
  const { active: _active, ...ownClass } = own;

  const current = await tx.query<{ id: string }>(`SELECT id FROM academic_years WHERE tenant_id = $1 AND is_current = true LIMIT 1`, [input.tenantId]);

  const yearRows = await tx.query<PromotionRosterYear>(
    `SELECT y.id, y.label, to_char(y.starts_on, 'YYYY-MM-DD') AS starts_on, to_char(y.ends_on, 'YYYY-MM-DD') AS ends_on, y.is_current
       FROM academic_years y
      WHERE y.tenant_id = $1 AND ${targetYearIsLaterSql("y", 1, 2)}
      ORDER BY y.starts_on, y.id
      LIMIT ${PROMOTION_ROSTER_MAX_YEARS + 1}`,
    [input.tenantId, ownClass.academic_year_id],
  );
  const years = yearRows.rows.slice(0, PROMOTION_ROSTER_MAX_YEARS);

  const targetRows = years.length === 0
    ? []
    : (
        await tx.query<PromotionRosterClass>(
          `SELECT ${ROSTER_CLASS_COLS("c")}
             FROM classes c
             JOIN academic_years y ON y.tenant_id = c.tenant_id AND y.id = c.academic_year_id
            WHERE c.tenant_id = $1 AND ${targetClassIsActiveSql("c")} AND ${targetYearIsLaterSql("y", 1, 2)}
              AND c.academic_year_id = ANY($3::uuid[])
            ORDER BY y.starts_on, y.id, lower(c.name), c.id
            LIMIT ${PROMOTION_ROSTER_MAX_TARGETS + 1}`,
          [input.tenantId, ownClass.academic_year_id, years.map((y) => y.id)],
        )
      ).rows;

  const learnerRows = await tx.query<PromotionRosterLearner>(
    `SELECT l.id, l.full_name, l.admission_no
       FROM ${MEMBER_FROM_SQL}
      WHERE ${ACTIVE_MEMBER_OF_CLASS_SQL}
      ORDER BY lower(l.full_name), l.id
      LIMIT ${PROMOTION_ROSTER_MAX_LEARNERS + 1}`,
    [input.tenantId, input.classId],
  );

  return {
    class: ownClass,
    current_academic_year_id: current.rows[0]?.id ?? null,
    years,
    targets: targetRows.slice(0, PROMOTION_ROSTER_MAX_TARGETS),
    learners: learnerRows.rows.slice(0, PROMOTION_ROSTER_MAX_LEARNERS),
    truncated:
      yearRows.rows.length > PROMOTION_ROSTER_MAX_YEARS ||
      targetRows.length > PROMOTION_ROSTER_MAX_TARGETS ||
      learnerRows.rows.length > PROMOTION_ROSTER_MAX_LEARNERS,
  };
}
