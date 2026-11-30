import { computeEloChanges, ELO_K } from "../src/engine/elo.js";

// Must have the same value as ELO_K in src/engine/elo.ts.
// If you change K there, change it here too: all the expected
// values (and the test names) are computed from K.
const K = 16;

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

// Ranking from 1st to last, from a list of ELOs
function ranking(...elos: number[]) {
  return elos.map((elo, i) => ({ userId: `p${i + 1}`, elo }));
}

// ELO change of each player, in ranking order
function deltas(...elos: number[]): number[] {
  return computeEloChanges(ranking(...elos)).map((c) => c.newElo - c.oldElo);
}

// Probability that A beats B (standard ELO formula)
function proba(eloA: number, eloB: number): number {
  return 1 / (1 + 10 ** ((eloB - eloA) / 400));
}

// Expected change, with the same rounding as the function (on the final ELO)
function rounded(elo: number, rawDelta: number): number {
  return Math.round(elo + rawDelta) - elo;
}

// Expected change with 2 players: the winner `winner` beats `loser`
function expectedDuel(winner: number, loser: number): [number, number] {
  const gain = K * (1 - proba(winner, loser));
  return [rounded(winner, gain), rounded(loser, -gain)];
}

// Expected changes when all the players have the same ELO:
// each duel is worth ± K / (n − 1) / 2, and the player at place `i`
// wins (n − 1 − i) duels and loses i.
function expectedEqual(elo: number, n: number): number[] {
  const perDuel = K / (n - 1) / 2;
  return Array.from({ length: n }, (_, i) =>
    rounded(elo, perDuel * (n - 1 - i) - perDuel * i),
  );
}

// Shows a change with its sign: +8, 0, −8
function fmt(x: number): string {
  return x > 0 ? `+${x}` : x < 0 ? `−${-x}` : "0";
}
function fmtAll(xs: number[]): string {
  return xs.map(fmt).join(" / ");
}

// Expected values, computed from K
const EQUAL_2 = expectedDuel(1000, 1000);
const FAVORITE = expectedDuel(1400, 1000);
const UPSET = expectedDuel(1000, 1400);
const EQUAL_3 = expectedEqual(1000, 3);
const EQUAL_4 = expectedEqual(1000, 4);

// ============================================================
// EDGE CASES
// ============================================================

test(`elo: test K (${K}) = code ELO_K (${ELO_K})`, () => {
  assert(
    ELO_K === K,
    `ELO_K is ${ELO_K} in elo.ts but K is ${K} in the test: use the same value`,
  );
  assert(K > 0, `K must be positive, is ${K}`);
});

test("elo: empty ranking → empty result", () => {
  const r = computeEloChanges([]);
  assert(Array.isArray(r) && r.length === 0, "Should return an empty array");
});

test("elo: a single player → ELO unchanged", () => {
  const r = computeEloChanges(ranking(1234));
  assert(r.length === 1, "Should return 1 result");
  assert(r[0].oldElo === 1234 && r[0].newElo === 1234, "The ELO must not move");
});

test("elo: returns one result per player, in the same order", () => {
  const input = ranking(1000, 1100, 900, 1050);
  const r = computeEloChanges(input);
  assert(r.length === 4, "Should return 4 results");
  for (let i = 0; i < 4; i++) {
    assert(r[i].userId === input[i].userId, `Wrong order at index ${i}`);
    assert(r[i].oldElo === input[i].elo, `Wrong oldElo for ${input[i].userId}`);
  }
});

test("elo: does not change the input array", () => {
  const input = ranking(1000, 1200, 800);
  const copy = input.map((p) => ({ ...p }));
  computeEloChanges(input);
  for (let i = 0; i < input.length; i++) {
    assert(
      input[i].userId === copy[i].userId && input[i].elo === copy[i].elo,
      "The input must not be changed",
    );
  }
});

test("elo: the new ELOs are integers", () => {
  const r = computeEloChanges(ranking(1013, 987, 1222, 845));
  assert(
    r.every((c) => Number.isInteger(c.newElo)),
    "All the ELOs must be integers",
  );
});

// ============================================================
// TWO PLAYERS
// ============================================================

