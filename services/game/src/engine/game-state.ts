import {
  GameMode,
  GameState,
  GameStatus,
  GameSettings,
  CardColor,
} from "shared";
import { createDeck, dealCards, shuffleDeck } from "./deck.js";
import type { Card, DrawReason, GameAction, Player } from "shared";
import { v4 as uuid } from "uuid";
import { getCardEffect, isValidPlay } from "./rules.js";

// GameState fields computed by the gateway when sending (timers,
// sockets): they are not stored in the internal state
export type LiveStateFields =
  | "turnTimeLeftMs"
  | "turnDurationMs"
  | "pendingWildDraw4"
  | "unoVulnerable"
  | "reconnecting";

export interface InternalGameState extends Omit<GameState, LiveStateFields> {
  drawPile: Card[];
  // Actions not broadcast yet: they become lastActions at the next send
  pendingActions: GameAction[];
  // Last action number given in the game
  actionSeq: number;
  // Internal: used to save the real game duration (Match.startedAt)
  startedAt: Date;
  lastWildDraw4?: {
    playerId: string;
    hadMatchingColor: boolean;
    previousColor: CardColor;
    // Deadline to answer (set by the gateway with the bluff timer)
    expiresAt?: number;
  };
}

export function createGame(
  participants: { id: string; username: string; avatarUrl?: string | null }[],
  mode: GameMode,
  settings?: GameSettings,
): InternalGameState {
  const deck: Card[] = shuffleDeck(createDeck());
  const result = dealCards(deck, participants.length);
  const hands = result.hands;
  let remaining = result.remaining;

  let topCard = remaining.shift()!;

  while (topCard.color === "wild") {
    remaining.push(topCard);
    remaining = shuffleDeck(remaining);
    topCard = remaining.shift()!;
  }

  const players: Player[] = participants.map((p, i) => ({
    userId: p.id,
    username: p.username,
    avatarUrl: p.avatarUrl ?? null,
    hand: hands[i],
    isCurrentTurn: i === 0,
    disconnected: false,
  }));

  const defaultSettings: GameSettings = {
    stacking: "none",
    sevenZeroRule: false,
    jumpIn: false,
    bluffChallenge: false,
    unoCallout: false,
  };

  return {
    id: uuid(),
    mode: mode,
    status: GameStatus.IN_PROGRESS,
    settings: settings ?? defaultSettings,
    players: players,
    currentColor: topCard.color,
    topCard: topCard,
    direction: 1,
    drawPileCount: remaining.length,
    discardPile: [topCard],
    drawPile: remaining,
    pendingDrawCount: 0,
    lastWildDraw4: undefined,
    ranking: [],
    winnerId: null,
    startedAt: new Date(),
    lastActions: [],
    pendingActions: [],
    actionSeq: 0,
  };
}

// Omit applied to each member of the union (a plain Omit would break the per-action type)
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

// An action without its number: recordAction gives it
export type NewGameAction = DistributiveOmit<GameAction, "seq">;

// Records an action: it will be sent in lastActions with the next broadcast state
export function recordAction(
  state: InternalGameState,
  action: NewGameAction,
): void {
  state.actionSeq += 1;
  state.pendingActions.push({ ...action, seq: state.actionSeq } as GameAction);
}

// Makes a player draw and records the draw (with the cards, filtered when sending)
export function drawAndRecord(
  state: InternalGameState,
  playerId: string,
  count: number,
  reason: DrawReason,
  auto = false,
): Card[] {
  const cards = drawCardsForPlayer(state, playerId, count);
  recordAction(state, {
    type: "cards_drawn",
    userId: playerId,
    count: cards.length,
    reason,
    cards,
    ...(auto && { auto: true }),
  });
  return cards;
}

