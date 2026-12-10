import { argon2id, hash, verify } from 'argon2';

/** OWASP Password Storage Cheat Sheet baseline for Argon2id (19 MiB, t=2, p=1). */
const OPTIONS = { type: argon2id, memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

let dummyHash: Promise<string> | undefined;

export function hashPassword(password: string): Promise<string> {
  return hash(password, OPTIONS);
}

/**
 * Verifies a password. When the account has no password (unknown email, OAuth-only user) a dummy
 * hash is still verified so response time does not reveal whether the account exists.
 */
export async function verifyPassword(
  passwordHash: string | null | undefined,
  password: string,
): Promise<boolean> {
  if (!passwordHash) {
    dummyHash ??= hashPassword('flowforge-timing-equalizer');
    await verify(await dummyHash, password);
    return false;
  }
  return verify(passwordHash, password);
}
