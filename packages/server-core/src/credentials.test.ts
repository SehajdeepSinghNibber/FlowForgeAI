import { describe, expect, it } from 'vitest';
import { createCredentialCipher } from './credentials.js';

const k1 = Buffer.alloc(32, 1).toString('base64');
const k2 = Buffer.alloc(32, 2).toString('base64');

describe('credential cipher', () => {
  const cipher = createCredentialCipher({ keys: { k1 }, activeKeyId: 'k1' });

  it('round-trips, hides the plaintext and never repeats a ciphertext', () => {
    const a = cipher.encrypt('whsec_välue', 'ctx');
    const b = cipher.encrypt('whsec_välue', 'ctx');
    expect(cipher.decrypt(a, 'ctx')).toBe('whsec_välue');
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(JSON.stringify(a)).not.toContain('whsec');
  });

  it('rejects tampering, truncated tags and use in another context', () => {
    const secret = cipher.encrypt('value', 'webhook_triggers:1');
    const flipped = Buffer.from(secret.ciphertext, 'base64');
    flipped[0]! ^= 1;
    const tampered = { ...secret, ciphertext: flipped.toString('base64') };
    const shortTag = Buffer.from(secret.tag, 'base64').subarray(0, 4).toString('base64');
    expect(() => cipher.decrypt(tampered, 'webhook_triggers:1')).toThrow();
    expect(() => cipher.decrypt({ ...secret, tag: shortTag }, 'webhook_triggers:1')).toThrow();
    expect(() => cipher.decrypt(secret, 'webhook_triggers:2')).toThrow();
  });

  it('still reads old data after the active key changes', () => {
    const old = cipher.encrypt('value', 'ctx');
    const rotated = createCredentialCipher({ keys: { k1, k2 }, activeKeyId: 'k2' });
    expect(rotated.decrypt(old, 'ctx')).toBe('value');
    expect(rotated.encrypt('value', 'ctx').keyId).toBe('k2');
    expect(() => createCredentialCipher({ keys: { k1 }, activeKeyId: 'k2' })).toThrow(/k2/);
  });
});
