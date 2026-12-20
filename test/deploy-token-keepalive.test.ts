// Deploy patches: a failed token refresh says why, refreshes of one token store are
// serialised across instances, and the keep-alive refreshes a sign-in nobody is using.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseCliConfig } from "../src/http.js";
import { MobileApi, type HttpFetch } from "../src/infra/mobile-api.js";
import { startTokenKeepAlive, type TokenKeepAlive } from "../src/infra/token-keepalive.js";

const HOUR = 60 * 60 * 1000;

function jwt(name: string, expSecondsFromNow: number): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc({ sub: name, exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}
const json = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
const html = (status: number) => ({ status, text: async () => "<html>Just a moment...</html>" });

/** IdP with one-time refresh tokens (rt-0 -> rt-1 -> ...); a reused one gets 400 invalid_grant.
 * `tokenReply` overrides the token endpoint's answer; `delayMs` makes each grant take time. */
function mockIdp(opts: { tokenReply?: () => ReturnType<typeof json>; delayMs?: number } = {}) {
  let validRefresh = "rt-0";
  let validAccess = "";
  let n = 0;
  const redeemed: string[] = [];
  const httpFetch: HttpFetch = async (url, init) => {
    if (url.includes("openid-configuration")) return json(200, { token_endpoint: "https://identity.test/connect/token" });
    if (url === "https://identity.test/connect/token") {
      const rt = new URLSearchParams(String(init.body)).get("refresh_token")!;
      redeemed.push(rt);
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.tokenReply) return opts.tokenReply();
      if (rt !== validRefresh) return json(400, { error: "invalid_grant" });
      n += 1;
      validRefresh = `rt-${n}`;
      validAccess = jwt(`at-${n}`, 3600);
      return json(200, { access_token: validAccess, refresh_token: validRefresh, expires_in: 3600 });
    }
    const authed = init.headers?.authorization === `Bearer ${validAccess}`;
    return json(200, { user_id: authed ? 100000001 : -1, email: authed ? "user@example.test" : null });
  };
  return { httpFetch, redeemed };
}

let dir: string;
let file: string;
let savedTokenFile: string | undefined;
let logged: Array<Record<string, unknown>>;
let keepAlive: TokenKeepAlive | undefined;

const writeStore = (fields: Record<string, unknown>) => writeFileSync(file, JSON.stringify({ visitor_id: "v-1", ...fields }), { mode: 0o600 });
const readStore = () => JSON.parse(readFileSync(file, "utf8")) as Record<string, string>;
const logLines = (msg: string) => logged.filter((l) => l.msg === msg);
const api = (idp: { httpFetch: HttpFetch }) => new MobileApi({ baseUrl: "https://alza.test", httpFetch: idp.httpFetch });

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "alza-keepalive-"));
  file = path.join(dir, "tokens.json");
  savedTokenFile = process.env.ALZA_TOKEN_FILE;
  process.env.ALZA_TOKEN_FILE = file;
  writeStore({ access_token: jwt("at-0", -60), refresh_token: "rt-0", obtained_at: new Date(Date.now() - 30 * HOUR).toISOString(), expires_in: 5400 });
  logged = [];
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    try { logged.push(JSON.parse(String(chunk)) as Record<string, unknown>); } catch { /* not a log line */ }
    return true;
  });
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected plain fetch in test"));
});

afterEach(() => {
  keepAlive?.stop();
  keepAlive = undefined;
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  if (savedTokenFile === undefined) delete process.env.ALZA_TOKEN_FILE; else process.env.ALZA_TOKEN_FILE = savedTokenFile;
});

