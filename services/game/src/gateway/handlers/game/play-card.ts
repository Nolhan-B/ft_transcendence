import { GatewayContext } from "../../types.js";
import { GameStatus } from "shared";
import {
  advanceToNextPlayer,
  drawAndRecord,
  recordAction,
} from "../../../engine/game-state.js";
import { continueTurn, scheduleBotReactions } from "./bot-turn.js";
import { unoKey } from "../../utils.js";

// Delay to accept or challenge a +4 before it is accepted automatically
const BLUFF_TIMEOUT_MS = Number(process.env.BLUFF_TIMEOUT_MS) || 10000;
// Delay during which a player at 1 card who did not call UNO can be caught
const UNO_WINDOW_MS = Number(process.env.UNO_WINDOW_MS) || 5000;

export async function handlePlayCard(
  ctx: GatewayContext,
  msg: {
    gameId: string;
    cardId: string;
    chosenColor?: string;
    targetUserId?: string;
  },
): Promise<void> {
  const game = ctx.manager.getGame(msg.gameId);
  if (game === undefined) {
    ctx.sendError(ctx.socket, "Game not found");
    return;
  }
  const updatedState = ctx.manager.playCard(
    game.id,
    ctx.userId,
    msg.cardId,
    msg.chosenColor,
    msg.targetUserId,
  );
  if (!updatedState) {
    ctx.sendError(ctx.socket, "Invalid move");
    return;
  }

  if (!ctx.moveLogs.has(updatedState.id)) ctx.moveLogs.set(updatedState.id, []);

  ctx.moveLogs.get(updatedState.id)!.push({
    userId: ctx.userId,
    action: "play_card",
    cardId: msg.cardId,
    cardColor: updatedState.topCard.color,
    cardValue: updatedState.topCard.value,
    chosenColor: msg.chosenColor,
    time: new Date().toISOString(),
  });

  if (updatedState.settings.unoCallout) {
    const playerHand = updatedState.players.find(
      (p) => p.userId === ctx.userId,
    )?.hand;
    if (playerHand && playerHand.length === 1) {
      const key = unoKey(updatedState.id, ctx.userId);
      clearTimeout(ctx.unoTimers.get(key));
      ctx.unoTimers.set(
        key,
        setTimeout(() => {
          ctx.unoTimers.delete(key);
          // Window closed: tell the clients ("catch" button to hide)
          const game = ctx.manager.getGame(updatedState.id);
          if (game?.status === GameStatus.IN_PROGRESS) {
            ctx.broadCastStateToRoom(game.id, game);
          }
        }, UNO_WINDOW_MS),
      );
    }
  }

  if (updatedState.lastWildDraw4 && updatedState.settings.bluffChallenge) {
    const targetId = updatedState.players.find((p) => p.isCurrentTurn)?.userId;
    if (targetId) {
      updatedState.lastWildDraw4.expiresAt = Date.now() + BLUFF_TIMEOUT_MS;
      ctx.bluffTimers.set(
        updatedState.id,
        setTimeout(() => {
          ctx.bluffTimers.delete(updatedState.id);
          // No answer in time: the +4 is accepted automatically
          recordAction(updatedState, {
            type: "wild_draw4_accepted",
            userId: targetId,
            auto: true,
          });
          drawAndRecord(updatedState, targetId, 4, "wild_draw4", true);
          updatedState.lastWildDraw4 = undefined;
          advanceToNextPlayer(updatedState);
          // Without this, a next bot never plays and the next human
          // inherits the rest of the victim's timer
          continueTurn(ctx, updatedState);
          ctx.broadCastStateToRoom(updatedState.id, updatedState);
        }, BLUFF_TIMEOUT_MS),
      );
    }
  }

  ctx.afkCounts.set(`${game.id}:${ctx.userId}`, 0);

  // Effects first (timer, bot), then send: the broadcast state thus holds
  // the next player's timer. Does nothing if the game is over
  continueTurn(ctx, updatedState);
  ctx.broadCastStateToRoom(updatedState.id, updatedState);
  // Bots react out of their turn: jump-in, catch a missed UNO
  scheduleBotReactions(ctx, updatedState, ctx.userId);

  if (updatedState.status === GameStatus.FINISHED) {
    await ctx.endGame(updatedState.id, updatedState);
  }
}
