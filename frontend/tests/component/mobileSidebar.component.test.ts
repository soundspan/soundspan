import assert from "node:assert/strict";
import { beforeEach, mock, test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";

const state: {
    pathname: string;
    hasActiveSessions: boolean;
    user: { id: string; role: string } | undefined;
    requestsNav: {
        label: string;
        badge: string | null;
        badgeLabel: string;
    } | null;
} = {
    pathname: "/discover",
    hasActiveSessions: false,
    user: undefined,
    requestsNav: null,
};

const Icon = () => React.createElement("i");

mock.module("next/navigation", {
    namedExports: {
        usePathname: () => state.pathname,
    },
});

mock.module("next/link", {
    defaultExport: ({
        href,
        children,
        ...rest
    }: {
        href: string;
        children: React.ReactNode;
    }) => React.createElement("a", { href, ...rest }, children),
});

mock.module("next/image", {
    defaultExport: ({ src, alt, ...rest }: { src: string; alt: string }) =>
        React.createElement("img", { src, alt, ...rest }),
});

mock.module("lucide-react", {
    namedExports: {
        Settings: Icon,
        RefreshCw: Icon,
        LogOut: Icon,
        MonitorDown: Icon,
        Calendar: Icon,
        Compass: Icon,
        Heart: Icon,
        X: Icon,
        Radio: Icon,
        Users: Icon,
        Inbox: Icon,
        Shield: Icon,
    },
});

mock.module("@/utils/cn", {
    namedExports: {
        cn: (...values: Array<string | false | null | undefined>) =>
            values.filter(Boolean).join(" "),
    },
});

mock.module("@/lib/api", {
    namedExports: {
        api: {
            scanLibrary: async () => undefined,
        },
    },
});

mock.module("@/lib/auth-context", {
    namedExports: {
        useAuth: () => ({
            user: state.user,
            logout: async () => undefined,
        }),
    },
});

mock.module("@/lib/toast-context", {
    namedExports: {
        useToast: () => ({
            toast: {
                error: () => undefined,
                success: () => undefined,
            },
        }),
    },
});

mock.module("@/hooks/useMusicRequests", {
    namedExports: {
        useRequestsNavEntry: () => state.requestsNav,
    },
});

mock.module("@/components/ui/EqBars", {
    namedExports: {
        EqBars: () => React.createElement("span", null, "eq-bars"),
    },
});

beforeEach(() => {
    state.pathname = "/discover";
    state.hasActiveSessions = false;
    state.user = undefined;
    state.requestsNav = null;
});

test("returns null when closed", async () => {
    const { MobileSidebar } =
        await import("../../components/layout/MobileSidebar");

    const html = renderToStaticMarkup(
        React.createElement(MobileSidebar, {
            isOpen: false,
            onClose: () => undefined,
            hasActiveSessions: false,
        }),
    );

    assert.equal(html, "");
});

test("renders quick links and omits my history", async () => {
    const { MobileSidebar } =
        await import("../../components/layout/MobileSidebar");

    const html = renderToStaticMarkup(
        React.createElement(MobileSidebar, {
            isOpen: true,
            onClose: () => undefined,
            hasActiveSessions: state.hasActiveSessions,
        }),
    );

    assert.match(html, /Quick Links/);
    assert.match(html, />Home</);
    assert.match(html, />Explore</);
    assert.match(html, />Listen Together</);
    assert.doesNotMatch(html, /My History/);
});

test("shows listen-together marker when sessions are active", async () => {
    state.hasActiveSessions = true;
    state.pathname = "/listen-together";

    const { MobileSidebar } =
        await import("../../components/layout/MobileSidebar");

    const html = renderToStaticMarkup(
        React.createElement(MobileSidebar, {
            isOpen: true,
            onClose: () => undefined,
            hasActiveSessions: state.hasActiveSessions,
        }),
    );

    assert.match(html, /eq-bars/);
});

test("admins see Requests and Admin links; users without requests see neither", async () => {
    const { MobileSidebar } =
        await import("../../components/layout/MobileSidebar");

    state.user = { id: "u1", role: "user" };
    const userHtml = renderToStaticMarkup(
        React.createElement(MobileSidebar, {
            isOpen: true,
            onClose: () => undefined,
            hasActiveSessions: false,
        }),
    );
    assert.doesNotMatch(userHtml, /href="\/requests"/);
    assert.doesNotMatch(userHtml, /href="\/admin"/);

    state.user = { id: "a1", role: "admin" };
    state.requestsNav = {
        label: "Requests",
        badge: null,
        badgeLabel: "pending requests",
    };
    const adminHtml = renderToStaticMarkup(
        React.createElement(MobileSidebar, {
            isOpen: true,
            onClose: () => undefined,
            hasActiveSessions: false,
        }),
    );
    assert.match(adminHtml, /href="\/requests"/);
    assert.match(adminHtml, />Requests</);
    assert.match(adminHtml, /href="\/admin"/);
});

test("users with requests enabled see My Requests", async () => {
    const { MobileSidebar } =
        await import("../../components/layout/MobileSidebar");

    state.user = { id: "u1", role: "user" };
    state.requestsNav = {
        label: "My Requests",
        badge: null,
        badgeLabel: "pending requests",
    };
    const html = renderToStaticMarkup(
        React.createElement(MobileSidebar, {
            isOpen: true,
            onClose: () => undefined,
            hasActiveSessions: false,
        }),
    );

    assert.match(html, /href="\/requests"/);
    assert.match(html, />My Requests</);
    assert.doesNotMatch(html, /pending requests/);
    assert.doesNotMatch(html, /href="\/admin"/);
});

test("the admin Requests entry shows the pending count", async () => {
    const { MobileSidebar } =
        await import("../../components/layout/MobileSidebar");

    state.user = { id: "a1", role: "admin" };
    state.requestsNav = {
        label: "Requests",
        badge: "7",
        badgeLabel: "pending requests",
    };
    const html = renderToStaticMarkup(
        React.createElement(MobileSidebar, {
            isOpen: true,
            onClose: () => undefined,
            hasActiveSessions: false,
        }),
    );

    assert.match(html, />Requests</);
    assert.match(html, />7<span class="sr-only"> pending requests<\/span>/);
});

test("marks settings as the current route when viewing settings", async () => {
    state.pathname = "/settings";

    const { MobileSidebar } =
        await import("../../components/layout/MobileSidebar");

    const html = renderToStaticMarkup(
        React.createElement(MobileSidebar, {
            isOpen: true,
            onClose: () => undefined,
            hasActiveSessions: state.hasActiveSessions,
        }),
    );

    assert.match(html, /href="\/settings"/);
    assert.match(html, /aria-current="page"/);
});
