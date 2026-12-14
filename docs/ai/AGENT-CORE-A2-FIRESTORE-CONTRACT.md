# Agent Core A2 — Firestore Task Repository Contract (Proposal)

**Status:** implementation contract proposal; not approved for production  
**Date:** 2026-12-14 (review remediation)  
**Parent design:** `docs/ai/AGENT-CORE-V1.md` remains a proposal in PR #408 and is not yet authoritative on `main`.  
**State authority:** `backend/agent_state_machine.py` is now on `main` via PR #409 squash merge `c5b5b2ded0dc0cea7fdac5537c6b7919237dc9fb`; use its exact enum and transition semantics.  
**Scope:** define a reviewable persistence boundary for Agent Core tasks before enabling durable execution.

## Authority and release status

- This document is a proposal, not runtime behavior, an approved schema, or production authority. PR #408 (V1 architecture) remains a separate proposal. PR #409 (A1 state machine) is merged; `backend/agent_state_machine.py` on `main` is the canonical state/transition implementation.
- Before implementation, import and reuse the exact state enum and transition validator from `backend/agent_state_machine.py`. Do not duplicate or silently diverge from the canonical state machine.
- This document does not provision Firestore, enable APIs, change IAM, create TTL policies, deploy, or authorize staging/production.
- No image bytes, secrets, raw authorization tokens, or unrestricted prompt transcripts are stored in task documents.
- Production persistence must fail closed if Firestore is unavailable. It must not fall back to process memory, local SQLite, or Redis.
- Every read/write must be scoped to an authenticated owner or an explicitly authorized service actor. Owner identity and RBAC claims must be validated by the API, not trusted from request payloads.
- All implementation decisions below are acceptance requirements or unresolved gates; none means A2 persistence or dispatch is currently enabled.

## Proposed logical collections

### `agent_tasks_v1/{task_id}`

Minimal task header:
- `schema_version` (integer, required)
- `owner_id` (opaque authenticated subject, required)
- `state` (enum from the reviewed canonical state machine, required)
- `goal` (bounded user-authored text, required)
- `intent` (existing USEIT intent enum, required)
- `source_analysis_id` (reference only; no image payload)
- `created_at`, `updated_at` (server timestamps, required)
- `expires_at` (server timestamp; required before persistence is enabled)
- `active_plan_id` (nullable reference)
- `version` (monotonic integer for optimistic concurrency)
- `cancel_requested` (boolean, default false)
- `budget_reservation_id`, `budget_units_reserved`, `budget_units_consumed` (non-negative; reservation is server-owned)

Avoid embedding growing step histories or full conversation transcripts in the task document.

### `agent_plans_v1/{plan_id}`

- `schema_version`, `task_id`, `owner_id`
- `revision` (monotonic immutable revision identifier)
- `content_digest` (server-computed digest of the canonicalized approved plan, including ordered steps, tool IDs/versions, arguments or input refs, and acceptance criteria)
- `status` (draft, awaiting_approval, approved, superseded, completed)
- `steps` (bounded typed step descriptors; never arbitrary code, shell, SQL, URL, or import instructions)
- `acceptance_criteria` (bounded structured criteria)
- `evidence_refs` (IDs/paths to validated, owner-scoped evidence only)
- `estimated_units`, `created_at`, `updated_at`
- `approved_at`, `approved_by`, `approved_revision`, `approved_digest` (nullable, server-recorded; required before dispatch)

Approved plan revisions are immutable. Any edit, replan, tool-version change, or change to step inputs/criteria creates a new revision and invalidates the prior approval. Before claim and immediately before dispatch, the backend recomputes/validates the digest and requires exact equality with the approved revision and digest. Approval cannot be transferred to a different plan revision.

Plan size and step-count limits must be set in backend policy, not chosen freely by model output.

### `agent_steps_v1/{step_id}`

- `schema_version`, `task_id`, `plan_id`, `owner_id`
- `plan_revision`, `plan_digest` (must match the approved immutable plan)
- `ordinal`, `tool_id`, `tool_version` (registry identifiers)
- `status` (queued, claimed, dispatch_admitted, running, succeeded, failed, needs_reconciliation, cancelled)
- `input_ref` (validated structured reference; avoid duplicating sensitive data)
- `idempotency_key` (unique within task/tool scope)
- `attempt_count`, `max_attempts`
- `claim_owner`, `claim_generation` (monotonic fencing token), `lease_expires_at` (nullable execution lease)
- `output_ref` (nullable structured result reference)
- `error_category` (safe enum; no raw provider response or secret-bearing trace)
- `created_at`, `updated_at`, `started_at`, `finished_at`

A timed-out external operation must move to reconciliation when its outcome is unknown. Never blindly replay a potentially side-effecting operation.

### `agent_budget_reservations_v1/{reservation_id}`

- `owner_id`, `task_id`, `window_start`, `window_end`, `policy_version`
- `units_reserved`, `units_consumed`, `units_released` (non-negative server-controlled counters)
- `status` (reserved, partially_consumed, settled, released, expired)
- `created_at`, `updated_at`

