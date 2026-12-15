/**
 * Pure opening-balance planner for the December 2026 clean-start cutover (Point 1).
 * Aggregates Supabase `fee_invoices` per learner in exact integer cents/minor units (never floating point,
 * never rounded) and separates positive balances owed from overpayments/credits and non-whole-shilling rows.
 */

const CURRENCY_KES_COUNTRIES = new Set(["", "KE", "KENYA"]);

function isWholeShillings(cents) {
  return Number.isSafeInteger(cents) && cents % 100 === 0;
}

/**
 * @param {object} input
 * @param {object} input.tenant        Supabase tenant row (`id`, `slug`, `country`)
 * @param {Array}  input.feeInvoices   Supabase `fee_invoices` rows for this school
 * @param {Array}  input.plannedLearners `plan.learners` entries (`sourceId`, `key`, `archive`, `body.admission_no`)
 * @param {Array}  input.blockedLearners `plan.blocked` entries with `kind === 'learner'`
 * @param {object} [input.overrides]   Optional `{ opening_balances: { [admission_no]: { amount_minor, reason? } } }`
 */
export function planOpeningBalances({ tenant, feeInvoices, plannedLearners, blockedLearners = [], overrides = {} }) {
  const country = String(tenant?.country ?? "KE").trim().toUpperCase();
  if (!CURRENCY_KES_COUNTRIES.has(country)) {
    return {
      eligible: false,
      reason: "school_currency_not_kes",
      owed: [],
      credits: [],
      blocked: [{ kind: "opening_balances", sourceId: tenant?.id ?? "unknown", reason: `school_currency_not_kes (${country})` }],
      stats: { learnersWithInvoices: 0, owedCount: 0, owedTotalMinor: 0, creditCount: 0, creditTotalMinor: 0, settledCount: 0, blockedCount: 1 },
    };
  }

  const learnerBySourceId = new Map(
    (plannedLearners ?? []).map((l) => [l.sourceId ?? String(l.key ?? "").replace(/^learner:/, ""), l]),
  );
  const blockedLearnerIds = new Set((blockedLearners ?? []).map((b) => b.sourceId));
  const balanceOverrides = overrides?.opening_balances ?? {};

  const byLearner = new Map();
  for (const inv of feeInvoices ?? []) {
    const sid = inv.student_id;
    if (!sid) continue;
    const total = Number(inv.total_cents ?? 0);
    const paid = Number(inv.paid_cents ?? 0);
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(paid)) {
      byLearner.set(sid, { invalid: true, rawTotal: total, rawPaid: paid });
      continue;
    }
    const prev = byLearner.get(sid);
    if (prev?.invalid) continue;
    byLearner.set(sid, {
      invalid: false,
      netCents: (prev?.netCents ?? 0) + (total - paid),
    });
  }

  const owed = [];
  const credits = [];
  const blocked = [];
  let settledCount = 0;
  let owedTotalMinor = 0;
  let creditTotalMinor = 0;

  for (const [sourceStudentId, agg] of byLearner.entries()) {
    const planned = learnerBySourceId.get(sourceStudentId);
    const admissionNo = planned?.body?.admission_no ?? null;
    const override = admissionNo ? balanceOverrides[admissionNo] : undefined;

    if (agg.invalid && !override) {
      blocked.push({ kind: "opening_balance", sourceId: sourceStudentId, reason: "non_integer_invoice_cents" });
      continue;
    }

    const netCents = override ? Number(override.amount_minor) : agg.netCents;
    if (netCents === 0) {
      settledCount += 1;
      continue;
    }

    if (netCents < 0) {
      const creditMinor = Math.abs(netCents);
      credits.push({
        sourceStudentId,
        learnerKey: planned?.key ?? null,
        creditMinor,
        reason: "overpayment_credit_for_office_review",
      });
      creditTotalMinor += creditMinor;
      continue;
    }

    // Positive balance owed (> 0)
    if (!planned) {
      const reason = blockedLearnerIds.has(sourceStudentId) ? "learner_blocked_in_cutover" : "learner_not_in_snapshot";
      blocked.push({ kind: "opening_balance", sourceId: sourceStudentId, amountMinor: netCents, reason });
      continue;
    }
    if (planned.archive) {
      blocked.push({ kind: "opening_balance", sourceId: sourceStudentId, amountMinor: netCents, reason: "learner_is_archived" });
      continue;
    }
    if (!isWholeShillings(netCents)) {
      blocked.push({
        kind: "opening_balance",
        sourceId: sourceStudentId,
        amountMinor: netCents,
        reason: "non_whole_shilling_balance_requires_override",
      });
      continue;
    }

    owed.push({
      key: `opening_balance:${sourceStudentId}`,
      sourceStudentId,
      learnerKey: planned.key,
      amountMinor: netCents,
      reason: (override?.reason ?? "Opening balance carried forward from 2026").slice(0, 200),
    });
    owedTotalMinor += netCents;
  }

  return {
    eligible: true,
    reason: null,
    owed,
    credits,
    blocked,
    stats: {
      learnersWithInvoices: byLearner.size,
      owedCount: owed.length,
      owedTotalMinor,
      creditCount: credits.length,
      creditTotalMinor,
      settledCount,
      blockedCount: blocked.length,
    },
  };
}
