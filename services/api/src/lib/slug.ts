import { randomBytes } from 'node:crypto';

export function slugify(name: string): string {
  const slug = name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  return slug || 'org';
}

/** Globally unique slug for organizations: readable prefix + random suffix. */
export function uniqueSlug(name: string): string {
  return `${slugify(name)}-${randomBytes(3).toString('hex')}`;
}
