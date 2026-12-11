import { describe, expect, it } from 'vitest';
import { executionStages, type WorkflowDefinition } from '@flowforge/shared';
import { planNext, type RunState } from './plan.js';

/** t -> c; c -true-> a -> j; c -false-> b -> x -> j */
const definition = {
  nodes: [
    { id: 't', type: 'trigger.manual' },
    { id: 'c', type: 'logic.condition' },
    { id: 'a', type: 'logic.delay' },
    { id: 'b', type: 'logic.delay' },
    { id: 'x', type: 'logic.delay' },
    { id: 'j', type: 'output' },
  ],
  edges: [
    { source: 't', target: 'c' },
    { source: 'c', target: 'a', sourceHandle: 'true' },
    { source: 'c', target: 'b', sourceHandle: 'false' },
    { source: 'b', target: 'x' },
    { source: 'a', target: 'j' },
    { source: 'x', target: 'j' },
  ],
} as unknown as WorkflowDefinition;

const plan = (runs: Record<string, RunState['status'] | 'true' | 'false'>) => {
  const state = new Map(
    Object.entries(runs).map(([id, value]): [string, RunState] => [
      id,
      value === 'true' || value === 'false'
        ? { status: 'completed', branch: value }
        : { status: value, branch: null },
    ]),
  );
  const { ready, skipped, complete } = planNext(definition, executionStages(definition)!, state);
  return { ready: ready.map((n) => n.id), skipped: skipped.map((n) => n.id), complete };
};

describe('planNext', () => {
  it('starts with the trigger', () => {
    expect(plan({})).toEqual({ ready: ['t'], skipped: [], complete: false });
  });

  it('follows the branch taken and skips the other one all the way down', () => {
    expect(plan({ t: 'completed', c: 'true' })).toEqual({
      ready: ['a'],
      skipped: ['b', 'x'],
      complete: false,
    });
  });

  it('runs a join when at least one branch arrives', () => {
    const base = { t: 'completed', c: 'true', b: 'skipped', x: 'skipped' } as const;
    expect(plan({ ...base, a: 'running' }).ready).toEqual([]);
    expect(plan({ ...base, a: 'completed' }).ready).toEqual(['j']);
  });

  it('schedules nothing that already has a run', () => {
    for (const status of ['pending', 'running', 'waiting_approval', 'failed'] as const) {
      expect(plan({ t: 'completed', c: status })).toEqual({
        ready: [],
        skipped: [],
        complete: false,
      });
    }
  });

  it('is complete when everything is completed or skipped', () => {
    const runs = { t: 'completed', c: 'false', a: 'skipped', b: 'completed' } as const;
    expect(plan({ ...runs, x: 'completed', j: 'completed' }).complete).toBe(true);
  });
});
