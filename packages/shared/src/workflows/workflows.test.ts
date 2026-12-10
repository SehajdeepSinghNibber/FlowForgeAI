import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  NODE_TYPES,
  executionStages,
  httpUrlProblem,
  loadWorkflowSnapshot,
  parseTemplate,
  parseWorkflowDraft,
  upgradeWorkflowDocument,
  validateWorkflow,
  workflowDefinitionSchema,
} from './index.js';

const AGENT_ID = 'a'.repeat(24);

const node = (id: string, type: string, config: object = {}, extra: object = {}) => ({
  id,
  type,
  name: 'Step',
  position: { x: 0, y: 0 },
  config,
  ...extra,
});
const edge = (source: string, target: string, sourceHandle?: string) => ({
  id: `${source}-${sourceHandle ?? ''}-${target}`,
  source,
  target,
  ...(sourceHandle && { sourceHandle }),
});
const workflow = (nodes: object[], edges: object[], extra: object = {}) => ({
  schemaVersion: 1,
  nodes,
  edges,
  ...extra,
});
const http = (config: object = {}) => ({
  method: 'GET',
  url: 'https://api.example.com',
  ...config,
});
const output = (value: unknown = 'done') => node('out', 'output', { value });

/** Uses all step types: webhook -> http -> condition -> (agent -> approval | delay) -> output. */
const full = () =>
  workflow(
    [
      node('hook', 'trigger.webhook'),
      node('fetch', 'action.http', {
        method: 'POST',
        url: 'https://api.example.com/items/{{ trigger.body.id }}',
        headers: [{ name: 'X-Delivery', value: '{{trigger.deliveryId}}' }],
        body: { type: 'json', value: { nested: ['{{ trigger.body }}'] } },
      }),
      node('check', 'logic.condition', {
        rules: [{ left: '{{ nodes.fetch.output.status }}', op: 'eq', right: 200 }],
      }),
      node('review', 'ai.agent', {
        agentId: AGENT_ID,
        prompt: 'Review {{ nodes.fetch.output.body }}',
      }),
      node('approve', 'human.approval', { title: 'Post: {{ nodes.review.output.text }}?' }),
      node('wait', 'logic.delay', { durationMs: 60_000 }),
      output({ text: '{{ nodes.review.output.text }}' }),
    ],
    [
      edge('hook', 'fetch'),
      edge('fetch', 'check'),
      edge('check', 'review', 'true'),
      edge('check', 'wait', 'false'),
      edge('review', 'approve'),
      edge('approve', 'out', 'approved'),
      edge('wait', 'out'),
    ],
  );

const codes = (input: unknown) => validateWorkflow(input).issues.map((i) => i.code);
/** Issues of a workflow with one step of the given type, connected to a manual trigger. */
const stepIssues = (type: string, config: object, extra: object = {}) =>
  validateWorkflow(
    workflow([node('t', 'trigger.manual'), node('s', type, config, extra)], [edge('t', 's')]),
  ).issues;

describe('valid workflows', () => {
  it('accepts every step type, fills in defaults and computes the execution order', () => {
    const result = validateWorkflow(full());
    expect(result.issues).toEqual([]);
    if (!result.valid) throw new Error('unreachable');
    expect(result.stages).toEqual([
      ['hook'],
      ['fetch'],
      ['check'],
      ['review', 'wait'],
      ['approve'],
      ['out'],
    ]);
    expect(result.definition.settings).toEqual({
      timeoutMs: 3_600_000,
      maxConcurrentExecutions: null,
      defaultRetry: { maxAttempts: 3, backoffMs: 2000 },
    });
    expect(result.definition.nodes[1]).toMatchObject({
      timeoutMs: 30_000,
      config: { failOnErrorStatus: true, query: [] },
    });
  });

  it('is stable: validating its own output changes nothing', () => {
    const first = validateWorkflow(full());
    if (!first.valid) throw new Error('unreachable');
    const second = validateWorkflow(JSON.parse(JSON.stringify(first.definition)));
    expect(second).toEqual(first);
    expect(loadWorkflowSnapshot(first.definition)).toEqual({
      definition: first.definition,
      stages: first.stages,
    });
  });

  it('accepts schedule triggers', () => {
    for (const cron of ['*/5 * * * *', '0 9 * * MON-FRI', '0,30 8-18/2 1 JAN,JUL *']) {
      const trigger = node('t', 'trigger.schedule', { cron, timezone: 'Asia/Kolkata' });
      expect(codes(workflow([trigger, output()], [edge('t', 'out')]))).toEqual([]);
    }
  });
});

