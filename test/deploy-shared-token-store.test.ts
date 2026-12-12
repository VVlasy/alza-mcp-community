// Deploy patch: HTTP sessions that share one token store adopt tokens another
// session already refreshed instead of redeeming a spent refresh token.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileApi, type HttpFetch } from "../src/infra/mobile-api.js";

function jwt(name: string, expSecondsFromNow: number): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none" })}.${enc({ sub: name, exp: Math.floor(Date.now() / 1000) + expSecondsFromNow })}.sig`;
}
const json = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });

/** IdP with one-time refresh tokens (rt-0 -> rt-1 -> ...); a reused one gets 400. */
function mockIdp() {
  let validRefresh = "rt-0";
  let validAccess = "";
  let n = 0;
  const redeemed: string[] = [];
  const httpFetch: HttpFetch = async (url, init) => {
    if (url.includes("openid-configuration")) return json(200, { token_endpoint: "https://identity.test/connect/token" });
    if (url === "https://identity.test/connect/token") {
      const rt = new URLSearchParams(String(init.body)).get("refresh_token")!;
      redeemed.push(rt);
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

beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "alza-shared-tokens-"));
  file = path.join(dir, "tokens.json");
  savedTokenFile = process.env.ALZA_TOKEN_FILE;
  process.env.ALZA_TOKEN_FILE = file;
  writeFileSync(file, JSON.stringify({ access_token: jwt("at-0", -60), refresh_token: "rt-0", visitor_id: "v-1" }), { mode: 0o600 });
  vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("unexpected plain fetch in test"));
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
  if (savedTokenFile === undefined) delete process.env.ALZA_TOKEN_FILE; else process.env.ALZA_TOKEN_FILE = savedTokenFile;
});

describe("deploy patch: shared token store across HTTP sessions", () => {
  it("a second session adopts the tokens the first one refreshed instead of spending rt-0 again", async () => {
    const idp = mockIdp();
    // Both sessions start from the same store (expired access token, rt-0).
    const a = new MobileApi({ baseUrl: "https://alza.test", httpFetch: idp.httpFetch });
    const b = new MobileApi({ baseUrl: "https://alza.test", httpFetch: idp.httpFetch });

    await expect(a.userData()).resolves.toMatchObject({ user_id: 100000001 });
    expect(JSON.parse(readFileSync(file, "utf8")).refresh_token).toBe("rt-1");

    await expect(b.userData()).resolves.toMatchObject({ user_id: 100000001 });
    expect(idp.redeemed).toEqual(["rt-0"]);
  });

  it("redeems the adopted refresh token when the stored access token has expired too", async () => {
    const idp = mockIdp();
    const a = new MobileApi({ baseUrl: "https://alza.test", httpFetch: idp.httpFetch });
    const b = new MobileApi({ baseUrl: "https://alza.test", httpFetch: idp.httpFetch });
    await a.userData();
    // Make the stored access token stale while keeping rt-1.
    const store = JSON.parse(readFileSync(file, "utf8"));
    writeFileSync(file, JSON.stringify({ ...store, access_token: jwt("at-1", -60) }), { mode: 0o600 });

    await expect(b.userData()).resolves.toMatchObject({ user_id: 100000001 });
    expect(idp.redeemed).toEqual(["rt-0", "rt-1"]);
  });

  it("does nothing for tokens that were not loaded from the store", async () => {
    const idp = mockIdp();
    const api = new MobileApi({ baseUrl: "https://alza.test", httpFetch: idp.httpFetch, loadTokenFile: false });
    await expect(api.refreshAccessToken()).resolves.toBe(false);
    expect(idp.redeemed).toEqual([]);
  });
});
