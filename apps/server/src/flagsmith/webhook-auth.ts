import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Verifies Flagsmith's `X-Flagsmith-Signature` header (lowercase hex HMAC-SHA256 over raw body).
 */
export function verifyFlagsmithSignature(
  rawBody: Buffer | string,
  headerSignature: string | undefined,
  secret: string
): boolean {
  if (!secret || !headerSignature) return false;
  const trimmed = headerSignature.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(trimmed)) return false;

  const expectedHex = createHmac('sha256', secret)
    .update(rawBody)
    .digest('hex')
    .toLowerCase();

  const providedBuf = Buffer.from(trimmed, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');
  if (providedBuf.length !== expectedBuf.length) return false;

  return timingSafeEqual(providedBuf, expectedBuf);
}
