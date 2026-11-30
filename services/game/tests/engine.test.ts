import {
  createGame,
  playCard,
  drawCard,
  advanceToNextPlayer,
  drawCardsForPlayer,
} from "../src/engine/game-state.js";
import { GameMode, GameStatus } from "shared";
import type { InternalGameState } from "../src/engine/game-state.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    for (let i = 0; i < 15; i++) {
      fn();
    }
    console.log(`✅ ${name}`);
    passed++;
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    console.log(`❌ ${name}: ${msg}`);
    failed++;
  }
}

function assert(condition: boolean, msg: string) {
  if (!condition) throw new Error(msg);
}

// ============================================================
// CREATION
// ============================================================

test("createGame: creates a game with 2 players", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  assert(state.players.length === 2, "Should have 2 players");
  assert(state.players[0].hand.length === 7, "Player 1 should have 7 cards");
  assert(state.players[1].hand.length === 7, "Player 2 should have 7 cards");
  assert(
    state.status === GameStatus.IN_PROGRESS,
    "Status should be IN_PROGRESS",
  );
  assert(state.topCard.color !== "wild", "Top card must not be wild");
  assert(state.drawPile.length > 0, "Draw pile must not be empty");
  assert(state.direction === 1, "Initial direction should be 1");
  assert(state.players[0].isCurrentTurn === true, "Player 1 should start");
  assert(state.players[1].isCurrentTurn === false, "Player 2 must not play");
  assert(state.pendingDrawCount === 0, "pendingDrawCount should be 0");
  assert(
    state.lastWildDraw4 === undefined,
    "lastWildDraw4 should be undefined",
  );
});

test("createGame: creates a game with 4 players", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
      { id: "4", username: "D" },
    ],
    GameMode.CLASSIC,
  );
  assert(state.players.length === 4, "Should have 4 players");
  assert(
    state.drawPileCount === state.drawPile.length,
    "drawPileCount should match",
  );
  assert(
    state.drawPile.length === 79,
    `Draw pile should have 79 cards, has ${state.drawPile.length}`,
  );
});

test("createGame: top card never wild", () => {
  for (let i = 0; i < 50; i++) {
    const state = createGame(
      [
        { id: "1", username: "A" },
        { id: "2", username: "B" },
      ],
      GameMode.CLASSIC,
    );
    assert(state.topCard.color !== "wild", `Wild top card at run ${i}`);
  }
});

test("createGame: 108 cards in total", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  const total =
    state.players.reduce((sum, p) => sum + p.hand.length, 0) +
    state.drawPile.length +
    state.discardPile.length;
  assert(total === 108, `Total should be 108, has ${total}`);
});

test("createGame: default settings", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  assert(state.settings.stacking === "none", "stacking should be none");
  assert(
    state.settings.sevenZeroRule === false,
    "sevenZeroRule should be false",
  );
  assert(state.settings.jumpIn === false, "jumpIn should be false");
  assert(
    state.settings.bluffChallenge === false,
    "bluffChallenge should be false",
  );
  assert(state.settings.unoCallout === false, "unoCallout should be false");
});

test("createGame: settings custom", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "all",
      sevenZeroRule: true,
      jumpIn: true,
      bluffChallenge: true,
      unoCallout: true,
    },
  );
  assert(state.settings.stacking === "all", "stacking should be all");
  assert(state.settings.sevenZeroRule === true, "sevenZeroRule should be true");
  assert(state.settings.jumpIn === true, "jumpIn should be true");
  assert(
    state.settings.bluffChallenge === true,
    "bluffChallenge should be true",
  );
  assert(state.settings.unoCallout === true, "unoCallout should be true");
});

// ============================================================
// PLAY CARD - VALIDATIONS
// ============================================================

test("playCard: refuses if it is not the player's turn", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  const playableCard = {
    id: "forced",
    color: state.currentColor,
    value: state.topCard.value,
  };
  state.players[1].hand.push(playableCard);
  const result = playCard(state, "2", "forced");
  assert(result === null, "Should refuse");
});

test("playCard: refuses a card that does not exist", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  const result = playCard(state, "1", "card-that-does-not-exist");
  assert(result === null, "Should refuse a card that does not exist");
});

test("playCard: refuses an invalid card (wrong color and value)", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "bad", color: "blue", value: "3" }];
  const result = playCard(state, "1", "bad");
  assert(result === null, "Should refuse an invalid card");
});

test("playCard: accepts the same color", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "good", color: "red", value: "3" }];
  const result = playCard(state, "1", "good");
  assert(result !== null, "Should accept");
  assert(result!.topCard.id === "good", "Top card should be the played card");
});

test("playCard: accepts the same value with a different color", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "good", color: "blue", value: "5" }];
  const result = playCard(state, "1", "good");
  assert(result !== null, "Should accept the same value");
  assert(result!.currentColor === "blue", "Color should change to blue");
});

