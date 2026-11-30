import type { Match } from "shared";
import {
  computeAchievements,
  humanIds,
  toMatch,
  toParticipants,
  type MatchRow,
  type UserInfo,
} from "../src/engine/stats.js";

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

const ME = "me";
let day = 0;

// A saved game; the dates move forward by one day on each call
function row(over: Partial<MatchRow> = {}): MatchRow {
  day++;
  const players = over.players ?? [ME, "other"];
  return {
    id: `m${day}`,
    mode: "classic",
    players,
    playerNames: players.map((p) => `name_${p}`),
    ranking: [],
    winnerId: "other",
    eloChanges: [],
    startedAt: new Date(Date.UTC(2026, 0, day, 10)),
    endedAt: new Date(Date.UTC(2026, 0, day, 11)),
    ...over,
  };
}

const NO_USERS = new Map<string, UserInfo>();
const match = (over: Partial<MatchRow> = {}): Match =>
  toMatch(row(over), NO_USERS);
const win = (over: Partial<MatchRow> = {}) => match({ winnerId: ME, ...over });
const loss = (over: Partial<MatchRow> = {}) =>
  match({ winnerId: "other", ...over });

const get = (list: ReturnType<typeof computeAchievements>, id: string) =>
  list.find((a) => a.id === id)!;

// ============================================================
// PARTICIPANTS
// ============================================================

test("participants: current username and avatar of an account", () => {
  const users = new Map([
    ["u1", { id: "u1", username: "renamed", avatarUrl: "/a.png" }],
  ]);
  const [p] = toParticipants(
    row({ players: ["u1"], playerNames: ["old"] }),
    users,
  );
  assert(
    p.username === "renamed",
    `current username expected, got ${p.username}`,
  );
  assert(p.avatarUrl === "/a.png", "avatar actuel");
  assert(!p.isBot && !p.deleted, "neither bot nor deleted");
});

test("participants: a bot keeps its name from the game", () => {
  const [, bot] = toParticipants(
    row({ players: [ME, "bot_1"], playerNames: ["me", "Charlie"] }),
    NO_USERS,
  );
  assert(bot.username === "Charlie", `Charlie expected, got ${bot.username}`);
  assert(bot.isBot && !bot.deleted, "it is a bot, not a deleted account");
});

test("participants: deleted account → name at the time, marked deleted", () => {
  const [p] = toParticipants(
    row({ players: ["gone"], playerNames: ["Ghost"] }),
    NO_USERS,
  );
  assert(p.username === "Ghost" && p.deleted, "Ghost, deleted");
});

test("participants: old game without saved names", () => {
  const [p, bot] = toParticipants(
    row({ players: ["gone", "bot_x"], playerNames: [] }),
    NO_USERS,
  );
  assert(
    p.username === "Deleted user",
    `Deleted user expected, got ${p.username}`,
  );
  assert(bot.username === "Bot", `Bot expected, got ${bot.username}`);
});

test("participants: ELO change in ranked, null in classic", () => {
  const [me, other] = toParticipants(
    row({
      mode: "ranked",
      eloChanges: [
        { userId: ME, oldElo: 1000, newElo: 1012 },
        { userId: "other", oldElo: 1000, newElo: 988 },
      ],
    }),
    NO_USERS,
  );
  assert(me.oldElo === 1000 && me.newElo === 1012, "ELO de me");
  assert(other.newElo === 988, "ELO de other");
  const [c] = toParticipants(row(), NO_USERS);
  assert(c.oldElo === null && c.newElo === null, "null in classic");
});

test("participants: broken eloChanges → ignored without crashing", () => {
  const [p] = toParticipants(
    row({ eloChanges: [{ userId: ME, oldElo: "x" }, null, 42] as unknown }),
    NO_USERS,
  );
  assert(p.newElo === null, "invalid entry ignored");
  const [q] = toParticipants(row({ eloChanges: "nope" as unknown }), NO_USERS);
  assert(q.newElo === null, "not an array: ignored");
});

test("participants: same order as players", () => {
  const m = match({ players: ["c", "a", "b"] });
  assert(m.participants.map((p) => p.id).join() === "c,a,b", "order kept");
});

test("toMatch: empty winnerId → null, dates in ISO", () => {
  const m = match({ winnerId: "" });
  assert(m.winnerId === null, "null expected");
  assert(m.endedAt === new Date(m.endedAt!).toISOString(), "date ISO");
});

