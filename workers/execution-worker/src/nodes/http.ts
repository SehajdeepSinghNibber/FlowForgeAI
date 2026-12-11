import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { isIP } from 'node:net';
import {
  exceedsDepth,
  httpUrlProblem,
  resolveTemplateText,
  resolveTemplates,
  type TemplateScope,
} from '@flowforge/shared';
import { BlockedAddressError, guardedLookup, type NetworkPolicy } from './network.js';
import { NodeError, type NodeExecutor, type NodeOf } from './types.js';

const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 3;
const MAX_RETRY_AFTER_MS = 10 * 60_000;
const MAX_JSON_DEPTH = 64;

/** Failures before a connection exists: the request cannot have been processed. */
const NOT_SENT = new Set([
  'ECONNREFUSED',
  'ENOTFOUND',
  'EAI_AGAIN',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EADDRNOTAVAIL',
]);

interface HttpInput {
  method: string;
  url: string;
  headers: { name: string; value: string }[];
  contentType: string | null;
  body: string | null;
  failOnErrorStatus: boolean;
}

function resolve(node: NodeOf<'action.http'>, scope: TemplateScope): HttpInput {
  const { config } = node;
  const text = (value: string) => resolveTemplateText(value, scope);

  const target = text(config.url);
  // Values inserted by templates could have broken the URL; the host itself is always literal.
  const problem = httpUrlProblem(target);
  if (problem || !URL.canParse(target)) {
    throw new NodeError('INPUT_INVALID', `The resolved URL ${problem ?? 'is not valid'}`);
  }
  const url = new URL(target);
  for (const { name, value } of config.query) url.searchParams.append(name, text(value));

  const headers = config.headers.map(({ name, value }) => ({ name, value: text(value) }));
  for (const { name, value } of headers) {
    // Line breaks would inject headers; other characters cannot be represented.
    if (!/^[\t\x20-\x7e\x80-\xff]*$/.test(value)) {
      const message = `The resolved value of header "${name}" contains characters that are not allowed`;
      throw new NodeError('INPUT_INVALID', message);
    }
  }

  let contentType: string | null = null;
  let body: string | null = null;
  if (config.body.type === 'json') {
    contentType = 'application/json';
    body = JSON.stringify(resolveTemplates(config.body.value, scope));
  } else if (config.body.type === 'text') {
    contentType = config.body.contentType;
    body = text(config.body.value);
  }
  const { method, failOnErrorStatus } = config;
  return { method, url: url.href, headers, contentType, body, failOnErrorStatus };
}

/** Sends one request and returns the response once its headers arrived. */
function send(
  url: URL,
  input: HttpInput,
  headers: Record<string, string>,
  policy: NetworkPolicy,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  return new Promise((resolvePromise, reject) => {
    // Node does not call `lookup` for literal addresses.
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (isIP(host) && !policy.isAllowed(host)) return reject(new BlockedAddressError());
    const client = url.protocol === 'https:' ? https : http;
    const request = client.request(
      url,
      // A fresh connection per request: reusing one that the server is closing would produce
      // failures of which nobody can tell whether the request was processed.
      { method: input.method, headers, lookup: guardedLookup(policy), signal, agent: false },
      resolvePromise,
    );
    request.on('error', reject);
    request.end(input.body ?? undefined);
  });
}

async function readBody(response: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_RESPONSE_BYTES) {
      response.destroy();
      const message = `The response is larger than ${MAX_RESPONSE_BYTES} bytes`;
      throw new NodeError('RESPONSE_TOO_LARGE', message);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/** JSON becomes a value that templates can address; anything else stays text. */
function parseBody(raw: Buffer, contentType: string): unknown {
  const text = raw.toString('utf8');
  if (text === '') return null;
  if (!/^application\/(?:[\w.+-]+\+)?json\b/i.test(contentType)) return text;
  try {
    const value: unknown = JSON.parse(text);
    return exceedsDepth(value, MAX_JSON_DEPTH) ? text : value;
  } catch {
    return text;
  }
}

function flattenHeaders(response: IncomingMessage): Record<string, string> {
  const entries = Object.entries(response.headers)
    // Session cookies are credentials; they do not belong in execution records.
    .filter(([name, value]) => value !== undefined && name !== 'set-cookie')
    .map(([name, value]) => [name, Array.isArray(value) ? value.join(', ') : value!]);
  return Object.fromEntries(entries) as Record<string, string>;
}

function retryAfter(response: IncomingMessage): number {
  const value = response.headers['retry-after'];
  if (!value) return 0;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS) : 0;
}

