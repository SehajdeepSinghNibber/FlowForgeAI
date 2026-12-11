import type { BINARY_OPERATORS, UNARY_OPERATORS } from '@flowforge/shared';

type Operator = (typeof BINARY_OPERATORS)[number] | (typeof UNARY_OPERATORS)[number];
export interface ResolvedRule {
  left: unknown;
  op: Operator;
  right?: unknown;
}

/** A number, or text that is one: templates often turn numbers into text. */
function asNumber(value: unknown): number | null {
  if (typeof value === 'number') return value;
  if (typeof value !== 'string' || value.trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function isEqual(left: unknown, right: unknown): boolean {
  if (typeof left === typeof right) return JSON.stringify(left) === JSON.stringify(right);
  if (left === null || right === null) return false;
  const [a, b] = [asNumber(left), asNumber(right)];
  if (a !== null && b !== null) return a === b;
  return typeof left !== 'object' && typeof right !== 'object' && String(left) === String(right);
}

/** Numeric when both sides are numbers, otherwise alphabetical for text; null if incomparable. */
function compare(left: unknown, right: unknown): number | null {
  const [a, b] = [asNumber(left), asNumber(right)];
  if (a !== null && b !== null) return a - b;
  if (typeof left !== 'string' || typeof right !== 'string') return null;
  return left < right ? -1 : left > right ? 1 : 0;
}

function contains(container: unknown, item: unknown): boolean {
  if (Array.isArray(container)) return container.some((member) => isEqual(member, item));
  return typeof container === 'string' && item !== null && container.includes(String(item));
}

export function evaluateRule({ left, op, right = null }: ResolvedRule): boolean {
  const order = () => compare(left, right);
  switch (op) {
    case 'exists':
      return left !== null && left !== undefined;
    case 'not_exists':
      return left === null || left === undefined;
    case 'eq':
      return isEqual(left, right);
    case 'neq':
      return !isEqual(left, right);
    case 'gt':
      return (order() ?? 0) > 0;
    case 'lt':
      return (order() ?? 0) < 0;
    case 'gte':
      return (order() ?? -1) >= 0;
    case 'lte':
      return (order() ?? 1) <= 0;
    case 'contains':
      return contains(left, right);
    case 'not_contains':
      return !contains(left, right);
    case 'starts_with':
      return typeof left === 'string' && right !== null && left.startsWith(String(right));
    case 'ends_with':
      return typeof left === 'string' && right !== null && left.endsWith(String(right));
  }
}
