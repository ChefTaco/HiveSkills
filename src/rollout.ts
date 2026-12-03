// Opt-in rollout automation, evaluated when an agent receipt arrives. Both rules act only on the
// canary channel's current release and are audited as `system` promotions and withdrawals, which the
// HiveEvent feed reports as `skill.release.promoted` and `skill.release.withdrawn`.
//
// - HIVE_SKILLS_CANARY_PROMOTE_AFTER=N: once N distinct canary targets (never fewer than
//   MIN_PROMOTION_TARGETS) have each reported `activated` with the exact canary release (version and
//   digest) for at least MIN_HEALTHY_MS, promote it to stable. One target alone never promotes.
// - HIVE_SKILLS_CANARY_AUTO_ROLLBACK=true: when a canary target reports `restart_failed` with the
//   exact canary release installed, and the receipt's `changed` list names the skill as installed by
//   the activation that failed, put canary back on the stable release (or withdraw canary when stable
//   has none). Skills that were already running, a failure with the stable release installed and a
//   receipt without `changed` change nothing.
//
// A receipt is the target's own statement. It only ever counts for skills the target is assigned
// (its allowlist), so a target cannot move a release of a skill it does not receive.
import { store } from './db.js';
import type { Receipt, RolloutPolicy } from './rollout-policy.js';

/** Fewest distinct canary targets an automatic promotion needs, whatever the setting says. */
export const MIN_PROMOTION_TARGETS = 2;
/** How long a target must have kept reporting the canary release activated before it counts. */
export const MIN_HEALTHY_MS = 10 * 60_000;

/** Since when a target has reported each skill's release activated; kept by the registry. */
export type HealthySince = Record<string, { version: string; sha256: string; since: string }>;
type StoredReceipt = Receipt & { receivedAt?: string; healthySince?: HealthySince };

const parse = (json: unknown): StoredReceipt | null => {
  try {
    const value = typeof json === 'string' ? JSON.parse(json) as unknown : json;
    if (!value || typeof value !== 'object') return null;
    const { status, skills, receivedAt, healthySince } = value as Record<string, unknown>;
    if (typeof status !== 'string' || !skills || typeof skills !== 'object') return null;
    return { status, skills: skills as Receipt['skills'], ...(typeof receivedAt === 'string' ? { receivedAt } : {}),
      ...(healthySince && typeof healthySince === 'object' ? { healthySince: healthySince as HealthySince } : {}) };
  } catch { return null; }
};

/**
 * `healthySince` for a receipt about to be stored: the time each reported release was first
 * reported activated by this target without interruption. It is computed here from the target's
 * previous stored receipt and the registry's clock, never taken from the request.
 */
export function healthySince(previousJson: unknown, receipt: Receipt, now: number): HealthySince {
  if (receipt.status !== 'activated') return {};
  const previous = parse(previousJson);
  const wasHealthy = previous?.status === 'activated';
  const result: HealthySince = {};
  for (const [slug, installed] of Object.entries(receipt.skills)) {
    const before = wasHealthy ? previous.skills[slug] : undefined;
    const same = before && before.version === installed.version && before.sha256 === installed.sha256;
    const kept = same ? previous!.healthySince?.[slug] : undefined;
    // A receipt stored before this was tracked counts from when it was received.
    const since = kept && kept.version === installed.version && kept.sha256 === installed.sha256 ? kept.since : same ? previous!.receivedAt : undefined;
    result[slug] = { version: installed.version, sha256: installed.sha256, since: since !== undefined && Number.isFinite(Date.parse(since)) && Date.parse(since) <= now ? since : new Date(now).toISOString() };
  }
  return result;
}

/** The canary release of `slug` when the receipt reports exactly it installed. */
const reportedCanary = (slug: string, receipt: Receipt) => {
  const canary = store.channelRelease('canary', slug);
  const installed = receipt.skills[slug];
  return canary && installed && installed.version === canary.version && installed.sha256 === canary.sha256 ? canary : undefined;
};

/** Apply the policy to one receipt from `target`, already stored. Returns what it changed. */
export function applyRolloutPolicy(policy: RolloutPolicy, target: string, receipt: Receipt, now = Date.now()): string[] {
  const reporter = store.targetPolicy(target);
  if (reporter?.channel !== 'canary') return [];
  const changes: string[] = [];
  const changed = new Set(receipt.changed ?? []);
  for (const slug of Object.keys(receipt.skills)) {
    // A target speaks only for the skills it is assigned.
    if (reporter.skills && !reporter.skills.includes(slug)) continue;
    if (!store.getSkill(slug)?.enabled) continue;
    const canary = reportedCanary(slug, receipt);
    if (!canary) continue;
    const stable = store.channelRelease('stable', slug);
    if (receipt.status === 'restart_failed' && policy.autoRollback) {
      if (!changed.has(slug)) continue;
      if (stable?.version === canary.version) continue;
      if (stable) {
        store.promoteRelease(slug, stable.version, 'canary');
        store.audit('system', 'release.promote', slug, { channel: 'canary', version: stable.version, automatic: 'rollback', failedVersion: canary.version, target });
        changes.push(`rollback ${slug} canary ${canary.version} -> ${stable.version}`);
      } else {
        store.withdrawRelease(slug, 'canary');
        store.audit('system', 'release.withdraw', slug, { channel: 'canary', automatic: 'rollback', failedVersion: canary.version, target });
        changes.push(`withdraw ${slug} canary ${canary.version}`);
      }
    } else if (receipt.status === 'activated' && policy.promoteAfter !== null && stable?.version !== canary.version) {
      if (store.releaseAdvisory(slug, canary.version)) continue;
      const healthy = (store.listReceipts() as Array<{ target: string; channel: string; skills_json: string | null; receipt_json: string | null }>)
        .filter((row) => row.channel === 'canary' && store.getTarget(row.target))
        .filter((row) => !row.skills_json || (JSON.parse(row.skills_json) as string[]).includes(slug))
        .filter((row) => {
          const reported = parse(row.receipt_json);
          if (reported?.status !== 'activated' || reportedCanary(slug, reported) === undefined) return false;
          const kept = reported.healthySince?.[slug];
          return kept !== undefined && kept.version === canary.version && kept.sha256 === canary.sha256 && now - Date.parse(kept.since) >= MIN_HEALTHY_MS;
        })
        .length;
      if (healthy < Math.max(policy.promoteAfter, MIN_PROMOTION_TARGETS)) continue;
      store.promoteRelease(slug, canary.version, 'stable');
      store.audit('system', 'release.promote', slug, { channel: 'stable', version: canary.version, automatic: 'canary_healthy', healthyTargets: healthy });
      changes.push(`promote ${slug} ${canary.version} to stable`);
    }
  }
  return changes;
}
