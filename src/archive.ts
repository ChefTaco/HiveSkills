import { readArchive } from "../scripts/archive-utils.mjs";
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, resolve, sep } from 'node:path';
import { config } from './config.js';

const safeVersion = (version: string): boolean => /^v?\d+\.\d+\.\d+(?:-[a-z0-9.-]+)?$/i.test(version);
const safeSlug = (slug: string): boolean => /^[a-z0-9][a-z0-9-]{1,62}$/.test(slug);
export const assertSkillId = (slug: string, version?: string): void => {
  if (!safeSlug(slug)) throw new Error('Skill slug must be lowercase letters, numbers, and hyphens');
  if (version !== undefined && !safeVersion(version)) throw new Error('Version must be a semantic version');
};

export const managedArchivePath = (slug: string, version: string, sha256: string): string | undefined =>
  safeSlug(slug) && safeVersion(version) && /^[a-f0-9]{64}$/.test(sha256)
    ? resolve(config.dataDir, 'archives', `${slug}-${version}-${sha256}.tgz`)
    : undefined;

export const persistArchive = (slug: string, version: string, bytes: Buffer): { path: string; sha256: string } => {
  assertSkillId(slug, version); if (bytes.length === 0 || bytes.length > 50 * 1024 * 1024) throw new Error('Archive must be between 1 byte and 50 MiB');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const path = managedArchivePath(slug, version, sha256)!;
  readArchive(bytes);
  if (!existsSync(path)) { const temp = `${path}.partial`; try { writeFileSync(temp, bytes, { mode: 0o600 }); renameSync(temp, path); } finally { if (existsSync(temp)) unlinkSync(temp); } }
  return { path, sha256 };
};

export const persistArchiveFromFile = (slug: string, version: string, source: string): { path: string; sha256: string } => {
  if (!existsSync(source) || basename(source).length === 0) throw new Error('HiveMem archive does not exist');
  return persistArchive(slug, version, readFileSync(source));
};

export const removeArchive = (path: string): void => {
  const normalized = resolve(path);
  if (normalized !== resolve(config.dataDir, 'archives', basename(path)) || !normalized.startsWith(resolve(config.dataDir, 'archives') + sep)) return;
  try { unlinkSync(normalized); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
};
