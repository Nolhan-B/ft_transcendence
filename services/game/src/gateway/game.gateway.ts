import { FastifyInstance } from "fastify";
import { WebSocket } from "ws";
import {
  isSessionCurrent,
  GameMode,
  GameStatus,
  type ServerEvent,
  isSameOrigin,
  createMessageLimiter,
} from "shared";
import { RawData } from "ws";
import { InternalGameState } from "../engine/game-state.js";
import {
  sendError,
  validateMessage,
  filterStateForPlayer,
  toRoomInfo,
  filterStateForSpectator,
  NO_LIVE_STATE,
  type LiveState,
  unoKey,
} from "./utils.js";
import {
  handleJoinGame,
  handlePlayCard,
  handleDrawCard,
  handleCallUno,
  handleCatchUno,
  handleChallengeBluff,
  handleAcceptWildDraw4,
  handleSpectateGame,
  handleLeaveSpectate,
} from "./handlers/game/index.js";
import {
  handleCreateRoom,
  handleJoinRoom,
  handleLeaveRoom,
  handleInviteToRoom,
  handleUpdateRoom,
  handleStartGame,
  handleAddBot,
  handleRemoveBot,
} from "./handlers/room/index.js";
import { handleChatMessage } from "./handlers/chat/index.js";
import type { GatewayContext } from "./types.js";
import {
  advanceToNextPlayer,
  finishPlayer,
  recordAction,
} from "../engine/game-state.js";
import {
  continueTurn,
  scheduleBotTurnIfNeeded,
} from "./handlers/game/bot-turn.js";
import { handleJoinQueue } from "./handlers/matchmaking/join-queue.js";
import { handleLeaveQueue } from "./handlers/matchmaking/leave-queue.js";
import { findMatch } from "../engine/matchmaking.js";
import { computeEloChanges } from "../engine/elo.js";

// Ping every socket at this interval. Without traffic, the gateway (nginx,
// proxy_read_timeout 600s) cuts the connection: a player waiting in
// a room used to lose it (the room is deleted when the socket closes).
// A socket that did not answer the previous ping is dead: we close it.
const HEARTBEAT_MS = Number(process.env.HEARTBEAT_MS) || 30_000;
// Messages per second and burst allowed on a socket. A human is far
// below that; tests that play whole games at full speed raise them.
const WS_MSG_PER_SECOND = Number(process.env.WS_MSG_PER_SECOND) || 50;
const WS_MSG_BURST = Number(process.env.WS_MSG_BURST) || 200;

const TURN_TIMEOUT_MS = Number(process.env.TURN_TIMEOUT_MS) || 20000;
const MAX_AFK_COUNT = 2;

const rooms: Map<
  string,
  Set<{ socket: WebSocket; userId: string }>
> = new Map();
const roomSockets: Map<
  string,
  Set<{ socket: WebSocket; userId: string }>
> = new Map();
// All the open sockets of a player: one per tab or device
const connectedUser: Map<string, Set<WebSocket>> = new Map();

function sendToUser(userId: string, event: string): void {
  for (const ws of connectedUser.get(userId) ?? []) {
    if (ws.readyState === WebSocket.OPEN) ws.send(event);
  }
}
const chatLogs: Map<
  string,
  { userId: string; username: string; content: string; time: string }[]
> = new Map();
const moveLogs: Map<
  string,
  {
    userId: string;
    action: string;
    cardId?: string;
    cardColor?: string;
    cardValue?: string;
    chosenColor?: string;
    time: string;
  }[]
> = new Map();
const unoTimers: Map<string, NodeJS.Timeout> = new Map();
const bluffTimers: Map<string, NodeJS.Timeout> = new Map();
const turnTimers: Map<string, NodeJS.Timeout> = new Map();
// End time of the running timer, per game (to send the time left)
const turnDeadlines: Map<string, number> = new Map();
const afkCounts: Map<string, number> = new Map();

const spectators: Map<
  string,
  Set<{ socket: WebSocket; userId: string }>
> = new Map();

const disconnectTimers: Map<string, NodeJS.Timeout> = new Map();
const RECONNECT_GRACE_MS = Number(process.env.RECONNECT_GRACE_MS) || 30000;

