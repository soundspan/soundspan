import assert from "node:assert/strict";
import { after, beforeEach, mock, test } from "node:test";
import React from "react";
import { GlobalRegistrator } from "@happy-dom/global-registrator";

// Register with a real origin: the section reads window.location.search on
// mount and the tests set that URL through history.replaceState with
// relative paths. Against happy-dom's default about:blank a relative path
// has no valid base; Node 24.19 happened to resolve it as "about:/settings…"
// while Node 24.20 leaves the URL at about:blank, which made these tests
// fail in CI while passing locally.
GlobalRegistrator.register({ url: "http://localhost/settings" });
(
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

interface IdentityRecord {
    id: string;
    provider: string;
    email: string | null;
    displayName: string | null;
    subjectHint: string;
    createdAt: string;
}

interface AppPasswordRecord {
    id: string;
    displayName: string;
    createdAt: string;
    lastUsedAt: string | null;
}

let account = "one";
const diagnostics: unknown[][] = [];
mock.module("@/lib/auth-context", {
    exports: {
        useAuth: () => ({ user: { id: account }, isAuthenticated: true }),
    },
});
let oidcEnabled = true;
let identities: IdentityRecord[] = [];
let appPasswords: AppPasswordRecord[] = [];
let unlinkFailure: Error | null = null;

const getAuthConfig = mock.fn(async () => ({
    localLoginEnabled: true,
    oidcEnabled,
    oidcProviderName: "Company SSO",
}));
const getExternalIdentities = mock.fn(async () => ({ identities }));
const startOidcLink = mock.fn(async () => ({
    redirectUrl: `${window.location.origin}/settings#oidc-provider`,
}));
const unlinkExternalIdentity = mock.fn(async (id: string) => {
    if (unlinkFailure) throw unlinkFailure;
    identities = identities.filter((identity) => identity.id !== id);
    return { message: "Identity unlinked" };
});
const listAppPasswords = mock.fn(async () => ({ appPasswords }));
const createAppPassword = mock.fn(async (displayName: string) => {
    const appPassword = {
        id: appPasswords.some((item) => item.id === "app-new")
            ? "app-second"
            : "app-new",
        displayName,
        createdAt: "2026-08-15T12:00:00.000Z",
        lastUsedAt: null,
        secret: "ssap_once-only-secret",
    };
    appPasswords = [appPassword, ...appPasswords];
    return { appPassword };
});
const revokeAppPassword = mock.fn(async (id: string) => {
    appPasswords = appPasswords.filter((password) => password.id !== id);
    return { message: "App password revoked" };
});

mock.module("@/lib/api", {
    exports: {
        api: {
            getAuthConfig,
            getExternalIdentities,
            startOidcLink,
            unlinkExternalIdentity,
            listAppPasswords,
            createAppPassword,
            revokeAppPassword,
        },
    },
});

mock.module("@/lib/logger", {
    exports: {
        createFrontendLogger: () => ({
            error: (...args: unknown[]) => diagnostics.push(args),
            warn: () => undefined,
            info: () => undefined,
            debug: () => undefined,
        }),
    },
});

after(() => {
    try {
        GlobalRegistrator.unregister();
    } catch {
        // Best-effort teardown.
    }
});

beforeEach(() => {
    account = "one";
    diagnostics.length = 0;
    oidcEnabled = true;
    identities = [];
    appPasswords = [];
    unlinkFailure = null;
    getAuthConfig.mock.resetCalls();
    getExternalIdentities.mock.resetCalls();
    startOidcLink.mock.resetCalls();
    unlinkExternalIdentity.mock.resetCalls();
    listAppPasswords.mock.resetCalls();
    createAppPassword.mock.resetCalls();
    revokeAppPassword.mock.resetCalls();
    document.body.replaceChildren();
    window.history.replaceState({}, "", "/settings");
});

async function flushAsyncWork(): Promise<void> {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
}

async function mountSecuritySection() {
    const { SignInSecuritySection } =
        await import("../../features/settings/components/sections/SignInSecuritySection");
    const { createRoot } = await import("react-dom/client");
    const container = document.createElement("div");
    document.body.appendChild(container);
    const root = createRoot(container);

    const render = async () =>
        React.act(async () => {
            root.render(React.createElement(SignInSecuritySection));
            await flushAsyncWork();
        });

    await render();
    return {
        render,
        container,
        unmount: async () => {
            await React.act(async () => root.unmount());
            container.remove();
        },
    };
}

function findButton(text: string): HTMLButtonElement {
    const button = Array.from(document.querySelectorAll("button")).find(
        (candidate) => candidate.textContent?.trim() === text,
    );
    assert.ok(button instanceof HTMLButtonElement, `Missing ${text} button`);
    return button;
}

function findLastButton(text: string): HTMLButtonElement {
    const button = Array.from(document.querySelectorAll("button"))
        .filter((candidate) => candidate.textContent?.trim() === text)
        .at(-1);
    assert.ok(button instanceof HTMLButtonElement, `Missing ${text} button`);
    return button;
}

async function click(button: HTMLButtonElement): Promise<void> {
    await React.act(async () => {
        button.dispatchEvent(new MouseEvent("click", { bubbles: true }));
        await flushAsyncWork();
    });
}

async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
    const setter = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        "value",
    )?.set;
    assert.ok(setter, "expected the input value setter");
    await React.act(async () => {
        setter.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
    });
}

