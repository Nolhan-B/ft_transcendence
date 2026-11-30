import {
  findMatch,
  eloRange,
  minPlayers,
  TARGET_PLAYERS,
  BASE_RANGE,
  MAX_RANGE,
} from "../src/engine/matchmaking.js";
import type { QueueEntry } from "../src/engine/matchmaking.js";

let passed = 0;
let failed = 0;

function test(name: string, fn: () => void) {
  try {
    fn();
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

// Fixed reference time: the tests do not depend on the clock
const NOW = 10_000_000;

// Creates a queue entry: `waitedMs` = how long they have been waiting
function entry(id: string, elo: number, waitedMs = 0): QueueEntry {
  return { userId: id, username: id, elo, joinedAt: NOW - waitedMs };
}

function ids(group: QueueEntry[] | null): string[] {
  return group ? group.map((e) => e.userId).sort() : [];
}

function spread(group: QueueEntry[]): number {
  const elos = group.map((e) => e.elo);
  return Math.max(...elos) - Math.min(...elos);
}

// ============================================================
// ELO RANGE
// ============================================================

test("eloRange: ±100 on arrival", () => {
  assert(eloRange(entry("a", 1000, 0), NOW) === BASE_RANGE, "Should be 100");
});

test("eloRange: stays at 100 right before 10s", () => {
  assert(eloRange(entry("a", 1000, 9_999), NOW) === 100, "Should be 100");
});

test("eloRange: goes to 150 at 10s", () => {
  assert(eloRange(entry("a", 1000, 10_000), NOW) === 150, "Should be 150");
});

test("eloRange: 250 at 30s", () => {
  assert(eloRange(entry("a", 1000, 30_000), NOW) === 250, "Should be 250");
});

test("eloRange: reaches the cap at 80s", () => {
  assert(
    eloRange(entry("a", 1000, 80_000), NOW) === MAX_RANGE,
    "Should be 500",
  );
});

test("eloRange: never goes over the cap", () => {
  const r = eloRange(entry("a", 1000, 3_600_000), NOW);
  assert(r === MAX_RANGE, `Should stay at 500 after 1h, is ${r}`);
});

test("eloRange: does not depend on the player's ELO", () => {
  const low = eloRange(entry("a", 200, 20_000), NOW);
  const high = eloRange(entry("b", 2500, 20_000), NOW);
  assert(low === high, "The range must only depend on the wait");
});

// ============================================================
// MIN PLAYERS
// ============================================================

test("minPlayers: wants 4 players on arrival", () => {
  assert(
    minPlayers(entry("a", 1000, 0), NOW) === TARGET_PLAYERS,
    "Should be 4",
  );
});

test("minPlayers: still wants 4 right before 20s", () => {
  assert(minPlayers(entry("a", 1000, 19_999), NOW) === 4, "Should be 4");
});

test("minPlayers: accepts 3 at 20s", () => {
  assert(minPlayers(entry("a", 1000, 20_000), NOW) === 3, "Should be 3");
});

test("minPlayers: still accepts 3 right before 40s", () => {
  assert(minPlayers(entry("a", 1000, 39_999), NOW) === 3, "Should be 3");
});

test("minPlayers: accepts 2 at 40s", () => {
  assert(minPlayers(entry("a", 1000, 40_000), NOW) === 2, "Should be 2");
});

test("minPlayers: never goes below 2", () => {
  assert(
    minPlayers(entry("a", 1000, 3_600_000), NOW) === 2,
    "Should stay at 2",
  );
});

// ============================================================
// FIND MATCH - BASIC CASES
// ============================================================

test("findMatch: empty queue → null", () => {
  assert(findMatch([], NOW) === null, "Should return null");
});

test("findMatch: a single player, even after a long wait → null", () => {
  const q = [entry("a", 1000, 600_000)];
  assert(findMatch(q, NOW) === null, "A 1-player game is impossible");
});

test("findMatch: 4 close players who just arrived → 4-player game", () => {
  const q = [
    entry("a", 1000),
    entry("b", 1020),
    entry("c", 1050),
    entry("d", 980),
  ];
  const g = findMatch(q, NOW);
  assert(g !== null, "Should find a game");
  assert(g!.length === 4, `Should make a 4-player game, has ${g!.length}`);
});

test("findMatch: 3 players who just arrived → null (they want 4)", () => {
  const q = [entry("a", 1000), entry("b", 1020), entry("c", 1050)];
  assert(findMatch(q, NOW) === null, "Should wait for a 4th player");
});

test("findMatch: 3 players, the oldest has waited 20s → 3-player game", () => {
  const q = [entry("a", 1000, 20_000), entry("b", 1020), entry("c", 1050)];
  const g = findMatch(q, NOW);
  assert(g !== null && g.length === 3, "Should start with 3");
});

test("findMatch: 2 players, one has waited 39s → null (they want 3)", () => {
  const q = [entry("a", 1000, 39_000), entry("b", 1020)];
  assert(findMatch(q, NOW) === null, "Must not start with 2 before 40s");
});

test("findMatch: 2 players, one has waited 40s → 2-player game", () => {
  const q = [entry("a", 1000, 40_000), entry("b", 1020)];
  const g = findMatch(q, NOW);
  assert(g !== null && g.length === 2, "Should start with 2");
  assert(ids(g).join() === "a,b", "Should hold a and b");
});

// ============================================================
// FIND MATCH - SIZE AND PRIORITY
// ============================================================

test("findMatch: never more than 4 players", () => {
  const q = [
    entry("a", 1000),
    entry("b", 1010),
    entry("c", 1020),
    entry("d", 1030),
    entry("e", 1040),
    entry("f", 1050),
  ];
  const g = findMatch(q, NOW);
  assert(g !== null, "Should find a game");
  assert(g!.length === TARGET_PLAYERS, `Should cap at 4, has ${g!.length}`);
});

test("findMatch: the player who has waited the longest is served first", () => {
  const q = [
    entry("new1", 1000, 0),
    entry("new2", 1010, 1_000),
    entry("old", 1020, 15_000),
    entry("new3", 1030, 2_000),
    entry("new4", 1040, 3_000),
  ];
  const g = findMatch(q, NOW);
  assert(g !== null, "Should find a game");
  assert(
    g!.some((e) => e.userId === "old"),
    "The oldest one must be in the game",
  );
});

test("findMatch: fills with the ELOs closest to the anchor", () => {
  // The anchor (the oldest) is at 1000; the closest candidates win
  const q = [
    entry("anchor", 1000, 15_000),
    entry("far", 1090, 0),
    entry("close1", 1010, 0),
    entry("close2", 990, 0),
    entry("close3", 1020, 0),
  ];
  const g = findMatch(q, NOW);
  assert(g !== null, "Should find a game");
  assert(
    ids(g).join() === "anchor,close1,close2,close3",
    `Should take the 3 closest, took ${ids(g).join()}`,
  );
});

test("findMatch: skips an old incompatible player and serves the others", () => {
  const q = [
    entry("lonely", 2000, 30_000), // the oldest, but too far from everyone
    entry("a", 1000, 0),
    entry("b", 1010, 0),
    entry("c", 1020, 0),
    entry("d", 1030, 0),
  ];
  const g = findMatch(q, NOW);
  assert(g !== null, "Should find a game without them");
  assert(
    !g!.some((e) => e.userId === "lonely"),
    "The incompatible player must not be in the game",
  );
  assert(g!.length === 4, "The 4 others must play together");
});

// ============================================================
// FIND MATCH - ELO RANGES
// ============================================================

test("findMatch: refuses a gap larger than the range", () => {
  // Both have waited 40s: range ±300, gap of 350
  const q = [entry("a", 1000, 40_000), entry("b", 1350, 40_000)];
  assert(findMatch(q, NOW) === null, "A gap of 350 must be refused at ±300");
});

test("findMatch: accepts a gap exactly equal to the range", () => {
  // Range ±300 at 40s, gap of exactly 300
  const q = [entry("a", 1000, 40_000), entry("b", 1300, 40_000)];
  const g = findMatch(q, NOW);
  assert(g !== null && g.length === 2, "A gap equal to the range must pass");
});

test("findMatch: the range widens with the wait", () => {
  // Gap of 340: refused at 40s (±300), accepted at 50s (±350)
  const at40 = [entry("a", 1000, 40_000), entry("b", 1340, 40_000)];
  assert(findMatch(at40, NOW) === null, "Should refuse at ±300");

  const at50 = [entry("a", 1000, 50_000), entry("b", 1340, 50_000)];
  assert(findMatch(at50, NOW) !== null, "Should accept at ±350");
});

test("findMatch: the player who just arrived limits the group with their range", () => {
  // a has waited 40s (±300) and accepts 2 players, but b just arrived (±100)
  const q = [entry("a", 1000, 40_000), entry("b", 1250, 0)];
  assert(
    findMatch(q, NOW) === null,
    "b must not be put with someone outside their own range",
  );

  // 30s later for b: their range goes to ±250
  const later = [entry("a", 1000, 70_000), entry("b", 1250, 30_000)];
  assert(findMatch(later, NOW) !== null, "Should match once b has widened");
});

test("findMatch: cap at ±500, even after a very long wait", () => {
  const ok = [entry("a", 1000, 3_600_000), entry("b", 1500, 3_600_000)];
  assert(findMatch(ok, NOW) !== null, "A gap of 500 must pass at the cap");

  const tooFar = [entry("a", 1000, 3_600_000), entry("b", 1501, 3_600_000)];
  assert(findMatch(tooFar, NOW) === null, "A gap of 501 must never pass");
});

test("findMatch: a group only holds players compatible with each other", () => {
  // a is compatible with b and c separately, but b and c are too far from each other
  const q = [
    entry("a", 1000, 40_000), // ±300
    entry("b", 920, 0), // ±100
    entry("c", 1080, 0), // ±100
  ];
  const g = findMatch(q, NOW);
  assert(g !== null, "Should find a 2-player game");
  assert(g!.length === 2, "b and c must not be together (gap of 160)");
  assert(
    g!.some((e) => e.userId === "a"),
    "a must play",
  );
});

// ============================================================
// FIND MATCH - PURITY AND PROPERTIES
// ============================================================

test("findMatch: does not change the queue", () => {
  const q = [
    entry("c", 1020, 5_000),
    entry("a", 1000, 0),
    entry("b", 1010, 50_000),
    entry("d", 1030, 1_000),
  ];
  const before = q.map((e) => ({ ...e }));
  findMatch(q, NOW);
  assert(q.length === before.length, "The queue must not change size");
  for (let i = 0; i < q.length; i++) {
    assert(
      q[i].userId === before[i].userId && q[i].joinedAt === before[i].joinedAt,
      "The order and content of the queue must not change",
    );
  }
});

test("findMatch: same input → same result (deterministic)", () => {
  const q = [
    entry("a", 1000, 25_000),
    entry("b", 1040, 3_000),
    entry("c", 1080, 8_000),
    entry("d", 1500, 60_000),
  ];
  const r1 = ids(findMatch(q, NOW)).join();
  const r2 = ids(findMatch(q, NOW)).join();
  assert(r1 === r2, "findMatch must be deterministic");
});

test("findMatch: the group only holds players from the queue, no duplicates", () => {
  const q = [
    entry("a", 1000),
    entry("b", 1010),
    entry("c", 1020),
    entry("d", 1030),
  ];
  const g = findMatch(q, NOW)!;
  const idSet = new Set(g.map((e) => e.userId));
  assert(idSet.size === g.length, "No duplicates");
  assert(
    g.every((e) => q.some((x) => x.userId === e.userId)),
    "All the players must come from the queue",
  );
});

test("findMatch: properties over 500 random queues", () => {
  for (let run = 0; run < 500; run++) {
    const size = Math.floor(Math.random() * 12);
    const q: QueueEntry[] = [];
    for (let i = 0; i < size; i++) {
      q.push(
        entry(
          `p${i}`,
          600 + Math.floor(Math.random() * 1200),
          Math.floor(Math.random() * 90_000),
        ),
      );
    }

    const g = findMatch(q, NOW);
    if (!g) continue;

    assert(g.length >= 2, `Run ${run}: game of ${g.length} player`);
    assert(
      g.length <= TARGET_PLAYERS,
      `Run ${run}: game of ${g.length} players`,
    );

    const smallestRange = Math.min(...g.map((e) => eloRange(e, NOW)));
    assert(
      spread(g) <= smallestRange,
      `Run ${run}: gap ${spread(g)} > range ${smallestRange}`,
    );

    const idSet = new Set(g.map((e) => e.userId));
    assert(idSet.size === g.length, `Run ${run}: duplicate in the group`);

    // The group must be big enough for at least one of its members
    assert(
      g.some((e) => g.length >= minPlayers(e, NOW)),
      `Run ${run}: group of ${g.length} too small for all its members`,
    );
  }
});

// ============================================================
// RESULTS
// ============================================================

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
