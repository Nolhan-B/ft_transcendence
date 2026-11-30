import { GameStatus } from "shared";
import { GatewayContext } from "../../types.js";
import { filterStateForSpectator } from "../../utils.js";
import { leaveOtherGames } from "./leave-other-games.js";

export function handleSpectateGame(
  ctx: GatewayContext,
  msg: { gameId: string },
): void {
  const game = ctx.manager.getGame(msg.gameId);
  if (!game || game.status === GameStatus.FINISHED) {
    ctx.sendError(ctx.socket, "Game not found");
    return;
  }

  // A player of the game must use join_game, not spectator mode
  if (game.players.some((p) => p.userId === ctx.userId)) {
    ctx.sendError(ctx.socket, "You are a player in this game");
    return;
  }

  // No more states from another game on this socket (old game, spectator)
  leaveOtherGames(ctx, msg.gameId);

  if (!ctx.spectators.has(msg.gameId)) {
    ctx.spectators.set(msg.gameId, new Set());
  }
  const watchers = ctx.spectators.get(msg.gameId)!;

  // Avoids duplicates if the same socket sends spectate_game twice
  for (const client of watchers) {
    if (client.socket === ctx.socket) watchers.delete(client);
  }
  watchers.add({ socket: ctx.socket, userId: ctx.userId });

  ctx.socket.send(
    JSON.stringify({
      type: "spectate_started",
      state: filterStateForSpectator(game, ctx.liveState(game)),
    }),
  );
}
