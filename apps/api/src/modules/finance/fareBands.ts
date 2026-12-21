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

/**
 * What one term charges INSTEAD of the band's usual price. A price left `null` is the band's usual price for that way of travelling, so a
 * school writes down only what differs ("Zone A: usual 3,500 two way, Term 2 3,800"). Only entries with at least one price are listed.
 */
export interface PublicBandTermPrice {
  term_id: string;
  term_label: string;
  academic_year_id: string;
  academic_year_label: string;
  two_way_minor: number | null;
  one_way_minor: number | null;
}

export interface PublicFareBand {
  id: string;
  name: string;
  areas: string;
  /** The band's usual price: what every term charges unless `term_prices` names a different price for it. */
  two_way_minor: number;
  /** `null`: this band has no one-way price, so a one-way rider on it cannot be priced (billing refuses and says so). */
  one_way_minor: number | null;
  active: boolean;
  /** Active stops in this band. */
  stop_count: number;
  /** The terms whose price differs from the usual one, oldest term first. */
  term_prices: PublicBandTermPrice[];
  created_at: string;
  updated_at: string;
}

/** One term's prices as a request states them: the WHOLE state of that term (a price left out or `null` is the usual price; both empty clears the term). */
export interface BandTermPriceInput {
  term_id: string;
  two_way_minor?: number | null;
  one_way_minor?: number | null;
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

function map(r: Row, termPrices: PublicBandTermPrice[]): PublicFareBand {
  return {
    id: r.id,
    name: r.name,
    areas: r.areas,
    two_way_minor: toMinor(r.two_way_minor),
    one_way_minor: r.one_way_minor === null ? null : toMinor(r.one_way_minor),
    active: r.active,
    stop_count: r.stop_count,
    term_prices: termPrices,
    created_at: r.created_at.toISOString(),
    updated_at: r.updated_at.toISOString(),
  };
}

/** The term prices of these bands (only entries with a price), oldest term first, keyed by band id. One read for the whole list. */
async function loadTermPrices(tx: Tx, tenantId: string, bandIds: string[]): Promise<Map<string, PublicBandTermPrice[]>> {
  const out = new Map<string, PublicBandTermPrice[]>();
  if (bandIds.length === 0) return out;
  const res = await tx.query<{
    band_id: string;
    term_id: string;
    term_label: string;
    academic_year_id: string;
    academic_year_label: string;
    two_way_minor: string | null;
    one_way_minor: string | null;
  }>(
    `SELECT bt.band_id, bt.term_id, t.label AS term_label, t.academic_year_id, y.label AS academic_year_label, bt.two_way_minor, bt.one_way_minor
       FROM transport_fare_band_terms bt
       JOIN academic_terms t ON t.tenant_id = bt.tenant_id AND t.id = bt.term_id
       JOIN academic_years y ON y.tenant_id = t.tenant_id AND y.id = t.academic_year_id
      WHERE bt.tenant_id = $1 AND bt.band_id = ANY($2::uuid[]) AND (bt.two_way_minor IS NOT NULL OR bt.one_way_minor IS NOT NULL)
      ORDER BY t.starts_on, t.index, t.id`,
    [tenantId, bandIds],
  );
  for (const r of res.rows) {
    const list = out.get(r.band_id) ?? [];
    list.push({
      term_id: r.term_id,
      term_label: r.term_label,
      academic_year_id: r.academic_year_id,
      academic_year_label: r.academic_year_label,
      two_way_minor: r.two_way_minor === null ? null : toMinor(r.two_way_minor),
      one_way_minor: r.one_way_minor === null ? null : toMinor(r.one_way_minor),
    });
    out.set(r.band_id, list);
  }
  return out;
}

export async function getFareBand(tx: Tx, input: { tenantId: string; bandId: string; lock?: boolean }): Promise<PublicFareBand> {
  const res = await tx.query<Row>(`${SELECT} WHERE b.tenant_id = $1 AND b.id = $2${input.lock ? " FOR UPDATE OF b" : ""}`, [input.tenantId, input.bandId]);
  if (!res.rows[0]) throw notFound("Fare band not found");
  const prices = await loadTermPrices(tx, input.tenantId, [input.bandId]);
  return map(res.rows[0], prices.get(input.bandId) ?? []);
}

export async function listFareBands(tx: Tx, input: { tenantId: string; active?: boolean | null }): Promise<PublicFareBand[]> {
  const res = await tx.query<Row>(`${SELECT} WHERE b.tenant_id = $1 AND ($2::boolean IS NULL OR b.active = $2) ORDER BY b.two_way_minor, lower(b.name), b.id`, [
    input.tenantId,
    input.active ?? null,
  ]);
  const prices = await loadTermPrices(tx, input.tenantId, res.rows.map((r) => r.id));
  return res.rows.map((r) => map(r, prices.get(r.id) ?? []));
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

type TermPriceState = { two: number | null; one: number | null };
type TermPriceEntry = { termId: string; to: TermPriceState };
type TermPriceChange = { termId: string; from: TermPriceState; to: TermPriceState };

const priceOrNull = (value: number | null | undefined, field: string): number | null => (value === null || value === undefined ? null : checkPrice(value, field));

/** The term prices of a request, checked (each term once, each price whole shillings and in range) but not yet written. */
function checkTermPrices(entries: BandTermPriceInput[] | undefined): TermPriceEntry[] {
  const seen = new Set<string>();
  return (entries ?? []).map((e) => {
    if (seen.has(e.term_id)) throw validationError("each term_id may appear once in term_prices");
    seen.add(e.term_id);
    return { termId: e.term_id, to: { two: priceOrNull(e.two_way_minor, "two_way_minor"), one: priceOrNull(e.one_way_minor, "one_way_minor") } };
  });
}

async function assertTermsInSchool(tx: Tx, tenantId: string, termIds: string[]): Promise<void> {
  const res = await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM academic_terms WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [tenantId, termIds]);
  if (res.rows[0]!.n !== new Set(termIds).size) throw validationError("every term_id in term_prices must belong to this school");
}

/**
 * Writes the term prices of one band: each entry is the whole state of that term (a price left empty is the band's usual price; both
 * empty clears the term, by emptying the row, because the application role cannot DELETE). Entries that change nothing are not written.
 * Gives what changed, for the audit event. The caller holds the band's row lock, so two saves of one band never interleave.
 */
async function applyTermPrices(tx: Tx, input: { tenantId: string; actorUserId: string; bandId: string; entries: TermPriceEntry[] }): Promise<TermPriceChange[]> {
  if (input.entries.length === 0) return [];
  await assertTermsInSchool(tx, input.tenantId, input.entries.map((e) => e.termId));
  const current = await tx.query<{ term_id: string; two_way_minor: string | null; one_way_minor: string | null }>(
    `SELECT term_id, two_way_minor, one_way_minor FROM transport_fare_band_terms WHERE tenant_id = $1 AND band_id = $2 AND term_id = ANY($3::uuid[]) FOR UPDATE`,
    [input.tenantId, input.bandId, input.entries.map((e) => e.termId)],
  );
  const have = new Map(current.rows.map((r) => [r.term_id, r]));
  const changes: TermPriceChange[] = [];
  for (const e of input.entries) {
    const row = have.get(e.termId);
    const from: TermPriceState = {
      two: row?.two_way_minor == null ? null : toMinor(row.two_way_minor),
      one: row?.one_way_minor == null ? null : toMinor(row.one_way_minor),
    };
    if (from.two === e.to.two && from.one === e.to.one) continue;
    if (row) {
      await tx.query(
        `UPDATE transport_fare_band_terms SET two_way_minor = $4, one_way_minor = $5, updated_at = now() WHERE tenant_id = $1 AND band_id = $2 AND term_id = $3`,
        [input.tenantId, input.bandId, e.termId, e.to.two, e.to.one],
      );
    } else {
      await tx.query(
        `INSERT INTO transport_fare_band_terms (tenant_id, band_id, term_id, two_way_minor, one_way_minor, created_by) VALUES ($1, $2, $3, $4, $5, $6)`,
        [input.tenantId, input.bandId, e.termId, e.to.two, e.to.one, input.actorUserId],
      );
    }
    changes.push({ termId: e.termId, from, to: e.to });
  }
  return changes;
}

/** The audit form of the changes (only when there are some, so an event without term prices keeps its earlier shape). */
const termPricesDetail = (changes: TermPriceChange[]) =>
  changes.length === 0
    ? {}
    : {
        termPrices: changes.map((c) => ({
          termId: c.termId,
          from: { twoWayMinor: c.from.two, oneWayMinor: c.from.one },
          to: { twoWayMinor: c.to.two, oneWayMinor: c.to.one },
        })),
      };

export async function createFareBand(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    name: string;
    areas?: string;
    two_way_minor: number;
    one_way_minor?: number | null;
    term_prices?: BandTermPriceInput[];
    ip?: string | null;
  },
): Promise<PublicFareBand> {
  const name = checkName(input.name);
  const areas = checkAreas(input.areas ?? "");
  const twoWay = checkPrice(input.two_way_minor, "two_way_minor");
  const oneWay = input.one_way_minor === null || input.one_way_minor === undefined ? null : checkPrice(input.one_way_minor, "one_way_minor");
  const entries = checkTermPrices(input.term_prices);
  try {
    const res = await tx.query<{ id: string }>(
      `INSERT INTO transport_fare_bands (tenant_id, name, areas, two_way_minor, one_way_minor, created_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [input.tenantId, name, areas, twoWay, oneWay, input.actorUserId],
    );
    const termChanges = await applyTermPrices(tx, { tenantId: input.tenantId, actorUserId: input.actorUserId, bandId: res.rows[0]!.id, entries });
    const band = await getFareBand(tx, { tenantId: input.tenantId, bandId: res.rows[0]!.id });
    await recordSecurityEvent(tx, {
      eventType: "finance.transport_fare_band.created",
      actorUserId: input.actorUserId,
      tenantId: input.tenantId,
      detail: { bandId: band.id, name: band.name, twoWayMinor: band.two_way_minor, oneWayMinor: band.one_way_minor, ...termPricesDetail(termChanges) },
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
    term_prices?: BandTermPriceInput[];
    ip?: string | null;
  },
): Promise<PublicFareBand> {
  const entries = checkTermPrices(input.term_prices);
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
  const bandSame = name === before.name && areas === before.areas && twoWay === before.two_way_minor && oneWay === before.one_way_minor && active === before.active;
  if (!bandSame) {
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
  }
  const termChanges = await applyTermPrices(tx, { tenantId: input.tenantId, actorUserId: input.actorUserId, bandId: input.bandId, entries });
  if (bandSame && termChanges.length === 0) return before;
  const band = await getFareBand(tx, { tenantId: input.tenantId, bandId: input.bandId });
  await recordSecurityEvent(tx, {
    eventType: "finance.transport_fare_band.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: {
      bandId: band.id,
      from: { name: before.name, twoWayMinor: before.two_way_minor, oneWayMinor: before.one_way_minor, active: before.active },
      to: { name: band.name, twoWayMinor: band.two_way_minor, oneWayMinor: band.one_way_minor, active: band.active },
      ...termPricesDetail(termChanges),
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