test("renders, links, and unlinks OIDC identities", async (t) => {
    identities = [
        {
            id: "identity-1",
            provider: "oidc:https://idp.example",
            email: "alice@example.com",
            displayName: "Alice Example",
            subjectHint: "subject-…",
            createdAt: "2026-08-10T12:00:00.000Z",
        },
    ];
    const harness = await mountSecuritySection();
    t.after(harness.unmount);

    assert.match(harness.container.textContent ?? "", /Company SSO/);
    assert.match(harness.container.textContent ?? "", /Alice Example/);
    assert.match(harness.container.textContent ?? "", /alice@example\.com/);
    assert.match(harness.container.textContent ?? "", /subject-…/);

    await click(findButton("Link Company SSO account"));
    assert.equal(startOidcLink.mock.callCount(), 1);
    assert.equal(window.location.hash, "#oidc-provider");

    await click(findButton("Unlink"));
    assert.ok(document.querySelector('[role="dialog"]'));
    await click(findLastButton("Unlink"));

    assert.deepEqual(unlinkExternalIdentity.mock.calls[0]?.arguments, [
        "identity-1",
    ]);
    assert.doesNotMatch(harness.container.textContent ?? "", /Alice Example/);
});

test("surfaces the strand guard when the last sign-in method cannot be unlinked", async (t) => {
    identities = [
        {
            id: "identity-1",
            provider: "oidc:https://idp.example",
            email: "alice@example.com",
            displayName: "Alice Example",
            subjectHint: "subject-…",
            createdAt: "2026-08-10T12:00:00.000Z",
        },
    ];
    unlinkFailure = new Error("Cannot unlink the last sign-in method");
    const harness = await mountSecuritySection();
    t.after(harness.unmount);

    await click(findButton("Unlink"));
    await click(findLastButton("Unlink"));

    assert.match(
        document.body.textContent ?? "",
        /Cannot unlink the last sign-in method/,
    );
    assert.match(harness.container.textContent ?? "", /Alice Example/);
});

test("shows the link result once and removes OIDC status parameters", async (t) => {
    window.history.replaceState(
        {},
        "",
        "/settings?keep=1&ssoError=identity_already_linked#sign-in-security",
    );
    const harness = await mountSecuritySection();
    t.after(harness.unmount);

    assert.match(
        harness.container.textContent ?? "",
        /This SSO identity is already linked to another account/,
    );
    assert.equal(window.location.search, "?keep=1");
    assert.equal(window.location.hash, "#sign-in-security");
});

test("shows a successful link result and strips it from the URL", async (t) => {
    window.history.replaceState({}, "", "/settings?ssoLinked=1");
    const harness = await mountSecuritySection();
    t.after(harness.unmount);

    assert.match(harness.container.textContent ?? "", /SSO account linked\./);
    assert.equal(window.location.search, "");
});