test("playCard: refuses a disconnected player", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.players[0].disconnected = true;
  const card = state.players[0].hand[0];
  const result = playCard(state, "1", card.id);
  assert(result === null, "Should refuse a disconnected player");
});

test("playCard: refuses if the game is over", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.status = GameStatus.FINISHED;
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "good", color: "red", value: "3" }];
  const result = playCard(state, "1", "good");
  assert(result === null, "Should refuse if the game is over");
});

// ============================================================
// WILD
// ============================================================

test("playCard: wild changes the color", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.players[0].hand = [{ id: "w", color: "wild", value: "wild" }];
  const result = playCard(state, "1", "w", "green");
  assert(result !== null, "Should accept wild");
  assert(result!.currentColor === "green", "Color should be green");
});

test("playCard: wild refused without chosenColor", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.players[0].hand = [{ id: "w", color: "wild", value: "wild" }];
  const result = playCard(state, "1", "w");
  assert(result === null, "Should refuse wild without a color");
});

test("playCard: wild refuses an invalid color", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.players[0].hand = [{ id: "w", color: "wild", value: "wild" }];
  const result = playCard(state, "1", "w", "purple");
  assert(result === null, "Should refuse an invalid color");
});

test("playCard: wild_draw4 makes the next player draw 4 and changes the color", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.players[0].hand = [{ id: "wd", color: "wild", value: "wild_draw4" }];
  const bobHandBefore = state.players[1].hand.length;
  const result = playCard(state, "1", "wd", "yellow");
  assert(result !== null, "Should accept wild_draw4");
  assert(result!.currentColor === "yellow", "Color should be yellow");
  assert(
    state.players[1].hand.length === bobHandBefore + 4,
    "B should have +4 cards",
  );
});

test("playCard: wild_draw4 refused without chosenColor", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.players[0].hand = [{ id: "wd", color: "wild", value: "wild_draw4" }];
  const result = playCard(state, "1", "wd");
  assert(result === null, "Should refuse wild_draw4 without a color");
});

// ============================================================
// EFFECTS
// ============================================================

test("playCard: skip skips the next player", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "s", color: "red", value: "skip" }];
  playCard(state, "1", "s");
  assert(state.players[2].isCurrentTurn === true, "Should skip B, C's turn");
});

test("playCard: reverse flips the direction", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "r", color: "red", value: "reverse" }];
  playCard(state, "1", "r");
  assert(state.direction === -1, "Direction should be -1");
  assert(
    state.players[2].isCurrentTurn === true,
    "C's turn (reversed direction)",
  );
});

test("playCard: reverse with 2 players acts like skip", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [
    { id: "r", color: "red", value: "reverse" },
    { id: "extra", color: "red", value: "3" },
  ];
  playCard(state, "1", "r");
  assert(
    state.players[0].isCurrentTurn === true,
    "With 2 players, reverse should come back to A",
  );
});

test("playCard: draw2 makes the next player draw 2 and skips their turn", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "d", color: "red", value: "draw2" }];
  const bobHandBefore = state.players[1].hand.length;
  playCard(state, "1", "d");
  assert(
    state.players[1].hand.length === bobHandBefore + 2,
    "B should have +2 cards",
  );
  assert(
    state.players[2].isCurrentTurn === true,
    "C's turn (B lost their turn)",
  );
});

// ============================================================
// DRAW CARD
// ============================================================

test("drawCard: player draws a card", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  const handBefore = state.players[0].hand.length;
  const pileBefore = state.drawPile.length;
  const result = drawCard(state, "1");
  assert(result !== null, "Should succeed");
  assert(
    state.players[0].hand.length === handBefore + 1,
    "Hand should have +1 card",
  );
  assert(
    state.drawPile.length === pileBefore - 1,
    "Draw pile should have -1 card",
  );
});

test("drawCard: refuses if it is not the player's turn", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  const result = drawCard(state, "2");
  assert(result === null, "Should refuse");
});

test("drawCard: moves to the next player after drawing", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  drawCard(state, "1");
  assert(state.players[1].isCurrentTurn === true, "Should be B's turn");
});

test("drawCard: refuses a disconnected player", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.players[0].disconnected = true;
  const result = drawCard(state, "1");
  assert(result === null, "Should refuse a disconnected player");
});

test("drawCard: drawing rebuilds the deck from the discard pile", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
  );
  state.discardPile.push(...state.drawPile);
  state.drawPile = [];
  state.drawPileCount = 0;
  const result = drawCard(state, "1");
  assert(result !== null, "Should succeed");
  assert(
    state.drawPile.length > 0 || state.players[0].hand.length === 8,
    "Should have drawn",
  );
});

// ============================================================
// MODE RANKED
// ============================================================

