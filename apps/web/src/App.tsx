import { useEffect, useState } from 'react';
import { readinessResponseSchema, type ReadinessResponse } from '@flowforge/shared';

type ReadinessState =
  | { kind: 'loading' }
  | { kind: 'loaded'; data: ReadinessResponse; checkedAt: Date }
  | { kind: 'error'; message: string };

/**
 * Fetches the API readiness report. /readyz answers 503 with a valid body when a dependency is
 * down, so the body is parsed regardless of status; anything unparseable means the API itself
 * is unreachable.
 */
async function fetchReadiness(signal: AbortSignal): Promise<ReadinessResponse> {
  const res = await fetch('/readyz', { signal });
  const parsed = readinessResponseSchema.safeParse(await res.json().catch(() => null));
  if (!parsed.success) throw new Error(`API unreachable (HTTP ${res.status})`);
  return parsed.data;
}

/**
 * Phase 2 developer status screen proving the web → API → MongoDB/Redis path.
 * Replaced by the landing page and authenticated app shell in Phase 4.
 */
export function App() {
  const [state, setState] = useState<ReadinessState>({ kind: 'loading' });
  const [refreshCount, setRefreshCount] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    fetchReadiness(controller.signal)
      .then((data) => setState({ kind: 'loaded', data, checkedAt: new Date() }))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setState({ kind: 'error', message: err instanceof Error ? err.message : 'Request failed' });
      });
    return () => controller.abort();
  }, [refreshCount]);

  const refresh = () => {
    setState({ kind: 'loading' });
    setRefreshCount((count) => count + 1);
  };

  return (
    <main className="min-h-screen bg-zinc-950 px-6 py-16 text-zinc-100">
      <div className="mx-auto max-w-xl">
        <h1 className="text-2xl font-semibold tracking-tight">FlowForge AI</h1>
        <p className="mt-1 text-sm text-zinc-400">Local development · system status</p>

        <section className="mt-8 rounded-lg border border-zinc-800 bg-zinc-900 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-sm font-medium text-zinc-300">API readiness</h2>
            <button
              type="button"
              onClick={refresh}
              disabled={state.kind === 'loading'}
              className="rounded-md border border-zinc-700 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-800 disabled:opacity-50"
            >
              {state.kind === 'loading' ? 'Checking…' : 'Refresh'}
            </button>
          </div>

          {state.kind === 'error' && (
            <p className="mt-4 text-sm text-red-400">
              {state.message}. Start it with <code className="text-red-300">npm run dev:api</code>.
            </p>
          )}

          {state.kind === 'loaded' && (
            <>
              <p className="mt-4 text-sm">
                Status:{' '}
                <span
                  className={state.data.status === 'ready' ? 'text-emerald-400' : 'text-amber-400'}
                >
                  {state.data.status === 'ready' ? 'Ready' : 'Not ready'}
                </span>
              </p>
              <ul className="mt-3 divide-y divide-zinc-800 text-sm">
                {Object.entries(state.data.checks).map(([name, check]) => (
                  <li key={name} className="flex items-center justify-between py-2">
                    <span className="text-zinc-300">{name}</span>
                    <span className={check.status === 'up' ? 'text-emerald-400' : 'text-red-400'}>
                      {check.status === 'up'
                        ? `up · ${check.latencyMs} ms`
                        : `down · ${check.error ?? ''}`}
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-3 text-xs text-zinc-500">
                Checked {state.checkedAt.toLocaleTimeString()}
              </p>
            </>
          )}
        </section>
      </div>
    </main>
  );
}
