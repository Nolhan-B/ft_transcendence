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
const TURN_MS = 1500;
process.env.TURN_TIMEOUT_MS = String(TURN_MS);
process.env.RECONNECT_GRACE_MS = "5000";
// Bluff window of the tests (the game default is longer)
const BLUFF_MS = 5000;
process.env.BLUFF_TIMEOUT_MS = String(BLUFF_MS);
const JOIN_TIMEOUT_MS = 1000;
process.env.GAME_JOIN_TIMEOUT_MS = String(JOIN_TIMEOUT_MS);
const UNO_WINDOW_MS = 1500;
process.env.UNO_WINDOW_MS = String(UNO_WINDOW_MS);

let gameGateway: any;

let passed = 0;
let failed = 0;

const JWT_SECRET = "test-secret";

let userCounter = 0;
function uniqueUserId(prefix = "player"): string {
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

// ============================================================
// HELPERS
// ============================================================

async function buildServer() {
  const fastify = Fastify({ logger: false });
  const gameManager = new GameManager();
  const roomManager = new RoomManager();
  const sockets: WebSocket[] = [];
  // Games saved by endGame, to check the winner and the ranking
  const matches: any[] = [];

  fastify.register(cookie);
  fastify.register(jwt, { secret: JWT_SECRET });

  fastify.decorate("prisma", {
    match: {
      create: async ({ data }: any) => {
        matches.push(data);
        return {};
      },
    },
    user: {
      findUnique: async ({ where }: any) => ({
        id: where.id,
        username: `user_${where.id}`,
        elo: 1000,
      }),
      findMany: async ({ where }: any) =>
        where.id.in.map((id: string) => ({ id, elo: 1000 })),
      update: async () => ({}),
    },
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
  } as any);

  fastify.decorate("gameManager", gameManager);
  fastify.decorate("roomManager", roomManager);
  fastify.decorate("queueManager", new QueueManager());

  fastify.register(websocket);
  fastify.register(gameGateway);

  await fastify.listen({ port: 0, host: "127.0.0.1" });
  const address = fastify.server.address();
  const port = typeof address === "object" ? address!.port : 0;

  return { fastify, port, gameManager, roomManager, sockets, matches };
}

type Server = Awaited<ReturnType<typeof buildServer>>;

function connectWs(
  port: number,
  token: string,
): Promise<{ ws: WebSocket; firstMsg: any }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Cookie: `access_token=${token}` },
    });
    ws.once("message", (data) => {
      resolve({ ws, firstMsg: JSON.parse(data.toString()) });
    });
    ws.on("error", reject);
  });
}

async function connectUser(server: Server, userId: string): Promise<WebSocket> {
  const token = server.fastify.jwt.sign({ id: userId });
  const { ws, firstMsg } = await connectWs(server.port, token);
  assert(
    firstMsg.type === "connected",
    `Should receive connected, got ${JSON.stringify(firstMsg)}`,
  );
  server.sockets.push(ws);
  return ws;
}

function waitForMessage(
  ws: WebSocket,
  type: string,
  timeoutMs = 5000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.off("message", handler);
      reject(new Error(`Timeout waiting for "${type}"`));
    }, timeoutMs);
    const handler = (data: any) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === "error" && type !== "error") {
        clearTimeout(timeout);
        ws.off("message", handler);
        reject(new Error(`Server error: ${JSON.stringify(msg)}`));
        return;
      }
      if (msg.type === type) {
        clearTimeout(timeout);
        ws.off("message", handler);
        resolve(msg);
      }
    };
    ws.on("message", handler);
  });
}

function collect(ws: WebSocket, ms: number): Promise<any[]> {
  return new Promise((resolve) => {
    const messages: any[] = [];
    const handler = (data: any) => messages.push(JSON.parse(data.toString()));
    ws.on("message", handler);
    setTimeout(() => {
      ws.off("message", handler);
      resolve(messages);
    }, ms);
  });
}

function send(ws: WebSocket, msg: any) {
  ws.send(JSON.stringify(msg));
}

async function withServer(fn: (server: Server) => Promise<void>) {
  const server = await buildServer();
  try {
    await fn(server);
  } finally {
    for (const ws of server.sockets) ws.close();
    await sleep(50);
    await server.fastify.close();
  }
}

const SETTINGS = {
  stacking: "none",
  sevenZeroRule: false,
  jumpIn: false,
  bluffChallenge: true,
  unoCallout: true,
};

interface Human {
  id: string;
  ws: WebSocket;
}

// Game between 3 humans (A starts), with bluff and UNO on
async function setupGame(server: Server, nb = 3) {
  const players: Human[] = [];
  for (let i = 0; i < nb; i++) {
    const id = uniqueUserId(["alice", "bob", "charlie"][i]);
    players.push({ id, ws: await connectUser(server, id) });
  }
  const [a, ...others] = players;

  send(a.ws, {
    type: "create_room",
    mode: GameMode.CLASSIC,
    maxPlayers: nb,
    name: "actions",
  });
  const created = await waitForMessage(a.ws, "room_updated");
  const roomCode = created.room.code;

  send(a.ws, { type: "update_room", roomCode, settings: SETTINGS });
  await waitForMessage(a.ws, "room_updated");

  for (const p of others) {
    send(p.ws, { type: "join_room", roomCode });
    await waitForMessage(p.ws, "room_updated");
  }

  const started = players.map((p) => waitForMessage(p.ws, "game_started"));
  send(a.ws, { type: "start_game", roomCode });
  const gameId = (await Promise.all(started))[0].gameId;

  for (const p of players) {
    send(p.ws, { type: "join_game", gameId });
    await waitForMessage(p.ws, "game_updated");
  }

  const game = server.gameManager.getGame(gameId)!;
  assert(game.settings.bluffChallenge, "Bluff must be on");
  assert(game.players[0].userId === a.id, "A must start");
  return { players, gameId, game };
}