**Required scope:** aggregate reservation per authenticated owner and configured time window across that owner's concurrent tasks, not merely a per-task counter. A transaction must atomically check the owner/window limit and create or increase the reservation before any paid work is dispatched. All concurrent tasks share the same reservation ledger. Exact window, limits, and monetary provider-spend ceiling remain owner/product decisions and block paid execution until approved. AI units do not guarantee or replace a dollar-denominated provider/project cap.

### `agent_events_v1/{event_id}`

Append-only, owner-scoped audit event:
- `schema_version`, `task_id`, `owner_id`
- `actor_type` (user, system, approved_tool)
- `event_type` (allowlisted enum)
- `from_state`, `to_state` (nullable where not a state transition)
- `safe_metadata` (bounded, allowlisted fields only)
- `created_at`

Events must not contain image data, secrets, access tokens, unrestricted prompts, or raw provider payloads. Client-supplied actor/time fields are ignored.

## Transaction, concurrency and execution contract

1. Task state/version updates use a transaction or compare-and-set; stale versions fail without overwriting newer state.
2. Approval and transition to execution are persisted atomically with the exact plan revision/digest. The executor rechecks persisted approval, current state, owner, cancellation, budget and plan version before claiming work.
3. Before every tool dispatch, re-evaluate current owner identity, task ownership, action/tool authorization, policy and any required user approval. A prior approval or lease is not a permanent authorization grant.
4. Step claim is atomic and includes lease expiry plus a monotonically increasing `claim_generation`. Every heartbeat, result write and completion must condition on the current generation and claim owner. A stale worker's writes are rejected even if it wakes after lease expiry/reclaim.
5. Completion writes the typed result reference, step status and corresponding audit event atomically; task advancement must not rely on an in-memory queue as source of truth. If a single transaction cannot safely cover the records, use an explicit outbox/repair protocol with detectable partial state, not silent event loss.
6. Budget reservation is atomic across all tasks for the same owner/window and cannot be bypassed by concurrent tasks. Unit budgets do not replace provider-dollar limits or project-level cost controls.
7. Retry only classified transient errors with bounded attempts/backoff. Unknown external side-effect outcomes become `needs_reconciliation`; check provider/tool idempotency and reconcile before retry. Never blindly replay a possibly completed side effect.
8. Cancellation is a durable request. Before dispatch, worker must atomically check task cancellation and claim generation. Once an external side effect has crossed its dispatch boundary, cancellation cannot claim to undo it; record the outcome and enter reconciliation/compensation where supported. Define and test the exact dispatch boundary per tool.
9. Task expiry is enforced synchronously by repository/API/worker checks on every read, claim, approval and dispatch. Firestore TTL is asynchronous cleanup only and must never be treated as authorization to use an expired record.
10. Firestore transaction contention, unavailable service, invalid schema, authorization failure, expired task, stale fencing token, budget exhaustion and quota exhaustion fail closed with typed errors.

## Security and privacy checks required before implementation

- Enforce owner scope in repository methods and API authorization; test cross-owner reads/writes and cross-owner budget reservation attempts.
- Define service-account least privilege and verify production IAM separately.
- Define retention and deletion/export for tasks, plans, steps, reservations and events, including cascade/repair semantics, legal hold and audit retention. Deletion must not leave linked user content or budget reservations orphaned; immutable audit retention needs an explicitly approved lawful basis.
- Consent and legal basis for persisting user-authored goals, derived scene facts, plans, tool inputs/outputs and audit metadata are blocking owner/privacy decisions. Do not assume consent, lawful basis or retention from this proposal.
- Decide retention, TTL and user delete/export behavior before creating `expires_at` or TTL. TTL only removes eligible records asynchronously; application-level expiry checks remain mandatory.
- Decide Firestore database/location and document size/indexing strategy before provisioning.
- Redact logs and telemetry; verify no image bytes or secret-bearing data enters documents, events, crash logs or traces.
- Add schema validation, version migration strategy, idempotency collision tests, concurrent claim and budget tests, lease-fencing tests, expiry tests, restart recovery, cancellation/dispatch races, ambiguous side-effect reconciliation and atomic state/event tests.
- Validate emulator tests separately from real-cloud IAM, TTL, quota, latency and cost acceptance.

## Decisions required before A2 production implementation

| Decision | Required owner/product input | Safe default until decided |
|---|---|---|
| State authority | Approved canonical state machine and transition source on main | Persistence and executor disabled |
| User identity and ownership | Which authenticated subject is canonical; account deletion behavior | Persistence feature disabled |
| Retention and deletion/export | Task, plan, step, reservation and event retention; user-requested deletion/export | Do not create TTL or persist production tasks |
| Consent/legal basis | Approved basis and user-facing disclosure for persisted user content | Do not persist production user content |
| Firestore location/database | Approved data residency and cost choice | No provisioning |
| Lease/fencing/recovery | Worker model, heartbeat, lease duration, claim generation, reclaim and reconciliation | No executor dispatch |
| Shared budget policy | Owner/window, unit limits, monetary caps, reservation/release semantics | Paid agent execution disabled |
| Approval UX | Whole-plan vs per-step approval; reapproval on plan changes | Require explicit approval of exact immutable plan |
| Evidence storage | Whether any non-image derived scene facts persist and for how long | Store references only; no image content |
| Cancellation semantics | Per-tool dispatch boundary and compensation/reconciliation support | No external side effects |
| Indexing/quotas | Expected task volume and required queries | No production schema rollout |

