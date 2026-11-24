import { expect, test } from "bun:test";
import { createApp, type App } from "@dylanebert/shallot/app";
import { Time } from "@dylanebert/shallot/ecs";
import { client } from "@dylanebert/shallot/multiplayer";
import { serveRooms } from "@dylanebert/shallot/multiplayer/bun";
import { farm, FarmSession } from "./farm";

test("an invite links clients to one authoritative harvest, including late joins", async () => {
    const server = serveRooms(farm, { hostname: "127.0.0.1", port: 0 });
    const apps: App[] = [];
    const base = `127.0.0.1:${server.port}`;
    try {
        const reservation = await fetch(`http://${base}/rooms`, { method: "POST" });
        expect(reservation.status).toBe(201);
        const { code, creator } = await reservation.json();
        const join = async (claim?: string) => {
            const joinQuery = new URLSearchParams({ intent: "join", code });
            if (claim) joinQuery.set("creator", claim);
            const app = await createApp({
                defaults: false,
                plugins: [client(farm, { url: `ws://${base}/?${joinQuery}` })],
            });
            apps.push(app);
            return () => app.world.resource(FarmSession).client;
        };
        const until = async (predicate: () => boolean) => {
            const deadline = performance.now() + 2000;
            do {
                await Bun.sleep(8);
                for (const app of apps) {
                    app.world.step(Time.FIXED_DT / 2);
                    app.world.resource(FarmSession).client?.update();
                }
                if (predicate()) return;
            } while (performance.now() < deadline);
            throw new Error("Timed out waiting for replicated farm state");
        };
        const first = await join(creator);
        await until(() => first()?.snapshot()?.harvested === false);
        const second = await join();
        await until(() => second()?.snapshot()?.harvested === false);
        first()!.harvest();
        second()!.harvest();
        await until(() => !!first()?.snapshot()?.harvested && !!second()?.snapshot()?.harvested);
        expect([first()!.snapshot()!.crops, second()!.snapshot()!.crops].sort()).toEqual([0, 1]);

        const newcomer = await join();
        await until(() => newcomer()?.snapshot()?.harvested === true);
        expect(newcomer()!.snapshot()).toEqual({ harvested: true, crops: 0 });
    } finally {
        for (const app of apps) app.dispose();
        server.stop();
    }
}, 8000);