// A plays a +4: B becomes the victim (it is their turn)
async function setupBluff(server: Server) {
  const ctx = await setupGame(server);
  const [a] = ctx.players;
  ctx.game.topCard = { id: "top", color: "red", value: "5" };
  ctx.game.currentColor = "red";
  ctx.game.players[0].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "keep", color: "blue", value: "1" },
  ];
  // Everyone must have received the update before going on
  const updates = ctx.players.map((p) => waitForMessage(p.ws, "game_updated"));
  send(a.ws, {
    type: "play_card",
    gameId: ctx.gameId,
    cardId: "wd",
    chosenColor: "green",
  });
  await Promise.all(updates);
  assert(
    ctx.game.lastWildDraw4 !== undefined,
    "The +4 must be waiting for an answer",
  );
  assert(ctx.game.players[1].isCurrentTurn, "It must be B's turn, the victim");
  return ctx;
}

// A goes down to a single card without calling UNO: they can be caught
async function setupUno(server: Server) {
  const ctx = await setupGame(server);
  const [a] = ctx.players;
  ctx.game.topCard = { id: "top", color: "red", value: "5" };
  ctx.game.currentColor = "red";
  ctx.game.players[0].hand = [
    { id: "r3", color: "red", value: "3" },
    { id: "last", color: "blue", value: "1" },
  ];
  // Everyone must have received the update before going on
  const updates = ctx.players.map((p) => waitForMessage(p.ws, "game_updated"));
  send(a.ws, { type: "play_card", gameId: ctx.gameId, cardId: "r3" });
  await Promise.all(updates);
  assert(ctx.game.players[0].hand.length === 1, "A must have 1 card");
  return ctx;
}

async function waitUntil(cond: () => boolean, timeoutMs: number) {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeoutMs) return false;
    await sleep(50);
  }
  return true;
}

// Game between `nbHumans` humans (A starts) then a bot in the last seat
async function setupGameWithBot(server: Server, nbHumans: number) {
  const humans: Human[] = [];
  for (let i = 0; i < nbHumans; i++) {
    const id = uniqueUserId(["alice", "bob"][i]);
    humans.push({ id, ws: await connectUser(server, id) });
  }
  const [a, ...others] = humans;

  send(a.ws, {
    type: "create_room",
    mode: GameMode.CLASSIC,
    maxPlayers: nbHumans + 1,
    name: "bot-timer",
  });
  const roomCode = (await waitForMessage(a.ws, "room_updated")).room.code;
  send(a.ws, { type: "update_room", roomCode, settings: SETTINGS });
  await waitForMessage(a.ws, "room_updated");
  for (const p of others) {
    send(p.ws, { type: "join_room", roomCode });
    await waitForMessage(p.ws, "room_updated");
  }
  send(a.ws, { type: "add_bot", roomCode });
  await waitForMessage(a.ws, "room_updated");

  const started = humans.map((p) => waitForMessage(p.ws, "game_started"));
  send(a.ws, { type: "start_game", roomCode });
  const gameId = (await Promise.all(started))[0].gameId;
  for (const p of humans) {
    send(p.ws, { type: "join_game", gameId });
    await waitForMessage(p.ws, "game_updated");
  }

  const game = server.gameManager.getGame(gameId)!;
  const bot = game.players[nbHumans];
  assert(bot.userId.startsWith("bot_"), "The last seat must be a bot");
  // Deterministic bot hand: only the red 3 can be played on a red 5
  game.topCard = { id: "top", color: "red", value: "5" };
  game.currentColor = "red";
  bot.hand = [
    { id: "bot_r3", color: "red", value: "3" },
    { id: "bot_b1", color: "blue", value: "1" },
  ];
  return { humans, gameId, game, bot };
}

// ============================================================
// TESTS
// ============================================================

