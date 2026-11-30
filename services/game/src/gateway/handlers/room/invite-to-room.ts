import { GatewayContext } from "../../types.js";

// Invite sent from the chat: the invited player can join the room without
// its password. No answer on success, the chat sends the message.
export function handleInviteToRoom(
  ctx: GatewayContext,
  msg: { roomCode: string; userId: string },
): void {
  const result = ctx.roomManager.invite(msg.roomCode, ctx.userId, msg.userId);
  if (!result.ok) ctx.sendError(ctx.socket, result.error);
}
