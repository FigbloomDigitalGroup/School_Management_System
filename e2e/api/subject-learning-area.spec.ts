import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test, type Locator, type Page } from "@playwright/test";
import type { SeedOutput } from "../../scripts/api-seed/seed";
import { computeTotpCode } from "../../scripts/api-seed/totp";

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

/** The words of the option a <select> shows now. */
const shown = (select: Locator) => select.evaluate((el) => (el as HTMLSelectElement).selectedOptions[0]?.textContent ?? "");

test.describe("Linking a subject to a learning area on the new API (VITE_BACKEND=api)", () => {
  test("the admin makes a learning area from a subject, links another subject to it, and unlinks it; the choice survives a reload", async ({ page }) => {
    test.setTimeout(120_000);
    const seed = loadSeed();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await signInAdmin(page, seed);
    await page.goto(`/s/${seed.slug}/admin/subjects`);
    await expect(page.getByRole("heading", { name: "Subjects" })).toBeVisible();

    const maths = () => page.getByLabel("Learning area of Mathematics");
    const english = () => page.getByLabel("Learning area of English");
    await expect(maths()).toBeVisible({ timeout: 15_000 });
    await expect(english()).toBeVisible();

    // The first time on a database nothing is linked and the school has no learning area: Mathematics becomes one (code MATH).
    // On a re-run it already is one, so the choice to make it is gone and the step is skipped.
    if (await maths().locator("option", { hasText: "Make Mathematics a learning area" }).count()) {
      await expect(page.getByText(/This school has no learning areas yet/)).toBeVisible();
      await maths().selectOption({ label: "+ Make Mathematics a learning area" });
      await expect(page.getByText("Mathematics is now a learning area, and the subject is linked to it.")).toBeVisible({ timeout: 15_000 });
    }
    await expect.poll(() => shown(maths()), { timeout: 15_000 }).toBe("Mathematics (MATH)");

    // English, not linked yet, can be linked to the area the school now has.
    await english().selectOption({ label: "Mathematics (MATH)" });
    await expect(page.getByText("English is linked to Mathematics.")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => shown(english()), { timeout: 15_000 }).toBe("Mathematics (MATH)");

    // It was saved on the server, not just on screen.
    await page.reload();
    await expect(english()).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => shown(english()), { timeout: 15_000 }).toBe("Mathematics (MATH)");

    // And it can be taken away again.
    await english().selectOption({ label: "Not linked" });
    await expect(page.getByText("English is no longer linked to a learning area.")).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => shown(english()), { timeout: 15_000 }).toBe("Not linked");

    expect(errors, errors.join("\n")).toEqual([]);
  });

  test("Add from KICD lists the API's KICD learning areas, and adding one makes the school's own learning area and a linked subject", async ({ page }) => {
    test.setTimeout(120_000);
    const seed = loadSeed();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    await signInAdmin(page, seed);
    await page.goto(`/s/${seed.slug}/admin/subjects`);
    await expect(page.getByRole("heading", { name: "Subjects" })).toBeVisible();
    await expect(page.getByLabel("Learning area of Mathematics")).toBeVisible({ timeout: 15_000 });

    await page.getByRole("button", { name: "Add from KICD" }).click();
    await expect(page.getByText("Add from the KICD curriculum")).toBeVisible();
    // The list is the API's KICD reference list for the school's levels (not the school's own learning areas), and says it is unchecked.
    await expect(page.getByText(/not yet checked against KICD's official curriculum designs/)).toBeVisible({ timeout: 15_000 });
    const science = page.getByRole("checkbox", { name: /Integrated Science/ });
    await expect(science).toBeVisible();

    if (await science.isEnabled()) {
      await science.check();
      await page.getByRole("button", { name: "Add 1 learning area" }).click();
      await expect(page.getByText("1 learning area added.")).toBeVisible({ timeout: 15_000 });
    } else {
      // A re-run on the same database: an earlier run already added it, so the picker shows it as added.
      await page.getByRole("button", { name: "Cancel" }).click();
    }

    // The subject exists and is linked to the school's own learning area made from the entry.
    const area = () => page.getByLabel("Learning area of Integrated Science");
    await expect(area()).toBeVisible({ timeout: 15_000 });
    await expect.poll(() => shown(area()), { timeout: 15_000 }).toBe("Integrated Science (kicd_js_integrated_science)");
    await page.reload();
    await expect.poll(() => shown(page.getByLabel("Learning area of Integrated Science")), { timeout: 15_000 }).toBe("Integrated Science (kicd_js_integrated_science)");

    // Opening the picker again shows it as added, and not offered a second time.
    await page.getByRole("button", { name: "Add from KICD" }).click();
    await expect(page.getByRole("checkbox", { name: /Integrated Science/ })).toBeDisabled({ timeout: 15_000 });

    expect(errors, errors.join("\n")).toEqual([]);
  });
});
