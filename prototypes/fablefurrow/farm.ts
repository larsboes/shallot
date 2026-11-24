import { component, u32 } from "@dylanebert/shallot/ecs";
import {
    type Game,
    IntentSender,
    Replicate,
    ReplicationReceiver,
} from "@dylanebert/shallot/multiplayer";

const Plot = component("FarmPlot", { harvested: u32 });
const Inventory = component("FarmInventory", { slot: u32, crops: u32 });
const slots = [0, 1, 2, 3] as const;
const schema = [Plot, Inventory];

type FarmClient = {
    update(): void;
    harvest(): void;
    snapshot(): { harvested: boolean; crops: number } | undefined;
};

export const FarmSession = { create: (): { client?: FarmClient } => ({}) };

export const farm: Game = {
    plugins: [{ name: "Farm", components: schema }],
    schema,
    maxClients: slots.length,
    reconnectMs: 10_000,
    onCreate(world) {
        const plot = world.create();
        world.add(plot, Plot);
        world.add(plot, Replicate);
    },
    onJoin(world, seat) {
        const occupied = new Set(
            Array.from(world.query([Inventory]), (eid) => world.get(eid, Inventory)!.slot),
        );
        const slot = slots.find((candidate) => !occupied.has(candidate));
        if (slot === undefined) throw new Error("No farm seat is available.");
        world.add(seat, Inventory, { slot });
        world.add(seat, Replicate, { rule: slot + 1 });
    },
    rules(world, seat) {
        const slot = world.get(seat, Inventory)!.slot;
        return [
            new Map([[seat, [Plot]]]),
            ...slots.map((owner) => new Map(owner === slot ? [[seat, [Inventory]]] : [])),
        ];
    },
    validateIntent(_world, _seat, record) {
        return record.kind === "operation" && record.values.length === 0 && record.text === undefined;
    },
    applyIntent(world, seat, tick, operations) {
        if (!operations.some((operation) => operation.tick === tick)) return;
        const [plot] = world.query([Plot]);
        if (plot === undefined || world.get(plot, Plot)!.harvested) return;
        world.storage(Plot).harvested.set(plot, 1);
        world.storage(Inventory).crops.set(seat, 1);
    },
    onClient(world, connection) {
        const receiver = new ReplicationReceiver(world, schema, connection);
        const sender = new IntentSender(connection);
        world.resource(FarmSession).client = {
            update() {
                sender.flush(receiver.flush());
            },
            harvest() {
                if (receiver.confirmed < 0) return;
                sender.record(receiver.confirmed + 2, "operation", []);
                sender.flush();
            },
            snapshot() {
                const [plot] = world.query([Plot]);
                const [seat] = world.query([Inventory]);
                if (plot === undefined || seat === undefined) return;
                return {
                    harvested: world.get(plot, Plot)!.harvested !== 0,
                    crops: world.get(seat, Inventory)!.crops,
                };
            },
        };
    },
};
