import http from 'node:http';
import type { AddressInfo, LookupFunction } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { evaluateRule, type ResolvedRule } from './condition.js';
import { createHttpExecutor } from './http.js';
import { PUBLIC_INTERNET, isPublicAddress, type NetworkPolicy } from './network.js';
import type { NodeOf } from './types.js';

describe('conditions', () => {
  const check = (left: unknown, op: string, right?: unknown) =>
    evaluateRule({ left, op, right } as ResolvedRule);

  it('compares numbers with numeric text, text alphabetically, and nothing with null', () => {
    expect(check('10', 'gt', 9)).toBe(true);
    expect(check('2026-01-02', 'gt', '2026-01-01')).toBe(true);
    for (const op of ['gt', 'gte', 'lt', 'lte']) expect(check(null, op, 0)).toBe(false);
    expect(check({}, 'gte', 1)).toBe(false);
    expect(check(5, 'gte', 5)).toBe(true);
    expect(check(5, 'lte', 4)).toBe(false);
  });

  it('treats equal values of different types as equal, except null', () => {
    expect(check('5', 'eq', 5)).toBe(true);
    expect(check('true', 'eq', true)).toBe(true);
    expect(check(null, 'eq', null)).toBe(true);
    expect(check(null, 'eq', '')).toBe(false);
    expect(check(null, 'eq', 0)).toBe(false);
    expect(check('a', 'neq', 'b')).toBe(true);
  });

  it('searches text and lists', () => {
    expect(check(['a', 2], 'contains', '2')).toBe(true);
    expect(check('hello', 'contains', 'ell')).toBe(true);
    expect(check(null, 'contains', 'x')).toBe(false);
    expect(check(null, 'not_contains', 'x')).toBe(true);
    expect(check('hello', 'starts_with', 'he')).toBe(true);
    expect(check('hello', 'ends_with', 'he')).toBe(false);
    expect(check(0, 'exists')).toBe(true);
    expect(check(null, 'not_exists')).toBe(true);
  });
});

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:8.8.8.8',
    'fe80::1',
    'fc00::1',
    'fd00:ec2::254',
    '64:ff9b::7f00:1',
    '2002:7f00:1::',
    '2001:db8::1',
    'not an address',
  ])('refuses %s', (address) => expect(isPublicAddress(address)).toBe(false));

  it.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111', '2a00:1450::1'])(
    'accepts %s',
    (address) => expect(isPublicAddress(address)).toBe(true),
  );
});

describe('HTTP executor', () => {
  let server: http.Server | undefined;
  afterEach(() => {
    server?.closeAllConnections();
    server?.close();
  });

  async function serve(handler: http.RequestListener): Promise<number> {
    server = http.createServer(handler);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    return (server.address() as AddressInfo).port;
  }
  /** Resolves `internal.example.com` to loopback like an attacker's DNS would. */
  const resolveTo =
    (address: string): LookupFunction =>
    (_host, options, callback) =>
      options.all ? callback(null, [{ address, family: 4 }]) : callback(null, address, 4);
  const local: NetworkPolicy = { lookup: resolveTo('127.0.0.1'), isAllowed: () => true };

  const run = (policy: NetworkPolicy, config: object) => {
    const executor = createHttpExecutor(policy);
    const defaults = {
      method: 'GET',
      headers: [],
      query: [],
      body: { type: 'none' },
      failOnErrorStatus: true,
      idempotent: false,
    };
    const node = { config: { ...defaults, ...config } } as unknown as NodeOf<'action.http'>;
    const scope = { trigger: { crlf: 'a\r\nX-Evil: 1', path: '../admin' }, nodes: new Map() };
    const context = { signal: new AbortController().signal, idempotencyKey: 'key' };
    return Promise.resolve().then(() => executor.execute(executor.resolve(node, scope), context));
  };

  it('does not connect to a host that resolves to a private address', async () => {
    let hits = 0;
    const port = await serve((_req, res) => {
      hits++;
      res.end();
    });
    const policy = { ...PUBLIC_INTERNET, lookup: resolveTo('127.0.0.1') };
    await expect(
      run(policy, { url: `http://internal.example.com:${port}/` }),
    ).rejects.toMatchObject({ code: 'HTTP_BLOCKED', retry: 'never' });
    expect(hits).toBe(0);
  });

  it('checks every redirect', async () => {
    for (const location of ['http://169.254.169.254/latest', 'http://localhost/', 'file:///etc']) {
      const port = await serve((_req, res) => res.writeHead(302, { location }).end());
      await expect(run(local, { url: `http://a.example.com:${port}/` })).rejects.toMatchObject({
        code: 'HTTP_BLOCKED',
      });
      server!.close();
    }
  });

  it('follows redirects without passing custom headers to another site', async () => {
    const seen: (string | undefined)[] = [];
    const port = await serve((req, res) => {
      seen.push(req.headers['x-token'] as string | undefined);
      if (req.url === '/start') res.writeHead(302, { location: '/same' }).end();
      else if (req.url === '/same') {
        res.writeHead(302, { location: `http://other.example.com:${port}/end` }).end();
      } else res.end('done');
    });
    const result = await run(local, {
      url: `http://a.example.com:${port}/start`,
      headers: [{ name: 'X-Token', value: 's' }],
    });
    expect(result).toMatchObject({ output: { status: 200, body: 'done' } });
    expect(seen).toEqual(['s', 's', undefined]);
  });

  it('stops endless redirects', async () => {
    const port = await serve((_req, res) => res.writeHead(302, { location: '/' }).end());
    await expect(run(local, { url: `http://a.example.com:${port}/` })).rejects.toMatchObject({
      code: 'HTTP_FAILED',
    });
  });

  it('refuses values that would inject headers', async () => {
    await expect(
      run(local, {
        url: 'http://a.example.com/',
        headers: [{ name: 'X-A', value: '{{ trigger.crlf }}' }],
      }),
    ).rejects.toMatchObject({ code: 'INPUT_INVALID' });
    await expect(
      run(local, { url: 'http://a.example.com/{{ trigger.crlf }}' }),
    ).rejects.toMatchObject({ code: 'INPUT_INVALID' });
  });

  it('limits the response size', async () => {
    const port = await serve((_req, res) => res.end(Buffer.alloc(1024 * 1024 + 1, 'x')));
    await expect(run(local, { url: `http://a.example.com:${port}/` })).rejects.toMatchObject({
      code: 'RESPONSE_TOO_LARGE',
    });
  });

  it('keeps unparsable JSON as text and drops session cookies', async () => {
    const port = await serve((_req, res) =>
      res
        .writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=1' })
        .end('{oops'),
    );
    const result = await run(local, { url: `http://a.example.com:${port}/` });
    expect(result).toMatchObject({ output: { body: '{oops' } });
    expect(JSON.stringify(result)).not.toContain('sid=1');
  });

  it('knows that a refused connection processed nothing, and honours Retry-After', async () => {
    const port = await serve((_req, res) => res.writeHead(429, { 'retry-after': '7' }).end());
    const url = `http://a.example.com:${port}/`;
    await expect(run(local, { url, method: 'POST' })).rejects.toMatchObject({
      retry: 'safe',
      retryAfterMs: 7000,
    });
    server!.closeAllConnections();
    await new Promise((resolve) => server!.close(resolve));
    await expect(run(local, { url, method: 'POST' })).rejects.toMatchObject({
      code: 'HTTP_FAILED',
      retry: 'safe',
    });
  });
});
