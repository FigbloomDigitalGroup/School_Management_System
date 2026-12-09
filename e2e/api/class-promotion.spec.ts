import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test, type Browser, type BrowserContext, type Locator, type Page } from "@playwright/test";
import type { SeedOutput } from "../../scripts/api-seed/seed";
import { computeTotpCode } from "../../scripts/api-seed/totp";
import { axeFindings, isKnownContrast } from "../support/qa16";

/**
 * The two class-promotion windows on the API build (VITE_BACKEND=api), opened in a real browser: "Set up next year" and "Promote" on the
 * Classes page. One admin sign-in (the API accepts each TOTP step once), then the scenarios run in order on classes this spec makes itself.
 *
 * It shares the seeded school with the other API specs, so it only ever ticks its own ZZ class in "Set up next year" (the seeded classes are
 * left unticked, so no next-year copy of a class another spec uses is made; that holds for the rows for the SAME year-group again too, "New intake"
 * and "For learners who repeat": scenario 2 ticks only its own class's row for the year above, scenario 2b only its own class's intake row). It does make next year's academic year when the school has none.
 * Every name carries a per-run suffix, so a second run against the same database does not meet the first run's classes; the one thing that
 * differs on a second run is whether next year already existed, and the few lines that depend on it read the API first.
 *
 * The Promote window sends Graduating rows as `graduates` and Leaving rows as `leavers`, so the API stores the reason (`departure_reason`: graduated or left,
 * read back through `GET /learners/{id}`), and a learner chosen as "Repeat" lands in next year's class of the SAME year-group (scenario 3b).
 * It also ALWAYS asks the API to tell the families (`notify_families: true`): the toast counts the notices ("... 2 notices sent." or, when nobody had a login
 * linked, "No one could be reached..."), and scenario 3d reads the notices back through the API as the learners who were told (the office makes each learner's own login;
 * a guardian's account needs the invitation flow, so the guardian recipient is covered by apps/api/test/classes.promotionNotices.test.ts, not here).
 *
 * Set PROMOTION_SHOTS_DIR to a folder to also save screenshots of both windows at 1280, 760 and 390 px (nothing is written otherwise).
 */

const SEED_PATH = process.env.API_SEED_OUTPUT
  ? resolve(process.cwd(), process.env.API_SEED_OUTPUT)
  : resolve(tmpdir(), "figbloom-api-seed.json");
const SHOTS_DIR = process.env.PROMOTION_SHOTS_DIR ? resolve(process.cwd(), process.env.PROMOTION_SHOTS_DIR) : null;

function loadSeed(): SeedOutput {
  if (!existsSync(SEED_PATH)) {
    throw new Error(`Missing API seed output at ${SEED_PATH}. Run "npm run api:seed" against a local apps/api first.`);
  }
  return JSON.parse(readFileSync(SEED_PATH, "utf8")) as SeedOutput;
}

async function signInTeacher(page: Page, seed: SeedOutput) {
  await page.goto("/signin");
  // The Teacher portal opens on the school login ID tab; the seeded teacher signs in by email.
  await page.getByRole("button", { name: "Teacher portal" }).click();
  await page.getByRole("button", { name: "Email", exact: true }).click();
  await page.locator("#api-email").fill(seed.teacher.email);
  await page.locator("#api-password").fill(seed.teacher.password);
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page).toHaveURL(new RegExp(`/s/${seed.slug}/teacher`), { timeout: 15_000 });
}

/** As leave.spec.ts: waits for the next TOTP step instead of spending +1, so the next sign-in at offset 0 is not refused. */
async function signInAdmin(page: Page, seed: SeedOutput) {
  await page.goto("/signin");
  await page.getByRole("button", { name: "Admin portal" }).click();
  await page.locator("#api-email").fill(seed.admin.email);
  await page.locator("#api-password").fill(seed.admin.password);
  await page.getByRole("button", { name: "Sign in" }).click();

  const mfaInput = page.locator("#api-mfa-answer");
  await expect(mfaInput).toBeVisible({ timeout: 15_000 });

  const adminUrl = new RegExp(`/s/${seed.slug}/admin`);
  for (const attempt of [0, 1]) {
    if (attempt === 1) {
      await page.waitForTimeout(30_000 - (Date.now() % 30_000) + 750);
      // The first code may have been taken and the console only slow to open: then there is nothing to type.
      if (adminUrl.test(page.url())) return;
    }
    await mfaInput.fill(computeTotpCode(seed.admin.totpSecret, Date.now(), 0));
    await page.getByRole("button", { name: "Continue" }).click();
    try {
      await expect(page).toHaveURL(adminUrl, { timeout: 4_000 });
      return;
    } catch {
      if (attempt === 1) throw new Error("Admin MFA sign-in did not complete after waiting for next TOTP step.");
    }
  }
}

interface ApiClass {
  id: string; name: string; academic_year_id: string; form_level: number;
  education_level?: string; stream?: string | null; pathway?: string | null; class_teacher_staff_id?: string | null;
}
interface ApiYear { id: string; label: string; is_current: boolean }
interface ApiMembership { id: string; learner_id: string; class_id: string }
interface ApiLearnerRead { id: string; active: boolean; departure_reason?: "graduated" | "left" | null }

/** The data this run made, and what the API said about the school before the run touched next year. */
interface Fixture {
  sfx: string;
  currentYear: ApiYear;
  nextLabel: string;
  /** True when the school already had next year's academic year before this spec ran (a second run on one database). */
  nextYearExisted: boolean;
  /** True when that year already had classes, so the Promote window has a later-year class to offer. */
  laterClassesExisted: boolean;
  /**
   * True when a later-year class already stood at the year-group above this spec's Form 1 class (a Form 2 class a first run made). The Promote
   * window then offers it as the default even for a stream it was not made for ("the same stream first, else the first by name"), so the
   * "everyone at Stay" lines of scenario 1 only hold when it is false.
   */
  nextGroupClassExisted: boolean;
  main: { id: string; name: string; nextName: string; stream: string; learners: Record<"alpha" | "beta" | "gamma" | "delta", { id: string; name: string }> };
  top: { id: string; name: string; learners: { id: string; name: string }[] };
  crowd: { id: string; name: string; learnerCount: number };
}

const MAIN_EDIT = " Edited";
/** What the toast adds when the families were asked for but nobody the learners named has a guardian account or login to read it. */
const NOBODY_REACHED = "No one could be reached with a notice (no guardian or learner login linked).";

test.describe.configure({ mode: "serial" });

