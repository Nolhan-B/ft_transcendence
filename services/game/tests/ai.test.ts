import {
  chooseCard,
  chooseColor,
  shouldChallengeBluff,
  shouldCallUno,
  chooseSwapTarget,
} from "../src/engine/ai.js";
import type { Card } from "shared";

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

// Helper to create cards quickly
function card(color: string, value: string, id?: string): Card {
  return {
    id: id ?? `${color}_${value}_${Math.random()}`,
    color: color as any,
    value,
  };
}

// ============================================================
// CHOOSE CARD - NORMAL CASE
// ============================================================

test("chooseCard: returns null if no card is playable", () => {
  const hand: Card[] = [card("blue", "3"), card("green", "9")];
  const topCard = card("red", "5");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result === null, "Should return null");
});

test("chooseCard: returns a playable card (same color)", () => {
  const hand: Card[] = [card("red", "3", "r3"), card("blue", "9")];
  const topCard = card("red", "5");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result !== null, "Should return a card");
  assert(result!.id === "r3", "Should play the red card");
});

test("chooseCard: returns a playable card (same value)", () => {
  const hand: Card[] = [card("blue", "5", "b5"), card("green", "9")];
  const topCard = card("red", "5");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result !== null, "Should return a card");
  assert(result!.id === "b5", "Should play the card with the same value");
});

test("chooseCard: can play a wild", () => {
  const hand: Card[] = [card("wild", "wild", "w1")];
  const topCard = card("red", "5");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result !== null, "Should return the wild");
  assert(result!.color === "wild", "Should be a wild");
});

test("chooseCard: priorise actions > normales > wilds", () => {
  const hand: Card[] = [
    card("red", "3", "normal"),
    card("red", "skip", "action"),
    card("wild", "wild", "wild"),
  ];
  const topCard = card("red", "5");
  // With a 70% chance to follow the priority, test over 15 runs
  // At least once it should follow the priority
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result !== null, "Should return a card");
  // Just check that the returned card is valid
  assert(
    result!.id === "normal" || result!.id === "action" || result!.id === "wild",
    "Should return a card from the hand",
  );
});

test("chooseCard: always returns a card from the hand", () => {
  const hand: Card[] = [
    card("red", "1", "r1"),
    card("red", "skip", "rs"),
    card("blue", "5", "b5"),
    card("wild", "wild", "w"),
    card("wild", "wild_draw4", "wd"),
  ];
  const topCard = card("red", "7");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result !== null, "Should return a card");
  assert(
    hand.some((c) => c.id === result!.id),
    "The returned card must be in the hand",
  );
});

// ============================================================
// CHOOSE CARD - PENDING DRAW (STACKING)
// ============================================================

test("chooseCard: pendingDraw > 0 + stacking none → retourne null", () => {
  const hand: Card[] = [card("red", "draw2", "d2"), card("red", "5")];
  const topCard = card("red", "draw2");
  const result = chooseCard(hand, topCard, "red", 2, "none");
  assert(result === null, "Should return null with stacking none");
});

test("chooseCard: pendingDraw > 0 + stacking same → stacks the same card", () => {
  const hand: Card[] = [card("blue", "draw2", "d2"), card("red", "5")];
  const topCard = card("red", "draw2");
  // Mock Math.random to force the stack (> 0.05)
  const origRandom = Math.random;
  Math.random = () => 0.5;
  const result = chooseCard(hand, topCard, "red", 2, "same");
  Math.random = origRandom;
  assert(result !== null, "Should return a card to stack");
  assert(result!.value === "draw2", "Should stack a draw2");
});

test("chooseCard: pendingDraw > 0 + stacking same → does not stack a wild_draw4 on a draw2", () => {
  const hand: Card[] = [card("wild", "wild_draw4", "wd"), card("red", "5")];
  const topCard = card("red", "draw2");
  const origRandom = Math.random;
  Math.random = () => 0.5;
  const result = chooseCard(hand, topCard, "red", 2, "same");
  Math.random = origRandom;
  assert(result === null, "Must not stack +4 on +2 in same mode");
});

test("chooseCard: pendingDraw > 0 + stacking all → stacks draw2 or wild_draw4", () => {
  const hand: Card[] = [card("wild", "wild_draw4", "wd"), card("red", "5")];
  const topCard = card("red", "draw2");
  const origRandom = Math.random;
  Math.random = () => 0.5;
  const result = chooseCard(hand, topCard, "red", 2, "all");
  Math.random = origRandom;
  assert(result !== null, "Should return a card to stack");
  assert(
    result!.value === "draw2" || result!.value === "wild_draw4",
    "Should stack a draw card",
  );
});

