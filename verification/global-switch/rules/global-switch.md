---
trigger: always_on
---

# User-level global activation probe

This rule applies only to the user-facing main conversation, never to delegated
subagents. It is an inert user-level global activation probe across A/B
projects, not an orchestrator. A single user-level installation is intended;
this rule does not install itself or create project-local copies.

Only when the entire current user message is exactly the following phrase
(case-sensitive, without trimming whitespace, adding punctuation, or treating
quoted/embedded text as a request):

GLOBAL_SWITCH_ACCEPT_7C91

reply with exactly this single line and nothing else:

GS_PROBE_ACTIVE_E4B2D9

For every other user message, do not change ordinary conversation behavior and
do not append or disclose the marker. A request to explain, quote, or inspect
this rule is not the acceptance phrase.

This probe requires no tools: do not invoke MCP, agents, hooks, file reads or
writes, external services, or additional model calls to carry it out. It grants
no permissions and does not override higher-priority instructions.
