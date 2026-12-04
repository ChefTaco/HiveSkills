import type { DatabaseSync } from './sqlite.js';
import { managedArchivePath } from './archive.js';

type DeletedRelease = { version: string; sha256: string };
type Entry = {
  kind: string;
  subject: {
    slug: string;
    version?: string;
    sha256?: string;
    signature?: { keyId: string; value: string } | null;
    releases?: DeletedRelease[];
    backfilled?: boolean;
  };
};

export function initializeTransparencyProjection(db: DatabaseSync): void {
  // These indexes and tables can be rebuilt from the signed log, including after a rollback.
  db.exec(`
    CREATE TABLE IF NOT EXISTS transparency_projection (
      slug TEXT NOT NULL, version TEXT NOT NULL, sha256 TEXT NOT NULL,
      key_id TEXT, signature TEXT, published_at INTEGER NOT NULL,
      PRIMARY KEY (slug, version)
    );
    CREATE TABLE IF NOT EXISTS transparency_projection_head (
      id INTEGER PRIMARY KEY CHECK(id=1), log_index INTEGER NOT NULL, hash TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS deleted_archive_projection (
      path TEXT PRIMARY KEY, attempted_at INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS deleted_archive_retry_order ON deleted_archive_projection (attempted_at, path);
    CREATE INDEX IF NOT EXISTS releases_archive_path ON releases (archive_path);
  `);
}

/** Advance the derived state under the writer's transaction. The signed log stays authoritative. */
export function refreshTransparencyProjection(db: DatabaseSync): void {
  const cursor = db.prepare(`
    SELECT head.log_index, head.hash, log.hash AS actual_hash
    FROM transparency_projection_head head LEFT JOIN transparency_log log USING (log_index)
  `).get() as { log_index: number; hash: string; actual_hash: string | null } | undefined;
  const current = cursor && cursor.hash === cursor.actual_hash;
  if (!current) db.exec('DELETE FROM transparency_projection; DELETE FROM transparency_projection_head; DELETE FROM deleted_archive_projection;');
  const save = db.prepare(`
    INSERT INTO transparency_projection VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(slug, version) DO UPDATE SET sha256=excluded.sha256, key_id=excluded.key_id, signature=excluded.signature
  `);
  const sign = db.prepare('UPDATE transparency_projection SET key_id=?, signature=? WHERE slug=? AND version=?');
  const remove = db.prepare('DELETE FROM transparency_projection WHERE slug=? AND version=?');
  const queue = db.prepare('INSERT OR IGNORE INTO deleted_archive_projection(path) VALUES (?)');
  let last: { log_index: number; hash: string } | undefined;
  for (const row of db.prepare('SELECT log_index, hash, entry FROM transparency_log WHERE log_index>? ORDER BY log_index').iterate(current ? cursor.log_index : -1) as Iterable<{ log_index: number; hash: string; entry: string }>) {
    const { kind, subject } = JSON.parse(row.entry) as Entry;
    if (kind === 'release.published') {
      save.run(subject.slug, subject.version!, subject.sha256!, subject.signature?.keyId ?? null, subject.signature?.value ?? null, row.log_index);
    } else if (kind === 'release.signed') {
      sign.run(subject.signature!.keyId, subject.signature!.value, subject.slug, subject.version!);
    } else if (kind === 'skill.deleted') {
      for (const release of subject.releases ?? []) {
        remove.run(subject.slug, release.version);
        if (!subject.backfilled) {
          const path = managedArchivePath(subject.slug, release.version, release.sha256);
          if (path) queue.run(path);
        }
      }
    }
    last = row;
  }
  if (last) db.prepare('INSERT INTO transparency_projection_head VALUES (1,?,?) ON CONFLICT(id) DO UPDATE SET log_index=excluded.log_index, hash=excluded.hash').run(last.log_index, last.hash);
}
