# agent-team-binding-check

Installable synthetic plugin, not a production authorization boundary. No model
calls, project-file reads, transcript reads, stdin logging or native-operation
denials. Only `binding_check` is eager; its exact PreToolUse matcher overwrites
`stamp` (including a caller-supplied value).

## Private acceptance state

Before launching the host, create a fresh owner-only temporary directory under
the system temporary directory (use mode 0700 for the new directory), with `ledger/` (0700) and `config.json` (0600):

```json
{"key":"<fresh random 32-byte hex>","projects":[{"label":"A","path":"<temporary project A>"},{"label":"B","path":"<temporary project B>"}]}
```

Export `BINDING_CHECK_STATE` to that directory for **both** host-spawned processes.
No repository/global secret or fallback is used. Remove the whole private state
after acceptance. The hook uses the host's `workspacePaths`, requiring exactly
one canonical allowlisted directory. MCP verifies the signed registered A/B label
without roots/list, process cwd, or a cached "recent project". Missing state,
ambiguous/unregistered workspaces, bad signatures, future/expired stamps and
replay return `{"valid":false}`. Success returns `{"valid":true,"label":"A"}`
or label B, never stamp or path. Nonces expire after 15 seconds; an exclusive
ledger file provides cross-process single-use consumption.

## Commands and evidence boundary

```sh
node --test tests/global-binding.test.mjs
"$HOME/.gemini/bin/agy" plugin validate verification/global-binding --strict
node verification/global-binding/stage.mjs
# Use the printed plugin path, without installing:
"$HOME/.gemini/bin/agy" plugin validate "$PRINTED_PLUGIN_PATH" --strict
BINDING_CHECK_STATE=/private/temporary/state node verification/global-binding/cli.mjs hook
BINDING_CHECK_STATE=/private/temporary/state node verification/global-binding/cli.mjs mcp
```

`hook` consumes one official camelCase PreToolUse JSON input; `mcp` speaks
newline-delimited JSON-RPC over stdio. The focused test supplies synthetic fields:
it is **not evidence** that the real host supplied workspace metadata or applied
overwrite. Strict plugin validation likewise does not prove live hook dispatch,
environment inheritance, workspace metadata delivery or cross-project switching.
Actual host acceptance must separately establish those facts without model calls;
if unavailable, report them unverified, not successful.

HMAC proves possession of this temporary key, not provenance against a malicious
same-UID process. The experiment does not resist same-UID host compromise,
filesystem/key tampering, or a host that lies about workspace metadata. It never gates native
tools. It is not deployed and changes no global configuration.

`stage.mjs` creates only a fresh private temporary tree, two empty projects, random
state, and a plugin with absolute Node/script paths and explicit state configuration
for both hook and MCP. It never writes real global configuration. The exact matcher
`^mcp_agent-team-binding-check_binding_binding_check$` is a **candidate** derived
from the observed directory/server/tool naming rule (hyphens preserved), not proof
of real host invocation. Real A/B results must be compared against the actual
active project. Synthetic child-stdio tests establish transport and signature
behavior only, not host provenance or per-request workspace correctness.
