import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";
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

/** Signs in as the seeded admin; a code already used is waited out, as in the other specs (the API accepts a step once). */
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
    if (attempt === 1) await page.waitForTimeout(30_000 - (Date.now() % 30_000) + 750);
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

test.describe("Expenses on the new API (VITE_BACKEND=api)", () => {
  test("admin records an expense with its receipt under a new category, finds it by typed dates, corrects it, sees it in the report and beside the budget, and cancels it", async ({ page }) => {
    test.setTimeout(120_000);
    const seed = loadSeed();
    const errors: string[] = [];
    page.on("pageerror", (err) => errors.push(err.message));

    // Every name carries this run's own number, so the spec can run again on a school it has run on before.
    const run = String(Date.now()).slice(-6);
    const shop = `Kimathi Stores ${run}`;
    const category = `Furniture ${run}`;

    await signInAdmin(page, seed);
    await page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Expenses", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/s/${seed.slug}/admin/expenses$`));
    const main = page.locator("main");
    const dialog = page.getByRole("dialog");
    const question = page.getByRole("alertdialog");
    const row = main.locator('[role="row"]', { hasText: shop });
    const photo = (name: string) => ({ name, mimeType: "image/jpeg", buffer: Buffer.from("a photo of a receipt") });

    // The API of this test has no file storage. Only the storage's own part is played here (where to send the bytes, and taking them); the API still
    // decides what may be added to the expense and keeps the receipt.
    let storageAnswers = true;
    await page.route("**/v1/tenants/*/storage/objects", async (route) => {
      const res = await route.fetch();
      const upload = { status: "ready", url: "https://files.test/receipt", expiresInSeconds: 60, requiredHeaders: { "content-type": "image/jpeg" } };
      await route.fulfill({ response: res, json: { ...(await res.json()), upload } });
    });
    await page.route("https://files.test/**", (route) =>
      storageAnswers ? route.fulfill({ status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "PUT", "access-control-allow-headers": "*" } }) : route.abort());

    // 1. A category of the school's own, offered at once when an expense is recorded.
    await main.getByRole("tab", { name: "Categories" }).click();
    await page.getByRole("button", { name: "Add category" }).first().click();
    await dialog.locator("#category-name").fill(category);
    await dialog.getByRole("button", { name: "Add category" }).click();
    await expect(page.getByText(`${category} added.`)).toBeVisible({ timeout: 10_000 });

    // 2. An amount that could be read two ways is asked about; a double click records once, with one receipt.
    await main.getByRole("tab", { name: "Spending" }).click();
    await page.getByRole("button", { name: "Record expense" }).first().click();
    await dialog.locator("#entry-day").fill("2026-01-15");
    await dialog.locator("#entry-category").selectOption({ label: category });
    await dialog.locator("#entry-party").fill(shop);
    await dialog.locator("#entry-method").selectOption("mpesa");
    await dialog.locator("#entry-reference").fill(`SLC${run}`);
    await dialog.locator('input[type="file"]').setInputFiles(photo("slip.jpg"));
    await dialog.locator("#entry-amount").fill("12,50");
    await dialog.getByRole("button", { name: "Record expense" }).click();
    await expect(dialog.getByText("Enter the amount in figures, like 1250, 1,250 or 1250.50.")).toBeVisible();
    await dialog.locator("#entry-amount").fill("1,250.50");
    await dialog.getByRole("button", { name: "Record expense" }).dblclick();
    await expect(page.getByText(`KSh 1,250.50 to ${shop} recorded.`).first()).toBeVisible({ timeout: 10_000 });
    await expect(dialog).toHaveCount(0);

    // 3. The dates are typed on the keyboard, figure by figure: a field that loses what is typed was a fault here once.
    await main.locator("#entries-search").fill(shop);
    await main.locator("#entries-period").selectOption("dates");
    await main.locator("#entries-from").click({ position: { x: 20, y: 20 } });
    await page.keyboard.type("01152026", { delay: 60 });
    await main.locator("#entries-to").click({ position: { x: 20, y: 20 } });
    await page.keyboard.type("01152026", { delay: 60 });
    await expect(main.getByText("1 expense · 15 Jan 2026", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(page).toHaveURL(/from=2026-01-15&to=2026-01-15/);
    await expect(row).toHaveCount(1);
    await expect(row.getByText(category, { exact: true })).toBeVisible();
    await expect(row.getByText("1 receipt", { exact: true })).toBeVisible();

    // 4. Correct it, with a second receipt whose file does not go up: the correction is saved all the same, and the window says what is missing.
    await row.click();
    await expect(dialog.locator("#entry-amount")).toHaveValue("1250.50");
    await dialog.locator("#entry-amount").fill("1,300");
    await dialog.locator('input[type="file"]').setInputFiles(photo("back.jpg"));
    storageAnswers = false;
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText(`KSh 1,300 to ${shop} saved.`)).toBeVisible({ timeout: 10_000 });
    await expect(dialog.getByText('The expense is saved, but the receipt "back.jpg" was not added.')).toBeVisible();
    await dialog.getByRole("button", { name: "Close" }).last().click();
    await expect(row.getByText("corrected")).toBeVisible({ timeout: 10_000 });
    await expect(row.getByText("1 receipt", { exact: true })).toBeVisible();

    // 5. The report for that day has it under its category, and the line opens the entries behind it, with the same total.
    const reportDay = async () => {
      await main.getByRole("link", { name: "Income and expenditure" }).click();
      await expect(main.getByRole("heading", { name: "Income and expenditure" })).toBeVisible();
      await main.locator("#report-period").selectOption("dates");
      await main.locator("#report-from").fill("2026-01-15");
      await main.locator("#report-to").fill("2026-01-15");
      await expect(page).toHaveURL(/income-expenditure\?from=2026-01-15&to=2026-01-15$/);
      await expect(main.locator("tr", { hasText: "Total spent" })).toBeVisible({ timeout: 10_000 });
    };
    const line = main.locator("tr", { hasText: category });
    await reportDay();
    await expect(line).toContainText("KSh 1,300");
    await line.getByRole("link", { name: category }).click();
    await expect(main.getByText("1 expense · 15 Jan 2026", { exact: true })).toBeVisible({ timeout: 10_000 });
    await expect(row).toHaveCount(1);

    // 6. A budget for the category in the year: only that box is filled in, and what was spent and what is left stand beside it, here and in the
    // report of the whole year. The category's name opens its expenses.
    await main.getByRole("tab", { name: "Budget" }).click();
    await main.getByRole("button", { name: /^(Set the|Edit) budget$/ }).click();
    await dialog.getByLabel(category).fill("1,000");
    await dialog.getByRole("button", { name: "Save budget" }).click();
    await expect(page.getByText(/^Budget for .+ saved\.$/)).toBeVisible({ timeout: 10_000 });
    const planned = main.locator("tr", { hasText: category });
    await expect(planned).toContainText("KSh 300 over");
    const year = await main.locator("#budget-year").inputValue();
    await page.goto(`/s/${seed.slug}/admin/income-expenditure?year=${year}`);
    await expect(main.getByRole("columnheader", { name: "Budget" }).first()).toBeVisible({ timeout: 10_000 });
    await expect(line).toContainText(/KSh 1,000.*KSh 1,300/);
    await page.goto(`/s/${seed.slug}/admin/expenses?from=2026-01-15&to=2026-01-15&q=${encodeURIComponent(shop)}&cancelled=hide`);
    await expect(row).toHaveCount(1, { timeout: 10_000 });

    // 7. Cancel it with a reason: it leaves the total and stays in the list, to be read only.
    // (the report's link hides cancelled expenses; the box goes away with the click while none is cancelled)
    await main.getByLabel("Hide cancelled expenses").click();
    await expect(page).not.toHaveURL(/cancelled=hide/);
    await row.click();
    await dialog.getByRole("button", { name: "Cancel this expense" }).click();
    await question.locator("textarea").fill("Recorded twice");
    await question.getByRole("button", { name: "Cancel this expense" }).click();
    await expect(main.getByText("1 cancelled expense is listed and not counted.")).toBeVisible({ timeout: 10_000 });
    await expect(main.getByText("0 expenses · 15 Jan 2026", { exact: true })).toBeVisible();
    await expect(row.getByText("Recorded twice")).toBeVisible();
    await row.click();
    await expect(dialog.getByText("This was cancelled. It is in no total and can no longer be changed.")).toBeVisible();
    await expect(dialog.locator("input, select, textarea")).toHaveCount(0);
    await expect(dialog.getByRole("button", { name: "Show slip.jpg" })).toBeVisible();
    await expect(dialog.getByRole("button", { name: /^Remove/ })).toHaveCount(0);
    await dialog.getByRole("button", { name: "Close" }).first().click();

    // 8. And it is no longer in the report.
    await reportDay();
    await expect(line).toHaveCount(0);

    expect(errors).toEqual([]);
  });

  test("a teacher has no Expenses in the menu, and the address shows them none", async ({ page }) => {
    const seed = loadSeed();
    const asked: string[] = [];
    page.on("request", (r) => { if (/\/finance\/(expense|other-income|periods|reports)/.test(new URL(r.url()).pathname)) asked.push(r.url()); });

    await page.goto("/signin");
    await page.getByRole("button", { name: "Teacher portal" }).click();
    await page.getByRole("button", { name: "Email", exact: true }).click();
    await page.locator("#api-email").fill(seed.teacher.email);
    await page.locator("#api-password").fill(seed.teacher.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(new RegExp(`/s/${seed.slug}/teacher`), { timeout: 15_000 });
    await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link", { name: "Expenses" })).toHaveCount(0);

    for (const address of ["admin/expenses", "admin/income-expenditure"]) {
      await page.goto(`/s/${seed.slug}/${address}`);
      await expect(page).toHaveURL(new RegExp(`/s/${seed.slug}/teacher`), { timeout: 15_000 });
      await expect(page.getByRole("button", { name: "Record expense" })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "Income and expenditure" })).toHaveCount(0);
    }
    expect(asked).toEqual([]);
  });
});
