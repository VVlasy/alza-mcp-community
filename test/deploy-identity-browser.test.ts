// Deploy patch: without the curl_cffi sidecar, a Cloudflare 403 from the identity
// server is retried from inside a browser page on the identity origin.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MobileApi, type BrowserPageHost } from "../src/infra/mobile-api.js";

process.env.ALZA_TOKEN_FILE = "none";

const fakeJwt = (exp: number) =>
  `h.${Buffer.from(JSON.stringify({ exp })).toString("base64url")}.s`;

/** Records the in-page navigations and fetches; the in-page fetch returns `reply`. */
function fakeBrowser(reply: { status: number; text: string }) {
  const gotos: string[] = [];
  const inPage: Array<{ url: string; method: string; headers: Record<string, string>; body: string | null }> = [];
  const page = {
    goto: async (u: string) => { gotos.push(u); },
    waitForTimeout: async () => undefined,
    evaluate: async (_fn: unknown, arg?: { url: string; method: string; headers: Record<string, string>; body: string | null }) => {
      if (!arg) return "{\"issuer\":\"x\"}"; // document.body.innerText after the challenge
      inPage.push(arg);
      return reply;
    },
  };
  const browser: BrowserPageHost = { withPage: async (fn) => fn(page as never) };
  return { browser, gotos, inPage };
}

let plainCalls: Array<{ url: string; method: string }> = [];
let savedProxy: string | undefined;

beforeEach(() => {
  plainCalls = [];
  savedProxy = process.env.ALZA_PROXY_URL;
  delete process.env.ALZA_PROXY_URL;
  // Every plain fetch hits the bot wall.
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    plainCalls.push({ url: String(input), method: init?.method ?? "GET" });
    return new Response("<html>var getData</html>", { status: 403 });
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  if (savedProxy === undefined) delete process.env.ALZA_PROXY_URL; else process.env.ALZA_PROXY_URL = savedProxy;
});

describe("deploy patch: identity requests retry through the browser on a Cloudflare 403", () => {
  it("exchanges the code through the browser after the plain POST is challenged", async () => {
    const token = fakeJwt(Math.floor(Date.now() / 1000) + 3600);
    const { browser, gotos, inPage } = fakeBrowser({ status: 200, text: JSON.stringify({ access_token: token, refresh_token: "r1", expires_in: 3600 }) });
    const api = new MobileApi({ baseUrl: "https://www.alza.cz", browser, loadTokenFile: false });
    const start = await api.startOAuth();
    await expect(api.exchangeOAuthCode("code-1", start.state)).resolves.toMatchObject({ authenticated: true });
    expect(api.isAuthenticated).toBe(true);

    const tokenPost = inPage.find((r) => r.method === "POST");
    expect(tokenPost?.url).toMatch(/^https:\/\/identity\.alza\.cz\/.*token/);
    expect(tokenPost?.body).toContain("code=code-1");
    // Browser-owned headers are dropped; the rest are passed on.
    expect(Object.keys(tokenPost!.headers).map((k) => k.toLowerCase())).not.toContain("user-agent");
    expect(tokenPost!.headers["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(gotos.every((u) => u.startsWith("https://identity.alza.cz/"))).toBe(true);
    expect(plainCalls.some((c) => c.method === "POST")).toBe(true);
  });

  it("without a browser the 403 is returned as before", async () => {
    const api = new MobileApi({ baseUrl: "https://www.alza.cz", loadTokenFile: false });
    const start = await api.startOAuth();
    await expect(api.exchangeOAuthCode("code-1", start.state)).rejects.toThrow(/403/);
  });
});