export function playCard(
  state: InternalGameState,
  playerId: string,
  cardId: string,
  chosenColor?: string,
  targetUserId?: string,
): InternalGameState | null {
  // PHASE 1: check everything, without changing anything
  if (state.status === GameStatus.FINISHED) return null;

  // A +4 is waiting for an answer (accept / challenge): nobody plays before,
  // otherwise the target dodges the penalty (and a jump-in would overwrite the pending +4)
  if (state.lastWildDraw4) return null;

  const player: Player | undefined = getPlayer(state, playerId);
  if (!player || player.disconnected) return null;

  const playedCard: Card | undefined = getCardFromHand(player, cardId);
  if (!playedCard) return null;

  // Jump-in: only check here, the turn is moved in phase 2
  const isJumpIn = !player.isCurrentTurn;
  if (isJumpIn) {
    if (!state.settings.jumpIn) return null;
    if (
      playedCard.color !== state.topCard.color ||
      playedCard.value !== state.topCard.value
    )
      return null;
  }

  if (
    !isValidPlay(
      playedCard,
      state.topCard,
      state.currentColor,
      state.pendingDrawCount,
      state.settings.stacking,
    )
  )
    return null;

  const effect = getCardEffect(playedCard);
  const validColors = ["red", "yellow", "green", "blue"];

  // Wild and +4: a valid color is required
  if (effect.type === "wild" || effect.type === "wild_draw") {
    if (!chosenColor || !validColors.includes(chosenColor)) return null;
  }

  // 7-0 rule: the 7 needs a valid target, other than the player themselves
  const isSwap = state.settings.sevenZeroRule && playedCard.value === "7";
  if (isSwap) {
    if (!targetUserId || targetUserId === player.userId) return null;
    const target = getPlayer(state, targetUserId);
    if (!target || target.disconnected) return null;
  }

  // PHASE 2: apply the move (no more return null after this point)
  if (isJumpIn) {
    const currentPlayer = state.players.find((p) => p.isCurrentTurn);
    if (currentPlayer) currentPlayer.isCurrentTurn = false;
    player.isCurrentTurn = true;
  }

  // Check the bluff before removing the card from the hand
  const hadMatchingColorBeforePlay =
    playedCard.value === "wild_draw4"
      ? player.hand.some(
          (c) => c.color === state.currentColor && c.id !== cardId,
        )
      : false;

  removeCardFromHand(player, cardId);

  state.topCard = playedCard;
  state.discardPile.push(playedCard);

  recordAction(state, {
    type: "card_played",
    userId: player.userId,
    card: playedCard,
    ...((effect.type === "wild" || effect.type === "wild_draw") && {
      chosenColor: chosenColor as CardColor,
    }),
    ...(isSwap && { targetUserId }),
    ...(isJumpIn && { jumpIn: true }),
  });

  switch (effect.type) {
    case "none":
      // Last card played: the player is done, no swap and no rotation
      // (otherwise they would get a hand back and the other player would stay at 0 cards)
      if (player.hand.length === 0) {
        // nothing to do, the win is handled below
      } else if (isSwap) {
        swapHands(state, player.userId, targetUserId!);
        recordAction(state, {
          type: "hands_swapped",
          userId: player.userId,
          targetUserId: targetUserId!,
        });
      } else if (state.settings.sevenZeroRule && playedCard.value === "0") {
        rotateHands(state);
        recordAction(state, {
          type: "hands_rotated",
          direction: state.direction,
        });
      }
      advanceToNextPlayer(state);
      break;
    case "skip":
      advanceToNextPlayer(state);
      advanceToNextPlayer(state);
      break;
    case "reverse":
      if (state.players.filter((p) => !p.disconnected).length === 2) {
        advanceToNextPlayer(state);
        advanceToNextPlayer(state);
      } else {
        changeDirection(state);
        advanceToNextPlayer(state);
      }
      break;
    case "draw":
      if (state.settings.stacking === "none") {
        advanceToNextPlayer(state);
        drawForCurrentPlayer(state, effect.count, "draw2");
        advanceToNextPlayer(state);
      } else {
        state.pendingDrawCount += effect.count;
        advanceToNextPlayer(state);
      }
      break;
    case "wild":
      state.currentColor = chosenColor as CardColor;
      advanceToNextPlayer(state);
      break;
    case "wild_draw": {
      const previousColor = state.currentColor;
      state.currentColor = chosenColor as CardColor;

      if (state.pendingDrawCount > 0) {
        // +4 played on a running stack: it adds to the stack. No bluff
        // possible, the move is allowed by stacking and not by the color
        // (otherwise the stack stayed pending after the +4 was accepted)
        state.pendingDrawCount += effect.count;
        advanceToNextPlayer(state);
      } else if (state.settings.bluffChallenge) {
        // Store the info for a possible challenge, do not make anyone draw
        state.lastWildDraw4 = {
          playerId: player.userId,
          hadMatchingColor: hadMatchingColorBeforePlay,
          previousColor,
        };
        advanceToNextPlayer(state);
      } else if (state.settings.stacking === "none") {
        advanceToNextPlayer(state);
        drawForCurrentPlayer(state, effect.count, "wild_draw4");
        advanceToNextPlayer(state);
      } else {
        state.pendingDrawCount += effect.count;
        advanceToNextPlayer(state);
      }
      break;
    }
  }

  if (effect.type !== "wild" && effect.type !== "wild_draw") {
    state.currentColor = playedCard.color;
  }

  if (player.hand.length === 0) {
    finishPlayer(state, player.userId);

    if (state.mode === GameMode.CLASSIC) {
      state.winnerId = player.userId;
      state.status = GameStatus.FINISHED;
    } else {
      player.disconnected = true;
      const activePlayers = state.players.filter((p) => !p.disconnected);
      if (activePlayers.length <= 1) {
        if (activePlayers.length === 1) {
          finishPlayer(state, activePlayers[0].userId);
        }
        state.winnerId = state.ranking[0];
        state.status = GameStatus.FINISHED;
      }
    }
  }

  state.drawPileCount = state.drawPile.length;

  return state;
}

