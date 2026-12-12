import { demoPhone, type Ctx, type Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Health: the medical settings, sick bay visits across the term (with the medicine given), and a few learner health profiles.
 * Additive: a visit is found by learner + time in, a profile by learner; nothing existing is edited. (A visit this module made but
 * left open, because a run stopped half way, is finished on the next run; that is the only edit it ever makes.)
 *
 * NOTICES. Setting a visit's OUTCOME to home / hospital / admitted tells the learner's guardians who have a live account (an in-app
 * notice and a push), when the school's policy is "serious" (the default; with "all" every outcome tells). Creating a visit and
 * giving medicine tell nobody. So: a learner whose family might have an account (the demo parent Lucy Mwangi, or any guardian with an
 * e-mail) is only ever sent "back to class" or "rest", and only while the policy is "serious"; with any other policy those learners
 * get no visit at all. Medication authorisations and consents (which ask guardians) and the visit notices are never touched.
 * The API stamps who logged a visit from the request, so every visit is logged by the head teacher, not the nurse (who has no login).
 */

type Outcome = "class" | "rest" | "home" | "hospital";
/** What is written for a younger and an older child: the drug as the nurse writes it, and the dose. */
interface Med { young: { drug: string; dose: string }; old: { drug: string; dose: string } }
interface OutcomeDef { o: Outcome; w: number; minutes: [number, number]; referred?: string; followUp?: string }
interface Tmpl {
  complaint: string;
  weight: number;
  band: "any" | "morning" | "games";
  temp?: [number, number];
  pulse: [number, number];
  obs: string;
  assess: string;
  treat: string;
  med?: Med;
  outcomes: OutcomeDef[];
}

const HOSPITAL = "Ridgeview Sub-county Hospital";
const PARACETAMOL: Med = {
  young: { drug: "Paracetamol syrup (120 mg/5 ml)", dose: "5 ml" },
  old: { drug: "Paracetamol tablet (500 mg)", dose: "1 tablet" },
};

const TEMPLATES: Tmpl[] = [
  {
    complaint: "Headache", weight: 8, band: "any", temp: [36.5, 37.2], pulse: [72, 92],
    obs: "Has had a headache since morning; alert and talking normally.",
    assess: "Tension headache, possibly from skipping breakfast or too little water.",
    treat: "Water to drink and rest on the bed for 20 minutes.", med: PARACETAMOL,
    outcomes: [{ o: "class", w: 80, minutes: [20, 35] }, { o: "rest", w: 20, minutes: [50, 90], followUp: "Back to class after lunch." }],
  },
  {
    complaint: "Stomach ache", weight: 6, band: "any", temp: [36.6, 37.4], pulse: [76, 98],
    obs: "Cramping pain low in the stomach; no vomiting.",
    assess: "Mild stomach upset, probably from something eaten.",
    treat: "Warm water, rest and a light snack before going back.",
    med: {
      young: { drug: "Oral rehydration salts", dose: "half a sachet in 100 ml of water" },
      old: { drug: "Oral rehydration salts", dose: "1 sachet in 200 ml of water" },
    },
    outcomes: [
      { o: "class", w: 60, minutes: [20, 40] },
      { o: "rest", w: 30, minutes: [45, 80] },
      { o: "home", w: 10, minutes: [25, 40], followUp: "Parent to take the child to a clinic if the pain comes back." },
    ],
  },
  {
    complaint: "Grazed knee after a fall in games", weight: 6, band: "games", pulse: [78, 100],
    obs: "Grazed knee and palms after a fall during football; walking normally.",
    assess: "Superficial scrape, no deep cut.",
    treat: "Wound washed with clean water and antiseptic, plaster put on.",
    med: {
      young: { drug: "Antiseptic solution", dose: "applied to the wound" },
      old: { drug: "Antiseptic solution", dose: "applied to the wound" },
    },
    outcomes: [{ o: "class", w: 100, minutes: [10, 20] }],
  },
  {
    complaint: "Fever", weight: 5, band: "any", temp: [38.2, 39.2], pulse: [96, 118],
    obs: "Hot to the touch, tired and has mild chills.",
    assess: "Fever with no clear cause; needs a clinic check (malaria or flu possible).",
    treat: "Paracetamol, tepid sponging and plenty of water.", med: PARACETAMOL,
    outcomes: [
      { o: "home", w: 85, minutes: [25, 40], followUp: "Seen at a clinic; return with a note after treatment." },
      { o: "hospital", w: 15, minutes: [30, 45], referred: HOSPITAL, followUp: "Parent to bring the hospital slip on return." },
    ],
  },
  {
    complaint: "Nosebleed", weight: 3, band: "any", pulse: [80, 100],
    obs: "Left nostril bleeding after a knock during play.",
    assess: "Minor nosebleed; it stopped within ten minutes.",
    treat: "Sat leaning forward, soft part of the nose pinched, cold compress.",
    outcomes: [{ o: "class", w: 100, minutes: [15, 25] }],
  },
  {
    complaint: "Twisted ankle in football", weight: 2, band: "games", pulse: [84, 104],
    obs: "Twisted ankle in a tackle; swelling on the outer side and painful to walk on.",
    assess: "Suspected sprain; a fracture is not ruled out.",
    treat: "Ice pack, crepe bandage and foot raised.", med: PARACETAMOL,
    outcomes: [
      { o: "hospital", w: 70, minutes: [25, 40], referred: `${HOSPITAL} (X-ray)`, followUp: "X-ray result and doctor's note to be brought to the school." },
      { o: "home", w: 30, minutes: [25, 40], followUp: "Rest at home; review in three days." },
    ],
  },
  {
    complaint: "Toothache", weight: 2, band: "any", temp: [36.6, 37.3], pulse: [78, 96],
    obs: "Pain in a lower back tooth and a slightly swollen cheek.",
    assess: "Probable cavity; needs a dentist.",
    treat: "Warm salt-water rinse and paracetamol.", med: PARACETAMOL,
    outcomes: [{ o: "home", w: 100, minutes: [20, 35], followUp: "Parent to take the child to a dentist." }],
  },
  {
    complaint: "Dizzy at assembly", weight: 3, band: "morning", pulse: [60, 78],
    obs: "Felt faint while standing at assembly and had not eaten breakfast.",
    assess: "Faintness from hunger and standing in the sun.",
    treat: "Lay down in the shade, sweet drink and a snack.",
    outcomes: [{ o: "rest", w: 70, minutes: [40, 60] }, { o: "class", w: 30, minutes: [25, 40] }],
  },
  {
    complaint: "Eye irritation", weight: 2, band: "any", pulse: [74, 92],
    obs: "Red, watery right eye after dust blew into it.",
    assess: "Dust irritation; no injury to the eye.",
    treat: "Eye rinsed with clean water and rested in the shade.",
    outcomes: [{ o: "class", w: 100, minutes: [10, 20] }],
  },
  {
    complaint: "Cough and sore throat", weight: 3, band: "any", temp: [37.0, 37.8], pulse: [80, 100],
    obs: "Dry cough and a sore throat for two days.",
    assess: "Probably a common cold.",
    treat: "Warm water with honey and a throat lozenge; advised to rest.",
    med: {
      young: { drug: "Warm water with honey", dose: "1 cup" },
      old: { drug: "Throat lozenge", dose: "1 lozenge" },
    },
    outcomes: [{ o: "class", w: 70, minutes: [15, 30] }, { o: "home", w: 30, minutes: [25, 40], followUp: "Rest at home for a day." }],
  },
  {
    complaint: "Itchy rash after lunch", weight: 1, band: "any", temp: [36.8, 37.2], pulse: [88, 104],
    obs: "Raised itchy rash on the arms and neck about 20 minutes after lunch; no trouble breathing.",
    assess: "Possible allergic reaction.",
    treat: "Rash cooled and watched for 30 minutes.",
    outcomes: [{ o: "hospital", w: 100, minutes: [30, 45], referred: HOSPITAL, followUp: "Allergy to be added to the health profile if it is confirmed." }],
  },
];

/** Health profiles: [fields]. The doctor and the emergency contact are added per learner. */
const PROFILES: Array<{ blood_group: "O+" | "A+" | "B+" | "O-" | "AB+" | "A-" | "B-" | "unknown"; allergies: string[]; chronic_conditions: string[]; dietary_notes: string | null; emergency_notes: string | null; medications: string | null; special_needs: string | null }> = [
  { blood_group: "O+", allergies: ["Peanuts"], chronic_conditions: [], dietary_notes: "No peanuts or foods cooked in peanut oil.", emergency_notes: "If the lips or face swell or breathing is hard, call the parent and an ambulance at once.", medications: null, special_needs: null },
  { blood_group: "A+", allergies: ["Dust", "Pollen"], chronic_conditions: ["Asthma (mild)"], dietary_notes: null, emergency_notes: "Sit upright and give the inhaler; call the parent if no better in ten minutes.", medications: "Salbutamol inhaler when wheezing, kept by the class teacher.", special_needs: null },
  { blood_group: "B+", allergies: ["Penicillin"], chronic_conditions: [], dietary_notes: null, emergency_notes: "Tell any doctor about the penicillin allergy.", medications: null, special_needs: null },
  { blood_group: "O-", allergies: [], chronic_conditions: ["Eczema"], dietary_notes: null, emergency_notes: null, medications: "Moisturising cream twice a day.", special_needs: null },
  { blood_group: "AB+", allergies: ["Eggs"], chronic_conditions: [], dietary_notes: "No eggs in meals or snacks.", emergency_notes: null, medications: null, special_needs: null },
  { blood_group: "A-", allergies: [], chronic_conditions: ["Sickle cell trait"], dietary_notes: null, emergency_notes: "Make sure the child drinks plenty of water in hot weather and during games.", medications: null, special_needs: null },
  { blood_group: "B-", allergies: [], chronic_conditions: ["Short-sightedness"], dietary_notes: null, emergency_notes: null, medications: null, special_needs: "Wears glasses; sits in the front row." },
  { blood_group: "O+", allergies: [], chronic_conditions: ["Lactose intolerance"], dietary_notes: "No milk; porridge and tea to be made with water.", emergency_notes: null, medications: null, special_needs: null },
  { blood_group: "unknown", allergies: ["Bee stings"], chronic_conditions: [], dietary_notes: null, emergency_notes: "Watch for swelling or trouble breathing after a sting; call the parent.", medications: null, special_needs: null },
];
const DOCTORS = ["Dr. Mwende Kioko", "Dr. Peter Ochieng", "Dr. Amina Yusuf", "Dr. Susan Waweru"];
const VISIT_COUNT = 34;

type GetFn = (path: string, opts: object) => Promise<any>;

async function readAll(ctx: Ctx, template: string, params: Record<string, string>, key: string, query: Record<string, unknown> = {}): Promise<Row[]> {
  const get = ctx.client.get as unknown as GetFn;
  const out: Row[] = [];
  let cursor: string | undefined;
  do {
    const r = await get(template, { path: { tenantId: ctx.tenantId, ...params }, tenantId: ctx.tenantId, query: { ...query, limit: 200, cursor } });
    out.push(...(r[key] ?? []));
    cursor = r.page?.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

const demoPhoneShape = /^\+254\s?000\s?\d{3}\s?\d{3}$/;
const two = (n: number) => String(n).padStart(2, "0");

const mod: DemoModule = {
  name: "health",
  about: "health: medical settings and sick bay",
  async run(ctx) {
    const get = ctx.client.get as unknown as GetFn;
    let policy: string = "serious";

    // ---------------------------------------------------------------- medical settings
    await ctx.step("medical settings", async () => {
      policy = (await get("/v1/tenants/{tenantId}/health/medical-settings", ctx.t)).settings.notify_guardians;
      if (policy !== "serious") return `policy is "${policy}": left alone (learners whose family may have an account get no visits)`;
      // The same value written down, so the school has its own settings row: guardians are told only of home, hospital and admitted.
      await ctx.client.put("/v1/tenants/{tenantId}/health/medical-settings", { ...ctx.t, body: { notify_guardians: "serious" } });
      return 'notify_guardians = "serious" (the default, now written down)';
    });

    // Learners whose family might have an account must never get an outcome that notifies.
    const riskCache = new Map<string, boolean>();
    const guardiansOf = async (l: Row): Promise<Row[]> =>
      (await get("/v1/tenants/{tenantId}/learners/{learnerId}/guardians", { path: { tenantId: ctx.tenantId, learnerId: l.id }, tenantId: ctx.tenantId, query: { limit: 20 } })).items ?? [];
    const familyMayHaveAccount = async (l: Row): Promise<boolean> => {
      const hit = riskCache.get(l.id);
      if (hit !== undefined) return hit;
      const risky = (await guardiansOf(l)).some((g) => g.full_name === "Lucy Mwangi" || g.email);
      riskCache.set(l.id, risky);
      return risky;
    };

    // ---------------------------------------------------------------- sick bay visits
    await ctx.step("sick bay visits", async () => {
      const days = ctx.schoolDays;
      if (days.length === 0) return "no school days yet: no visits";
      const learners = ctx.learners.filter((l) => ctx.classOf.has(l.id)).sort((a, b) => String(a.admission_no).localeCompare(String(b.admission_no), undefined, { numeric: true }));
      const young = (l: Row) => {
        const c = ctx.classes.find((x) => x.id === ctx.classOf.get(l.id));
        return c?.education_level === "pre_primary" || (c?.education_level === "primary" && Number(c.form_level ?? 9) <= 3);
      };

      interface Plan { key: string; learner: Row; tmpl: Tmpl; out: OutcomeDef; timeIn: string; timeOut: string; temp: number | null; pulse: number; medAt: string }
      const plans: Plan[] = [];
      const usedKeys = new Set<string>();
      const usedDay = new Set<string>();
      const totalWeight = TEMPLATES.reduce((s, t) => s + t.weight, 0);
      for (let i = 0; i < VISIT_COUNT; i++) {
        // a stable template for visit i, weighted
        let r = ctx.rnd("visit-tmpl", i) * totalWeight;
        const tmpl = TEMPLATES.find((t) => (r -= t.weight) < 0) ?? TEMPLATES[0]!;
        const day = days[Math.floor(ctx.rnd("visit-day", i) * days.length)]!;
        const [startMin, endMin] = tmpl.band === "morning" ? [500, 690] : tmpl.band === "games" ? [855, 940] : [500, 930];
        const minute = startMin + Math.floor(ctx.rnd("visit-time", i) * (endMin - startMin));
        const timeIn = `${day}T${two(Math.floor(minute / 60))}:${two(minute % 60)}:00+03:00`;
        let chosen = false;
        // The first few learners come back more often than the rest: a skewed pick.
        for (let attempt = 0; attempt < 10 && !chosen; attempt++) {
          const learner = learners[Math.floor(ctx.rnd("visit-learner", i, attempt) ** 1.7 * learners.length)]!;
          if (usedDay.has(`${learner.id}|${day}`)) continue;
          const risky = await familyMayHaveAccount(learner);
          const allowed = tmpl.outcomes.filter((o) => !risky || (policy === "serious" && (o.o === "class" || o.o === "rest")));
          if (allowed.length === 0) continue;
          let ow = ctx.rnd("visit-outcome", i) * allowed.reduce((s, o) => s + o.w, 0);
          const out = allowed.find((o) => (ow -= o.w) < 0) ?? allowed[0]!;
          const dur = out.minutes[0] + Math.floor(ctx.rnd("visit-dur", i) * (out.minutes[1] - out.minutes[0] + 1));
          const t0 = Date.parse(timeIn);
          const key = `${learner.id}|${new Date(t0).toISOString()}`;
          if (usedKeys.has(key)) continue;
          usedKeys.add(key);
          usedDay.add(`${learner.id}|${day}`);
          plans.push({
            key, learner, tmpl, out, timeIn,
            timeOut: new Date(t0 + dur * 60_000).toISOString(),
            temp: tmpl.temp ? Math.round((tmpl.temp[0] + ctx.rnd("visit-temp", i) * (tmpl.temp[1] - tmpl.temp[0])) * 10) / 10 : null,
            pulse: Math.round(tmpl.pulse[0] + ctx.rnd("visit-pulse", i) * (tmpl.pulse[1] - tmpl.pulse[0])),
            medAt: new Date(t0 + (6 + Math.floor(ctx.rnd("visit-med", i) * 7)) * 60_000).toISOString(),
          });
          chosen = true;
        }
      }

      const existing = await readAll(ctx, "/v1/tenants/{tenantId}/health/sick-bay/visits", {}, "visits", { from: ctx.term.starts_on, to: ctx.term.ends_on });
      const byKey = new Map(existing.map((v) => [`${v.learner_id}|${new Date(v.time_in).toISOString()}`, v]));

      let created = 0, finished = 0, medicines = 0;
      const outcomes: Record<string, number> = {};
      await ctx.pool(plans, 3, async (p) => {
        let visit = byKey.get(p.key);
        if (visit && visit.outcome) return; // there and discharged
        if (!visit) {
          visit = (await ctx.client.post("/v1/tenants/{tenantId}/health/sick-bay/visits", {
            ...ctx.t,
            body: {
              learner_id: p.learner.id, complaint: p.tmpl.complaint, time_in: p.timeIn, temperature_c: p.temp, pulse_bpm: p.pulse,
              observations: p.tmpl.obs, assessment: p.tmpl.assess, treatment: p.tmpl.treat,
            },
          })).visit as Row;
          created++;
        } else finished++;
        const med = p.tmpl.med;
        if (med && (visit.medications ?? []).length === 0) {
          const given = young(p.learner) ? med.young : med.old;
          await ctx.client.post("/v1/tenants/{tenantId}/health/sick-bay/visits/{visitId}/medications", {
            path: { tenantId: ctx.tenantId, visitId: visit.id }, tenantId: ctx.tenantId,
            body: { drug: given.drug, dose: given.dose, given_at: p.medAt },
          });
          medicines++;
        }
        await ctx.client.patch("/v1/tenants/{tenantId}/health/sick-bay/visits/{visitId}", {
          path: { tenantId: ctx.tenantId, visitId: visit.id }, tenantId: ctx.tenantId,
          body: { outcome: p.out.o, time_out: p.timeOut, ...(p.out.referred ? { referred_to: p.out.referred } : {}), ...(p.out.followUp ? { follow_up: p.out.followUp } : {}) },
        });
        outcomes[p.out.o] = (outcomes[p.out.o] ?? 0) + 1;
      });
      return `${created} added, ${finished} finished, ${medicines} medicines given (${plans.length} planned; outcomes of the new ones: ${Object.entries(outcomes).map(([k, v]) => `${k} ${v}`).join(", ") || "none"})`;
    });

    // ---------------------------------------------------------------- learner health profiles
    await ctx.step("health profiles", async () => {
      const chosen = [...ctx.learners].sort((a, b) => ctx.rnd("profile", a.id) - ctx.rnd("profile", b.id)).slice(0, PROFILES.length);
      let made = 0;
      for (const [i, l] of chosen.entries()) {
        let cur: Row | null = null;
        try {
          cur = (await get("/v1/tenants/{tenantId}/health/learners/{learnerId}/profile", { path: { tenantId: ctx.tenantId, learnerId: l.id }, tenantId: ctx.tenantId })).profile ?? null;
        } catch (e) {
          if ((e as { status?: number }).status !== 404) throw e;
        }
        if (cur) continue;
        const g = (await guardiansOf(l))[0];
        const phone = g?.phone && demoPhoneShape.test(String(g.phone)) ? String(g.phone) : demoPhone("emergency", l.id);
        const rel = g?.relationship ? String(g.relationship).replace(/^./, (c) => c.toUpperCase()) : null;
        await ctx.client.put("/v1/tenants/{tenantId}/health/learners/{learnerId}/profile", {
          path: { tenantId: ctx.tenantId, learnerId: l.id }, tenantId: ctx.tenantId,
          body: {
            ...PROFILES[i]!,
            doctor_name: ctx.pick(DOCTORS, "doctor", l.id), doctor_phone: demoPhone("doctor", l.id),
            emergency_name: g?.full_name ?? null, emergency_relationship: rel, emergency_phone: g ? phone : null,
          },
        });
        made++;
      }
      return `${made} added (${chosen.length} planned)`;
    });
  },
};
export default mod;
