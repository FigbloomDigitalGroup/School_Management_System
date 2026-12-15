import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { SeedOutput } from "../../scripts/api-seed/seed";
import { computeTotpCode } from "../../scripts/api-seed/totp";
import { confirmDialog } from "../support/confirm";

const SEED_PATH = process.env.API_SEED_OUTPUT
  ? resolve(process.cwd(), process.env.API_SEED_OUTPUT)
  : resolve(tmpdir(), "figbloom-api-seed.json");

function loadSeed(): SeedOutput {
  if (!existsSync(SEED_PATH)) {
    throw new Error(`Missing API seed output at ${SEED_PATH}. Run "npm run api:seed" against a local apps/api first.`);
  }
  return JSON.parse(readFileSync(SEED_PATH, "utf8")) as SeedOutput;
}

async function signOut(page: Page) {
  await page.getByRole("navigation", { name: "Main" }).locator('button[aria-haspopup="menu"]').click();
  await page.getByRole("menuitem", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/\/signin/, { timeout: 15_000 });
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

/**
 * The API build runs the draft workflow (ReportCards.draftWorkflow): the office prepares a class's cards from the exams it picks, and
 * "Prepare" stays off while the class has no exam. The demo school has none, so this makes one for Form 1 East with a mark for every
 * learner in it and publishes it, with the admin's own token (the one the browser sent). Each run makes a new one, with its own title.
 */
async function makePublishedExam(seed: SeedOutput, token: string): Promise<string> {
  const tenantPath = (rest: string) => `/v1/tenants/${seed.tenantId}${rest}`;
  async function api<T>(method: "GET" | "POST", path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${seed.apiUrl}${path}`, {
      method,
      headers: {
        Accept: "application/json",
        Authorization: `Bearer ${token}`,
        "X-Tenant-Id": seed.tenantId,
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} answered ${res.status}: ${text.slice(0, 200)}`);
    return JSON.parse(text) as T;
  }

  // The current term, which is the one the page opens on, and the class of that term's year.
  const term = (await api<{ terms: { id: string; academic_year_id: string; is_current: boolean }[] }>("GET", tenantPath("/academic-terms?limit=100"))).terms
    .find((t) => t.is_current);
  const klass = term && (await api<{ classes: { id: string; name: string }[] }>("GET", tenantPath(`/classes?academicYearId=${term.academic_year_id}&limit=100`))).classes
    .find((c) => c.name === "Form 1 East");
  const subject = (await api<{ subjects: { id: string; name: string }[] }>("GET", tenantPath("/subjects?limit=100"))).subjects
    .find((x) => x.name === seed.seeded.subjects[0]);
  if (!term || !klass || !subject) throw new Error(`The demo school is missing a current term, Form 1 East or ${seed.seeded.subjects[0]}.`);
  const members = (await api<{ memberships: { learner_id: string }[] }>("GET", tenantPath(`/class-memberships?classId=${klass.id}&active=true&limit=100`))).memberships;
  expect(members.length, "Form 1 East has learners in the demo school").toBeGreaterThan(0);

  const title = `Report cards e2e ${Date.now()}`;
  const made = await api<{ assessment: { id: string } }>("POST", tenantPath("/assessments"), {
    class_id: klass.id, subject_id: subject.id, term_id: term.id, title, kind: "exam", max_score: 100,
  });
  for (const [i, m] of members.entries()) {
    await api("POST", tenantPath(`/assessments/${made.assessment.id}/marks`), { learner_id: m.learner_id, score: 60 + i });
  }
  await api("POST", tenantPath(`/assessments/${made.assessment.id}/publish`), {});
  return title;
}

test.describe("Report cards on the new API (VITE_BACKEND=api)", () => {
  test("admin opens Report cards, prepares a class and sends it to families, and plain teacher views without errors", async ({ page }) => {
    test.setTimeout(90_000);
    const seed = loadSeed();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    let token: string | null = null;
    page.on("request", (req) => {
      const auth = req.headers().authorization;
      if (auth && req.url().startsWith(seed.apiUrl)) token = auth.replace(/^Bearer /, "");
    });

    // 1. Admin opens Report cards from the sidebar.
    await signInAdmin(page, seed);
    await expect.poll(() => token, { timeout: 15_000 }).not.toBeNull();
    const examTitle = await makePublishedExam(seed, token!);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Report cards" }).click();
    await expect(page).toHaveURL(new RegExp(`/s/${seed.slug}/admin/report-cards`));
    // exact: the class list below has its own heading ("Form 1 East · 0 report cards"), which a substring match also hits.
    await expect(page.getByRole("heading", { name: "Report cards", exact: true })).toBeVisible();

    const main = page.locator("main");
    await expect(main.locator("#rc-term")).toBeVisible({ timeout: 15_000 });
    await expect(main.locator("#rc-class")).toBeVisible();

    // Unsupported controls must stay hidden on the API build.
    await expect(main.getByRole("button", { name: /Sign \d+ card/i })).toHaveCount(0);
    await expect(main.getByRole("button", { name: /Draft comments with Bloom/i })).toHaveCount(0);
    await expect(main.getByRole("button", { name: /Suggest missing comments/i })).toHaveCount(0);
    await expect(main.getByRole("button", { name: /Withdraw all/i })).toHaveCount(0);

    // Prepare the selected class as drafts, from the exam made above (it is offered ticked: it has results out).
    await expect(main.getByRole("checkbox", { name: new RegExp(examTitle) })).toBeChecked({ timeout: 15_000 });
    const prepareBtn = main.getByRole("button", { name: /Prepare( report cards| again)/i });
    await expect(prepareBtn).toBeEnabled({ timeout: 15_000 });
    await prepareBtn.click();
    await expect(page.getByText(/\d+ draft report cards? prepared\./i)).toBeVisible({ timeout: 15_000 });

    // The cards are drafts until the office sends them: a second, confirmed step.
    const sendBtn = main.getByRole("button", { name: /^Send \d+ to families$/i });
    await expect(sendBtn).toBeVisible({ timeout: 15_000 });
    await sendBtn.click();
    expect(await confirmDialog(page, "Send")).toMatch(/Send \d+ report cards? to families\?/i);
    await expect(page.getByText("Report cards sent to families.")).toBeVisible({ timeout: 15_000 });

    await signOut(page);

    // 2. Plain teacher opens Report cards from the sidebar and sees the read-only view without crashing.
    await signInTeacher(page, seed);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Report cards" }).click();
    await expect(page).toHaveURL(new RegExp(`/s/${seed.slug}/teacher/report-cards`));
    await expect(page.getByRole("heading", { name: "Report cards", exact: true })).toBeVisible();
    await expect(main.locator("#rc-class")).toBeVisible({ timeout: 15_000 });
    // Teacher cannot publish.
    await expect(main.getByRole("button", { name: /Publish/i })).toHaveCount(0);

    expect(errors).toEqual([]);
  });
});