test("ranked: the game goes on after a winner", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.RANKED,
  );
  const playableCard = {
    id: "test-card",
    color: state.currentColor,
    value: state.topCard.value,
  };
  state.players[0].hand = [playableCard];
  const result = playCard(state, "1", "test-card");
  assert(result !== null, "Should succeed");
  assert(result!.ranking.length === 1, "One player in the ranking");
  assert(result!.ranking[0] === "1", "A should be first");
  assert(result!.status === GameStatus.IN_PROGRESS, "Game should go on");
});

test("ranked: the game ends when 1 player is left", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.RANKED,
  );
  const playableCard = {
    id: "test-card",
    color: state.currentColor,
    value: state.topCard.value,
  };
  state.players[0].hand = [playableCard];
  const result = playCard(state, "1", "test-card");
  assert(result !== null, "Should succeed");
  assert(result!.status === GameStatus.FINISHED, "Game should be over");
  assert(result!.winnerId === "1", "A should be the winner");
});

test("ranked: the ranking is in finishing order", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.RANKED,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "c1", color: "red", value: "3" }];
  playCard(state, "1", "c1");
  assert(state.ranking[0] === "1", "A should be 1st");
  assert(state.status === GameStatus.IN_PROGRESS, "Game goes on");

  state.currentColor = "red";
  state.players[1].hand = [{ id: "c2", color: "red", value: "7" }];
  state.players[1].isCurrentTurn = true;
  playCard(state, "2", "c2");
  assert(state.ranking[1] === "2", "B should be 2nd");
  assert(state.ranking.length === 3, "Full ranking");
  assert(state.status === GameStatus.FINISHED, "Game over");
  assert(state.winnerId === "1", "A stays the winner");
});

// ============================================================
// CLASSIC WIN
// ============================================================

test("classic: the game ends at the first winner", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "c1", color: "red", value: "3" }];
  const result = playCard(state, "1", "c1");
  assert(result !== null, "Should succeed");
  assert(result!.status === GameStatus.FINISHED, "Game over");
  assert(result!.winnerId === "1", "A wins");
  assert(
    result!.ranking.length === 1,
    "Ranking has a single player in classic",
  );
});

// ============================================================
// STACKING
// ============================================================

test("stacking none: draw2 makes the next player draw right away", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "d", color: "red", value: "draw2" }];
  const bobBefore = state.players[1].hand.length;
  playCard(state, "1", "d");
  assert(
    state.players[1].hand.length === bobBefore + 2,
    "B should draw 2 right away",
  );
  assert(state.pendingDrawCount === 0, "pendingDrawCount should stay 0");
});

test("stacking same: draw2 adds up pendingDrawCount", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "same",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "d1", color: "red", value: "draw2" }];
  playCard(state, "1", "d1");
  assert(state.pendingDrawCount === 2, "pendingDrawCount should be 2");
  assert(state.players[1].isCurrentTurn === true, "B's turn");
});

test("stacking same: B can answer with a draw2", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "same",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [
    { id: "d1", color: "red", value: "draw2" },
    { id: "keep", color: "blue", value: "1" },
  ];
  playCard(state, "1", "d1");

  state.players[1].hand = [
    { id: "d2", color: "blue", value: "draw2" },
    { id: "extra", color: "green", value: "5" },
  ];
  const result = playCard(state, "2", "d2");
  assert(result !== null, "B should be able to play a draw2");
  assert(state.pendingDrawCount === 4, "pendingDrawCount should be 4");
  assert(state.players[2].isCurrentTurn === true, "C's turn");
});

test("stacking same: B cannot play a normal card when pendingDrawCount > 0", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "same",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "d1", color: "red", value: "draw2" }];
  playCard(state, "1", "d1");

  state.players[1].hand = [{ id: "normal", color: "red", value: "3" }];
  const result = playCard(state, "2", "normal");
  assert(result === null, "B must not be able to play a normal card");
});

test("stacking same: B cannot stack a wild_draw4 on a draw2", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "same",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [
    { id: "d1", color: "red", value: "draw2" },
    { id: "keep", color: "blue", value: "1" },
  ];
  playCard(state, "1", "d1");

  state.players[1].hand = [{ id: "wd", color: "wild", value: "wild_draw4" }];
  const result = playCard(state, "2", "wd", "blue");
  assert(result === null, "B must not be able to stack +4 on +2 in same mode");
});

test("stacking all: B can stack a wild_draw4 on a draw2", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "all",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [
    { id: "d1", color: "red", value: "draw2" },
    { id: "keep", color: "blue", value: "1" },
  ];
  playCard(state, "1", "d1");

  state.players[1].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "extra", color: "green", value: "1" },
  ];
  const result = playCard(state, "2", "wd", "blue");
  assert(result !== null, "B should be able to stack +4 on +2 in all mode");
  assert(state.pendingDrawCount === 6, "pendingDrawCount should be 6");
});

test("stacking: drawCard draws the whole pendingDrawCount", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "same",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "d1", color: "red", value: "draw2" }];
  playCard(state, "1", "d1");

  const bobBefore = state.players[1].hand.length;
  drawCard(state, "2");
  assert(state.players[1].hand.length === bobBefore + 2, "B should draw 2");
  assert(state.pendingDrawCount === 0, "pendingDrawCount should be reset to 0");
});

