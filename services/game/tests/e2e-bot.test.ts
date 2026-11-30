import Fastify from "fastify";
import websocket from "@fastify/websocket";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { WebSocket } from "ws";
import { GameMode, GameStatus } from "shared";
import gameGateway from "../src/gateway/game.gateway.js";
import { GameManager } from "../src/managers/game.manager.js";
import { RoomManager } from "../src/managers/room.manager.js";
import { QueueManager } from "../src/managers/queue.manager.js";

// Bots play fast in tests (the game default is 2.5 to 4.5 s)
process.env.BOT_MIN_DELAY_MS = "500";
process.env.BOT_EXTRA_DELAY_MS = "1000";

let passed = 0;
let failed = 0;

const JWT_SECRET = "test-secret";

let userCounter = 0;
function uniqueUserId(): string {
  userCounter++;
  return `player_${Date.now()}_${userCounter}`;
}

function test(name: string, fn: () => Promise<void>) {
  return { name, fn };
}

function assert(condition: boolean, msg: string) {
  if (!condition) throw new Error(msg);
}

// ============================================================
// HELPERS
// ============================================================

async function buildServer() {
  const fastify = Fastify({ logger: false });
  const gameManager = new GameManager();
  const roomManager = new RoomManager();

  fastify.register(cookie);
  fastify.register(jwt, { secret: JWT_SECRET });

  // Mock Prisma
  fastify.decorate("prisma", {
    match: {
      create: async () => ({}),
    },
    user: {
      findUnique: async ({ where }: any) => ({
        id: where.id,
        username: `user_${where.id}`,
      }),
    },
  } as any);

  fastify.decorate("gameManager", gameManager);
  fastify.decorate("roomManager", roomManager);
  fastify.decorate("queueManager", new QueueManager());

  fastify.register(websocket);
  fastify.register(gameGateway);

  await fastify.listen({ port: 0, host: "127.0.0.1" });

  const address = fastify.server.address();
  const port = typeof address === "object" ? address!.port : 0;

  return { fastify, port, gameManager, roomManager };
}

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

function waitForMessage(
  ws: WebSocket,
  type: string,
  timeoutMs = 10000,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.off("message", handler);
      reject(new Error(`Timeout waiting for "${type}"`));
    }, timeoutMs);
    const handler = (data: any) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === type) {
        clearTimeout(timeout);
        ws.off("message", handler);
        resolve(msg);
      }
    };
    ws.on("message", handler);
  });
}

function send(ws: WebSocket, msg: any) {
  ws.send(JSON.stringify(msg));
}

function sleep(ms: number) {
  return new Promise((r) => setTimeout(r, ms));
}

// Starts a server + a connected client, and makes sure of the cleanup
async function withClient(
  fn: (env: {
    fastify: Awaited<ReturnType<typeof buildServer>>["fastify"];
    gameManager: GameManager;
    roomManager: RoomManager;
    ws: WebSocket;
    userId: string;
  }) => Promise<void>,
) {
  const { fastify, port, gameManager, roomManager } = await buildServer();
  const userId = uniqueUserId();
  let ws: WebSocket | null = null;
  try {
    const token = fastify.jwt.sign({ id: userId });
    const conn = await connectWs(port, token);
    ws = conn.ws;
    assert(
      conn.firstMsg.type === "connected",
      `Should receive connected, got ${JSON.stringify(conn.firstMsg)}`,
    );
    await fn({ fastify, gameManager, roomManager, ws, userId });
  } finally {
    if (ws) ws.close();
    await sleep(50); // let the server's "close" handler clean up
    await fastify.close();
  }
}

// Creates a room, returns its code (the server answers with room_updated)
async function createRoom(
  ws: WebSocket,
  maxPlayers = 4,
  name = "Test Room",
): Promise<string> {
  send(ws, { type: "create_room", mode: GameMode.CLASSIC, maxPlayers, name });
  const msg = await waitForMessage(ws, "room_updated");
  const code = msg.room?.code ?? msg.room?.roomCode;
  assert(
    code !== undefined,
    `room_updated must hold the code, got ${JSON.stringify(msg)}`,
  );
  return code;
}

