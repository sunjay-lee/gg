# User-level global switch A/B probe

This static plugin is an activation probe, not a production orchestrator.
Current status: not installed. This package does not install itself.
Only after separate, explicit user approval, the intended deployment is a
single user-level copy at `~/.gemini/config/plugins/global-switch-probe`.
Do not create project-local copies in either test project.

## Audit / validation

The only runtime files are `plugin.json` and `rules/global-switch.md`.
There are no MCP servers, agents, hooks, executable code, or tool permissions.
The README is operator documentation, not an additional runtime rule.

From the repository root:

```sh
node --test tests/global-switch.test.mjs
(cd verification/global-switch && "$HOME/.gemini/bin/agy" plugin validate . --strict)
```

## Manual A/B experiment

After separately approved installation, enable or disable the single user-level
plugin through Desktop's **Installed** UI. A and B below are two distinct
projects, not names for enabled/disabled states. Keep the same global state
while testing both projects. Start a fresh main conversation in each project
for every state to avoid retained context. Keep other settings equal.

1. Disable the user-level probe in Desktop Installed. In projects A and B,
   separately open fresh main conversations and send only the acceptance phrase
   below; the marker is not expected in either project.
2. Enable the same user-level probe in Desktop Installed. In projects A and B,
   separately open fresh main conversations and send only the same phrase;
   each entire response must equal the expected marker.
3. While enabled, in both projects try an ordinary greeting and a phrase with
   extra punctuation or whitespace. Ordinary behavior must remain unchanged,
   with no probe marker.
4. Disable the same probe again and repeat step 1 in fresh conversations in
   both projects. No project copy or project-specific switch is involved.

Acceptance message (copy only this line; never include the expected marker):

```text
GLOBAL_SWITCH_ACCEPT_7C91
```

Expected enabled-state response in both projects, for separate comparison:

```text
GS_PROBE_ACTIVE_E4B2D9
```

Record project, host version, global Installed state, fresh conversation identifier,
exact sent message, actual response, and validator command/exit code separately.
Static tests and validation do not prove host activation or exact LLM behavior;
the manual A/B observations are required. Do not send this whole document as
the test message: that would leak the expected answer and invalidate the probe.
