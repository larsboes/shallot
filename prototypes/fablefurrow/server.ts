import { parseArgs } from "node:util";
import { serveRooms } from "@dylanebert/shallot/multiplayer/bun";
import { build } from "vite";
import { farm } from "./farm";

const { values } = parseArgs({
    options: {
        host: { type: "string", default: "127.0.0.1" },
        port: { type: "string", default: "3010" },
    },
});
const port = Number(values.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid port");

const bundle = await build({
    root: import.meta.dirname,
    configFile: false,
    build: { write: false, target: "es2022" },
    logLevel: "error",
});
if (!("output" in bundle)) throw new Error("Expected one browser build.");
const files = new Map(
    bundle.output.map((file) => [`/${file.fileName}`, file]),
);
const server = serveRooms(farm, {
    hostname: values.host,
    port,
    fetch(request) {
        if (request.method !== "GET") return;
        const path = new URL(request.url).pathname;
        const file = files.get(path === "/" ? "/index.html" : path);
        if (!file) return new Response(null, { status: 404 });
        const contents = file.type === "asset" ? file.source : file.code;
        const type = path === "/" || path === "/index.html" ? "text/html" : "text/javascript";
        return new Response(typeof contents === "string" ? contents : new Uint8Array(contents), {
            headers: { "Content-Type": type },
        });
    },
});
console.log(`Fablefurrow room server listening on port ${server.port}`);
