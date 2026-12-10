import { RESERVED_KEYS } from './definition.js';

// `{{ trigger.<path> }}` and `{{ nodes.<nodeId>.output.<path> }}`: path lookups only, no operators,
// calls or code. Parsed here so the editor, the API and the engine agree on the syntax.

export type TemplateReference =
  { source: 'trigger'; path: string[] } | { source: 'node'; nodeId: string; path: string[] };

export interface ParsedTemplate {
  references: TemplateReference[];
  /** Human-readable problems; empty when the text is valid. */
  errors: string[];
}

const SEGMENT = /^[A-Za-z0-9_-]+$/;

function parseExpression(expression: string): TemplateReference | null {
  const segments = expression.trim().split('.');
  if (!segments.every((s) => SEGMENT.test(s) && !RESERVED_KEYS.has(s))) return null;
  const [root, nodeId, output, ...path] = segments;
  if (root === 'trigger') return { source: 'trigger', path: segments.slice(1) };
  if (root === 'nodes' && nodeId && output === 'output') return { source: 'node', nodeId, path };
  return null;
}

/** Extracts and checks every `{{ }}` expression in `text`. */
export function parseTemplate(text: string): ParsedTemplate {
  const references: TemplateReference[] = [];
  const errors: string[] = [];
  let position = 0;
  for (;;) {
    const open = text.indexOf('{{', position);
    if (open === -1) break;
    const close = text.indexOf('}}', open + 2);
    if (close === -1) {
      errors.push('has an unclosed "{{"');
      break;
    }
    const expression = text.slice(open + 2, close);
    const reference = parseExpression(expression);
    if (reference) references.push(reference);
    else errors.push(`has an invalid expression "{{${expression.slice(0, 80)}}}"`);
    position = close + 2;
  }
  return { references, errors };
}

/** Every string inside a JSON value with its path, e.g. `headers.0.value`. Object keys are ignored. */
export function collectStrings(value: unknown, path: string): { path: string; text: string }[] {
  if (typeof value === 'string') return [{ path, text: value }];
  if (typeof value !== 'object' || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => collectStrings(child, `${path}.${key}`));
}
