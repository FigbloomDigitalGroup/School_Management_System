import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
import type { SeedOutput } from "../../scripts/api-seed/seed";
import { computeTotpCode } from "../../scripts/api-seed/totp";

/**
 * Importing guardians from a CSV file, in a real browser (VITE_BACKEND=api): People page, "Import guardians from CSV".
 *
 * The spec first imports three learners of its own through the learner import (admission numbers carry a per-run suffix, so a second
 * run on the same database makes its own), then imports their guardians: one mother on two rows (made once, linked to both children),
 * a father with a phone only, and a guardian with no contact. It checks the dialog's reading of the file before anything is made, that a
 * file with a problem cannot be imported, that the same file again adds nothing, and that the guardian shows on the learner's card.
 *
 * Set GUARDIAN_IMPORT_SHOTS_DIR to a folder to also save screenshots of the dialog at 1280 and 390 px (nothing is written otherwise).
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

const SHOTS_DIR = process.env.GUARDIAN_IMPORT_SHOTS_DIR ? resolve(process.cwd(), process.env.GUARDIAN_IMPORT_SHOTS_DIR) : null;

/** The dialog as it is now, at a desktop and a phone width, when GUARDIAN_IMPORT_SHOTS_DIR is set. */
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

test.describe("Importing guardians from a CSV file on the new API (VITE_BACKEND=api)", () => {
  test("the admin imports learners, then their guardians; a bad file is refused, the same file again adds nothing, and the guardian is on the learner's card", async ({ page }) => {
    test.setTimeout(180_000);
    const seed = loadSeed();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    const run = Date.now().toString(36).slice(-5).toUpperCase();
    const adm = (n: number) => `GI${run}-${n}`;
    const className = seed.seeded.classes[0]!;

    await signInAdmin(page, seed);
    await page.goto(`/s/${seed.slug}/admin/people`);
    await expect(page.getByRole("heading", { name: "Students & staff" })).toBeVisible();

    // ---- three learners, through the learner import
    await page.getByRole("button", { name: "Import from CSV", exact: true }).click();
    await page.getByLabel("CSV file").setInputFiles(
      csvFile(
        "learners.csv",
        ["admission_no,full_name,gender,class,boarding,date_of_birth",
          `${adm(1)},Amani Gimbo ${run},female,${className},no,2014-02-03`,
          `${adm(2)},Baraka Gimbo ${run},male,${className},no,2016-05-06`,
          `${adm(3)},Chebet Kosgei ${run},female,${className},no,2015-07-08`].join("\n"),
      ),
    );
    await expect(page.getByText(/3 of 3 rows ready to import/)).toBeVisible();
    await page.getByRole("button", { name: /Import 3 learners/ }).click();
    await expect(page.getByText("Imported 3 learners.")).toBeVisible({ timeout: 20_000 });

    // ---- a file with problems: every one named by its line, and nothing can be imported
    const guardianButton = page.getByRole("button", { name: "Import guardians from CSV" });
    await guardianButton.click();
    await expect(page.getByRole("heading", { name: "Import guardians from CSV" })).toBeVisible();
    const importButton = page.getByRole("button", { name: "Import guardians", exact: true });
    await expect(importButton).toBeDisabled();
    const file = page.getByLabel("CSV file");
    await file.setInputFiles(
      csvFile(
        "bad.csv",
        ["admission_no,guardian_name,relationship,phone,alt_phone,email,pays_fees",
          `${adm(1)},Grace Gimbo ${run},mother,0712 345 678,,grace${run}@example.com,yes`,
          `NOPE-${run},Lost Parent,mother,0700000001,,,no`,
          `${adm(2)},Odd Relation,aunt,0700000002,,,no`].join("\n"),
      ),
    );
    await expect(page.getByText(/1 of 3 rows ready · 2 need fixing/)).toBeVisible({ timeout: 15_000 });
    const problems = page.getByLabel("Problems in the file");
    await expect(problems).toContainText("L3");
    await expect(problems).toContainText(`no learner with admission_no NOPE-${run} in this school`);
    await expect(problems).toContainText("L4");
    await expect(problems).toContainText("relationship must be mother, father or guardian");
    // with a problem in the file, nothing is said about what an import would do: it would do nothing
    await expect(page.getByText(/new guardians? will be added/)).toHaveCount(0);
    await expect(importButton).toBeDisabled();
    await shoot(page, "problems");

    // ---- the corrected file: what it would do is shown first, then it is done
    const good = csvFile(
      "guardians.csv",
      ["admission_no,guardian_name,relationship,phone,alt_phone,email,pays_fees",
        `${adm(1)},Grace Gimbo ${run},mother,0712 345 678,,grace${run}@example.com,yes`,
        `${adm(2)},grace  gimbo ${run},MOTHER,0712345678,,GRACE${run}@example.com,yes`,
        `${adm(1)},Peter Gimbo ${run},father,0722 000 111,,,no`,
        `${adm(3)},Hannah Kosgei ${run},guardian,,,,`].join("\n"),
    );
    await file.setInputFiles(good);
    await expect(page.getByText("All 4 rows ready to import.")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("3 new guardians will be added.")).toBeVisible();
    await expect(page.getByText("4 links between guardians and learners will be made.")).toBeVisible();
    await expect(page.getByText(/2 new guardians have no e-mail address, so cannot be invited by e-mail\./)).toBeVisible();
    await expect(page.getByText("1 new guardian has neither an e-mail address nor a phone number.")).toBeVisible();
    const rows = page.getByLabel("The first rows of the file");
    await expect(rows).toContainText(`Grace Gimbo ${run}`);
    await expect(rows).toContainText("New guardian");
    await expect(rows).toContainText("Same guardian, another learner");
    await expect(rows).toContainText(`for Amani Gimbo ${run}`);
    await expect(importButton).toBeEnabled();
    await shoot(page, "ready");
    await importButton.click();
    await expect(page.getByText("Imported 3 new guardians and 4 links to learners.")).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "Import guardians from CSV" })).toBeHidden();

    // ---- the same file again: every row is already there
    await guardianButton.click();
    await page.getByLabel("CSV file").setInputFiles(good);
    await expect(page.getByText("Every row is already there: there is nothing to add.")).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("4 rows are already there and left as they are.")).toBeVisible();
    await expect(page.getByLabel("The first rows of the file")).toContainText("Already linked");
    await expect(page.getByRole("button", { name: "Import guardians", exact: true })).toBeDisabled();
    await page.getByRole("button", { name: "Cancel" }).click();

    // ---- the mother is on both of her children's cards, once; the father only on his child's
    for (const [child, parent, absent] of [
      [`Baraka Gimbo ${run}`, `Grace Gimbo ${run}`, `Peter Gimbo ${run}`],
      [`Amani Gimbo ${run}`, `Peter Gimbo ${run}`, `Hannah Kosgei ${run}`],
    ] as const) {
      await page.getByText(child).first().click();
      const card = page.getByRole("dialog");
      await expect(card.getByRole("heading", { name: "Guardians" })).toBeVisible({ timeout: 15_000 });
      await expect(card.getByText(parent, { exact: true })).toHaveCount(1, { timeout: 15_000 });
      await expect(card.getByText(absent)).toHaveCount(0);
      await page.keyboard.press("Escape");
      await expect(card).toBeHidden();
    }

    expect(errors, errors.join("\n")).toEqual([]);
  });
});
