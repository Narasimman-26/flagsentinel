import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { verifyFlagsmithSignature } from '../apps/server/src/flagsmith/webhook-auth.js';

describe('verifyFlagsmithSignature', () => {
  const secret = 'flagsentinel-webhook-secret';
  const payload = JSON.stringify({ event_type: 'AUDIT_LOG_CREATED', data: { id: 1 } });

  it('accepts valid lowercase hex HMAC-SHA256 signature', () => {
    const sig = createHmac('sha256', secret).update(payload).digest('hex');
    expect(verifyFlagsmithSignature(Buffer.from(payload), sig, secret)).toBe(true);
  });

  it('rejects tampered body, missing signature, sha256= prefix, or bad length without throwing', () => {
    const sig = createHmac('sha256', secret).update(payload).digest('hex');
    expect(verifyFlagsmithSignature(Buffer.from(payload + ' '), sig, secret)).toBe(false);
    expect(verifyFlagsmithSignature(Buffer.from(payload), undefined, secret)).toBe(false);
    expect(verifyFlagsmithSignature(Buffer.from(payload), `sha256=${sig}`, secret)).toBe(false);
    expect(verifyFlagsmithSignature(Buffer.from(payload), 'abcd', secret)).toBe(false);
  });
});
