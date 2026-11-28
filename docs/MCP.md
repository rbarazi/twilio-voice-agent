# MCP server and MCP App

The Twilio server exposes itself to other agents over the Model Context
Protocol, so Claude, ChatGPT, Agentify or any MCP client can place calls and
read what was said. It includes an MCP App: an interactive call monitor that
MCP Apps hosts render inline.

It follows the stable MCP Apps specification, **2026-01-26**
(SEP-1865, extension `io.modelcontextprotocol/ui`), over stateless Streamable
HTTP.

## What it provides

| Tool | For | Notes |
|---|---|---|
| `place_call` | model, view | Starts a call from a written brief. Linked to the call monitor. Returns immediately with the `callSid`. |
| `get_call` | model, view | Status, talk time and transcript. `wait_seconds` (up to 45) waits for the call to end. |
| `end_call` | model, view | Hangs up. |
| `list_calls` | model | Recent calls, newest first, without transcripts. |

Resource `ui://twilio-voice/call-monitor.html` (`text/html;profile=mcp-app`) is
the call monitor: live status, transcript and an End call button. It polls
`get_call` through the host and, when the call ends, adds the outcome to the
model's context (`ui/update-model-context`). Hosts without MCP Apps support
ignore it and get the same data as text and `structuredContent`.

The agent skill that teaches a model how to use these tools well is in
[`skills/twilio-voice-calls/`](../skills/twilio-voice-calls/SKILL.md).

## Enabling it

The endpoint can place real calls, so it is **off until you set a token**:

```bash
# .env
MCP_AUTH_TOKEN=<output of: openssl rand -hex 32>
MCP_DAILY_CALL_LIMIT=20   # optional; calls per 24 hours through MCP, 0 = no limit
```

The token must be at least 24 characters. Restart the server; the log shows
`MCP endpoint enabled at /twilio/mcp`.

The endpoint is `https://<PUBLIC_DOMAIN>/twilio/mcp`, which the existing
`/twilio/*` tunnel route already covers. `MCP_AUTH_TOKEN` is the one secret,
used three ways:

| Way in | For | How |
|---|---|---|
| **Sign-in (OAuth)** | Claude and ChatGPT connectors | Add the plain URL. The host sends you to an approval page, where you enter the token once. |
| **Header** | Claude Code, the Claude and OpenAI APIs, Agentify | `Authorization: Bearer <token>` |
| **URL** | A client that takes only a URL and cannot do OAuth | `/twilio/mcp/<token>`. This URL is a password. |

### How sign-in works

There is one owner and no accounts. A host discovers the authorization server
from the 401 (RFC 9728), registers itself (RFC 7591), and runs the
authorization-code flow with PKCE S256 as a public client. You approve it by
entering `MCP_AUTH_TOKEN`; the host then holds a one-hour access token and a
rotating refresh token, never your token itself.

Nothing is stored on the server: client ids, codes and tokens are signed with a
key derived from `MCP_AUTH_TOKEN`. So restarts do not disconnect anyone, and
**changing `MCP_AUTH_TOKEN` is how you revoke access** — it disconnects every
host at once. There is no per-host revocation.

One tunnel rule helps: hosts look for OAuth metadata under `/.well-known/` at
the root of the domain as well as under `/twilio/`. Route
`/.well-known/oauth-*` to the Twilio server (port 5050) alongside `/twilio/*`
so both locations answer. Without it, discovery relies on the host following
the 401's `resource_metadata` link and the `/twilio/.well-known/` fallback.

## Connecting clients

**Claude (claude.ai, desktop, mobile).** Settings → Connectors → Add custom
connector. URL: `https://<PUBLIC_DOMAIN>/twilio/mcp`. Leave the advanced OAuth
fields empty, then approve on the page that opens. Then upload the skill: zip
`skills/twilio-voice-calls` and add it under Settings → Capabilities → Skills.

**ChatGPT.** Enable developer mode, then add a connector (app) with the same
URL and OAuth authentication. The tools carry ChatGPT's `openai/*` hints
alongside the standard `_meta.ui.resourceUri`.

**Claude Code.**

```bash
claude mcp add --transport http twilio-voice https://<PUBLIC_DOMAIN>/twilio/mcp \
  --header "Authorization: Bearer <token>"
cp -r skills/twilio-voice-calls ~/.claude/skills/
```

**Agentify and other remote MCP hosts.** Use the header form on
`https://<PUBLIC_DOMAIN>/twilio/mcp` (HTTPS, port 443, no query string).

`PUBLIC_DOMAIN` must be the domain you give the host: tokens are bound to
`https://<PUBLIC_DOMAIN>/twilio/mcp` exactly.

## Checking it

```bash
npm run mcp:smoke   # offline: tools and UI metadata, the bundled view, a call
                    # replay, the OAuth flow, and the MCP SDK's own OAuth
                    # client connecting over HTTP
npm run mcp:view    # the call monitor in a minimal MCP Apps host, in a browser

curl -s https://<PUBLIC_DOMAIN>/twilio/mcp \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

Not covered by these: a real connection from Claude or ChatGPT, and a real
phone call. Both need the deployed server.

## How it fits together

- `server/routes/mcp.ts` — the `/twilio/mcp` route and its three ways in.
- `server/mcp/oauth.ts` — the single-owner OAuth server: discovery,
  registration, the approval page and tokens.
- `server/mcp/call-budget.ts` — the daily call limit.
- `server/mcp/server.ts` — tools and the UI resource.
- `server/mcp/app/` — the view (`call-app.ts`, `.html`, `.css`).
  `server/mcp/view.ts` bundles it with esbuild into one self-contained document
  on first request, because hosts block external scripts in `ui://` views. The
  view talks only to its host, so it declares no CSP domains or permissions.
  Its URI carries a fingerprint of its source, because hosts cache a view by
  URI; earlier URIs still resolve to the current view.
- `server/services/call-log.ts` — in-memory history of the last 100 calls, fed
  by the same events the management UI receives.
- `server/services/call-control.ts` — starting and ending calls, shared with
  the HTTP routes, plus a Twilio status refresh so unanswered calls resolve to
  `busy`, `no-answer` or `failed`.

## Limits

- **One owner.** Everyone who connects acts as you, with your number and your
  budget. Separate people with separate logins and limits is not built.
- **Revocation is all-or-nothing:** change `MCP_AUTH_TOKEN`.
- **One-time use of codes and refresh tokens is tracked in memory,** so it is
  not enforced across a restart within their lifetime (5 minutes for a code).
- **Approval lockout is per client address.** Ten wrong tokens in five minutes
  locks the approval page. Behind a tunnel every visitor shares one address, so
  someone guessing can lock you out for those five minutes.
- **History and the daily call count are in memory.** A restart forgets past
  calls, their transcripts, and how many calls were placed today.
- **The existing `/twilio/outbound-call` and `/twilio/end-call` routes are still
  unauthenticated**, as before; the management UI depends on them. Anyone who
  can reach the public domain can use those regardless of `MCP_AUTH_TOKEN`, and
  they are not subject to the daily limit.
- **Packages.** Built on `@modelcontextprotocol/sdk` 1.x and
  `@modelcontextprotocol/ext-apps` 1.x. The 2.x packages speak the same wire
  protocol but require zod 4, which the pinned `@openai/agents` does not
  support.
