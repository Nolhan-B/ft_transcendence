import { GameStatus } from "shared";
import { GatewayContext } from "../../types.js";
import { toRoomInfo } from "../../utils.js";

// A player is in only one thing at a time: a room, the ranked queue, or
// a game. Joining a room or the queue leaves the other one; a running
// game blocks everything else.

// They play a running game: they are not removed from it and one of their sockets
// follows it. The site joins the active game in every open tab, so a
// player with the site open is seen in the game. A game left less than
// the reconnection delay ago does not block: they are about to be
// removed from it.
export function isPlayingAGame(ctx: GatewayContext, userId = ctx.userId) {
  for (const [gameId, clients] of ctx.rooms) {
    const game = ctx.manager.getGame(gameId);
    if (!game || game.status !== GameStatus.IN_PROGRESS) continue;
    const me = game.players.find((p) => p.userId === userId);
    if (!me || me.disconnected) continue;
    if ([...clients].some((c) => c.userId === userId)) return true;
  }
  return false;
}

// Removes the player from the room: all their tabs get room_left, the
// other players the updated room. The room is deleted if no human is left.
export function leaveRoomFully(ctx: GatewayContext, roomCode: string): void {
  ctx.roomManager.leaveRoom(roomCode, ctx.userId);
  const sockets = ctx.roomSockets.get(roomCode);
  if (sockets) {
    for (const client of sockets) {
      if (client.userId !== ctx.userId) continue;
      sockets.delete(client);
      if (client.socket.readyState === client.socket.OPEN)
        client.socket.send(JSON.stringify({ type: "room_left", roomCode }));
    }
  }
  const room = ctx.roomManager.getRoom(roomCode);
  if (room) {
    ctx.broadcastToRoomSockets(roomCode, {
      type: "room_updated",
      room: toRoomInfo(room),
    });
  } else {
    ctx.roomSockets.delete(roomCode);
  }
}

// Leaves all the player's rooms except keepCode
export function leaveOtherRooms(ctx: GatewayContext, keepCode?: string): void {
  for (const room of ctx.roomManager.listRooms()) {
    if (room.code === keepCode) continue;
    if (room.players.some((p) => p.id === ctx.userId))
      leaveRoomFully(ctx, room.code);
  }
}

// Leaves the ranked queue, telling the acting socket
export function leaveQueueIfQueued(ctx: GatewayContext): void {
  if (ctx.queueManager.leave(ctx.userId))
    ctx.socket.send(JSON.stringify({ type: "queue_left" }));
}