test("creates, reveals once, copies, and revokes app passwords", async (t) => {
    oidcEnabled = false;
    appPasswords = [
        {
            id: "app-old",
            displayName: "Kitchen tablet",
            createdAt: "2026-08-01T12:00:00.000Z",
            lastUsedAt: null,
        },
    ];
    const clipboardWrites: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
            writeText: async (value: string) => {
                clipboardWrites.push(value);
            },
        },
    });
    const harness = await mountSecuritySection();
    t.after(harness.unmount);

    assert.match(
        harness.container.textContent ?? "",
        /Use app passwords in OpenSubsonic apps instead of your account password\./,
    );
    assert.doesNotMatch(
        harness.container.textContent ?? "",
        /Link Company SSO account/,
    );

    const nameInput = document.querySelector("#app-password-display-name");
    assert.ok(nameInput instanceof HTMLInputElement);
    await typeInto(nameInput, "Bedroom speaker");
    await click(findButton("Create app password"));

    assert.deepEqual(createAppPassword.mock.calls[0]?.arguments, [
        "Bedroom speaker",
    ]);
    const secretInput = document.querySelector(
        'input[aria-label="New app password"]',
    );
    assert.ok(secretInput instanceof HTMLInputElement);
    assert.equal(secretInput.value, "ssap_once-only-secret");
    assert.match(
        harness.container.textContent ?? "",
        /you won.t see this again/i,
    );
    await click(findButton("Copy"));
    assert.deepEqual(clipboardWrites, ["ssap_once-only-secret"]);
    await click(findButton("Dismiss"));
    assert.equal(showingPassword(), false);

    const revokeButtons = Array.from(
        document.querySelectorAll("button"),
    ).filter((button) => button.textContent?.trim() === "Revoke");
    assert.ok(revokeButtons[0] instanceof HTMLButtonElement);
    await click(revokeButtons[0]);
    await click(confirmRevoke());

    assert.deepEqual(revokeAppPassword.mock.calls[0]?.arguments, ["app-new"]);
    assert.doesNotMatch(harness.container.textContent ?? "", /Bedroom speaker/);
});

async function createPassword(name = "Kitchen player") {
    const field = document.querySelector("#app-password-display-name");
    assert.ok(field instanceof HTMLInputElement);
    await typeInto(field, name);
    await click(findButton("Create app password"));
}

function showingPassword() {
    return !!document.querySelector('input[aria-label="New app password"]');
}

test("a failed list offers a retry without claiming the list is empty", async (t) => {
    listAppPasswords.mock.mockImplementationOnce(async () => {
        throw { source: "private-marker" };
    });
    const harness = await mountSecuritySection();
    t.after(harness.unmount);
    const text = harness.container.textContent ?? "";
    assert.match(text, /Failed to load app passwords/);
    assert.doesNotMatch(text, /No app passwords created/);
    assert.equal(JSON.stringify(diagnostics).includes("private-marker"), false);
    await click(findButton("Retry"));
    assert.equal(listAppPasswords.mock.callCount(), 2);
    assert.match(
        harness.container.textContent ?? "",
        /No app passwords created/,
    );
});

test("a pending list cannot overwrite a newly created password", async (t) => {
    const pending = Promise.withResolvers<{
        appPasswords: AppPasswordRecord[];
    }>();
    listAppPasswords.mock.mockImplementationOnce(() => pending.promise);
    const harness = await mountSecuritySection();
    t.after(harness.unmount);
    const field = document.querySelector("#app-password-display-name");
    assert.ok(field instanceof HTMLInputElement);
    await typeInto(field, "New device");
    assert.equal(findButton("Create app password").disabled, true);
    await React.act(async () => pending.resolve({ appPasswords: [] }));
    assert.equal(findButton("Create app password").disabled, false);
});

test("revocation removes the revealed value and its copy button", async (t) => {
    const harness = await mountSecuritySection();
    t.after(harness.unmount);
    await createPassword();
    assert.equal(showingPassword(), true);
    await click(findButton("Revoke"));
    await click(confirmRevoke());
    assert.equal(showingPassword(), false);
    assert.doesNotMatch(
        harness.container.textContent ?? "",
        /Kitchen player|Copy/,
    );
});

test("changing listeners retires the old password and confirmation", async (t) => {
    const harness = await mountSecuritySection();
    t.after(harness.unmount);
    await createPassword();
    await click(findButton("Revoke"));
    appPasswords = [];
    account = "two";
    await harness.render();
    assert.equal(showingPassword(), false);
    assert.equal(!!document.querySelector('[role="dialog"]'), false);
    assert.doesNotMatch(document.body.textContent ?? "", /Kitchen player/);
    assert.equal(listAppPasswords.mock.callCount(), 2);
});