// ============================================================
// SEVEN ZERO RULE
// ============================================================

test("sevenZeroRule: 7 swaps the hands of two players", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: true,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  const aliceHand = [
    { id: "s7", color: "red", value: "7" },
    { id: "a2", color: "blue", value: "3" },
  ];
  const bobHand = [
    { id: "b1", color: "green", value: "1" },
    { id: "b2", color: "yellow", value: "9" },
  ];
  state.players[0].hand = [...aliceHand];
  state.players[1].hand = [...bobHand];

  playCard(state, "1", "s7", undefined, "2");

  // After the swap, Alice has Bob's hand (minus the played card)
  assert(
    state.players[0].hand.length === 2,
    "A should have 2 cards (B's hand)",
  );
  assert(
    state.players[0].hand.some((c) => c.id === "b1"),
    "A should have B's card b1",
  );
  assert(
    state.players[1].hand.length === 1,
    "B should have 1 card (A's hand minus the 7)",
  );
  assert(
    state.players[1].hand.some((c) => c.id === "a2"),
    "B should have A's card a2",
  );
});

test("sevenZeroRule: 7 refused without targetUserId", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: true,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "s7", color: "red", value: "7" }];
  const result = playCard(state, "1", "s7");
  assert(result === null, "Should refuse 7 without a target");
});

test("sevenZeroRule: 7 refuses a disconnected target", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: true,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "s7", color: "red", value: "7" }];
  state.players[1].disconnected = true;
  const result = playCard(state, "1", "s7", undefined, "2");
  assert(result === null, "Should refuse a disconnected target");
});

test("sevenZeroRule: 0 rotates the hands (direction 1)", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: true,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";

  state.players[0].hand = [
    { id: "z", color: "red", value: "0" },
    { id: "a1", color: "blue", value: "1" },
  ];
  state.players[1].hand = [{ id: "b1", color: "green", value: "2" }];
  state.players[2].hand = [{ id: "c1", color: "yellow", value: "3" }];

  playCard(state, "1", "z");

  // Direction 1: A gets C's hand, B gets A's hand, C gets B's hand
  assert(
    state.players[0].hand.some((c) => c.id === "c1"),
    "A should have C's card",
  );
  assert(
    state.players[1].hand.some((c) => c.id === "a1"),
    "B should have A's card",
  );
  assert(
    state.players[2].hand.some((c) => c.id === "b1"),
    "C should have B's card",
  );
});

test("sevenZeroRule off: 7 and 0 are normal cards", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [
    { id: "s7", color: "red", value: "7" },
    { id: "extra", color: "red", value: "1" },
  ];
  const bobBefore = state.players[1].hand.length;
  const result = playCard(state, "1", "s7");
  assert(result !== null, "Should accept 7 as a normal card");
  assert(
    state.players[1].hand.length === bobBefore,
    "B must not have changed hands",
  );
});

// ============================================================
// JUMP IN
// ============================================================

test("jumpIn: allows playing out of turn with an identical card", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: true,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  // It is A's turn, but C has the same card as the topCard
  state.players[2].hand = [
    { id: "jump", color: "red", value: "5" },
    { id: "extra", color: "blue", value: "1" },
  ];

  const result = playCard(state, "3", "jump");
  assert(result !== null, "C should be able to jump in");
  assert(result!.topCard.id === "jump", "Top card should be C's card");
});

test("jumpIn: refuses out of turn if the card is not identical", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: true,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  // Same color but different value
  state.players[2].hand = [{ id: "nojump", color: "red", value: "3" }];

  const result = playCard(state, "3", "nojump");
  assert(
    result === null,
    "C must not be able to jump in with a different card",
  );
});

test("jumpIn off: refuses out of turn even with an identical card", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[2].hand = [{ id: "jump", color: "red", value: "5" }];

  const result = playCard(state, "3", "jump");
  assert(result === null, "C must not be able to jump in if jumpIn is off");
});

test("jumpIn: the turn resumes from the player who jumped in", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: true,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[2].hand = [
    { id: "jump", color: "red", value: "5" },
    { id: "extra", color: "blue", value: "1" },
  ];

  playCard(state, "3", "jump");
  // After C's jump-in, the turn moves on from C → direction 1 → A
  assert(
    state.players[0].isCurrentTurn === true,
    "After C's jump-in, A's turn",
  );
});

// ============================================================
// BLUFF CHALLENGE
// ============================================================

test("bluffChallenge: wild_draw4 does not make the next player draw right away", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: true,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "extra", color: "blue", value: "1" },
  ];
  const bobBefore = state.players[1].hand.length;

  playCard(state, "1", "wd", "blue");

  assert(
    state.players[1].hand.length === bobBefore,
    "B must NOT draw right away",
  );
  assert(state.lastWildDraw4 !== undefined, "lastWildDraw4 should be set");
  assert(
    state.lastWildDraw4!.playerId === "1",
    "lastWildDraw4 should point to A",
  );
});

