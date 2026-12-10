import type { DependencyCheck, ReadinessResponse } from '@flowforge/shared';

/** Resolves when the dependency is usable, rejects otherwise. */
export type ReadinessCheck = () => Promise<void>;

function withTimeout(promise: Promise<void>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** Runs all checks in parallel; each is bounded by `timeoutMs` so /readyz never hangs. */
export async function runReadinessChecks(
  service: string,
  checks: Record<string, ReadinessCheck>,
  timeoutMs = 2000,
): Promise<ReadinessResponse> {
  const entries = await Promise.all(
    Object.entries(checks).map(async ([name, check]): Promise<[string, DependencyCheck]> => {
      const started = performance.now();
      try {
        await withTimeout(check(), timeoutMs);
        return [name, { status: 'up', latencyMs: Math.round(performance.now() - started) }];
      } catch (err) {
        return [
          name,
          {
            status: 'down',
            latencyMs: Math.round(performance.now() - started),
            error: err instanceof Error ? err.message : 'unknown error',
          },
        ];
      }
    }),
  );
  const results = Object.fromEntries(entries);
  const ready = entries.every(([, check]) => check.status === 'up');
  return { status: ready ? 'ready' : 'not_ready', service, checks: results };
}