test("humanIds: all the accounts, without bots or duplicates", () => {
  const ids = humanIds([
    row({ players: ["a", "bot_1"] }),
    row({ players: ["a", "b"] }),
  ]);
  assert(ids.sort().join() === "a,b", `a,b expected, got ${ids.join()}`);
});

// ============================================================
// ACHIEVEMENTS
// ============================================================

test("achievements: none for a player without games", () => {
  const list = computeAchievements([], ME, 1000);
  assert(list.length === 14, `14 achievements, got ${list.length}`);
  assert(
    list.every((a) => !a.unlocked && a.unlockedAt === null),
    "all locked",
  );
});

test("achievements: First blood on the first win, with its date", () => {
  const first = win();
  const list = computeAchievements([loss(), first, win()], ME, 1000);
  const a = get(list, "first_win");
  assert(a.unlocked && a.unlockedAt === first.endedAt, "date of the 1st win");
});

test("achievements: 10 and 50 games, with the progress", () => {
  const ten = Array.from({ length: 10 }, () => loss());
  const list = computeAchievements(ten, ME, 1000);
  assert(get(list, "games_10").unlocked, "10 games");
  assert(
    get(list, "games_10").unlockedAt === ten[9].endedAt,
    "date of the 10th",
  );
  const fifty = get(list, "games_50");
  assert(
    !fifty.unlocked && fifty.progress === 10 && fifty.goal === 50,
    "10 / 50",
  );
});

test("achievements: 5-win streak, broken by a loss", () => {
  const broken = [win(), win(), win(), win(), loss(), win()];
  let a = get(computeAchievements(broken, ME, 1000), "streak_5");
  assert(!a.unlocked && a.progress === 4, `best streak 4, got ${a.progress}`);
  const five = [loss(), win(), win(), win(), win(), win()];
  a = get(computeAchievements(five, ME, 1000), "streak_5");
  assert(a.unlocked && a.unlockedAt === five[5].endedAt, "5th win in a row");
});

test("achievements: the history order does not matter (most recent first)", () => {
  const list = [win(), win(), win(), win(), win()].reverse();
  assert(
    get(computeAchievements(list, ME, 1000), "streak_5").unlocked,
    "streak seen",
  );
});

test("achievements: win with 4 players, not with 3", () => {
  const three = win({ players: [ME, "a", "b"] });
  assert(
    !get(computeAchievements([three], ME, 1000), "full_table_win").unlocked,
    "3",
  );
  const four = win({ players: [ME, "a", "b", "c"] });
  assert(
    get(computeAchievements([four], ME, 1000), "full_table_win").unlocked,
    "4",
  );
  const lost4 = loss({ players: [ME, "a", "b", "c"] });
  assert(
    !get(computeAchievements([lost4], ME, 1000), "full_table_win").unlocked,
    "lost",
  );
});

test("achievements: ranked win, not classic", () => {
  assert(
    !get(computeAchievements([win()], ME, 1000), "first_ranked_win").unlocked,
    "classic",
  );
  const ranked = win({ mode: "ranked" });
  assert(
    get(computeAchievements([ranked], ME, 1000), "first_ranked_win").unlocked,
    "ranked",
  );
});

test("achievements: beat a bot", () => {
  const vsBot = win({ players: [ME, "bot_1"] });
  assert(
    get(computeAchievements([vsBot], ME, 1000), "beat_a_bot").unlocked,
    "bot beaten",
  );
  const lostBot = loss({ players: [ME, "bot_1"], winnerId: "bot_1" });
  assert(
    !get(computeAchievements([lostBot], ME, 1000), "beat_a_bot").unlocked,
    "lost",
  );
});

test("achievements: 1200 ELO reached in a game, kept even if the ELO goes down", () => {
  const up = match({
    mode: "ranked",
    winnerId: ME,
    eloChanges: [{ userId: ME, oldElo: 1190, newElo: 1205 }],
  });
  const down = match({
    mode: "ranked",
    eloChanges: [{ userId: ME, oldElo: 1205, newElo: 1180 }],
  });
  const a = get(computeAchievements([up, down], ME, 1180), "elo_1200");
  assert(
    a.unlocked && a.unlockedAt === up.endedAt,
    "unlocked at the game that did it",
  );
  assert(a.progress === 1200, "progress capped at the goal");
});

