import { createHmac, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";

// 2FA step token (login with 2FA enabled -> /2fa/validate).
//
// Audit F-03: it was signed with the session key, so every
// service accepted it as a session, without a TOTP code. It is
// now signed with a derived key that only this service knows: everywhere
// else the signature is wrong (401). It works only once, and a TOTP code
// already used cannot be replayed within its window (audit F-24).

const CHALLENGE_TTL_MS = 10 * 60 * 1000;
// A TOTP code is valid for 30 s, with a tolerance of one window
const TOTP_REPLAY_MS = 90 * 1000;
// Wrong codes allowed per token before it is burned (audit F-06)
const MAX_FAILED_CODES = 5;

let challengeKey = "";

// Called at startup with the session secret
export function initChallengeKey(jwtSecret: string): void {
  challengeKey = createHmac("sha256", jwtSecret)
    .update("2fa-challenge")
    .digest("hex");
}

interface ChallengePayload {
  id: string;
  jti: string;
  scope: "2fa";
}

// Tokens already used, and last TOTP code accepted per user
const usedChallenges = new Map<string, number>();
const lastCodes = new Map<string, { code: string; at: number }>();
const failedCodes = new Map<string, { count: number; expires: number }>();

function cleanup(now: number): void {
  for (const [jti, expires] of usedChallenges)
    if (expires <= now) usedChallenges.delete(jti);
  for (const [jti, failed] of failedCodes)
    if (failed.expires <= now) failedCodes.delete(jti);
  for (const [id, last] of lastCodes)
    if (now - last.at > TOTP_REPLAY_MS) lastCodes.delete(id);
}

export function signChallenge(
  fastify: FastifyInstance,
  userId: string,
): string {
  return fastify.jwt.sign(
    { id: userId, jti: randomUUID(), scope: "2fa" },
    { key: challengeKey, expiresIn: "10m" },
  );
}

// The user id if the token is valid and not used yet
export function readChallenge(
  fastify: FastifyInstance,
  token: string,
): string | null {
  try {
    const payload = fastify.jwt.verify<ChallengePayload>(token, {
      key: challengeKey,
    });
    if (payload.scope !== "2fa" || !payload.jti) return null;
    if (usedChallenges.has(payload.jti)) return null;
    return payload.id;
  } catch {
    return null;
  }
}

// After a successful validation: the token and the code cannot be used again
export function consumeChallenge(
  fastify: FastifyInstance,
  token: string,
  userId: string,
  code: string,
): void {
  const now = Date.now();
  cleanup(now);
  const { jti } = fastify.jwt.decode<ChallengePayload>(token) ?? {};
  if (jti) usedChallenges.set(jti, now + CHALLENGE_TTL_MS);
  lastCodes.set(userId, { code, at: now });
}

// Wrong code: after MAX_FAILED_CODES, the token is dead (the user must
// log in again with the password)
export function recordFailedCode(
  fastify: FastifyInstance,
  token: string,
): void {
  const now = Date.now();
  cleanup(now);
  const { jti } = fastify.jwt.decode<ChallengePayload>(token) ?? {};
  if (!jti) return;
  const count = (failedCodes.get(jti)?.count ?? 0) + 1;
  failedCodes.set(jti, { count, expires: now + CHALLENGE_TTL_MS });
  if (count >= MAX_FAILED_CODES)
    usedChallenges.set(jti, now + CHALLENGE_TTL_MS);
}

// This code already opened a session for this user
export function isReplayedCode(userId: string, code: string): boolean {
  const last = lastCodes.get(userId);
  return !!last && last.code === code && Date.now() - last.at <= TOTP_REPLAY_MS;
}