test(`elo: 2 players of the same level → ${fmtAll(EQUAL_2)}`, () => {
  const [win, lose] = EQUAL_2;
  const d = deltas(1000, 1000);
  assert(d[0] === win, `The winner should gain ${win}, gained ${d[0]}`);
  assert(d[1] === lose, `The loser should lose ${-lose}, lost ${-d[1]}`);
});

test(`elo: expected win (1400 beats 1000) → ${fmtAll(FAVORITE)}`, () => {
  const [win, lose] = FAVORITE;
  const d = deltas(1400, 1000);
  assert(d[0] === win, `The favorite should gain ${win}, gained ${d[0]}`);
  assert(d[1] === lose, `The underdog should lose ${-lose}, lost ${-d[1]}`);
  assert(d[0] < K / 4, `An expected win should bring little (${d[0]})`);
});

test(`elo: upset win (1000 beats 1400) → ${fmtAll(UPSET)}`, () => {
  const [win, lose] = UPSET;
  const d = deltas(1000, 1400);
  assert(d[0] === win, `The underdog should gain ${win}, gained ${d[0]}`);
  assert(d[1] === lose, `The favorite should lose ${-lose}, lost ${-d[1]}`);
  assert(d[0] > (K * 3) / 4, `An upset should bring a lot (${d[0]})`);
});

test("elo: with 2 players, the points are balanced", () => {
  for (const [a, b] of [
    [1000, 1000],
    [1400, 1000],
    [1000, 1400],
    [1234, 987],
    [2000, 1500],
  ]) {
    const d = deltas(a, b);
    // Rounding is done on each ELO: allow a 1 point gap
    assert(
      Math.abs(d[0] + d[1]) <= 1,
      `${a} vs ${b}: gain ${d[0]}, loss ${-d[1]}`,
    );
  }
});

test(`elo: a gain with 2 players never goes over K (${K})`, () => {
  const d = deltas(500, 2500);
  assert(d[0] <= K, `The gain must stay ≤ ${K}, is ${d[0]}`);
  assert(d[0] > 0, "The underdog must still gain points");
});

test("elo: the bigger the upset, the bigger the gain", () => {
  const small = deltas(1000, 1100)[0];
  const medium = deltas(1000, 1300)[0];
  const big = deltas(1000, 1600)[0];
  assert(
    small <= medium && medium <= big && small < big,
    `Gains not increasing: ${small}, ${medium}, ${big}`,
  );
});

// ============================================================
// GAMES WITH SEVERAL PLAYERS
// ============================================================

test(`elo: 3 players of the same level → ${fmtAll(EQUAL_3)}`, () => {
  const expected = EQUAL_3;
  const d = deltas(1000, 1000, 1000);
  assert(
    d.join() === expected.join(),
    `Expected ${expected.join()}, got ${d.join()}`,
  );
});

test(`elo: 4 players of the same level → ${fmtAll(EQUAL_4)}`, () => {
  const expected = EQUAL_4;
  const d = deltas(1000, 1000, 1000, 1000);
  assert(
    d.join() === expected.join(),
    `Expected ${expected.join()}, got ${d.join()}`,
  );
});

test("elo: at equal level, each place does not bring more than the one before", () => {
  const d = deltas(1200, 1200, 1200, 1200);
  for (let i = 1; i < d.length; i++) {
    assert(d[i] <= d[i - 1], `Place ${i + 1} brings more than place ${i}`);
  }
  assert(d[0] > d[d.length - 1], "The 1st must gain more than the last");
});

test("elo: the 1st always gains points", () => {
  for (const elos of [
    [2000, 1000, 1000, 1000],
    [800, 1500, 1500, 1500],
    [1000, 1000],
    [3000, 100],
  ]) {
    const d = deltas(...elos);
    assert(
      d[0] >= 0,
      `The 1st (${elos.join(",")}) must not lose points: ${d[0]}`,
    );
  }
});

test("elo: the last always loses points", () => {
  for (const elos of [
    [1000, 1000, 1000, 2000],
    [1500, 1500, 1500, 800],
    [1000, 1000],
  ]) {
    const d = deltas(...elos);
    const last = d[d.length - 1];
    assert(
      last <= 0,
      `The last (${elos.join(",")}) must not gain points: ${last}`,
    );
  }
});

test("elo: a favorite who finishes 2nd can lose points", () => {
  // 1400 finishes 2nd behind a 1000, ahead of two 1000s
  const d = deltas(1000, 1400, 1000, 1000);
  assert(d[1] < 0, `The 2nd-place favorite must lose points, delta = ${d[1]}`);
});