describe('malformed documents (not even a draft)', () => {
  const draftCodes = (input: unknown) => {
    const result = parseWorkflowDraft(input);
    return result.ok ? [] : result.issues.map((i) => i.code);
  };

  it('rejects non-objects, unknown keys, unknown types and bad ids', () => {
    for (const input of [null, 'x', 42, [], {}]) expect(draftCodes(input)).not.toEqual([]);
    expect(draftCodes(workflow([], [], { owner: 'x' }))).toEqual(['MALFORMED']);
    expect(draftCodes(workflow([node('a', 'action.shell')], []))).toEqual(['MALFORMED']);
    for (const id of ['', 'a b', 'a.b', '__proto__', 'constructor', 'x'.repeat(65)]) {
      expect(draftCodes(workflow([node(id, 'output')], []))).toEqual(['MALFORMED']);
    }
  });

  it('rejects duplicate ids and dangling edges', () => {
    const t = node('t', 'trigger.manual');
    expect(draftCodes(workflow([t, t], []))).toEqual(['DUPLICATE_ID']);
    expect(draftCodes(workflow([t], [edge('t', 'ghost')]))).toEqual(['EDGE_ENDPOINT_MISSING']);
  });

  it('rejects hostile JSON: prototype keys, $ keys, NUL keys, deep nesting, oversized input', () => {
    const withConfig = (json: string) =>
      JSON.parse(
        JSON.stringify(workflow([node('o', 'output', { value: 1 })], [])).replace(
          '"value":1',
          `"value":${json}`,
        ),
      ) as unknown;
    for (const json of [
      '{"__proto__":1}',
      '{"constructor":1}',
      '{"$where":"1"}',
      '{"a\\u0000":1}',
    ]) {
      expect(draftCodes(withConfig(json))).toEqual(['MALFORMED']);
    }
    const deep = 100_000;
    expect(draftCodes(withConfig('['.repeat(deep) + ']'.repeat(deep)))).toEqual(['MALFORMED']);
    expect(draftCodes(withConfig(`"${'x'.repeat(300_000)}"`))).toEqual(['TOO_LARGE']);
    const many = Array.from({ length: 101 }, (_, i) => node(`n${i}`, 'output'));
    expect(draftCodes(workflow(many, []))).toEqual(['MALFORMED']);
  });

  it('accepts unfinished drafts, which then fail full validation', () => {
    const draft = workflow([node('h', 'action.http')], []);
    expect(draftCodes(draft)).toEqual([]);
    expect(codes(draft)).toEqual(expect.arrayContaining(['NODE_CONFIG_INVALID', 'TRIGGER_COUNT']));
  });
});

describe('graph rules', () => {
  const t = node('t', 'trigger.manual');
  const delay = (id: string) => node(id, 'logic.delay', { durationMs: 1000 });

  it('requires exactly one trigger and at least one step', () => {
    expect(codes(workflow([], []))).toEqual(['TRIGGER_COUNT', 'NO_STEPS']);
    expect(codes(workflow([t], []))).toEqual(['NO_STEPS']);
    expect(
      codes(workflow([t, node('t2', 'trigger.webhook'), output()], [edge('t', 'out')])),
    ).toEqual(['TRIGGER_COUNT']);
  });

  it('rejects loops, including self-loops and loops behind a valid path, and names the nodes', () => {
    const result = validateWorkflow(
      workflow(
        [t, delay('a'), delay('b'), delay('c')],
        [edge('t', 'a'), edge('a', 'b'), edge('b', 'c'), edge('c', 'a')],
      ),
    );
    expect(result.issues).toEqual([
      expect.objectContaining({
        code: 'CYCLE',
        message: 'nodes form a loop: a -> b -> c -> a',
        nodeId: 'a',
      }),
    ]);
    expect(codes(workflow([t, delay('a')], [edge('t', 'a'), edge('a', 'a')]))).toEqual(['CYCLE']);
    // Not a loop: two branches that merge again.
    expect(
      codes(
        workflow(
          [t, delay('a'), delay('b'), output()],
          [edge('t', 'a'), edge('t', 'b'), edge('a', 'out'), edge('b', 'out')],
        ),
      ),
    ).toEqual([]);
  });

  it('rejects unreachable nodes, edges into triggers and duplicate connections', () => {
    expect(
      validateWorkflow(workflow([t, output(), delay('x')], [edge('t', 'out')])).issues,
    ).toEqual([expect.objectContaining({ code: 'UNREACHABLE', nodeId: 'x' })]);
    expect(codes(workflow([t, delay('a')], [edge('t', 'a'), edge('a', 't')]))).toEqual(
      expect.arrayContaining(['TRIGGER_HAS_INPUT', 'CYCLE']),
    );
    expect(
      codes(workflow([t, output()], [edge('t', 'out'), { ...edge('t', 'out'), id: 'again' }])),
    ).toEqual(['DUPLICATE_EDGE']);
  });

  it('enforces source handles per node type', () => {
    const condition = node('c', 'logic.condition', { rules: [{ left: 1, op: 'exists' }] });
    const approval = node('c', 'human.approval', { title: 'ok?' });
    const via = (middle: object, handle?: string) =>
      codes(workflow([t, middle, output()], [edge('t', 'c'), edge('c', 'out', handle)]));
    expect(via(condition, 'true')).toEqual([]);
    expect(via(condition)).toEqual(['HANDLE_INVALID']);
    expect(via(condition, 'approved')).toEqual(['HANDLE_INVALID']);
    expect(via(approval, 'rejected')).toEqual([]);
    expect(via(approval, 'false')).toEqual(['HANDLE_INVALID']);
    expect(via(delay('c'), 'true')).toEqual(['HANDLE_INVALID']);
    expect(via(node('c', 'output', { value: 1 }))).toEqual(['HANDLE_INVALID']);
  });

  it('places a node after all of its predecessors, whatever the document order', () => {
    const graph = {
      nodes: ['d', 'c', 'b', 'a'].map((id) => ({ id })),
      edges: [edge('a', 'b'), edge('b', 'c'), edge('a', 'd'), edge('c', 'd')],
    };
    expect(executionStages(graph)).toEqual([['a'], ['b'], ['c'], ['d']]);
  });
});

