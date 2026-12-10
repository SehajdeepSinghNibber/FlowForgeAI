import type { Profile } from 'passport';
import { describe, expect, it } from 'vitest';
import { normalizeProfile, safeReturnTo } from './oauth.js';

describe('safeReturnTo', () => {
  it.each(['/', '/workflows', '/workflows/123?tab=runs'])('accepts relative path %s', (path) => {
    expect(safeReturnTo(path)).toBe(path);
  });

  it.each([
    'https://evil.example',
    '//evil.example',
    String.raw`/\evil.example`,
    'javascript:alert(1)',
    '/path with spaces',
    undefined,
    '/'.padEnd(300, 'a'),
  ])('falls back to / for %s', (value) => {
    expect(safeReturnTo(value)).toBe('/');
  });
});

describe('normalizeProfile', () => {
  it('uses the Google account email and its verified flag', () => {
    const profile = {
      id: '123',
      provider: 'google',
      displayName: 'Ada Lovelace',
      emails: [{ value: 'Ada@Example.com', verified: true }],
      photos: [{ value: 'https://lh3.googleusercontent.com/a' }],
    } as unknown as Profile;
    expect(normalizeProfile('google', profile)).toEqual({
      provider: 'google',
      providerUserId: '123',
      email: 'ada@example.com',
      emailVerified: true,
      name: 'Ada Lovelace',
      avatarUrl: 'https://lh3.googleusercontent.com/a',
    });
  });

  it('uses the GitHub primary email, not the first one, and keeps unverified as unverified', () => {
    const profile = {
      id: 42,
      provider: 'github',
      displayName: '',
      username: 'octocat',
      emails: [
        { value: 'secondary@example.com', verified: true, primary: false },
        { value: 'primary@example.com', verified: false, primary: true },
      ],
    } as unknown as Profile;
    const normalized = normalizeProfile('github', profile);
    expect(normalized).toMatchObject({
      providerUserId: '42',
      email: 'primary@example.com',
      emailVerified: false,
      name: 'octocat',
    });
  });
});
