import { addressKey, resolveClientAddress, trustedProxies, type TrustedProxies } from '@hivemagnus/hive-common/rate-limit';

/**
 * Sign-in throttling for PAM accounts. It slows guessing down and cannot be used to lock an
 * account out: only failed attempts count, and nothing another client does makes a correct
 * password be refused. Configure PAM `faillock` (or the host's equivalent) if the host itself
 * should lock accounts.
 *
 * - Per account and source address: after a failed attempt that pair waits `ACCOUNT_DELAY_MS`.
 * - Per source address: at most `SOURCE_MAX_FAILURES` failed attempts in `SOURCE_WINDOW_MS`,
 *   across every account, so one client cannot cycle through names.
 * - Failures for an account from other addresses never refuse a sign-in. They only slow the
 *   account's next attempts down, by at most `ACCOUNT_SLOWDOWN_MAX_MS` each.
 */
export const ACCOUNT_DELAY_MS = 15_000;
export const SOURCE_WINDOW_MS = 5 * 60_000;
export const SOURCE_MAX_FAILURES = 10;
/** The window in which failures from other addresses slow an account's sign-in down. */
export const ACCOUNT_WINDOW_MS = 5 * 60_000;
/** Added to an account's sign-in per failure from another address in the window... */
export const ACCOUNT_SLOWDOWN_STEP_MS = 250;
/** ...up to this much. */
export const ACCOUNT_SLOWDOWN_MAX_MS = 2_000;
/**
 * Account and source pairs with a pending delay; beyond this the oldest delay is forgotten.
 * Refusing new ones instead would let a few sources, each within its own limit, block every sign-in.
 */
export const MAX_ACCOUNTS = 10_000;
/** Tracked sources; beyond this the oldest source is forgotten rather than refusing everyone. */
export const MAX_SOURCES = 10_000;

export type Refusal = {
  /** `account`: this account from this source address. `source`: the source address alone. */
  reason: 'account' | 'source';
  retryAfterSeconds: number;
  /** True only for the first refusal of this delay or window, so refusals are audited once. */
  first: boolean;
};

type Pair = { until: number; refused: boolean };
type Source = { start: number; failures: number; refused: boolean };
type Account = { start: number; bySource: Map<string, number> };

const pairKey = (username: string, source: string): string => `${username}\n${source}`;

export class LoginThrottle {
  private readonly pairs = new Map<string, Pair>();
  private readonly sources = new Map<string, Source>();
  private readonly accounts = new Map<string, Account>();

  constructor(private readonly clock: () => number = Date.now) {}

  private prune(now: number): void {
    for (const [key, value] of this.pairs) if (value.until <= now) this.pairs.delete(key);
    for (const [key, value] of this.sources) if (value.start + SOURCE_WINDOW_MS <= now) this.sources.delete(key);
    for (const [key, value] of this.accounts) if (value.start + ACCOUNT_WINDOW_MS <= now) this.accounts.delete(key);
  }

  /** Undefined when the attempt may reach PAM; otherwise why it may not. Keyed on the source, alone or with the account. */
  refusal(username: string, source: string): Refusal | undefined {
    const now = this.clock();
    this.prune(now);
    const seconds = (until: number) => Math.max(1, Math.ceil((until - now) / 1000));
    const from = this.sources.get(source);
    if (from && from.failures >= SOURCE_MAX_FAILURES) {
      const first = !from.refused; from.refused = true;
      return { reason: 'source', retryAfterSeconds: seconds(from.start + SOURCE_WINDOW_MS), first };
    }
    const pair = this.pairs.get(pairKey(username, source));
    if (pair) {
      const first = !pair.refused; pair.refused = true;
      return { reason: 'account', retryAfterSeconds: seconds(pair.until), first };
    }
    return undefined;
  }

  /**
   * How long to hold this attempt before checking the password: a bounded delay that grows with
   * the account's recent failures from other source addresses. The attempt is still checked.
   */
  slowdownMs(username: string, source: string): number {
    const now = this.clock();
    const account = this.accounts.get(username);
    if (!account || account.start + ACCOUNT_WINDOW_MS <= now) return 0;
    let elsewhere = 0;
    for (const [from, failures] of account.bySource) if (from !== source) elsewhere += failures;
    return Math.min(ACCOUNT_SLOWDOWN_MAX_MS, elsewhere * ACCOUNT_SLOWDOWN_STEP_MS);
  }

  /** Record a failed attempt; returns the pair's delay and the source's failures in its window. */
  failed(username: string, source: string): { accountDelaySeconds: number; sourceFailures: number } {
    const now = this.clock();
    // Delays all last ACCOUNT_DELAY_MS, so insertion order is expiry order: re-insert, then drop
    // the soonest to expire when full.
    const key = pairKey(username, source);
    this.pairs.delete(key);
    if (this.pairs.size >= MAX_ACCOUNTS) this.pairs.delete(this.pairs.keys().next().value!);
    this.pairs.set(key, { until: now + ACCOUNT_DELAY_MS, refused: false });
    let from = this.sources.get(source);
    if (!from) {
      if (this.sources.size >= MAX_SOURCES) this.sources.delete(this.sources.keys().next().value!);
      from = { start: now, failures: 0, refused: false };
      this.sources.set(source, from);
    }
    from.failures++;
    let account = this.accounts.get(username);
    if (!account || account.start + ACCOUNT_WINDOW_MS <= now) {
      this.accounts.delete(username);
      if (this.accounts.size >= MAX_ACCOUNTS) this.accounts.delete(this.accounts.keys().next().value!);
      account = { start: now, bySource: new Map() };
      this.accounts.set(username, account);
    }
    // Enough distinct sources to reach the largest slowdown is all that needs remembering.
    if (account.bySource.has(source) || account.bySource.size < 64) account.bySource.set(source, (account.bySource.get(source) ?? 0) + 1);
    return { accountDelaySeconds: ACCOUNT_DELAY_MS / 1000, sourceFailures: from.failures };
  }

  /** A successful sign-in clears the account's slowdown and this source's delay for it; the source keeps its failures. */
  succeeded(username: string, source: string): void {
    this.pairs.delete(pairKey(username, source));
    this.accounts.delete(username);
  }
}

/**
 * Proxies from `HIVE_SKILLS_TRUSTED_PROXIES`: IP addresses, CIDR ranges and the presets `loopback`,
 * `private` and `linklocal`, comma- or space-separated (HiveCommon `trustedProxies()`).
 */
export function parseTrustedProxies(value: string | undefined): TrustedProxies {
  try { return trustedProxies(value); } catch (error) {
    throw new Error(`HIVE_SKILLS_TRUSTED_PROXIES: ${error instanceof Error ? error.message : String(error)}; use IP addresses, CIDR ranges or loopback, private, linklocal`);
  }
}

/**
 * The client address (HiveCommon `resolveClientAddress()`): the socket peer, or, when the peer is a
 * trusted proxy, the right-most `X-Forwarded-For` address that is not itself a trusted proxy. Ports
 * (`192.0.2.1:5678`, `[2001:db8::1]:443`) are stripped. `unknown` when there is no peer.
 */
export function clientAddress(peer: string | undefined, forwardedFor: string | undefined, trusted: TrustedProxies): string {
  return resolveClientAddress({ peer, forwardedFor, trusted }).address;
}

/** The throttle key of a client address: the address for IPv4, its /64 for IPv6 (HiveCommon `addressKey()`). */
export const sourceKey = (address: string): string => addressKey(address);
