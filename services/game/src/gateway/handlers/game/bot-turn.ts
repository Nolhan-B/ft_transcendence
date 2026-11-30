import { GameStatus } from "shared";
import { InternalGameState } from "../../../engine/game-state.js";
import { GatewayContext } from "../../types.js";
import {
  chooseCard,
  chooseColor,
  chooseSwapTarget,
  shouldCallUno,
  shouldChallengeBluff,
} from "../../../engine/ai.js";
import { handleChallengeBluff } from "./challenge-bluff.js";
import { handleDrawCard } from "./draw-card.js";
import { handleAcceptWildDraw4 } from "./accept-wild-draw4.js";
import { handlePlayCard } from "./play-card.js";
import { handleCallUno } from "./call-uno.js";
import { handleCatchUno } from "./catch-uno.js";
import { unoKey } from "../../utils.js";

// Bot thinking delay: between 2.5 s and 4.5 s by default, so that
// humans can follow the moves. Set through the environment (tests
// shorten it). Read on every move, not when the module loads. Must stay
// below BLUFF_TIMEOUT_MS, otherwise the bot never has time to challenge a +4
function botDelayMs(): number {
  const min = Number(process.env.BOT_MIN_DELAY_MS) || 2500;
  const extra = Number(process.env.BOT_EXTRA_DELAY_MS) || 2000;
  return min + Math.random() * extra;
}

// To call after any turn change (a player's move, AFK timer, bluff
// timer, disconnection): makes the bot play if it is its turn, and always
// starts a fresh timer. Without this, the previous player's timer kept going:
// a human who played 1 s before the end had their timer expire during the
// bot's turn, which was then counted AFK and removed
export function continueTurn(
  ctx: GatewayContext,
  game: InternalGameState,
): void {
  if (game.status !== GameStatus.IN_PROGRESS) return;
  const next = game.players.find((p) => p.isCurrentTurn);
  if (!next) return;
  if (next.userId.startsWith("bot_")) {
    scheduleBotTurnIfNeeded(ctx, game, game.id);
  }
  // For a bot, this timer is a safety net if its move does not go out
  ctx.startTurnTimer(game.id);
}

export function scheduleBotTurnIfNeeded(
  ctx: GatewayContext,
  gameState: InternalGameState,
  gameId: string,
): void {
  const currentPlayer = gameState.players.find((p) => p.isCurrentTurn);
  if (!currentPlayer || !currentPlayer.userId.startsWith("bot_")) return;
  if (gameState.status === GameStatus.FINISHED) return;

  // Remember WHICH bot must play: when it fires, check it is still that one
  const botId = currentPlayer.userId;

  const playBotTurn = async () => {
    // Read the current state again: it may have changed during the thinking delay
    const game = ctx.manager.getGame(gameId);
    if (!game || game.status !== GameStatus.IN_PROGRESS) return;

    const botPlayer = game.players.find((p) => p.isCurrentTurn);
    if (!botPlayer || botPlayer.userId !== botId) return;

    // The bot's errors are not sent to the human: just record the failure
    let failed = false;
    const botCtx: GatewayContext = {
      ...ctx,
      userId: botId,
      sendError: () => {
        failed = true;
      },
    };

    if (game.lastWildDraw4) {
      if (shouldChallengeBluff(botPlayer.hand, game.currentColor)) {
        await handleChallengeBluff(botCtx, { gameId });
      } else {
        handleAcceptWildDraw4(botCtx, { gameId });
      }
      return;
    }

    const cardToPlay = chooseCard(
      botPlayer.hand,
      game.topCard,
      game.currentColor,
      game.pendingDrawCount,
      game.settings.stacking,
    );

    if (cardToPlay) {
      switch (cardToPlay.value) {
        case "7":
          await handlePlayCard(botCtx, {
            gameId,
            cardId: cardToPlay.id,
            targetUserId: chooseSwapTarget(
              game.players
                .filter((p) => !p.disconnected)
                .map((p) => ({ userId: p.userId, handCount: p.hand.length })),
              botId,
            ),
          });
          break;
        case "wild":
        case "wild_draw4":
          await handlePlayCard(botCtx, {
            gameId,
            cardId: cardToPlay.id,
            chosenColor: chooseColor(botPlayer.hand),
          });
          break;
        default:
          await handlePlayCard(botCtx, { gameId, cardId: cardToPlay.id });
          break;
      }

      if (!failed) {
        // One card left: the bot calls UNO (or forgets it, one time in ten)
        const after = ctx.manager.getGame(gameId);
        const me = after?.players.find((p) => p.userId === botId);
        if (
          after?.status === GameStatus.IN_PROGRESS &&
          after.settings.unoCallout &&
          me &&
          shouldCallUno(me.hand)
        ) {
          handleCallUno(botCtx, { gameId });
        }
        return;
      }
      // Move refused: draw instead
      failed = false;
    }

    await handleDrawCard(botCtx, { gameId });
    if (failed) {
      console.error(`[bot-turn] ${botId} stuck in game ${gameId}`);
    }
  };

  // Started outside a handler: an uncaught error here would kill the process
  setTimeout(() => {
    playBotTurn().catch((err) => {
      ctx.fastify.log.error({ err, botId, gameId }, "Bot turn failed");
    });
  }, botDelayMs());
}

