import { expect, test } from "bun:test";
import { expectError } from "../../../scripts/test-console";
import { component, createApp, u32, World } from "../../engine";
import { Replicate, ReplicationReceiver, WebSocketConnection } from ".";
import { serveRooms } from "./bun";
import { client, type Game } from "./game";
import type { Connection } from "./link";
import { ROOM_CODE_CLAIM_MS } from "./room-host";

const RoomValue = component("RoomValue", { value: u32 });

async function until(predicate: () => boolean) {
    while (!predicate()) await Bun.sleep(1);
}

function requestCode(port: number | undefined) {
    return fetch(`http://127.0.0.1:${port}/rooms`, { method: "POST" });
}

async function reserve(port: number | undefined) {
    const response = await requestCode(port);
    expect(response.status).toBe(201);
    const { code, creator } = (await response.json()) as { code: string; creator: string };
    expect(code).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
    return { code, join: `join&code=${code.toLowerCase()}&creator=${creator}` };
}

function roomSocket(port: number | undefined, query: string) {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/?intent=${query}`);
    const closed = new Promise<CloseEvent>((resolve) =>
        socket.addEventListener("close", resolve, { once: true }),
    );
    return { socket, closed };
}

test("quick join announces the admitted room code without requiring reconnection", async () => {
    const game: Game = {
        plugins: [],
        schema: [],
        maxClients: 2,
        rules: () => [],
        validateIntent: () => false,
        applyIntent() {},
    };
    const host = serveRooms(game, { hostname: "127.0.0.1", port: 0 });
    try {
        const room = Promise.withResolvers<string>();
        const app = await createApp({
            defaults: false,
            plugins: [
                client(game, {
                    url: `ws://127.0.0.1:${host.port}/?intent=joinOrCreate`,
                    onRoom: room.resolve,
                }),
            ],
        });
        try {
            const code = await room.promise;
            const listing = await fetch(`http://127.0.0.1:${host.port}/rooms`);
            expect(await listing.json()).toEqual([{ code, clients: 1, maxClients: 2 }]);
        } finally {
            app.dispose();
        }
    } finally {
        host.stop();
    }
});

