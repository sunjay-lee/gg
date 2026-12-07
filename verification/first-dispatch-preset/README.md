# Deferred first-dispatch preset — offline verification only

No installation, production integration, host handshake, or verified real host
accessor is provided. Constructor dependencies are trusted server code, not tool
arguments. **Precondition:** the caller has an independent trustworthy way to
identify the confirmation target. It supplies the server-known exact pinned,
canonical allowlisted root and server-received exact host UUID. This prototype
cannot establish that provenance. Never infer either from user text, roots,
history, read-project, or “last active”. If that independent target/accessor is
unavailable, do not offer confirmation or integrate this module.

`confirm({expectedRevision, reviewedBindings})` means explicit approval of the
entire exact reviewed role-binding snapshot. Revision starts at zero when absent.
Store the reviewed values, not a template reference: subsequent template/library
edits have no effect. SQLite serializes compare-and-set updates; identical retries
at the original revision are idempotent. A changed snapshot requires the current
revision and becomes pending. No shared preset library is read or mutated.

`dispatch()` accepts no client proof. For a known intent it calls the injected
trusted verifier before the resolver, requires a positive exact root/UUID/revision
match, then rechecks the saved snapshot under a write transaction. Failure throws,
never falls back to project defaults. The verifier must independently verify the
supplied scope and reviewed snapshot; a parser for external client stamps/claims
does not qualify. Unknown scopes may resolve normally: other conversations and
projects are not blocked.

Activation is atomic **only within this prototype SQLite state**. It is not
atomic with external `presetStore` or dispatch. Resolver failure leaves active
state; a retry verifies again and resolves again. Exactly-once external dispatch
is not claimed. `beforeCommit` is a synchronous offline fault-injection hook;
resolver/verifier callbacks are trusted, and this API is not an authorization
boundary. The database filename/directory must be server-controlled. Pinned
filesystem identity and protection against directory replacement are caller
responsibilities. No dependencies added; role IDs/tiers reuse production constants;
the non-exported preset binding validator's rules are mirrored locally.

Focused check: `node --test tests/first-dispatch-preset.test.mjs`.

## Bounded acceptance support (observation only)

`acceptance.mjs` exports `acceptanceObserver`. It imports no intent/configuration
code and creates/applies no settings. Its only output fields are `kind`,
`tags: {manual, firstTurn}` (24-hex keyed tags or null), and `expectedProject`
(boolean: independently verified first-turn project equals the single pinned
canonical synthetic project). False on a manual event means not yet verified,
not a project mismatch. No raw identifiers, paths, stamps, credentials, prompts,
file contents, errors, or dynamic metadata names are emitted.

Ready-to-run **offline fixture replay**, using an already existing canonical
synthetic project and a private newline-delimited JSON fixture:

```
node verification/first-dispatch-preset/acceptance.mjs \
  --offline-replay "$SYNTHETIC_PROJECT" conversationId < "$PRIVATE_FIXTURE"
node --test tests/first-dispatch-preset-acceptance.test.mjs
```

Each fixture row has `kind` (`manual-open`, `explicit-click`, or
`verified-first-turn`) and `lane` (local harness label A/B, never an authority).
Manual rows supply `_meta` with the explicitly selected exact metadata field.
First-turn replay rows supply `evidence` with `uuid`, `canonicalProject`, and
`firstActualTurn: true`. **Replay trusts these fixture fields; it verifies no
signature and must never be exposed as a live verification endpoint.** It is for
testing correlation/output, not importing client assertions as authorization.
Exit status 1 signals invalid setup/input without printing its contents.

For the existing packaged single-pane first-message test, add an in-memory
observer to that test harness, not another pane or a separate user exercise:

1. Pin the one independently selected canonical allowlisted synthetic project.
   Explicitly select the exact `_meta` UUID field being tested; do not scan or
   guess a UUID from arbitrary metadata. Observe the existing empty-conversation
   manual tool open as `manual-open`, then its existing user action as
   `explicit-click`, using the **server-received manual tool call `_meta`**.
   A local A/B lane must be assigned by the test harness independently of the
   candidate metadata. Do not use candidate UUIDs to choose the comparison lane.
2. At that same exercise's first actual turn, inject `verifyFirstTurn(evidence)`
   backed by the already independently verified SessionStart/PreInvocation
   context or successful signed-history authorization. Return
   `{uuid, canonicalProject, firstActualTurn: true}` only after its existing
   authenticity, freshness, replay, and exact scope checks succeed. Envelope
   parsing or an external client's `verified` flag is not an adapter.
   An authenticated SessionStart event alone is not evidence of an actual turn.
