import Fastify from "fastify";
import websocket from "@fastify/websocket";
import cookie from "@fastify/cookie";
import jwt from "@fastify/jwt";
import { WebSocket } from "ws";
import { GameMode, GameStatus } from "shared";
import { GameManager } from "../src/managers/game.manager.js";
import { RoomManager } from "../src/managers/room.manager.js";
import { QueueManager } from "../src/managers/queue.manager.js";
import { isValidPlay } from "../src/engine/rules.js";

// Bots play fast in tests (the game default is 2.5 to 4.5 s)
process.env.BOT_MIN_DELAY_MS = "500";
process.env.BOT_EXTRA_DELAY_MS = "1000";

// Short delays for the tests: must be set BEFORE loading the gateway
const TICK_MS = 100;
const JOIN_TIMEOUT_MS = 500;
const GRACE_MS = 300;
process.env.MATCHMAKING_TICK_MS = String(TICK_MS);
process.env.GAME_JOIN_TIMEOUT_MS = String(JOIN_TIMEOUT_MS);
process.env.RECONNECT_GRACE_MS = String(GRACE_MS);
// playToEnd plays whole games at machine speed: far more
// than 50 messages/s per player, the anti-flood limit would cut them at random
// (it is tested with its real values in e2e-ws-session)
process.env.WS_MSG_PER_SECOND = "100000";
process.env.WS_MSG_BURST = "100000";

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
// FAKE DATABASE
// ============================================================

// Really stores the users and the matches, to check the ELOs
function createDb() {
  const users = new Map<
    string,
    { id: string; username: string; avatarUrl: string; elo: number }
  >();
  const matches: any[] = [];

  function ensure(id: string) {
    if (!users.has(id))
      users.set(id, {
        id,
        username: `user_${id}`,
        avatarUrl: `/avatars/${id}.png`,
        elo: 1000,
      });
    return users.get(id)!;
  }

  const prisma = {
    user: {
      findUnique: async ({ where }: any) => {
        // The "ghost_..." ids simulate a user deleted from the database
        if (where.id.startsWith("ghost")) return null;
        return { ...ensure(where.id) };
      },
      findMany: async ({ where }: any) =>
        (where.id.in as string[])
          .filter((id) => users.has(id))
          .map((id) => ({ id, elo: users.get(id)!.elo })),
      update: async ({ where, data }: any) => {
        const u = ensure(where.id);
        Object.assign(u, data);
        return { ...u };
      },
    },
    match: {
      create: async ({ data }: any) => {
        matches.push(data);
        return data;
      },
    },
    $transaction: async (ops: Promise<unknown>[]) => Promise.all(ops),
  };

  return {
    prisma,
    users,
    matches,
    setElo(id: string, elo: number) {
      ensure(id).elo = elo;
    },
    elo(id: string) {
      return ensure(id).elo;
    },
  };
}

// ============================================================
// HELPERS
// ============================================================

