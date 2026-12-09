import { addDays, dow, type Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Stores: the school's stock register (textbooks, stationery, lab and sports kit, uniforms, kitchen food, cleaning, first-aid
 * supplies, ICT assets with tags) and what moved through it this term: deliveries with a supplier and a price, the kitchen's
 * daily and weekly use with the meals served, hand-outs to classes, a few breakages and stock-take corrections. All dated
 * inside the term, so the stock levels, usage, spend-by-month, cost-per-meal, headcount and flags reports all have real figures.
 *
 * Idempotent: an item is looked up by name; a movement by (item, kind, day, purpose or delivery note). The plan is
 * deterministic (ctx.rnd), so a second run finds every movement already there.
 *
 * Deliberately NOT done: issuing anything to a learner (an issue can add a charge to the learner's invoice, and an issue is
 * stamped with today, not a day of the term). Hand-outs are recorded as "used" movements with the class as the purpose.
 * Sick-bay medicine is left to the health module (a hand-recorded medicine use would count twice next to a sick-bay visit);
 * only first-aid supplies (plasters, gloves, antiseptic) are kept here.
 *
 * What the flags report finds in this data, on purpose: one day the kitchen used far more maize flour than the meals served
 * explain, a slow creep in beans per head over the last month, a stock-take that found rice short, a delivery of cooking oil
 * priced well above the usual, a week of heavy printing at exam time, and stock at or below its reorder level.
 */

type Category = "textbooks" | "furniture" | "lab_equipment" | "sports" | "ict" | "uniforms" | "music" | "kitchen" | "stationery" | "tools" | "medical" | "other";
type Condition = "new" | "good" | "fair" | "poor" | "broken";
type Kind = "received" | "used" | "wasted" | "adjusted";

interface ItemDef {
  name: string;
  category: Category;
  tracking: "stock" | "asset";
  unit?: string;
  consumable?: boolean;
  /** Stock on the shelf when the register starts (carried over). */
  open?: number;
  reorder?: number;
  /** Price of one unit, in cents. */
  price?: number;
  location: string;
  condition?: Condition;
  tag?: string;
  purchasedOn?: string;
  notes?: string;
}

interface Mv {
  item: string;
  kind: Kind;
  day: string;
  qty: number;
  cost?: number;
  supplier?: string;
  reference?: string;
  purpose?: string;
  meals?: number;
  note?: string;
}

const RVGM = "Rift Valley Grain Millers Ltd";
const KIVULI = "Kivuli Wholesalers";
const WAKULIMA = "Wakulima Fresh Produce";
const BOOKS = "Nakuru Booksellers & Stationers";
const BIDII = "Bidii Office Supplies";
const RAFIKI = "Rafiki Sports Outfitters";
const DIGITECH = "Digitech Nakuru";

/** Kitchen foods: the cook's store. `days` are ISO weekdays (1 = Monday) with a daily record; `weekly` foods are recorded on the week's last school day. */
interface Food {
  name: string;
  unit: string;
  days?: number[];
  /** Per meal served (daily) or per meal served over the whole week (weekly), in the unit. */
  rate: number;
  /** A fixed weekly amount instead of a rate. */
  fixedWeekly?: number;
  deliver: number[];
  step: number;
  supplier: string;
  price: number;
  open: number;
  reorder?: number;
  /** Stock kept beyond the next delivery's need (defaults to the reorder level, or 3 kg). */
  buffer?: number;
}

