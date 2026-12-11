import { resolveTemplateText, resolveTemplates } from '@flowforge/shared';
import { evaluateRule, type ResolvedRule } from './condition.js';
import { createHttpExecutor } from './http.js';
import { PUBLIC_INTERNET, type NetworkPolicy } from './network.js';
import type { NodeExecutors } from './types.js';

/**
 * Executors of every node type this worker runs. Triggers complete when the execution starts and
 * have none; `ai.agent` gets one in Phase 8 and cannot be published before.
 */
export function createNodeExecutors(policy: NetworkPolicy = PUBLIC_INTERNET): NodeExecutors {
  return {
    'action.http': createHttpExecutor(policy),
    'logic.condition': {
      resolve: ({ config }, scope) => ({
        match: config.match,
        rules: resolveTemplates(config.rules, scope) as ResolvedRule[],
      }),
      execute: ({ match, rules }: { match: 'all' | 'any'; rules: ResolvedRule[] }) => {
        const result = match === 'all' ? rules.every(evaluateRule) : rules.some(evaluateRule);
        return { kind: 'completed', output: { result }, branch: result ? 'true' : 'false' };
      },
    },
    // The waiting happened before the job became available.
    'logic.delay': {
      resolve: ({ config }) => config,
      execute: () => ({
        kind: 'completed',
        output: { resumedAt: new Date().toISOString() },
      }),
    },
    'human.approval': {
      resolve: ({ config }, scope) => ({
        title: resolveTemplateText(config.title, scope).slice(0, 500),
        instructions: resolveTemplateText(config.instructions, scope).slice(0, 10_000),
        expiresInMs: config.expiresInMs,
      }),
      execute: (input: { title: string; instructions: string; expiresInMs: number }) => ({
        kind: 'approval',
        ...input,
      }),
    },
    output: {
      resolve: ({ config }, scope) => ({ value: resolveTemplates(config.value, scope) }),
      execute: (input: { value: unknown }) => ({ kind: 'completed', output: input }),
    },
  };
}
