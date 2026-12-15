import type { Page } from "@playwright/test";

/** Sign in through the local form and wait for the landing page. */
export async function submitLogin(
    page: Page,
    username: string,
    password: string,
): Promise<void> {
    await page.goto("/login");
    await page.locator("#username").fill(username);
    await page.locator("#password").fill(password);
    await page.getByRole("button", { name: "Sign In" }).click();
    await page.waitForURL(/\/($|\?|home)/);
}