const FOODS: Food[] = [
  { name: "Maize flour (unga)", unit: "kg", days: [1, 4], rate: 0.14, deliver: [1], step: 90, supplier: RVGM, price: 7600, open: 100, reorder: 45 },
  { name: "Rice (pishori)", unit: "kg", days: [2, 5], rate: 0.12, deliver: [1], step: 50, supplier: KIVULI, price: 15000, open: 60, reorder: 35 },
  { name: "Dry beans (rosecoco)", unit: "kg", days: [1, 2, 4, 5], rate: 0.095, deliver: [1], step: 50, supplier: RVGM, price: 16500, open: 80, reorder: 40 },
  { name: "Dry maize (githeri)", unit: "kg", days: [3], rate: 0.13, deliver: [1], step: 50, supplier: RVGM, price: 7000, open: 40, reorder: 25 },
  { name: "Cooking oil", unit: "litres", rate: 0.035, deliver: [1], step: 20, supplier: KIVULI, price: 31000, open: 40, reorder: 18 },
  { name: "Sugar", unit: "kg", rate: 0.025, deliver: [1], step: 50, supplier: KIVULI, price: 18000, open: 30, reorder: 15 },
  { name: "Porridge flour (wimbi mix)", unit: "kg", rate: 0.03, deliver: [1], step: 25, supplier: RVGM, price: 12500, open: 25, reorder: 12 },
  { name: "Iodised salt", unit: "kg", rate: 0, fixedWeekly: 3, deliver: [1], step: 25, supplier: KIVULI, price: 6000, open: 25, reorder: 6 },
  { name: "Kale (sukuma wiki)", unit: "kg", days: [1, 3, 5], rate: 0.12, deliver: [1, 4], step: 5, supplier: WAKULIMA, price: 4500, open: 0, buffer: 3 },
  { name: "Cabbages", unit: "kg", days: [2, 4], rate: 0.11, deliver: [1, 4], step: 5, supplier: WAKULIMA, price: 5500, open: 0, buffer: 3 },
  { name: "Tomatoes", unit: "kg", rate: 0.03, deliver: [1], step: 5, supplier: WAKULIMA, price: 9000, open: 0, buffer: 3 },
];

const FOOD_PURPOSE = "School lunch";

