/**
 * Guest session tokens for client-reported telemetry.
 *
 *   token = base64url( HMAC-SHA256( GUEST_SESSION_SECRET, pubkey + ":" + expiresAt ) )
 *
 * The secret only exists on the server, so a browser can obtain a token for its own key but cannot mint one
 * for somebody else's. A token proves "this request comes from a session that asked for this pubkey"; it does
 * NOT prove the user controls that key, which is why client rows are always stored as verified = false.
 */
import crypto from "crypto";

export const GUEST_SESSION_TTL_MS = 2 * 60 * 60 * 1000;

function getSecret(): string | null {
  if (process.env.GUEST_SESSION_SECRET) return process.env.GUEST_SESSION_SECRET;
  // A fixed secret exists for the automated tests only; any other environment must configure one.
  return process.env.NODE_ENV === "test" ? "test-only-guest-session-secret" : null;
}

function sign(secret: string, pubkey: string, expiresAt: number): string {
  return crypto.createHmac("sha256", secret).update(`${pubkey}:${expiresAt}`).digest("base64url");
}

export function mintGuestToken(pubkey: string, now: number = Date.now()): { token: string; expiresAt: number } | null {
  const secret = getSecret();
  if (!secret) return null;
  const expiresAt = now + GUEST_SESSION_TTL_MS;
  return { token: sign(secret, pubkey, expiresAt), expiresAt };
}

export function verifyGuestToken(
  pubkey: string,
  token: string | null | undefined,
  expiresAt: number | string | null | undefined,
  now: number = Date.now()
): boolean {
  const secret = getSecret();
  if (!secret || !token || expiresAt === null || expiresAt === undefined) return false;
  const exp = Number(expiresAt);
  if (!Number.isFinite(exp) || exp < now || exp > now + GUEST_SESSION_TTL_MS + 60_000) return false;
  const expected = Buffer.from(sign(secret, pubkey, exp));
  const given = Buffer.from(token);
  return expected.length === given.length && crypto.timingSafeEqual(expected, given);
}
