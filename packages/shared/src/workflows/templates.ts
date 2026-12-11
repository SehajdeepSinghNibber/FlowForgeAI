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

/** Outputs a template may read while a node runs. */
export interface TemplateScope {
  trigger: unknown;
  /** Output by node id; nodes that were skipped are absent. */
  nodes: ReadonlyMap<string, unknown>;
}

/** Follows own properties only, so inherited members can never be reached. Missing: null. */
function lookup(reference: TemplateReference, scope: TemplateScope): unknown {
  let value = reference.source === 'trigger' ? scope.trigger : scope.nodes.get(reference.nodeId);
  for (const segment of reference.path) {
    if (typeof value !== 'object' || value === null) return null;
    if (Array.isArray(value) && !/^\d+$/.test(segment)) return null;
    if (!Object.hasOwn(value, segment)) return null;
    value = (value as Record<string, unknown>)[segment];
  }
  return value ?? null;
}

const EXPRESSION = /\{\{(.*?)\}\}/gs;

function evaluate(expression: string, scope: TemplateScope): unknown {
  const reference = parseExpression(expression);
  return reference ? lookup(reference, scope) : null;
}

function asText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return typeof value === 'string' ? value : JSON.stringify(value);
}

/**
 * Replaces every expression by its value as text (objects as JSON, null as nothing). Inserted
 * values are never scanned again, so payload content cannot introduce expressions.
 */
export function resolveTemplateText(text: string, scope: TemplateScope): string {
  return text.replace(EXPRESSION, (_match, expression: string) =>
    asText(evaluate(expression, scope)),
  );
}

/**
 * Resolves templates in every string of a JSON value. A string that is exactly one expression
 * becomes the referenced value itself, keeping its type; otherwise values are inserted as text.
 */
export function resolveTemplates(value: unknown, scope: TemplateScope): unknown {
  if (typeof value === 'string') {
    const whole = /^\{\{((?:(?!\}\}).)*)\}\}$/s.exec(value);
    return whole ? evaluate(whole[1]!, scope) : resolveTemplateText(value, scope);
  }
  if (Array.isArray(value)) return value.map((item) => resolveTemplates(item, scope));
  if (typeof value !== 'object' || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, child]) => [key, resolveTemplates(child, scope)]),
  );
}

/** True if a JSON value nests deeper than `limit`. Iterative, so it is safe for hostile input. */
export function exceedsDepth(root: unknown, limit: number): boolean {
  const stack = [{ value: root, depth: 0 }];
  for (let item = stack.pop(); item; item = stack.pop()) {
    if (typeof item.value !== 'object' || item.value === null) continue;
    if (item.depth >= limit) return true;
    for (const child of Object.values(item.value)) {
      stack.push({ value: child, depth: item.depth + 1 });
    }
  }
  return false;
}
