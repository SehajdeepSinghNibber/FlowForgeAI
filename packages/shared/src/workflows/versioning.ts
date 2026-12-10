import { WORKFLOW_SCHEMA_VERSION } from './definition.js';

/** Upgrades a document from version N (the key) to N + 1. Must be pure and total. */
export type WorkflowMigration = (document: Record<string, unknown>) => Record<string, unknown>;

/** Empty while version 1 is the only version. */
const MIGRATIONS: Readonly<Record<number, WorkflowMigration>> = {};

export type UpgradeResult =
  { ok: true; document: Record<string, unknown> } | { ok: false; message: string };

/**
 * Brings a stored or submitted document to the current schema version. Older versions are migrated
 * in memory (published snapshots are never rewritten in the database). Newer versions are refused:
 * during a rolling deploy an old process must not guess at a format it does not know.
 */
export function upgradeWorkflowDocument(
  document: Record<string, unknown>,
  migrations: Readonly<Record<number, WorkflowMigration>> = MIGRATIONS,
  current: number = WORKFLOW_SCHEMA_VERSION,
): UpgradeResult {
  const version = document.schemaVersion;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return { ok: false, message: 'schemaVersion must be a positive integer' };
  }
  if (version > current) {
    return {
      ok: false,
      message: `schemaVersion ${version} is newer than the supported version ${current}`,
    };
  }
  let upgraded = document;
  for (let from = version; from < current; from++) {
    const migrate = migrations[from];
    if (!migrate) return { ok: false, message: `schemaVersion ${version} is no longer supported` };
    upgraded = { ...migrate(upgraded), schemaVersion: from + 1 };
  }
  return { ok: true, document: upgraded };
}