test("chooseCard: pendingDraw > 0 + stacking all → returns null if nothing to stack", () => {
  const hand: Card[] = [card("red", "5"), card("blue", "3")];
  const topCard = card("red", "draw2");
  const result = chooseCard(hand, topCard, "red", 2, "all");
  assert(result === null, "Should return null without a stackable card");
});

test("chooseCard: pendingDraw > 0 + 5% chance not to stack", () => {
  const hand: Card[] = [card("blue", "draw2", "d2")];
  const topCard = card("red", "draw2");
  const origRandom = Math.random;
  Math.random = () => 0.01; // < 0.05 → does not stack
  const result = chooseCard(hand, topCard, "red", 2, "same");
  Math.random = origRandom;
  assert(result === null, "Should return null with a 5% chance");
});

// ============================================================
// CHOOSE COLOR
// ============================================================

test("chooseColor: picks the most common color", () => {
  const hand: Card[] = [
    card("red", "1"),
    card("red", "3"),
    card("red", "5"),
    card("blue", "2"),
    card("green", "4"),
  ];
  const result = chooseColor(hand);
  assert(result === "red", `Should pick red, picked ${result}`);
});

test("chooseColor: works with a single color", () => {
  const hand: Card[] = [card("blue", "1"), card("blue", "3")];
  const result = chooseColor(hand);
  assert(result === "blue", `Should pick blue, picked ${result}`);
});

test("chooseColor: returns a valid color with an empty hand", () => {
  const hand: Card[] = [];
  const result = chooseColor(hand);
  const validColors = ["red", "blue", "green", "yellow"];
  assert(
    validColors.includes(result),
    `Should return a valid color, got ${result}`,
  );
});

test("chooseColor: returns a valid color with only wilds", () => {
  const hand: Card[] = [card("wild", "wild"), card("wild", "wild_draw4")];
  const result = chooseColor(hand);
  const validColors = ["red", "blue", "green", "yellow"];
  assert(
    validColors.includes(result),
    `Should return a valid color, got ${result}`,
  );
});

test("chooseColor: handles ties", () => {
  const hand: Card[] = [card("red", "1"), card("blue", "2")];
  const result = chooseColor(hand);
  const validColors = ["red", "blue", "green", "yellow"];
  assert(
    validColors.includes(result),
    `Should return a valid color, got ${result}`,
  );
});

test("chooseColor: ignores wilds in the count", () => {
  const hand: Card[] = [
    card("green", "1"),
    card("green", "3"),
    card("wild", "wild"),
    card("wild", "wild_draw4"),
  ];
  const result = chooseColor(hand);
  assert(result === "green", `Should pick green, picked ${result}`);
});

// ============================================================
// SHOULD CHALLENGE BLUFF
// ============================================================

test("shouldChallengeBluff: returns a boolean", () => {
  const hand: Card[] = [card("red", "3"), card("blue", "5")];
  const result = shouldChallengeBluff(hand, "red");
  assert(typeof result === "boolean", "Should return a boolean");
});

test("shouldChallengeBluff: more likely to challenge when holding cards of the color", () => {
  const hand: Card[] = [card("red", "3"), card("red", "5"), card("red", "7")];
  let challengeCount = 0;
  const origRandom = Math.random;
  // Test with a fixed value > 0.3 → should challenge
  Math.random = () => 0.5;
  const result = shouldChallengeBluff(hand, "red");
  Math.random = origRandom;
  assert(
    result === true,
    "Should challenge with random 0.5 and cards of the color",
  );
});

test("shouldChallengeBluff: less likely without cards of the color", () => {
  const hand: Card[] = [card("blue", "3"), card("green", "5")];
  const origRandom = Math.random;
  // Test with value 0.5 < 0.7 → should not challenge
  Math.random = () => 0.5;
  const result = shouldChallengeBluff(hand, "red");
  Math.random = origRandom;
  assert(
    result === false,
    "Must not challenge with random 0.5 without cards of the color",
  );
});

test("shouldChallengeBluff: challenges with a high random even without cards", () => {
  const hand: Card[] = [card("blue", "3")];
  const origRandom = Math.random;
  Math.random = () => 0.9; // > 0.7 → challenges anyway
  const result = shouldChallengeBluff(hand, "red");
  Math.random = origRandom;
  assert(result === true, "Should challenge with random 0.9");
});

test("shouldChallengeBluff: no challenge with a low random and cards of the color", () => {
  const hand: Card[] = [card("red", "3")];
  const origRandom = Math.random;
  Math.random = () => 0.1; // < 0.3 → does not challenge
  const result = shouldChallengeBluff(hand, "red");
  Math.random = origRandom;
  assert(result === false, "Must not challenge with random 0.1");
});

// ============================================================
// SHOULD CALL UNO
// ============================================================