/** Everything that is not kitchen food. Textbook opening stock is the class plus spares. */
const ITEMS: ItemDef[] = [
  // textbooks and workbooks
  { name: "Mathematics Learner's Book, Grade 3", category: "textbooks", tracking: "stock", unit: "copies", open: 20, reorder: 3, price: 52000, location: "Book store" },
  { name: "English Learner's Book, Grade 3", category: "textbooks", tracking: "stock", unit: "copies", open: 18, reorder: 1, price: 48000, location: "Book store" },
  { name: "Mathematics Learner's Book, Grade 5", category: "textbooks", tracking: "stock", unit: "copies", open: 20, reorder: 3, price: 56000, location: "Book store" },
  { name: "Science and Technology Learner's Book, Grade 5", category: "textbooks", tracking: "stock", unit: "copies", open: 19, reorder: 3, price: 59000, location: "Book store" },
  { name: "Mathematics Learner's Book, Grade 8", category: "textbooks", tracking: "stock", unit: "copies", open: 24, reorder: 4, price: 64000, location: "Book store" },
  { name: "Kiswahili Learner's Book, Grade 8", category: "textbooks", tracking: "stock", unit: "copies", open: 20, reorder: 4, price: 58000, location: "Book store" },
  { name: "Integrated Science Learner's Book, Grade 8", category: "textbooks", tracking: "stock", unit: "copies", open: 22, reorder: 4, price: 68000, location: "Book store" },
  { name: "Mathematics Learner's Book, Grade 10", category: "textbooks", tracking: "stock", unit: "copies", open: 21, reorder: 3, price: 78000, location: "Book store" },
  { name: "PP2 Language Activities Workbook", category: "textbooks", tracking: "stock", unit: "copies", consumable: true, open: 22, reorder: 4, price: 28000, location: "Book store" },
  { name: "PP2 Mathematical Activities Workbook", category: "textbooks", tracking: "stock", unit: "copies", consumable: true, open: 22, reorder: 4, price: 28000, location: "Book store" },
  // stationery and paper
  { name: "Exercise books, 96 pages", category: "stationery", tracking: "stock", unit: "pcs", consumable: true, open: 400, reorder: 150, price: 4200, location: "Main store" },
  { name: "Exercise books, 48 pages", category: "stationery", tracking: "stock", unit: "pcs", consumable: true, open: 250, reorder: 80, price: 2600, location: "Main store" },
  { name: "Pencils, HB", category: "stationery", tracking: "stock", unit: "pcs", consumable: true, open: 320, reorder: 60, price: 1000, location: "Main store" },
  { name: "A4 printing paper", category: "stationery", tracking: "stock", unit: "reams", consumable: true, open: 24, reorder: 8, price: 65000, location: "Main office store" },
  { name: "Whiteboard markers", category: "stationery", tracking: "stock", unit: "pcs", consumable: true, open: 48, reorder: 24, price: 4500, location: "Staff room cupboard" },
  // lab
  { name: "Microscopes, student", category: "lab_equipment", tracking: "stock", unit: "pcs", open: 12, price: 1850000, location: "Science lab" },
  { name: "Beakers, 250 ml", category: "lab_equipment", tracking: "stock", unit: "pcs", open: 48, reorder: 20, price: 35000, location: "Science lab" },
  { name: "Test tubes", category: "lab_equipment", tracking: "stock", unit: "pcs", open: 150, reorder: 60, price: 4500, location: "Science lab" },
  { name: "Methylated spirit", category: "lab_equipment", tracking: "stock", unit: "litres", consumable: true, open: 12, reorder: 3, price: 38000, location: "Science lab" },
  // sports
  { name: "Footballs, size 5", category: "sports", tracking: "stock", unit: "pcs", open: 14, reorder: 6, price: 180000, location: "Games store" },
  { name: "Netballs", category: "sports", tracking: "stock", unit: "pcs", open: 10, reorder: 4, price: 160000, location: "Games store" },
  { name: "Volleyballs", category: "sports", tracking: "stock", unit: "pcs", open: 6, reorder: 2, price: 220000, location: "Games store" },
  { name: "Skipping ropes", category: "sports", tracking: "stock", unit: "pcs", open: 25, reorder: 8, price: 25000, location: "Games store" },
  // uniforms and PE kit
  { name: "PE T-shirts, school logo", category: "uniforms", tracking: "stock", unit: "pcs", open: 60, reorder: 20, price: 45000, location: "Uniform store" },
  { name: "School sweaters", category: "uniforms", tracking: "stock", unit: "pcs", open: 30, reorder: 10, price: 120000, location: "Uniform store" },
  // cleaning and first aid
  { name: "Liquid detergent", category: "other", tracking: "stock", unit: "litres", consumable: true, open: 40, reorder: 15, price: 28000, location: "Cleaning store" },
  { name: "Toilet paper", category: "other", tracking: "stock", unit: "rolls", consumable: true, open: 240, reorder: 72, price: 2500, location: "Cleaning store" },
  { name: "Plasters, assorted (box of 100)", category: "medical", tracking: "stock", unit: "boxes", consumable: true, open: 10, reorder: 3, price: 35000, location: "First-aid cupboard" },
  { name: "Disposable gloves (box of 100)", category: "medical", tracking: "stock", unit: "boxes", consumable: true, open: 8, reorder: 3, price: 85000, location: "First-aid cupboard" },
  { name: "Antiseptic solution, 500 ml", category: "medical", tracking: "stock", unit: "bottles", consumable: true, open: 10, reorder: 3, price: 42000, location: "First-aid cupboard" },
  // ICT
  { name: "Printer toner cartridge", category: "ict", tracking: "stock", unit: "pcs", consumable: true, open: 3, reorder: 2, price: 650000, location: "Main office store" },
  { name: "Classroom projector, Grade 8 Cedar", category: "ict", tracking: "asset", tag: "KRA-ICT-001", condition: "good", location: "Grade 8 Cedar classroom", purchasedOn: "2024-02-12", price: 4500000 },
  { name: "Classroom projector, Grade 10 Fig", category: "ict", tracking: "asset", tag: "KRA-ICT-002", condition: "good", location: "Grade 10 Fig classroom", purchasedOn: "2024-02-12", price: 4500000 },
  { name: "Laptop, head teacher's office", category: "ict", tracking: "asset", tag: "KRA-ICT-003", condition: "good", location: "Head teacher's office", purchasedOn: "2025-01-20", price: 6800000 },
  { name: "Laptop, bursar's office", category: "ict", tracking: "asset", tag: "KRA-ICT-004", condition: "good", location: "Bursar's office", purchasedOn: "2025-01-20", price: 6800000 },
  { name: "Multifunction photocopier, main office", category: "ict", tracking: "asset", tag: "KRA-ICT-005", condition: "fair", location: "Main office", purchasedOn: "2023-05-09", price: 18500000, notes: "Serviced twice a year; the drum is due for replacement." },
  { name: "Desktop computer, ICT lab 1", category: "ict", tracking: "asset", tag: "KRA-ICT-011", condition: "good", location: "ICT lab", purchasedOn: "2023-09-04", price: 4800000 },
  { name: "Desktop computer, ICT lab 2", category: "ict", tracking: "asset", tag: "KRA-ICT-012", condition: "broken", location: "ICT lab", purchasedOn: "2023-09-04", price: 4800000, notes: "Screen cracked; waiting for a replacement." },
  { name: "Wi-Fi router, administration block", category: "ict", tracking: "asset", tag: "KRA-ICT-020", condition: "good", location: "Administration block", purchasedOn: "2025-06-02", price: 850000 },
];

