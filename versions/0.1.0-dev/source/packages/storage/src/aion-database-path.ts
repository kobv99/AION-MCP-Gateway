import { existsSync } from 'node:fs';
import path from 'node:path';

export const AION_DATABASE_FILENAME = 'aion.sqlite';
export const LEGACY_AION_DATABASE_FILENAME = 'lnwjud.sqlite';

/**
 * New AION installs use aion.sqlite. A pre-release AION data root may already
 * contain lnwjud.sqlite, so keep using that file in place until an explicit
 * migration can preserve its SQLite/WAL state. This function never searches
 * outside the caller-provided AION data root.
 */
export function resolveAionDatabaseFilename(dataPath: string): string {
  const aionPath = path.join(dataPath, AION_DATABASE_FILENAME);
  const legacyPath = path.join(dataPath, LEGACY_AION_DATABASE_FILENAME);
  return existsSync(aionPath) || !existsSync(legacyPath) ? aionPath : legacyPath;
}
