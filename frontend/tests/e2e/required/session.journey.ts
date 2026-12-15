import { test, expect } from "@playwright/test";
import { fixtureApi, login, logout, userMenu } from "./browserFixture";

test("login rejects invalid credentials, survives reload and protects the last route after logout", async ({
    page,
}) => {
    const api = await fixtureApi(page);
    await page.goto("/login");
    await page.locator("#username").fill("listener");
    await page.locator("#password").fill("incorrect");
    await page.getByRole("button", { name: "Sign In", exact: true }).click();
    await expect(
        page.getByText("Invalid credentials", { exact: true }),
    ).toBeVisible();
    await expect(page).toHaveURL(/\/login$/);
    expect(api.rejectedLogins).toBe(1);
    await login(page, api);
    await page.goto("/queue");
    await expect(userMenu(page)).toBeVisible();
    const reads = api.authenticatedReads;
    await page.reload();
    await expect(userMenu(page)).toBeVisible();
    expect(api.authenticatedReads).toBeGreaterThan(reads);
    const storedSession = () =>
        page.evaluate(() =>
            ["auth_token", "refresh_token"].map((key) =>
                Boolean(localStorage.getItem(key)),
            ),
        );
    expect(await storedSession()).toEqual([true, true]);
    await logout(page);
    await expect.poll(() => api.logouts).toBe(1);
    expect(await storedSession()).toEqual([false, false]);
    await page.goto("/queue");
    await expect(page).toHaveURL(/\/login/);
    await expect(userMenu(page)).toHaveCount(0);
});