const FOOD_DEFS: ItemDef[] = FOODS.map((f) => ({
  name: f.name, category: "kitchen" as const, tracking: "stock" as const, unit: f.unit, consumable: true, open: f.open, reorder: f.reorder, price: f.price, location: "Kitchen store",
}));

const ALL_ITEMS: ItemDef[] = [...ITEMS, ...FOOD_DEFS];

const monday = (d: string): string => addDays(d, -((dow(d) + 6) % 7));
const iso = (d: string): number => ((dow(d) + 6) % 7) + 1;
const clamp01 = (x: number): number => Math.max(0, Math.min(1, x));
const dayMs = (d: string): number => Date.parse(`${d}T00:00:00Z`);

/** Builds the whole term's movements, in order, with stock never going below zero. Pure: the same school days give the same plan. */
function buildPlan(ctx: { schoolDays: string[]; term: Row; learners: Row[]; classes: Row[]; rnd: (...p: (string | number)[]) => number; learnersIn: (id: string) => Row[] }): Mv[] {
  const days = ctx.schoolDays;
  const n = days.length;
  const at = (i: number): string => days[Math.max(0, Math.min(n - 1, i))]!;
  const termEnd = String(ctx.term.ends_on);
  const mv: Mv[] = [];
  const dn = (item: string, day: string): string => `DN-${10000 + Math.floor(ctx.rnd("dn", item, day) * 89999)}`;
  const delivery = (item: string, day: string, qty: number, price: number, supplier: string) =>
    mv.push({ item, kind: "received", day, qty, cost: price, supplier, reference: dn(item, day) });

  // ---------------------------------------------------------------- meals served each school day
  const L = ctx.learners.length;
  const meals = new Map<string, number>();
  for (const d of days) meals.set(d, Math.round(L * (0.89 + 0.08 * ctx.rnd("attend", d))) + 13 + Math.floor(ctx.rnd("staff-fed", d) * 4));
  const weekMeals = new Map<string, number>();
  const lastOfWeek = new Map<string, string>();
  for (const d of days) { const w = monday(d); weekMeals.set(w, (weekMeals.get(w) ?? 0) + meals.get(d)!); lastOfWeek.set(w, d); }

  // The days the planted anomalies fall on.
  const spikeDay = [...days].reverse().find((d) => iso(d) === 4 && d <= addDays(termEnd, -24)) ?? at(Math.floor(n * 0.6));
  const creepStart = addDays(termEnd, -26);
  const oilJumpDay = [...days].reverse().find((d) => iso(d) === 1 && d <= addDays(termEnd, -20)) ?? at(Math.floor(n * 0.65));
  const stockTakeDay = [...days].reverse().find((d) => iso(d) === 5 && d <= addDays(termEnd, -12)) ?? at(Math.floor(n * 0.75));
  const examWeek = monday([...days].reverse().find((d) => d <= addDays(termEnd, -18)) ?? at(Math.floor(n * 0.7)));

  // ---------------------------------------------------------------- kitchen food: daily and weekly use, and the deliveries that keep up with it
  for (const f of FOODS) {
    const use = new Map<string, number>(); // day -> quantity used
    for (const d of days) {
      let q = 0;
      if (f.days) {
        if (!f.days.includes(iso(d))) continue;
        let factor = 1 + (ctx.rnd("use-noise", f.name, d) - 0.5) * 0.05;
        if (f.name.startsWith("Dry beans")) factor *= 1 + 0.38 * clamp01((dayMs(d) - dayMs(creepStart)) / (dayMs(termEnd) - dayMs(creepStart)));
        if (f.name.startsWith("Maize flour") && d === spikeDay) factor *= 1.55;
        q = Math.max(1, Math.round(f.rate * meals.get(d)! * factor));
        use.set(d, q);
        mv.push({ item: f.name, kind: "used", day: d, qty: q, purpose: FOOD_PURPOSE, meals: meals.get(d)! });
      } else if (lastOfWeek.get(monday(d)) === d) {
        const wk = weekMeals.get(monday(d))!;
        q = f.fixedWeekly ?? Math.max(1, Math.round(f.rate * wk * (1 + (ctx.rnd("use-noise", f.name, d) - 0.5) * 0.06)));
        use.set(d, q);
        mv.push({ item: f.name, kind: "used", day: d, qty: q, purpose: FOOD_PURPOSE });
      }
    }
    // Deliveries: on a delivery weekday, if the stock does not cover the days until the next one, order whole bags/crates.
    const buffer = f.buffer ?? f.reorder ?? 3;
    let stock = f.open;
    for (let i = 0; i < n; i++) {
      const d = days[i]!;
      if (f.deliver.includes(iso(d))) {
        let j = i + 1;
        while (j < n && !f.deliver.includes(iso(days[j]!))) j++;
        let need = 0;
        for (let k = i; k < Math.min(j, n); k++) need += use.get(days[k]!) ?? 0;
        const want = need * 1.12 + buffer;
        if (stock < want) {
          const qty = Math.ceil((want - stock) / f.step) * f.step;
          const price = Math.round(f.price * (1 + (ctx.rnd("price-drift", f.name, d) - 0.5) * 0.05));
          delivery(f.name, d, qty, price, f.supplier);
          stock += qty;
        }
      }
      stock -= use.get(d) ?? 0;
    }
  }
  // One planted anomaly: an extra jerrican order from another supplier at a price well above the usual (the regular ones are about KSh 310 a litre).
  mv.push({ item: "Cooking oil", kind: "received", day: oilJumpDay, qty: 20, cost: 42500, supplier: "Nakuru Cash & Carry", reference: dn("Cooking oil, extra order", oilJumpDay), note: "Bought in town when the regular supplier could not deliver." });
  // Food that spoiled or went short, and the stock-take that found rice short.
  const wasteDay = (i: number) => at(i);
  mv.push({ item: "Kale (sukuma wiki)", kind: "wasted", day: wasteDay(Math.floor(n * 0.35)), qty: 3, purpose: "Spoilt", note: "Wilted in the heat before it was cooked." });
  mv.push({ item: "Tomatoes", kind: "wasted", day: wasteDay(Math.floor(n * 0.55)), qty: 2, purpose: "Spoilt", note: "Rotten at the bottom of the crate." });
  mv.push({ item: "Sugar", kind: "wasted", day: wasteDay(Math.floor(n * 0.45)), qty: 2, purpose: "Spoilt", note: "A bag got damp in the store." });
  mv.push({ item: "Rice (pishori)", kind: "adjusted", day: stockTakeDay, qty: -11, purpose: "Stock-take", note: "The end-of-month count found a sack short; the cook and the store keeper are checking the issue book." });

  // ---------------------------------------------------------------- hand-outs to classes at the start of the term
  const classOf = (edu: string, form: number): Row | undefined => ctx.classes.find((c) => c.education_level === edu && c.form_level === form && ctx.learnersIn(c.id).length > 0);
  const g3 = classOf("primary", 3), g5 = classOf("primary", 5), g8 = classOf("junior_secondary", 8), g10 = classOf("senior_school", 10), pp2 = classOf("pre_primary", 2);
  const size = (c: Row | undefined): number => (c ? ctx.learnersIn(c.id).length : 0);
  const issue = (item: string, c: Row | undefined, per: number, day: string, label = "Issued to") => {
    if (c && size(c) > 0) mv.push({ item, kind: "used", day, qty: size(c) * per, purpose: `${label} ${c.name}` });
  };
  const start = at(1);
  issue("Mathematics Learner's Book, Grade 3", g3, 1, start);
  issue("English Learner's Book, Grade 3", g3, 1, start);
  issue("Mathematics Learner's Book, Grade 5", g5, 1, start);
  issue("Science and Technology Learner's Book, Grade 5", g5, 1, start);
  issue("Mathematics Learner's Book, Grade 8", g8, 1, start);
  issue("Kiswahili Learner's Book, Grade 8", g8, 1, start);
  issue("Integrated Science Learner's Book, Grade 8", g8, 1, start);
  issue("Mathematics Learner's Book, Grade 10", g10, 1, start);
  issue("PP2 Language Activities Workbook", pp2, 1, start);
  issue("PP2 Mathematical Activities Workbook", pp2, 1, start);
  issue("Exercise books, 96 pages", g3, 4, start); issue("Exercise books, 96 pages", g5, 5, start);
  issue("Exercise books, 96 pages", g8, 6, start); issue("Exercise books, 96 pages", g10, 6, start);
  issue("Exercise books, 48 pages", pp2, 4, start); issue("Exercise books, 48 pages", g3, 3, start);
  for (const c of [pp2, g3, g5, g8, g10]) issue("Pencils, HB", c, 2, start);
  // later in the term
  delivery("Exercise books, 96 pages", at(21), 300, 4300, BOOKS);
  mv.push({ item: "Exercise books, 96 pages", kind: "used", day: at(33), qty: 90, purpose: "Top-up for classes that ran out" });
  issue("Exercise books, 96 pages", g8, 3, at(45), "Exam booklets,"); issue("Exercise books, 96 pages", g10, 3, at(45), "Exam booklets,");
  if (g5) mv.push({ item: "Exercise books, 96 pages", kind: "used", day: at(45), qty: 15, purpose: `Exam booklets, ${g5.name}` });
  mv.push({ item: "Exercise books, 48 pages", kind: "used", day: at(34), qty: 40, purpose: "Top-up, PP2 and Grade 3" });
  mv.push({ item: "Pencils, HB", kind: "used", day: at(30), qty: 80, purpose: "Second issue to all classes" });
  mv.push({ item: "Pencils, HB", kind: "adjusted", day: at(52), qty: 6, purpose: "Stock-take", note: "Count was higher than the register; a box had not been entered." });
  // textbooks that were damaged or lost
  mv.push({ item: "Mathematics Learner's Book, Grade 5", kind: "wasted", day: at(30), qty: 2, purpose: "Damaged", note: "Water-damaged when the classroom roof leaked." });
  mv.push({ item: "Science and Technology Learner's Book, Grade 5", kind: "wasted", day: at(38), qty: 1, purpose: "Lost", note: "Not returned; the learner moved schools." });
  delivery("Mathematics Learner's Book, Grade 8", at(22), 4, 64000, BOOKS);
  delivery("Mathematics Learner's Book, Grade 5", at(23), 4, 56000, BOOKS);
  delivery("Integrated Science Learner's Book, Grade 8", at(23), 6, 68000, BOOKS);

  // ---------------------------------------------------------------- printing paper: two reams a week, six in the week of the exams
  const fridays = days.filter((d) => lastOfWeek.get(monday(d)) === d);
  for (const d of fridays) mv.push({ item: "A4 printing paper", kind: "used", day: d, qty: monday(d) === examWeek ? 6 : 2, purpose: "Office and photocopying" });
  delivery("A4 printing paper", at(26), 20, 66000, BIDII);

  // ---------------------------------------------------------------- the rest of the stores
  const used = (item: string, i: number, qty: number, purpose: string, note?: string) => mv.push({ item, kind: "used", day: at(i), qty, purpose, note });
  const wasted = (item: string, i: number, qty: number, purpose: string, note?: string) => mv.push({ item, kind: "wasted", day: at(i), qty, purpose, note });
  used("Whiteboard markers", 2, 12, "Staff room"); used("Whiteboard markers", 24, 12, "Staff room"); used("Whiteboard markers", 47, 12, "Staff room");
  wasted("Microscopes, student", 40, 1, "Damaged", "Lens cracked in a practical; written off.");
  wasted("Beakers, 250 ml", 18, 3, "Broken", "Broken in the Grade 8 practical."); wasted("Beakers, 250 ml", 44, 2, "Broken");
  wasted("Test tubes", 30, 6, "Broken"); wasted("Test tubes", 52, 8, "Broken", "Broken while washing up after the end-of-term practicals.");
  used("Methylated spirit", 14, 3, "Grade 10 chemistry practical"); used("Methylated spirit", 33, 3, "Grade 8 science practical"); used("Methylated spirit", 52, 2, "Grade 10 chemistry practical");
  wasted("Footballs, size 5", 20, 2, "Punctured", "Punctured during the inter-class tournament.");
  delivery("Footballs, size 5", at(24), 4, 185000, RAFIKI);
  mv.push({ item: "Netballs", kind: "adjusted", day: at(48), qty: -1, purpose: "Stock-take", note: "One netball could not be found." });
  wasted("Skipping ropes", 36, 3, "Worn out");
  used("PE T-shirts, school logo", 2, 14, "New learners' kits"); used("PE T-shirts, school logo", 11, 8, "New learners' kits"); used("PE T-shirts, school logo", 25, 6, "New learners' kits"); used("PE T-shirts, school logo", 44, 8, "Replacements");
  used("School sweaters", 2, 12, "New learners' kits"); used("School sweaters", 12, 8, "New learners' kits"); used("School sweaters", 28, 6, "Replacements");
  used("Liquid detergent", 4, 8, "Classrooms and kitchen"); used("Liquid detergent", 27, 8, "Classrooms and kitchen"); used("Liquid detergent", 49, 8, "Classrooms and kitchen");
  used("Toilet paper", 3, 72, "Learners' and staff toilets"); used("Toilet paper", 26, 72, "Learners' and staff toilets"); used("Toilet paper", 48, 72, "Learners' and staff toilets");
  used("Plasters, assorted (box of 100)", 12, 2, "Sick bay and games"); used("Plasters, assorted (box of 100)", 40, 2, "Sick bay and games");
  used("Disposable gloves (box of 100)", 20, 1, "Sick bay"); used("Disposable gloves (box of 100)", 37, 2, "Sick bay and kitchen");
  used("Antiseptic solution, 500 ml", 16, 2, "Sick bay"); used("Antiseptic solution, 500 ml", 44, 2, "Sick bay"); used("Antiseptic solution, 500 ml", 56, 2, "Sick bay");
  used("Printer toner cartridge", 15, 1, "Main office printing"); delivery("Printer toner cartridge", at(30), 2, 680000, DIGITECH); used("Printer toner cartridge", 50, 1, "Main office printing");

  // ---------------------------------------------------------------- order: by day, deliveries first; clip anything that would take stock below zero
  const rank: Record<Kind, number> = { received: 0, used: 1, wasted: 2, adjusted: 3 };
  mv.sort((a, b) => a.day.localeCompare(b.day) || rank[a.kind] - rank[b.kind] || a.item.localeCompare(b.item) || (a.purpose ?? "").localeCompare(b.purpose ?? ""));
  const stock = new Map(ALL_ITEMS.filter((i) => i.tracking === "stock").map((i) => [i.name, i.open ?? 0]));
  const out: Mv[] = [];
  for (const m of mv) {
    if (!stock.has(m.item)) throw new Error(`plan names an item that is not defined: ${m.item}`);
    const have = stock.get(m.item)!;
    const delta = m.kind === "received" ? m.qty : m.kind === "adjusted" ? m.qty : -m.qty;
    let qty = m.qty;
    if (have + delta < 0) { qty = m.kind === "adjusted" ? -have : have; } // only what is there
    if (qty === 0) continue;
    const next = { ...m, qty };
    stock.set(m.item, have + (m.kind === "received" || m.kind === "adjusted" ? qty : -qty));
    out.push(next);
  }
  return out;
}