// Delays of out-of-turn reactions, between min and min + extra (ms)
function randomDelay(min: number, extra: number): number {
  return min + Math.random() * extra;
}

// Chance that a bot sees the opportunity (it is not perfect)
const JUMP_IN_CHANCE = 0.5;
const CATCH_UNO_CHANCE = 0.7;

// Bot context to call the handlers: its errors are not sent
// to the human (the move may have become invalid during the delay)
function botContext(ctx: GatewayContext, botId: string): GatewayContext {
  return { ...ctx, userId: botId, sendError: () => {} };
}

// To call after each card played: bots react outside their turn,
// like a human. Catch UNO: the player who just played is at 1 card
// without calling UNO. Jump-in: a bot has the same card (color and value)
// as the top one. Each reaction reads the state again when it fires, and the
// handlers check everything (UNO window, valid move): a missed opportunity
// does nothing.
export function scheduleBotReactions(
  ctx: GatewayContext,
  game: InternalGameState,
  playerId: string,
): void {
  if (game.status !== GameStatus.IN_PROGRESS) return;
  const gameId = game.id;
  const bots = game.players.filter(
    (p) => p.userId.startsWith("bot_") && !p.disconnected,
  );

  // Catch UNO: before the end of the 5 s window
  const player = game.players.find((p) => p.userId === playerId);
  if (
    game.settings.unoCallout &&
    player?.hand.length === 1 &&
    ctx.unoTimers.has(unoKey(gameId, playerId))
  ) {
    for (const bot of bots) {
      if (bot.userId === playerId || Math.random() >= CATCH_UNO_CHANCE)
        continue;
      setTimeout(
        () => {
          const now = ctx.manager.getGame(gameId);
          if (now?.status !== GameStatus.IN_PROGRESS) return;
          handleCatchUno(botContext(ctx, bot.userId), {
            gameId,
            targetUserId: playerId,
          });
        },
        randomDelay(1500, 2000),
      );
    }
  }

  // Jump-in: no wild card (the engine requires the same color and value)
  if (game.settings.jumpIn && !game.lastWildDraw4) {
    const top = game.topCard;
    for (const bot of bots) {
      if (bot.isCurrentTurn) continue; // its normal turn handles it
      const copy = bot.hand.find(
        (c) =>
          c.color === top.color && c.value === top.value && c.color !== "wild",
      );
      if (!copy || Math.random() >= JUMP_IN_CHANCE) continue;
      setTimeout(
        () => {
          const now = ctx.manager.getGame(gameId);
          if (
            now?.status !== GameStatus.IN_PROGRESS ||
            now.topCard.id !== top.id ||
            now.lastWildDraw4
          )
            return;
          const me = now.players.find((p) => p.userId === bot.userId);
          if (!me || me.isCurrentTurn || !me.hand.some((c) => c.id === copy.id))
            return;
          const botCtx = botContext(ctx, bot.userId);
          handlePlayCard(botCtx, { gameId, cardId: copy.id })
            .then(() => {
              // One card left: it calls UNO (or forgets it), like on its turn
              const after = ctx.manager.getGame(gameId);
              const mine = after?.players.find((p) => p.userId === bot.userId);
              if (
                after?.status === GameStatus.IN_PROGRESS &&
                after.settings.unoCallout &&
                mine &&
                shouldCallUno(mine.hand)
              )
                handleCallUno(botCtx, { gameId });
            })
            .catch((err) => {
              ctx.fastify.log.error(
                { err, botId: bot.userId, gameId },
                "Bot jump-in failed",
              );
            });
        },
        randomDelay(500, 1000),
      );
    }
  }
}
