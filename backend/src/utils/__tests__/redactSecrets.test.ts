import { redactSecrets } from "../redactSecrets";

it.each([
    "access_token=private",
    'password="private hidden"',
    "refresh_token: 'private hidden'",
    "refresh_token: private",
    "client_secret=private",
    "accessToken=private",
    "Bearer private",
    "user:pw@db:5432",
    "https://user:pw@host/path",
    "https://host/path?token=private&other=hidden",
    "postgresql://user:pw@host/db",
    "Cookie: a=private; b=hidden",
    "device_code=private",
    "Authorization: Basic private",
])("redacts %s", (input) => {
    const result = redactSecrets("failed " + input);
    expect(result).toContain("failed");
    expect(result).not.toMatch(/private|hidden|user:pw|\?/);
});

it.each([
    "pass",
    "pwd",
    "passwd",
    "sessionToken",
    "authToken",
    "id_token",
    "x-auth-token",
])("masks %s", (key) => {
    expect(redactSecrets(key + "=private")).not.toContain("private");
});

it.each([
    [
        "at `postgresql://u:p@h/db`. Please check",
        "at `[url redacted]`. Please check",
    ],
    ['("https://h/path"),', '("[url redacted]"),'],
    ["alice@example.com", "[email]"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig", "[redacted]"],
])("redacts %s without losing context", (raw, expected) => {
    expect(redactSecrets(raw)).toBe(expected);
});

it.each(["a.", "a-", '"\\', "'\\", "://"])(
    "bounds redaction time for %s",
    (pattern) => {
        const size = 64 * 1024;
        const input = pattern
            .repeat(Math.ceil(size / pattern.length))
            .slice(0, size);
        // The median ignores a single slow run on a busy CI machine. A slow
        // pattern exceeds the limit in most runs.
        const runs = Array.from({ length: 5 }, () => {
            const start = performance.now();
            redactSecrets(input);
            return performance.now() - start;
        });
        const [, , median] = runs.sort((a, b) => a - b);
        expect(median).toBeLessThan(50);
    },
);