test("elo: an underdog who finishes 3rd can gain points", () => {
  // 800 finishes 3rd behind two 1200s, but ahead of a 1400
  const d = deltas(1200, 1200, 800, 1400);
  assert(d[2] > 0, `The 3rd-place underdog must gain points, delta = ${d[2]}`);
});

test(`elo: the 1st's total gain stays ≤ K (${K})`, () => {
  // Even when beating 3 much stronger players
  const d = deltas(800, 1600, 1600, 1600);
  assert(d[0] <= K, `The 1st's gain must stay ≤ ${K}, is ${d[0]}`);
});

test("elo: beating everyone brings as much with 2 as with 4, at equal level", () => {
  // K is divided by (n − 1): the 1st's total gain does not depend on the number of players
  const duo = deltas(1000, 1000)[0];
  const quad = deltas(1000, 1000, 1000, 1000)[0];
  assert(duo === quad, `With 2: +${duo}, with 4: +${quad}`);
});

// ============================================================
// FLOOR
// ============================================================

test("elo: never goes below 0", () => {
  // A player whose ELO is lower than what they are going to lose
  const low = Math.max(1, Math.floor(K / 4));
  const r = computeEloChanges(ranking(low, low));
  assert(
    r[1].newElo === 0,
    `The loser at ${low} must drop to 0, is at ${r[1].newElo}`,
  );
});

test("elo: a player at 0 who loses stays at 0", () => {
  const r = computeEloChanges(ranking(500, 0));
  assert(r[1].newElo === 0, `Should stay at 0, is at ${r[1].newElo}`);
});

test("elo: a player at 0 who wins goes back up", () => {
  const r = computeEloChanges(ranking(0, 500));
  assert(r[0].newElo > 0, `Should go back above 0, is at ${r[0].newElo}`);
});

// ============================================================
// FORFEITS
// ============================================================

// Changes with a list of players who forfeited (their userIds: p1, p2…)
function deltasWithAbandon(elos: number[], abandoned: string[]): number[] {
  return computeEloChanges(ranking(...elos), abandoned).map(
    (c) => c.newElo - c.oldElo,
  );
}

// 4 players at 1000, p2, p3 and p4 left: each leaver only loses
// their duel against p1, worth K / 3 / 2. Duels between leavers do not count.
const ABANDON_STAYER = rounded(1000, (K / 3 / 2) * 3);
const ABANDON_LEAVER = rounded(1000, -(K / 3 / 2));

test("forfeit: without a list of forfeits, the result does not change", () => {
  const elos = [1100, 1000, 950, 1200];
  const without = deltas(...elos).join();
  const withEmpty = deltasWithAbandon(elos, []).join();
  assert(
    without === withEmpty,
    `Without forfeit: ${without}, with []: ${withEmpty}`,
  );
});

test(`forfeit: 1 who stays and 3 who leave → ${fmt(ABANDON_STAYER)} / ${fmt(ABANDON_LEAVER)} each`, () => {
  const d = deltasWithAbandon([1000, 1000, 1000, 1000], ["p2", "p3", "p4"]);
  assert(
    d[0] === ABANDON_STAYER,
    `The one who stays should get ${fmt(ABANDON_STAYER)}, got ${fmt(d[0])}`,
  );
  for (let i = 1; i < 4; i++) {
    assert(
      d[i] === ABANDON_LEAVER,
      `Leaver p${i + 1} should get ${fmt(ABANDON_LEAVER)}, got ${fmt(d[i])}`,
    );
  }
});

test("forfeit: a leaver never gains points against another leaver", () => {
  // Without the rule, p2 would "beat" p3 and p4 and gain points
  const d = deltasWithAbandon([1000, 1000, 1000, 1000], ["p2", "p3", "p4"]);
  assert(d[1] < 0, `The leaver ranked 2nd must lose points, got ${fmt(d[1])}`);
});

test("forfeit: at equal ELO, all the leavers lose the same", () => {
  const d = deltasWithAbandon([1000, 1000, 1000, 1000], ["p2", "p3", "p4"]);
  assert(
    d[1] === d[2] && d[2] === d[3],
    `The leavers must lose the same: ${d.slice(1).join()}`,
  );
});

