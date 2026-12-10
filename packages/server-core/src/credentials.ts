import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { z } from 'zod';

/** A secret encrypted with AES-256-GCM; binary parts are base64. */
export interface EncryptedSecret {
  ciphertext: string;
  iv: string;
  tag: string;
  keyId: string;
}

export interface CredentialKeyRing {
  /** Key id to base64 of 32 random bytes. Old keys stay until their data is re-encrypted. */
  keys: Record<string, string>;
  /** Key used for new encryptions. */
  activeKeyId: string;
}

const KEYS_MESSAGE =
  'must be a JSON object mapping a key id to 32 random bytes in base64, e.g. {"k1":"..."}';

/** `CREDENTIALS_ENCRYPTION_KEYS`. Issues never contain the value. */
export const encryptionKeysEnvSchema = z.string().transform((text, ctx) => {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    value = null;
  }
  const parsed = z.record(z.string().min(1), z.string()).safeParse(value);
  if (parsed.success && Object.keys(parsed.data).length > 0) {
    if (Object.values(parsed.data).every((k) => Buffer.from(k, 'base64').length === 32)) {
      return parsed.data;
    }
  }
  ctx.addIssue({ code: 'custom', message: KEYS_MESSAGE });
  return z.NEVER;
});

export interface CredentialCipher {
  /**
   * `context` names the record that owns the secret (e.g. `webhook_triggers:<id>`). It is
   * authenticated, so a ciphertext copied to another record does not decrypt.
   */
  encrypt(plaintext: string, context: string): EncryptedSecret;
  decrypt(secret: EncryptedSecret, context: string): string;
}

export function createCredentialCipher(ring: CredentialKeyRing): CredentialCipher {
  const key = (id: string): Buffer => {
    const encoded = Object.hasOwn(ring.keys, id) ? ring.keys[id] : undefined;
    if (!encoded) throw new Error(`unknown credential encryption key "${id}"`);
    return Buffer.from(encoded, 'base64');
  };
  key(ring.activeKeyId); // Fail at startup rather than on first use.

  return {
    encrypt(plaintext, context) {
      const iv = randomBytes(12);
      const cipher = createCipheriv('aes-256-gcm', key(ring.activeKeyId), iv);
      cipher.setAAD(Buffer.from(context));
      const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
      return {
        ciphertext: ciphertext.toString('base64'),
        iv: iv.toString('base64'),
        tag: cipher.getAuthTag().toString('base64'),
        keyId: ring.activeKeyId,
      };
    },
    decrypt(secret, context) {
      const iv = Buffer.from(secret.iv, 'base64');
      const decipher = createDecipheriv('aes-256-gcm', key(secret.keyId), iv, {
        authTagLength: 16,
      });
      decipher.setAAD(Buffer.from(context));
      decipher.setAuthTag(Buffer.from(secret.tag, 'base64'));
      const ciphertext = Buffer.from(secret.ciphertext, 'base64');
      return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    },
  };
}
