export type CardColor = "red" | "yellow" | "green" | "blue" | "wild";

export type CardValue =
  | "0"
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8"
  | "9"
  | "skip"
  | "reverse"
  | "draw2"
  | "wild"
  | "wild_draw4";

export interface Card {
  id: string;
  color: CardColor;
  value: CardValue;
}

export enum GameMode {
  CLASSIC = "classic",
  RANKED = "ranked",
}

export enum GameStatus {
  WAITING = "waiting",
  IN_PROGRESS = "in_progress",
  FINISHED = "finished",
}

export interface Player {
  userId: string;
  username: string;
  // Profile picture when the game started (null: none, or a bot)
  avatarUrl?: string | null;
  hand: Card[];
  isCurrentTurn: boolean;
  disconnected: boolean;
}

export type StackingRule = "none" | "same" | "all";

export interface GameSettings {
  stacking: StackingRule;
  sevenZeroRule: boolean;
  jumpIn: boolean;
  bluffChallenge: boolean;
  unoCallout: boolean;
}

// ============================================================
// ACTIONS - what just happened, so that all the clients
// (players, spectators, reconnection) show the same thing
// ============================================================

// Why a player draws
export type DrawReason =
  | "voluntary" // draw_card with no running stack
  | "stack" // draw_card facing a +2/+4 stack (stacking)
  | "draw2" // +2 subi, stacking desactive
  | "wild_draw4" // +4 taken: no bluff, accepted, or bluff timer expired
  | "bluff_penalty" // challenge: the player bluffed (4) or the challenger was wrong (6)
  | "uno_penalty" // caught without calling UNO
  | "afk"; // turn timer expired

export type KickReason =
  | "afk" // too many turns without playing
  | "abandoned"; // not back after the reconnection delay

interface GameActionBase {
  // Increasing number in the game: a client ignores actions already
  // shown (e.g. the state sent again on reconnection holds the same ones)
  seq: number;
  // true if the action comes from the server (timer) and not from a player
  auto?: boolean;
}

export type GameAction = GameActionBase &
  (
    | {
        type: "card_played";
        userId: string;
        card: Card;
        chosenColor?: CardColor; // joker / +4
        targetUserId?: string; // 7 with the 7-0 rule
        jumpIn?: boolean;
      }
    | {
        type: "cards_drawn";
        userId: string;
        count: number;
        reason: DrawReason;
        cards?: Card[]; // only in the state sent to the player who draws
      }
    | { type: "hands_swapped"; userId: string; targetUserId: string }
    | { type: "hands_rotated"; direction: 1 | -1 }
    | { type: "uno_called"; userId: string }
    | { type: "uno_caught"; userId: string; targetUserId: string }
    | {
        type: "bluff_challenged";
        userId: string; // the challenger
        targetUserId: string; // the player of the +4
        wasBluff: boolean;
      }
    | { type: "wild_draw4_accepted"; userId: string }
    | { type: "player_finished"; userId: string; rank: number }
    | { type: "player_kicked"; userId: string; reason: KickReason }
  );

// +4 waiting for an answer (bluff rule). On purpose, it does not hold
// the "had the color" info, which must stay secret
export interface PendingWildDraw4 {
  playerId: string; // who played the +4
  targetId: string; // who must accept or challenge
  timeLeftMs: number;
}

export interface GameState {
  id: string;
  mode: GameMode;
  status: GameStatus;
  settings: GameSettings;
  players: Player[];
  currentColor: CardColor;
  pendingDrawCount: number;
  topCard: Card;
  direction: 1 | -1;
  drawPileCount: number;
  discardPile: Card[];
  ranking: string[]; // finishing order / [winnerId] in classic mode, filled step by step in ranked
  winnerId: string | null;
  // Actions that produced this state, in order (often just one,
  // several for a +2: card played then the next player's draw)
  lastActions: GameAction[];
  // Turn time left when sending (null: no timer, e.g. bot)
  turnTimeLeftMs: number | null;
  // Full turn duration on the server (TURN_TIMEOUT_MS), for the circle
  turnDurationMs: number;
  pendingWildDraw4: PendingWildDraw4 | null;
  // Players at 1 card who did not call UNO and can still be caught
  unoVulnerable: string[];
  // Disconnected players waiting to reconnect (not removed yet)
  reconnecting: string[];
}

// One player of a finished game, as the history gives it
export interface MatchParticipant {
  id: string;
  // Current username for an account, the name of the time for a bot or a
  // deleted account
  username: string;
  avatarUrl: string | null;
  isBot: boolean;
  // Account deleted since the game
  deleted: boolean;
  // Ranked games: ELO before and after the game (null in classic)
  oldElo: number | null;
  newElo: number | null;
}

export interface Match {
  id: string;
  mode: GameMode;
  players: string[];
  // Same players as `players`, same order, with their names and ELO changes
  participants: MatchParticipant[];
  ranking: string[];
  winnerId: string | null;
  startedAt: string;
  endedAt: string | null;
}

export type AchievementId =
  | "first_win"
  | "games_10"
  | "games_50"
  | "streak_5"
  | "full_table_win"
  | "first_ranked_win"
  | "elo_1200"
  | "beat_a_bot"
  | "speed_win"
  | "marathon"
  | "comeback"
  | "social_10"
  | "games_100"
  | "elo_1500";

export interface Achievement {
  id: AchievementId;
  title: string;
  description: string;
  unlocked: boolean;
  // When it was unlocked (the end of the game that did it), null if locked
  unlockedAt: string | null;
  // Where the player stands, for the locked ones (e.g. 7 / 10 games)
  progress: number;
  goal: number;
}

export interface GameParticipant {
  id: string;
  username: string;
  avatarUrl?: string | null;
}
