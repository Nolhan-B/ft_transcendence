import { QueueManager } from "../src/managers/queue.manager.js";
import { findMatch } from "../src/engine/matchmaking.js";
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

const NOW = 10_000_000;

function entry(id: string, elo = 1000, waitedMs = 0): QueueEntry {
  return { userId: id, username: `user_${id}`, elo, joinedAt: NOW - waitedMs };
}

function ids(entries: QueueEntry[]): string {
  return entries
    .map((e) => e.userId)
    .sort()
    .join();
}

// ============================================================
// EMPTY QUEUE
// ============================================================

test("queue: a new queue is empty", () => {
  const q = new QueueManager();
  assert(q.size() === 0, `size must be 0, is ${q.size()}`);
  assert(q.list().length === 0, "list must be empty");
});

test("queue: has returns false on an empty queue", () => {
  const q = new QueueManager();
  assert(q.has("a") === false, "has must return false");
});

test("queue: leave on an empty queue returns false", () => {
  const q = new QueueManager();
  assert(q.leave("a") === false, "leave must return false");
});

test("queue: removeMany on an empty queue does not crash", () => {
  const q = new QueueManager();
  q.removeMany(["a", "b"]);
  assert(q.size() === 0, "The queue must stay empty");
});

// ============================================================
// JOIN
// ============================================================

test("queue: join adds a player", () => {
  const q = new QueueManager();
  assert(q.join(entry("a")) === true, "join must return true");
  assert(q.has("a"), "has must return true");
  assert(q.size() === 1, `size must be 1, is ${q.size()}`);
});

test("queue: join keeps all the player's info", () => {
  const q = new QueueManager();
  const e = entry("a", 1337, 5_000);
  q.join(e);
  const stored = q.list()[0];
  assert(stored.userId === "a", "userId incorrect");
  assert(stored.username === "user_a", "username incorrect");
  assert(stored.elo === 1337, "elo incorrect");
  assert(stored.joinedAt === NOW - 5_000, "joinedAt incorrect");
});

test("queue: a player cannot join twice", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  assert(q.join(entry("a")) === false, "The second join must return false");
  assert(q.size() === 1, `size must stay at 1, is ${q.size()}`);
});

test("queue: a second join does not replace the first entry", () => {
  // Otherwise, a player could reset their waiting time or change their ELO
  const q = new QueueManager();
  q.join(entry("a", 1000, 30_000));
  q.join(entry("a", 2000, 0));
  const stored = q.list()[0];
  assert(stored.elo === 1000, `The ELO must stay 1000, is ${stored.elo}`);
  assert(stored.joinedAt === NOW - 30_000, "The arrival time must not change");
});

test("queue: several different players", () => {
  const q = new QueueManager();
  for (const id of ["a", "b", "c", "d", "e"]) q.join(entry(id));
  assert(q.size() === 5, `size must be 5, is ${q.size()}`);
  for (const id of ["a", "b", "c", "d", "e"])
    assert(q.has(id), `${id} must be in the queue`);
});

// ============================================================
// LEAVE
// ============================================================

test("queue: leave removes the player", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  assert(q.leave("a") === true, "leave must return true");
  assert(!q.has("a"), "The player must no longer be in the queue");
  assert(q.size() === 0, `size must be 0, is ${q.size()}`);
});

test("queue: leave twice → false the second time", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  q.leave("a");
  assert(q.leave("a") === false, "The second leave must return false");
});

test("queue: leave of a missing player does not touch the others", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  q.join(entry("b"));
  q.leave("z");
  assert(q.size() === 2, "The other players must stay");
});

test("queue: leave only removes the requested player", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  q.join(entry("b"));
  q.join(entry("c"));
  q.leave("b");
  assert(
    ids(q.list()) === "a,c",
    `a and c must be left, left: ${ids(q.list())}`,
  );
});

test("queue: a player can come back after leaving", () => {
  const q = new QueueManager();
  q.join(entry("a", 1000, 50_000));
  q.leave("a");
  assert(q.join(entry("a", 1100, 0)) === true, "The comeback must be accepted");
  const stored = q.list()[0];
  assert(stored.elo === 1100, "The new entry must be taken into account");
  assert(stored.joinedAt === NOW, "The waiting time starts again from zero");
});

// ============================================================
// LIST
// ============================================================

test("queue: list returns all the players", () => {
  const q = new QueueManager();
  for (const id of ["a", "b", "c"]) q.join(entry(id));
  assert(ids(q.list()) === "a,b,c", `list incorrecte : ${ids(q.list())}`);
});

test("queue: list returns a copy, changing the array does not touch the queue", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  q.join(entry("b"));
  const l = q.list();
  l.pop();
  l.push(entry("intrus"));
  assert(q.size() === 2, "The queue must not change size");
  assert(
    !q.has("intrus"),
    "A player added to the array must not enter the queue",
  );
});

test("queue: list can be used directly by findMatch", () => {
  const q = new QueueManager();
  for (const id of ["a", "b", "c", "d"]) q.join(entry(id));
  const g = findMatch(q.list(), NOW);
  assert(g !== null && g.length === 4, "findMatch must find a 4-player game");
});

// ============================================================
// REMOVE MANY
// ============================================================

test("queue: removeMany removes the whole group", () => {
  const q = new QueueManager();
  for (const id of ["a", "b", "c", "d"]) q.join(entry(id));
  q.removeMany(["a", "b", "c", "d"]);
  assert(q.size() === 0, `The queue must be empty, size = ${q.size()}`);
});

test("queue: removeMany only removes the requested players", () => {
  const q = new QueueManager();
  for (const id of ["a", "b", "c", "d", "e"]) q.join(entry(id));
  q.removeMany(["b", "d"]);
  assert(
    ids(q.list()) === "a,c,e",
    `a, c, e must be left, left: ${ids(q.list())}`,
  );
});

test("queue: removeMany ignores missing players", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  q.join(entry("b"));
  q.removeMany(["a", "z", "y"]);
  assert(ids(q.list()) === "b", `b must be left, left: ${ids(q.list())}`);
});

test("queue: removeMany with an empty list changes nothing", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  q.removeMany([]);
  assert(q.size() === 1, "The queue must not change");
});

test("queue: removeMany handles duplicates in the list", () => {
  const q = new QueueManager();
  q.join(entry("a"));
  q.join(entry("b"));
  q.removeMany(["a", "a"]);
  assert(ids(q.list()) === "b", `b must be left, left: ${ids(q.list())}`);
});

// ============================================================
// USE WITH THE MATCHMAKER
// ============================================================

test("queue: cycle complet findMatch → removeMany", () => {
  // What the matchmaker will do on each tick
  const q = new QueueManager();
  for (let i = 0; i < 9; i++) q.join(entry(`p${i}`, 1000 + i * 5));

  const games: QueueEntry[][] = [];
  let group = findMatch(q.list(), NOW);
  while (group) {
    games.push(group);
    q.removeMany(group.map((e) => e.userId));
    group = findMatch(q.list(), NOW);
  }

  assert(games.length === 2, `Must form 2 games of 4, formed ${games.length}`);
  assert(q.size() === 1, `1 player must be left, left: ${q.size()}`);

  const all = games.flat().map((e) => e.userId);
  assert(new Set(all).size === all.length, "A player must not be in two games");
  assert(
    all.every((id) => !q.has(id)),
    "Players in a game must no longer be in the queue",
  );
});

// ============================================================
// RESULTS
// ============================================================

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