const tests = [
  // ---------------- challenge_bluff ----------------

  test("bluff: the victim can challenge", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupBluff(server);
      const [, b] = players;
      send(b.ws, { type: "challenge_bluff", gameId });
      const res = await waitForMessage(b.ws, "bluff_result");
      assert(res.challengerUserId === b.id, "The challenger must be B");
    });
  }),

  test("bluff: the player of the +4 cannot challenge", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupBluff(server);
      const [a] = players;
      send(a.ws, { type: "challenge_bluff", gameId });
      const err = await waitForMessage(a.ws, "error");
      assert(
        err.message === "Only the targeted player can respond to this card",
        `Unexpected message: ${err.message}`,
      );
      assert(game.lastWildDraw4 !== undefined, "The +4 must still be pending");
    });
  }),

  test("bluff: another player of the game cannot challenge", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupBluff(server);
      const c = players[2];
      const handsBefore = game.players.map((p) => p.hand.length).join();
      send(c.ws, { type: "challenge_bluff", gameId });
      const err = await waitForMessage(c.ws, "error");
      assert(
        err.message === "Only the targeted player can respond to this card",
        `Unexpected message: ${err.message}`,
      );
      assert(
        game.players.map((p) => p.hand.length).join() === handsBefore,
        "No hand must change",
      );
    });
  }),

  test("bluff: an outside user cannot challenge", async () => {
    await withServer(async (server) => {
      const { gameId, game } = await setupBluff(server);
      const outsider = await connectUser(server, uniqueUserId("outsider"));
      send(outsider, { type: "challenge_bluff", gameId });
      await waitForMessage(outsider, "error");
      assert(game.lastWildDraw4 !== undefined, "The +4 must still be pending");
    });
  }),

  test("bluff: a spectator cannot challenge", async () => {
    await withServer(async (server) => {
      const { gameId, game } = await setupBluff(server);
      const watcher = await connectUser(server, uniqueUserId("watcher"));
      send(watcher, { type: "spectate_game", gameId });
      await waitForMessage(watcher, "spectate_started");
      send(watcher, { type: "challenge_bluff", gameId });
      await waitForMessage(watcher, "error");
      assert(game.lastWildDraw4 !== undefined, "The +4 must still be pending");
    });
  }),

  // ---------------- accept_wild_draw4 ----------------

  test("bluff: the victim can accept and draws 4 cards", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupBluff(server);
      const [, b] = players;
      const before = game.players[1].hand.length;
      const update = waitForMessage(b.ws, "game_updated");
      send(b.ws, { type: "accept_wild_draw4", gameId });
      await update;
      assert(game.players[1].hand.length === before + 4, "B must draw 4 cards");
      assert(
        game.lastWildDraw4 === undefined,
        "The +4 must no longer be pending",
      );
    });
  }),

  test("bluff: the player of the +4 cannot accept in place of the victim", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupBluff(server);
      const [a] = players;
      const before = game.players.map((p) => p.hand.length).join();
      send(a.ws, { type: "accept_wild_draw4", gameId });
      await waitForMessage(a.ws, "error");
      assert(
        game.players.map((p) => p.hand.length).join() === before,
        "No hand must change",
      );
      assert(game.players[1].isCurrentTurn, "It must still be B's turn");
    });
  }),

  test("bluff: another player cannot accept in place of the victim", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupBluff(server);
      const c = players[2];
      send(c.ws, { type: "accept_wild_draw4", gameId });
      await waitForMessage(c.ws, "error");
      assert(game.lastWildDraw4 !== undefined, "The +4 must still be pending");
    });
  }),

  test("bluff: an outside user cannot accept", async () => {
    await withServer(async (server) => {
      const { gameId, game } = await setupBluff(server);
      const outsider = await connectUser(server, uniqueUserId("outsider"));
      send(outsider, { type: "accept_wild_draw4", gameId });
      await waitForMessage(outsider, "error");
      assert(game.lastWildDraw4 !== undefined, "The +4 must still be pending");
    });
  }),

  // ---------------- catch_uno ----------------

  test("uno: another player can catch a miss, the target draws 2", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a, b] = players;
      const caught = waitForMessage(b.ws, "uno_caught");
      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      const msg = await caught;
      assert(
        msg.targetUserId === a.id && msg.catcherUserId === b.id,
        "wrong uno_caught",
      );
      assert(
        game.players[0].hand.length === 3,
        `A must have 3 cards, has ${game.players[0].hand.length}`,
      );
    });
  }),

  test("uno: you cannot catch yourself", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a] = players;
      send(a.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      const err = await waitForMessage(a.ws, "error");
      assert(
        err.message === "You cannot catch yourself",
        `Unexpected message: ${err.message}`,
      );
      assert(game.players[0].hand.length === 1, "A must not draw");
    });
  }),

  test("uno: an outside user cannot catch", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a] = players;
      const outsider = await connectUser(server, uniqueUserId("outsider"));
      send(outsider, { type: "catch_uno", gameId, targetUserId: a.id });
      const err = await waitForMessage(outsider, "error");
      assert(
        err.message === "You are not part of this game",
        `Unexpected message: ${err.message}`,
      );
      assert(game.players[0].hand.length === 1, "A must not draw");
    });
  }),

  test("uno: a spectator cannot catch", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a] = players;
      const watcher = await connectUser(server, uniqueUserId("watcher"));
      send(watcher, { type: "spectate_game", gameId });
      await waitForMessage(watcher, "spectate_started");
      send(watcher, { type: "catch_uno", gameId, targetUserId: a.id });
      await waitForMessage(watcher, "error");
      assert(game.players[0].hand.length === 1, "A must not draw");
    });
  }),

  test("uno: a target that is not in the game is refused", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [, b] = players;
      send(b.ws, {
        type: "catch_uno",
        gameId,
        targetUserId: "someone-else",
      });
      const err = await waitForMessage(b.ws, "error");
      assert(
        err.message === "Target is not part of this game",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("uno: a refused request does not cancel the target's miss", async () => {
    // Before the fix, a wrong gameId deleted the UNO timer and "saved" the target
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a, b] = players;

      send(b.ws, {
        type: "catch_uno",
        gameId: "wrong-id",
        targetUserId: a.id,
      });
      await waitForMessage(b.ws, "error");

      // The real catch must still work
      const caught = waitForMessage(b.ws, "uno_caught");
      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      await caught;
      assert(game.players[0].hand.length === 3, "A must still be penalized");
    });
  }),

  test("uno: you cannot catch a player who did not forget", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server);
      const [a, b] = players;
      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      const err = await waitForMessage(b.ws, "error");
      assert(
        err.message === "Player already called UNO or not in UNO state",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("uno: you cannot catch the same miss twice", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a, b, c] = players;
      const caught = waitForMessage(b.ws, "uno_caught");
      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      await caught;

      send(c.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      await waitForMessage(c.ws, "error");
      assert(
        game.players[0].hand.length === 3,
        "A must be penalized only once",
      );
    });
  }),

  // ---------------- Reconnection and turn timer ----------------

  test("timer: a reconnection does not reset the turn timer", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupGame(server, 2);
      const [a] = players;
      assert(game.players[0].isCurrentTurn, "It must be A's turn");
      const start = Date.now();

      // A refreshes their page in the middle of their turn
      await sleep(TURN_MS / 2);
      a.ws.close();
      await sleep(100);
      const ws2 = await connectUser(server, a.id);
      send(ws2, { type: "join_game", gameId });
      await waitForMessage(ws2, "game_updated");

      // The original timer must expire at the planned time: A draws automatically
      // and the turn goes to B. If the reconnection had restarted the timer,
      // it would still be A's turn at that point.
      const elapsed = Date.now() - start;
      await sleep(TURN_MS - elapsed + 300);
      assert(
        game.players[1].isCurrentTurn,
        "The original timer must have expired: it must be B's turn",
      );
    });
  }),

  test("timer: without reconnection, the AFK player loses their turn after the delay", async () => {
    // Control test: checks that the timer works in this setup
    await withServer(async (server) => {
      const { game } = await setupGame(server, 2);
      assert(game.players[0].isCurrentTurn, "It must be A's turn");
      await sleep(TURN_MS + 300);
      assert(game.players[1].isCurrentTurn, "The turn must have gone to B");
    });
  }),

  test("timer: the game goes on normally after a reconnection", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupGame(server, 2);
      const [a] = players;
      a.ws.close();
      await sleep(100);
      const ws2 = await connectUser(server, a.id);
      send(ws2, { type: "join_game", gameId });
      await waitForMessage(ws2, "game_updated");

      const update = waitForMessage(ws2, "game_updated");
      send(ws2, { type: "draw_card", gameId });
      await update;
      assert(game.status === GameStatus.IN_PROGRESS, "The game must go on");
      assert(game.players[1].isCurrentTurn, "After A's draw, it is B's turn");

      const msgs = await collect(ws2, 100);
      assert(!msgs.some((m) => m.type === "error"), "No error must arrive");
    });
  }),

  // ---------------- call_uno ----------------

  test("uno: calling UNO tells all the players", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a, b, c] = players;
      const forB = waitForMessage(b.ws, "uno_called");
      const forC = waitForMessage(c.ws, "uno_called");
      send(a.ws, { type: "call_uno", gameId });
      const [mB, mC] = await Promise.all([forB, forC]);
      assert(
        mB.userId === a.id && mC.userId === a.id,
        "The call must be about A",
      );
    });
  }),

  test("uno: the player who calls UNO also receives the call", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a] = players;
      const forA = waitForMessage(a.ws, "uno_called");
      send(a.ws, { type: "call_uno", gameId });
      const msg = await forA;
      assert(msg.userId === a.id, "The call must be about A");
    });
  }),

  test("uno: a spectator receives the call", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a] = players;
      const watcher = await connectUser(server, uniqueUserId("watcher"));
      send(watcher, { type: "spectate_game", gameId });
      await waitForMessage(watcher, "spectate_started");

      const announced = waitForMessage(watcher, "uno_called");
      send(a.ws, { type: "call_uno", gameId });
      const msg = await announced;
      assert(msg.userId === a.id, "The spectator must see A's UNO");
    });
  }),

  test("uno: after calling UNO, you can no longer be caught", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a, b] = players;
      const announced = waitForMessage(b.ws, "uno_called");
      send(a.ws, { type: "call_uno", gameId });
      await announced;

      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      const err = await waitForMessage(b.ws, "error");
      assert(
        err.message === "Player already called UNO or not in UNO state",
        `Unexpected message: ${err.message}`,
      );
      assert(game.players[0].hand.length === 1, "A must not draw");
    });
  }),

  test("uno: calling UNO outside the UNO window → error, nothing is announced", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server);
      const [a, b] = players;
      const msgsB = collect(b.ws, 400);
      send(a.ws, { type: "call_uno", gameId });
      const err = await waitForMessage(a.ws, "error");
      assert(
        err.message === "Nothing to call",
        `Unexpected message: ${err.message}`,
      );
      assert(
        !(await msgsB).some((m) => m.type === "uno_called"),
        "A fake UNO must not be announced",
      );
    });
  }),

  test("uno: calling UNO twice → the second one is refused", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a, b] = players;
      const announced = waitForMessage(b.ws, "uno_called");
      send(a.ws, { type: "call_uno", gameId });
      await announced;

      const msgsB = collect(b.ws, 400);
      send(a.ws, { type: "call_uno", gameId });
      const err = await waitForMessage(a.ws, "error");
      assert(
        err.message === "Nothing to call",
        `Unexpected message: ${err.message}`,
      );
      assert(
        !(await msgsB).some((m) => m.type === "uno_called"),
        "The second UNO must not be announced",
      );
    });
  }),

  test("uno: another player cannot call UNO in place of the target", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a, b] = players;
      // B is not in the UNO window: their call is refused…
      send(b.ws, { type: "call_uno", gameId });
      await waitForMessage(b.ws, "error");
      // …and A can still be caught
      const caught = waitForMessage(b.ws, "uno_caught");
      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      await caught;
      assert(game.players[0].hand.length === 3, "A must be penalized");
    });
  }),

  test("uno: an outside user cannot call UNO", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupUno(server);
      const outsider = await connectUser(server, uniqueUserId("outsider"));
      send(outsider, { type: "call_uno", gameId });
      const err = await waitForMessage(outsider, "error");
      assert(
        err.message === "You are not part of this game",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("uno: call_uno for a game that does not exist → error", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId("player"));
      send(ws, { type: "call_uno", gameId: "game-that-does-not-exist" });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Game not found",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("uno: call_uno without a gameId → message refused", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId("player"));
      send(ws, { type: "call_uno" });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Invalid message format",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  // ---------------- Server timers → bot turn ----------------

  test("bot: after a human's AFK timeout, the next bot plays", async () => {
    await withServer(async (server) => {
      const { game, bot } = await setupGameWithBot(server, 1);
      assert(game.players[0].isCurrentTurn, "It must be A's turn");

      // A does not play: the timer makes them draw and hands the turn to the bot
      await sleep(TURN_MS + 100);
      const played = await waitUntil(
        () => !bot.hand.some((c) => c.id === "bot_r3"),
        2500,
      );
      assert(played, "The bot must have played its red 3");
      assert(!bot.disconnected, "The bot must not be counted AFK");
      assert(game.players[0].isCurrentTurn, "The turn must come back to A");
    });
  }),

  test("bot: after the bluff timer expires, the next bot plays", async () => {
    await withServer(async (server) => {
      const { humans, gameId, game, bot } = await setupGameWithBot(server, 2);
      const [a] = humans;
      const b = game.players[1];
      game.players[0].hand = [
        { id: "wd", color: "wild", value: "wild_draw4" },
        { id: "keep", color: "blue", value: "1" },
      ];
      send(a.ws, {
        type: "play_card",
        gameId,
        cardId: "wd",
        chosenColor: "red",
      });
      await waitForMessage(a.ws, "game_updated");
      assert(b.isCurrentTurn, "B is the victim of the +4");
      const bHand = b.hand.length;

      // B does not answer: after the bluff delay they draw 4, then it is the bot's turn
      const played = await waitUntil(
        () => !bot.hand.some((c) => c.id === "bot_r3"),
        BLUFF_MS + 2500,
      );
      assert(b.hand.length >= bHand + 4, "B must have drawn the 4 cards");
      assert(played, "The bot must have played after the bluff timer");
      assert(!b.disconnected, "B must not be counted AFK during the bluff");
    });
  }),

  test("bot: a human who plays right before the end of their timer does not block the bot", async () => {
    await withServer(async (server) => {
      const { humans, gameId, game, bot } = await setupGameWithBot(server, 1);
      const [a] = humans;
      game.players[0].hand = [
        { id: "r9", color: "red", value: "9" },
        { id: "keep", color: "blue", value: "2" },
      ];
      const botHand = bot.hand.length;

      // A plays 200 ms before their timer expires: it is the bot's turn
      await sleep(TURN_MS - 200);
      send(a.ws, { type: "play_card", gameId, cardId: "r9" });
      await waitForMessage(a.ws, "game_updated");

      const played = await waitUntil(
        () => !bot.hand.some((c) => c.id === "bot_r3"),
        2500,
      );
      assert(played, "The bot must have played its red 3");
      assert(
        bot.hand.length === botHand - 1,
        `The bot must have played, not drawn (hand ${botHand} -> ${bot.hand.length})`,
      );
      assert(!bot.disconnected, "The bot must not be counted AFK");
    });
  }),

  // ---------------- Room game never joined ----------------

  test("room: a game started but never joined is deleted", async () => {
    await withServer(async (server) => {
      const a = { id: uniqueUserId("alice") } as Human;
      const b = { id: uniqueUserId("bob") } as Human;
      a.ws = await connectUser(server, a.id);
      b.ws = await connectUser(server, b.id);

      send(a.ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 2,
        name: "ghost",
      });
      const roomCode = (await waitForMessage(a.ws, "room_updated")).room.code;
      send(b.ws, { type: "join_room", roomCode });
      await waitForMessage(b.ws, "room_updated");
      const started = waitForMessage(a.ws, "game_started");
      send(a.ws, { type: "start_game", roomCode });
      const { gameId } = await started;

      // Nobody sends join_game (tabs closed, browsing elsewhere...)
      await sleep(JOIN_TIMEOUT_MS + 300);
      assert(
        server.gameManager.getGame(gameId) === undefined,
        "The ghost game must be deleted",
      );

      // The players are no longer blocked: they can start a ranked game
      send(a.ws, { type: "join_queue" });
      await waitForMessage(a.ws, "queue_joined");
    });
  }),

  test("room: a game joined then left (refresh) is not deleted", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server, 2);
      for (const p of players) p.ws.close();

      // Empty room but players within the reconnection delay: the game stays
      await sleep(JOIN_TIMEOUT_MS + 300);
      assert(
        server.gameManager.getGame(gameId) !== undefined,
        "The game must wait for the players to reconnect",
      );
    });
  }),

  // ---------------- Ranked game ended by forfeit ----------------

  test("ranked: after forfeits, the winner stays the one who finished first", async () => {
    await withServer(async (server) => {
      const ids = ["alice", "bob", "charlie"].map((n) => uniqueUserId(n));
      const createdAt = Date.now();
      const gameId = server.gameManager.createGame(
        ids.map((id) => ({ id, username: id })),
        GameMode.RANKED,
      )!;
      const game = server.gameManager.getGame(gameId)!;
      const [a, b, c] = await Promise.all(
        ids.map((id) => connectUser(server, id)),
      );
      for (const ws of [a, b, c]) {
        send(ws, { type: "join_game", gameId });
        await waitForMessage(ws, "game_updated");
      }

      // A plays their last card: ranked 1st, the game goes on between B and C
      game.topCard = { id: "top", color: "red", value: "5" };
      game.currentColor = "red";
      game.players[0].hand = [{ id: "last", color: "red", value: "3" }];
      send(a, { type: "play_card", gameId, cardId: "last" });
      await waitForMessage(c, "game_updated");
      assert(game.ranking[0] === ids[0], "A must be ranked first");
      assert(game.status === GameStatus.IN_PROGRESS, "The game goes on");

      // B leaves: after the reconnection delay, C is left alone
      const ended = waitForMessage(c, "game_ended", 8000);
      const elo = waitForMessage(c, "elo_updated", 8000);
      b.close();
      const endMsg = await ended;
      const eloMsg = await elo;

      assert(endMsg.winnerId === ids[0], "The announced winner must be A");
      const match = server.matches[0];
      assert(match?.winnerId === ids[0], "The saved winner must be A");
      // The saved duration covers the whole game, from its creation to its end
      assert(
        Math.abs(match.startedAt.getTime() - createdAt) < 500,
        "startedAt must be the game creation time",
      );
      assert(
        match.endedAt.getTime() - match.startedAt.getTime() >= 1000,
        "The saved duration must not be zero",
      );
      assert(
        match.ranking[0] === ids[0] && match.ranking[1] === ids[2],
        `Expected ranking A then C, got ${JSON.stringify(match.ranking)}`,
      );
      const gain = (id: string) => {
        const ch = eloMsg.changes.find((x: any) => x.userId === id);
        return ch.newElo - ch.oldElo;
      };
      assert(gain(ids[0]) > gain(ids[2]), "A must gain more ELO than C");
      assert(gain(ids[2]) > gain(ids[1]), "C must gain more ELO than B");
    });
  }),
  // ---------------- lastActions ----------------

  test("actions: the drawn card is only visible to the player who draws", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server, 2);
      const [a, b] = players;
      const forA = waitForMessage(a.ws, "game_updated");
      const forB = waitForMessage(b.ws, "game_updated");
      send(a.ws, { type: "draw_card", gameId });
      const [mA, mB] = await Promise.all([forA, forB]);

      const drawnA = mA.state.lastActions[0];
      const drawnB = mB.state.lastActions[0];
      assert(drawnA.type === "cards_drawn", "A receives the draw action");
      assert(drawnA.cards?.length === 1, "A sees the drawn card");
      assert(drawnB.count === 1, "B knows that A drew 1 card");
      assert(drawnB.cards === undefined, "B does not see A's card");
      assert(drawnA.seq === drawnB.seq, "same action, same seq");
    });
  }),

  test("actions: call_uno broadcasts the state with uno_called", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a, , c] = players;
      const forC = waitForMessage(c.ws, "game_updated");
      send(a.ws, { type: "call_uno", gameId });
      const m = await forC;
      const [called] = m.state.lastActions;
      assert(
        called.type === "uno_called" && called.userId === a.id,
        `uno_called expected, got ${JSON.stringify(m.state.lastActions)}`,
      );
    });
  }),

  test("actions: catch_uno records the catch then the penalty", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a, b, c] = players;
      const forC = waitForMessage(c.ws, "game_updated");
      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      const m = await forC;
      const [caught, penalty] = m.state.lastActions;
      assert(
        caught.type === "uno_caught" &&
          caught.userId === b.id &&
          caught.targetUserId === a.id,
        "B caught A",
      );
      assert(
        penalty.type === "cards_drawn" &&
          penalty.userId === a.id &&
          penalty.count === 2 &&
          penalty.reason === "uno_penalty",
        "A draws 2 penalty cards",
      );
    });
  }),

  test("actions: the draw forced by the timer is marked auto", async () => {
    await withServer(async (server) => {
      const { players, game } = await setupGame(server, 2);
      const [a, b] = players;
      const forB = waitForMessage(b.ws, "game_updated", TURN_MS + 2000);
      const m = await forB;
      const [afk] = m.state.lastActions;
      assert(
        afk.type === "cards_drawn" &&
          afk.userId === a.id &&
          afk.reason === "afk" &&
          afk.auto === true,
        `AFK draw expected, got ${JSON.stringify(m.state.lastActions)}`,
      );
      assert(game.players[1].isCurrentTurn, "the turn goes to B");
    });
  }),

  test("actions: on reconnection, lastActions comes back with the same seq", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server, 2);
      const [a, b] = players;
      const forB = waitForMessage(b.ws, "game_updated");
      send(a.ws, { type: "draw_card", gameId });
      const before = (await forB).state.lastActions;

      b.ws.close();
      await sleep(100);
      const ws2 = await connectUser(server, b.id);
      send(ws2, { type: "join_game", gameId });
      const after = (await waitForMessage(ws2, "game_updated")).state
        .lastActions;

      assert(
        after.length === before.length &&
          after.every((x: any, i: number) => x.seq === before[i].seq),
        "the client can ignore the actions already shown",
      );
    });
  }),
  test("actions: a challenged +4 records the challenge then the penalty", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupBluff(server);
      const [a, b, c] = players;
      const forC = waitForMessage(c.ws, "game_updated");
      send(b.ws, { type: "challenge_bluff", gameId });
      const m = await forC;
      const [challenge, penalty] = m.state.lastActions;
      assert(
        challenge.type === "bluff_challenged" &&
          challenge.userId === b.id &&
          challenge.targetUserId === a.id,
        "B challenges A's +4",
      );
      const loser = challenge.wasBluff ? a.id : b.id;
      assert(
        penalty.type === "cards_drawn" &&
          penalty.userId === loser &&
          penalty.reason === "bluff_penalty" &&
          penalty.count === (challenge.wasBluff ? 4 : 6),
        "the loser of the challenge draws the penalty",
      );
    });
  }),

  test("actions: a player removed for AFK is recorded as player_kicked", async () => {
    await withServer(async (server) => {
      const { players, game } = await setupGame(server, 3);
      const [a, , c] = players;
      const left = waitForMessage(c.ws, "player_left", TURN_MS * 5);
      // A, B and C do not play: on A's 2nd timeout, A is removed
      const kicked = await new Promise<any>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("No player_kicked")),
          TURN_MS * 5,
        );
        c.ws.on("message", (data) => {
          const msg = JSON.parse(data.toString());
          const k = msg.state?.lastActions?.find(
            (x: any) => x.type === "player_kicked",
          );
          if (k) {
            clearTimeout(timeout);
            resolve(k);
          }
        });
      });
      assert(kicked.userId === a.id, "A is removed");
      assert(kicked.reason === "afk" && kicked.auto === true, "afk reason");
      assert(game.players[0].disconnected, "A is taken out of the game");
      const leftMsg = await left;
      assert(
        leftMsg.userId === a.id && leftMsg.reason === "afk",
        `player_left afk expected, got ${JSON.stringify(leftMsg)}`,
      );
    });
  }),
  // ---------------- turnTimeLeftMs ----------------

  test("timer: the new state holds the next player's full timer", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server, 2);
      const [a, b] = players;
      // A starts their timer: if it were sent again, B would get ~TURN_MS - 500
      await sleep(500);
      const forB = waitForMessage(b.ws, "game_updated");
      send(a.ws, { type: "draw_card", gameId });
      const left = (await forB).state.turnTimeLeftMs;
      assert(
        typeof left === "number" && left > TURN_MS - 200 && left <= TURN_MS,
        `full timer expected (~${TURN_MS}), got ${left}`,
      );
    });
  }),

  test("timer: the state gives the full turn duration (TURN_TIMEOUT_MS)", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server, 2);
      const [a, b] = players;
      const forB = waitForMessage(b.ws, "game_updated");
      send(a.ws, { type: "draw_card", gameId });
      const state = (await forB).state;
      assert(
        state.turnDurationMs === TURN_MS,
        `duration ${TURN_MS} expected, got ${state.turnDurationMs}`,
      );
      assert(
        state.turnTimeLeftMs <= state.turnDurationMs,
        "the time left does not go over the duration",
      );
    });
  }),

  test("timer: on reconnection, the time left is that of the running timer", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server, 2);
      const [a] = players;
      await sleep(600);
      a.ws.close();
      await sleep(100);
      const ws2 = await connectUser(server, a.id);
      send(ws2, { type: "join_game", gameId });
      const left = (await waitForMessage(ws2, "game_updated")).state
        .turnTimeLeftMs;
      assert(
        typeof left === "number" && left < TURN_MS - 500 && left > 0,
        `the timer must not start again from zero, got ${left}`,
      );
    });
  }),

  test("timer: a catch_uno does not reset the timer", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a, b, c] = players;
      await sleep(500);
      const forC = waitForMessage(c.ws, "game_updated");
      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      const left = (await forC).state.turnTimeLeftMs;
      assert(
        typeof left === "number" && left < TURN_MS - 400,
        `B's timer keeps going, got ${left}`,
      );
    });
  }),

  test("timer: no timer sent during a bot's turn", async () => {
    await withServer(async (server) => {
      const { humans, gameId, game } = await setupGameWithBot(server, 1);
      const [a] = humans;
      game.players[0].hand = [
        { id: "r9", color: "red", value: "9" },
        { id: "keep", color: "blue", value: "2" },
      ];
      const forA = waitForMessage(a.ws, "game_updated");
      send(a.ws, { type: "play_card", gameId, cardId: "r9" });
      const state = (await forA).state;
      assert(
        state.players[1].isCurrentTurn,
        "it is the bot's turn after A's move",
      );
      assert(
        state.turnTimeLeftMs === null,
        `null expected, got ${state.turnTimeLeftMs}`,
      );
    });
  }),

  test("timer: a spectator receives the time left", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupGame(server, 2);
      const watcher = await connectUser(server, uniqueUserId("watcher"));
      send(watcher, { type: "spectate_game", gameId });
      const left = (await waitForMessage(watcher, "spectate_started")).state
        .turnTimeLeftMs;
      assert(
        typeof left === "number" && left > 0 && left <= TURN_MS,
        `time left expected, got ${left}`,
      );
    });
  }),
  // ---------------- pendingWildDraw4 ----------------

  test("bluff: the state shows the pending +4, without revealing the bluff", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupGame(server);
      const [a, b, c] = players;
      game.topCard = { id: "top", color: "red", value: "5" };
      game.currentColor = "red";
      game.players[0].hand = [
        { id: "wd", color: "wild", value: "wild_draw4" },
        { id: "r1", color: "red", value: "1" }, // A bluffs: they have red
      ];
      const rawForB = new Promise<string>((resolve) =>
        b.ws.once("message", (data) => resolve(data.toString())),
      );
      const forC = waitForMessage(c.ws, "game_updated");
      send(a.ws, {
        type: "play_card",
        gameId,
        cardId: "wd",
        chosenColor: "green",
      });
      const raw = await rawForB;
      const state = (await forC).state;

      const pending = state.pendingWildDraw4;
      assert(pending !== null, "the +4 must be pending");
      assert(pending.playerId === a.id, "played by A");
      assert(pending.targetId === b.id, "B must answer");
      assert(
        pending.timeLeftMs > 0 && pending.timeLeftMs <= BLUFF_MS,
        `answer delay expected, got ${pending.timeLeftMs}`,
      );
      assert(
        state.turnTimeLeftMs === null,
        "no turn timer during the pending +4",
      );
      assert(
        !raw.includes("hadMatchingColor"),
        "the bluff info must never be sent",
      );
    });
  }),

  test("bluff: pendingWildDraw4 goes back to null after the answer", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupBluff(server);
      const [, b, c] = players;
      const forC = waitForMessage(c.ws, "game_updated");
      send(b.ws, { type: "accept_wild_draw4", gameId });
      const state = (await forC).state;
      assert(state.pendingWildDraw4 === null, "no more pending +4");
      assert(
        typeof state.turnTimeLeftMs === "number",
        "the turn timer comes back",
      );
    });
  }),

  test("bluff: on reconnection, the answer delay keeps going", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupBluff(server);
      const [, b] = players;
      await sleep(700);
      b.ws.close();
      await sleep(100);
      const ws2 = await connectUser(server, b.id);
      send(ws2, { type: "join_game", gameId });
      const pending = (await waitForMessage(ws2, "game_updated")).state
        .pendingWildDraw4;
      assert(pending?.targetId === b.id, "B must still answer");
      assert(
        pending.timeLeftMs < BLUFF_MS - 600,
        `the delay must not start again from zero, got ${pending.timeLeftMs}`,
      );
    });
  }),
  // ---------------- unoVulnerable ----------------

  test("uno: the state lists the player who can be caught", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupGame(server);
      const [a, , c] = players;
      game.topCard = { id: "top", color: "red", value: "5" };
      game.currentColor = "red";
      game.players[0].hand = [
        { id: "r3", color: "red", value: "3" },
        { id: "last", color: "blue", value: "1" },
      ];
      const forC = waitForMessage(c.ws, "game_updated");
      send(a.ws, { type: "play_card", gameId, cardId: "r3" });
      const state = (await forC).state;
      assert(
        state.unoVulnerable.length === 1 && state.unoVulnerable[0] === a.id,
        `A must be catchable, got ${JSON.stringify(state.unoVulnerable)}`,
      );
    });
  }),

  test("uno: calling UNO removes the player from unoVulnerable", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a, , c] = players;
      const forC = waitForMessage(c.ws, "game_updated");
      send(a.ws, { type: "call_uno", gameId });
      const state = (await forC).state;
      assert(state.unoVulnerable.length === 0, "A is no longer catchable");
    });
  }),

  test("uno: at the end of the window, the state is broadcast without the player", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupUno(server);
      const [a, b, c] = players;
      // B draws at 1 s: C's AFK timer only fires at ~2.5 s. In between,
      // only the closing of the UNO window (1.5 s) broadcasts a state
      await sleep(1000);
      const drawn = waitForMessage(c.ws, "game_updated");
      send(b.ws, { type: "draw_card", gameId });
      const afterDraw = (await drawn).state;
      assert(
        afterDraw.unoVulnerable.includes(a.id),
        "the window is still open after B's draw",
      );

      const closed = await new Promise<any>((resolve, reject) => {
        const timeout = setTimeout(
          () =>
            reject(new Error("No state broadcast at the end of the window")),
          900,
        );
        c.ws.on("message", (data) => {
          const msg = JSON.parse(data.toString());
          if (
            msg.type === "game_updated" &&
            !msg.state.unoVulnerable.includes(a.id)
          ) {
            clearTimeout(timeout);
            resolve(msg.state);
          }
        });
      });
      const handA = closed.players.find((p: any) => p.userId === a.id).hand;
      assert(handA.length === 1, "A still has 1 card, only the window closed");
    });
  }),

  test("uno: a player who drew since then is no longer catchable", async () => {
    await withServer(async (server) => {
      const { players, gameId, game } = await setupUno(server);
      const [a, b] = players;
      // A goes back to 2 cards (draw, penalty...) during the window
      game.players[0].hand.push({ id: "extra", color: "green", value: "2" });
      send(b.ws, { type: "catch_uno", gameId, targetUserId: a.id });
      const err = await waitForMessage(b.ws, "error");
      assert(
        err.message === "Player already called UNO or not in UNO state",
        `Unexpected message: ${err.message}`,
      );
      assert(game.players[0].hand.length === 2, "A does not draw a penalty");
    });
  }),
  // ---------------- Broadcast on removal and at game end ----------------

  test("end: a forfeit outside one's turn is broadcast right away", async () => {
    await withServer(async (server) => {
      const { players } = await setupGame(server, 3);
      const [, b, c] = players;
      // B leaves during A's turn and does not come back (delay: 5 s)
      b.ws.close();
      const kicked = await new Promise<any>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("B never shows up as removed")),
          8000,
        );
        c.ws.on("message", (data) => {
          const msg = JSON.parse(data.toString());
          const pb = msg.state?.players.find((p: any) => p.userId === b.id);
          if (msg.type === "game_updated" && pb?.disconnected) {
            clearTimeout(timeout);
            resolve(msg.state);
          }
        });
      });
      assert(
        !kicked.players.find((p: any) => p.userId === b.id).isCurrentTurn,
        "the test is about a forfeit outside one's turn",
      );
      // Broadcast by the removal itself, not by the next move
      assert(
        kicked.lastActions.length === 1 &&
          kicked.lastActions[0].type === "player_kicked" &&
          kicked.lastActions[0].reason === "abandoned",
        `only the expected removal, got ${JSON.stringify(kicked.lastActions)}`,
      );
    });
  }),

  test("end: after a forfeit, the final state arrives before game_ended with the ranking", async () => {
    await withServer(async (server) => {
      const ids = ["alice", "bob", "charlie"].map((n) => uniqueUserId(n));
      const gameId = server.gameManager.createGame(
        ids.map((id) => ({ id, username: id })),
        GameMode.RANKED,
      )!;
      const game = server.gameManager.getGame(gameId)!;
      const [a, b, c] = await Promise.all(
        ids.map((id) => connectUser(server, id)),
      );
      for (const ws of [a, b, c]) {
        send(ws, { type: "join_game", gameId });
        await waitForMessage(ws, "game_updated");
      }
      game.topCard = { id: "top", color: "red", value: "5" };
      game.currentColor = "red";
      game.players[0].hand = [{ id: "last", color: "red", value: "3" }];
      send(a, { type: "play_card", gameId, cardId: "last" });
      await waitForMessage(c, "game_updated");

      // B leaves: C is left alone, the game ends without a move played
      const received: any[] = [];
      c.on("message", (data) => received.push(JSON.parse(data.toString())));
      const ended = waitForMessage(c, "game_ended", 8000);
      b.close();
      const endMsg = await ended;

      const finalIndex = received.findIndex(
        (m) => m.type === "game_updated" && m.state.status === "finished",
      );
      const endIndex = received.findIndex((m) => m.type === "game_ended");
      assert(finalIndex !== -1, "the final state must be broadcast");
      assert(
        finalIndex < endIndex,
        "the final state arrives before game_ended",
      );
      const finalState = received[finalIndex].state;
      assert(
        finalState.ranking.join() === [ids[0], ids[2]].join(),
        `final ranking A then C, got ${JSON.stringify(finalState.ranking)}`,
      );
      assert(finalState.winnerId === ids[0], "winner A in the final state");
      assert(
        finalState.lastActions.some(
          (x: any) => x.type === "player_finished" && x.userId === ids[2],
        ),
        "C is recorded as ranked",
      );
      assert(
        endMsg.ranking.join() === [ids[0], ids[2]].join(),
        "game_ended holds the ranking",
      );
    });
  }),
  // ---------------- reconnecting / player_left ----------------

  test("reconnection: a disconnection puts the player in reconnecting, coming back takes them out", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await setupGame(server, 3);
      const [, b, c] = players;

      const left = waitForMessage(c.ws, "player_left");
      const cut = waitForMessage(c.ws, "game_updated");
      b.ws.close();
      const leftMsg = await left;
      assert(
        leftMsg.userId === b.id && leftMsg.reason === "disconnected",
        `player_left disconnected expected, got ${JSON.stringify(leftMsg)}`,
      );
      const during = (await cut).state;
      assert(
        during.reconnecting.length === 1 && during.reconnecting[0] === b.id,
        `B must be reconnecting, got ${JSON.stringify(during.reconnecting)}`,
      );
      assert(
        !during.players.find((p: any) => p.userId === b.id).disconnected,
        "B is not removed yet",
      );

      const back = waitForMessage(c.ws, "game_updated");
      const ws2 = await connectUser(server, b.id);
      send(ws2, { type: "join_game", gameId });
      await waitForMessage(ws2, "game_updated");
      const after = (await back).state;
      assert(after.reconnecting.length === 0, "B is no longer reconnecting");
    });
  }),

  test("reconnection: without coming back, player_left goes to abandoned", async () => {
    await withServer(async (server) => {
      const { players } = await setupGame(server, 3);
      const [, b, c] = players;
      const abandoned = new Promise<any>((resolve, reject) => {
        const timeout = setTimeout(
          () => reject(new Error("No player_left abandoned")),
          8000,
        );
        c.ws.on("message", (data) => {
          const msg = JSON.parse(data.toString());
          if (msg.type === "player_left" && msg.reason === "abandoned") {
            clearTimeout(timeout);
            resolve(msg);
          }
        });
      });
      const kickedState = new Promise<any>((resolve) => {
        c.ws.on("message", (data) => {
          const msg = JSON.parse(data.toString());
          const pb = msg.state?.players.find((p: any) => p.userId === b.id);
          if (msg.type === "game_updated" && pb?.disconnected)
            resolve(msg.state);
        });
      });
      b.ws.close();
      const msg = await abandoned;
      assert(msg.userId === b.id, "B forfeited");
      const state = await kickedState;
      assert(
        !state.reconnecting.includes(b.id),
        "a removed player is no longer reconnecting",
      );
    });
  }),
];

// ============================================================
// RUNNER
// ============================================================

process.on("unhandledRejection", (reason) => {
  const msg = reason instanceof Error ? reason.message : String(reason);
  console.log(`  ⚠️  unhandled rejected promise: ${msg}`);
});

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