describe('node configuration', () => {
  it('attaches problems to the node and field', () => {
    expect(stepIssues('action.http', { method: 'FETCH', url: 'https://a.example' })).toEqual([
      expect.objectContaining({
        code: 'NODE_CONFIG_INVALID',
        nodeId: 's',
        path: 'config.method',
      }),
    ]);
  });

  it.each([
    ['trigger-only timezone', 'logic.delay', { durationMs: 1000, timezone: 'UTC' }],
    ['delay too long', 'logic.delay', { durationMs: 31 * 86_400_000 }],
    ['agent id', 'ai.agent', { agentId: 'nope', prompt: 'x' }],
    ['operator', 'logic.condition', { rules: [{ left: 1, op: 'eval', right: 1 }] }],
    ['missing operand', 'logic.condition', { rules: [{ left: 1, op: 'eq' }] }],
    ['extra operand', 'logic.condition', { rules: [{ left: 1, op: 'exists', right: 1 }] }],
    ['GET with body', 'action.http', http({ body: { type: 'text', value: 'x' } })],
    ['header injection', 'action.http', http({ headers: [{ name: 'X-A', value: 'a\r\nB: c' }] })],
    ['plain credential', 'action.http', http({ headers: [{ name: 'Authorization', value: 'x' }] })],
    ['missing output', 'output', {}],
  ])('rejects %s', (_name, type, config) => {
    expect(stepIssues(type, config).map((i) => i.code)).toEqual(['NODE_CONFIG_INVALID']);
  });

  it('allows retry and timeout only on nodes that call external systems', () => {
    const extra = { retry: { maxAttempts: 2, backoffMs: 500 }, timeoutMs: 5000 };
    expect(stepIssues('action.http', http(), extra)).toEqual([]);
    expect(stepIssues('logic.delay', { durationMs: 1000 }, extra)).not.toEqual([]);
  });

  it('rejects cron extensions and unknown time zones', () => {
    for (const config of [
      { cron: '* * * * * *' },
      { cron: '@daily' },
      { cron: '0 0 L * *' },
      { cron: '0 0 * *' },
      { cron: '0 0 * * *', timezone: 'Mars/Base' },
      { cron: '0 0 * * *', timezone: '+05:30' },
    ]) {
      const doc = workflow([node('t', 'trigger.schedule', config), output()], [edge('t', 'out')]);
      expect(codes(doc)).toEqual(['NODE_CONFIG_INVALID']);
    }
  });

  it('only accepts literal, public HTTP hosts', () => {
    for (const url of [
      'https://api.example.com',
      'http://api.example.com:8080/x?y={{ trigger.input.y }}#z',
      'https://8.8.8.8/dns',
      'https://api.example.com/{{ trigger.input.path }}',
    ]) {
      expect(httpUrlProblem(url), url).toBeNull();
    }
    for (const url of [
      'ftp://example.com',
      'https://{{ trigger.input.host }}/x',
      'https://api.example.com{{ trigger.input.suffix }}',
      'https://user:pass@example.com',
      'https://example.com\\@evil.com',
      'http://localhost:4000',
      'http://api.localhost',
      'http://db.internal',
      'http://127.0.0.1',
      'http://127.1',
      'http://2130706433',
      'http://0x7f000001',
      'http://0177.0.0.1',
      'http://10.1.2.3',
      'http://172.16.0.1',
      'http://192.168.1.1',
      'http://169.254.169.254/latest/meta-data',
      'http://[::1]/',
      'http://a..b/',
      'https://',
    ]) {
      expect(httpUrlProblem(url), url).not.toBeNull();
    }
  });
});

