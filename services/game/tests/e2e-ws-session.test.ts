import Fastify from "fastify";
import websocket from "@fastify/websocket";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { WebSocket } from "ws";
import { GameMode, GameStatus } from "shared";
import { GameManager } from "../src/managers/game.manager.js";
import { RoomManager } from "../src/managers/room.manager.js";
import { QueueManager } from "../src/managers/queue.manager.js";

// Bots play fast in tests (the game default is 2.5 to 4.5 s)
process.env.BOT_MIN_DELAY_MS = "500";
process.env.BOT_EXTRA_DELAY_MS = "1000";

// Short delays for the tests: must be set BEFORE loading the gateway
const HEARTBEAT_MS = 300;
const GRACE_MS = 500;
const SLOW_DB_MS = 300;
process.env.HEARTBEAT_MS = String(HEARTBEAT_MS);
process.env.RECONNECT_GRACE_MS = String(GRACE_MS);

let gameGateway: any;

let passed = 0;
let failed = 0;

const JWT_SECRET = "test-secret";

let userCounter = 0;
function uniqueUserId(prefix = "ws"): string {
  userCounter++;
  return `${prefix}_${Date.now()}_${userCounter}`;
}

function test(name: string, fn: () => Promise<void>) {
  return { name, fn };
}

function assert(condition: boolean, msg: string) {
  if (!condition) throw new Error(msg);
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// A forgotten rejection must not bring down the whole suite
process.on("unhandledRejection", (e) => {
  console.log("⚠️  unhandled rejection:", e);
});

// ============================================================
// HELPERS
// ============================================================

async function buildServer() {
  const fastify = Fastify({ logger: false });
  const gameManager = new GameManager();
  const roomManager = new RoomManager();
  const queueManager = new QueueManager();

  fastify.register(cookie);
  fastify.register(jwt, { secret: JWT_SECRET });

  fastify.decorate("prisma", {
    match: { create: async () => ({}) },
    user: {
      // "revoked_...": revoked session (tokenVersion 1, the test tokens
      // are version 0). "slow_...": the database takes 300 ms to answer, to
      // test what happens during the session check.
      findUnique: async ({ where }: any) => {
        if (where.id.startsWith("slow")) await sleep(SLOW_DB_MS);
        return {
          id: where.id,
          username: `user_${where.id}`,
          avatarUrl: `/avatars/${where.id}.png`,
          elo: 1000,
          tokenVersion: where.id.startsWith("revoked") ? 1 : 0,
        };
      },
      findMany: async () => [],
      update: async () => ({}),
    },
    // No block between test users (invite_to_room checks it)
    blockedFriendship: { findFirst: async () => null },
    $transaction: async () => [],
  } as any);

  fastify.decorate("gameManager", gameManager);
  fastify.decorate("roomManager", roomManager);
  fastify.decorate("queueManager", queueManager);

  fastify.register(websocket);
  fastify.register(gameGateway);

  await fastify.listen({ port: 0, host: "127.0.0.1" });
  const address = fastify.server.address();
  const port = typeof address === "object" ? address!.port : 0;

  return { fastify, port, gameManager, roomManager, queueManager };
}

type Server = Awaited<ReturnType<typeof buildServer>>;

// Client that keeps all the messages received since it opened
type Client = {
  ws: WebSocket;
  messages: any[];
  closeCode: number | null;
};

// dead = true: the client no longer answers pings (frozen tab, wifi cut)
function openClient(
  server: Server,
  userId: string,
  opts: {
    dead?: boolean;
    token?: string;
    onOpen?: (ws: WebSocket) => void;
  } = {},
): Client {
  const token = opts.token ?? server.fastify.jwt.sign({ id: userId });
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`, {
    headers: { Cookie: `access_token=${token}` },
    autoPong: !opts.dead,
  } as any);
  // Fallback for old ws versions that ignore autoPong
  if (opts.dead) (ws as any).pong = () => {};

  const client: Client = { ws, messages: [], closeCode: null };
  ws.on("message", (data) => client.messages.push(JSON.parse(data.toString())));
  ws.on("close", (code) => (client.closeCode = code));
  ws.on("error", () => {});
  if (opts.onOpen) ws.on("open", () => opts.onOpen!(ws));
  return client;
}

// Waits for a message that matches the predicate (already received or upcoming)
async function waitFor(
  client: Client,
  pred: (m: any) => boolean,
  label: string,
  timeoutMs = 3000,
): Promise<any> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const found = client.messages.find(pred);
    if (found) return found;
    await sleep(20);
  }
  throw new Error(
    `Timeout waiting for ${label}, received: ${JSON.stringify(client.messages)}`,
  );
}

const isType = (type: string) => (m: any) => m.type === type;
const isError = (text: string) => (m: any) =>
  m.type === "error" && JSON.stringify(m).includes(text);

async function waitClosed(client: Client, timeoutMs = 3000) {
  const start = Date.now();
  while (client.closeCode === null && Date.now() - start < timeoutMs) {
    await sleep(20);
  }
  assert(client.closeCode !== null, "The socket should have been closed");
}

async function connect(server: Server, userId: string, opts = {}) {
  const client = openClient(server, userId, opts);
  await waitFor(client, isType("connected"), "connected");
  return client;
}

function send(ws: WebSocket, msg: any) {
  ws.send(JSON.stringify(msg));
}

async function withServer(fn: (server: Server) => Promise<void>) {
  const server = await buildServer();
  const clients: WebSocket[] = [];
  try {
    await fn(server);
  } finally {
    for (const ws of clients) ws.terminate();
    await sleep(50);
    await server.fastify.close();
  }
}

// Human vs bot game, already joined
async function startGameWithBot(client: Client): Promise<string> {
  send(client.ws, {
    type: "create_room",
    mode: GameMode.CLASSIC,
    maxPlayers: 2,
    name: "Session Room",
  });
  const created = await waitFor(client, isType("room_updated"), "room_updated");
  const roomCode = created.room.code;

  const before = client.messages.length;
  send(client.ws, { type: "add_bot", roomCode });
  await waitFor(
    client,
    (m) => m.type === "room_updated" && client.messages.indexOf(m) >= before,
    "room_updated after add_bot",
  );

  send(client.ws, { type: "start_game", roomCode });
  const started = await waitFor(client, isType("game_started"), "game_started");

  send(client.ws, { type: "join_game", gameId: started.gameId });
  await waitFor(client, isType("game_updated"), "game_updated");
  return started.gameId;
}

// Creates a room and returns its code
async function createRoom(client: Client, name = "Room", maxPlayers = 3) {
  const before = client.messages.length;
  send(client.ws, {
    type: "create_room",
    mode: GameMode.CLASSIC,
    maxPlayers,
    name,
  });
  const msg = await waitFor(
    client,
    (m) =>
      m.type === "room_updated" &&
      m.room.name === name &&
      client.messages.indexOf(m) >= before,
    `room_updated ${name}`,
  );
  return msg.room.code as string;
}

const inRoom = (server: Server, code: string, userId: string) =>
  !!server.roomManager.getRoom(code)?.players.some((p) => p.id === userId);

// ============================================================
// TESTS
// ============================================================

const tests = [
  // ---------------- Basic connection ----------------

  test("ws: first connection → connected", async () => {
    await withServer(async (server) => {
      const a = await connect(server, uniqueUserId());
      assert(a.ws.readyState === WebSocket.OPEN, "The socket must stay open");
      a.ws.close();
    });
  }),

  test("ws: no cookie → Unauthorized and close", async () => {
    await withServer(async (server) => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ws`);
      const client: Client = { ws, messages: [], closeCode: null };
      ws.on("message", (d) => client.messages.push(JSON.parse(d.toString())));
      ws.on("close", (c) => (client.closeCode = c));
      ws.on("error", () => {});
      await waitFor(client, isError("Unauthorized"), "Unauthorized");
      await waitClosed(client);
    });
  }),

  test("ws: invalid token → Invalid token and close", async () => {
    await withServer(async (server) => {
      const c = openClient(server, "x", { token: "whatever" });
      await waitFor(c, isError("Invalid token"), "Invalid token");
      await waitClosed(c);
      assert(
        !c.messages.some(isType("connected")),
        "Must never receive connected",
      );
    });
  }),

  // ---------------- Several tabs ----------------

  test("ws: second tab while the first one is alive → accepted", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const b = await connect(server, userId);
      await sleep(100);
      assert(
        a.ws.readyState === WebSocket.OPEN,
        "The first one must stay open",
      );
      assert(b.ws.readyState === WebSocket.OPEN, "The second one must be open");
      assert(
        !a.messages.some(isType("error")) && !b.messages.some(isType("error")),
        "No error on either tab",
      );
      a.ws.close();
      b.ws.close();
    });
  }),

  test("ws: three tabs → each one can act", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const tabs = [
        await connect(server, userId),
        await connect(server, userId),
        await connect(server, userId),
      ];
      for (const [i, tab] of tabs.entries()) {
        send(tab.ws, {
          type: "create_room",
          mode: GameMode.CLASSIC,
          maxPlayers: 2,
          name: `Tab ${i}`,
        });
        await waitFor(tab, isType("room_updated"), `room_updated tab ${i}`);
      }
      for (const tab of tabs) tab.ws.close();
    });
  }),

  test("ws: closing a tab does not remove the player from the queue", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      send(a.ws, { type: "join_queue" });
      await waitFor(a, isType("queue_joined"), "queue_joined");

      const b = await connect(server, userId);
      b.ws.close();
      await waitClosed(b);
      await sleep(100);
      assert(server.queueManager.has(userId), "A must still be in the queue");

      a.ws.close();
      await waitClosed(a);
      await sleep(100);
      assert(
        !server.queueManager.has(userId),
        "Last tab closed: the player leaves the queue",
      );
    });
  }),

  test("ws: two tabs in the same game → both receive the state", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const gameId = await startGameWithBot(a);

      const b = await connect(server, userId);
      send(b.ws, { type: "join_game", gameId });
      await waitFor(b, isType("game_updated"), "game_updated on B");

      // The bot or the timer ends up playing: both tabs see it
      const beforeA = a.messages.length;
      const beforeB = b.messages.length;
      const game = server.gameManager.getGame(gameId)!;
      const me = game.players.find((p) => p.userId === userId)!;
      if (me.isCurrentTurn) send(a.ws, { type: "draw_card", gameId });
      const fresh = (c: Client, before: number) => (m: any) =>
        m.type === "game_updated" && c.messages.indexOf(m) >= before;
      await waitFor(a, fresh(a, beforeA), "new state on A", 8000);
      await waitFor(b, fresh(b, beforeB), "new state on B", 8000);
      a.ws.close();
      b.ws.close();
    });
  }),

  test("ws: closing a tab mid-game → the other one keeps the seat", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const gameId = await startGameWithBot(a);
      const b = await connect(server, userId);
      send(b.ws, { type: "join_game", gameId });
      await waitFor(b, isType("game_updated"), "game_updated on B");

      a.ws.close();
      await sleep(GRACE_MS + 300);
      const game = server.gameManager.getGame(gameId);
      assert(game?.status === GameStatus.IN_PROGRESS, "The game must go on");
      const me = game!.players.find((p) => p.userId === userId)!;
      assert(!me.disconnected, "The player must not be marked disconnected");
      b.ws.close();
    });
  }),

  test("ws: two different players → both accepted", async () => {
    await withServer(async (server) => {
      const a = await connect(server, uniqueUserId());
      const b = await connect(server, uniqueUserId());
      assert(a.ws.readyState === WebSocket.OPEN, "A open");
      assert(b.ws.readyState === WebSocket.OPEN, "B open");
      a.ws.close();
      b.ws.close();
    });
  }),

  // ---------------- Refresh ----------------

  test("ws: refresh (close then immediate reconnection) → accepted", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      a.ws.close(); // no wait: the server may not have handled the close yet
      const b = await connect(server, userId);
      assert(
        !b.messages.some(isType("error")),
        "The refresh must not be refused",
      );
      b.ws.close();
    });
  }),

  test("ws: ten refreshes in a row → all accepted", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      let current = await connect(server, userId);
      for (let i = 0; i < 10; i++) {
        current.ws.close();
        current = await connect(server, userId);
      }
      assert(
        current.ws.readyState === WebSocket.OPEN,
        "The last one must be open",
      );
      current.ws.close();
    });
  }),

  test("ws: ten loads without closing the old ones → all accepted", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const tabs: Client[] = [];
      for (let i = 0; i < 10; i++) tabs.push(await connect(server, userId));
      assert(
        tabs.every((t) => t.ws.readyState === WebSocket.OPEN),
        "All must be open",
      );
      for (const t of tabs) t.ws.close();
    });
  }),

  test("ws: dead socket (no longer answers pings) → cut by the heartbeat", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const dead = await connect(server, userId, { dead: true });

      const start = Date.now();
      const b = await connect(server, userId);
      assert(
        Date.now() - start < HEARTBEAT_MS,
        "The new one is accepted without waiting",
      );
      await waitClosed(dead);
      assert(b.ws.readyState === WebSocket.OPEN, "The new one must stay open");
      b.ws.close();
    });
  }),

  test("ws: a socket that answers pings stays open", async () => {
    await withServer(async (server) => {
      const a = await connect(server, uniqueUserId());
      await sleep(HEARTBEAT_MS * 4);
      assert(
        a.ws.readyState === WebSocket.OPEN,
        "The live socket must stay open",
      );
      a.ws.close();
    });
  }),

  test("ws: the late close of the old socket does not remove the new one from the queue", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const dead = await connect(server, userId, { dead: true });
      const b = await connect(server, userId);

      send(b.ws, { type: "join_queue" });
      await waitFor(b, isType("queue_joined"), "queue_joined");
      await waitClosed(dead);
      await sleep(100);

      assert(server.queueManager.has(userId), "B must stay in the queue");
      b.ws.close();
    });
  }),

  test("ws: a client that closes right away → the next one is accepted", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const b = openClient(server, userId, { onOpen: (ws) => ws.close() });
      await waitClosed(b);

      const c = await connect(server, userId);
      assert(c.ws.readyState === WebSocket.OPEN, "C must be accepted");
      c.ws.close();
    });
  }),

  // ---------------- Session ----------------

  test("ws: revoked session → Invalid token, never connected", async () => {
    await withServer(async (server) => {
      const c = openClient(server, uniqueUserId("revoked"));
      await waitFor(c, isError("Invalid token"), "Invalid token");
      await waitClosed(c);
      assert(
        !c.messages.some(isType("connected")),
        "Must never receive connected",
      );
    });
  }),

  test("ws: up-to-date session (v = tokenVersion) → accepted", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId("revoked");
      const token = server.fastify.jwt.sign({ id: userId, v: 1 });
      const c = await connect(server, userId, { token });
      assert(c.ws.readyState === WebSocket.OPEN, "Must be open");
      c.ws.close();
    });
  }),

  test("ws: messages sent during the session check → handled in order", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId("slow");
      const b = openClient(server, userId, {
        onOpen: (ws) => {
          send(ws, { type: "join_queue" });
          send(ws, { type: "leave_queue" });
        },
      });
      await waitFor(b, isType("queue_left"), "queue_left");
      const connected = b.messages.findIndex(isType("connected"));
      const joined = b.messages.findIndex(isType("queue_joined"));
      const left = b.messages.findIndex(isType("queue_left"));
      assert(connected !== -1 && connected < joined, "connected first");
      assert(joined < left, "queue_joined before queue_left");
      assert(!b.messages.some(isType("error")), "No error");
      b.ws.close();
    });
  }),

  test("ws: tab closed during the check → does not keep the player in the queue", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId("slow");
      // A closes before the session check is done
      const a = openClient(server, userId, { onOpen: (ws) => ws.close() });
      await waitClosed(a);
      await sleep(SLOW_DB_MS + 100);

      const b = await connect(server, userId);
      send(b.ws, { type: "join_queue" });
      await waitFor(b, isType("queue_joined"), "queue_joined");
      b.ws.close();
      await waitClosed(b);
      await sleep(100);
      // If A had stayed in the player's sockets, B would not be the last one
      assert(
        !server.queueManager.has(userId),
        "The player must have left the queue",
      );
    });
  }),

  // ---------------- Anti-flood ----------------

  test("ws: flood of 300 messages → the excess is refused, the socket stays usable", async () => {
    await withServer(async (server) => {
      const c = await connect(server, uniqueUserId());
      for (let i = 0; i < 300; i++) send(c.ws, { type: "leave_queue" });
      await sleep(500);
      const limited = c.messages.filter(isError("Too many messages")).length;
      assert(
        limited >= 50,
        `At least 50 refusals expected, ${limited} received`,
      );
      assert(limited <= 120, `The burst of 200 must pass, ${limited} refused`);
      assert(c.ws.readyState === WebSocket.OPEN, "The socket stays open");

      // One second later, the bucket has refilled: a real action passes
      await sleep(1000);
      send(c.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 2,
        name: "After the flood",
      });
      await waitFor(c, isType("room_updated"), "room_updated after the flood");
      c.ws.close();
    });
  }),

  test("ws: the limit is per socket → another tab is not blocked", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const b = await connect(server, userId);
      for (let i = 0; i < 300; i++) send(a.ws, { type: "leave_queue" });
      await sleep(300);
      send(b.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 2,
        name: "Calm tab",
      });
      await waitFor(b, isType("room_updated"), "room_updated on B");
      assert(
        !b.messages.some(isError("Too many messages")),
        "B must not be limited",
      );
      a.ws.close();
      b.ws.close();
    });
  }),

  // ---------------- Rooms and tabs ----------------

  test("ws: leave_room from one tab → all the tabs leave the room", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      send(host.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 3,
        name: "Tabs",
      });
      const roomCode = (
        await waitFor(host, isType("room_updated"), "room_updated")
      ).room.code;

      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const b = await connect(server, userId);
      send(a.ws, { type: "join_room", roomCode });
      await waitFor(a, isType("room_updated"), "room_updated on A");
      send(b.ws, { type: "join_room", roomCode });
      await waitFor(b, isType("room_updated"), "room_updated on B");

      send(a.ws, { type: "leave_room", roomCode });
      await sleep(200);
      const room = server.roomManager.getRoom(roomCode)!;
      assert(
        !JSON.stringify(room).includes(userId),
        "The player must no longer be in the room",
      );

      // B no longer follows the room: it does not get its next updates
      const before = b.messages.length;
      const other = await connect(server, uniqueUserId());
      send(other.ws, { type: "join_room", roomCode });
      await waitFor(
        host,
        (m) => m.type === "room_updated" && m.room.players.length === 2,
        "room_updated with other",
      );
      await sleep(200);
      assert(
        !b.messages.slice(before).some(isType("room_updated")),
        "B must no longer receive the room updates",
      );
      for (const c of [host, a, b, other]) c.ws.close();
    });
  }),

  test("ws: closing one of the two tabs of a room → the player stays in it", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      send(host.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 3,
        name: "Lobby",
      });
      const roomCode = (
        await waitFor(host, isType("room_updated"), "room_updated")
      ).room.code;

      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const b = await connect(server, userId);
      send(a.ws, { type: "join_room", roomCode });
      await waitFor(a, isType("room_updated"), "room_updated on A");
      send(b.ws, { type: "join_room", roomCode });
      await waitFor(b, isType("room_updated"), "room_updated on B");

      a.ws.close();
      await waitClosed(a);
      await sleep(200);
      assert(
        JSON.stringify(server.roomManager.getRoom(roomCode)).includes(userId),
        "The player must stay in the room",
      );
      b.ws.close();
      await waitClosed(b);
      await sleep(200);
      assert(
        !JSON.stringify(server.roomManager.getRoom(roomCode)).includes(userId),
        "Last tab closed: the player leaves the room",
      );
      host.ws.close();
    });
  }),

  // ---------------- One thing at a time ----------------

  test("lobby: creating a 2nd room leaves the 1st one", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const first = await createRoom(a, "First");
      const second = await createRoom(a, "Second");
      assert(!inRoom(server, first, userId), "No longer in the 1st room");
      assert(inRoom(server, second, userId), "In the 2nd room");
      assert(
        !server.roomManager.getRoom(first),
        "The 1st room, empty, is deleted",
      );
      await waitFor(
        a,
        (m) => m.type === "room_left" && m.roomCode === first,
        "room_left",
      );
      a.ws.close();
    });
  }),

  test("lobby: joining another room leaves your own, the others see it", async () => {
    await withServer(async (server) => {
      const host1 = await connect(server, uniqueUserId());
      const host2 = await connect(server, uniqueUserId());
      const room1 = await createRoom(host1, "Room 1");
      const room2 = await createRoom(host2, "Room 2");
      const userId = uniqueUserId();
      const p = await connect(server, userId);
      send(p.ws, { type: "join_room", roomCode: room1 });
      await waitFor(
        host1,
        (m) => m.type === "room_updated" && m.room.players.length === 2,
        "P in room 1",
      );

      send(p.ws, { type: "join_room", roomCode: room2 });
      await waitFor(
        host2,
        (m) => m.type === "room_updated" && m.room.players.length === 2,
        "P in room 2",
      );
      await waitFor(
        host1,
        (m) => m.type === "room_updated" && m.room.players.length === 1,
        "room 1 updated without P",
      );
      assert(!inRoom(server, room1, userId), "No longer in room 1");
      assert(inRoom(server, room2, userId), "In room 2");
      for (const c of [host1, host2, p]) c.ws.close();
    });
  }),

  test("lobby: wrong password or room gone → keeps their room", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      const code = server.roomManager.createRoom(
        "someone",
        "someone",
        GameMode.CLASSIC,
        3,
        "Private",
        "secret",
      );
      void host;
      const userId = uniqueUserId();
      const p = await connect(server, userId);
      const mine = await createRoom(p, "Mine");

      send(p.ws, { type: "join_room", roomCode: code, password: "wrong" });
      await waitFor(
        p,
        isError("Password is incorrect"),
        "Password is incorrect",
      );
      send(p.ws, { type: "join_room", roomCode: "ZZZZZZ" });
      await waitFor(p, isError("Room not found"), "Room not found");
      await sleep(100);
      assert(inRoom(server, mine, userId), "Must stay in their room");
      assert(!p.messages.some(isType("room_left")), "No room_left");
      host.ws.close();
      p.ws.close();
    });
  }),

  test("lobby: creating or joining a room while playing → Already in a game", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      const other = await createRoom(host, "Other");
      const userId = uniqueUserId();
      const p = await connect(server, userId);
      await startGameWithBot(p);
      const roomsBefore = server.roomManager.listRooms().length;

      send(p.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 2,
        name: "During",
      });
      await waitFor(p, isError("Already in a game"), "create refused");
      send(p.ws, { type: "join_room", roomCode: other });
      await sleep(100);
      assert(
        p.messages.filter(isError("Already in a game")).length === 2,
        "join refused too",
      );
      assert(
        server.roomManager.listRooms().length === roomsBefore,
        "No room created",
      );
      assert(!inRoom(server, other, userId), "Did not enter the other room");
      host.ws.close();
      p.ws.close();
    });
  }),

  test("lobby: a 2nd tab cannot start a 2nd game", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      await startGameWithBot(a);
      const b = await connect(server, userId);
      send(b.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 2,
        name: "Tab B",
      });
      await waitFor(
        b,
        isError("Already in a game"),
        "refused in the other tab",
      );
      a.ws.close();
      b.ws.close();
    });
  }),

  test("lobby: start_game refused if a player of the room is already playing", async () => {
    await withServer(async (server) => {
      const playerId = uniqueUserId();
      const p = await connect(server, playerId);
      await startGameWithBot(p);
      const host = await connect(server, uniqueUserId());
      const code = await createRoom(host, "With a busy player");
      // They can no longer enter through the socket: put them in directly
      server.roomManager.joinRoom(code, playerId, `user_${playerId}`);
      send(host.ws, { type: "start_game", roomCode: code });
      await waitFor(host, isError("is already in a game"), "start refused");
      assert(!host.messages.some(isType("game_started")), "No game started");
      host.ws.close();
      p.ws.close();
    });
  }),

  test("lobby: game left (socket closed) → can create a room again", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      await startGameWithBot(a);
      a.ws.close();
      await waitClosed(a);
      await sleep(50);
      const b = await connect(server, userId);
      const code = await createRoom(b, "After");
      assert(inRoom(server, code, userId), "Room created");
      b.ws.close();
    });
  }),

  test("lobby: joining the queue leaves the room", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const code = await createRoom(a, "Before the queue");
      send(a.ws, { type: "join_queue" });
      await waitFor(a, isType("queue_joined"), "queue_joined");
      await waitFor(
        a,
        (m) => m.type === "room_left" && m.roomCode === code,
        "room_left",
      );
      assert(!inRoom(server, code, userId), "No longer in the room");
      assert(server.queueManager.has(userId), "In the queue");
      a.ws.close();
    });
  }),

  test("lobby: creating a room leaves the queue", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      send(a.ws, { type: "join_queue" });
      await waitFor(a, isType("queue_joined"), "queue_joined");
      await createRoom(a, "After the queue");
      await waitFor(a, isType("queue_left"), "queue_left");
      assert(!server.queueManager.has(userId), "No longer in the queue");
      a.ws.close();
    });
  }),

  test("lobby: leave_room → room_left on all the tabs", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      const code = await createRoom(host, "Tabs");
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const b = await connect(server, userId);
      send(a.ws, { type: "join_room", roomCode: code });
      await waitFor(a, isType("room_updated"), "A in the room");
      send(b.ws, { type: "join_room", roomCode: code });
      await waitFor(b, isType("room_updated"), "B in the room");
      send(a.ws, { type: "leave_room", roomCode: code });
      await waitFor(a, isType("room_left"), "room_left on A");
      await waitFor(b, isType("room_left"), "room_left on B");
      for (const c of [host, a, b]) c.ws.close();
    });
  }),

  // ---------------- Invitations ----------------

  test("invite: an invited player enters a password room without the password", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      send(host.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 3,
        name: "Private",
        password: "secret",
      });
      const code = (await waitFor(host, isType("room_updated"), "room_updated"))
        .room.code;
      const friendId = uniqueUserId();
      const friend = await connect(server, friendId);

      send(host.ws, {
        type: "invite_to_room",
        roomCode: code,
        userId: friendId,
      });
      await sleep(100);
      assert(
        !host.messages.some(isType("error")),
        "The invite must go through",
      );
      send(friend.ws, { type: "join_room", roomCode: code });
      await waitFor(
        friend,
        isType("room_updated"),
        "room_updated for the invited player",
      );
      assert(
        inRoom(server, code, friendId),
        "The invited player is in the room",
      );
      host.ws.close();
      friend.ws.close();
    });
  }),

  test("invite: without an invite, the password is still required", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      send(host.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 3,
        name: "Private",
        password: "secret",
      });
      const code = (await waitFor(host, isType("room_updated"), "room_updated"))
        .room.code;
      send(host.ws, {
        type: "invite_to_room",
        roomCode: code,
        userId: uniqueUserId(),
      });
      const strangerId = uniqueUserId();
      const stranger = await connect(server, strangerId);
      send(stranger.ws, { type: "join_room", roomCode: code });
      await waitFor(
        stranger,
        isError("Password is incorrect"),
        "Password is incorrect",
      );
      assert(!inRoom(server, code, strangerId), "Did not enter");
      host.ws.close();
      stranger.ws.close();
    });
  }),

  test("invite: only a room member can invite", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      send(host.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 3,
        name: "Private",
        password: "secret",
      });
      const code = (await waitFor(host, isType("room_updated"), "room_updated"))
        .room.code;
      const outsider = await connect(server, uniqueUserId());
      const meId = uniqueUserId();
      send(outsider.ws, {
        type: "invite_to_room",
        roomCode: code,
        userId: meId,
      });
      await waitFor(outsider, isError("You are not in this room"), "refused");
      const me = await connect(server, meId);
      send(me.ws, { type: "join_room", roomCode: code });
      await waitFor(
        me,
        isError("Password is incorrect"),
        "the invite did not count",
      );
      for (const c of [host, outsider, me]) c.ws.close();
    });
  }),

  test("invite: unknown room or incomplete message → error", async () => {
    await withServer(async (server) => {
      const a = await connect(server, uniqueUserId());
      send(a.ws, { type: "invite_to_room", roomCode: "ZZZZZZ", userId: "x" });
      await waitFor(a, isError("Room not found"), "Room not found");
      send(a.ws, { type: "invite_to_room", roomCode: "ZZZZZZ" });
      await waitFor(
        a,
        isError("Invalid message format"),
        "Invalid message format",
      );
      a.ws.close();
    });
  }),

  // ---------------- Avatars ----------------

  test("avatar: in the room then in the game, null for a bot", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const before = a.messages.length;
      const gameId = await startGameWithBot(a);
      const room = a.messages
        .slice(before)
        .find((m) => m.type === "room_updated");
      assert(
        room.room.players[0].avatarUrl === `/avatars/${userId}.png`,
        `avatar in the room, got ${room.room.players[0].avatarUrl}`,
      );
      const state = [...a.messages]
        .reverse()
        .find((m) => m.type === "game_updated" && m.state.id === gameId).state;
      const me = state.players.find((p: any) => p.userId === userId);
      const bot = state.players.find((p: any) => p.userId.startsWith("bot_"));
      assert(me.avatarUrl === `/avatars/${userId}.png`, "avatar in the game");
      assert(bot.avatarUrl === null, "no avatar for a bot");
      a.ws.close();
    });
  }),

  // ---------------- Messages sent right on open ----------------

  test("ws: a message sent right on open is not lost", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      await connect(server, userId, { dead: true });

      // The message goes out right on open, even before connected
      const b = openClient(server, userId, {
        onOpen: (ws) =>
          send(ws, {
            type: "create_room",
            mode: GameMode.CLASSIC,
            maxPlayers: 2,
            name: "Sent early",
          }),
      });

      await waitFor(b, isType("connected"), "connected");
      const room = await waitFor(b, isType("room_updated"), "room_updated");
      assert(
        room.room.name === "Sent early",
        "The room must have been created",
      );
      b.ws.close();
    });
  }),

  test("ws: several messages sent early are handled in order", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      await connect(server, userId, { dead: true });

      const b = openClient(server, userId, {
        onOpen: (ws) => {
          send(ws, { type: "join_queue" });
          send(ws, { type: "leave_queue" });
        },
      });

      await waitFor(b, isType("queue_left"), "queue_left");
      const joined = b.messages.findIndex(isType("queue_joined"));
      const left = b.messages.findIndex(isType("queue_left"));
      assert(
        joined !== -1 && joined < left,
        "queue_joined must arrive before queue_left",
      );
      assert(
        !server.queueManager.has(userId),
        "The player must no longer be in the queue",
      );
      b.ws.close();
    });
  }),

  // ---------------- Refresh mid-game ----------------

  test("ws: refresh mid-game → the player gets their seat back", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId);
      const gameId = await startGameWithBot(a);

      a.ws.close();
      const b = await connect(server, userId);
      send(b.ws, { type: "join_game", gameId });
      await waitFor(b, isType("game_updated"), "game_updated after refresh");

      await sleep(GRACE_MS + 300);
      const game = server.gameManager.getGame(gameId);
      assert(game?.status === GameStatus.IN_PROGRESS, "The game must go on");
      const me = game!.players.find((p) => p.userId === userId)!;
      assert(!me.disconnected, "The player must not be marked disconnected");
      b.ws.close();
    });
  }),

  test("ws: refresh in a lobby → the player stays in the room", async () => {
    await withServer(async (server) => {
      const host = await connect(server, uniqueUserId());
      send(host.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 3,
        name: "Lobby",
      });
      const created = await waitFor(
        host,
        isType("room_updated"),
        "room_updated",
      );
      const roomCode = created.room.code;

      const userId = uniqueUserId();
      const a = await connect(server, userId, { dead: true });
      send(a.ws, { type: "join_room", roomCode });
      await waitFor(a, isType("room_updated"), "room_updated on A");

      // B joins right on open, while the old socket is being killed
      const b = openClient(server, userId, {
        onOpen: (ws) => send(ws, { type: "join_room", roomCode }),
      });
      await waitFor(b, isType("connected"), "connected");
      await waitClosed(a);
      await sleep(200);

      const room = server.roomManager.getRoom(roomCode);
      assert(room !== undefined, "The room must exist");
      assert(
        JSON.stringify(room).includes(userId),
        "The player must still be in the room",
      );
      host.ws.close();
      b.ws.close();
    });
  }),

  test("ws: dead socket mid-game → the new one takes the game back", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId, { dead: true });
      const gameId = await startGameWithBot(a);

      const b = await connect(server, userId);
      send(b.ws, { type: "join_game", gameId });
      await waitFor(b, isType("game_updated"), "game_updated");

      await sleep(GRACE_MS + 300);
      const game = server.gameManager.getGame(gameId);
      assert(game?.status === GameStatus.IN_PROGRESS, "The game must go on");
      const me = game!.players.find((p) => p.userId === userId)!;
      assert(!me.disconnected, "The player must not be marked disconnected");
      b.ws.close();
    });
  }),

  test("ws: join_game sent right on open after refresh → receives the state", async () => {
    await withServer(async (server) => {
      const userId = uniqueUserId();
      const a = await connect(server, userId, { dead: true });
      const gameId = await startGameWithBot(a);

      const b = openClient(server, userId, {
        onOpen: (ws) => send(ws, { type: "join_game", gameId }),
      });
      await waitFor(b, isType("game_updated"), "game_updated");
      b.ws.close();
    });
  }),
];

// ============================================================
// RUNNER
// ============================================================

async function run() {
  // Dynamic import: the env variables must be set before loading
  gameGateway = (await import("../src/gateway/game.gateway.js")).default;

  for (const t of tests) {
    try {
      await t.fn();
      console.log(`✅ ${t.name}`);
      passed++;
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      console.log(`❌ ${t.name}: ${msg}`);
      failed++;
    }
  }

  console.log(`\n=== ${passed} passed, ${failed} failed ===`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