test("copy failures do not record private data and disappear on dismissal", async (t) => {
    Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: {
            writeText: async () => {
                throw { reason: "private-marker" };
            },
        },
    });
    const harness = await mountSecuritySection();
    t.after(harness.unmount);
    await createPassword();
    await click(findButton("Copy"));
    assert.match(
        harness.container.textContent ?? "",
        /Failed to copy app password/,
    );
    assert.equal(JSON.stringify(diagnostics).includes("private-marker"), false);
    await click(findButton("Dismiss"));
    assert.doesNotMatch(
        harness.container.textContent ?? "",
        /Failed to copy app password/,
    );
});

test("a delayed clipboard reply cannot claim a different password was copied", async (t) => {
    const copy = Promise.withResolvers<void>();
    Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: () => copy.promise },
    });
    const harness = await mountSecuritySection();
    t.after(harness.unmount);
    await createPassword();
    await click(findButton("Copy"));
    await click(findButton("Dismiss"));
    await createPassword("Another player");
    await React.act(async () => copy.resolve());
    assert.equal(showingPassword(), true);
    assert.doesNotMatch(harness.container.textContent ?? "", /Copied!/);
});

test("failed changes do not echo server diagnostics", async (t) => {
    const rejected = async () => {
        throw new Error("private-marker");
    };
    createAppPassword.mock.mockImplementationOnce(rejected);
    const harness = await mountSecuritySection();
    t.after(harness.unmount);
    await createPassword();
    assert.equal(showingPassword(), false);
    assert.doesNotMatch(document.body.textContent ?? "", /private-marker/);
    await createPassword();
    revokeAppPassword.mock.mockImplementationOnce(rejected);
    await click(findButton("Revoke"));
    await click(confirmRevoke());
    assert.doesNotMatch(document.body.textContent ?? "", /private-marker/);
    assert.equal(showingPassword(), true);
});
const row = (name: string) => ({
    id: name.toLowerCase(),
    displayName: name,
    createdAt: "2026-08-15T12:00:00.000Z",
    lastUsedAt: null,
});

function confirmRevoke() {
    const button = Array.from(
        document.querySelectorAll('[role="dialog"] button'),
    ).find((candidate) => candidate.textContent === "Revoke");
    assert.ok(button instanceof HTMLButtonElement);
    return button;
}

for (const outcome of ["success", "failure"]) {
    test(
        "delayed " + outcome + " cannot change another revocation dialog",
        async (t) => {
            appPasswords = [row("First"), row("Second")];
            const pending = Promise.withResolvers<{ message: string }>();
            revokeAppPassword.mock.mockImplementationOnce(
                () => pending.promise,
            );
            const harness = await mountSecuritySection();
            t.after(harness.unmount);
            await click(findButton("Revoke"));
            await click(confirmRevoke());
            await React.act(async () => {
                document.dispatchEvent(
                    new KeyboardEvent("keydown", { key: "Escape" }),
                );
            });
            await click(findLastButton("Revoke"));
            const dialog = () =>
                document.querySelector('[role="dialog"]')?.textContent ?? "";
            assert.match(dialog(), /Revoke Second/);
            await React.act(async () => {
                if (outcome === "success")
                    pending.resolve({ message: "App password revoked" });
                else pending.reject(new Error("failed"));
            });
            assert.match(dialog(), /Revoke Second/);
            assert.doesNotMatch(dialog(), /Failed to revoke/);
            assert.equal(
                harness.container.textContent?.includes("First"),
                outcome === "failure",
            );
        },
    );
}

test("repeated confirmation submits one revocation", async (t) => {
    appPasswords = [row("First")];
    const pending = Promise.withResolvers<{ message: string }>();
    revokeAppPassword.mock.mockImplementationOnce(() => pending.promise);
    const harness = await mountSecuritySection();
    t.after(harness.unmount);
    await click(findButton("Revoke"));
    const confirm = confirmRevoke();
    await React.act(async () => {
        confirm.click();
        confirm.click();
    });
    await React.act(async () =>
        pending.resolve({ message: "App password revoked" }),
    );
    assert.equal(revokeAppPassword.mock.callCount(), 1);
    assert.equal(!!document.querySelector('[role="dialog"]'), false);
});
