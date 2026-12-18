import type { Tx } from "../../db/sql.js";
import { conflict, notFound, validationError } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { pgCode } from "../academics/pgError.js";
import { assertWholeShillings, toMinor } from "./money.js";

/**
 * Transport fare bands (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 2): the school's price list for transport, e.g. "Zone A: 3,500 two
 * way". A stop is put in a band (route_stops.fare_band_id) and a rider's price is their stop's band price for their trip type. The price
 * is money, so the band is read with `resource.finance.read` and changed with `resource.finance.write`; the stop's band is assigned with
 * the transport permission (transport.ts / the stop editor) and audited there.
 */

/** The most a band may charge for one unit (KES 50 million): a transport fee multiplies it by up to 12 months and a line is capped at KES 1 billion. */
export const MAX_BAND_MINOR = 5_000_000_000;

export interface PublicFareBand {
  id: string;
  name: string;
  areas: string;
  two_way_minor: number;
  /** `null`: this band has no one-way price, so a one-way rider on it cannot be priced (billing refuses and says so). */
  one_way_minor: number | null;
  active: boolean;
  /** Active stops in this band. */
  stop_count: number;
  created_at: string;
  updated_at: string;
}

type Row = {
  id: string;
  name: string;
  areas: string;
  two_way_minor: string;
  one_way_minor: string | null;
  active: boolean;
  stop_count: number;
  created_at: Date;
  updated_at: Date;
};

const SELECT = `SELECT b.id, b.name, b.areas, b.two_way_minor, b.one_way_minor, b.active, b.created_at, b.updated_at,
       (SELECT count(*)::int FROM route_stops s WHERE s.tenant_id = b.tenant_id AND s.fare_band_id = b.id AND s.active) AS stop_count
  FROM transport_fare_bands b`;

