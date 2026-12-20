import { log } from "./logger.js";
import { MobileApi, type RefreshFailure } from "./mobile-api.js";

/**
 * Deploy patch: keep the stored sign-in alive while nobody uses the server.
 *
 * The server refreshes tokens only when an account tool is called. On the cluster
 * days can pass between calls. On 2026-12-20 a refresh failed after the token had
 * sat unused for 5.8 days and an interactive sign-in was needed; the reason was not
 * logged then, an idle limit on the refresh token is the likely one. This redeems
 * the stored refresh token once the store is older than `maxIdleMs`, so the token
 * never sits unused for longer than that.
 *
 * It does not make a sign-in last forever: Alza also limits how old the original
 * sign-in may be (see docs/live-evidence/task6-a14-a18-disposable-2026-09-23.md).
 */
export interface TokenKeepAliveOptions {
  /** Refresh once the token store has not been written for this long. */
  maxIdleMs: number;
  /** How often to look at the store. Default: a quarter of `maxIdleMs`, at most 15 min. */
  checkEveryMs?: number;
  /** Wait after a failed attempt that may succeed later (bot wall, network). Default 1 h. */
  retryAfterMs?: number;
  /** Builds the API for one refresh; `close` releases whatever it started (browser, sidecar). */
  connect: () => { api: KeepAliveApi; close: () => Promise<void> };
  now?: () => number;
}

export interface KeepAliveApi {
  refreshAccessToken(): Promise<boolean>;
  readonly refreshFailure: RefreshFailure | undefined;
}

export type KeepAliveOutcome =
  /** No token store, or it holds no refresh token. */
  | "no-token"
  /** The store was written recently enough. */
  | "fresh"
  /** A refresh is already running. */
  | "busy"
  /** A recent attempt failed; waiting before the next one. */
  | "waiting"
  /** The identity server rejected this refresh token for good; only a sign-in helps. */
  | "sign-in-needed"
  | "refreshed"
  | "failed";

export interface TokenKeepAlive {
  /** Look at the store once and refresh if it is due. Never rejects. */
  check(): Promise<KeepAliveOutcome>;
  stop(): void;
}

const DEFAULT_CHECK_MS = 15 * 60 * 1000;
const DEFAULT_RETRY_MS = 60 * 60 * 1000;
/** First look shortly after start, so a restart with a stale store does not wait a whole interval. */
const FIRST_CHECK_MS = 30_000;

export function startTokenKeepAlive(opts: TokenKeepAliveOptions): TokenKeepAlive {
  const now = opts.now ?? Date.now;
  const checkEveryMs = opts.checkEveryMs ?? Math.max(1_000, Math.min(DEFAULT_CHECK_MS, Math.floor(opts.maxIdleMs / 4)));
  const retryAfterMs = opts.retryAfterMs ?? DEFAULT_RETRY_MS;
  let running = false;
  let retryNotBefore = 0;
  /** Fingerprint of the refresh token the identity server rejected for good. */
  let deadTokenId: string | undefined;

  const check = async (): Promise<KeepAliveOutcome> => {
    const state = MobileApi.storedTokenState();
    if (!state?.refreshTokenId) return "no-token";
    // A new sign-in writes a different refresh token, which lifts the block.
    if (state.refreshTokenId === deadTokenId) return "sign-in-needed";
    const idleMs = state.obtainedAt === undefined ? Number.POSITIVE_INFINITY : now() - state.obtainedAt;
    if (idleMs < opts.maxIdleMs) return "fresh";
    if (running) return "busy";
    if (now() < retryNotBefore) return "waiting";

    running = true;
    let connection: ReturnType<TokenKeepAliveOptions["connect"]> | undefined;
    try {
      connection = opts.connect();
      const ok = await connection.api.refreshAccessToken();
      if (ok) {
        log.info("token keep-alive: stored sign-in refreshed", Number.isFinite(idleMs) ? { idleHours: Math.round(idleMs / 360_000) / 10 } : {});
        return "refreshed";
      }
      const failure = connection.api.refreshFailure;
      if (failure?.final) {
        deadTokenId = state.refreshTokenId;
        log.warn("token keep-alive: the stored refresh token is no longer accepted; sign in again with auth_start → auth_exchange", { ...failure });
        return "sign-in-needed";
      }
      retryNotBefore = now() + retryAfterMs;
      log.warn("token keep-alive: refresh failed; will retry", { ...(failure ?? {}), retryInMinutes: Math.round(retryAfterMs / 60_000) });
      return "failed";
    } catch (err) {
      retryNotBefore = now() + retryAfterMs;
      log.warn("token keep-alive: refresh failed; will retry", { error: String(err), retryInMinutes: Math.round(retryAfterMs / 60_000) });
      return "failed";
    } finally {
      running = false;
      await connection?.close().catch(() => {});
    }
  };

  const first = setTimeout(() => void check(), Math.min(FIRST_CHECK_MS, checkEveryMs));
  first.unref();
  const timer = setInterval(() => void check(), checkEveryMs);
  timer.unref();
  log.info("token keep-alive: on", { maxIdleHours: Math.round(opts.maxIdleMs / 360_000) / 10, checkEveryMinutes: Math.round(checkEveryMs / 6_000) / 10 });

  return {
    check,
    stop: () => {
      clearTimeout(first);
      clearInterval(timer);
    },
  };
}
