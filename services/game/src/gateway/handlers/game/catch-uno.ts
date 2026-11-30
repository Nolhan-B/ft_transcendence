import { GatewayContext } from "../../types.js";
import { GameStatus, type ServerEvent } from "shared";
import { drawAndRecord, recordAction } from "../../../engine/game-state.js";
import { unoKey } from "../../utils.js";

export function handleCatchUno(
  ctx: GatewayContext,
  msg: { gameId: string; targetUserId: string },
): void {
  const game = ctx.manager.getGame(msg.gameId);
  if (!game || game.status !== GameStatus.IN_PROGRESS) {
    ctx.sendError(ctx.socket, "Game not found");
    return;
  }

  // The caller must be an active player of this game
  const catcher = game.players.find((p) => p.userId === ctx.userId);
  if (!catcher || catcher.disconnected) {
    ctx.sendError(ctx.socket, "You are not part of this game");
    return;
  }

  if (msg.targetUserId === ctx.userId) {
    ctx.sendError(ctx.socket, "You cannot catch yourself");
    return;
  }

  // The target must be in this game
  const targetPlayer = game.players.find((p) => p.userId === msg.targetUserId);
  if (!targetPlayer) {
    ctx.sendError(ctx.socket, "Target is not part of this game");
    return;
  }

  // Can be caught only in the window AND with still a single card (if they
  // drew since, they are no longer in UNO)
  const key = unoKey(game.id, msg.targetUserId);
  if (!ctx.unoTimers.has(key) || targetPlayer.hand.length !== 1) {
    ctx.sendError(ctx.socket, "Player already called UNO or not in UNO state");
    return;
  }

  // Everything is checked: apply the penalty
  clearTimeout(ctx.unoTimers.get(key));
  ctx.unoTimers.delete(key);

  recordAction(game, {
    type: "uno_caught",
    userId: ctx.userId,
    targetUserId: msg.targetUserId,
  });
  drawAndRecord(game, msg.targetUserId, 2, "uno_penalty");

  ctx.broadCastToRoom(msg.gameId, {
    type: "uno_caught",
    targetUserId: msg.targetUserId,
    catcherUserId: ctx.userId,
  } as ServerEvent);
  ctx.broadCastStateToRoom(game.id, game);
}
