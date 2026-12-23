import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { SeedOutput } from "../../scripts/api-seed/seed";
import { computeTotpCode } from "../../scripts/api-seed/totp";

/**
 * Updating learners who are already on the roster from a CSV file, in a real browser (VITE_BACKEND=api): the Fleet page's "Import bus
 * riders" (bus columns only) and the People page's "Update learners from CSV" (details and activities here; the dialog and the rules are
 * the same, see apps/api/docs/LEARNER-UPDATES-CSV-IMPORT.md).
 *
 * The spec first imports three learners of its own through the learner import (admission numbers carry a per-run suffix, so a second run on
 * the same database makes its own), and makes one route with one stop and one activity through the API (the seed has none). Then:
 *  - a bus file that names a route the school does not have is refused, with its line, and cannot be imported;
 *  - the corrected bus file shows what it would do, is applied, and the same file again says there is nothing to change;
 *  - on the People page, a file with an unknown activity is refused by line, and the corrected one adds a home address and activity places,
 *    and the same file again says there is nothing to change.
 *
 * Set LEARNER_UPDATES_SHOTS_DIR to a folder to also save screenshots of the dialog at 1280 and 390 px (nothing is written otherwise).
 */

const SEED_PATH = process.env.API_SEED_OUTPUT
  ? resolve(process.cwd(), process.env.API_SEED_OUTPUT)
  : resolve(tmpdir(), "figbloom-api-seed.json");

function loadSeed(): SeedOutput {
  if (!existsSync(SEED_PATH)) {
    throw new Error(`Missing API seed output at ${SEED_PATH}. Run "npm run api:seed" against a local apps/api first.`);
  }
  return JSON.parse(readFileSync(SEED_PATH, "utf8")) as SeedOutput;
}

/** Signs in as the seeded admin, waiting for the next TOTP step rather than replaying one the API already accepted. */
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
      await expect(page).toHaveURL(adminUrl, { timeout: 8_000 });
      return;
    } catch {
      if (attempt === 1) throw new Error("Admin MFA sign-in did not complete after waiting for next TOTP step.");
    }
  }
}

const SHOTS_DIR = process.env.LEARNER_UPDATES_SHOTS_DIR ? resolve(process.cwd(), process.env.LEARNER_UPDATES_SHOTS_DIR) : null;

/** The dialog as it is now, at a desktop and a phone width, when LEARNER_UPDATES_SHOTS_DIR is set. */
async function shoot(page: Page, name: string) {
  if (!SHOTS_DIR) return;
  mkdirSync(SHOTS_DIR, { recursive: true });
  const original = page.viewportSize();
  for (const [label, size] of [["1280", { width: 1280, height: 900 }], ["390", { width: 390, height: 800 }]] as const) {
    await page.setViewportSize(size);
    await page.waitForTimeout(250);
    await page.screenshot({ path: resolve(SHOTS_DIR, `${name}-${label}.png`) });
  }
  if (original) await page.setViewportSize(original);
}

const csvFile = (name: string, text: string) => ({ name, mimeType: "text/csv", buffer: Buffer.from(text, "utf8") });