async function buildServer() {
  const fastify = Fastify({ logger: false });
  const gameManager = new GameManager();
  const roomManager = new RoomManager();
  const queueManager = new QueueManager();
  const db = createDb();
  const sockets: WebSocket[] = [];

  fastify.register(cookie);
  fastify.register(jwt, { secret: JWT_SECRET });

  fastify.decorate("prisma", db.prisma as any);
  fastify.decorate("gameManager", gameManager);
  fastify.decorate("roomManager", roomManager);
  fastify.decorate("queueManager", queueManager);

  fastify.register(websocket);
  fastify.register(gameGateway);

  await fastify.listen({ port: 0, host: "127.0.0.1" });
  const address = fastify.server.address();
  const port = typeof address === "object" ? address!.port : 0;

  return { fastify, port, gameManager, roomManager, queueManager, db, sockets };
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

// failOnError: rejects as soon as an error arrives. Turn it off for long
// waits (game end, ELO), which must not fail on a refused move.
function waitForMessage(
  ws: WebSocket,
  type: string,
  timeoutMs = 5000,
  failOnError = true,
): Promise<any> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.off("message", handler);
      reject(new Error(`Timeout waiting for "${type}"`));
    }, timeoutMs);
    const handler = (data: any) => {
      const msg = JSON.parse(data.toString());
      if (failOnError && msg.type === "error" && type !== "error") {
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
  await sleep(100);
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

interface Player {
  id: string;
  ws: WebSocket;
}

// Connects a player, gives them an ELO and puts them in the queue
async function queuePlayer(server: Server, elo = 1000): Promise<Player> {
  const id = uniqueUserId();
  server.db.setElo(id, elo);
  const ws = await connectUser(server, id);
  send(ws, { type: "join_queue" });
  await waitForMessage(ws, "queue_joined");
  return { id, ws };
}

// Puts several players in the queue and waits until they all receive match_found
async function queueAndMatch(server: Server, elos: number[]) {
  const players: Player[] = [];
  for (const elo of elos) players.push(await queuePlayer(server, elo));
  const found = await Promise.all(
    players.map((p) => waitForMessage(p.ws, "match_found", 3000)),
  );
  return { players, found, gameId: found[0].gameId as string };
}

// Makes all the players join the game
async function joinAll(players: Player[], gameId: string) {
  for (const p of players) {
    send(p.ws, { type: "join_game", gameId });
    await waitForMessage(p.ws, "game_updated");
  }
}

// Waits for the next game_updated or the next error on this socket
function nextUpdateOrError(ws: WebSocket, timeoutMs = 5000): Promise<any> {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      ws.off("message", handler);
      reject(new Error("Timeout waiting for game_updated"));
    }, timeoutMs);
    const handler = (data: any) => {
      const msg = JSON.parse(data.toString());
      if (msg.type === "game_updated" || msg.type === "error") {
        clearTimeout(timeout);
        ws.off("message", handler);
        resolve(msg);
      }
    };
    ws.on("message", handler);
  });
}

// Plays the game to the end: each player plays the first card the engine
// accepts (same rule as the server), otherwise draws. If a move is refused, they draw.
async function playToEnd(server: Server, players: Player[], gameId: string) {
  const byId = new Map(players.map((p) => [p.id, p.ws]));
  for (let turn = 0; turn < 3000; turn++) {
    const game = server.gameManager.getGame(gameId);
    if (!game || game.status === GameStatus.FINISHED) return;

    const current = game.players.find((p) => p.isCurrentTurn);
    if (!current) return;
    const ws = byId.get(current.userId)!;

    const card = current.hand.find((c) =>
      isValidPlay(
        c,
        game.topCard,
        game.currentColor,
        game.pendingDrawCount,
        game.settings.stacking,
      ),
    );

    let reply: any;
    if (card) {
      const response = nextUpdateOrError(ws);
      send(ws, {
        type: "play_card",
        gameId,
        cardId: card.id,
        ...(card.color === "wild" ? { chosenColor: "red" } : {}),
      });
      reply = await response;
    }

    if (!card || reply?.type === "error") {
      const response = nextUpdateOrError(ws);
      send(ws, { type: "draw_card", gameId });
      const drawReply = await response;
      if (drawReply.type === "error") {
        throw new Error(
          `Draw refused for ${current.userId} : ${drawReply.message}`,
        );
      }
    }
  }
  throw new Error("The game did not end within 3000 moves");
}

// ============================================================
// TESTS
// ============================================================

