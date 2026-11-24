import { createApp } from "@dylanebert/shallot/app";
import { client } from "@dylanebert/shallot/multiplayer";
import { farm, FarmSession } from "./farm";

const status = document.querySelector<HTMLParagraphElement>("#status")!;
const create = document.querySelector<HTMLButtonElement>("#create")!;
const field = document.querySelector<HTMLElement>("#field")!;
const invite = document.querySelector<HTMLInputElement>("#invite")!;
const plot = document.querySelector<HTMLParagraphElement>("#plot")!;
const inventory = document.querySelector<HTMLOutputElement>("#inventory")!;
const harvest = document.querySelector<HTMLButtonElement>("#harvest")!;

async function join(code: string, creator?: string) {
    create.disabled = true;
    status.textContent = "Joining the farm…";
    const endpoint = new URL(location.origin);
    endpoint.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    endpoint.searchParams.set("intent", "join");
    endpoint.searchParams.set("code", code);
    if (creator) endpoint.searchParams.set("creator", creator);
    let failed = false;
    const app = await createApp({
        defaults: false,
        plugins: [
            client(farm, {
                url: endpoint.href,
                onError() {
                    failed = true;
                },
            }),
        ],
    });
    const url = new URL(location.href);
    url.search = new URLSearchParams({ room: code }).toString();
    invite.value = url.href;
    let previous = performance.now();
    let roomShown = false;
    const update = (now: number) => {
        if (failed) {
            app.dispose();
            field.hidden = true;
            showError("The farm closed or refused the connection. You can create a new room.");
            return;
        }
        app.world.step((now - previous) / 1000);
        previous = now;
        const session = app.world.resource(FarmSession).client;
        session?.update();
        const snapshot = session?.snapshot();
        if (snapshot) {
            if (!roomShown) {
                roomShown = true;
                create.hidden = true;
                field.hidden = false;
                status.textContent = "You joined the farm.";
            }
            const nextPlot = snapshot.harvested ? "The plot has been harvested." : "One crop is ready.";
            if (plot.textContent !== nextPlot) plot.textContent = nextPlot;
            const nextInventory = String(snapshot.crops);
            if (inventory.value !== nextInventory) inventory.value = nextInventory;
            harvest.disabled = snapshot.harvested;
        }
        requestAnimationFrame(update);
    };
    harvest.onclick = () => app.world.resource(FarmSession).client?.harvest();
    requestAnimationFrame(update);
}

function showError(message: string) {
    status.textContent = message;
    create.hidden = false;
    create.disabled = false;
}

create.onclick = async () => {
    create.disabled = true;
    try {
        const response = await fetch("/rooms", { method: "POST" });
        if (!response.ok) throw new Error("Could not reserve a room.");
        const { code, creator } = await response.json();
        await join(code, creator);
    } catch {
        showError("Could not create a room. Please try again.");
    }
};

const code = new URL(location.href).searchParams.get("room");
if (code) {
    void join(code).catch(() => showError("Could not join that room. You can create a new one."));
}