test("bluffChallenge: stores hadMatchingColor = true if the player had the color", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: true,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  // A has a +4 AND a red card → they bluff
  state.players[0].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "redcard", color: "red", value: "3" },
  ];

  playCard(state, "1", "wd", "blue");

  assert(
    state.lastWildDraw4!.hadMatchingColor === true,
    "hadMatchingColor should be true",
  );
});

test("bluffChallenge: stores hadMatchingColor = false if the player did not have the color", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: true,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  // A has a +4 but NO red card → no bluff
  state.players[0].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "bluecard", color: "blue", value: "3" },
  ];

  playCard(state, "1", "wd", "blue");

  assert(
    state.lastWildDraw4!.hadMatchingColor === false,
    "hadMatchingColor should be false",
  );
});

test("bluffChallenge: stores previousColor", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: true,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "wd", color: "wild", value: "wild_draw4" }];

  playCard(state, "1", "wd", "green");

  assert(
    state.lastWildDraw4!.previousColor === "red",
    "previousColor should be red",
  );
  assert(state.currentColor === "green", "currentColor should be green");
});

test("bluffChallenge off: wild_draw4 makes the next player draw normally", () => {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand = [{ id: "wd", color: "wild", value: "wild_draw4" }];
  const bobBefore = state.players[1].hand.length;

  playCard(state, "1", "wd", "blue");

  assert(
    state.players[1].hand.length === bobBefore + 4,
    "B should draw 4 right away",
  );
  assert(
    state.lastWildDraw4 === undefined,
    "lastWildDraw4 should stay undefined",
  );
});

// ============================================================
// REFUSED MOVE = UNCHANGED STATE
// ============================================================

// Snapshot of everything a move can change
function snapshot(state: InternalGameState) {
  return {
    hands: state.players.map((p) => p.hand.map((c) => c.id).join(",")),
    topCard: state.topCard.id,
    discard: state.discardPile.length,
    current: state.players.find((p) => p.isCurrentTurn)?.userId,
    color: state.currentColor,
    direction: state.direction,
    pending: state.pendingDrawCount,
    lastWildDraw4: state.lastWildDraw4 === undefined,
  };
}

function assertUnchanged(
  before: ReturnType<typeof snapshot>,
  state: InternalGameState,
) {
  const after = snapshot(state);
  assert(before.topCard === after.topCard, "The top card changed");
  assert(before.discard === after.discard, "The discard pile changed");
  assert(before.current === after.current, "The turn changed");
  assert(before.color === after.color, "The current color changed");
  assert(before.direction === after.direction, "The direction changed");
  assert(before.pending === after.pending, "pendingDrawCount changed");
  assert(before.lastWildDraw4 === after.lastWildDraw4, "lastWildDraw4 changed");
  for (let i = 0; i < before.hands.length; i++) {
    assert(
      before.hands[i] === after.hands[i],
      `The hand of player ${i + 1} changed`,
    );
  }
}

const AUDIT_SETTINGS = {
  stacking: "none" as const,
  sevenZeroRule: true,
  jumpIn: true,
  bluffChallenge: false,
  unoCallout: false,
};

function auditGame(nbPlayers = 3) {
  const participants = [
    { id: "1", username: "A" },
    { id: "2", username: "B" },
    { id: "3", username: "C" },
  ].slice(0, nbPlayers);
  const state = createGame(participants, GameMode.CLASSIC, AUDIT_SETTINGS);
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  return state;
}

test("audit: wild without a color → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "w", color: "wild", value: "wild" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "1", "w") === null, "Should refuse");
  assertUnchanged(before, state);
});

test("audit: wild with an invalid color → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "w", color: "wild", value: "wild" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "1", "w", "purple") === null, "Should refuse");
  assertUnchanged(before, state);
});

test("audit: +4 without a color → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "1", "wd") === null, "Should refuse");
  assertUnchanged(before, state);
});

test("audit: +4 with an invalid color → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "1", "wd", "purple") === null, "Should refuse");
  assertUnchanged(before, state);
});

test("audit: +4 with the color 'wild' → refused", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(
    playCard(state, "1", "wd", "wild") === null,
    "'wild' is not a playable color",
  );
  assertUnchanged(before, state);
});

test("audit: +4 with a valid color → accepted", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "wd", color: "wild", value: "wild_draw4" },
    { id: "keep", color: "blue", value: "1" },
  ];
  assert(playCard(state, "1", "wd", "green") !== null, "Should accept green");
  assert(state.currentColor === "green", "The color should be green");
});

test("audit: 7 without a target → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "s7", color: "red", value: "7" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "1", "s7") === null, "Should refuse");
  assertUnchanged(before, state);
});

