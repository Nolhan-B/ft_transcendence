import { GatewayContext } from "../../types.js";

// A socket follows only one game at a time. Before joining or watching
// the game keepGameId, it is removed:
// - from the games this player was removed from (AFK, forfeit): without this, they
//   still got their states and the screen jumped from one game to another;
// - from all the other games they were watching as a spectator.
// It is NOT removed from a game where they still play: the disconnection
// detection of that game needs its socket.
export function leaveOtherGames(ctx: GatewayContext, keepGameId: string): void {
  for (const [gameId, clients] of ctx.rooms) {
    if (gameId === keepGameId) continue;
    const game = ctx.manager.getGame(gameId);
    const me = game?.players.find((p) => p.userId === ctx.userId);
    // Game over, unknown, or player removed: nothing left to follow
    if (game && me && !me.disconnected) continue;
    for (const client of clients) {
      if (client.socket === ctx.socket) clients.delete(client);
    }
  }

  for (const [gameId, watchers] of ctx.spectators) {
    if (gameId === keepGameId) continue;
    for (const client of watchers) {
      if (client.socket === ctx.socket) watchers.delete(client);
    }
    if (watchers.size === 0) ctx.spectators.delete(gameId);
  }
}