function map(r: Row): PublicFareBand {
  return {
    id: r.id,
    name: r.name,
    areas: r.areas,
    two_way_minor: toMinor(r.two_way_minor),
    one_way_minor: r.one_way_minor === null ? null : toMinor(r.one_way_minor),
    active: r.active,
    stop_count: r.stop_count,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

export async function getFareBand(tx: Tx, input: { tenantId: string; bandId: string; lock?: boolean }): Promise<PublicFareBand> {
  const res = await tx.query<Row>(`${SELECT} WHERE b.tenant_id = $1 AND b.id = $2${input.lock ? " FOR UPDATE OF b" : ""}`, [input.tenantId, input.bandId]);
  if (!res.rows[0]) throw notFound("Fare band not found");
  return map(res.rows[0]);
}

export async function listFareBands(tx: Tx, input: { tenantId: string; active?: boolean | null }): Promise<PublicFareBand[]> {
  const res = await tx.query<Row>(`${SELECT} WHERE b.tenant_id = $1 AND ($2::boolean IS NULL OR b.active = $2) ORDER BY b.two_way_minor, lower(b.name), b.id`, [
    input.tenantId,
    input.active ?? null,
  ]);
  return res.rows.map(map);
}

function checkName(name: string): string {
  const n = name.trim();
  if (n.length < 1 || n.length > 80) throw validationError("name must be 1-80 characters");
  return n;
}
function checkAreas(areas: string): string {
  const a = areas.trim();
  if (a.length > 1000) throw validationError("areas must be at most 1000 characters");
  return a;
}
function checkPrice(value: number, field: string): number {
  assertWholeShillings(value, field);
  if (value > MAX_BAND_MINOR) throw validationError(`${field} must be at most ${MAX_BAND_MINOR / 100} shillings`);
  return value;
}

export async function createFareBand(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; name: string; areas?: string; two_way_minor: number; one_way_minor?: number | null; ip?: string | null },
): Promise<PublicFareBand> {
  const name = checkName(input.name);
  const areas = checkAreas(input.areas ?? "");
  const twoWay = checkPrice(input.two_way_minor, "two_way_minor");
  const oneWay = input.one_way_minor === null || input.one_way_minor === undefined ? null : checkPrice(input.one_way_minor, "one_way_minor");
  try {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO transport_fare_bands (tenant_id, name, areas, two_way_minor, one_way_minor, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [input.tenantId, name, areas, twoWay, oneWay, input.actorUserId],
    );
    const band = await getFareBand(tx, { tenantId: input.tenantId, bandId: res.rows[0]!.id });
    await recordSecurityEvent(tx, {
      eventType: "finance.transport_fare_band.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { bandId: band.id, name: band.name, twoWayMinor: band.two_way_minor, oneWayMinor: band.one_way_minor },
      ip: input.ip,
    });
    return band;
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("A fare band with this name already exists");
    throw err;
  }
}

export async function updateFareBand(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    bandId: string;
    name?: string;
    areas?: string;
    two_way_minor?: number;
    one_way_minor?: number | null;
    active?: boolean;
    ip?: string | null;
  },
): Promise<PublicFareBand> {
  const before = await getFareBand(tx, { tenantId: input.tenantId, bandId: input.bandId, lock: true });
  const name = input.name !== undefined ? checkName(input.name) : before.name;
  const areas = input.areas !== undefined ? checkAreas(input.areas) : before.areas;
  const twoWay = input.two_way_minor !== undefined ? checkPrice(input.two_way_minor, "two_way_minor") : before.two_way_minor;
  const oneWay = input.one_way_minor === undefined ? before.one_way_minor : input.one_way_minor === null ? null : checkPrice(input.one_way_minor, "one_way_minor");
  const active = input.active ?? before.active;
  if (before.active && !active) {
    // A band in use cannot be switched off: its riders would have no price and billing would refuse the whole term.
    const used = await tx.query<{ stops: number; riders: number }>(
      `SELECT (SELECT count(*)::int FROM route_stops s WHERE s.tenant_id = $1 AND s.fare_band_id = $2 AND s.active) AS stops,
              (SELECT count(*)::int FROM learner_transport lt JOIN route_stops s ON s.tenant_id = lt.tenant_id AND s.id = lt.stop_id
                WHERE lt.tenant_id = $1 AND s.fare_band_id = $2) AS riders`,
      [input.tenantId, input.bandId],
    );
    const { stops, riders } = used.rows[0]!;
    if (stops > 0 || riders > 0) throw conflict(`This band is still used by ${stops} stop(s) and ${riders} rider(s): move them to another band first`);
  }
  if (name === before.name && areas === before.areas && twoWay === before.two_way_minor && oneWay === before.one_way_minor && active === before.active) return before;
  try {
    await tx.query(`UPDATE transport_fare_bands SET name = $3, areas = $4, two_way_minor = $5, one_way_minor = $6, active = $7 WHERE tenant_id = $1 AND id = $2`, [
      input.tenantId,
      input.bandId,
      name,
      areas,
      twoWay,
      oneWay,
      active,
    ]);
  } catch (err) {
    if (pgCode(err) === "23505") throw conflict("A fare band with this name already exists");
    throw err;
  }
  const band = await getFareBand(tx, { tenantId: input.tenantId, bandId: input.bandId });
  await recordSecurityEvent(tx, {
    eventType: "finance.transport_fare_band.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      bandId: band.id,
      from: { name: before.name, twoWayMinor: before.two_way_minor, oneWayMinor: before.one_way_minor, active: before.active },
      to: { name: band.name, twoWayMinor: band.two_way_minor, oneWayMinor: band.one_way_minor, active: band.active },
    },
    ip: input.ip,
  });
  return band;
}

/** A stop may only be put in a band of its own school that is switched on. Shared by the stop editor and the single-stop create. */
export async function assertBandAssignable(tx: Tx, tenantId: string, bandId: string): Promise<void> {
  const res = await tx.query<{ active: boolean }>(`SELECT active FROM transport_fare_bands WHERE tenant_id = $1 AND id = $2`, [tenantId, bandId]);
  if (!res.rows[0]) throw validationError("fare_band_id must be a fare band of this school");
  if (!res.rows[0].active) throw conflict("That fare band is not active");
}