function getPlayer(
  state: InternalGameState,
  playerId: string,
): Player | undefined {
  return state.players.find((p) => p.userId === playerId);
}

function getActivePlayers(state: InternalGameState): Player[] {
  return state.players.filter((p) => !p.disconnected);
}

function getCardFromHand(player: Player, cardId: string): Card | undefined {
  return player.hand.find((c) => c.id === cardId);
}

function removeCardFromHand(player: Player, cardId: string): Card | undefined {
  const index = player.hand.findIndex((c) => c.id === cardId);
  if (index === -1) return undefined;
  return player.hand.splice(index, 1)[0];
}

export function advanceToNextPlayer(state: InternalGameState): void {
  const currentIndex = state.players.findIndex((p) => p.isCurrentTurn);
  state.players[currentIndex].isCurrentTurn = false;

  let nextIndex = currentIndex;
  do {
    nextIndex =
      (nextIndex + state.direction + state.players.length) %
      state.players.length;
  } while (state.players[nextIndex].disconnected);

  state.players[nextIndex].isCurrentTurn = true;
}

function changeDirection(state: InternalGameState): void {
  state.direction = state.direction === 1 ? -1 : 1;
}

// Raw draw, no action recorded: use drawAndRecord for a game move.
// Returns the cards actually drawn (fewer if the draw pile is empty)
export function drawCardsForPlayer(
  state: InternalGameState,
  playerId: string,
  count: number,
): Card[] {
  const player = state.players.find((p) => p.userId === playerId);
  if (!player) return [];

  const drawn: Card[] = [];
  for (let i = 0; i < count; i++) {
    if (state.drawPile.length === 0) {
      const topCard = state.discardPile.pop()!;
      state.drawPile = shuffleDeck(state.discardPile);
      state.discardPile = [topCard];
    }
    const card = state.drawPile.shift();
    if (card) {
      player.hand.push(card);
      drawn.push(card);
    }
  }

  state.drawPileCount = state.drawPile.length;
  return drawn;
}

function drawForCurrentPlayer(
  state: InternalGameState,
  count: number,
  reason: DrawReason,
  auto = false,
): void {
  const player = state.players.find((p) => p.isCurrentTurn);
  if (!player) return;
  drawAndRecord(state, player.userId, count, reason, auto);
}

// Ranks the player (they finished, or they are the last one in the game) and records it
export function finishPlayer(state: InternalGameState, userId: string): void {
  state.ranking.push(userId);
  recordAction(state, {
    type: "player_finished",
    userId,
    rank: state.ranking.length,
  });
}

// auto: draw forced by the turn timer (AFK)
export function drawCard(
  state: InternalGameState,
  playerId: string,
  auto = false,
): InternalGameState | null {
  const player = getPlayer(state, playerId);
  if (!player || player.disconnected) return null;
  if (!player.isCurrentTurn) return null;
  // Facing a +4 that can be challenged, use accept_wild_draw4 or challenge_bluff
  if (state.lastWildDraw4) return null;

  const stacked = state.pendingDrawCount > 0;
  const count = stacked ? state.pendingDrawCount : 1;
  const reason: DrawReason = auto ? "afk" : stacked ? "stack" : "voluntary";
  drawForCurrentPlayer(state, count, reason, auto);
  state.pendingDrawCount = 0;
  advanceToNextPlayer(state);

  return state;
}

export function swapHands(
  state: InternalGameState,
  playerOneId: string,
  playerTwoId: string,
): void {
  const playerOne = getPlayer(state, playerOneId);
  const playerTwo = getPlayer(state, playerTwoId);

  [playerOne!.hand, playerTwo!.hand] = [playerTwo!.hand, playerOne!.hand];
}

function rotateHands(state: InternalGameState): void {
  const activePlayers = getActivePlayers(state);
  if (activePlayers.length < 2) return;
  const hands = activePlayers.map((p) => p.hand);

  if (state.direction === 1) {
    const last = hands.pop()!;
    hands.unshift(last);
  } else {
    const first = hands.shift()!;
    hands.push(first);
  }

  for (let i = 0; i < activePlayers.length; i++) {
    activePlayers[i].hand = hands[i];
  }
}
