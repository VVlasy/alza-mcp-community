# `deploy` branch

This branch builds `ghcr.io/vvlasy/alza-mcp-community` for the k3s deployment
(namespace `alza-mcp`, behind the mcp-gate auth sidecar). It is upstream
[lukabudik/alza-mcp-community](https://github.com/lukabudik/alza-mcp-community)
plus a few deploy patches. `main` is unused.

## Based on

Upstream **v0.6.1**. Upstream rewrote its history after v0.3.1 (`49ac6e5` became
`c08a6fb`, same tree); the ours-merge `40b86c5` connects the two, so new upstream
releases merge normally:

```sh
git remote add upstream https://github.com/lukabudik/alza-mcp-community
git fetch upstream --tags
git checkout -b merge-vX.Y.Z origin/deploy
git merge vX.Y.Z
```

Open the PR against `deploy`. The "Container image" workflow runs typecheck, tests,
build and a Chromium smoke test on the PR; on push to `deploy` it publishes
`sha-<short>` and `deploy`.

## Deploy patches (on top of upstream)

| Patch | Why | Test |
|---|---|---|
| `ALZA_PDF_MODE=text`: `order_document` returns extracted PDF text (`pdfText`, `pdfPages`) instead of base64 | A chat model cannot use a base64 PDF | `test/deploy-pdf-text.test.ts` |
| Identity requests (OAuth discovery, token POST) retry through the browser on a Cloudflare 403 | The image has no curl_cffi sidecar (`ALZA_CF_TRANSPORT=0`), so upstream's OAuth path is plain fetch only | `test/deploy-identity-browser.test.ts` |
| Sessions sharing `ALZA_TOKEN_FILE` adopt newer stored tokens before refreshing | Every HTTP session loads the store at start; after one session refreshes, the others hold a spent refresh token | `test/deploy-shared-token-store.test.ts` |
| A failed token refresh is logged (`mobile-api: token refresh rejected` with the HTTP status, the OAuth `error` and the hours the token sat unused) and the sign-in-again tool error carries the same reason; a successful one logs `mobile-api: access token refreshed`. Tokens appear only as 8-character fingerprints | Upstream returns `false` without a trace, so a dead refresh token and a bot-wall 403 look the same | `test/deploy-token-keepalive.test.ts` |
| Refreshes of one token store run one at a time across every instance in the process | Two sessions (or a session and the keep-alive) refreshing at once would both redeem the same one-time refresh token | `test/deploy-token-keepalive.test.ts` |
| `ALZA_TOKEN_KEEPALIVE_MS`: in HTTP mode with the token file, redeem the stored refresh token once the store has not been written for that long (checked every 15 min; a temporary failure is retried after 1 h, an `invalid_grant` is not retried until a new sign-in) | Tokens are refreshed only when an account tool is called. On 2026-12-20 the refresh failed after 5.8 unused days and an interactive sign-in was needed | `test/deploy-token-keepalive.test.ts` |
| Playwright `~1.66.1` (upstream pins `~1.59.1`) | Matches the `mcr.microsoft.com/playwright:v1.66.1-noble` base image and the Xvfb sidecar. Upstream's pin is about a Windows postinstall bug; the image builds from the lockfile on Linux | smoke step in `image.yml` |
| `Dockerfile`, `.dockerignore`, `.github/workflows/image.yml` | Cluster image | |

Playwright rule: the npm `playwright` version, the Dockerfile base image and the
Xvfb sidecar image in the Deployment move together.

## Environment (ConfigMap `alza-mcp-config`)

Upstream v0.4+ ships HTTP mode, the tool allowlist and token write-back under its
own names, which replaced the old patch variables:

| Old (patch) | Now (upstream) |
|---|---|
| `MCP_TRANSPORT=http` | `ALZA_TRANSPORT=http` |
| `MCP_HTTP_ADDR=127.0.0.1:8000` | `ALZA_HTTP_HOST=127.0.0.1`, `ALZA_HTTP_PORT=8000` |
| `MCP_SESSION_IDLE_MS` | `ALZA_HTTP_SESSION_IDLE_MS` |
| `ALZA_TOOLS` | `ALZA_TOOLS_ALLOW` |
| `ALZA_PERSIST_TOKENS=true` | `ALZA_HTTP_ENABLE_ACCOUNT=1`, `ALZA_HTTP_ALLOW_TOKEN_FILE=1`, `ALZA_PERSIST_SIGNIN=1` |
| (none) | `ALZA_HTTP_ALLOWED_HOSTS=127.0.0.1,localhost,alza-mcp.vvlasy.cz` (mcp-gate rewrites `Host` to the upstream address) |

New with the keep-alive patch: `ALZA_TOKEN_KEEPALIVE_MS=86400000` (24 h). It limits how
long the refresh token sits unused; it does not extend Alza's own limit on the age of the
original sign-in (see `docs/live-evidence/task6-a14-a18-disposable-2026-09-23.md`), so an
interactive sign-in is still needed from time to time.

Unchanged: `ALZA_PDF_MODE`, `ALZA_TOKEN_FILE=/data/tokens.json`, `ALZA_CF_TRANSPORT=0`,
`ALZA_HEADLESS=false` (Xvfb on `DISPLAY=:99`), `ALZA_IDLE_TTL_MS`, `ALZA_BASE_URL`,
`HOME=/tmp`, `PLAYWRIGHT_BROWSERS_PATH=/ms-playwright`.