test("audit: 7 with a disconnected target → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "s7", color: "red", value: "7" },
    { id: "keep", color: "blue", value: "1" },
  ];
  state.players[1].disconnected = true;
  const before = snapshot(state);
  assert(playCard(state, "1", "s7", undefined, "2") === null, "Should refuse");
  assertUnchanged(before, state);
});

test("audit: 7 that targets itself → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "s7", color: "red", value: "7" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "1", "s7", undefined, "1") === null, "Should refuse");
  assertUnchanged(before, state);
});

test("audit: 7 with an unknown target → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "s7", color: "red", value: "7" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(
    playCard(state, "1", "s7", undefined, "unknown") === null,
    "Should refuse",
  );
  assertUnchanged(before, state);
});

test("audit: 7 with a valid target → accepted, the hands are swapped", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "s7", color: "red", value: "7" },
    { id: "a1", color: "blue", value: "1" },
  ];
  state.players[1].hand = [{ id: "b1", color: "green", value: "2" }];
  assert(playCard(state, "1", "s7", undefined, "2") !== null, "Should accept");
  assert(
    state.players[0].hand.some((c) => c.id === "b1"),
    "A should have B's hand",
  );
  assert(
    state.players[1].hand.some((c) => c.id === "a1"),
    "B should have A's hand",
  );
});

test("audit: invalid card → refused, nothing changes", () => {
  const state = auditGame();
  state.players[0].hand = [
    { id: "bad", color: "blue", value: "3" },
    { id: "keep", color: "green", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "1", "bad") === null, "Should refuse");
  assertUnchanged(before, state);
});

// ---------------- Jump-in ----------------

test("audit: jump-in with a different card → refused, the turn does not move", () => {
  const state = auditGame();
  // It is A's turn; C tries to jump in with a card that is not identical
  state.players[2].hand = [
    { id: "nope", color: "red", value: "3" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "3", "nope") === null, "Should refuse");
  assertUnchanged(before, state);
  assert(state.players[0].isCurrentTurn, "The turn should stay with A");
  assert(!state.players[2].isCurrentTurn, "C must not have taken the turn");
});

test("audit: jump-in with an identical wild but no color → refused, the turn does not move", () => {
  const state = auditGame();
  state.topCard = { id: "topw", color: "wild", value: "wild" };
  state.currentColor = "red";
  state.players[2].hand = [
    { id: "w2", color: "wild", value: "wild" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "3", "w2") === null, "Should refuse");
  assertUnchanged(before, state);
  assert(state.players[0].isCurrentTurn, "The turn should stay with A");
});

test("audit: jump-in with an identical 7 but no target → refused, the turn does not move", () => {
  const state = auditGame();
  state.topCard = { id: "top7", color: "red", value: "7" };
  state.currentColor = "red";
  state.players[2].hand = [
    { id: "s7", color: "red", value: "7" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "3", "s7") === null, "Should refuse");
  assertUnchanged(before, state);
  assert(state.players[0].isCurrentTurn, "The turn should stay with A");
});

test("audit: jump-in turned off → refused, the turn does not move", () => {
  const state = auditGame();
  state.settings = { ...AUDIT_SETTINGS, jumpIn: false };
  state.players[2].hand = [
    { id: "same", color: "red", value: "5" },
    { id: "keep", color: "blue", value: "1" },
  ];
  const before = snapshot(state);
  assert(playCard(state, "3", "same") === null, "Should refuse");
  assertUnchanged(before, state);
});

test("audit: valid jump-in → accepted, the turn starts again from the player who jumped in", () => {
  const state = auditGame();
  state.players[2].hand = [
    { id: "same", color: "red", value: "5" },
    { id: "keep", color: "blue", value: "1" },
  ];
  assert(playCard(state, "3", "same") !== null, "Should accept");
  assert(state.topCard.id === "same", "C's card should be on the table");
  assert(state.players[0].isCurrentTurn, "After C, the turn comes back to A");
  assert(!state.players[1].isCurrentTurn, "B was skipped");
});

// ============================================================
// RESULTS
// ============================================================

// ============================================================
// BLUFF CHALLENGE - PENDING +4
// ============================================================

function setupPendingWildDraw4(jumpIn = false): InternalGameState {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn,
      bluffChallenge: true,
      unoCallout: false,
    },
  );
  state.players[0].hand.push({ id: "w4", color: "wild", value: "wild_draw4" });
  playCard(state, "1", "w4", "red");
  return state;
}

test("bluff: the target cannot play a card instead of answering the +4", () => {
  const state = setupPendingWildDraw4();
  assert(!!state.lastWildDraw4, "the +4 should be pending");
  assert(
    state.players[1].isCurrentTurn,
    "it is up to the target (B) to answer",
  );

  state.players[1].hand.push({ id: "r5", color: "red", value: "5" });
  const handSize = state.players[1].hand.length;
  const result = playCard(state, "2", "r5");

  assert(result === null, "the move should be refused");
  assert(state.players[1].hand.length === handSize, "B's hand is untouched");
  assert(!!state.lastWildDraw4, "the +4 is still pending");
});