test.describe("Class promotion on the new API (VITE_BACKEND=api)", () => {
  let seed: SeedOutput;
  let context: BrowserContext;
  let page: Page;
  let token: string | null = null;
  let fx: Fixture;
  const pageErrors: string[] = [];

  async function api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${seed.apiUrl}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token ?? ""}`,
        "X-Tenant-Id": seed.tenantId,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  }
  const tenantPath = (rest: string) => `/v1/tenants/${seed.tenantId}${rest}`;

  async function activeMembers(classId: string): Promise<ApiMembership[]> {
    const r = await api<{ memberships: ApiMembership[] }>("GET", tenantPath(`/class-memberships?classId=${classId}&active=true&limit=100`));
    return r.memberships;
  }

  async function shot(name: string) {
    if (!SHOTS_DIR) return;
    mkdirSync(SHOTS_DIR, { recursive: true });
    await page.waitForTimeout(500); // the window rises in over a few hundred milliseconds
    await page.screenshot({ path: resolve(SHOTS_DIR, `${name}.png`) });
  }

  async function openClasses() {
    await page.goto(`/s/${seed.slug}/admin/classes`);
    await expect(page.getByRole("heading", { name: "Classes", exact: true })).toBeVisible({ timeout: 15_000 });
    // The list is paged (15 a page) and this spec adds classes on every run: show them all so the row is never on page 2.
    await expect(page.getByText("Form 1 East", { exact: true }).first()).toBeVisible({ timeout: 15_000 });
    const perPage = page.getByLabel("Rows per page");
    if (await perPage.count()) await perPage.selectOption("100");
    await expect(page.getByText(fx.main.name, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
  }

  const classRow = (name: string) => page.locator('[role="row"]', { hasText: name }).first();
  const promoteDialog = (name: string) => page.getByRole("dialog", { name: `Promote · ${name}` });
  const setUpDialog = () => page.getByRole("dialog", { name: "Set up next year" });
  const whereSelect = (dialog: Locator, learner: string) => dialog.getByLabel(`Where ${learner} goes next`);
  const repeatOption = (dialog: Locator, learner: string) => whereSelect(dialog, learner).locator("option", { hasText: /^Repeat — same year-group next year/ });
  const selectedText = (select: Locator) => select.evaluate((el) => { const s = el as HTMLSelectElement; return s.options[s.selectedIndex]?.textContent ?? ""; });

  async function openPromote(name: string): Promise<Locator> {
    await classRow(name).getByRole("button", { name: "Promote" }).click();
    const dialog = promoteDialog(name);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/moving up/)).toBeVisible({ timeout: 15_000 });
    return dialog;
  }

  /** The window is on screen, inside the viewport, and its own controls (selects, Apply) are not clipped by it. */
  async function expectWindowFits(dialog: Locator) {
    const vp = page.viewportSize()!;
    const box = (await dialog.boundingBox())!;
    expect.soft(box.x, "window starts inside the viewport").toBeGreaterThanOrEqual(-1);
    expect.soft(box.x + box.width, "window ends inside the viewport").toBeLessThanOrEqual(vp.width + 1);
    expect.soft(box.y, "window top is on screen").toBeGreaterThanOrEqual(-1);
    expect.soft(box.y + box.height, "window bottom is on screen").toBeLessThanOrEqual(vp.height + 1);
    for (const name of ["Cancel", "Close", "Apply"]) {
      const b = dialog.getByRole("button", { name, exact: true });
      if (await b.count()) {
        const bb = (await b.first().boundingBox())!;
        expect.soft(bb.x + bb.width, `${name} is not cut off on the right`).toBeLessThanOrEqual(box.x + box.width + 1);
        expect.soft(bb.y + bb.height, `${name} is not below the window`).toBeLessThanOrEqual(vp.height + 1);
      }
    }
    for (const sel of await dialog.locator("select").all()) {
      const sb = (await sel.boundingBox())!;
      expect.soft(sb.x + sb.width, "a select is not cut off by the window's right edge").toBeLessThanOrEqual(box.x + box.width + 1);
      expect.soft(sb.x, "a select is not cut off by the window's left edge").toBeGreaterThanOrEqual(box.x - 1);
    }
  }

  test.beforeAll(async ({ browser }: { browser: Browser }, testInfo) => {
    testInfo.setTimeout(240_000);
    seed = loadSeed();
    const baseURL = testInfo.project.use.baseURL;
    context = await browser.newContext({ baseURL, viewport: { width: 1280, height: 720 } });
    page = await context.newPage();
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("request", (req) => {
      const auth = req.headers().authorization;
      if (auth && req.url().startsWith(seed.apiUrl)) token = auth.replace(/^Bearer /, "");
    });

    await signInAdmin(page, seed);
    await expect.poll(() => token, { timeout: 15_000 }).not.toBeNull();

    // What the school looks like before this spec touches next year.
    const years = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
    const currentYear = years.find((y) => y.is_current);
    if (!currentYear) throw new Error("The seeded school has no current academic year.");
    const nextLabel = String(Number(currentYear.label) + 1);
    const nextYear = years.find((y) => y.label === nextLabel);
    const laterClasses = nextYear
      ? (await api<{ classes: ApiClass[] }>("GET", tenantPath(`/classes?academicYearId=${nextYear.id}&limit=100`))).classes
      : [];

    const sfx = Date.now().toString(36).toUpperCase().slice(-4);
    const makeClass = async (name: string, formLevel: number, stream: string) => (await api<{ school_class: ApiClass }>("POST", tenantPath("/classes"), {
      academic_year_id: currentYear.id, name, education_level: "secondary", form_level: formLevel, pathway: null, stream, class_teacher_staff_id: null,
    })).school_class.id;
    let n = 0;
    const makeLearner = async (classId: string, fullName: string) => {
      n += 1;
      const made = await api<{ learner: { id: string } }>("POST", tenantPath("/learners"), {
        admission_no: `ZZ${sfx}-${String(n).padStart(3, "0")}`, full_name: fullName, gender: "female", boarding: false, date_of_birth: "2011-03-14",
      });
      await api("POST", tenantPath("/class-memberships"), { learner_id: made.learner.id, class_id: classId });
      return { id: made.learner.id, name: fullName };
    };

    const mainName = `ZZ Form 1 Cedar ${sfx}`;
    const mainStream = `Cedar ${sfx}`;
    const mainId = await makeClass(mainName, 1, mainStream);
    const alpha = await makeLearner(mainId, `ZZ Alpha Mover ${sfx}`);
    const beta = await makeLearner(mainId, `ZZ Beta Mover ${sfx}`);
    const gamma = await makeLearner(mainId, `ZZ Gamma Stayer ${sfx}`);
    const delta = await makeLearner(mainId, `ZZ Delta Leaver ${sfx}`);

    const topName = `ZZ Form 4 Top ${sfx}`;
    const topId = await makeClass(topName, 4, `Top ${sfx}`);
    const top = [await makeLearner(topId, `ZZ Top One ${sfx}`), await makeLearner(topId, `ZZ Top Two ${sfx}`), await makeLearner(topId, `ZZ Top Three ${sfx}`)];

    // 61 characters: long, but inside the API's 64.
    const crowdName = `ZZ Form 3 Crowd ${sfx} with a deliberately very long class name`;
    const crowdId = await makeClass(crowdName, 3, `Crowd ${sfx}`);
    const crowdCount = 35;
    for (let i = 1; i <= crowdCount; i += 1) await makeLearner(crowdId, `ZZ Crowd Learner ${String(i).padStart(2, "0")} ${sfx}`);

    fx = {
      sfx, currentYear, nextLabel,
      nextYearExisted: Boolean(nextYear),
      laterClassesExisted: laterClasses.length > 0,
      nextGroupClassExisted: laterClasses.some((c) => c.form_level === 2),
      main: { id: mainId, name: mainName, nextName: `ZZ Form 2 Cedar ${sfx}`, stream: mainStream, learners: { alpha, beta, gamma, delta } },
      top: { id: topId, name: topName, learners: top },
      crowd: { id: crowdId, name: crowdName, learnerCount: crowdCount },
    };
  });

  test.afterAll(async () => {
    await context?.close();
  });

  test("1. Promote, before next year has any class: the roster, the plain notice, and Apply held back while everyone stays", async () => {
    await openClasses();
    const dialog = await openPromote(fx.main.name);
    await shot("w1280-promote-before");

    // The roster, by name, with admission numbers.
    for (const l of Object.values(fx.main.learners)) await expect(dialog.getByText(l.name, { exact: true })).toBeVisible();
    await expect(dialog.getByText(/ADM ZZ/)).toHaveCount(4);

    if (!fx.nextGroupClassExisted) {
      // Nobody can be moved up yet (no class in a later year for this class), so everyone is at Stay and Apply is off.
      for (const l of Object.values(fx.main.learners)) {
        expect(await selectedText(whereSelect(dialog, l.name))).toBe(`Stay in ${fx.main.name} (not moved)`);
      }
      await expect(dialog.getByText("4 staying")).toBeVisible();
      await expect(dialog.getByText("0 moving up")).toBeVisible();
      await expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
    } else {
      // A second run on one database: next year already has a Form 2 class (from the first run), and that is what the window proposes.
      for (const l of Object.values(fx.main.learners)) {
        expect(await selectedText(whereSelect(dialog, l.name))).toMatch(/^ZZ Form 2 /);
      }
      await expect(dialog.getByText("4 moving up")).toBeVisible();
    }

    // The words: no exam-mean control; who is told (each guardian and the learner's own login), that a repeat is announced as repeating and that a learner
    // left at Stay is told nothing; and the notice names "Set up next year" only when it is true.
    const text = (await dialog.innerText()).replace(/\s+/g, " ");
    expect(text).not.toMatch(/exam/i);
    expect(text).toContain("Families are told in the app: each guardian and the learner's own login gets a notice.");
    expect(text).toContain("A learner moved into a class of the same year-group (a repeat) is announced as repeating.");
    expect(text).toContain("A learner left at Stay is not named, and is not told anything.");
    expect(text).not.toContain("Nobody is sent a notice");
    const notice = dialog.getByRole("note");
    if (fx.laterClassesExisted) {
      await expect(notice).toHaveCount(0);
    } else {
      await expect(notice).toContainText("There are no classes in a later academic year yet");
      await expect(notice).toContainText("Press Set up next year on the Classes page");
      await expect(notice).toContainText("You can still take learners off the roll.");
    }
    if (!fx.laterClassesExisted) {
      // Next year has no class at all, so Repeat cannot be offered: it is shown disabled with its reason, and no other class is put in its place.
      await expect(repeatOption(dialog, fx.main.learners.alpha.name)).toBeDisabled();
      await expect(dialog).toContainText("Repeat is not available: Next year has no class for this year-group yet. Set up next year first.");
      await expect(dialog).not.toContainText("A learner who repeats the year goes to a class of the next year at the same level, or stays here, not moved.");
    }
    if (!fx.nextGroupClassExisted) {
      // Leaving is still on offer, and is the only way out of Stay here: choosing it turns Apply on, choosing Stay again turns it off.
      const delta = whereSelect(dialog, fx.main.learners.delta.name);
      await delta.selectOption({ label: "Leaving — withdrawn from school" });
      await expect(dialog.getByRole("button", { name: "Apply" })).toBeEnabled();
      await delta.selectOption(fx.main.id);
      await expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
    }

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });

  test("2. Set up next year: the proposal, the greyed rows, a clash, Apply, the words after, and the year is not made current", async () => {
    await openClasses();
    const open = page.getByRole("button", { name: "Set up next year" });
    await expect(open).toBeVisible();
    await open.click();
    const dialog = setUpDialog();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/to make/)).toBeVisible({ timeout: 15_000 });
    await shot("w1280-setup-open");

    // The target year line.
    const lead = dialog.locator("p", { hasText: `Next year is ${fx.nextLabel}` });
    if (!fx.nextYearExisted) {
      await expect(lead).toContainText(`It will be made now, from 1 January ${fx.nextLabel} to 31 December ${fx.nextLabel}.`);
      await expect(lead).toContainText(`It does not become the current year: ${fx.currentYear.label} stays current.`);
    } else {
      await expect(lead).toContainText("which this school already has");
      await expect(lead).toContainText(`It is not made the current year: ${fx.currentYear.label} stays current.`);
    }

    // The proposal for this spec's class: the next year-group in the name, the same stream; the year-group column carries "Form 2".
    const mainRow = dialog.locator('tr[data-kind="new"][data-purpose="above"]', { hasText: fx.main.name });
    await expect(mainRow).toHaveAttribute("data-kind", "new");
    await expect(mainRow.getByLabel(`Name of next year's class for ${fx.main.name}`)).toHaveValue(fx.main.nextName);
    await expect(mainRow.getByRole("checkbox")).toBeChecked();
    await expect(mainRow).toContainText("Form 2");
    await expect(mainRow).toContainText(fx.main.stream);

    // The top of the school has nothing above it: greyed, with its words, and not tickable.
    const topRow = dialog.locator('tr[data-kind="graduating"]', { hasText: fx.top.name });
    await expect(topRow).toHaveAttribute("data-kind", "graduating");
    await expect(topRow).toContainText("Graduating, no class above");
    await expect(topRow.getByRole("checkbox")).toBeDisabled();

    // The long name is proposed whole, and fits in its box.
    const crowdRow = dialog.locator("tr", { hasText: fx.crowd.name });
    await expect(crowdRow.getByLabel(`Name of next year's class for ${fx.crowd.name}`)).toHaveValue(fx.crowd.name.replace("Form 3", "Form 4"));

    // Untick every row but this spec's own row for the year above (so no seeded class gets a next-year copy, and the intake row of this spec's own
    // class is left for scenario 2b).
    const boxes = dialog.locator('tr[data-kind="new"]');
    for (let i = 0; i < (await boxes.count()); i += 1) {
      const row = boxes.nth(i);
      const own = (await row.getAttribute("data-purpose")) === "above" && (await row.innerText()).includes(fx.main.name);
      if (!own) await row.getByRole("checkbox").uncheck();
    }
    await expect(dialog.locator('tr[data-kind="new"] input[type="checkbox"]:checked')).toHaveCount(1);
    await expect(dialog.getByText("1 to make", { exact: false }).first()).toBeVisible();

    // A name clash: two ticked rows with the same name. Apply is off and the sentence is on screen. Then untick the other and it clears.
    const east = dialog.locator('tr[data-kind="new"][data-purpose="above"]', { hasText: "Form 1 East" });
    await east.getByRole("checkbox").check();
    await mainRow.getByLabel(`Name of next year's class for ${fx.main.name}`).fill("Form 2 East");
    await expect(dialog.getByRole("alert").filter({ hasText: /Form 2 East/ }).first()).toContainText(/also called Form 2 East|already has a class called Form 2 East/);
    await expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
    await shot("w1280-setup-clash");
    await east.getByRole("checkbox").uncheck();
    await expect(dialog.getByRole("alert")).toHaveCount(0);

    // The edit this run keeps: the proposal with a word added (the class is found again by year-group and stream, not by name).
    const editedName = `${fx.main.nextName}${MAIN_EDIT}`;
    await mainRow.getByLabel(`Name of next year's class for ${fx.main.name}`).fill(editedName);
    await expect(dialog.getByRole("button", { name: "Apply" })).toBeEnabled();
    await dialog.getByRole("button", { name: "Apply" }).click();

    // The words after Apply.
    await expect(page.getByRole("status").getByText(`1 class made in ${fx.nextLabel}.`)).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText(`${fx.nextLabel}: 1 class made`)).toBeVisible();
    if (!fx.nextYearExisted) await expect(dialog).toContainText(`and the year ${fx.nextLabel} was made`);
    await expect(dialog).toContainText(`${fx.nextLabel} is not the current year, and no learner, teacher or timetable was changed.`);
    await expect(dialog).toContainText("Next: open each class and press Promote. Start next year's term when everyone has moved.");
    await shot("w1280-setup-done");
    await dialog.locator("button", { hasText: /^Close$/ }).click();
    await expect(dialog).toHaveCount(0);

    // The Classes page says so beside the button.
    const hint = page.getByText(new RegExp(`^${fx.nextLabel}: \\d+ class(es)? ready$`));
    await expect(hint).toBeVisible({ timeout: 15_000 });
    if (!fx.nextYearExisted) await expect(hint).toHaveText(`${fx.nextLabel}: 1 class ready`);
    await shot("w1280-classes-hint");

    // The API: the year exists, this year is still the current one, and next year holds exactly the class that was ticked from this run.
    const years = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
    expect(years.find((y) => y.is_current)?.label).toBe(fx.currentYear.label);
    const next = years.find((y) => y.label === fx.nextLabel);
    expect(next, "next year was made").toBeTruthy();
    expect(next!.is_current).toBe(false);
    const madeClasses = (await api<{ classes: ApiClass[] }>("GET", tenantPath(`/classes?academicYearId=${next!.id}&limit=100`))).classes;
    expect(madeClasses.filter((c) => c.name.includes(fx.sfx)).map((c) => c.name)).toEqual([editedName]);
    expect(madeClasses.some((c) => c.name === "Form 2 East" || c.name === "Form 3 West")).toBe(false);

    // Reopened: the class just made shows as already made and cannot be ticked; typing its name into another row is a clash.
    await page.getByRole("button", { name: "Set up next year" }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('tr[data-kind="already"]', { hasText: fx.main.name })).toContainText("Already made");
    await expect(dialog.locator('tr[data-kind="already"]', { hasText: fx.main.name })).toContainText(editedName);
    await expect(dialog.locator('tr[data-kind="already"]', { hasText: fx.main.name }).getByRole("checkbox")).toBeDisabled();
    const crowdAgain = dialog.locator("tr", { hasText: fx.crowd.name });
    await crowdAgain.getByLabel(`Name of next year's class for ${fx.crowd.name}`).fill(editedName);
    await expect(crowdAgain.getByRole("alert")).toHaveText(`${fx.nextLabel} already has a class called ${editedName}.`);
    await expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
    await shot("w1280-setup-reopened-clash");
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });

  test("2b. Set up next year, the entry year-group: the Form 1 class gets a New intake row, made as a class of its own, and the rows that name why show their label", async () => {
    await openClasses();
    await page.getByRole("button", { name: "Set up next year" }).click();
    const dialog = setUpDialog();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/to make/)).toBeVisible({ timeout: 15_000 });

    // The Form 1 class: nothing below Form 1 feeds next year's Form 1, so there is a row for the SAME year-group, ticked, with the class's own name and stream.
    const intake = dialog.locator('tr[data-kind="new"][data-purpose="intake"]', { hasText: fx.main.name });
    await expect(intake).toHaveCount(1);
    await expect(intake).toContainText("New intake");
    await expect(intake.getByRole("checkbox")).toBeChecked();
    await expect(intake.getByLabel(`New intake: name of the class like ${fx.main.name}`)).toHaveValue(fx.main.name);
    await expect(intake).toContainText("Form 1");
    await expect(intake).toContainText(fx.main.stream);
    // The row for the year above (made in scenario 2) is still "Already made", once.
    await expect(dialog.locator('tr[data-kind="already"]', { hasText: fx.main.name })).toHaveCount(1);
    // A class that nothing below feeds but whose year-group has a year below: "For learners who repeat", never "New intake".
    const repeat = dialog.locator('tr[data-kind="new"][data-purpose="repeat"]', { hasText: fx.crowd.name });
    await expect(repeat).toHaveCount(1);
    await expect(repeat).toContainText("For learners who repeat");
    await expect(repeat).not.toContainText("New intake");
    // The top of the school keeps its greyed row, and its own year-group again is the repeat row.
    await expect(dialog.locator('tr[data-kind="graduating"]', { hasText: fx.top.name })).toHaveCount(1);
    await expect(dialog.locator('tr[data-kind="new"][data-purpose="repeat"]', { hasText: fx.top.name })).toHaveCount(1);

    // Make only this spec's own intake class (no seeded class gets a next-year copy).
    const rows = dialog.locator('tr[data-kind="new"]');
    for (let i = 0; i < (await rows.count()); i += 1) {
      const row = rows.nth(i);
      const own = (await row.getAttribute("data-purpose")) === "intake" && (await row.innerText()).includes(fx.main.name);
      if (!own) await row.getByRole("checkbox").uncheck();
    }
    await expect(dialog.locator('tr[data-kind="new"] input[type="checkbox"]:checked')).toHaveCount(1);
    await expect(dialog.getByText("1 to make", { exact: false }).first()).toBeVisible();

    // The new rows can be unticked and renamed like the others, and a blank name is said and holds Apply back (then it clears).
    await intake.getByRole("checkbox").uncheck();
    await expect(intake.getByLabel(`New intake: name of the class like ${fx.main.name}`)).toBeDisabled();
    await intake.getByRole("checkbox").check();
    await intake.getByLabel(`New intake: name of the class like ${fx.main.name}`).fill("");
    await expect(intake.getByRole("alert")).toHaveText("Give the class a name.");
    await expect(dialog.getByRole("button", { name: "Apply" })).toBeDisabled();
    await intake.getByLabel(`New intake: name of the class like ${fx.main.name}`).fill(fx.main.name);
    await expect(dialog.getByRole("alert")).toHaveCount(0);
    await dialog.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByRole("status").getByText(`1 class made in ${fx.nextLabel}.`)).toBeVisible({ timeout: 20_000 });
    await expect(dialog.getByText(`${fx.nextLabel}: 1 class made`)).toBeVisible();
    await dialog.locator("button", { hasText: /^Close$/ }).click();
    await expect(dialog).toHaveCount(0);

    // The API: next year holds a Form 1 class of this run's stream, a secondary class, and no class teacher; and nothing else of this run's was made.
    const years = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
    const next = years.find((y) => y.label === fx.nextLabel)!;
    const madeClasses = (await api<{ classes: ApiClass[] }>("GET", tenantPath(`/classes?academicYearId=${next.id}&limit=100`))).classes;
    const intakeClasses = madeClasses.filter((c) => c.name === fx.main.name);
    expect(intakeClasses).toHaveLength(1);
    expect(intakeClasses[0]).toMatchObject({ form_level: 1, education_level: "secondary", stream: fx.main.stream, pathway: null, class_teacher_staff_id: null });
    expect(madeClasses.filter((c) => c.name.includes(fx.sfx)).map((c) => c.name).sort()).toEqual([`${fx.main.nextName}${MAIN_EDIT}`, fx.main.name].sort());

    // Run again: the intake class is there, so its row is gone (and the Form 2 row is still Already made).
    await page.getByRole("button", { name: "Set up next year" }).click();
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText(/to make/)).toBeVisible({ timeout: 15_000 });
    await expect(dialog.locator('tr[data-purpose="intake"]', { hasText: fx.main.name })).toHaveCount(0);
    await expect(dialog.locator('tr[data-kind="already"]', { hasText: fx.main.name })).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });

  test("3. Promote, after next year has its class: grouped targets, safe defaults, then stay / leave / move, confirm, toast, and the roll", async () => {
    await openClasses();
    const dialog = await openPromote(fx.main.name);
    const { alpha, beta, gamma, delta } = fx.main.learners;
    const editedName = `${fx.main.nextName}${MAIN_EDIT}`;

    // The later-year classes are offered under the year's own heading; the default for each learner is next year's class with the same stream.
    const group = dialog.locator(`select[aria-label="Where ${alpha.name} goes next"] optgroup[label="${fx.nextLabel}"]`);
    await expect(group).toHaveCount(1);
    await expect(group.locator("option", { hasText: editedName })).toHaveCount(1);
    for (const l of [alpha, beta, gamma, delta]) expect(await selectedText(whereSelect(dialog, l.name))).toBe(editedName);
    await expect(dialog.getByText("4 moving up")).toBeVisible();
    await expect(dialog.getByRole("note")).toHaveCount(0);
    await shot("w1280-promote-after-defaults");

    // Gamma stays, Delta leaves, the other two move.
    await whereSelect(dialog, gamma.name).selectOption(fx.main.id);
    await whereSelect(dialog, delta.name).selectOption({ label: "Leaving — withdrawn from school" });
    await expect(dialog.getByText("2 moving up")).toBeVisible();
    await expect(dialog.getByText("1 staying")).toBeVisible();
    await expect(dialog.getByText("1 leaving the roll")).toBeVisible();
    await shot("w1280-promote-after-chosen");

    await dialog.getByRole("button", { name: "Apply" }).click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText(`Apply this to ${fx.main.name}?`);
    await expect(confirm).toContainText("Move 2 up, take 1 off the roll. 1 stay. Each guardian and each learner's own login will get a notice in the app.");
    await shot("w1280-promote-confirm");
    await confirm.getByRole("button", { name: "Apply" }).click();

    // These ZZ learners have no guardian account and no login: the promotion happens and the toast says, plainly, that nobody could be reached.
    await expect(page.getByRole("status").getByText(`2 moved up, 1 taken off the roll. ${NOBODY_REACHED}`)).toBeVisible({ timeout: 20_000 });
    await expect(dialog).toHaveCount(0);

    // The roll, by the API: the stayer is still here, the movers are in next year's class, the leaver is on neither.
    expect((await activeMembers(fx.main.id)).map((m) => m.learner_id)).toEqual([gamma.id]);
    const years = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
    const nextId = years.find((y) => y.label === fx.nextLabel)!.id;
    const nextClass = (await api<{ classes: ApiClass[] }>("GET", tenantPath(`/classes?academicYearId=${nextId}&limit=100`))).classes.find((c) => c.name === editedName)!;
    expect((await activeMembers(nextClass.id)).map((m) => m.learner_id).sort()).toEqual([alpha.id, beta.id].sort());
    expect(years.find((y) => y.is_current)?.label).toBe(fx.currentYear.label);

    // A Leaving row is sent as `leavers`: the learner is off the roll and the API stored why (this window has no Graduating row chosen).
    const leaver = (await api<{ learner: ApiLearnerRead }>("GET", tenantPath(`/learners/${delta.id}`))).learner;
    expect(leaver.active).toBe(false);
    expect(leaver.departure_reason).toBe("left");
    // The stayer and the movers are still on the roll with no reason.
    for (const l of [alpha, beta, gamma]) {
      const read = (await api<{ learner: ApiLearnerRead }>("GET", tenantPath(`/learners/${l.id}`))).learner;
      expect(read.active, l.name).toBe(true);
      expect(read.departure_reason ?? null, l.name).toBeNull();
    }

    // The roll, by the screen: the class now lists one learner, and reopening Promote offers only the stayer.
    await expect(classRow(fx.main.name)).toBeVisible();
    await expect.poll(async () => (await classRow(fx.main.name).innerText()).replace(/\s+/g, " ")).toMatch(/\b1\s*(Promote|$)/);
    const again = await openPromote(fx.main.name);
    await expect(again.getByText(gamma.name, { exact: true })).toBeVisible();
    for (const gone of [alpha, beta, delta]) await expect(again.getByText(gone.name, { exact: true })).toHaveCount(0);
    await expect(again.getByText(/ADM ZZ/)).toHaveCount(1);
    await page.keyboard.press("Escape");
    await expect(again).toHaveCount(0);
  });

  test("3b. Graduating and Leaving are stored with their reason, and Repeat puts a learner in next year's class of the same year-group", async () => {
    // A class of this spec's own, with next year's Form 2 (for repeaters) and Form 3 (the default) in the same stream, made through the API.
    const years = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
    const nextId = years.find((y) => y.label === fx.nextLabel)!.id;
    const stream = `Redo ${fx.sfx}`;
    const makeIn = async (yearId: string, name: string, formLevel: number) => (await api<{ school_class: ApiClass }>("POST", tenantPath("/classes"), {
      academic_year_id: yearId, name, education_level: "secondary", form_level: formLevel, pathway: null, stream, class_teacher_staff_id: null,
    })).school_class.id;
    const sourceName = `ZZ Form 2 Redo ${fx.sfx}`;
    const againName = `ZZ Form 2 Again ${fx.sfx}`;
    const onwardName = `ZZ Form 3 Onward ${fx.sfx}`;
    const sourceId = await makeIn(fx.currentYear.id, sourceName, 2);
    const againId = await makeIn(nextId, againName, 2);
    const onwardId = await makeIn(nextId, onwardName, 3);
    let n = 0;
    const makeLearner = async (fullName: string) => {
      n += 1;
      const made = await api<{ learner: { id: string } }>("POST", tenantPath("/learners"), {
        admission_no: `ZZ${fx.sfx}-R${String(n).padStart(2, "0")}`, full_name: fullName, gender: "female", boarding: false, date_of_birth: "2010-05-02",
      });
      await api("POST", tenantPath("/class-memberships"), { learner_id: made.learner.id, class_id: sourceId });
      return { id: made.learner.id, name: fullName };
    };
    const repeater = await makeLearner(`ZZ Rita Repeater ${fx.sfx}`);
    const mover = await makeLearner(`ZZ Moses Mover ${fx.sfx}`);
    const graduate = await makeLearner(`ZZ Grace Graduate ${fx.sfx}`);
    const leaver = await makeLearner(`ZZ Leo Leaver ${fx.sfx}`);

    await openClasses();
    const dialog = await openPromote(sourceName);
    const repeatLabel = `Repeat — same year-group next year (${againName}, ${fx.nextLabel})`;

    // The default is next year's Form 3 of the same stream for everyone; Repeat is on offer, enabled, and names the Form 2 class it would use.
    for (const l of [repeater, mover, graduate, leaver]) expect(await selectedText(whereSelect(dialog, l.name))).toBe(onwardName);
    await expect(dialog.getByText("4 moving up")).toBeVisible();
    await expect(repeatOption(dialog, repeater.name)).toBeEnabled();
    await expect(repeatOption(dialog, repeater.name)).toHaveText(repeatLabel);
    await expect(dialog).toContainText(`Repeat puts a learner in ${againName} (${fx.nextLabel}), the same year-group again.`);
    await expect(dialog).not.toContainText("Repeat is not available");
    // The Repeat class is also one of next year's classes in the list, and Form 3 is not offered as Repeat.
    await expect(whereSelect(dialog, repeater.name).locator(`optgroup[label="${fx.nextLabel}"] option`, { hasText: againName })).toHaveCount(1);
    await expect(whereSelect(dialog, repeater.name).locator("option", { hasText: new RegExp(`^Repeat .*${onwardName}`) })).toHaveCount(0);

    await whereSelect(dialog, repeater.name).selectOption({ label: repeatLabel });
    expect(await selectedText(whereSelect(dialog, repeater.name))).toBe(repeatLabel);
    await whereSelect(dialog, graduate.name).selectOption({ label: `Graduating — completed ${sourceName}` });
    await whereSelect(dialog, leaver.name).selectOption({ label: "Leaving — withdrawn from school" });
    await expect(dialog.getByText("2 moving up")).toBeVisible();
    await expect(dialog.getByText("0 staying")).toBeVisible();
    await expect(dialog.getByText("1 graduating")).toBeVisible();
    await expect(dialog.getByText("1 leaving the school")).toBeVisible();
    await expect(dialog.getByText("leaving the roll")).toHaveCount(0);
    await shot("w1280-promote-repeat-graduate-leave");

    await dialog.getByRole("button", { name: "Apply" }).click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText("Move 2 up, graduate 1, take 1 off the roll as leaving the school. 0 stay.");
    await confirm.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByRole("status").getByText(`2 moved up, 1 graduated, 1 left the school. ${NOBODY_REACHED}`)).toBeVisible({ timeout: 20_000 });
    await expect(dialog).toHaveCount(0);

    // The API: the repeater is in next year's Form 2, the other mover in Form 3, nobody is left in the class.
    expect((await activeMembers(againId)).map((m) => m.learner_id)).toEqual([repeater.id]);
    expect((await activeMembers(onwardId)).map((m) => m.learner_id)).toEqual([mover.id]);
    expect(await activeMembers(sourceId)).toEqual([]);

    // The reason was stored: graduated for the Graduating row, left for the Leaving row, nothing for the two who moved.
    const read = async (l: { id: string }) => (await api<{ learner: ApiLearnerRead }>("GET", tenantPath(`/learners/${l.id}`))).learner;
    const graduated = await read(graduate);
    const left = await read(leaver);
    expect(graduated.active).toBe(false);
    expect(graduated.departure_reason).toBe("graduated");
    expect(left.active).toBe(false);
    expect(left.departure_reason).toBe("left");
    for (const l of [repeater, mover]) {
      const r = await read(l);
      expect(r.active, l.name).toBe(true);
      expect(r.departure_reason ?? null, l.name).toBeNull();
    }
  });

  test("3c. Repeat in the entry year-group: a learner chosen as Repeat in the Form 1 class lands in the Form 1 class that Set up next year made", async () => {
    const { gamma } = fx.main.learners;
    const years = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
    const nextId = years.find((y) => y.label === fx.nextLabel)!.id;
    const intakeClass = (await api<{ classes: ApiClass[] }>("GET", tenantPath(`/classes?academicYearId=${nextId}&limit=100`))).classes.find((c) => c.name === fx.main.name)!;
    expect(intakeClass, "scenario 2b made next year's Form 1 class").toBeTruthy();
    // Scenario 3 left Gamma in the class.
    expect((await activeMembers(fx.main.id)).map((m) => m.learner_id)).toEqual([gamma.id]);

    await openClasses();
    const dialog = await openPromote(fx.main.name);
    const repeatLabel = `Repeat — same year-group next year (${fx.main.name}, ${fx.nextLabel})`;
    // Repeat is on offer and enabled, and names the Form 1 class that was made for new intake (it is not the "no class for this year-group" case any more).
    await expect(repeatOption(dialog, gamma.name)).toBeEnabled();
    await expect(repeatOption(dialog, gamma.name)).toHaveText(repeatLabel);
    await expect(dialog).toContainText(`Repeat puts a learner in ${fx.main.name} (${fx.nextLabel}), the same year-group again.`);
    await expect(dialog).not.toContainText("Repeat is not available");
    await whereSelect(dialog, gamma.name).selectOption({ label: repeatLabel });
    expect(await selectedText(whereSelect(dialog, gamma.name))).toBe(repeatLabel);
    await dialog.getByRole("button", { name: "Apply" }).click();
    await page.getByRole("alertdialog").getByRole("button", { name: "Apply" }).click();
    await expect(page.getByRole("status").getByText(/1 moved up/)).toBeVisible({ timeout: 20_000 });
    await expect(dialog).toHaveCount(0);

    // The API: Gamma is in next year's Form 1 class, and nobody is left in this year's.
    expect((await activeMembers(intakeClass.id)).map((m) => m.learner_id)).toEqual([gamma.id]);
    expect(await activeMembers(fx.main.id)).toEqual([]);
  });

  test("3d. The family notices: the call asks for them, the toast counts them, and the learner who was told reads the notice in their own inbox", async () => {
    // A class of this spec's own with next year's Form 3 (the default) and Form 2 (Repeat) in one stream. Three learners get their own login
    // (made by the office, as the People page does), one has none, so exactly two of the four who are named can be reached.
    const years = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
    const nextId = years.find((y) => y.label === fx.nextLabel)!.id;
    const stream = `Tell ${fx.sfx}`;
    const makeIn = async (yearId: string, name: string, formLevel: number) => (await api<{ school_class: ApiClass }>("POST", tenantPath("/classes"), {
      academic_year_id: yearId, name, education_level: "secondary", form_level: formLevel, pathway: null, stream, class_teacher_staff_id: null,
    })).school_class.id;
    const sourceName = `ZZ Form 2 Tell ${fx.sfx}`;
    const againName = `ZZ Form 2 TellAgain ${fx.sfx}`;
    const onwardName = `ZZ Form 3 TellOnward ${fx.sfx}`;
    const sourceId = await makeIn(fx.currentYear.id, sourceName, 2);
    const againId = await makeIn(nextId, againName, 2);
    const onwardId = await makeIn(nextId, onwardName, 3);
    let n = 0;
    const makeLearner = async (fullName: string) => {
      n += 1;
      const made = await api<{ learner: { id: string } }>("POST", tenantPath("/learners"), {
        admission_no: `ZZ${fx.sfx}-T${String(n).padStart(2, "0")}`, full_name: fullName, gender: "female", boarding: false, date_of_birth: "2010-06-09",
      });
      await api("POST", tenantPath("/class-memberships"), { learner_id: made.learner.id, class_id: sourceId });
      return { id: made.learner.id, name: fullName };
    };
    const mover = await makeLearner(`ZZ Mona Moved ${fx.sfx}`);
    const repeater = await makeLearner(`ZZ Rosa Repeats ${fx.sfx}`);
    const stayer = await makeLearner(`ZZ Sara Stays ${fx.sfx}`);
    const unreachable = await makeLearner(`ZZ Una Unlinked ${fx.sfx}`);

    // The learner's own login, then a first sign-in that sets the learner's own password (the one-time one only opens the password page).
    const PASSWORD = "ZZ-notice-Pass-2026!";
    const loginOf = async (l: { id: string }): Promise<string> => {
      const issued = (await api<{ account: { login_id: string; one_time_password: string } }>("POST", tenantPath(`/learners/${l.id}/student-account`), {})).account;
      const signIn = await fetch(`${seed.apiUrl}/v1/auth/login/login-id`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ tenantId: seed.tenantId, loginId: issued.login_id, password: issued.one_time_password }),
      });
      expect(signIn.status, "the learner's first sign-in").toBe(200);
      const first = ((await signIn.json()) as { token: string }).token;
      const changed = await fetch(`${seed.apiUrl}/v1/auth/password/change`, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${first}` },
        body: JSON.stringify({ currentPassword: issued.one_time_password, newPassword: PASSWORD }),
      });
      expect(changed.status, "the learner sets their own password").toBe(200);
      return first;
    };
    const inboxOf = async (bearer: string): Promise<{ subject: string; body: string }[]> => {
      const res = await fetch(`${seed.apiUrl}${tenantPath("/communications/announcements/inbox?limit=100")}`, {
        headers: { Accept: "application/json", Authorization: `Bearer ${bearer}`, "X-Tenant-Id": seed.tenantId },
      });
      expect(res.status, "the learner reads their inbox").toBe(200);
      return ((await res.json()) as { announcements: { subject: string; body: string }[] }).announcements;
    };
    const moverToken = await loginOf(mover);
    const repeaterToken = await loginOf(repeater);
    const stayerToken = await loginOf(stayer);
    const ours = <T extends { subject: string }>(list: T[]): T[] => list.filter((a) => a.subject.includes(fx.sfx));
    for (const t of [moverToken, repeaterToken, stayerToken]) expect(ours(await inboxOf(t)), "nothing yet, before the promotion").toEqual([]);

    await openClasses();
    const dialog = await openPromote(sourceName);
    // Before Apply the window says who is told, that a repeat is announced as repeating, and that a learner left at Stay is told nothing.
    await expect(dialog).toContainText("Families are told in the app: each guardian and the learner's own login gets a notice.");
    await expect(dialog).toContainText("A learner moved into a class of the same year-group (a repeat) is announced as repeating.");
    await expect(dialog).toContainText("A learner left at Stay is not named, and is not told anything.");
    await expect(dialog).not.toContainText("Nobody is sent a notice");

    const repeatLabel = `Repeat — same year-group next year (${againName}, ${fx.nextLabel})`;
    for (const l of [mover, repeater, stayer, unreachable]) expect(await selectedText(whereSelect(dialog, l.name))).toBe(onwardName);
    await whereSelect(dialog, repeater.name).selectOption({ label: repeatLabel });
    await whereSelect(dialog, stayer.name).selectOption(sourceId);
    await expect(dialog.getByText("3 moving up")).toBeVisible();
    await expect(dialog.getByText("1 staying")).toBeVisible();

    await dialog.getByRole("button", { name: "Apply" }).click();
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toContainText("Move 3 up, take 0 off the roll. 1 stay. Each guardian and each learner's own login will get a notice in the app.");
    const promotionCall = page.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/classes/${sourceId}/promotion`));
    await confirm.getByRole("button", { name: "Apply" }).click();
    // The call asks for the notices (and a learner left at Stay is in none of its lists).
    const sentBody = (await promotionCall).postDataJSON() as { moves: { to_class_id: string; learner_ids: string[] }[]; notify_families?: boolean };
    expect(sentBody.notify_families).toBe(true);
    expect(sentBody.moves.flatMap((m) => m.learner_ids).sort()).toEqual([mover.id, repeater.id, unreachable.id].sort());
    await expect(page.getByRole("status").getByText("3 moved up, 0 taken off the roll. 2 notices sent.")).toBeVisible({ timeout: 20_000 });
    await expect(dialog).toHaveCount(0);

    // The roll, by the API.
    expect((await activeMembers(againId)).map((m) => m.learner_id)).toEqual([repeater.id]);
    expect((await activeMembers(onwardId)).map((m) => m.learner_id).sort()).toEqual([mover.id, unreachable.id].sort());
    expect((await activeMembers(sourceId)).map((m) => m.learner_id)).toEqual([stayer.id]);

    // The notices, read back through the API as the recipients: the mover is congratulated with the class they moved into, the repeater is
    // announced as repeating (the API reads it from the two classes: the same year-group), the learner left at Stay is told nothing.
    const moved = ours(await inboxOf(moverToken));
    expect(moved.map((a) => a.subject)).toEqual([`Congratulations, ${mover.name}!`]);
    expect(moved[0]!.body).toBe(`${mover.name} has been promoted from ${sourceName} to ${onwardName}. Well done this year!`);
    const repeated = ours(await inboxOf(repeaterToken));
    expect(repeated.map((a) => a.subject)).toEqual([`${repeater.name} will repeat ${sourceName}`]);
    expect(repeated[0]!.body).toBe(`${repeater.name} will repeat ${sourceName} next term rather than moving up. Reach out to the school office if you'd like to talk it through.`);
    expect(ours(await inboxOf(stayerToken))).toEqual([]);
  });

  test("4. The top class defaults to Graduating, and a learner who moved elsewhere meanwhile gives a plain error and keeps the window open", async () => {
    await openClasses();
    const dialog = await openPromote(fx.top.name);
    for (const l of fx.top.learners) {
      expect(await selectedText(whereSelect(dialog, l.name))).toBe(`Graduating — completed ${fx.top.name}`);
    }
    await expect(dialog.getByText("3 graduating")).toBeVisible();
    await expect(dialog.getByText("0 leaving the school")).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Apply" })).toBeEnabled();

    // Repeat at the top of the school: on offer exactly when a later year already has a Form 4 class (read from the API, as scenario 2 does), else
    // disabled with its reason. Either way Graduating stays the default and no other year-group is offered as Repeat.
    const allYears = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
    const laterYears = allYears.filter((y) => y.label > fx.currentYear.label);
    let form4Later = 0;
    for (const y of laterYears) {
      const cs = (await api<{ classes: (ApiClass & { education_level?: string })[] }>("GET", tenantPath(`/classes?academicYearId=${y.id}&limit=100`))).classes;
      form4Later += cs.filter((c) => c.form_level === 4 && (c.education_level ?? "secondary") === "secondary").length;
    }
    const topRepeat = repeatOption(dialog, fx.top.learners[0]!.name);
    if (form4Later === 0) {
      await expect(topRepeat).toBeDisabled();
      await expect(dialog).toContainText("Repeat is not available: Next year has no class for this year-group yet. Set up next year first.");
    } else {
      await expect(topRepeat).toBeEnabled();
    }

    // Another tab (here, the API) takes one learner off the class first.
    const first = fx.top.learners[0]!;
    const membership = (await activeMembers(fx.top.id)).find((m) => m.learner_id === first.id)!;
    await api("POST", tenantPath(`/class-memberships/${membership.id}/archive`), {});

    await dialog.getByRole("button", { name: "Apply" }).click();
    await expect(page.getByRole("alertdialog")).toContainText("Move 0 up, graduate 3. 0 stay.");
    await page.getByRole("alertdialog").getByRole("button", { name: "Apply" }).click();
    const alert = page.getByRole("alert").filter({ hasText: /\S/ }).first();
    await expect(alert).toBeVisible({ timeout: 15_000 });
    const sentence = (await alert.innerText()).replace(/\s+/g, " ").trim();
    test.info().annotations.push({ type: "409 sentence", description: sentence });
    expect(sentence).not.toMatch(/\b409\b|undefined|\[object/i);
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Apply" })).toBeEnabled();
    await shot("w1280-promote-error");

    await page.keyboard.press("Escape");
    await expect(dialog).toHaveCount(0);
  });

  test("5. Keyboard: Enter on Apply asks first, and Escape closes one layer at a time", async () => {
    await openClasses();
    const dialog = await openPromote(fx.top.name);

    // Enter on the focused Apply button opens the confirm, not the call.
    await dialog.getByRole("button", { name: "Apply" }).focus();
    await page.keyboard.press("Enter");
    const confirm = page.getByRole("alertdialog");
    await expect(confirm).toBeVisible();
    // Escape on the confirm closes the confirm. Whether the window under it stays is noted, not asserted.
    await page.keyboard.press("Escape");
    await expect(confirm).toHaveCount(0);
    const stillOpen = await dialog.count();
    test.info().annotations.push({ type: "Escape on the confirm", description: stillOpen ? "closed the confirm only" : "closed the confirm and the window" });
    if (stillOpen) {
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);
    }
    const focusedAfter = await page.evaluate(() => { const el = document.activeElement as HTMLElement | null; return el ? `${el.tagName}:${(el.textContent ?? "").trim().slice(0, 30)}` : "none"; });
    test.info().annotations.push({ type: "focus after the window closed", description: focusedAfter });
  });

  // KNOWN BUG, so it is expected to fail (as the QA16 walks do): Modal only moves focus at the moment it mounts, and both windows mount with a
  // skeleton (the roster and the classes are still being read), so there is nothing to focus and focus stays on the button behind the window.
  // Modal's comment says focus is trapped; nothing traps it, so Tab then walks the Classes page under the backdrop. The day Modal is fixed this
  // test passes, which makes test.fail() report it: delete the line.
  test("5b. Keyboard: focus moves into the Promote window when it opens and stays there", async () => {
    test.fail();
    await openClasses();
    await classRow(fx.top.name).getByRole("button", { name: "Promote" }).click();
    const dialog = promoteDialog(fx.top.name);
    await expect(dialog.getByText(/moving up/)).toBeVisible({ timeout: 15_000 });
    const inside = () => page.evaluate(() => Boolean(document.activeElement?.closest('[role="dialog"], [role="alertdialog"]')));
    expect(await inside(), "focus is inside the window right after it opens").toBe(true);
    for (let i = 0; i < 40; i += 1) {
      await page.keyboard.press("Tab");
      expect(await inside(), `focus stays in the window on Tab ${i + 1}`).toBe(true);
    }
  });

  test("6. A teacher with no admin rights: what the Classes page does for them", async ({ browser }, testInfo) => {
    const teacherContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL, viewport: { width: 1280, height: 720 } });
    const teacher = await teacherContext.newPage();
    const teacherErrors: string[] = [];
    teacher.on("pageerror", (err) => teacherErrors.push(err.message));
    try {
      await signInTeacher(teacher, seed);
      await expect(teacher.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Classes", exact: true })).toHaveCount(0);
      await teacher.goto(`/s/${seed.slug}/admin/classes`);
      await teacher.waitForLoadState("networkidle");
      testInfo.annotations.push({ type: "teacher at /admin/classes", description: new URL(teacher.url()).pathname });
      if (SHOTS_DIR) await teacher.screenshot({ path: resolve(SHOTS_DIR, "teacher-admin-classes.png") });
      await expect(teacher.getByRole("button", { name: "Set up next year" })).toHaveCount(0);
      await expect(teacher.getByRole("button", { name: "Promote" })).toHaveCount(0);
      expect(teacherErrors).toEqual([]);
    } finally {
      await teacherContext.close();
    }
  });

  test("6b. A class teacher promotes their own class from My classes: Promote only on a class they lead, no Graduating or Leaving, and the learner is in next year's class", async ({ browser }, testInfo) => {
    const teacherContext = await browser.newContext({ baseURL: testInfo.project.use.baseURL, viewport: { width: 1280, height: 720 } });
    const teacher = await teacherContext.newPage();
    const teacherErrors: string[] = [];
    let teacherToken: string | null = null;
    teacher.on("pageerror", (err) => teacherErrors.push(err.message));
    teacher.on("request", (req) => {
      const auth = req.headers().authorization;
      if (auth && req.url().startsWith(seed.apiUrl)) teacherToken = auth.replace(/^Bearer /, "");
    });
    try {
      await signInTeacher(teacher, seed);
      await expect.poll(() => teacherToken, { timeout: 15_000 }).not.toBeNull();
      // The teacher's own staff id (the seeded teacher has a staff record linked to the sign-in), asked as the teacher.
      const meRes = await fetch(`${seed.apiUrl}${tenantPath("/staff/me")}`, { headers: { Accept: "application/json", Authorization: `Bearer ${teacherToken ?? ""}`, "X-Tenant-Id": seed.tenantId } });
      expect(meRes.status).toBe(200);
      const staffId = ((await meRes.json()) as { staff: { id: string } }).staff.id;

      // This run's own classes, made by the admin through the API: two the teacher LEADS (Form 1 with a mover and a stayer, Form 4 with one
      // learner), one they only TEACH A SUBJECT in, and next year's Form 2 for the mover.
      const years = (await api<{ academic_years: ApiYear[] }>("GET", tenantPath("/academic-years?limit=100"))).academic_years;
      const nextYear = years.find((y) => y.label === fx.nextLabel);
      if (!nextYear) throw new Error("Next year's academic year does not exist: scenario 2 makes it.");
      const makeClass = async (yearId: string, name: string, formLevel: number, stream: string, teacherStaffId: string | null) => (await api<{ school_class: ApiClass }>("POST", tenantPath("/classes"), {
        academic_year_id: yearId, name, education_level: "secondary", form_level: formLevel, pathway: null, stream, class_teacher_staff_id: teacherStaffId,
      })).school_class.id;
      const leadName = `ZZ Form 1 Lead ${fx.sfx}`;
      const topName = `ZZ Form 4 Lead ${fx.sfx}`;
      const subjName = `ZZ Form 1 Subject ${fx.sfx}`;
      const nextName = `ZZ Form 2 Lead ${fx.sfx}`;
      const leadId = await makeClass(fx.currentYear.id, leadName, 1, `Lead ${fx.sfx}`, staffId);
      const topId = await makeClass(fx.currentYear.id, topName, 4, `LeadTop ${fx.sfx}`, staffId);
      const subjId = await makeClass(fx.currentYear.id, subjName, 1, `Subject ${fx.sfx}`, null);
      const nextId = await makeClass(nextYear.id, nextName, 2, `Lead ${fx.sfx}`, null);
      const subjects = (await api<{ subjects: { id: string }[] }>("GET", tenantPath("/subjects?limit=1"))).subjects;
      await api("POST", tenantPath("/teaching-assignments"), { staff_member_id: staffId, class_id: subjId, subject_id: subjects[0]!.id });
      let n = 0;
      const makeLearner = async (classId: string, fullName: string) => {
        n += 1;
        const made = await api<{ learner: { id: string } }>("POST", tenantPath("/learners"), {
          admission_no: `ZZ${fx.sfx}-L${String(n).padStart(2, "0")}`, full_name: fullName, gender: "female", boarding: false, date_of_birth: "2011-03-14",
        });
        await api("POST", tenantPath("/class-memberships"), { learner_id: made.learner.id, class_id: classId });
        return { id: made.learner.id, name: fullName };
      };
      const mover = await makeLearner(leadId, `ZZ Lead Mover ${fx.sfx}`);
      const stayer = await makeLearner(leadId, `ZZ Lead Stayer ${fx.sfx}`);
      const topLearner = await makeLearner(topId, `ZZ Lead Top ${fx.sfx}`);
      await makeLearner(subjId, `ZZ Subject Learner ${fx.sfx}`);

      await teacher.goto(`/s/${seed.slug}/teacher/classes`);
      await expect(teacher.getByRole("heading", { name: "My classes", exact: true })).toBeVisible({ timeout: 15_000 });
      const perPage = teacher.getByLabel("Rows per page");
      if (await perPage.count()) await perPage.selectOption("100");
      const row = (name: string) => teacher.locator('[role="row"]', { hasText: name }).first();
      for (const name of [leadName, topName, subjName]) await expect(row(name)).toBeVisible({ timeout: 15_000 });

      // Promote on the classes they lead, never on the one they only teach a subject in; Attendance and Gradebook stay on every row.
      await expect(row(leadName)).toContainText("Class teacher");
      await expect(row(subjName)).toContainText("Subject teacher");
      await expect(row(leadName).getByRole("button", { name: "Promote" })).toBeVisible();
      await expect(row(topName).getByRole("button", { name: "Promote" })).toBeVisible();
      await expect(row(subjName).getByRole("button", { name: "Promote" })).toHaveCount(0);
      await expect(row(subjName).getByRole("button", { name: "Attendance" })).toBeVisible();
      await expect(row(subjName).getByRole("button", { name: "Gradebook" })).toBeVisible();

      // The window: built from the one roster read for a person with no Academics or People right; no Graduating, no Leaving, the plain line.
      await row(leadName).getByRole("button", { name: "Promote" }).click();
      const dialog = teacher.getByRole("dialog", { name: `Promote · ${leadName}` });
      await expect(dialog).toBeVisible();
      await expect(dialog.getByText(/moving up/)).toBeVisible({ timeout: 15_000 });
      await expect(dialog.getByText("Graduating and leaving are done by the school office.")).toBeVisible();
      await expect(dialog.getByText(mover.name, { exact: true })).toBeVisible();
      await expect(dialog.getByText(stayer.name, { exact: true })).toBeVisible();
      await expect(dialog.locator("option", { hasText: /Graduating|Leaving/ })).toHaveCount(0);
      // The default is next year's Form 2 of the same stream for both; the teacher leaves the stayer where they are.
      expect(await selectedText(whereSelect(dialog, mover.name))).toBe(nextName);
      expect(await selectedText(whereSelect(dialog, stayer.name))).toBe(nextName);
      await whereSelect(dialog, stayer.name).selectOption({ label: `Stay in ${leadName} (not moved)` });
      await expect(dialog.getByText("1 moving up")).toBeVisible();
      await expect(dialog.getByText("1 staying")).toBeVisible();
      await dialog.getByRole("button", { name: "Apply" }).click();
      const confirm = teacher.getByRole("alertdialog");
      await expect(confirm).toContainText(`Apply this to ${leadName}?`);
      await expect(confirm).toContainText("Move 1 up, take 0 off the roll. 1 stay. Each guardian and each learner's own login will get a notice in the app.");
      const teacherCall = teacher.waitForRequest((r) => r.method() === "POST" && r.url().endsWith(`/classes/${leadId}/promotion`));
      await confirm.getByRole("button", { name: "Apply" }).click();
      // A class teacher's call carries the moves and the notices only: never a leaver or a graduate (the API refuses those with 403).
      const teacherBody = (await teacherCall).postDataJSON() as Record<string, unknown>;
      expect(Object.keys(teacherBody).sort()).toEqual(["moves", "notify_families"]);
      expect(teacherBody.notify_families).toBe(true);
      await expect(teacher.getByRole("status").getByText(`1 moved up, 0 taken off the roll. ${NOBODY_REACHED}`)).toBeVisible({ timeout: 20_000 });
      await expect(dialog).toHaveCount(0);

      // The roll, by the API: the mover is in next year's class, the stayer is still in this one, nobody is off the roll.
      expect((await activeMembers(nextId)).map((m) => m.learner_id)).toEqual([mover.id]);
      expect((await activeMembers(leadId)).map((m) => m.learner_id)).toEqual([stayer.id]);
      for (const l of [mover, stayer]) {
        const read = (await api<{ learner: ApiLearnerRead }>("GET", tenantPath(`/learners/${l.id}`))).learner;
        expect(read.active, l.name).toBe(true);
        expect(read.departure_reason ?? null, l.name).toBeNull();
      }

      // The top of the school: the default is Stay (never Graduating), nothing can be applied, and the plain line is there.
      await row(topName).getByRole("button", { name: "Promote" }).click();
      const top = teacher.getByRole("dialog", { name: `Promote · ${topName}` });
      await expect(top.getByText(/moving up/)).toBeVisible({ timeout: 15_000 });
      expect(await selectedText(whereSelect(top, topLearner.name))).toBe(`Stay in ${topName} (not moved)`);
      await expect(top.getByText("1 staying")).toBeVisible();
      await expect(top.locator("option", { hasText: /Graduating|Leaving/ })).toHaveCount(0);
      await expect(top.getByText(/\d+ graduating/)).toHaveCount(0);
      await expect(top.getByRole("button", { name: "Apply" })).toBeDisabled();
      await expect(top.getByText("Graduating and leaving are done by the school office.")).toBeVisible();
      await teacher.keyboard.press("Escape");
      await expect(top).toHaveCount(0);
      expect((await activeMembers(topId)).map((m) => m.learner_id)).toEqual([topLearner.id]);
      expect(teacherErrors).toEqual([]);
    } finally {
      await teacherContext.close();
    }
  });

  test("7. Layout at 1280, 760 and 390 px: both windows fit, scroll inside themselves, and keep their buttons reachable", async () => {
    test.setTimeout(240_000);
    for (const width of [1280, 760, 390]) await test.step(`${width}px`, async () => {
      await page.setViewportSize({ width, height: width === 1280 ? 720 : width === 760 ? 900 : 844 });
      await openClasses();

      // "Set up next year" with the long class name in its table.
      await page.getByRole("button", { name: "Set up next year" }).click();
      const setUp = setUpDialog();
      await expect(setUp.getByText(/to make/)).toBeVisible({ timeout: 15_000 });
      await shot(`w${width}-setup`);
      await expectWindowFits(setUp);
      const longInput = setUp.getByLabel(`Name of next year's class for ${fx.crowd.name}`);
      await expect(longInput).toBeVisible();
      expect(await longInput.evaluate((el) => (el as HTMLInputElement).value.length)).toBe(fx.crowd.name.length);
      const findingsSetUp = (await axeFindings(page, "admin", "classes: set up next year", width, '[role="dialog"]')).filter((f) => !isKnownContrast(f));
      expect(findingsSetUp.map((f) => `${f.kind}: ${f.detail}`)).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(setUp).toHaveCount(0);

      // "Promote" with 35 learners in a class whose name is as long as the API allows.
      const dialog = await openPromote(fx.crowd.name);
      await expect(dialog.locator("li")).toHaveCount(fx.crowd.learnerCount);
      await shot(`w${width}-promote-many`);
      await expectWindowFits(dialog);
      // The list scrolls inside the window: the last learner is reachable and Apply is not pushed off screen.
      const lastLearner = dialog.locator("li").last();
      await lastLearner.scrollIntoViewIfNeeded();
      await shot(`w${width}-promote-many-scrolled`);
      await expect(dialog.getByRole("button", { name: "Cancel" })).toBeInViewport();
      await expect(dialog.getByRole("button", { name: "Apply" })).toBeInViewport();
      const findingsPromote = (await axeFindings(page, "admin", "classes: promote", width, '[role="dialog"]')).filter((f) => !isKnownContrast(f));
      expect(findingsPromote.map((f) => `${f.kind}: ${f.detail}`)).toEqual([]);
      await page.keyboard.press("Escape");
      await expect(dialog).toHaveCount(0);

      // The error state in the same window size.
      // A learner the window will list but the API no longer has in the class (taken out after the window opened), so Apply is refused whole.
      const stale = await api<{ learner: { id: string } }>("POST", tenantPath("/learners"), {
        admission_no: `ZZ${fx.sfx}-E${width}`, full_name: `ZZ Stale ${width} ${fx.sfx}`, gender: "male", boarding: false, date_of_birth: "2011-03-14",
      });
      await api("POST", tenantPath("/class-memberships"), { learner_id: stale.learner.id, class_id: fx.top.id });
      await openClasses();
      const top = await openPromote(fx.top.name);
      const staleMembership = (await activeMembers(fx.top.id)).find((m) => m.learner_id === stale.learner.id)!;
      await api("POST", tenantPath(`/class-memberships/${staleMembership.id}/archive`), {});
      await top.getByRole("button", { name: "Apply" }).click();
      await page.getByRole("alertdialog").getByRole("button", { name: "Apply" }).click();
      await expect(page.getByRole("alert").filter({ hasText: /\S/ }).first()).toBeVisible({ timeout: 15_000 });
      await shot(`w${width}-promote-error`);
      await expectWindowFits(top);
      await page.keyboard.press("Escape");
    });
  });

  test("8. No page error was thrown in the admin's tab", () => {
    expect(pageErrors).toEqual([]);
  });
});