## Acceptance criteria for a future implementation PR

- Repository contract is typed and independent of FastAPI route handlers.
- Unit tests prove owner isolation, schema/version rejection, transition/approval enforcement, immutable plan approval/digest validation, optimistic concurrency and idempotency.
- Firestore emulator integration tests prove transaction behavior, concurrent owner-window budget reservations, fenced claims, expiry enforcement, cancellation/dispatch races and restart recovery.
- Ambiguous external outcomes enter reconciliation and cannot be blindly replayed.
- State transitions and audit events are atomic or covered by an explicit tested outbox/repair protocol.
- Production mode cannot silently fall back to SQLite, Redis or in-memory state.
- Application-level expiry is tested independently of TTL cleanup.
- Retention, delete/export and consent/legal basis are approved and tested before production persistence.
- Monetary spend enforcement is atomic and separate from AI unit accounting.
- CodeRabbit, Codex, security gates, full CI, and release-register review pass on the exact candidate SHA.
- Staging remains blocked until cloud owner checks and release-register acceptance are complete.


## Codex follow-up remediation — exact-head review addendum (2026-12-14)

This addendum responds to the latest exact-head Codex findings on PR #411. It is still a proposal and does not approve implementation or production enablement.

### Dispatch confirmation
- A stored whole-plan approval is not sufficient for an external or irreversible action. Immediately before each such dispatch, require fresh, explicit confirmation bound to the exact action identifier, immutable plan revision/digest, validated action payload digest, owner and a short-lived confirmation nonce.
- Confirmation is single-use, server-validated, expires, and cannot be reused after a plan revision, input/evidence version, tool version or payload changes. Missing, stale, mismatched or revoked confirmation fails closed.
- This requirement must remain consistent with `docs/PHASE-14-ACTION-LAYER.md`; no side-effecting action may bypass its execution-time confirmation gate.

### Cancellation and dispatch admission serialization
- A cancellation request and dispatch admission must compete through one durable transactional state transition, not a check followed by an unprotected external call.
- Define a per-step dispatch-admission record with a monotonic generation, exact plan/action digest, claim fencing token and outcome state. The transaction that admits dispatch atomically checks cancellation and moves the step to `dispatch_admitted`; a cancellation transaction that wins first prevents admission. If admission wins first, cancellation reports that the operation crossed the defined boundary and cannot promise prevention or rollback.
- The adapter must receive the stable dispatch/idempotency key. For ambiguous outcomes, transition to `needs_reconciliation` and prohibit replay until the adapter/provider outcome is reconciled. This record serializes admission, but cannot atomically cancel an external system after the call has begun; document that limitation per adapter and test both race outcomes.
- Do not claim exactly-once external side effects unless the adapter/provider itself supports and verifies idempotency. Otherwise guarantee durable at-most-one admission plus reconciliation, not fictional exactly-once execution.

### Stable audit-event identity
- Every state transition and its audit event are committed atomically, as already required above.
- The event ID must be deterministic and unique for the logical transition, for example derived from task ID, step ID (when applicable), transition version/generation and event type. Store a transition idempotency key and use create/conditional-write semantics so a retry after an uncertain commit cannot append a duplicate event.
- A duplicate key with matching canonical event content is an idempotent success; the same key with conflicting content is a hard integrity error and fails closed. Retain the append-only and privacy restrictions.

### Approved-plan digest and mutable inputs
- The approved canonical plan digest must bind all dispatch-affecting inputs, not merely a mutable reference identifier. Every referenced input/evidence object must be owner-scoped, immutable and versioned, and the digest must include its immutable version plus content digest; otherwise include the canonical bounded content itself where permitted.
- Tool/adapter version, structured arguments, ordered steps, acceptance criteria, evidence/input versions and action payload digests are part of the approval binding. Any mutation or unavailable version proof requires a new plan revision and approval.
- At claim and dispatch, resolve only the exact immutable versions, verify their content digests and owner scope, then recompute the canonical digest. Fail closed if a referenced version was changed, deleted, inaccessible or cannot be verified. Do not persist image bytes as part of this contract.

### Remaining gates
- These requirements need a reviewed implementation design, race/concurrency tests, adapter-specific idempotency and reconciliation contracts, and exact-head CI before any A2 implementation is accepted.
- State authority, identity, consent/legal basis, retention/delete/export, Firestore location, monetary budget, dispatch semantics and tool authorization remain unresolved owner/product decisions. Persistence and side-effecting execution stay disabled until they are explicitly approved.