const MATCHMAKING_TICK_MS = Number(process.env.MATCHMAKING_TICK_MS) || 2000;
const GAME_JOIN_TIMEOUT_MS = Number(process.env.GAME_JOIN_TIMEOUT_MS) || 15000;

export default async function gameGateway(fastify: FastifyInstance) {
  const manager = fastify.gameManager;
  const roomManager = fastify.roomManager;
  const queueManager = fastify.queueManager;

  function broadCastToRoom(
    gameId: string,
    event: ServerEvent,
    excludeUserId?: string,
  ): void {
    const data = JSON.stringify(event);

    const room = rooms.get(gameId);
    if (room) {
      for (const client of room) {
        if (client.userId !== excludeUserId) {
          client.socket.send(data);
        }
      }
    }

    const watchers = spectators.get(gameId);
    if (watchers) {
      for (const client of watchers) {
        if (client.socket.readyState === WebSocket.OPEN) {
          client.socket.send(data);
        }
      }
    }
  }

  // Fields computed when sending (timers, sockets)
  function liveState(game: InternalGameState): LiveState {
    if (game.status === GameStatus.FINISHED) return NO_LIVE_STATE;
    const current = game.players.find((p) => p.isCurrentTurn);
    const deadline = turnDeadlines.get(game.id);
    const bluff = game.lastWildDraw4;
    // No timer shown for a bot (it plays after a short delay), nor
    // during a pending +4: then the bluff delay is what counts
    const timed =
      current !== undefined &&
      !current.userId.startsWith("bot_") &&
      deadline !== undefined &&
      !bluff;
    return {
      ...NO_LIVE_STATE,
      turnTimeLeftMs: timed ? Math.max(0, deadline - Date.now()) : null,
      turnDurationMs: TURN_TIMEOUT_MS,
      // Socket closed, reconnection delay running (not removed yet)
      reconnecting: game.players
        .filter(
          (p) =>
            !p.disconnected && disconnectTimers.has(`${game.id}:${p.userId}`),
        )
        .map((p) => p.userId),
      // At 1 card, UNO not called, window still open
      unoVulnerable: game.players
        .filter(
          (p) =>
            !p.disconnected &&
            p.hand.length === 1 &&
            unoTimers.has(unoKey(game.id, p.userId)),
        )
        .map((p) => p.userId),
      // Public version: without hadMatchingColor, which must stay secret
      pendingWildDraw4:
        bluff && current
          ? {
              playerId: bluff.playerId,
              targetId: current.userId,
              timeLeftMs:
                bluff.expiresAt !== undefined
                  ? Math.max(0, bluff.expiresAt - Date.now())
                  : 0,
            }
          : null,
    };
  }

  function broadCastStateToRoom(
    gameId: string,
    state: InternalGameState,
  ): void {
    // Actions recorded since the last send become lastActions. If nothing
    // is new, lastActions stays the last batch (same seq: the client ignores it)
    if (state.pendingActions.length > 0) {
      state.lastActions = state.pendingActions;
      state.pendingActions = [];
    }
    const live = liveState(state);
    const room = rooms.get(gameId);
    if (room) {
      for (const client of room) {
        const playerGameState = filterStateForPlayer(
          state,
          client.userId,
          live,
        );
        client.socket.send(
          JSON.stringify({ type: "game_updated", state: playerGameState }),
        );
      }
    }

    const watchers = spectators.get(gameId);
    if (watchers) {
      const data = JSON.stringify({
        type: "game_updated",
        state: filterStateForSpectator(state, live),
      });
      for (const client of watchers) {
        if (client.socket.readyState === WebSocket.OPEN) {
          client.socket.send(data);
        }
      }
    }
  }

  function broadcastToRoomSockets(roomCode: string, event: ServerEvent): void {
    const sockets = roomSockets.get(roomCode);
    if (!sockets) return;
    const data = JSON.stringify(event);
    for (const client of sockets) {
      if (client.socket.readyState === WebSocket.OPEN) {
        client.socket.send(data);
      }
    }
  }

  // ctx is used to restart the bot when the timer hands it the turn
  function startTurnTimer(gameId: string, ctx: GatewayContext): void {
    if (turnTimers.has(gameId)) {
      clearTimeout(turnTimers.get(gameId));
    }
    const game = manager.getGame(gameId);
    if (!game || game.status === GameStatus.FINISHED) return;
    const currentPlayer = game.players.find((p) => p.isCurrentTurn);
    if (!currentPlayer) return;

    const timer = setTimeout(async () => {
      turnTimers.delete(gameId);
      turnDeadlines.delete(gameId);
      const game = manager.getGame(gameId);
      if (!game || game.status === GameStatus.FINISHED) return;
      const room = rooms.get(gameId);
      if (!room || room.size === 0) return;
      const currentPlayer = game.players.find((p) => p.isCurrentTurn);
      if (!currentPlayer) return;

      // A +4 is waiting for an answer: the bluff timer decides
      if (game.lastWildDraw4) {
        startTurnTimer(gameId, ctx);
        return;
      }

      // Stale timer firing on a bot's turn: we do not count it as AFK,
      // we restart it (safety net if its move never went out)
      if (currentPlayer.userId.startsWith("bot_")) {
        scheduleBotTurnIfNeeded(ctx, game, gameId);
        startTurnTimer(gameId, ctx);
        return;
      }

      const afkKey = `${gameId}:${currentPlayer.userId}`;
      const count = (afkCounts.get(afkKey) ?? 0) + 1;
      afkCounts.set(afkKey, count);

      if (count >= MAX_AFK_COUNT) {
        currentPlayer.disconnected = true;
        recordAction(game, {
          type: "player_kicked",
          userId: currentPlayer.userId,
          reason: "afk",
          auto: true,
        });
        const activePlayers = game.players.filter((p) => !p.disconnected);
        if (activePlayers.length <= 1) {
          await endGame(gameId, game);
          return;
        }
        broadCastToRoom(gameId, {
          type: "player_left",
          userId: currentPlayer.userId,
          reason: "afk",
        });
        advanceToNextPlayer(game);
        game.drawPileCount = game.drawPile.length;
      } else {
        manager.drawCard(gameId, currentPlayer.userId, true);
      }

      // The next player may be a bot: it must play, not wait for the timer.
      // Before sending, so the state holds the new timer
      continueTurn(ctx, game);
      broadCastStateToRoom(gameId, game);
    }, TURN_TIMEOUT_MS);

    turnTimers.set(gameId, timer);
    turnDeadlines.set(gameId, Date.now() + TURN_TIMEOUT_MS);
  }

  // Updates the ELO of the players of a ranked game, and returns the
  // changes for the history
  async function updateElo(
    game: InternalGameState,
  ): Promise<{ userId: string; oldElo: number; newElo: number }[]> {
    const ranked = [...game.ranking];
    for (const p of game.players) {
      if (!ranked.includes(p.userId) && !p.disconnected) ranked.push(p.userId);
    }
    for (const p of game.players) {
      if (!ranked.includes(p.userId)) ranked.push(p.userId);
    }

    const users = await fastify.prisma.user.findMany({
      where: { id: { in: ranked } },
      select: { id: true, elo: true },
    });
    const eloById = new Map(users.map((u) => [u.id, u.elo]));

    const abandoned = game.players
      .filter((p) => p.disconnected && !game.ranking.includes(p.userId))
      .map((p) => p.userId);

    const changes = computeEloChanges(
      ranked
        .filter((id) => eloById.has(id))
        .map((id) => ({ userId: id, elo: eloById.get(id)! })),
      abandoned,
    );

    await fastify.prisma.$transaction(
      changes.map((c) =>
        fastify.prisma.user.update({
          where: { id: c.userId },
          data: { elo: c.newElo },
        }),
      ),
    );

    broadCastToRoom(game.id, { type: "elo_updated", changes });
    return changes;
  }

  async function endGame(
    gameId: string,
    game: InternalGameState,
  ): Promise<void> {
    // Ended by a move (last card): the final state was already broadcast by the
    // handler. Ended by forfeit or AFK: not yet, we do it below
    const finalStateSent = game.status === GameStatus.FINISHED;
    game.status = GameStatus.FINISHED;
    if (turnTimers.has(gameId)) {
      clearTimeout(turnTimers.get(gameId));
      turnTimers.delete(gameId);
    }
    turnDeadlines.delete(gameId);
    for (const [key, timer] of disconnectTimers) {
      if (key.startsWith(`${gameId}:`)) {
        clearTimeout(timer);
        disconnectTimers.delete(key);
      }
    }
    for (const key of afkCounts.keys()) {
      if (key.startsWith(`${gameId}:`)) afkCounts.delete(key);
    }
    for (const [key, timer] of unoTimers) {
      if (key.startsWith(`${gameId}:`)) {
        clearTimeout(timer);
        unoTimers.delete(key);
      }
    }
    if (bluffTimers.has(gameId)) {
      clearTimeout(bluffTimers.get(gameId));
      bluffTimers.delete(gameId);
    }
    if (!game.winnerId) {
      const activePlayers = game.players.filter((p) => !p.disconnected);
      // Game ended by forfeits: the last player still in the game ranks
      // right after those who already finished (in ranked, a player may have finished before)
      const last = activePlayers.length === 1 ? activePlayers[0] : null;
      if (last && !game.ranking.includes(last.userId)) {
        finishPlayer(game, last.userId);
      }
      game.winnerId = game.ranking[0] ?? null;
    }
    game.lastWildDraw4 = undefined;
    // Final state (full ranking, winner, player_finished) before game_ended
    if (!finalStateSent || game.pendingActions.length > 0) {
      broadCastStateToRoom(gameId, game);
    }
    broadCastToRoom(gameId, {
      type: "game_ended",
      winnerId: game.winnerId ?? "",
      ranking: game.ranking,
    });
    // A database error must neither crash the service
    // (endGame is often called from a setTimeout), nor leave the game in memory
    try {
      const eloChanges =
        game.mode === GameMode.RANKED ? await updateElo(game) : [];
      await fastify.prisma.match.create({
        data: {
          mode: game.mode,
          players: game.players.map((p) => p.userId),
          playerNames: game.players.map((p) => p.username),
          eloChanges,
          ranking: game.ranking,
          winnerId: game.winnerId ?? "",
          chatLog: chatLogs.get(gameId) ?? [],
          moveLog: moveLogs.get(gameId) ?? [],
          // Without this, startedAt took the default now() when saved,
          // the same as endedAt: the game duration was always 0
          startedAt: game.startedAt,
          endedAt: new Date(),
        },
      });
    } catch (err) {
      fastify.log.error({ err, gameId }, "Failed to save game result");
    } finally {
      chatLogs.delete(gameId);
      moveLogs.delete(gameId);
      rooms.delete(gameId);
      spectators.delete(gameId);
      manager.removeGame(gameId);
    }
  }

  // Game created but never joined (tab closed, player gone): without this
  // cleanup it stays in memory and blocks its players ("Already in a game").
  // We check "nobody ever joined" and not "room empty", so we do not
  // delete a game whose players are reconnecting
  function cancelGameIfNeverJoined(gameId: string): void {
    setTimeout(() => {
      if (manager.getGame(gameId) && !rooms.has(gameId)) {
        manager.removeGame(gameId);
      }
    }, GAME_JOIN_TIMEOUT_MS);
  }

  function runMatchmaking(): void {
    const now = Date.now();
    let group = findMatch(queueManager.list(), now);

    while (group) {
      queueManager.removeMany(group.map((e) => e.userId));

      const gameId = manager.createGame(
        group.map((e) => ({
          id: e.userId,
          username: e.username,
          avatarUrl: e.avatarUrl ?? null,
        })),
        GameMode.RANKED,
      );

      if (gameId) {
        const event = JSON.stringify({
          type: "match_found",
          gameId,
          players: group.map((e) => ({
            id: e.userId,
            username: e.username,
            elo: e.elo,
          })),
        });
        for (const e of group) sendToUser(e.userId, event);

        // If nobody joins the game, it is cancelled without touching the ELO
        cancelGameIfNeverJoined(gameId);
      }

      group = findMatch(queueManager.list(), now);
    }
  }

  const matchmakingInterval = setInterval(runMatchmaking, MATCHMAKING_TICK_MS);
  fastify.addHook("onClose", async () => clearInterval(matchmakingInterval));

  fastify.get("/ws", { websocket: true }, async (socket, request) => {
    // Handshake from a page of another website: refused (audit F-23)
    if (!isSameOrigin(request.headers.origin, request.headers.host)) {
      sendError(socket, "Unauthorized");
      socket.close();
      return;
    }
    // Flood protection on this socket: bursts of 200 messages, then 50 per
    // second (audit F-10)
    const allowMessage = createMessageLimiter(WS_MSG_PER_SECOND, WS_MSG_BURST);

    const token = request.cookies.access_token;
    if (!token) {
      sendError(socket, "Unauthorized");
      socket.close();
      return;
    }

    let userId: string;
    let tokenVersion: number | undefined;
    try {
      const payload = fastify.jwt.verify(token) as { id: string; v?: number };
      userId = payload.id;
      tokenVersion = payload.v;
    } catch {
      sendError(socket, "Invalid token");
      socket.close();
      return;
    }

    // A socket's messages are handled one at a time, in arrival order:
    // without this, a join_queue (which waits for the database) gets overtaken by the
    // leave_queue sent right after. Those arriving during the
    // session check wait until it is done (accepted).
    // onMessage already catches its errors.
    let accept!: () => void;
    let queue = new Promise<void>((resolve) => (accept = resolve));
    socket.on("message", (data: RawData) => {
      queue = queue.then(() => onMessage(data));
    });

    // Revoked session (logout, password or 2FA change): refused like an
    // invalid token (security audit F-07)
    let current = false;
    try {
      current = await isSessionCurrent(fastify.prisma, {
        id: userId,
        v: tokenVersion,
      });
    } catch (err) {
      fastify.log.error({ err, userId }, "Session check failed");
    }
    if (!current) {
      sendError(socket, "Invalid token");
      socket.close();
      return;
    }

    // The client may have left during the check
    if (socket.readyState !== WebSocket.OPEN) return;

    // Several tabs or devices: each socket is accepted and receives
    // the player's events
    if (!connectedUser.has(userId)) connectedUser.set(userId, new Set());
    connectedUser.get(userId)!.add(socket);

    let alive = true;
    socket.on("pong", () => (alive = true));
    const heartbeat = setInterval(() => {
      if (socket.readyState !== WebSocket.OPEN) return;
      // No pong since the last ping: dead connection, its "close"
      // frees the queue and the rooms
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, HEARTBEAT_MS);

    const ctx: GatewayContext = {
      fastify,
      socket,
      userId,
      manager,
      roomManager,
      queueManager,
      rooms,
      roomSockets,
      chatLogs,
      moveLogs,
      unoTimers,
      bluffTimers,
      turnTimers,
      afkCounts,
      disconnectTimers,
      spectators,
      broadCastToRoom,
      broadCastStateToRoom,
      broadcastToRoomSockets,
      sendError,
      startTurnTimer: (gameId) => startTurnTimer(gameId, ctx),
      liveState,
      endGame,
      cancelGameIfNeverJoined,
      toRoomInfo,
    };

    const onMessage = async (data: RawData) => {
      if (!allowMessage()) {
        sendError(socket, "Too many messages");
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(data.toString());
      } catch {
        sendError(socket, "Invalid JSON");
        return;
      }

      const message = validateMessage(parsed);
      if (!message) {
        sendError(socket, "Invalid message format");
        return;
      }

      // A crashing handler (Prisma error, bug) must not kill the service:
      // without this catch, the rejected promise stops the whole Node process
      try {
        switch (message.type) {
          case "join_game":
            await handleJoinGame(ctx, message);
            break;
          case "play_card":
            await handlePlayCard(ctx, message);
            break;
          case "draw_card":
            await handleDrawCard(ctx, message);
            break;
          case "call_uno":
            handleCallUno(ctx, message);
            break;
          case "catch_uno":
            handleCatchUno(ctx, message);
            break;
          case "challenge_bluff":
            await handleChallengeBluff(ctx, message);
            break;
          case "accept_wild_draw4":
            handleAcceptWildDraw4(ctx, message);
            break;
          case "chat_message":
            handleChatMessage(ctx, message);
            break;
          case "create_room":
            await handleCreateRoom(ctx, message);
            break;
          case "join_room":
            await handleJoinRoom(ctx, message);
            break;
          case "leave_room":
            handleLeaveRoom(ctx, message);
            break;
          case "invite_to_room":
            await handleInviteToRoom(ctx, message);
            break;
          case "update_room":
            handleUpdateRoom(ctx, message);
            break;
          case "start_game":
            handleStartGame(ctx, message);
            break;
          case "add_bot":
            handleAddBot(ctx, message);
            break;
          case "remove_bot":
            handleRemoveBot(ctx, message);
            break;
          case "spectate_game":
            handleSpectateGame(ctx, message);
            break;
          case "leave_spectate":
            handleLeaveSpectate(ctx, message);
            break;
          case "join_queue":
            await handleJoinQueue(ctx);
            break;
          case "leave_queue":
            handleLeaveQueue(ctx);
            break;
        }
      } catch (err) {
        fastify.log.error(
          { err, userId, type: message.type },
          "WebSocket handler failed",
        );
        sendError(socket, "Internal server error");
      }
    };

    socket.on("close", async () => {
      clearInterval(heartbeat);
      // The player keeps their seat while they still have an open socket
      const sockets = connectedUser.get(userId);
      sockets?.delete(socket);
      const lastSocket = !sockets || sockets.size === 0;
      if (lastSocket) {
        connectedUser.delete(userId);
        queueManager.leave(userId);
      }

      for (const [gameId, watchers] of spectators) {
        for (const client of watchers) {
          if (client.socket === socket) watchers.delete(client);
        }
        if (watchers.size === 0) spectators.delete(gameId);
      }

      for (const [gameId, room] of rooms) {
        let found = false;
        for (const client of room) {
          if (client.socket === socket) {
            room.delete(client);
            found = true;
            break;
          }
        }
        if (!found) continue;
        if ([...room].some((c) => c.userId === userId)) continue; // already back

        broadCastToRoom(gameId, {
          type: "player_left",
          userId,
          reason: "disconnected",
        });

        const key = `${gameId}:${userId}`;
        if (disconnectTimers.has(key)) clearTimeout(disconnectTimers.get(key));

        disconnectTimers.set(
          key,
          setTimeout(async () => {
            disconnectTimers.delete(key);
            const game = manager.getGame(gameId);
            if (!game || game.status !== GameStatus.IN_PROGRESS) return;

            // The player came back in the meantime
            const currentRoom = rooms.get(gameId);
            if (
              currentRoom &&
              [...currentRoom].some((c) => c.userId === userId)
            )
              return;

            const player = game.players.find((p) => p.userId === userId);
            if (player) {
              player.disconnected = true;
              recordAction(game, {
                type: "player_kicked",
                userId,
                reason: "abandoned",
                auto: true,
              });
              broadCastToRoom(gameId, {
                type: "player_left",
                userId,
                reason: "abandoned",
              });
            }

            const activePlayers = game.players.filter((p) => !p.disconnected);
            if (
              activePlayers.length <= 1 ||
              !currentRoom ||
              currentRoom.size === 0
            ) {
              await endGame(gameId, game);
              return;
            }

            // It was their turn: move to the next player without waiting for AFK
            if (player?.isCurrentTurn) {
              advanceToNextPlayer(game);
              game.drawPileCount = game.drawPile.length;
              continueTurn(ctx, game);
            }
            // Always broadcast: outside their turn, the other clients still saw
            // them in the game until the next move
            broadCastStateToRoom(gameId, game);
          }, RECONNECT_GRACE_MS),
        );
        // After the timer is set: the state lists them in reconnecting
        const game = manager.getGame(gameId);
        if (game) broadCastStateToRoom(gameId, game);
      }

      for (const [roomCode, sockets] of roomSockets) {
        for (const client of sockets) {
          if (client.socket === socket) {
            sockets.delete(client);
            // The player already came back with another socket: do not remove them
            const stillHere = [...sockets].some((c) => c.userId === userId);
            if (!stillHere) {
              roomManager.leaveRoom(roomCode, userId);
              const room = roomManager.getRoom(roomCode);
              if (room) {
                broadcastToRoomSockets(roomCode, {
                  type: "room_updated",
                  room: toRoomInfo(room),
                });
              } else {
                roomSockets.delete(roomCode);
              }
            }
            break;
          }
        }
      }
    });

    // A socket's messages are handled one at a time, in arrival order:
    // without this, a join_queue (which waits for the database) gets overtaken by the
    // leave_queue sent right after. onMessage already catches its errors.
    socket.send(JSON.stringify({ type: "connected" }));
    accept();
  });
}
