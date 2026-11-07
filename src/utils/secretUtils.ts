import { timingSafeEqual } from 'crypto';

/**
 * Constant-time comparison of a presented secret with the expected one: a
 * byte-by-byte comparison would let a caller recover the secret from response
 * timing.
 */
export function sameSecret(presented: string, expected: string): boolean {
  const a = Buffer.from(presented);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