/** The key a movement is found by on a second run. */
const mvKey = (item: string, kind: string, day: string, label: string | null | undefined): string => `${item}|${kind}|${day}|${label ?? ""}`;

const mod: DemoModule = {
  name: "stores",
  about: "inventory items, stock in and out",
  async run(ctx) {
    const ids = new Map<string, string>(); // item name -> id

    // ---------------------------------------------------------------- items
    await ctx.step("items", async () => {
      const have = await ctx.list("/v1/tenants/{tenantId}/inventory/items", "items");
      for (const i of have) ids.set(String(i.name), i.id);
      let made = 0;
      for (const d of ALL_ITEMS) {
        if (ids.has(d.name)) continue;
        if (process.env.STORES_DRY) { made++; continue; } // STORES_DRY=1 plans only: nothing is written
        const asset = d.tracking === "asset";
        const res = await ctx.client.post("/v1/tenants/{tenantId}/inventory/items", {
          ...ctx.t,
          body: {
            name: d.name, category: d.category, tracking: d.tracking,
            ...(asset ? { asset_tag: d.tag ?? null } : { quantity: d.open ?? 0, unit: d.unit ?? null, consumable: d.consumable ?? false, reorder_level: d.reorder ?? null }),
            condition: d.condition ?? "good",
            location: d.location,
            purchased_on: d.purchasedOn ?? null,
            unit_cost_cents: d.price ?? null,
            notes: d.notes ?? null,
          },
        });
        ids.set(d.name, res.item.id);
        made++;
      }
      const cats = new Map<string, number>();
      for (const d of ALL_ITEMS) cats.set(d.category, (cats.get(d.category) ?? 0) + 1);
      return `${made} added, ${ids.size} in all (${[...cats].map(([c, k]) => `${c} ${k}`).join(", ")})`;
    });

    // ---------------------------------------------------------------- movements
    await ctx.step("stock movements", async () => {
      const plan = buildPlan(ctx);
      const final = new Map<string, number>(ALL_ITEMS.filter((i) => i.tracking === "stock").map((i) => [i.name, i.open ?? 0]));
      for (const m of plan) final.set(m.item, final.get(m.item)! + (m.kind === "received" || m.kind === "adjusted" ? m.qty : -m.qty));
      if (process.env.STORES_DRY) {
        const low = ALL_ITEMS.filter((d) => d.tracking === "stock" && d.reorder !== undefined && final.get(d.name)! <= d.reorder);
        for (const d of ALL_ITEMS) if (d.tracking === "stock") ctx.log(`     ${d.name.padEnd(48)} open ${String(d.open ?? 0).padStart(4)} -> ${String(final.get(d.name)).padStart(4)} ${d.unit}${d.reorder !== undefined ? ` (reorder ${d.reorder}${final.get(d.name)! <= d.reorder ? ", LOW" : ""})` : ""}`);
        const byMonth = new Map<string, number>();
        for (const m of plan) if (m.kind === "received") byMonth.set(m.day.slice(0, 7), (byMonth.get(m.day.slice(0, 7)) ?? 0) + m.qty * (m.cost ?? 0));
        return `DRY RUN: ${plan.length} movements planned, ${low.length} items at or below their reorder level; spend by month (KSh): ${[...byMonth].map(([k, v]) => `${k} ${Math.round(v / 100).toLocaleString("en-KE")}`).join(", ")}`;
      }
      const seen = new Set<string>();
      for (const r of await ctx.list("/v1/tenants/{tenantId}/inventory/movements", "movements")) {
        const name = [...ids].find(([, id]) => id === r.item_id)?.[0];
        if (name) seen.add(mvKey(name, r.kind, String(r.occurred_on), r.purpose ?? r.reference));
      }
      const byItem = new Map<string, Mv[]>();
      for (const m of plan) {
        if (seen.has(mvKey(m.item, m.kind, m.day, m.purpose ?? m.reference))) continue;
        byItem.set(m.item, [...(byItem.get(m.item) ?? []), m]);
      }
      const counts: Record<string, number> = { received: 0, used: 0, wasted: 0, adjusted: 0 };
      await ctx.pool([...byItem.entries()], 4, async ([item, list]) => {
        for (const m of list) {
          await ctx.client.post("/v1/tenants/{tenantId}/inventory/movements", {
            ...ctx.t,
            body: {
              item_id: ids.get(item)!, kind: m.kind, quantity: m.qty, occurred_on: m.day,
              unit_cost_cents: m.kind === "received" ? (m.cost ?? null) : null,
              supplier: m.kind === "received" ? (m.supplier ?? null) : null,
              reference: m.reference ?? null,
              purpose: m.purpose ?? null,
              meals_served: m.kind === "used" ? (m.meals ?? null) : null,
              note: m.note ?? null,
            },
          });
          counts[m.kind]! += 1;
        }
      });
      const todo = [...byItem.values()].reduce((s, l) => s + l.length, 0);
      return `${counts.received! + counts.used! + counts.wasted! + counts.adjusted!} added of ${todo} missing (${plan.length} planned): ${counts.received} deliveries, ${counts.used} used, ${counts.wasted} wasted, ${counts.adjusted} adjusted`;
    });
  },
};
export default mod;