describe("deploy patch: a failed token refresh says why", () => {
  it("records and logs invalid_grant as final, and the tool error names it", async () => {
    const idp = mockIdp({ tokenReply: () => json(400, { error: "invalid_grant", error_description: "refresh token expired" }) });
    const a = api(idp);
    await expect(a.userData()).rejects.toThrow(/could not be refreshed \(identity server answered 400 invalid_grant\)\. Sign in again/);
    expect(a.refreshFailure).toEqual({ status: 400, error: "invalid_grant", description: "refresh token expired", final: true });
    const [line] = logLines("mobile-api: token refresh rejected");
    expect(line).toMatchObject({ level: "warn", status: 400, error: "invalid_grant", final: true });
    expect(line!.idleHours).toBeCloseTo(30, 0);
    // The log identifies the token by fingerprint only.
    expect(line!.refreshTokenId).toMatch(/^[0-9a-f]{8}$/);
    expect(JSON.stringify(logged)).not.toContain("rt-0");
  });

  it("treats a bot-wall 403 as temporary", async () => {
    const idp = mockIdp({ tokenReply: () => html(403) });
    const a = api(idp);
    await expect(a.userData()).rejects.toThrow(/identity server answered 403; this may be temporary/);
    expect(a.refreshFailure).toEqual({ status: 403, final: false });
  });

  it("logs a successful refresh with both token fingerprints and clears the failure", async () => {
    let fail = true;
    const good = mockIdp();
    const idp = { httpFetch: (async (url, init) => (fail && url.endsWith("/connect/token") ? html(503) : good.httpFetch(url, init))) as HttpFetch };
    const a = api(idp);
    await expect(a.refreshAccessToken()).resolves.toBe(false);
    expect(a.refreshFailure).toMatchObject({ status: 503, final: false });
    fail = false;
    await expect(a.refreshAccessToken()).resolves.toBe(true);
    expect(a.refreshFailure).toBeUndefined();
    const [line] = logLines("mobile-api: access token refreshed");
    expect(line!.refreshTokenId).toMatch(/^[0-9a-f]{8}$/);
    expect(line!.nextRefreshTokenId).toMatch(/^[0-9a-f]{8}$/);
    expect(line!.nextRefreshTokenId).not.toBe(line!.refreshTokenId);
  });
});

describe("deploy patch: refreshes of one token store run one at a time", () => {
  it("two instances refreshing at once spend the refresh token once", async () => {
    const idp = mockIdp({ delayMs: 20 });
    const a = api(idp);
    const b = api(idp);
    await expect(Promise.all([a.refreshAccessToken(), b.refreshAccessToken()])).resolves.toEqual([true, true]);
    expect(idp.redeemed).toEqual(["rt-0"]);
    expect(readStore().refresh_token).toBe("rt-1");
    await expect(b.userData()).resolves.toMatchObject({ user_id: 100000001 });
  });

  it("a failed refresh does not block the next one", async () => {
    let fail = true;
    const good = mockIdp();
    const idp = { httpFetch: (async (url, init) => (fail && url.endsWith("/connect/token") ? html(403) : good.httpFetch(url, init))) as HttpFetch };
    const a = api(idp);
    const b = api(idp);
    await expect(a.refreshAccessToken()).resolves.toBe(false);
    fail = false;
    await expect(b.refreshAccessToken()).resolves.toBe(true);
  });
});

