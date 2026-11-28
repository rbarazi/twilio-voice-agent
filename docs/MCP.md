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
```

The token must be at least 24 characters. Restart the server; the log shows
`MCP endpoint enabled at /twilio/mcp`.

The endpoint is `https://<PUBLIC_DOMAIN>/twilio/mcp`, which the existing
`/twilio/*` tunnel route already covers. Present the token either way:

- **Header** (preferred): `Authorization: Bearer <token>` on `/twilio/mcp`.
- **URL**: `/twilio/mcp/<token>`, for connector forms that only accept a URL.
  This URL is a password: anyone who has it can place calls. Rotate the token
  if it leaks.

## Connecting clients

**Claude (claude.ai, desktop, mobile).** Settings → Connectors → Add custom
connector. URL: `https://<PUBLIC_DOMAIN>/twilio/mcp/<token>`. Leave the OAuth
fields empty. Then upload the skill: zip `skills/twilio-voice-calls` and add it
under Settings → Capabilities → Skills.

**ChatGPT.** Enable developer mode, then add a connector (app) with the same
URL and authentication set to none. ChatGPT renders the call monitor from the
standard `_meta.ui.resourceUri`; the tool also carries the older
`openai/outputTemplate` key.

**Claude Code.**

```bash
claude mcp add --transport http twilio-voice https://<PUBLIC_DOMAIN>/twilio/mcp \
  --header "Authorization: Bearer <token>"
cp -r skills/twilio-voice-calls ~/.claude/skills/
```

**Agentify and other remote MCP hosts.** Use the header form on
`https://<PUBLIC_DOMAIN>/twilio/mcp` (HTTPS, port 443, no query string).

## Checking it

```bash
npm run mcp:smoke        # offline: tools, UI metadata, bundled view, call replay

curl -s https://<PUBLIC_DOMAIN>/twilio/mcp \
  -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

## How it fits together

- `server/routes/mcp.ts` — the `/twilio/mcp` route and token check.
- `server/mcp/server.ts` — tools and the UI resource.
- `server/mcp/app/` — the view (`call-app.ts`, `.html`, `.css`).
  `server/mcp/view.ts` bundles it with esbuild into one self-contained document
  on first request, because hosts block external scripts in `ui://` views. The
  view talks only to its host, so it declares no CSP domains or permissions.
- `server/services/call-log.ts` — in-memory history of the last 100 calls, fed
  by the same events the management UI receives.
- `server/services/call-control.ts` — starting and ending calls, shared with
  the HTTP routes, plus a Twilio status refresh so unanswered calls resolve to
  `busy`, `no-answer` or `failed`.

## Limits

- **One shared token, no per-user identity.** Fine for a personal deployment.
  Sharing the server with other people needs OAuth 2.1, which is not built.
- **History is in memory.** A restart forgets past calls and their transcripts.
- **The existing `/twilio/outbound-call` and `/twilio/end-call` routes are still
  unauthenticated**, as before; the management UI depends on them. Anyone who
  can reach the public domain can use those regardless of `MCP_AUTH_TOKEN`.
- **Packages.** Built on `@modelcontextprotocol/sdk` 1.x and
  `@modelcontextprotocol/ext-apps` 1.x. The 2.x packages speak the same wire
  protocol but require zod 4, which the pinned `@openai/agents` does not
  support.
