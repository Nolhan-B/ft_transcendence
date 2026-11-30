import { GatewayContext } from "../../types.js";

// Invite sent from the chat: the invited player can join the room without
// its password. No answer on success, the chat sends the message.
export async function handleInviteToRoom(
  ctx: GatewayContext,
  msg: { roomCode: string; userId: string },
): Promise<void> {
  // No invite between two players when one has blocked the other (the
  // chat message is already refused, but the invite let them into
  // a private room without its password)
  const block = await ctx.fastify.prisma.blockedFriendship.findFirst({
    where: {
      OR: [
        { blockerId: ctx.userId, blockedId: msg.userId },
        { blockerId: msg.userId, blockedId: ctx.userId },
      ],
    },
    select: { id: true },
  });
  if (block) {
    ctx.sendError(ctx.socket, "Cannot invite: user is blocked");
    return;
  }

  const result = ctx.roomManager.invite(msg.roomCode, ctx.userId, msg.userId);
  if (!result.ok) ctx.sendError(ctx.socket, result.error);
}
