import { GatewayContext } from "../../types.js";
import { filterStateForPlayer } from "../../utils.js";
import { leaveOtherGames } from "./leave-other-games.js";
import { continueTurn } from "./bot-turn.js";

export async function handleJoinGame(
  ctx: GatewayContext,
  msg: { gameId: string },
): Promise<void> {
  const game = ctx.manager.getGame(msg.gameId);
  if (game === undefined) {
    ctx.sendError(ctx.socket, "Game not found");
    return;
  }
  const isPlayer = game.players.some((p) => p.userId === ctx.userId);
  if (!isPlayer) {
    ctx.sendError(ctx.socket, "You are not part of this game");
    return;
  }
  const key = `${msg.gameId}:${ctx.userId}`;
  const pending = ctx.disconnectTimers.get(key);
  if (pending) {
    clearTimeout(pending);
    ctx.disconnectTimers.delete(key);
  }

  // No more states from another game on this socket (old game, spectator)
  leaveOtherGames(ctx, msg.gameId);

  if (!ctx.rooms.has(msg.gameId)) {
    ctx.rooms.set(msg.gameId, new Set());
  }
  // The same socket may send join_game again (back to its game after
  // another one): a single entry, otherwise every event would arrive twice
  const clients = ctx.rooms.get(msg.gameId)!;
  for (const client of clients) {
    if (client.socket === ctx.socket) clients.delete(client);
  }
  clients.add({ socket: ctx.socket, userId: ctx.userId });

  ctx.broadCastToRoom(
    msg.gameId,
    { type: "player_joined", userId: ctx.userId },
    ctx.userId,
  );

  // First join of the game (no turn timer yet): start the first turn. If a
  // bot plays first (the host left the room before the start, so a bot is
  // first in the list), it must be made to play here: nothing else would
  // (its turns are only triggered after another move) and the game froze.
  // continueTurn schedules the bot if needed and always starts the timer
  // (a safety net for a bot). Only once: later joins find the timer.
  if (!ctx.turnTimers.has(msg.gameId)) {
    continueTurn(ctx, game);
  }

  // Back after a disconnection: everyone must see them leave
  // reconnecting, so the state goes to the whole room (them included)
  if (pending) {
    ctx.broadCastStateToRoom(game.id, game);
    return;
  }

  // After the timer starts: the state sent holds the time left
  // (on reconnection, that of the timer already running, not 20 s)
  const playerGameState = filterStateForPlayer(
    game,
    ctx.userId,
    ctx.liveState(game),
  );
  ctx.socket.send(
    JSON.stringify({ type: "game_updated", state: playerGameState }),
  );
}