test("bluff: the target cannot draw a card instead of answering the +4", () => {
  const state = setupPendingWildDraw4();
  const handSize = state.players[1].hand.length;

  assert(drawCard(state, "2") === null, "the draw should be refused");
  assert(state.players[1].hand.length === handSize, "B did not draw");
  assert(state.players[1].isCurrentTurn, "it is still up to B to answer");
});

test("bluff: no jump-in on a pending +4", () => {
  const state = setupPendingWildDraw4(true);
  state.players[2].hand.push({ id: "w4b", color: "wild", value: "wild_draw4" });

  assert(
    playCard(state, "3", "w4b", "blue") === null,
    "the jump-in should be refused",
  );
  assert(
    state.lastWildDraw4?.playerId === "1",
    "the pending +4 is not overwritten",
  );
});

// ============================================================
// 7-0 RULE - LAST CARD
// ============================================================

function setupSevenZero(mode: GameMode): InternalGameState {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    mode,
    {
      stacking: "none",
      sevenZeroRule: true,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  return state;
}

test("7-0: playing a 7 as the last card wins, without a swap", () => {
  const state = setupSevenZero(GameMode.CLASSIC);
  state.players[0].hand = [{ id: "r7", color: "red", value: "7" }];
  const bHand = state.players[1].hand.length;

  playCard(state, "1", "r7", undefined, "2");

  assert(state.status === GameStatus.FINISHED, "the game should be over");
  assert(state.winnerId === "1", "A should win");
  assert(state.players[0].hand.length === 0, "A has no cards left");
  assert(state.players[1].hand.length === bHand, "B's hand is untouched");
});

test("7-0: playing a 0 as the last card wins, without a rotation", () => {
  const state = setupSevenZero(GameMode.CLASSIC);
  state.players[0].hand = [{ id: "r0", color: "red", value: "0" }];
  const hands = state.players.map((p) => p.hand.length);

  playCard(state, "1", "r0");

  assert(state.status === GameStatus.FINISHED, "the game should be over");
  assert(state.winnerId === "1", "A should win");
  assert(
    state.players.every((p, i) => i === 0 || p.hand.length === hands[i]),
    "the other hands are untouched",
  );
});

test("7-0: in ranked, a 7 as the last card ranks the player without a swap", () => {
  const state = setupSevenZero(GameMode.RANKED);
  state.players[0].hand = [{ id: "r7", color: "red", value: "7" }];
  const bHand = state.players[1].hand.length;

  playCard(state, "1", "r7", undefined, "2");

  assert(state.ranking[0] === "1", "A should be ranked first");
  assert(state.players[1].hand.length === bHand, "B's hand is untouched");
  assert(
    state.status === GameStatus.IN_PROGRESS,
    "the game goes on between B and C",
  );
});

test("7-0: with several cards, the 7 still swaps the hands", () => {
  const state = setupSevenZero(GameMode.CLASSIC);
  state.players[0].hand = [
    { id: "r7", color: "red", value: "7" },
    { id: "b1", color: "blue", value: "1" },
  ];
  const bHand = state.players[1].hand.length;

  playCard(state, "1", "r7", undefined, "2");

  assert(state.players[0].hand.length === bHand, "A gets B's hand");
  assert(state.players[1].hand.length === 1, "B gets A's blue 1");
});

// ============================================================
// STACKING + BLUFF
// ============================================================

function setupStackingBluff(): InternalGameState {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "all",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: true,
      unoCallout: false,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  return state;
}

test("stacking+bluff: a +4 played on a +2 adds to the stack, without a bluff", () => {
  const state = setupStackingBluff();
  state.players[0].hand.push({ id: "d2", color: "red", value: "draw2" });
  state.players[1].hand.push({ id: "w4", color: "wild", value: "wild_draw4" });

  playCard(state, "1", "d2");
  assert(state.pendingDrawCount === 2, "the stack should be 2");
  playCard(state, "2", "w4", "blue");

  assert(state.lastWildDraw4 === undefined, "no bluff window");
  assert(state.pendingDrawCount === 6, "the stack should be 6");
  assert(state.players[2].isCurrentTurn, "it is up to C to answer the stack");

  const cHand = state.players[2].hand.length;
  drawCard(state, "3");
  assert(state.players[2].hand.length === cHand + 6, "C draws the whole stack");
  assert(state.pendingDrawCount === 0, "the stack is emptied");
});

test("stacking+bluff: a +4 outside a stack always opens the bluff window", () => {
  const state = setupStackingBluff();
  state.players[0].hand.push({ id: "w4", color: "wild", value: "wild_draw4" });

  playCard(state, "1", "w4", "blue");

  assert(!!state.lastWildDraw4, "the bluff window should be open");
  assert(state.pendingDrawCount === 0, "no running stack");
  assert(state.players[1].isCurrentTurn, "it is up to B to answer the +4");
});

// ============================================================
// RECORDED ACTIONS (lastActions)
// ============================================================

function setupActions(
  settings: Partial<InternalGameState["settings"]> = {},
): InternalGameState {
  const state = createGame(
    [
      { id: "1", username: "A" },
      { id: "2", username: "B" },
      { id: "3", username: "C" },
    ],
    GameMode.CLASSIC,
    {
      stacking: "none",
      sevenZeroRule: false,
      jumpIn: false,
      bluffChallenge: false,
      unoCallout: false,
      ...settings,
    },
  );
  state.topCard = { id: "top", color: "red", value: "5" };
  state.currentColor = "red";
  state.players[0].hand.push({ id: "keep", color: "blue", value: "1" });
  return state;
}

test("actions: a played card is recorded with an increasing seq", () => {
  const state = setupActions();
  state.players[0].hand.push({ id: "r3", color: "red", value: "3" });
  state.players[1].hand.push({ id: "r4", color: "red", value: "4" });

  playCard(state, "1", "r3");
  playCard(state, "2", "r4");

  const [a, b] = state.pendingActions;
  assert(a.type === "card_played" && a.userId === "1", "A played");
  assert(
    a.type === "card_played" && a.card.id === "r3",
    "the card is recorded",
  );
  assert(b.type === "card_played" && b.userId === "2", "then B played");
  assert(b.seq === a.seq + 1, "the seqs follow each other");
});

test("actions: a +2 without stacking records the card then the next player's draw", () => {
  const state = setupActions();
  state.players[0].hand.push({ id: "d2", color: "red", value: "draw2" });
  const bHand = [...state.players[1].hand];

  playCard(state, "1", "d2");

  const [played, drawn] = state.pendingActions;
  assert(played.type === "card_played", "first the played card");
  assert(drawn.type === "cards_drawn", "then the draw");
  if (drawn.type !== "cards_drawn") return;
  assert(drawn.userId === "2" && drawn.count === 2, "B draws 2 cards");
  assert(drawn.reason === "draw2", "draw2 reason");
  assert(
    drawn.cards!.every((c) => !bHand.includes(c)) &&
      drawn.cards!.every((c) => state.players[1].hand.includes(c)),
    "the recorded cards are the ones added to B's hand",
  );
});

test("actions: a wild's chosen color is recorded", () => {
  const state = setupActions();
  state.players[0].hand.push({ id: "w", color: "wild", value: "wild" });
  playCard(state, "1", "w", "green");
  const [a] = state.pendingActions;
  assert(
    a.type === "card_played" && a.chosenColor === "green",
    "chosenColor = green",
  );
});

test("actions: a 7 with the 7-0 rule records the target and the swap", () => {
  const state = setupActions({ sevenZeroRule: true });
  state.players[0].hand.push({ id: "r7", color: "red", value: "7" });
  playCard(state, "1", "r7", undefined, "3");
  const [played, swapped] = state.pendingActions;
  assert(
    played.type === "card_played" && played.targetUserId === "3",
    "the target of the 7 is recorded",
  );
  assert(
    swapped.type === "hands_swapped" &&
      swapped.userId === "1" &&
      swapped.targetUserId === "3",
    "the A <-> C swap is recorded",
  );
});

test("actions: voluntary draw, stack and AFK each have their reason", () => {
  const voluntary = setupActions();
  drawCard(voluntary, "1");
  const v = voluntary.pendingActions[0];
  assert(
    v.type === "cards_drawn" && v.reason === "voluntary" && v.count === 1,
    "voluntary draw of one card",
  );
  assert(
    v.type === "cards_drawn" &&
      v.cards![0] === voluntary.players[0].hand.at(-1),
    "the recorded card is the drawn one",
  );

  const stack = setupActions({ stacking: "all" });
  stack.players[0].hand.push({ id: "d2", color: "red", value: "draw2" });
  playCard(stack, "1", "d2");
  drawCard(stack, "2");
  const s = stack.pendingActions.at(-1)!;
  assert(
    s.type === "cards_drawn" && s.reason === "stack" && s.count === 2,
    "B takes the stack of 2",
  );

  const afk = setupActions();
  drawCard(afk, "1", true);
  const f = afk.pendingActions[0];
  assert(
    f.type === "cards_drawn" && f.reason === "afk" && f.auto === true,
    "AFK draw marked auto",
  );
});

test("actions: the winner is recorded as finished, rank 1", () => {
  const state = setupActions();
  state.players[0].hand = [{ id: "last", color: "red", value: "3" }];
  playCard(state, "1", "last");
  const finished = state.pendingActions.at(-1)!;
  assert(
    finished.type === "player_finished" &&
      finished.userId === "1" &&
      finished.rank === 1,
    "A finished first",
  );
});

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
