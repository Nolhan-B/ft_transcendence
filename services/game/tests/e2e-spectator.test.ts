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

// Short grace delay: must be set BEFORE loading the gateway
const GRACE_MS = 500;
process.env.RECONNECT_GRACE_MS = String(GRACE_MS);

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
  const queueManager = new QueueManager();
  const sockets: WebSocket[] = [];

  fastify.register(cookie);
  fastify.register(jwt, { secret: JWT_SECRET });

  fastify.decorate("prisma", {
    match: { create: async () => ({}) },
    user: {
      findUnique: async ({ where }: any) => ({
        id: where.id,
        username: `user_${where.id}`,
      }),
    },
  } as any);

  fastify.decorate("gameManager", gameManager);
  fastify.decorate("roomManager", roomManager);
  fastify.decorate("queueManager", queueManager);

  fastify.register(websocket);
  fastify.register(gameGateway);

  await fastify.listen({ port: 0, host: "127.0.0.1" });
  const address = fastify.server.address();
  const port = typeof address === "object" ? address!.port : 0;

  return { fastify, port, gameManager, roomManager, sockets };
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

// Collects all the messages received during `ms` milliseconds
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

async function closeWs(ws: WebSocket) {
  ws.close();
  await sleep(100); // let the server's "close" handler run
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

async function createRoom(ws: WebSocket, maxPlayers: number): Promise<string> {
  send(ws, {
    type: "create_room",
    mode: GameMode.CLASSIC,
    maxPlayers,
    name: "Spectator Room",
  });
  const msg = await waitForMessage(ws, "room_updated");
  return msg.room.code;
}

async function startAndJoin(
  leader: WebSocket,
  roomCode: string,
  humans: WebSocket[],
): Promise<string> {
  const started = humans.map((ws) => waitForMessage(ws, "game_started"));
  send(leader, { type: "start_game", roomCode });
  const results = await Promise.all(started);
  const gameId = results[0].gameId;
  assert(gameId !== undefined, "Should receive a gameId");

  for (const ws of humans) {
    send(ws, { type: "join_game", gameId });
    await waitForMessage(ws, "game_updated");
  }
  return gameId;
}

// Game between two humans, no bot: the moves are deterministic
async function setupHumanGame(server: Server) {
  const idA = uniqueUserId("alice");
  const idB = uniqueUserId("bob");
  const wsA = await connectUser(server, idA);
  const wsB = await connectUser(server, idB);

  const roomCode = await createRoom(wsA, 2);
  send(wsB, { type: "join_room", roomCode });
  await waitForMessage(wsB, "room_updated");

  const gameId = await startAndJoin(wsA, roomCode, [wsA, wsB]);
  return { idA, idB, wsA, wsB, gameId };
}

// Human vs bot game
async function setupBotGame(server: Server) {
  const idA = uniqueUserId("alice");
  const wsA = await connectUser(server, idA);
  const roomCode = await createRoom(wsA, 2);
  send(wsA, { type: "add_bot", roomCode });
  await waitForMessage(wsA, "room_updated");
  const gameId = await startAndJoin(wsA, roomCode, [wsA]);
  return { idA, wsA, gameId };
}

// Connects a new user and makes them watch the game
async function spectate(server: Server, gameId: string) {
  const id = uniqueUserId("watcher");
  const ws = await connectUser(server, id);
  send(ws, { type: "spectate_game", gameId });
  const started = await waitForMessage(ws, "spectate_started");
  return { id, ws, started };
}

function allHandsHidden(state: any): boolean {
  return state.players.every((p: any) =>
    p.hand.every((c: any) => c.id === "" && c.value === "wild"),
  );
}

// ============================================================
// TESTS
// ============================================================

const tests = [
  // ---------------- Starting spectator mode ----------------

  test("spectate: receives spectate_started with the game state", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const { started } = await spectate(server, gameId);

      assert(started.state !== undefined, "spectate_started must hold a state");
      assert(started.state.id === gameId, "The state must be the game's state");
      assert(
        started.state.status === GameStatus.IN_PROGRESS,
        "The game must be in progress",
      );
    });
  }),

  test("spectate: all the hands are hidden", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const { started } = await spectate(server, gameId);

      assert(
        allHandsHidden(started.state),
        "The spectator must not see any card",
      );
    });
  }),

  test("spectate: each player's card count is correct", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const { started } = await spectate(server, gameId);
      const game = server.gameManager.getGame(gameId)!;

      for (const real of game.players) {
        const seen = started.state.players.find(
          (p: any) => p.userId === real.userId,
        );
        assert(seen !== undefined, `Player ${real.userId} must be visible`);
        assert(
          seen.hand.length === real.hand.length,
          `Wrong card count for ${real.userId} : ${seen.hand.length} instead of ${real.hand.length}`,
        );
      }
    });
  }),

  test("spectate: sees the top card, the color and the current turn", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const { started } = await spectate(server, gameId);
      const game = server.gameManager.getGame(gameId)!;

      assert(
        started.state.topCard.id === game.topCard.id,
        "topCard must be visible",
      );
      assert(
        started.state.currentColor === game.currentColor,
        "currentColor must be visible",
      );
      const current = game.players.find((p) => p.isCurrentTurn)!;
      const seenCurrent = started.state.players.find(
        (p: any) => p.isCurrentTurn,
      );
      assert(
        seenCurrent?.userId === current.userId,
        "The current player must be visible",
      );
    });
  }),

  test("spectate: several spectators can watch the same game", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const s1 = await spectate(server, gameId);
      const s2 = await spectate(server, gameId);
      const s3 = await spectate(server, gameId);

      for (const s of [s1, s2, s3]) {
        assert(
          s.started.state.id === gameId,
          "Each spectator must receive the state",
        );
      }
    });
  }),

  test("spectate: the same socket can watch two different games", async () => {
    await withServer(async (server) => {
      const g1 = await setupHumanGame(server);
      const g2 = await setupHumanGame(server);

      const id = uniqueUserId("watcher");
      const ws = await connectUser(server, id);
      send(ws, { type: "spectate_game", gameId: g1.gameId });
      const st1 = await waitForMessage(ws, "spectate_started");
      send(ws, { type: "spectate_game", gameId: g2.gameId });
      const st2 = await waitForMessage(ws, "spectate_started");

      assert(st1.state.id === g1.gameId, "Should receive game 1");
      assert(st2.state.id === g2.gameId, "Should receive game 2");
    });
  }),

  // ---------------- Refusals ----------------

  test("spectate: refuses a game that does not exist", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId("watcher"));
      send(ws, { type: "spectate_game", gameId: "game-that-does-not-exist" });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Game not found",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("spectate: a player cannot watch their own game", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      send(wsA, { type: "spectate_game", gameId });
      const err = await waitForMessage(wsA, "error");
      assert(
        err.message === "You are a player in this game",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("spectate: refuses a message without a gameId", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId("watcher"));
      send(ws, { type: "spectate_game" });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Invalid message format",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("spectate: refuses leave_spectate without a gameId", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId("watcher"));
      send(ws, { type: "leave_spectate" });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Invalid message format",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  // ---------------- The spectator cannot act ----------------

  test("spectate: cannot play a card", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);
      const game = server.gameManager.getGame(gameId)!;
      const topBefore = game.topCard.id;

      // They even try to play a real card of a player
      const realCard = game.players[0].hand[0];
      send(ws, { type: "play_card", gameId, cardId: realCard.id });
      const err = await waitForMessage(ws, "error");

      assert(
        err.message === "Invalid move",
        `Unexpected message: ${err.message}`,
      );
      assert(game.topCard.id === topBefore, "The top card must not change");
      assert(
        game.players[0].hand.some((c) => c.id === realCard.id),
        "The card must stay in the player's hand",
      );
    });
  }),

  test("spectate: cannot draw", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);
      const game = server.gameManager.getGame(gameId)!;
      const pileBefore = game.drawPile.length;

      send(ws, { type: "draw_card", gameId });
      const err = await waitForMessage(ws, "error");

      assert(
        err.message === "Cannot draw card",
        `Unexpected message: ${err.message}`,
      );
      assert(
        game.drawPile.length === pileBefore,
        "The draw pile must not change",
      );
    });
  }),

  test("spectate: cannot join the game as a player", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      send(ws, { type: "join_game", gameId });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "You are not part of this game",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("spectate: cannot challenge a bluff or accept a +4", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      send(ws, { type: "challenge_bluff", gameId });
      const err1 = await waitForMessage(ws, "error");
      assert(err1.type === "error", "challenge_bluff must be refused");

      send(ws, { type: "accept_wild_draw4", gameId });
      const err2 = await waitForMessage(ws, "error");
      assert(err2.type === "error", "accept_wild_draw4 must be refused");
    });
  }),

  // ---------------- Receiving updates ----------------

  test("spectate: receives game_updated when a player plays", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      const update = waitForMessage(ws, "game_updated");
      send(wsA, { type: "draw_card", gameId });
      const msg = await update;

      assert(msg.state.id === gameId, "The update must be about the game");
    });
  }),

  test("spectate: updates always hide all the hands", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, idA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);
      const game = server.gameManager.getGame(gameId)!;

      // Several turns: each one draws on their turn
      for (let i = 0; i < 6; i++) {
        const current = game.players.find((p) => p.isCurrentTurn)!;
        const wsCurrent = current.userId === idA ? wsA : wsB;
        const update = waitForMessage(ws, "game_updated");
        send(wsCurrent, { type: "draw_card", gameId });
        const msg = await update;
        assert(allHandsHidden(msg.state), `A hand is visible at turn ${i + 1}`);
      }
    });
  }),

  test("spectate: the card count follows the moves", async () => {
    await withServer(async (server) => {
      const { wsA, idA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);
      const game = server.gameManager.getGame(gameId)!;
      const before = game.players.find((p) => p.userId === idA)!.hand.length;

      const update = waitForMessage(ws, "game_updated");
      send(wsA, { type: "draw_card", gameId });
      const msg = await update;

      const seenA = msg.state.players.find((p: any) => p.userId === idA);
      assert(
        seenA.hand.length === before + 1,
        `A must have ${before + 1} cards for the spectator, has ${seenA.hand.length}`,
      );
    });
  }),

  test("spectate: all the spectators receive the update", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      const s1 = await spectate(server, gameId);
      const s2 = await spectate(server, gameId);

      const u1 = waitForMessage(s1.ws, "game_updated");
      const u2 = waitForMessage(s2.ws, "game_updated");
      send(wsA, { type: "draw_card", gameId });
      await Promise.all([u1, u2]);
    });
  }),

  test("spectate: receives the bots' moves", async () => {
    await withServer(async (server) => {
      const { wsA, idA, gameId } = await setupBotGame(server);
      const { ws } = await spectate(server, gameId);
      const game = server.gameManager.getGame(gameId)!;

      const current = game.players.find((p) => p.isCurrentTurn)!;
      if (current.userId === idA) {
        const humanMove = waitForMessage(ws, "game_updated");
        send(wsA, { type: "draw_card", gameId });
        await humanMove;
      }

      // The bot plays in 0.5 to 1.5 s
      const botMove = await waitForMessage(ws, "game_updated", 3000);
      assert(allHandsHidden(botMove.state), "The bot's hand must stay hidden");
    });
  }),

  test("spectate: subscribing twice does not duplicate the updates", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      send(ws, { type: "spectate_game", gameId });
      await waitForMessage(ws, "spectate_started");

      const messages = collect(ws, 500);
      send(wsA, { type: "draw_card", gameId });
      const received = (await messages).filter(
        (m) => m.type === "game_updated",
      );

      assert(
        received.length === 1,
        `The spectator must receive 1 game_updated, got ${received.length}`,
      );
    });
  }),

  test("spectate: the players still see their own cards", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, idA, idB, gameId } = await setupHumanGame(server);
      await spectate(server, gameId);

      const uA = waitForMessage(wsA, "game_updated");
      const uB = waitForMessage(wsB, "game_updated");
      send(wsA, { type: "draw_card", gameId });
      const [mA, mB] = await Promise.all([uA, uB]);

      const meA = mA.state.players.find((p: any) => p.userId === idA);
      const meB = mB.state.players.find((p: any) => p.userId === idB);
      assert(
        meA.hand.every((c: any) => c.id !== ""),
        "A must see their cards",
      );
      assert(
        meB.hand.every((c: any) => c.id !== ""),
        "B must see their cards",
      );

      const otherForA = mA.state.players.find((p: any) => p.userId === idB);
      assert(
        otherForA.hand.every((c: any) => c.id === ""),
        "A must not see B's cards",
      );
    });
  }),

  test("spectate: the players do not receive spectate_started", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, gameId } = await setupHumanGame(server);
      const msgsA = collect(wsA, 400);
      const msgsB = collect(wsB, 400);
      await spectate(server, gameId);

      const all = [...(await msgsA), ...(await msgsB)];
      assert(
        !all.some((m) => m.type === "spectate_started"),
        "spectate_started must only be sent to the spectator",
      );
    });
  }),

  // ---------------- Chat ----------------

  test("chat: the spectator reads the players' messages", async () => {
    await withServer(async (server) => {
      const { wsA, idA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      const chat = waitForMessage(ws, "chat_message");
      send(wsA, { type: "chat_message", gameId, content: "hi" });
      const msg = await chat;

      assert(msg.content === "hi", `Unexpected content: ${msg.content}`);
      assert(msg.userId === idA, "The message must come from A");
      assert(msg.username !== "", "The sender's username must be there");
    });
  }),

  test("chat: the spectator cannot write", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      const msgsA = collect(wsA, 400);
      const msgsB = collect(wsB, 400);
      send(ws, { type: "chat_message", gameId, content: "I am a spectator" });
      const err = await waitForMessage(ws, "error");

      assert(
        err.message === "You are not part of this game",
        `Unexpected message: ${err.message}`,
      );
      const all = [...(await msgsA), ...(await msgsB)];
      assert(
        !all.some((m) => m.type === "chat_message"),
        "The players must not receive the spectator's message",
      );
    });
  }),

  test("chat: an outside user cannot write", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      const outsider = await connectUser(server, uniqueUserId("outsider"));

      const msgsA = collect(wsA, 400);
      send(outsider, { type: "chat_message", gameId, content: "hello" });
      const err = await waitForMessage(outsider, "error");

      assert(
        err.message === "You are not part of this game",
        `Unexpected message: ${err.message}`,
      );
      assert(
        !(await msgsA).some((m) => m.type === "chat_message"),
        "A must not receive a message from an outsider",
      );
    });
  }),

  test("chat: refuses an empty message", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      send(wsA, { type: "chat_message", gameId, content: "" });
      const err = await waitForMessage(wsA, "error");
      assert(
        err.message === "Invalid message",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("chat: refuses a message made only of spaces", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      send(wsA, { type: "chat_message", gameId, content: "    \n\t  " });
      const err = await waitForMessage(wsA, "error");
      assert(
        err.message === "Invalid message",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("chat: refuses a message of more than 500 characters", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      send(wsA, { type: "chat_message", gameId, content: "a".repeat(501) });
      const err = await waitForMessage(wsA, "error");
      assert(
        err.message === "Invalid message",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("chat: accepts a message of exactly 500 characters", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, gameId } = await setupHumanGame(server);
      const chat = waitForMessage(wsB, "chat_message");
      send(wsA, { type: "chat_message", gameId, content: "a".repeat(500) });
      const msg = await chat;
      assert(msg.content.length === 500, "The 500-character message must pass");
    });
  }),

  test("chat: spaces around the message are removed", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      const chatB = waitForMessage(wsB, "chat_message");
      const chatS = waitForMessage(ws, "chat_message");
      send(wsA, { type: "chat_message", gameId, content: "   gg   " });
      const [mB, mS] = await Promise.all([chatB, chatS]);

      assert(mB.content === "gg", `B got "${mB.content}"`);
      assert(mS.content === "gg", `The spectator got "${mS.content}"`);
    });
  }),

  test("chat: refuses a message for a game that does not exist", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId("player"));
      send(ws, {
        type: "chat_message",
        gameId: "game-that-does-not-exist",
        content: "hey",
      });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Game not found",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  // ---------------- Leaving spectator mode ----------------

  test("leave_spectate: no more updates", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      send(ws, { type: "leave_spectate", gameId });
      await sleep(100);

      const messages = collect(ws, 500);
      send(wsA, { type: "draw_card", gameId });
      const received = await messages;

      assert(
        !received.some((m) => m.type === "game_updated"),
        "The spectator who left must not receive anything",
      );
    });
  }),

  test("leave_spectate: the other spectators keep receiving", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      const s1 = await spectate(server, gameId);
      const s2 = await spectate(server, gameId);

      send(s1.ws, { type: "leave_spectate", gameId });
      await sleep(100);

      const update = waitForMessage(s2.ws, "game_updated");
      send(wsA, { type: "draw_card", gameId });
      await update;
    });
  }),

  test("leave_spectate: without being a spectator, does not crash and answers nothing", async () => {
    await withServer(async (server) => {
      const { gameId } = await setupHumanGame(server);
      const ws = await connectUser(server, uniqueUserId("watcher"));

      const messages = collect(ws, 400);
      send(ws, { type: "leave_spectate", gameId });
      send(ws, { type: "leave_spectate", gameId: "game-that-does-not-exist" });
      const received = await messages;

      assert(
        !received.some((m) => m.type === "error"),
        "leave_spectate must not return an error",
      );
      assert(ws.readyState === WebSocket.OPEN, "The socket must stay open");
    });
  }),

  test("leave_spectate: can come back to watch after leaving", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      send(ws, { type: "leave_spectate", gameId });
      await sleep(100);
      send(ws, { type: "spectate_game", gameId });
      await waitForMessage(ws, "spectate_started");

      const update = waitForMessage(ws, "game_updated");
      send(wsA, { type: "draw_card", gameId });
      await update;
    });
  }),

  // ---------------- Disconnections ----------------

  test("spectate: the spectator's disconnection does not disturb the game", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      await closeWs(ws);

      const uB = waitForMessage(wsB, "game_updated");
      send(wsA, { type: "draw_card", gameId });
      await uB;

      await sleep(GRACE_MS + 300);
      const game = server.gameManager.getGame(gameId);
      assert(
        game?.status === GameStatus.IN_PROGRESS,
        "The game must go on after the spectator leaves",
      );
    });
  }),

  test("spectate: the spectator does not receive player_left when they leave", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, gameId } = await setupHumanGame(server);
      const { ws, id } = await spectate(server, gameId);

      const msgsA = collect(wsA, 400);
      const msgsB = collect(wsB, 400);
      await closeWs(ws);

      const all = [...(await msgsA), ...(await msgsB)];
      assert(
        !all.some((m) => m.type === "player_left" && m.userId === id),
        "A spectator leaving must not be announced as a player leaving",
      );
    });
  }),

  test("spectate: receives player_left when a player leaves", async () => {
    await withServer(async (server) => {
      const { wsA, idA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      const left = waitForMessage(ws, "player_left");
      await closeWs(wsA);
      const msg = await left;
      assert(msg.userId === idA, "player_left must be about A");
    });
  }),

  test("spectate: a spectator does not keep alive a game without players", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupBotGame(server);
      await spectate(server, gameId);

      await closeWs(wsA);
      await sleep(GRACE_MS + 300);

      assert(
        server.gameManager.getGame(gameId) === undefined,
        "The game must be over even if someone is watching it",
      );
    });
  }),

  // ---------------- Game end ----------------

  test("spectate: receives game_ended with the winner", async () => {
    await withServer(async (server) => {
      const { wsA, idB, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      const ended = waitForMessage(ws, "game_ended", GRACE_MS + 3000);
      await closeWs(wsA);
      const msg = await ended;

      assert(msg.winnerId === idB, `B must win, winnerId = ${msg.winnerId}`);
    });
  }),

  test("spectate: cannot watch a finished game", async () => {
    await withServer(async (server) => {
      const { wsA, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      const ended = waitForMessage(ws, "game_ended", GRACE_MS + 3000);
      await closeWs(wsA);
      await ended;
      await sleep(100);

      const late = await connectUser(server, uniqueUserId("late"));
      send(late, { type: "spectate_game", gameId });
      const err = await waitForMessage(late, "error");
      assert(
        err.message === "Game not found",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("spectate: no more messages after the game ends", async () => {
    await withServer(async (server) => {
      const { wsA, wsB, gameId } = await setupHumanGame(server);
      const { ws } = await spectate(server, gameId);

      const ended = waitForMessage(ws, "game_ended", GRACE_MS + 3000);
      await closeWs(wsA);
      await ended;

      const messages = collect(ws, 400);
      send(wsB, { type: "draw_card", gameId });
      const received = await messages;
      assert(
        !received.some((m) => m.type === "game_updated"),
        "The spectator must not receive updates after the end",
      );
    });
  }),
];

// ============================================================
// RUNNER
// ============================================================

async function run() {
  // Dynamic import: the env variable must be set before loading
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
