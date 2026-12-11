import { describe, expect, it } from 'vitest';
import { exceedsDepth, resolveTemplates, resolveTemplateText } from './templates.js';

const scope = {
  trigger: { name: 'Ada', n: 5, nested: { list: ['a', { b: true }] }, evil: '{{ trigger.n }}' },
  nodes: new Map<string, unknown>([['http', { body: { id: 7 } }]]),
};

describe('resolveTemplates', () => {
  it('keeps the type of a value that is the whole string', () => {
    expect(
      resolveTemplates(
        { a: '{{ trigger.n }}', b: ['{{nodes.http.output.body}}'], c: 3, d: null },
        scope,
      ),
    ).toEqual({ a: 5, b: [{ id: 7 }], c: 3, d: null });
  });

  it('inserts values as text otherwise', () => {
    const text = 'Hi {{ trigger.name }}, {{ nodes.http.output.body }}{{ trigger.missing }}!';
    expect(resolveTemplates(text, scope)).toBe('Hi Ada, {"id":7}!');
    expect(resolveTemplates('{{ trigger.n }}{{ trigger.n }}', scope)).toBe('55');
    expect(resolveTemplateText('{{ trigger.n }}', scope)).toBe('5');
  });

  it('reads array items and turns anything missing into null', () => {
    expect(resolveTemplates('{{ trigger.nested.list.1.b }}', scope)).toBe(true);
    for (const path of [
      'trigger.nested.list.9',
      'trigger.name.length',
      'trigger.nested.list.length',
      'trigger.toString',
      'nodes.skipped.output.body',
    ]) {
      expect(resolveTemplates(`{{ ${path} }}`, scope)).toBeNull();
    }
  });

  it('does not evaluate expressions that arrive with the data', () => {
    expect(resolveTemplates('{{ trigger.evil }}', scope)).toBe('{{ trigger.n }}');
    expect(resolveTemplates('x {{ trigger.evil }}', scope)).toBe('x {{ trigger.n }}');
  });
});

describe('exceedsDepth', () => {
  it('counts nesting without recursion', () => {
    expect(exceedsDepth({ a: [1] }, 2)).toBe(false);
    expect(exceedsDepth({ a: [[1]] }, 2)).toBe(true);
    let deep: unknown = 1;
    for (let i = 0; i < 200_000; i++) deep = [deep];
    expect(exceedsDepth(deep, 64)).toBe(true);
  });
});