const tests = [
  // ---------------- Entering and leaving the queue ----------------

  test("queue: join_queue answers queue_joined with the player's ELO", async () => {
    await withServer(async (server) => {
      const id = uniqueUserId();
      server.db.setElo(id, 1337);
      const ws = await connectUser(server, id);

      send(ws, { type: "join_queue" });
      const msg = await waitForMessage(ws, "queue_joined");

      assert(msg.elo === 1337, `The ELO must be 1337, is ${msg.elo}`);
      assert(server.queueManager.has(id), "The player must be in the queue");
    });
  }),

  test("queue: a new player starts at 1000", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId());
      send(ws, { type: "join_queue" });
      const msg = await waitForMessage(ws, "queue_joined");
      assert(msg.elo === 1000, `The starting ELO must be 1000, is ${msg.elo}`);
    });
  }),

  test("queue: refuses to join twice", async () => {
    await withServer(async (server) => {
      const p = await queuePlayer(server);
      send(p.ws, { type: "join_queue" });
      const err = await waitForMessage(p.ws, "error");
      assert(
        err.message === "Already in queue",
        `Unexpected message: ${err.message}`,
      );
      assert(
        server.queueManager.size() === 1,
        "The player must be in the queue only once",
      );
    });
  }),

  test("queue: leave_queue answers queue_left and removes the player", async () => {
    await withServer(async (server) => {
      const p = await queuePlayer(server);
      send(p.ws, { type: "leave_queue" });
      await waitForMessage(p.ws, "queue_left");
      assert(
        !server.queueManager.has(p.id),
        "The player must no longer be in the queue",
      );
    });
  }),

  test("queue: leave_queue without being in the queue → error", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId());
      send(ws, { type: "leave_queue" });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Not in queue",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  test("queue: can come back to the queue after leaving it", async () => {
    await withServer(async (server) => {
      const p = await queuePlayer(server);
      send(p.ws, { type: "leave_queue" });
      await waitForMessage(p.ws, "queue_left");
      send(p.ws, { type: "join_queue" });
      await waitForMessage(p.ws, "queue_joined");
      assert(
        server.queueManager.has(p.id),
        "The player must be back in the queue",
      );
    });
  }),

  test("queue: a user missing from the database is refused", async () => {
    await withServer(async (server) => {
      // Since the session check (audit F-07), the token of an account
      // missing from the database is refused on connection, before any queue
      const token = server.fastify.jwt.sign({ id: uniqueUserId("ghost") });
      const { ws, firstMsg } = await connectWs(server.port, token);
      server.sockets.push(ws);
      assert(
        firstMsg.type === "error" && firstMsg.message === "Invalid token",
        `Unexpected message: ${JSON.stringify(firstMsg)}`,
      );
      assert(server.queueManager.size() === 0, "The queue must stay empty");
    });
  }),

  test("queue: disconnecting removes the player from the queue", async () => {
    await withServer(async (server) => {
      const p = await queuePlayer(server);
      await closeWs(p.ws);
      assert(
        !server.queueManager.has(p.id),
        "The disconnected player must leave the queue",
      );
    });
  }),

  test("queue: refuses a player already in a game", async () => {
    await withServer(async (server) => {
      // A classic game against a bot, through a room
      const id = uniqueUserId();
      const ws = await connectUser(server, id);
      send(ws, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 2,
        name: "r",
      });
      const room = await waitForMessage(ws, "room_updated");
      send(ws, { type: "add_bot", roomCode: room.room.code });
      await waitForMessage(ws, "room_updated");
      send(ws, { type: "start_game", roomCode: room.room.code });
      const started = await waitForMessage(ws, "game_started");
      send(ws, { type: "join_game", gameId: started.gameId });
      await waitForMessage(ws, "game_updated");

      send(ws, { type: "join_queue" });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Already in a game",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  // ---------------- Making games ----------------

  test("match: 4 players of the same level → a 4-player game", async () => {
    await withServer(async (server) => {
      const { players, found } = await queueAndMatch(
        server,
        [1000, 1010, 1020, 990],
      );

      const gameIds = new Set(found.map((m) => m.gameId));
      assert(gameIds.size === 1, "The 4 players must be in the same game");
      for (const m of found) {
        assert(
          m.players.length === 4,
          `match_found must list 4 players, lists ${m.players.length}`,
        );
      }
      assert(
        server.queueManager.size() === 0,
        "The queue must be empty after the match",
      );
      for (const p of players) {
        assert(
          !server.queueManager.has(p.id),
          `${p.id} must have left the queue`,
        );
      }
    });
  }),

  test("match: match_found reaches all the player's tabs", async () => {
    await withServer(async (server) => {
      // The first player has a second tab open, which asked for nothing
      const first = await queuePlayer(server);
      const otherTab = await connectUser(server, first.id);
      const pending = waitForMessage(otherTab, "match_found", 3000);
      const others = [];
      for (let i = 0; i < 3; i++) others.push(await queuePlayer(server));

      const found = await waitForMessage(first.ws, "match_found", 3000);
      const onOtherTab = await pending;
      assert(
        onOtherTab.gameId === found.gameId,
        "The second tab must receive the same game",
      );
      for (const p of [first, ...others]) await closeWs(p.ws);
      await closeWs(otherTab);
    });
  }),

  test("match: closing a tab leaves the player in the queue", async () => {
    await withServer(async (server) => {
      const first = await queuePlayer(server);
      const otherTab = await connectUser(server, first.id);
      await closeWs(otherTab);
      assert(
        server.queueManager.has(first.id),
        "The player must stay in the queue",
      );

      const others = [];
      for (let i = 0; i < 3; i++) others.push(await queuePlayer(server));
      const found = await waitForMessage(first.ws, "match_found", 3000);
      assert(typeof found.gameId === "string", "The player must be matched");
      for (const p of [first, ...others]) await closeWs(p.ws);
    });
  }),

  test("match: the ranked game holds the players' avatars", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      const game = server.gameManager.getGame(gameId)!;
      for (const p of players) {
        const inGame = game.players.find((g) => g.userId === p.id)!;
        assert(
          inGame.avatarUrl === `/avatars/${p.id}.png`,
          `avatar of ${p.id}, got ${inGame.avatarUrl}`,
        );
      }
    });
  }),

  test("match: match_found holds the usernames and the ELOs", async () => {
    await withServer(async (server) => {
      const elos = [1000, 1030, 1060, 970];
      const { players, found } = await queueAndMatch(server, elos);

      for (let i = 0; i < players.length; i++) {
        const listed = found[0].players.find(
          (x: any) => x.id === players[i].id,
        );
        assert(listed !== undefined, `${players[i].id} must be listed`);
        assert(listed.username === `user_${players[i].id}`, "Wrong username");
        assert(listed.elo === elos[i], `Wrong ELO for ${players[i].id}`);
      }
    });
  }),

  test("match: the created game is ranked with the 4 players", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      const game = server.gameManager.getGame(gameId);

      assert(game !== undefined, "The game must exist");
      assert(
        game!.mode === GameMode.RANKED,
        `The mode must be ranked, is ${game!.mode}`,
      );
      assert(game!.players.length === 4, "The game must have 4 players");
      for (const p of players) {
        assert(
          game!.players.some((x) => x.userId === p.id),
          `${p.id} must be in the game`,
        );
      }
      assert(
        !game!.players.some((x) => x.userId.startsWith("bot_")),
        "There must never be a bot in ranked",
      );
    });
  }),

  test("match: 3 players who just arrived → no game", async () => {
    await withServer(async (server) => {
      const players: Player[] = [];
      for (const elo of [1000, 1010, 1020])
        players.push(await queuePlayer(server, elo));

      const msgs = await collect(players[0].ws, TICK_MS * 5);
      assert(
        !msgs.some((m) => m.type === "match_found"),
        "They must wait for a 4th player",
      );
      assert(
        server.queueManager.size() === 3,
        "The 3 players must stay in the queue",
      );
    });
  }),

  test("match: ELOs too far apart are not put together", async () => {
    await withServer(async (server) => {
      const players: Player[] = [];
      for (const elo of [1000, 1010, 1020, 1500])
        players.push(await queuePlayer(server, elo));

      const msgs = await collect(players[0].ws, TICK_MS * 5);
      assert(
        !msgs.some((m) => m.type === "match_found"),
        "The player at 1500 must not complete the game",
      );
      assert(
        server.queueManager.size() === 4,
        "The 4 players must stay in the queue",
      );
    });
  }),

  test("match: a player who left the queue before the tick is not taken", async () => {
    await withServer(async (server) => {
      const players: Player[] = [];
      for (let i = 0; i < 3; i++) players.push(await queuePlayer(server));

      // The 4th one joins then leaves right away
      const quitter = uniqueUserId();
      const ws = await connectUser(server, quitter);
      send(ws, { type: "join_queue" });
      await waitForMessage(ws, "queue_joined");
      send(ws, { type: "leave_queue" });
      await waitForMessage(ws, "queue_left");

      const msgs = await collect(players[0].ws, TICK_MS * 5);
      assert(
        !msgs.some((m) => m.type === "match_found"),
        "Only 3 players are left: no game",
      );
    });
  }),

  test("match: 8 players → two separate games", async () => {
    await withServer(async (server) => {
      const players: Player[] = [];
      for (let i = 0; i < 8; i++)
        players.push(await queuePlayer(server, 1000 + i * 5));

      const found = await Promise.all(
        players.map((p) => waitForMessage(p.ws, "match_found", 3000)),
      );
      const gameIds = new Set(found.map((m) => m.gameId));
      assert(gameIds.size === 2, `Must form 2 games, formed ${gameIds.size}`);

      for (const gameId of gameIds) {
        const count = found.filter((m) => m.gameId === gameId).length;
        assert(count === 4, `Each game must have 4 players, has ${count}`);
      }
      assert(server.queueManager.size() === 0, "The queue must be empty");
    });
  }),

  test("match: the matched players can join the game", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      for (const p of players) {
        send(p.ws, { type: "join_game", gameId });
        const state = await waitForMessage(p.ws, "game_updated");
        assert(
          state.state.mode === GameMode.RANKED,
          "The state must be ranked",
        );
        const me = state.state.players.find((x: any) => x.userId === p.id);
        assert(
          me.hand.every((c: any) => c.id !== ""),
          "The player must see their cards",
        );
      }
    });
  }),

  test("match: a matched player cannot come back to the queue", async () => {
    await withServer(async (server) => {
      const { players } = await queueAndMatch(server, [1000, 1000, 1000, 1000]);
      send(players[0].ws, { type: "join_queue" });
      const err = await waitForMessage(players[0].ws, "error");
      assert(
        err.message === "Already in a game",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  // ---------------- Game abandoned before it starts ----------------

  test("match: if nobody joins, the game is cancelled without touching the ELO", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1100, 1050, 1020],
      );
      const elosBefore = players.map((p) => server.db.elo(p.id));

      await sleep(JOIN_TIMEOUT_MS + 300);

      assert(
        server.gameManager.getGame(gameId) === undefined,
        "The game must be deleted",
      );
      assert(server.db.matches.length === 0, "No match must be saved");
      players.forEach((p, i) =>
        assert(
          server.db.elo(p.id) === elosBefore[i],
          `The ELO of ${p.id} must not change`,
        ),
      );

      // They can search again
      send(players[0].ws, { type: "join_queue" });
      await waitForMessage(players[0].ws, "queue_joined");
    });
  }),

  test("match: if at least one player joins, the game is not cancelled", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      send(players[0].ws, { type: "join_game", gameId });
      await waitForMessage(players[0].ws, "game_updated");

      await sleep(JOIN_TIMEOUT_MS + 300);
      assert(
        server.gameManager.getGame(gameId) !== undefined,
        "The game must go on",
      );
    });
  }),

  // ---------------- Ranked only goes through the queue ----------------

  test("ranked: creating a ranked room over WebSocket is refused", async () => {
    await withServer(async (server) => {
      const ws = await connectUser(server, uniqueUserId());
      send(ws, {
        type: "create_room",
        mode: GameMode.RANKED,
        maxPlayers: 4,
        name: "r",
      });
      const err = await waitForMessage(ws, "error");
      assert(
        err.message === "Ranked games are only available through matchmaking",
        `Unexpected message: ${err.message}`,
      );
    });
  }),

  // ---------------- Game end and ELO ----------------

  test("elo: full ranked game → elo_updated received by everyone", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      await joinAll(players, gameId);

      const updates = Promise.all(
        players.map((p) => waitForMessage(p.ws, "elo_updated", 30000, false)),
      );
      await playToEnd(server, players, gameId);
      const received = await updates;

      for (const msg of received) {
        assert(
          msg.changes.length === 4,
          `elo_updated must hold 4 players, has ${msg.changes.length}`,
        );
      }
    });
  }),

  test("elo: the new ELOs are saved in the database", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      await joinAll(players, gameId);

      const update = waitForMessage(players[0].ws, "elo_updated", 30000, false);
      await playToEnd(server, players, gameId);
      const msg = await update;

      for (const c of msg.changes) {
        assert(
          server.db.elo(c.userId) === c.newElo,
          `In the database, ${c.userId} has ${server.db.elo(c.userId)} instead of ${c.newElo}`,
        );
        assert(c.oldElo === 1000, `oldElo must be 1000 for ${c.userId}`);
      }
    });
  }),

  test("elo: the 1st gains, the last loses, and the points balance out", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      await joinAll(players, gameId);

      const update = waitForMessage(players[0].ws, "elo_updated", 30000, false);
      await playToEnd(server, players, gameId);
      const msg = await update;

      const match = server.db.matches[0];
      const first = msg.changes.find((c: any) => c.userId === match.ranking[0]);
      const last = msg.changes.find((c: any) => c.userId === match.ranking[3]);
      assert(first.newElo > first.oldElo, "The 1st must gain points");
      assert(last.newElo < last.oldElo, "The last must lose points");

      const sum = msg.changes.reduce(
        (s: number, c: any) => s + (c.newElo - c.oldElo),
        0,
      );
      assert(
        Math.abs(sum) <= 2,
        `Gains and losses must balance out (sum ${sum})`,
      );
    });
  }),

  test("history: the ranked match keeps the usernames and the ELO changes", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        // Close enough to be put together right away (+-100)
        [1000, 1020, 1040, 1060],
      );
      await joinAll(players, gameId);
      const ended = waitForMessage(players[0].ws, "game_ended", 30000, false);
      await playToEnd(server, players, gameId);
      await ended;
      await sleep(100);

      const match = server.db.matches[0];
      assert(
        match.playerNames.length === 4 &&
          match.players.every(
            (id: string, i: number) => match.playerNames[i] === `user_${id}`,
          ),
        `usernames in player order, got ${JSON.stringify(match.playerNames)}`,
      );
      assert(match.eloChanges.length === 4, "one change per player");
      for (const change of match.eloChanges) {
        const now = server.db.users.get(change.userId)!.elo;
        assert(
          change.newElo === now,
          `newElo (${change.newElo}) = saved ELO (${now})`,
        );
      }
      const first = match.eloChanges.find(
        (c: any) => c.userId === match.ranking[0],
      );
      assert(first.newElo > first.oldElo, "the 1st gains points");
    });
  }),

  test("elo: the ranked match is saved with the right winner", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      await joinAll(players, gameId);

      const ended = waitForMessage(players[0].ws, "game_ended", 30000, false);
      await playToEnd(server, players, gameId);
      const endMsg = await ended;
      await sleep(100);

      assert(server.db.matches.length === 1, "A match must be saved");
      const match = server.db.matches[0];
      assert(match.mode === GameMode.RANKED, "The match must be ranked");
      assert(
        match.ranking.length === 4,
        `The ranking must have 4 players, has ${match.ranking.length}`,
      );
      assert(
        match.winnerId === match.ranking[0],
        `The saved winner (${match.winnerId}) must be the 1st of the ranking (${match.ranking[0]})`,
      );
      assert(
        endMsg.winnerId === match.ranking[0],
        `game_ended must announce the 1st of the ranking, announces ${endMsg.winnerId}`,
      );
    });
  }),

  test("elo: the game is deleted after the end", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      await joinAll(players, gameId);

      const update = waitForMessage(players[0].ws, "elo_updated", 30000, false);
      await playToEnd(server, players, gameId);
      await update;
      await sleep(100);

      assert(
        server.gameManager.getGame(gameId) === undefined,
        "The game must be deleted",
      );
      send(players[0].ws, { type: "join_queue" });
      await waitForMessage(players[0].ws, "queue_joined");
    });
  }),

  test("elo: forfeit → the one who stays wins, the ones who leave lose", async () => {
    await withServer(async (server) => {
      const { players, gameId } = await queueAndMatch(
        server,
        [1000, 1000, 1000, 1000],
      );
      await joinAll(players, gameId);

      const [stayer, ...leavers] = players;
      const update = waitForMessage(stayer.ws, "elo_updated", 5000, false);
      for (const p of leavers) await closeWs(p.ws);
      const msg = await update;

      const stayerChange = msg.changes.find((c: any) => c.userId === stayer.id);
      assert(
        stayerChange.newElo > stayerChange.oldElo,
        `The one who stays must gain points (${stayerChange.oldElo} → ${stayerChange.newElo})`,
      );
      for (const p of leavers) {
        const c = msg.changes.find((x: any) => x.userId === p.id);
        assert(c.newElo < c.oldElo, `${p.id} left and must lose points`);
      }
    });
  }),

  test("elo: a classic game does not change the ELO", async () => {
    await withServer(async (server) => {
      const idA = uniqueUserId();
      const idB = uniqueUserId();
      server.db.setElo(idA, 1200);
      server.db.setElo(idB, 1200);
      const wsA = await connectUser(server, idA);
      const wsB = await connectUser(server, idB);

      send(wsA, {
        type: "create_room",
        mode: GameMode.CLASSIC,
        maxPlayers: 2,
        name: "c",
      });
      const room = await waitForMessage(wsA, "room_updated");
      send(wsB, { type: "join_room", roomCode: room.room.code });
      await waitForMessage(wsB, "room_updated");

      const startedA = waitForMessage(wsA, "game_started");
      const startedB = waitForMessage(wsB, "game_started");
      send(wsA, { type: "start_game", roomCode: room.room.code });
      const { gameId } = await startedA;
      await startedB;
      send(wsA, { type: "join_game", gameId });
      await waitForMessage(wsA, "game_updated");
      send(wsB, { type: "join_game", gameId });
      await waitForMessage(wsB, "game_updated");

      // A forfeits: the game ends after the grace delay
      const msgsB = collect(wsB, GRACE_MS + 800);
      await closeWs(wsA);
      const received = await msgsB;

      assert(
        received.some((m) => m.type === "game_ended"),
        "The game must end",
      );
      assert(
        !received.some((m) => m.type === "elo_updated"),
        "No elo_updated in classic",
      );
      assert(
        server.db.elo(idA) === 1200 && server.db.elo(idB) === 1200,
        "The ELOs must not change",
      );

      const match = server.db.matches[0];
      assert(
        match.winnerId === idB,
        `B must be saved as the winner, winner = ${match.winnerId}`,
      );
    });
  }),
];

// ============================================================
// RUNNER
// ============================================================

// Safety net: a rejected promise that nobody listens to must not kill the process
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