test("room sockets isolate Worlds and discovery follows public seats only", async () => {
    const worlds: World[] = [];
    const disposed = new Set<World>();
    const transports = new Map<World, Connection[]>();
    const game: Game = {
        plugins: [{ name: "RoomValue", components: [RoomValue], recovery: "stateless" }],
        schema: [RoomValue],
        maxClients: 2,
        rules: (_world, eid) => [new Map([[eid, [RoomValue]]])],
        onCreate(world) {
            worlds.push(world);
            transports.set(world, []);
            world.onDispose(() => disposed.add(world));
            const entity = world.create();
            world.add(entity, RoomValue, { value: worlds.length });
            world.add(entity, Replicate, { rule: 0 });
        },
        onJoin(world, _eid, transport) {
            transports.get(world)!.push(transport);
        },
        validateIntent: () => false,
        applyIntent() {},
    };
    const roomsOrigin = "https://game.example";
    const host = serveRooms(game, {
        hostname: "127.0.0.1",
        port: 0,
        roomsOrigin,
        fetch: () => new Response("game page"),
    });
    async function listing() {
        const response = await fetch(`http://127.0.0.1:${host.port}/rooms`);
        expect(response.status).toBe(200);
        expect(response.headers.get("Access-Control-Allow-Origin")).toBe(roomsOrigin);
        return (await response.json()) as {
            code: string;
            clients: number;
            maxClients: number;
        }[];
    }
    const clients: { socket: WebSocket; world: World }[] = [];
    function connect(query: string) {
        const { socket, closed } = roomSocket(host.port, query);
        const world = new World();
        clients.push({ socket, world });
        const connection = new WebSocketConnection(socket);
        const receiver = new ReplicationReceiver(world, game.schema, connection);
        return {
            closed,
            async sees(value: number) {
                await until(() => {
                    receiver.flush();
                    return [...world.query([RoomValue])].length > 0;
                });
                expect(
                    [...world.query([RoomValue])].map((eid) => world.get(eid, RoomValue)!.value),
                ).toEqual([value]);
            },
            async close() {
                connection.close();
                await closed;
            },
        };
    }
    try {
        const page = await fetch(`http://127.0.0.1:${host.port}/`);
        expect(await page.text()).toBe("game page");
        const { code, join } = await reserve(host.port);
        expect(worlds).toEqual([]);
        expect(await listing()).toEqual([]);
        expect((await connect("create&code=friend").closed).code).toBe(1008);
        const owner = connect(join);
        await owner.sees(1);
        expect(await listing()).toEqual([]);
        const a = connect("joinOrCreate");
        await a.sees(2);
        const [entry] = await listing();
        expect(entry?.code).toMatch(/^[0-9A-HJKMNP-TV-Z]{10}$/);
        const publicRoom = { code: entry!.code, clients: 1, maxClients: 2 };
        expect(publicRoom.code).not.toBe(code);
        expect(await listing()).toEqual([publicRoom]);
        const b = connect(`join&code=${publicRoom.code}`);
        await b.sees(2);
        expect(await listing()).toEqual([{ ...publicRoom, clients: 2 }]);
        expect(worlds).toHaveLength(2);
        const friend = connect(`join&code=${code}`);
        await friend.sees(1);
        expect((await connect(`join&code=${code}`).closed).code).toBe(1013);
        const overflow = connect("joinOrCreate");
        await overflow.sees(3);

        await owner.close();
        expect(disposed.has(worlds[0]!)).toBe(false);
        await friend.close();
        await until(() => disposed.has(worlds[0]!));
        expect([...disposed]).toEqual([worlds[0]!]);
        for (const transport of transports.get(worlds[0]!)!) {
            expect(transport.closed).toBe(true);
            expect(transport.receive()).toEqual([]);
        }
        expect((await connect(`join&code=${code}`).closed).code).toBe(1008);
        const replacement = connect((await reserve(host.port)).join);
        await replacement.sees(4);
        await a.close();
        await until(() => transports.get(worlds[1]!)![0]!.closed === true);
        const [first, second] = await listing();
        expect(first).toEqual(publicRoom);
        const refill = connect("joinOrCreate");
        await refill.sees(2);
        expect(worlds).toHaveLength(4);
        await b.close();
        await refill.close();
        await until(() => disposed.has(worlds[1]!));
        expect(await listing()).toEqual([{ code: second!.code, clients: 1, maxClients: 2 }]);
        host.stop();
        expect(disposed).toEqual(new Set(worlds));
        await Promise.all([b.closed, overflow.closed, replacement.closed, refill.closed]);
    } finally {
        host.stop();
        for (const { socket, world } of clients) {
            socket.close();
            world.dispose();
        }
    }
});

function limitedHost(options: { maxRooms: number; reservationNow?: () => number }) {
    const joined: World[] = [];
    const host = serveRooms(
        {
            plugins: [],
            schema: [],
            maxClients: 2,
            rules: () => [],
            onJoin: (world) => joined.push(world),
            validateIntent: () => false,
            applyIntent() {},
        },
        { hostname: "127.0.0.1", port: 0, ...options },
    );
    return { ...host, joined };
}