// Creates a room with a bot and starts the game, returns the gameId
async function setupBotGame(ws: WebSocket, maxPlayers = 2): Promise<string> {
  const roomCode = await createRoom(ws, maxPlayers, "Bot Game");

  send(ws, { type: "add_bot", roomCode });
  await waitForMessage(ws, "room_updated");

  send(ws, { type: "start_game", roomCode });
  const gameStarted = await waitForMessage(ws, "game_started");
  const gameId = gameStarted.gameId;
  assert(gameId !== undefined, "Should receive a gameId");

  send(ws, { type: "join_game", gameId });
  await waitForMessage(ws, "game_updated");

  return gameId;
}

// Like setupBotGame, but with the UNO rule on
async function setupBotGameWithUno(ws: WebSocket): Promise<string> {
  const roomCode = await createRoom(ws, 2, "Bot UNO");

  send(ws, {
    type: "update_room",
    roomCode,
    settings: {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: true,
    },
  });
  await waitForMessage(ws, "room_updated");

  send(ws, { type: "add_bot", roomCode });
  await waitForMessage(ws, "room_updated");

  send(ws, { type: "start_game", roomCode });
  const gameStarted = await waitForMessage(ws, "game_started");
  const gameId = gameStarted.gameId;

  send(ws, { type: "join_game", gameId });
  await waitForMessage(ws, "game_updated");
  return gameId;
}

// Room with the given house rules and bots, game started and joined
async function setupBotGameWithRules(
  ws: WebSocket,
  rules: Partial<{ jumpIn: boolean; unoCallout: boolean }>,
  bots: number,
): Promise<string> {
  const roomCode = await createRoom(ws, bots + 1, "Bot rules");
  send(ws, {
    type: "update_room",
    roomCode,
    settings: {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
      ...rules,
    },
  });
  await waitForMessage(ws, "room_updated");
  for (let i = 0; i < bots; i++) {
    send(ws, { type: "add_bot", roomCode });
    await waitForMessage(ws, "room_updated");
  }
  send(ws, { type: "start_game", roomCode });
  const { gameId } = await waitForMessage(ws, "game_started");
  send(ws, { type: "join_game", gameId });
  await waitForMessage(ws, "game_updated");
  return gameId;
}

// Every message received by a socket from now on
function collect(ws: WebSocket): any[] {
  const msgs: any[] = [];
  ws.on("message", (data) => msgs.push(JSON.parse(data.toString())));
  return msgs;
}

async function waitUntil(check: () => boolean, timeoutMs: number) {
  for (let t = 0; t < timeoutMs; t += 50) {
    if (check()) return;
    await sleep(50);
  }
  throw new Error(`Timeout (${timeoutMs} ms)`);
}

// Gives the turn to this player (the others lose it)
function giveTurn(game: any, userId: string) {
  for (const p of game.players) p.isCurrentTurn = p.userId === userId;
}

// Gives the bot two cards, only one of them playable: after its move, it will have one
function prepareBotForLastCard(game: any, bot: any) {
  game.topCard = { id: "top", color: "red", value: "5" };
  game.currentColor = "red";
  bot.hand = [
    { id: "bot-red", color: "red", value: "3" },
    { id: "bot-blue", color: "blue", value: "9" },
  ];
}

// ============================================================
// TESTS
// ============================================================

