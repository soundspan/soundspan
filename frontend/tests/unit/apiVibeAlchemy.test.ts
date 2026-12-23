import assert from "node:assert/strict";
import { after, test, type TestContext } from "node:test";
import { GlobalRegistrator } from "@happy-dom/global-registrator";
import { ApiClientCore } from "../../lib/api/core";
import { WithVibe } from "../../lib/api/vibe";

GlobalRegistrator.register();
after(() => GlobalRegistrator.unregister());
class Client extends WithVibe(ApiClientCore) {}

function captureBodies(t: TestContext): string[] {
    const bodies: string[] = [];
    t.mock.method(
        globalThis,
        "fetch",
        async (_url: string, init: RequestInit) => {
            bodies.push(String(init.body));
            return Response.json({ ingredients: [], weights: [], tracks: [] });
        },
    );
    return bodies;
}

test("a blend without directions sends the positive-only body unchanged", async (t) => {
    const bodies = captureBodies(t);
    const client = new Client("http://soundspan.test");

    await client.vibeAlchemy(["a", "b"], [1, 0.5], 20, undefined);

    assert.deepEqual(bodies, [
        '{"trackIds":["a","b"],"weights":[1,0.5],"limit":20}',
    ]);
});

test("a blend with directions sends one direction per track", async (t) => {
    const bodies = captureBodies(t);
    const client = new Client("http://soundspan.test");

    await client.vibeAlchemy(["a", "b"], [1, 1], 20, ["more", "less"]);

    assert.deepEqual(JSON.parse(bodies[0]), {
        trackIds: ["a", "b"],
        weights: [1, 1],
        limit: 20,
        directions: ["more", "less"],
    });
});