test("the room cap counts open rooms and reservations but allows joins and claims", async () => {
    const host = limitedHost({ maxRooms: 2 });
    try {
        roomSocket(host.port, "joinOrCreate");
        await until(() => host.joined.length === 1);
        const reservation = await reserve(host.port);
        const refused = await requestCode(host.port);
        expect(refused.status).toBe(503);
        expect(await refused.text()).toBe("Room limit reached");

        roomSocket(host.port, "joinOrCreate");
        await until(() => host.joined.length === 2);
        expect(host.joined[1]).toBe(host.joined[0]);
        const close = await roomSocket(host.port, "joinOrCreate").closed;
        expect(close.code).toBe(1013);
        expect(close.reason).toBe("Room limit reached");

        roomSocket(host.port, reservation.join);
        await until(() => host.joined.length === 3);
        expect(host.joined[2]).not.toBe(host.joined[0]);
        roomSocket(host.port, `join&code=${reservation.code}`);
        await until(() => host.joined.length === 4);
        expect(host.joined[3]).toBe(host.joined[2]);
        expect((await requestCode(host.port)).status).toBe(503);
    } finally {
        host.stop();
    }
});

test("closing the last seat frees room capacity", async () => {
    const host = limitedHost({ maxRooms: 1 });
    try {
        const first = roomSocket(host.port, (await reserve(host.port)).join);
        await until(() => host.joined.length === 1);
        expect((await requestCode(host.port)).status).toBe(503);
        const retired = Promise.withResolvers<void>();
        host.joined[0]!.onDispose(retired.resolve);
        first.socket.close();
        await retired.promise;
        await reserve(host.port);
    } finally {
        host.stop();
    }
});

test.each(["POST /rooms", "joinOrCreate"] as const)(
    "reservation expiry frees room capacity for %s",
    async (request) => {
        let now = 0;
        const host = limitedHost({ maxRooms: 1, reservationNow: () => now });
        try {
            await reserve(host.port);
            expect((await requestCode(host.port)).status).toBe(503);
            expect((await roomSocket(host.port, "joinOrCreate").closed).code).toBe(1013);
            now = ROOM_CODE_CLAIM_MS;
            if (request === "POST /rooms") {
                await reserve(host.port);
            } else {
                roomSocket(host.port, "joinOrCreate");
                await until(() => host.joined.length === 1);
            }
        } finally {
            host.stop();
        }
    },
);

test.each([
    ["zero", 0],
    ["negative values", -1],
    ["fractional values", 1.5],
    ["NaN", NaN],
    ["infinity", Infinity],
    ["unsafe integers", Number.MAX_SAFE_INTEGER + 1],
] as const)("maxRooms rejects %s at startup", (_name, maxRooms) => {
    expect(() => limitedHost({ maxRooms }).stop()).toThrow(
        "maxRooms must be a positive safe integer",
    );
});

test("private code reservations are bounded host-wide and claim or expiry frees a slot", async () => {
    let now = 0;
    const joined = Promise.withResolvers<void>();
    const host = serveRooms(
        {
            plugins: [],
            schema: [],
            maxClients: 1,
            rules: () => [],
            onJoin: () => joined.resolve(),
            validateIntent: () => false,
            applyIntent() {},
        },
        { hostname: "127.0.0.1", port: 0, reservationNow: () => now },
    );
    try {
        const { code: expiring } = await reserve(host.port);
        now = 1000;
        const claimable = await reserve(host.port);
        const codes = new Set([expiring, claimable.code]);
        for (let i = 2; i < 128; i++) codes.add((await reserve(host.port)).code);
        expect(codes.size).toBe(128);
        const refused = await requestCode(host.port);
        expect(refused.status).toBe(503);
        expect(refused.headers.get("Retry-After")).toBe("60");

        const claim = roomSocket(host.port, claimable.join);
        await joined.promise;
        expect(codes.has((await reserve(host.port)).code)).toBe(false);
        expect((await requestCode(host.port)).status).toBe(503);

        now = 60_001;
        const expired = roomSocket(host.port, `join&code=${expiring}`);
        const outcome = await Promise.race([
            expired.closed.then((event) => event.code),
            new Promise((resolve) =>
                expired.socket.addEventListener("message", () => resolve("admitted"), {
                    once: true,
                }),
            ),
        ]);
        expect(outcome).toBe(1008);
        await reserve(host.port);
        expect((await requestCode(host.port)).status).toBe(503);

        now = 61_001;
        await reserve(host.port);
        host.stop();
        await claim.closed;
    } finally {
        host.stop();
    }
});

