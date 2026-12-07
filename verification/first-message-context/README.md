# Offline first-message context probe

Run from the repository root:

```sh
node --test tests/first-message-context.test.mjs
```

`app.html` is the standalone, dependency-free MCP Apps HTML resource body
(`text/html;profile=mcp-app`), suitable for a `resources/read` text entry at
`ui://offline-verification/first-message-context`. No production registration
or server is added. Use empty CSP connection/resource domain lists when serving.
Opening the HTML alone has no host and leaves controls disabled.

Protocol reference checked: official stable
https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx
(2026-01-26), Communication Protocol, Host Capabilities, lifecycle, and
`ui/update-model-context`. Initialize uses `appInfo`, `appCapabilities` and
`protocolVersion`; updates use `content: [{type:"text", text:...}]`.
Antigravity's installed host documentation
(`~/.gemini/antigravity/builtin/skills/mcp-app-development/SKILL.md:150-158`)
additionally requires advertised `hostCapabilities.updateModelContext`.
The app gates submissions on that raw capability; global surfaces without it
remain disabled. No additional capability schema is assumed. A host can reject
the request. The host docs say each update replaces pending context and empty
content clears it; this probe always submits a nonempty text block.
The only automatic request is the initialization handshake, never a context
update, tool call or chat message.

Tests execute the actual HTML script in independent VM view contexts, with
minimal DOM/parent transport doubles. Each view creates a random public marker.
These markers are diagnostic data, never credentials or authority.
The fixture sends simulated user turns in reverse view order and inspects
outbound updates and host response handling, including stale responses.

Limitations: this is not a browser, real host, MCP server, or model integration
test. It cannot establish first-message attachment, per-conversation isolation,
host context replacement/deduplication semantics, or model use of context.
Simulated turns are local fixture records only. No workspace reads by the app,
server secrets, preset changes, authentication, model calls, packages or installs.
UI uses native controls without custom styling.