3. Record `verified-first-turn` on the same harness lane. A comparison is
   supported only when both tags are non-null, equal, and `expectedProject` is
   true. Missing fields are unavailable, never a match. Wrong UUIDs visibly
   differ; wrong/noncanonical project yields false. A click expires after 60
   seconds by default and is consumed once; reopening replaces it. Repeat A/B
   interleaved within the packaged test if it already supports that sequence.
   Never compare tags across observer/process restarts: a fresh private random
   HMAC key and empty observations are generated every time.

The real-host adapter and packaged harness wiring are deliberately left to the
owner; no host accessor or actual delivery has been verified here. This support
does **not authenticate intent or implement the production path**. It must not
create, confirm, activate, or dispatch an intent on the strength of equality.
The existing `verification/pane-context/diagnostics.mjs:makeObserver` is suitable
for broad field discovery, not this acceptance gate: it emits diagnostic names
and multiple guessed candidate fields. This narrower observer instead requires
one explicit field, a fresh session-local HMAC key, and an independent verifier.
State is capped at 16 harness lanes; CLI replay is capped at 256 events and 16 KiB
per input line. Raw evidence stays in the private harness/input, not output.

## Ready staged server adapter — not deployed

```
node verification/first-dispatch-preset/stage.mjs \
  "$EXPERIMENTAL_TEAM_HISTORY_PACKAGE" --project "$SYNTHETIC_PROJECT"
node --test tests/first-dispatch-preset-stage.test.mjs
```

The package argument is read-only. The explicit existing synthetic project must
be an exact canonical Git root. An optional final argument selects the exact
manual `_meta` field (default `conversationId`); there is no field discovery.
The command returns a fresh stage descriptor `{root, home, dest, evidence}`.
It stages a fresh experimentalTeamHistory install with temporary HOME/config,
fresh signing state, and a no-model executable which exits 97. Only source code
is copied from the supplied package, not its private config, hooks, or secrets.
All instrumentation anchors are checked before stage creation or edits; unsafe
symlink/special-file source trees are rejected. No Desktop launch or installed
file change is performed.

This stage adds **server-only** instrumentation to the existing single pane:

- manual `team_history` menu open → `manual-open`;
- every `team_preset_begin` attempt before its original implementation, including
  a refused attempt → `explicit-click`;
- first successful signed router dispatch per UUID in this server process →
  `verified-first-turn`, only **after** `router.dispatch` returns and the existing
  receipt conversion succeeds. Parsed stamps, forged/replayed calls, menu
  welcomes and failed dispatches do not emit this event.

There is exactly one scoped in-process observer/key per staged server. A
server-only callback receives scope from that post-verification branch; it is
not a client-callable verifier. The synthetic project is the stage's sole
allowlisted project. No SessionStart-only event is labeled as an actual turn.
“First” means first successful signed dispatch observed since this process
started, not independently proven historical first-ever conversation turn.
Restart intentionally resets this observation and its equality key.

The existing receipt and HTML are unchanged: no second pane, extra metadata,
diagnostic tool, or client-visible evidence is added. Scrubbed rows go only to
the stage-owned 0600 `evidence.jsonl` **outside the package**, under the 0700
stage root. The file retains at most 256 rows; tracked first-turn UUIDs are
bounded at 256, after which new first-turn evidence is unavailable. The single
pane is one harness lane: an intervening click replaces an earlier click.
When interleaving A/B, compare emitted tags explicitly; lane/order is not
identity evidence. Missing/stale click evidence is null. On server restart the
file is replaced on the next observation, not appended across keys. Do not run
two servers against the same stage/evidence file. A diagnostic write failure is
silently unavailable and must never be treated as successful collection.

Use the **existing stage exchange** for the packaged first-message exercise:
review this descriptor before any separately authorized swap, retain the
previous stage descriptor and original package, stop the previous server before
exchanging the selected stage, and check the selected package, temporary HOME,
unchanged HTML, and sole synthetic allowlist. Open the existing pane, attempt its
existing preset-edit click in the empty conversation (refusal is expected),
then use that same exercise's first authorized history turn. Inspect only the
scrubbed evidence file. Do not add another user exercise, invoke Codex, or launch
Desktop until authorized. This repository does not supply an exchange command;
the owner must use their existing mechanism rather than installing this copy
over a real plugin.

Revert/check: stop the staged server, exchange back to the retained original
stage/package using that same mechanism, confirm the selected package/HOME are
the originals and the stage evidence stops changing, and retain evidence only
for the acceptance review. Delete only the reviewed exact disposable stage root
after its processes stop. The original installation is never a rollback target
for this script because it was never changed. The installer's receipt remains
unchanged and describes the fresh pre-instrumentation install; it is **not**
attestation of these modified staged sources or a deployable release receipt.

This observes existing calls; it neither authenticates deferred intent nor
creates/applies any deferred-intent configuration. Original preset controls
retain their original behavior and authorization. Correlation, a click, or a
catalog/template selection must **never** be reported as a preset having been
applied. Actual Desktop delivery and real-host accessor acceptance remain
unverified until the owner authorizes the staged exercise.