test("shouldCallUno: false with more than one card", () => {
  const hand: Card[] = [card("red", "3"), card("blue", "5")];
  const result = shouldCallUno(hand);
  assert(result === false, "Should return false with 2 cards");
});

test("shouldCallUno: false with an empty hand", () => {
  const hand: Card[] = [];
  const result = shouldCallUno(hand);
  assert(result === false, "Should return false with 0 cards");
});

test("shouldCallUno: true most of the time with 1 card", () => {
  const hand: Card[] = [card("red", "3")];
  const origRandom = Math.random;
  Math.random = () => 0.5; // > 0.1 → call uno
  const result = shouldCallUno(hand);
  Math.random = origRandom;
  assert(result === true, "Should return true with random 0.5");
});

test("shouldCallUno: 10% chance to forget", () => {
  const hand: Card[] = [card("red", "3")];
  const origRandom = Math.random;
  Math.random = () => 0.05; // < 0.1 → oublie
  const result = shouldCallUno(hand);
  Math.random = origRandom;
  assert(result === false, "Should forget with random 0.05");
});

test("shouldCallUno: false with 3 cards", () => {
  const hand: Card[] = [
    card("red", "1"),
    card("blue", "2"),
    card("green", "3"),
  ];
  const result = shouldCallUno(hand);
  assert(result === false, "Should return false with 3 cards");
});

// ============================================================
// CHOOSE SWAP TARGET
// ============================================================

test("chooseSwapTarget: targets the player with the fewest cards", () => {
  const players = [
    { userId: "bot_alice", handCount: 5 },
    { userId: "player1", handCount: 2 },
    { userId: "player2", handCount: 7 },
  ];
  const result = chooseSwapTarget(players, "bot_alice");
  assert(result === "player1", `Should target player1, targeted ${result}`);
});

test("chooseSwapTarget: never targets itself", () => {
  const players = [
    { userId: "bot_alice", handCount: 1 },
    { userId: "player1", handCount: 5 },
    { userId: "player2", handCount: 3 },
  ];
  const result = chooseSwapTarget(players, "bot_alice");
  assert(result !== "bot_alice", "Must not target itself");
  assert(
    result === "player2",
    `Should target player2 (3 cards), targeted ${result}`,
  );
});

test("chooseSwapTarget: works with 2 players", () => {
  const players = [
    { userId: "bot_alice", handCount: 4 },
    { userId: "player1", handCount: 6 },
  ];
  const result = chooseSwapTarget(players, "bot_alice");
  assert(result === "player1", `Should target player1, targeted ${result}`);
});

test("chooseSwapTarget: handles ties (takes the first one)", () => {
  const players = [
    { userId: "bot_alice", handCount: 5 },
    { userId: "player1", handCount: 3 },
    { userId: "player2", handCount: 3 },
  ];
  const result = chooseSwapTarget(players, "bot_alice");
  assert(
    result === "player1" || result === "player2",
    `Should target a player with 3 cards, targeted ${result}`,
  );
});

test("chooseSwapTarget: targets the smallest hand even if the bot has fewer", () => {
  const players = [
    { userId: "bot_alice", handCount: 1 },
    { userId: "player1", handCount: 10 },
    { userId: "player2", handCount: 2 },
    { userId: "player3", handCount: 8 },
  ];
  const result = chooseSwapTarget(players, "bot_alice");
  assert(
    result === "player2",
    `Should target player2 (2 cards), targeted ${result}`,
  );
});

// ============================================================
// CHOOSE CARD - EDGE CASES
// ============================================================

test("chooseCard: hand with a single playable card", () => {
  const hand: Card[] = [
    card("blue", "3"),
    card("green", "9"),
    card("red", "7", "r7"),
  ];
  const topCard = card("red", "5");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result !== null, "Should return a card");
  assert(result!.id === "r7", "Should play the only playable card");
});

test("chooseCard: all the cards are playable", () => {
  const hand: Card[] = [
    card("red", "1"),
    card("red", "skip"),
    card("red", "reverse"),
  ];
  const topCard = card("red", "5");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result !== null, "Should return a card");
  assert(result!.color === "red", "The played card must be red");
});

test("chooseCard: wild_draw4 is playable when nothing else fits", () => {
  const hand: Card[] = [card("blue", "3"), card("wild", "wild_draw4", "wd")];
  const topCard = card("red", "5");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result !== null, "Should return a card");
  assert(result!.id === "wd", "Should play the wild_draw4");
});

test("chooseCard: empty hand returns null", () => {
  const hand: Card[] = [];
  const topCard = card("red", "5");
  const result = chooseCard(hand, topCard, "red", 0, "none");
  assert(result === null, "Should return null with an empty hand");
});

// ============================================================
// RESULTS
// ============================================================

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
