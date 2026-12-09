import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { expect, test } from "@playwright/test";
import type { SeedOutput } from "../../scripts/api-seed/seed";

const SEED_PATH = process.env.API_SEED_OUTPUT
  ? resolve(process.cwd(), process.env.API_SEED_OUTPUT)
  : resolve(tmpdir(), "figbloom-api-seed.json");

function loadSeed(): SeedOutput {
  if (!existsSync(SEED_PATH)) {
    throw new Error(`Missing API seed output at ${SEED_PATH}. Run "npm run api:seed" against a local apps/api first.`);
  }
  return JSON.parse(readFileSync(SEED_PATH, "utf8")) as SeedOutput;
}

/** The sign-in on the API build opens on a portal choice (as the Supabase build does); the account's real role is still what decides where it lands. */
test.describe("API sign-in: the portal step", () => {
  test("offers the six portals and a way to register an organization", async ({ page }) => {
    await page.goto("/signin");
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();
    await expect(page.getByText("Choose your portal to sign in.")).toBeVisible();
    for (const name of ["Admin", "Teacher", "Student", "Parent", "Driver", "Other staff"]) {
      await expect(page.getByRole("button", { name: `${name} portal` })).toBeVisible();
    }
    await expect(page.getByRole("link", { name: "Get started" })).toHaveAttribute("href", "/signup");
  });

  test("a portal opens its own form on the way in that suits it, and the way back works", async ({ page }) => {
    await page.goto("/signin");

    await page.getByRole("button", { name: "Admin portal" }).click();
    await expect(page.getByRole("heading", { name: "Admin sign in" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Email", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#api-email")).toBeVisible();

    await page.getByRole("button", { name: "← Choose a different portal" }).click();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible();

    // Everyone else starts from the ID their school gave them, in their own portal's style, with the email tab one click away.
    await page.getByRole("button", { name: "Teacher portal" }).click();
    await expect(page.getByRole("heading", { name: "Teacher sign in" })).toBeVisible();
    await expect(page.getByRole("button", { name: "School login ID", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(page.locator("#api-login-id")).toHaveAttribute("placeholder", "e.g. TC-0001");
    await page.getByRole("button", { name: "Email", exact: true }).click();
    await expect(page.locator("#api-email")).toBeVisible();
  });

  test("an account that comes in through the wrong portal is signed straight out and told which portal is its own", async ({ page }) => {
    const seed = loadSeed();
    const requests: string[] = [];
    page.on("request", (r) => requests.push(`${r.method()} ${new URL(r.url()).pathname}`));

    await page.goto("/signin");
    await page.getByRole("button", { name: "Admin portal" }).click();
    await page.locator("#api-email").fill(seed.teacher.email);
    await page.locator("#api-password").fill(seed.teacher.password);
    await page.getByRole("button", { name: "Sign in", exact: true }).click();

    await expect(page.getByText("That's not an admin account. Use the Teacher portal instead.")).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/signin/);
    // The server is told, and nothing is kept: a reload does not carry on into the teacher's console.
    expect(requests).toContain("POST /v1/auth/logout");
    await page.reload();
    await expect(page.getByRole("heading", { name: "Welcome back" })).toBeVisible({ timeout: 15_000 });
    await expect(page).toHaveURL(/\/signin/);
  });
});