describe("deploy patch: token keep-alive", () => {
  const start = (idp: { httpFetch: HttpFetch }, extra: { now?: () => number; closed?: { n: number } } = {}) => {
    keepAlive = startTokenKeepAlive({
      maxIdleMs: 24 * HOUR,
      checkEveryMs: 10 * HOUR, // the tests call check() themselves
      now: extra.now,
      connect: () => ({ api: api(idp), close: async () => { if (extra.closed) extra.closed.n += 1; } }),
    });
    return keepAlive;
  };

  it("refreshes a store that has sat unused for longer than the limit", async () => {
    const idp = mockIdp();
    const closed = { n: 0 };
    await expect(start(idp, { closed }).check()).resolves.toBe("refreshed");
    expect(idp.redeemed).toEqual(["rt-0"]);
    expect(readStore().refresh_token).toBe("rt-1");
    expect(Date.now() - Date.parse(readStore().obtained_at!)).toBeLessThan(5_000);
    expect(closed.n).toBe(1);
    // The store is fresh now: nothing to do until it ages again.
    await expect(keepAlive!.check()).resolves.toBe("fresh");
    expect(idp.redeemed).toEqual(["rt-0"]);
  });

  it("leaves a recently written store alone", async () => {
    writeStore({ access_token: jwt("at-0", -60), refresh_token: "rt-0", obtained_at: new Date(Date.now() - 2 * HOUR).toISOString() });
    const idp = mockIdp();
    await expect(start(idp).check()).resolves.toBe("fresh");
    expect(idp.redeemed).toEqual([]);
  });

  it("refreshes a store with no obtained_at, and does nothing without a refresh token", async () => {
    writeStore({ access_token: jwt("at-0", -60), refresh_token: "rt-0" });
    const idp = mockIdp();
    await expect(start(idp).check()).resolves.toBe("refreshed");
    writeStore({ access_token: jwt("at-0", -60) });
    await expect(keepAlive!.check()).resolves.toBe("no-token");
    rmSync(file);
    await expect(keepAlive!.check()).resolves.toBe("no-token");
  });

  it("stops retrying a refresh token the identity server rejected, until a new sign-in", async () => {
    const idp = mockIdp({ tokenReply: () => json(400, { error: "invalid_grant" }) });
    await expect(start(idp).check()).resolves.toBe("sign-in-needed");
    await expect(keepAlive!.check()).resolves.toBe("sign-in-needed");
    expect(idp.redeemed).toEqual(["rt-0"]);
    expect(logLines("token keep-alive: the stored refresh token is no longer accepted; sign in again with auth_start → auth_exchange")).toHaveLength(1);
    // A sign-in stores a different refresh token; it is fresh, and later refreshed again.
    writeStore({ access_token: jwt("at-9", -60), refresh_token: "rt-new", obtained_at: new Date(Date.now() - 30 * HOUR).toISOString() });
    await keepAlive!.check();
    expect(idp.redeemed).toEqual(["rt-0", "rt-new"]);
  });

  it("waits before retrying a temporary failure", async () => {
    let clock = Date.now();
    let fail = true;
    const good = mockIdp();
    const idp = { httpFetch: (async (url, init) => (fail && url.endsWith("/connect/token") ? html(403) : good.httpFetch(url, init))) as HttpFetch };
    await expect(start(idp, { now: () => clock }).check()).resolves.toBe("failed");
    await expect(keepAlive!.check()).resolves.toBe("waiting");
    expect(good.redeemed).toEqual([]);
    fail = false;
    clock += 61 * 60 * 1000;
    await expect(keepAlive!.check()).resolves.toBe("refreshed");
    expect(good.redeemed).toEqual(["rt-0"]);
  });

  it("a session that wakes up during a keep-alive refresh adopts its tokens", async () => {
    const idp = mockIdp({ delayMs: 20 });
    const session = api(idp);
    const [outcome, user] = await Promise.all([start(idp).check(), session.userData()]);
    expect(outcome).toBe("refreshed");
    expect(user).toMatchObject({ user_id: 100000001 });
    expect(idp.redeemed).toEqual(["rt-0"]);
  });

  it("survives a connect() that throws", async () => {
    keepAlive = startTokenKeepAlive({ maxIdleMs: 24 * HOUR, checkEveryMs: 10 * HOUR, connect: () => { throw new Error("no browser"); } });
    await expect(keepAlive.check()).resolves.toBe("failed");
    await expect(keepAlive.check()).resolves.toBe("waiting");
  });
});

describe("deploy patch: ALZA_TOKEN_KEEPALIVE_MS", () => {
  it("is off unless set to a positive number", () => {
    expect(parseCliConfig([], { ALZA_TRANSPORT: "http" }).http.tokenKeepAliveMs).toBeUndefined();
    expect(parseCliConfig([], { ALZA_TRANSPORT: "http", ALZA_TOKEN_KEEPALIVE_MS: "0" }).http.tokenKeepAliveMs).toBeUndefined();
    expect(parseCliConfig([], { ALZA_TRANSPORT: "http", ALZA_TOKEN_KEEPALIVE_MS: "soon" }).http.tokenKeepAliveMs).toBeUndefined();
    expect(parseCliConfig([], { ALZA_TRANSPORT: "http", ALZA_TOKEN_KEEPALIVE_MS: "86400000" }).http.tokenKeepAliveMs).toBe(86_400_000);
  });
});
