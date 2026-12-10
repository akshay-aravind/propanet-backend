import * as bcrypt from 'bcrypt';
import * as crypto from 'node:crypto';

/**
 * Password and secret hashing, in one place for both planes.
 *
 * Customer logins, staff logins and refresh-token secrets all hash the same way, and
 * the generated credentials handed over at provisioning all have the same entropy. A
 * cost factor or generator that differed between two call sites would be a weakness
 * nobody chose, so there is exactly one of each.
 */
export const BCRYPT_ROUNDS = 10;

export function hashSecret(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

/**
 * A real bcrypt hash of a random value, compared against when the account is unknown.
 *
 * Without it "no such account" returns in microseconds and "wrong password" takes a
 * full bcrypt round, so response time alone tells an attacker which emails have
 * accounts — the enumeration the identical error message exists to prevent.
 */
const TIMING_DECOY_HASH = bcrypt.hashSync(
  crypto.randomBytes(16).toString('hex'),
  BCRYPT_ROUNDS,
);

/**
 * Compare a password against a stored hash, spending the same time whether or not
 * the account exists. Pass `null` when it does not; the result is then always false.
 */
export async function verifySecret(
  plain: string,
  hash: string | null | undefined,
): Promise<boolean> {
  const matches = await bcrypt.compare(plain, hash ?? TIMING_DECOY_HASH);
  return matches && Boolean(hash);
}

/**
 * A password long enough that the generator, not the operator, is the weak link.
 * Matches scripts/create-staff.ts — every path that mints a credential gives it the
 * same entropy (144 bits).
 */
export function generatePassword(): string {
  return crypto.randomBytes(18).toString('base64url');
}