const tests = [
  test("e2e: WS connection with a valid token", async () => {
    await withClient(async () => {
      // withClient already checks the "connected" message
    });
  }),

  test("e2e: WS connection refused without a token", async () => {
    const { fastify, port } = await buildServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    try {
      const msg = await waitForMessage(ws, "error", 5000);
      assert(msg.type === "error", "Should receive an error");
    } finally {
      ws.close();
      await fastify.close();
    }
  }),

  test("e2e: WS connection refuses an invalid token", async () => {
    const { fastify, port } = await buildServer();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Cookie: "access_token=whatever" },
    });
    try {
      const msg = await waitForMessage(ws, "error", 5000);
      assert(msg.type === "error", "Should receive an error");
    } finally {
      ws.close();
      await fastify.close();
    }
  }),

  test("e2e: create a room", async () => {
    await withClient(async ({ ws, roomManager }) => {
      const code = await createRoom(ws);
      assert(roomManager.getRoom(code) !== undefined, "The room must exist");
    });
  }),

  test("e2e: add a bot to a room", async () => {
    await withClient(async ({ ws }) => {
      const roomCode = await createRoom(ws, 4, "Bot Room");

      send(ws, { type: "add_bot", roomCode });
      const updated = await waitForMessage(ws, "room_updated");

      assert(
        updated.room.players.length === 2,
        `Should have 2 players, has ${updated.room.players.length}`,
      );
      const bot = updated.room.players.find((p: any) =>
        p.id.startsWith("bot_"),
      );
      assert(bot !== undefined, "One player must be a bot");
    });
  }),

  test("e2e: add several bots, unique names", async () => {
    await withClient(async ({ ws }) => {
      const roomCode = await createRoom(ws, 4, "Multi Bot");

      let last: any;
      for (let i = 0; i < 3; i++) {
        send(ws, { type: "add_bot", roomCode });
        last = await waitForMessage(ws, "room_updated");
      }

      assert(last.room.players.length === 4, "Should have 4 players");
      const ids = last.room.players.map((p: any) => p.id);
      assert(new Set(ids).size === ids.length, "The ids must be unique");
    });
  }),

  test("e2e: refuses to add a bot if the room is full", async () => {
    await withClient(async ({ ws }) => {
      const roomCode = await createRoom(ws, 2, "Full Room");

      send(ws, { type: "add_bot", roomCode });
      await waitForMessage(ws, "room_updated");

      send(ws, { type: "add_bot", roomCode });
      const err = await waitForMessage(ws, "error");
      assert(err.type === "error", "Should refuse one bot too many");
    });
  }),

  test("e2e: the bot plays automatically on its turn", async () => {
    await withClient(async ({ ws, gameManager, userId }) => {
      const gameId = await setupBotGame(ws);
      const game = gameManager.getGame(gameId)!;
      const current = game.players.find((p) => p.isCurrentTurn)!;

      if (current.userId === userId) {
        // The human draws to hand the turn to the bot
        send(ws, { type: "draw_card", gameId });
        await waitForMessage(ws, "game_updated");
      }

      // The bot must play on its own in under 3s
      const botPlay = await waitForMessage(ws, "game_updated", 3000);
      assert(botPlay.state !== undefined, "The bot must have played");
    });
  }),

  test("e2e: the human keeps their identity after the bot's turn", async () => {
    await withClient(async ({ ws, gameManager, userId }) => {
      const gameId = await setupBotGame(ws);
      const game = gameManager.getGame(gameId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;

      // Wait until it is the human's turn after at least one bot turn
      let botHasPlayed = false;
      for (let i = 0; i < 20; i++) {
        const current = game.players.find((p) => p.isCurrentTurn)!;
        if (current.userId === userId) {
          if (botHasPlayed) break;
          send(ws, { type: "draw_card", gameId });
          await waitForMessage(ws, "game_updated");
        } else {
          botHasPlayed = true;
          await sleep(1800);
        }
      }
      assert(botHasPlayed, "The bot must have played at least once");

      // The human draws: their hand must grow, not the bot's
      const human = game.players.find((p) => p.userId === userId)!;
      const humanBefore = human.hand.length;
      const botBefore = bot.hand.length;

      send(ws, { type: "draw_card", gameId });
      await waitForMessage(ws, "game_updated");

      assert(
        human.hand.length === humanBefore + 1,
        `The human's hand must have +1 (before ${humanBefore}, after ${human.hand.length})`,
      );
      assert(
        bot.hand.length === botBefore,
        "The bot's hand must not change when the human draws",
      );
    });
  }),

  test("e2e: the turn comes back to the human after the bot's turns", async () => {
    await withClient(async ({ ws, gameManager, userId }) => {
      const gameId = await setupBotGame(ws);
      const game = gameManager.getGame(gameId)!;

      const current = game.players.find((p) => p.isCurrentTurn)!;
      if (current.userId === userId) {
        send(ws, { type: "draw_card", gameId });
        await waitForMessage(ws, "game_updated");
      }

      // The bot can chain several turns (skip, reverse, +2 with 2 players).
      // Count the game_updated messages to tell "the bot is still playing" from
      // "the bot is stuck".
      let updates = 0;
      const counter = (data: any) => {
        if (JSON.parse(data.toString()).type === "game_updated") updates++;
      };
      ws.on("message", counter);

      let backToHuman = false;
      let lastUpdates = 0;
      let idleChecks = 0;
      for (let i = 0; i < 40; i++) {
        await sleep(500);
        const now = game.players.find((p) => p.isCurrentTurn);
        if (
          !now ||
          now.userId === userId ||
          game.status === GameStatus.FINISHED
        ) {
          backToHuman = true;
          break;
        }
        // The bot plays in 0.5 to 1.5 s: 3 s without any move = bot stuck
        if (updates === lastUpdates) idleChecks++;
        else idleChecks = 0;
        lastUpdates = updates;
        assert(idleChecks < 6, "The bot seems stuck: no move for 3s");
      }

      ws.off("message", counter);
      assert(backToHuman, "The turn must come back to the human after the bot");
    });
  }),

  test("e2e: full game human vs bot", async () => {
    await withClient(async ({ ws, gameManager, userId }) => {
      const gameId = await setupBotGame(ws);

      const gameEnded = waitForMessage(ws, "game_ended", 120000).catch(
        () => null,
      );

      let updates = 0;
      let errors = 0;
      const counter = (data: any) => {
        const msg = JSON.parse(data.toString());
        if (msg.type === "game_updated") updates++;
        if (msg.type === "error") errors++;
      };
      ws.on("message", counter);

      // The human plays the first valid card, otherwise draws
      let turns = 0;
      const maxTurns = 300;
      while (turns < maxTurns) {
        const game = gameManager.getGame(gameId);
        if (!game || game.status === GameStatus.FINISHED) break;

        const current = game.players.find((p) => p.isCurrentTurn);
        if (!current) break;

        if (current.userId === userId) {
          turns++;
          const playable = current.hand.find(
            (c) =>
              c.color !== "wild" &&
              (c.color === game.currentColor || c.value === game.topCard.value),
          );
          if (playable && game.pendingDrawCount === 0) {
            send(ws, { type: "play_card", gameId, cardId: playable.id });
          } else {
            send(ws, { type: "draw_card", gameId });
          }
          await sleep(100);
        } else {
          await sleep(300);
        }
      }

      ws.off("message", counter);

      const game = gameManager.getGame(gameId);
      const ended = await Promise.race([
        gameEnded,
        sleep(2000).then(() => null),
      ]);

      assert(updates > 0, "The game must have produced game_updated messages");
      assert(
        errors === 0,
        `The human must not receive any error, got ${errors}`,
      );
      assert(
        turns < maxTurns,
        `The game must not go over ${maxTurns} human turns`,
      );
      assert(
        ended !== null || !game || game.status === GameStatus.FINISHED,
        "The game must end",
      );
    });
  }),
  // ---------------- The bot only plays its own turn ----------------

  test("e2e: a scheduled bot turn does not play if the turn changed in the meantime", async () => {
    await withClient(async ({ ws, gameManager, userId }) => {
      const gameId = await setupBotGame(ws);
      const game = gameManager.getGame(gameId)!;
      const human = game.players.find((p) => p.userId === userId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;

      // The human draws: the bot's turn is scheduled (0.5 to 1.5 s)
      send(ws, { type: "draw_card", gameId });
      await waitForMessage(ws, "game_updated");
      assert(bot.isCurrentTurn, "It must be the bot's turn");

      // Before the bot plays, the turn goes back to the human
      bot.isCurrentTurn = false;
      human.isCurrentTurn = true;
      const handBefore = human.hand.map((c) => c.id).join();
      const topBefore = game.topCard.id;

      await sleep(1800);

      assert(
        human.hand.map((c) => c.id).join() === handBefore,
        "The bot must not have played one of the human's cards",
      );
      assert(game.topCard.id === topBefore, "No card must have been played");
      assert(human.isCurrentTurn, "It must still be the human's turn");
    });
  }),

  test("e2e: a scheduled bot turn does not play if the game ended", async () => {
    await withClient(async ({ ws, gameManager }) => {
      const gameId = await setupBotGame(ws);
      const game = gameManager.getGame(gameId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;

      send(ws, { type: "draw_card", gameId });
      await waitForMessage(ws, "game_updated");
      assert(bot.isCurrentTurn, "It must be the bot's turn");

      // The game ends before the bot plays
      game.status = GameStatus.FINISHED;
      const handBefore = bot.hand.map((c) => c.id).join();
      const topBefore = game.topCard.id;

      await sleep(1800);

      assert(
        bot.hand.map((c) => c.id).join() === handBefore,
        "The bot must not have played",
      );
      assert(game.topCard.id === topBefore, "No card must have been played");
    });
  }),

  // ---------------- The bot calls UNO ----------------

  test("e2e: the bot calls UNO when it has only one card left", async () => {
    await withClient(async ({ ws, gameManager }) => {
      const gameId = await setupBotGameWithUno(ws);
      const game = gameManager.getGame(gameId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;

      prepareBotForLastCard(game, bot);

      // Math.random set to 0.5: the bot does not forget to call UNO
      const origRandom = Math.random;
      Math.random = () => 0.5;
      let announce: any;
      try {
        send(ws, { type: "draw_card", gameId });
        await waitForMessage(ws, "game_updated");
        // The human must receive the bot's call
        announce = await waitForMessage(ws, "uno_called", 3000);
      } finally {
        Math.random = origRandom;
      }

      assert(announce.userId === bot.userId, "The call must come from the bot");
      assert(
        bot.hand.length === 1,
        `The bot must have 1 card, has ${bot.hand.length}`,
      );

      // It called UNO: it cannot be caught
      send(ws, { type: "catch_uno", gameId, targetUserId: bot.userId });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Player already called UNO or not in UNO state",
        `The bot must have called UNO, message: ${err.message}`,
      );
      assert(bot.hand.length === 1, "The bot must not draw");
    });
  }),

  test("e2e: a bot that forgets to call UNO can be caught", async () => {
    await withClient(async ({ ws, gameManager }) => {
      const gameId = await setupBotGameWithUno(ws);
      const game = gameManager.getGame(gameId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;

      prepareBotForLastCard(game, bot);

      // Math.random set to 0.05: the bot forgets (10 % chance normally)
      const origRandom = Math.random;
      Math.random = () => 0.05;
      try {
        send(ws, { type: "draw_card", gameId });
        await waitForMessage(ws, "game_updated");
        await sleep(1000);
      } finally {
        Math.random = origRandom;
      }

      assert(
        bot.hand.length === 1,
        `The bot must have 1 card, has ${bot.hand.length}`,
      );

      const caught = waitForMessage(ws, "uno_caught");
      send(ws, { type: "catch_uno", gameId, targetUserId: bot.userId });
      await caught;
      assert(
        bot.hand.length === 3,
        `The bot must draw 2 cards, has ${bot.hand.length}`,
      );
    });
  }),

  test("e2e: the bot does not call UNO if the rule is off", async () => {
    await withClient(async ({ ws, gameManager }) => {
      const gameId = await setupBotGame(ws); // unoCallout off by default
      const game = gameManager.getGame(gameId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;

      prepareBotForLastCard(game, bot);

      const origRandom = Math.random;
      Math.random = () => 0.5;
      try {
        send(ws, { type: "draw_card", gameId });
        await waitForMessage(ws, "game_updated");
        await sleep(1800);
      } finally {
        Math.random = origRandom;
      }

      // Without the rule, there is nothing to catch
      send(ws, { type: "catch_uno", gameId, targetUserId: bot.userId });
      await waitForMessage(ws, "error");
      assert(bot.hand.length === 1, "The bot must not draw");
    });
  }),

  test("e2e: a bot catches a player who forgets to call UNO", async () => {
    await withClient(async ({ ws, gameManager, userId }) => {
      const gameId = await setupBotGameWithRules(ws, { unoCallout: true }, 1);
      const game = gameManager.getGame(gameId)!;
      const me = game.players.find((p) => p.userId === userId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;
      giveTurn(game, userId);
      game.topCard = { id: "top", color: "red", value: "5" };
      game.currentColor = "red";
      me.hand = [
        { id: "me-red3", color: "red", value: "3" },
        { id: "me-blue9", color: "blue", value: "9" },
      ];
      // Nothing to play on a red 3: the bot draws, my hand does not change
      bot.hand = [
        { id: "bot-g2", color: "green", value: "2" },
        { id: "bot-g4", color: "green", value: "4" },
      ];

      const msgs = collect(ws);
      // Math.random at 0: the bot sees the chance (70 % normally)
      const origRandom = Math.random;
      Math.random = () => 0;
      try {
        send(ws, { type: "play_card", gameId, cardId: "me-red3" });
        await waitForMessage(ws, "game_updated");
      } finally {
        Math.random = origRandom;
      }

      // I do not say UNO: caught within the 5 s window
      await waitUntil(() => msgs.some((m) => m.type === "uno_caught"), 5000);
      const caught = msgs.find((m) => m.type === "uno_caught");
      assert(caught.catcherUserId === bot.userId, "The bot must catch me");
      assert(caught.targetUserId === userId, "I must be the one caught");
      assert(me.hand.length === 3, `I must draw 2, I have ${me.hand.length}`);
    });
  }),

  test("e2e: a bot does not catch a player who called UNO", async () => {
    await withClient(async ({ ws, gameManager, userId }) => {
      const gameId = await setupBotGameWithRules(ws, { unoCallout: true }, 1);
      const game = gameManager.getGame(gameId)!;
      const me = game.players.find((p) => p.userId === userId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;
      giveTurn(game, userId);
      game.topCard = { id: "top", color: "red", value: "5" };
      game.currentColor = "red";
      me.hand = [
        { id: "me-red3", color: "red", value: "3" },
        { id: "me-blue9", color: "blue", value: "9" },
      ];
      bot.hand = [
        { id: "bot-g2", color: "green", value: "2" },
        { id: "bot-g4", color: "green", value: "4" },
      ];

      const msgs = collect(ws);
      const origRandom = Math.random;
      Math.random = () => 0;
      try {
        send(ws, { type: "play_card", gameId, cardId: "me-red3" });
        await waitForMessage(ws, "game_updated");
      } finally {
        Math.random = origRandom;
      }
      send(ws, { type: "call_uno", gameId });

      await sleep(4000);
      assert(
        !msgs.some((m) => m.type === "uno_caught"),
        "The bot must not catch me after UNO",
      );
      assert(
        me.hand.length === 1,
        `I must keep 1 card, I have ${me.hand.length}`,
      );
    });
  }),

  test("e2e: a bot catches nobody if the UNO rule is off", async () => {
    await withClient(async ({ ws, gameManager, userId }) => {
      const gameId = await setupBotGameWithRules(ws, {}, 1);
      const game = gameManager.getGame(gameId)!;
      const me = game.players.find((p) => p.userId === userId)!;
      const bot = game.players.find((p) => p.userId.startsWith("bot_"))!;
      giveTurn(game, userId);
      game.topCard = { id: "top", color: "red", value: "5" };
      game.currentColor = "red";
      me.hand = [
        { id: "me-red3", color: "red", value: "3" },
        { id: "me-blue9", color: "blue", value: "9" },
      ];
      bot.hand = [
        { id: "bot-g2", color: "green", value: "2" },
        { id: "bot-g4", color: "green", value: "4" },
      ];

      const msgs = collect(ws);
      const origRandom = Math.random;
      Math.random = () => 0;
      try {
        send(ws, { type: "play_card", gameId, cardId: "me-red3" });
        await waitForMessage(ws, "game_updated");
      } finally {
        Math.random = origRandom;
      }

      // No UNO said, but the rule is off: nobody can catch me
      await sleep(4000);
      assert(
        !msgs.some((m) => m.type === "uno_caught"),
        "Without the rule, the bot must not catch me",
      );
      assert(
        me.hand.length === 1,
        `I must keep 1 card, I have ${me.hand.length}`,
      );
    });
  }),

  test("e2e: a bot jumps in with the same card", async () => {
    // Normal bot turns as slow as in a real game (2.5 s+): the jump-in
    // (0.5 to 1.5 s) must come before the other bot's own turn
    const savedDelay = process.env.BOT_MIN_DELAY_MS;
    process.env.BOT_MIN_DELAY_MS = "3000";
    try {
      await withClient(async ({ ws, gameManager, userId }) => {
        const gameId = await setupBotGameWithRules(ws, { jumpIn: true }, 2);
        const game = gameManager.getGame(gameId)!;
        const me = game.players.find((p) => p.userId === userId)!;
        giveTurn(game, userId);
        game.direction = 1;
        // The bot that plays after me, and the other one
        const mine = game.players.findIndex((p) => p.userId === userId);
        const next = game.players[(mine + 1) % game.players.length];
        const other = game.players.find(
          (p) => p.userId !== userId && p.userId !== next.userId,
        )!;
        game.topCard = { id: "top", color: "red", value: "2" };
        game.currentColor = "red";
        me.hand = [
          { id: "me-red5", color: "red", value: "5" },
          { id: "me-blue9", color: "blue", value: "9" },
        ];
        // The next bot has nothing for a red 5 (it draws); the other one holds
        // the same red 5 and is not playing: it can jump in
        next.hand = [
          { id: "n-g2", color: "green", value: "2" },
          { id: "n-g4", color: "green", value: "4" },
        ];
        other.hand = [
          { id: "o-red5", color: "red", value: "5" },
          { id: "o-y1", color: "yellow", value: "1" },
        ];

        const msgs = collect(ws);
        const origRandom = Math.random;
        Math.random = () => 0;
        try {
          send(ws, { type: "play_card", gameId, cardId: "me-red5" });
          await waitForMessage(ws, "game_updated");
        } finally {
          Math.random = origRandom;
        }

        const jumpedIn = () =>
          msgs.some(
            (m) =>
              m.type === "game_updated" &&
              m.state.lastActions.some(
                (a: any) =>
                  a.type === "card_played" &&
                  a.jumpIn &&
                  a.userId === other.userId,
              ),
          );
        await waitUntil(jumpedIn, 3000);
        assert(
          !other.hand.some((c) => c.id === "o-red5"),
          "The bot must have played its red 5",
        );
      });
    } finally {
      process.env.BOT_MIN_DELAY_MS = savedDelay;
    }
  }),

  test("e2e: a bot does not jump in if the rule is off", async () => {
    // Normal bot turns as slow as in a real game (2.5 s+): the jump-in
    // (0.5 to 1.5 s) must come before the other bot's own turn
    const savedDelay = process.env.BOT_MIN_DELAY_MS;
    process.env.BOT_MIN_DELAY_MS = "3000";
    try {
      await withClient(async ({ ws, gameManager, userId }) => {
        const gameId = await setupBotGameWithRules(ws, {}, 2);
        const game = gameManager.getGame(gameId)!;
        const me = game.players.find((p) => p.userId === userId)!;
        giveTurn(game, userId);
        game.direction = 1;
        // The bot that plays after me, and the other one
        const mine = game.players.findIndex((p) => p.userId === userId);
        const next = game.players[(mine + 1) % game.players.length];
        const other = game.players.find(
          (p) => p.userId !== userId && p.userId !== next.userId,
        )!;
        game.topCard = { id: "top", color: "red", value: "2" };
        game.currentColor = "red";
        me.hand = [
          { id: "me-red5", color: "red", value: "5" },
          { id: "me-blue9", color: "blue", value: "9" },
        ];
        next.hand = [
          { id: "n-g2", color: "green", value: "2" },
          { id: "n-g4", color: "green", value: "4" },
        ];
        other.hand = [
          { id: "o-red5", color: "red", value: "5" },
          { id: "o-y1", color: "yellow", value: "1" },
        ];

        const origRandom = Math.random;
        Math.random = () => 0;
        try {
          send(ws, { type: "play_card", gameId, cardId: "me-red5" });
          await waitForMessage(ws, "game_updated");
        } finally {
          Math.random = origRandom;
        }
        await sleep(2000);
        assert(
          other.hand.some((c) => c.id === "o-red5"),
          "Without the rule, the bot keeps its red 5",
        );
      });
    } finally {
      process.env.BOT_MIN_DELAY_MS = savedDelay;
    }
  }),

  // B11: the host adds a bot, a friend joins, the host leaves, the friend
  // starts. The bot is then first in the list, so it plays first: nothing
  // made it play and the game froze.
  test("e2e: a bot that starts the game plays its first turn", async () => {
    const { fastify, port, gameManager } = await buildServer();
    const host = await connectWs(
      port,
      fastify.jwt.sign({ id: uniqueUserId() }),
    );
    const friendId = uniqueUserId();
    const friend = await connectWs(port, fastify.jwt.sign({ id: friendId }));
    try {
      const roomCode = await createRoom(host.ws, 4, "B11");
      send(host.ws, { type: "add_bot", roomCode });
      await waitForMessage(host.ws, "room_updated");
      send(friend.ws, { type: "join_room", roomCode });
      await waitForMessage(friend.ws, "room_updated");
      send(host.ws, { type: "leave_room", roomCode });
      await waitForMessage(friend.ws, "room_updated");

      send(friend.ws, { type: "start_game", roomCode });
      const { gameId } = await waitForMessage(friend.ws, "game_started");
      send(friend.ws, { type: "join_game", gameId });
      await waitForMessage(friend.ws, "game_updated");

      const game = gameManager.getGame(gameId)!;
      const first = game.players.find((p) => p.isCurrentTurn)!;
      assert(
        first.userId.startsWith("bot_"),
        `The bot must start, it is ${first.userId}`,
      );

      // The bot acts within its delay (0.5 to 1.5 s in tests). Only check
      // that it did something: who plays next depends on the dealt cards (a
      // skip, a reverse or a +2 gives the turn back to the bot with 2 players)
      const moved = await waitForMessage(friend.ws, "game_updated", 3000);
      const botActed = moved.state.lastActions.some(
        (a: any) => a.userId === first.userId,
      );
      assert(
        botActed,
        `The bot must have played or drawn, actions received: ${JSON.stringify(moved.state.lastActions)}`,
      );
    } finally {
      host.ws.close();
      friend.ws.close();
      await sleep(50);
      await fastify.close();
    }
  }),
];

// ============================================================
// RUNNER
// ============================================================

async function run() {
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
