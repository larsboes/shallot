# Fablefurrow shared harvest

Create a private farm room, share its invite link, and try to harvest the same crop from two browsers. Shallot owns the room, WebSocket sessions, and replication. The game owns the harvest rule. Everyone sees the shared plot, and each seat sees its own inventory.

From the fork root with Bun 1.4.5 or newer:

```sh
bun install --frozen-lockfile
bun prototypes/fablefurrow/server.ts
```

Open <http://127.0.0.1:3010>, choose **Create room**, and open the invite link in a second tab or browser. When both clients try to harvest, one inventory increases to one, and the plot disappears for everyone. Open the invite in a fresh tab while the room is still active to see its current state.

This uses a browser page with HTML controls so the multiplayer loop can be tested independently of the WebGPU scene. Rooms hold up to four seats and keep state in memory while active. For remote access, run with an appropriate bind address and put the site behind HTTPS with WebSocket upgrades enabled on the same origin.

Run the real WebSocket integration test and the prototype type check from the fork root:

```sh
bun test prototypes/fablefurrow/farm.test.ts
bun x tsc --project prototypes/fablefurrow/tsconfig.json
```