test("forfeit: two players stay, two leave", () => {
  const d = deltasWithAbandon([1000, 1000, 1000, 1000], ["p3", "p4"]);
  assert(d[0] > d[1], "The 1st must gain more than the 2nd");
  assert(
    d[1] > 0,
    `The 2nd stayed and beats both leavers: they must gain, got ${fmt(d[1])}`,
  );
  assert(d[2] < 0 && d[3] < 0, "Both leavers must lose");
  assert(d[2] === d[3], "Both leavers must lose the same");
});

test("forfeit: a single leaver → same result as if they were just last", () => {
  // There is no duel between leavers to ignore
  const elos = [1000, 1050, 980, 1020];
  const normal = deltas(...elos).join();
  const withAbandon = deltasWithAbandon(elos, ["p4"]).join();
  assert(normal === withAbandon, `Last: ${normal}, leaver: ${withAbandon}`);
});

test("forfeit: everyone left → nobody moves", () => {
  const d = deltasWithAbandon([1000, 1200, 900], ["p1", "p2", "p3"]);
  assert(
    d.every((x) => x === 0),
    `No ELO must move: ${d.join()}`,
  );
});

test("forfeit: an unknown id in the list is ignored", () => {
  const elos = [1000, 1000, 1000];
  const normal = deltas(...elos).join();
  const withUnknown = deltasWithAbandon(elos, ["someone-else"]).join();
  assert(
    normal === withUnknown,
    `Without: ${normal}, with an unknown id: ${withUnknown}`,
  );
});

test("forfeit: properties over 1000 random games with forfeits", () => {
  for (let run = 0; run < 1000; run++) {
    const n = 2 + Math.floor(Math.random() * 3); // 2 to 4 players
    const stayers = 1 + Math.floor(Math.random() * (n - 1)); // at least 1 who stays
    const elos = Array.from(
      { length: n },
      () => 600 + Math.floor(Math.random() * 1400),
    );
    // Like in updateElo: the ones who stay first, the leavers at the end
    const abandoned = Array.from(
      { length: n - stayers },
      (_, i) => `p${stayers + i + 1}`,
    );
    const d = deltasWithAbandon(elos, abandoned);

    for (let i = stayers; i < n; i++) {
      assert(
        d[i] <= 0,
        `Run ${run}: leaver p${i + 1} gains ${d[i]} (${elos.join(",")}, leavers ${abandoned.join(",")})`,
      );
    }
    assert(d[0] >= 0, `Run ${run}: the 1st loses points (${elos.join(",")})`);
    assert(
      d.every((x) => Math.abs(x) <= K),
      `Run ${run}: a change goes over K`,
    );
  }
});

// ============================================================
// PROPERTIES OVER RANDOM RANKINGS
// ============================================================

test("elo: properties over 1000 random rankings", () => {
  for (let run = 0; run < 1000; run++) {
    const n = 2 + Math.floor(Math.random() * 3); // 2 to 4 players
    const elos = Array.from(
      { length: n },
      () => 600 + Math.floor(Math.random() * 1400),
    );
    const r = computeEloChanges(ranking(...elos));
    const d = r.map((c) => c.newElo - c.oldElo);

    assert(r.length === n, `Run ${run} : ${r.length} results for ${n} players`);
    assert(
      r.every((c) => Number.isInteger(c.newElo) && c.newElo >= 0),
      `Run ${run}: ELO not an integer or negative`,
    );
    assert(d[0] >= 0, `Run ${run}: the 1st loses points (${elos.join(",")})`);
    assert(
      d[n - 1] <= 0,
      `Run ${run}: the last gains points (${elos.join(",")})`,
    );

    // Gains and losses balance out, up to rounding (at most 0.5 per player)
    const sum = d.reduce((a, b) => a + b, 0);
    assert(
      Math.abs(sum) <= n / 2,
      `Run ${run}: sum of the changes = ${sum} (${elos.join(",")})`,
    );

    assert(
      d.every((x) => Math.abs(x) <= K),
      `Run ${run}: a change goes over K (${d.join(",")})`,
    );
  }
});

// ============================================================
// RESULTS
// ============================================================

console.log(`\n=== ${passed} passed, ${failed} failed ===  (K = ${K})`);
if (failed > 0) process.exit(1);