test("achievements: 1200 ELO outside a game (seed) → unlocked without a date", () => {
  const a = get(computeAchievements([], ME, 1300), "elo_1200");
  assert(a.unlocked && a.unlockedAt === null, "unlocked without a date");
  const b = get(computeAchievements([], ME, 1100), "elo_1200");
  assert(!b.unlocked && b.progress === 1100, "1100 / 1200");
});

test("achievements: another player's wins do not count", () => {
  const list = computeAchievements([loss(), loss()], ME, 1000);
  assert(!get(list, "first_win").unlocked, "no win for me");
});

// Game with a given duration (default games last 1 h)
const lasting = (minutes: number, over: Partial<MatchRow> = {}) => {
  const base = row(over);
  const endedAt = new Date(base.startedAt.getTime() + minutes * 60_000);
  return toMatch({ ...base, endedAt }, NO_USERS);
};

test("achievements: Speedrunner, a win in under 5 minutes", () => {
  const fast = lasting(4, { winnerId: ME });
  assert(
    get(computeAchievements([fast], ME, 1000), "speed_win").unlocked,
    "4 min",
  );
  const slow = lasting(6, { winnerId: ME });
  assert(
    !get(computeAchievements([slow], ME, 1000), "speed_win").unlocked,
    "6 min",
  );
  const lostFast = lasting(3, { winnerId: "other" });
  assert(
    !get(computeAchievements([lostFast], ME, 1000), "speed_win").unlocked,
    "perdue",
  );
});

test("achievements: Marathon, a game of 15 minutes or more, won or not", () => {
  assert(
    get(computeAchievements([lasting(15)], ME, 1000), "marathon").unlocked,
    "15 min",
  );
  assert(
    !get(computeAchievements([lasting(14)], ME, 1000), "marathon").unlocked,
    "14 min",
  );
});

test("achievements: Comeback, win right after 3 losses in a row", () => {
  const back = [loss(), loss(), loss(), win()];
  const a = get(computeAchievements(back, ME, 1000), "comeback");
  assert(
    a.unlocked && a.unlockedAt === back[3].endedAt,
    "the win after 3 losses",
  );
  const two = [loss(), loss(), win()];
  assert(
    !get(computeAchievements(two, ME, 1000), "comeback").unlocked,
    "only 2 losses",
  );
  const broken = [loss(), loss(), win(), loss(), win()];
  assert(
    !get(computeAchievements(broken, ME, 1000), "comeback").unlocked,
    "streak broken",
  );
});

test("achievements: Social butterfly, 10 different opponents, without bots or duplicates", () => {
  const games = Array.from({ length: 9 }, (_, i) =>
    loss({ players: [ME, `p${i}`, "bot_x", "p0"] }),
  );
  let a = get(computeAchievements(games, ME, 1000), "social_10");
  assert(!a.unlocked && a.progress === 9, `9 opponents, got ${a.progress}`);
  games.push(loss({ players: [ME, "p9"] }));
  a = get(computeAchievements(games, ME, 1000), "social_10");
  assert(
    a.unlocked && a.unlockedAt === games[9].endedAt,
    "the 10th unlocks it",
  );
});

test("achievements: Centurion at 100 games", () => {
  const games = Array.from({ length: 100 }, () => loss());
  const a = get(computeAchievements(games, ME, 1000), "games_100");
  assert(a.unlocked && a.unlockedAt === games[99].endedAt, "the 100th");
  const b = get(computeAchievements(games.slice(0, 99), ME, 1000), "games_100");
  assert(!b.unlocked && b.progress === 99, "99 / 100");
});

test("achievements: Legend at 1500 ELO, in a game or outside", () => {
  const up = match({
    mode: "ranked",
    winnerId: ME,
    eloChanges: [{ userId: ME, oldElo: 1490, newElo: 1510 }],
  });
  assert(
    get(computeAchievements([up], ME, 1300), "elo_1500").unlockedAt ===
      up.endedAt,
    "in a game",
  );
  assert(
    get(computeAchievements([], ME, 1600), "elo_1500").unlocked,
    "outside a game",
  );
  const b = get(computeAchievements([], ME, 1232), "elo_1500");
  assert(!b.unlocked && b.progress === 1232, "1232 / 1500");
});

console.log(`\n=== ${passed} passed, ${failed} failed ===`);
if (failed > 0) process.exit(1);
