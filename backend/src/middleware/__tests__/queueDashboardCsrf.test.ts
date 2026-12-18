import { allowsQueueDashboardRequest } from "../queueDashboardCsrf";

const host = "music.lan:8080";
const origin = "http://music.lan:8080";

it.each([
    ["cookie", "GET", "cross-site", undefined, true],
    ["cookie", "HEAD", "cross-site", undefined, true],
    ["cookie", "OPTIONS", "cross-site", undefined, true],
    ["header", "POST", "cross-site", undefined, true],
    ["cookie", "POST", "same-origin", undefined, true],
    ["cookie", "PUT", " Same-Origin ", "null", true],
    ["cookie", "POST", "same-site", origin, false],
    ["cookie", "POST", "cross-site", origin, false],
    ["cookie", "POST", "none", origin, false],
    ["cookie", "POST", "", origin, false],
    ["cookie", "DELETE", undefined, origin, true],
    ["cookie", "POST", undefined, "http://music.lan:8081", false],
    ["cookie", "POST", undefined, "http://other.lan:8080", false],
    ["cookie", "POST", undefined, "null", false],
    ["cookie", "POST", undefined, "garbage", false],
    ["cookie", "POST", undefined, undefined, false],
] as const)(
    "%s %s with site %s and origin %s allows access: %s",
    (source, method, site, requestOrigin, expected) => {
        expect(
            allowsQueueDashboardRequest(
                source,
                method,
                site,
                requestOrigin,
                host,
            ),
        ).toBe(expected);
    },
);