test.each(["last leave", "stop", "failure"] as const)(
    "a pending initialization retires on %s without admitting its seat or affecting a new room",
    async (event) => {
        const gate = Promise.withResolvers<void>();
        const initializing = Promise.withResolvers<World>();
        const replacementJoined = Promise.withResolvers<World>();
        const disposed: World[] = [];
        const joined: World[] = [];
        let builds = 0;
        const game: Game = {
            plugins: [
                {
                    name: "Gated room",
                    recovery: "stateless",
                    async initialize(world) {
                        world.onDispose(() => disposed.push(world));
                        if (++builds !== 1) return;
                        initializing.resolve(world);
                        await gate.promise;
                        if (event === "failure") throw new Error("gated initializer failed");
                    },
                },
            ],
            schema: [],
            maxClients: 1,
            rules: () => [],
            onJoin(world) {
                joined.push(world);
                replacementJoined.resolve(world);
            },
            validateIntent: () => false,
            applyIntent() {},
        };
        const options = { hostname: "127.0.0.1", port: 0 };
        const host = serveRooms(game, options);
        let replacementHost = host;
        try {
            const { code, join } = await reserve(host.port);
            const pending = roomSocket(host.port, join);
            const oldWorld = await initializing.promise;
            expect(joined).toEqual([]);
            expect(disposed).toEqual([]);
            expect((await roomSocket(host.port, `join&code=${code}`).closed).code).toBe(4001);
            expect((await roomSocket(host.port, join).closed).code).toBe(1013);
            if (event === "last leave") {
                pending.socket.close();
                await pending.closed;
            } else if (event === "stop") {
                host.stop();
                await pending.closed;
                replacementHost = serveRooms(game, options);
            } else {
                expectError(/gated initializer failed/);
                gate.resolve();
                expect((await pending.closed).code).toBe(1011);
            }
            if (event !== "stop") {
                expect((await roomSocket(host.port, `join&code=${code}`).closed).code).toBe(1008);
            }
            const next = await reserve(replacementHost.port);
            const replacement = roomSocket(replacementHost.port, next.join);
            gate.resolve();
            const nextWorld = await replacementJoined.promise;
            expect(nextWorld).not.toBe(oldWorld);
            expect(joined).toEqual([nextWorld]);
            expect(disposed).toEqual([oldWorld]);
            replacementHost.stop();
            expect(disposed).toEqual([oldWorld, nextWorld]);
            await replacement.closed;
        } finally {
            host.stop();
            replacementHost.stop();
            gate.resolve();
        }
    },
);

test("the request guard refuses room routes and upgrades before they run", async () => {
    const seen: (string | undefined)[] = [];
    const host = serveRooms(
        {
            plugins: [],
            schema: [],
            maxClients: 2,
            rules: () => [],
            validateIntent: () => false,
            applyIntent() {},
        },
        {
            hostname: "127.0.0.1",
            port: 0,
            guard(request, address) {
                seen.push(address);
                return new URL(request.url).searchParams.has("refuse")
                    ? new Response("refused", { status: 429 })
                    : undefined;
            },
        },
    );
    try {
        const refused = await fetch(`http://127.0.0.1:${host.port}/rooms?refuse`, {
            method: "POST",
        });
        expect(refused.status).toBe(429);
        expect(await refused.text()).toBe("refused");
        const close = await roomSocket(host.port, "joinOrCreate&refuse").closed;
        expect(close.code).not.toBe(1000);
        expect((await requestCode(host.port)).status).toBe(201);
        expect(seen.every((address) => address === "127.0.0.1")).toBe(true);
    } finally {
        host.stop();
    }
});