describe('templates', () => {
  it('parses trigger and node paths', () => {
    expect(parseTemplate('a {{trigger.body.0.x-y}} b {{ nodes.n_1.output }}')).toEqual({
      references: [
        { source: 'trigger', path: ['body', '0', 'x-y'] },
        { source: 'node', nodeId: 'n_1', path: [] },
      ],
      errors: [],
    });
  });

  it('rejects anything that is not a plain path', () => {
    for (const text of [
      '{{ }}',
      '{{ process.env.SECRET }}',
      '{{ 1 + 1 }}',
      '{{ trigger.body() }}',
      '{{ trigger.__proto__.x }}',
      '{{ nodes.a.config.url }}',
      '{{ trigger.body',
    ]) {
      expect(parseTemplate(text).errors, text).toHaveLength(1);
    }
  });

  it('only allows references to outputs that exist by then', () => {
    const t = node('t', 'trigger.manual');
    const first = (prompt: string) =>
      validateWorkflow(
        workflow(
          [
            t,
            node('a', 'ai.agent', { agentId: AGENT_ID, prompt }),
            node('b', 'logic.delay', { durationMs: 1000 }),
          ],
          [edge('t', 'a'), edge('a', 'b')],
        ),
      ).issues.map((i) => [i.code, i.path, i.nodeId]);
    const invalid = [['TEMPLATE_REFERENCE_INVALID', 'config.prompt', 'a']];

    expect(first('{{ trigger.input.name }}')).toEqual([]);
    expect(first('{{ nodes.t.output.input.name }}')).toEqual([]);
    expect(first('{{ nodes.ghost.output }}')).toEqual(invalid);
    expect(first('{{ nodes.b.output.resumedAt }}')).toEqual(invalid); // runs later
    expect(first('{{ nodes.a.output.text }}')).toEqual(invalid); // itself
    expect(first('{{ trigger.body }}')).toEqual(invalid); // manual triggers have no body
    expect(first('{{ oops }}')).toEqual([['TEMPLATE_INVALID', 'config.prompt', 'a']]);
  });
});

describe('version compatibility', () => {
  it('refuses newer, missing and nonsensical versions', () => {
    for (const schemaVersion of [2, 0, 1.5, '1', undefined]) {
      expect(codes({ ...full(), schemaVersion })).toEqual(['SCHEMA_VERSION_UNSUPPORTED']);
    }
  });

  it('migrates step by step and refuses versions without a migration path', () => {
    const migrations = {
      1: (d: Record<string, unknown>) => ({ ...d, a: 1 }),
      2: (d: Record<string, unknown>) => ({ ...d, b: Number(d.a) + 1 }),
    };
    const original = { schemaVersion: 1 };
    expect(upgradeWorkflowDocument(original, migrations, 3)).toEqual({
      ok: true,
      document: { schemaVersion: 3, a: 1, b: 2 },
    });
    expect(original).toEqual({ schemaVersion: 1 });
    expect(upgradeWorkflowDocument(original, { 2: migrations[2] }, 3).ok).toBe(false);
  });

  // Fails when a change alters the published format. If the change is an optional addition, refresh
  // the file with `npm test -- -u`; otherwise add a schema version and a migration.
  it('matches the committed JSON Schema of version 1', async () => {
    const schema = z.toJSONSchema(workflowDefinitionSchema, { io: 'input' });
    expect(NODE_TYPES.every((type) => JSON.stringify(schema).includes(`"${type}"`))).toBe(true);
    await expect(`${JSON.stringify(schema, null, 2)}\n`).toMatchFileSnapshot(
      '../../workflow-definition.v1.schema.json',
    );
  });
});