function redirectTarget(response: IncomingMessage, url: URL, input: HttpInput): URL | null {
  const { location } = response.headers;
  const isRedirect = [301, 302, 303, 307, 308].includes(response.statusCode ?? 0);
  // Other methods get the redirect as their result instead of silently repeating their effect.
  if (!isRedirect || !location || !['GET', 'HEAD'].includes(input.method)) return null;
  if (!URL.canParse(location, url.href)) return null;
  const next = new URL(location, url);
  if (httpUrlProblem(next.href)) {
    throw new NodeError('HTTP_BLOCKED', 'The server redirected to an address that is not allowed');
  }
  return next;
}

/** Translates a transport error, keeping addresses and other internals out of the message. */
function transportError(err: unknown): NodeError {
  if (err instanceof NodeError) return err;
  if (err instanceof BlockedAddressError) {
    return new NodeError('HTTP_BLOCKED', 'The host does not resolve to a public address');
  }
  const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
  return new NodeError(
    'HTTP_FAILED',
    `The request failed (${code})`,
    NOT_SENT.has(code) ? 'safe' : 'if_repeatable',
  );
}

export function createHttpExecutor(policy: NetworkPolicy): NodeExecutor<'action.http', HttpInput> {
  return {
    resolve,
    isRepeatable: ({ config }) =>
      // Defined as idempotent by HTTP itself, unlike POST and PATCH.
      ['GET', 'HEAD', 'PUT', 'DELETE'].includes(config.method) || config.idempotent,

    async execute(input, { signal, idempotencyKey }) {
      let url = new URL(input.url);
      const engineHeaders: Record<string, string> = {
        'user-agent': 'FlowForge/1.0',
        accept: '*/*',
        'accept-encoding': 'identity',
        'idempotency-key': idempotencyKey,
        ...(input.contentType && { 'content-type': input.contentType }),
        ...(input.body !== null && {
          'content-length': String(Buffer.byteLength(input.body)),
        }),
      };
      let headers = { ...engineHeaders };
      for (const { name, value } of input.headers) headers[name.toLowerCase()] = value;
      headers['accept-encoding'] = 'identity'; // Bodies are not decompressed.

      let response: IncomingMessage;
      let raw: Buffer;
      try {
        for (let redirects = 0; ; redirects++) {
          response = await send(url, input, headers, policy, signal);
          const next = redirectTarget(response, url, input);
          if (!next) break;
          response.destroy();
          if (redirects === MAX_REDIRECTS) {
            throw new NodeError('HTTP_FAILED', `More than ${MAX_REDIRECTS} redirects`);
          }
          // The workflow's own headers were meant for the original site only.
          if (next.origin !== url.origin) headers = { ...engineHeaders };
          url = next;
        }
        raw = await readBody(response);
      } catch (err) {
        // The runner knows why it aborted and decides what that means.
        if (signal.aborted) throw err;
        throw transportError(err);
      }

      const status = response.statusCode ?? 0;
      if (status >= 400 && input.failOnErrorStatus) {
        // The request was turned away. A 503 says so only with Retry-After: proxies also send it
        // when the connection broke after they had forwarded the request.
        const turnedAway =
          status === 429 || (status === 503 && response.headers['retry-after'] !== undefined);
        const retry = turnedAway
          ? 'safe'
          : status >= 500 || status === 408
            ? 'if_repeatable'
            : 'never';
        const message = `The server answered with status ${status}`;
        throw new NodeError('HTTP_STATUS', message, retry, retryAfter(response));
      }
      const body = parseBody(raw, response.headers['content-type'] ?? '');
      return {
        kind: 'completed',
        output: { status, headers: flattenHeaders(response), body },
      };
    },
  };
}