test.describe("Updating learners from a CSV file on the new API (VITE_BACKEND=api)", () => {
  test("a bus file with an unknown route is refused by line; the corrected one is applied and the same file again changes nothing; details and activities work the same way on the People page", async ({ page }) => {
    test.setTimeout(240_000);
    const seed = loadSeed();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));
    let token: string | null = null;
    page.on("request", (req) => {
      const auth = req.headers().authorization;
      if (auth && req.url().startsWith(seed.apiUrl)) token = auth.replace(/^Bearer /, "");
    });

    const run = Date.now().toString(36).slice(-5).toUpperCase();
    const adm = (n: number) => `LU${run}-${n}`;
    const className = seed.seeded.classes[0]!;
    const routeName = `Route LU${run}`;
    const stopName = `Stop LU${run}`;
    const activityName = `Club LU${run}`;
    const tenantPath = (rest: string) => `/v1/tenants/${seed.tenantId}${rest}`;

    async function api<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown): Promise<T> {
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

    await signInAdmin(page, seed);
    await expect.poll(() => token, { timeout: 15_000 }).not.toBeNull();
    await page.goto(`/s/${seed.slug}/admin/people`);
    await expect(page.getByRole("heading", { name: "Students & staff" })).toBeVisible();

    // ---- three learners, through the learner import
    await page.getByRole("button", { name: "Import from CSV", exact: true }).click();
    await page.getByLabel("CSV file").setInputFiles(
      csvFile(
        "learners.csv",
        ["admission_no,full_name,gender,class,boarding,date_of_birth",
          `${adm(1)},Amani Lupo ${run},female,${className},no,2014-02-03`,
          `${adm(2)},Baraka Lupo ${run},male,${className},no,2016-05-06`,
          `${adm(3)},Chebet Kipto ${run},female,${className},no,2015-07-08`].join("\n"),
      ),
    );
    await expect(page.getByText(/3 of 3 rows ready to import/)).toBeVisible();
    await page.getByRole("button", { name: /Import 3 learners/ }).click();
    await expect(page.getByText("Imported 3 learners.")).toBeVisible({ timeout: 20_000 });

    // ---- one route with one stop, and one activity (the seed has neither)
    const { route } = await api<{ route: { id: string } }>("POST", tenantPath("/transport-routes"), { name: routeName });
    await api("PUT", tenantPath(`/transport-routes/${route.id}/stops`), { stops: [{ name: stopName, lat: -1.2185, lng: 36.9226 }] });
    await api("POST", tenantPath("/activities"), { name: activityName, category: "club", description: "", meeting_schedule: "" });

    // ---- the Fleet page: a bus file with a route the school does not have
    await page.goto(`/s/${seed.slug}/admin/fleet`);
    await expect(page.getByRole("heading", { name: "Buses and drivers" })).toBeVisible();
    await page.getByRole("button", { name: "Import bus riders", exact: true }).click();
    const bus = page.getByRole("dialog");
    await expect(bus.getByRole("heading", { name: "Import bus riders" })).toBeVisible();
    // the rules the school's owner decided are on the screen before a file is chosen
    await expect(bus).toContainText("Boarders are not put on a bus");
    await expect(bus).toContainText("500 changes per file");
    const busButton = bus.getByRole("button", { name: "Import bus riders", exact: true });
    await expect(busButton).toBeDisabled();
    const busFile = bus.getByLabel("CSV file");
    await busFile.setInputFiles(
      csvFile(
        "bad-bus.csv",
        ["admission_no,route,stop,trip",
          `${adm(1)},${routeName},${stopName},two way`,
          `${adm(2)},Nowhere ${run},${stopName},`].join("\n"),
      ),
    );
    await expect(bus.getByText(/1 of 2 rows ready · 1 need fixing/)).toBeVisible({ timeout: 15_000 });
    const busProblems = bus.getByLabel("Problems in the file");
    await expect(busProblems).toContainText(`Line 3: route "Nowhere ${run}" is not one of this school's bus routes`);
    // with a problem in the file, nothing is said about what an import would do: it would do nothing
    await expect(bus.getByText(/learners? will be updated/)).toHaveCount(0);
    await expect(busButton).toBeDisabled();
    await shoot(page, "bus-problems");

    // ---- the corrected bus file: what it would do is shown first, then it is done
    const goodBus = csvFile(
      "bus.csv",
      ["admission_no,route,stop,trip",
        `${adm(1)},${routeName},${stopName},two way`,
        `${adm(2)},${routeName.toUpperCase()},${stopName},`].join("\n"),
    );
    await busFile.setInputFiles(goodBus);
    await expect(bus.getByText("All 2 rows ready to import.")).toBeVisible({ timeout: 15_000 });
    await expect(bus.getByText("The file has columns for bus.")).toBeVisible();
    await expect(bus.getByText("2 learners will be updated.")).toBeVisible();
    await expect(bus.getByText("2 put on a bus", { exact: true })).toBeVisible();
    // the stop has no fare band yet: said as a notice, which does not stop the import
    await expect(bus.getByLabel("Notices about the file")).toContainText("cannot be billed transport");
    const busRows = bus.getByLabel("The first rows of the file");
    await expect(busRows).toContainText(`Amani Lupo ${run}`);
    await expect(busRows).toContainText(`Bus: ${routeName}, ${stopName} stop, two way`);
    const importTwo = bus.getByRole("button", { name: "Import 2 bus riders", exact: true });
    await expect(importTwo).toBeEnabled();
    await shoot(page, "bus-ready");
    await importTwo.click();
    await expect(page.getByText("Updated 2 learners: 2 put on a bus.")).toBeVisible({ timeout: 60_000 });
    await expect(bus).toBeHidden();

    // ---- the same file again: every row is already as the file says
    await page.getByRole("button", { name: "Import bus riders", exact: true }).click();
    await bus.getByLabel("CSV file").setInputFiles(goodBus);
    await expect(bus.getByText("Every row is already as the file says: there is nothing to change.")).toBeVisible({ timeout: 15_000 });
    await expect(bus.getByRole("button", { name: "Import bus riders", exact: true })).toBeDisabled();
    await bus.getByRole("button", { name: "Cancel" }).click();
    await expect(bus).toBeHidden();

    // ---- the People page: an activity the school does not have is refused by line
    await page.goto(`/s/${seed.slug}/admin/people`);
    await expect(page.getByRole("heading", { name: "Students & staff" })).toBeVisible();
    await page.getByRole("button", { name: "Update learners from CSV", exact: true }).click();
    const update = page.getByRole("dialog");
    await expect(update.getByRole("heading", { name: "Update learners from CSV" })).toBeVisible();
    const updateButton = update.getByRole("button", { name: "Update learners", exact: true });
    await expect(updateButton).toBeDisabled();
    const updateFile = update.getByLabel("CSV file");
    await updateFile.setInputFiles(
      csvFile(
        "bad-details.csv",
        ["admission_no,home_address,activities",
          `${adm(3)},Kahawa West ${run},${activityName}`,
          `${adm(2)},,Quidditch ${run}`,
          `NOPE-${run},,${activityName}`].join("\n"),
      ),
    );
    await expect(update.getByText(/1 of 3 rows ready · 2 need fixing/)).toBeVisible({ timeout: 15_000 });
    const problems = update.getByLabel("Problems in the file");
    await expect(problems).toContainText(`Line 3: activity "Quidditch ${run}" is not one of this school's activities`);
    await expect(problems).toContainText(`Line 4: admission_no NOPE-${run} is not in the school`);
    await expect(updateButton).toBeDisabled();
    await shoot(page, "update-problems");

    // ---- the corrected file: a home address and activity places
    const goodDetails = csvFile(
      "details.csv",
      ["admission_no,home_address,activities",
        `${adm(3)},Kahawa West ${run},${activityName}`,
        `${adm(1)},,${activityName.toLowerCase()}`].join("\n"),
    );
    await updateFile.setInputFiles(goodDetails);
    await expect(update.getByText("All 2 rows ready to import.")).toBeVisible({ timeout: 15_000 });
    await expect(update.getByText("The file has columns for learner details and activities.")).toBeVisible();
    await expect(update.getByText("2 learners will be updated.")).toBeVisible();
    await expect(update.getByText("1 learner's details", { exact: true })).toBeVisible();
    await expect(update.getByText("2 activity places", { exact: true })).toBeVisible();
    const rows = update.getByLabel("The first rows of the file");
    await expect(rows).toContainText(`Chebet Kipto ${run}`);
    await expect(rows).toContainText("Details: home address");
    await expect(rows).toContainText(`Activities: ${activityName}`);
    const updateTwo = update.getByRole("button", { name: "Update 2 learners", exact: true });
    await expect(updateTwo).toBeEnabled();
    await shoot(page, "update-ready");
    await updateTwo.click();
    await expect(page.getByText("Updated 2 learners: 1 learner's details, 2 activity places.")).toBeVisible({ timeout: 60_000 });
    await expect(update).toBeHidden();

    // ---- the same file again: nothing to change (an activity is only ever added, a value equal to the school's is no change)
    await page.getByRole("button", { name: "Update learners from CSV", exact: true }).click();
    await update.getByLabel("CSV file").setInputFiles(goodDetails);
    await expect(update.getByText("Every row is already as the file says: there is nothing to change.")).toBeVisible({ timeout: 15_000 });
    await expect(update.getByRole("button", { name: "Update learners", exact: true })).toBeDisabled();
    await update.getByRole("button", { name: "Cancel" }).click();

    expect(errors, errors.join("\n")).toEqual([]);
  });
});
