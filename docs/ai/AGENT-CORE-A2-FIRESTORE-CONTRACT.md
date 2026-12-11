# Agent Core A2 — Firestore Task Repository Contract (Proposal)

**Status:** implementation contract proposal; not approved for production  
**Date:** 2026-12-11  
**Parent design:** `docs/ai/AGENT-CORE-V1.md`  
**Scope:** define a reviewable persistence boundary for Agent Core tasks before enabling durable execution.

## Guardrails

- This document does not provision Firestore, enable APIs, change IAM, create TTL policies, deploy, or authorize staging/production.
- No image bytes, secrets, raw authorization tokens, or unrestricted prompt transcripts are stored in task documents.
- Production persistence must fail closed if Firestore is unavailable. It must not fall back to process memory, local SQLite, or Redis.
- Every read/write must be scoped to an authenticated owner or an explicitly authorized service actor. Owner identity and RBAC claims must be validated by the API, not trusted from request payloads.
- State transitions remain validated by `backend/agent_state_machine.py`; persistence must not bypass approval gates.
- This is a proposed contract. Retention, export/delete behavior, billing caps, location, and lease parameters remain owner/product decisions.

## Proposed logical collections

### `agent_tasks_v1/{task_id}`

Minimal task header:
- `schema_version` (integer, required)
- `owner_id` (opaque authenticated subject, required)
- `state` (enum from the deterministic state machine, required)
- `goal` (bounded user-authored text, required)
- `intent` (existing USEIT intent enum, required)
- `source_analysis_id` (reference only; no image payload)
- `created_at`, `updated_at` (server timestamps, required)
- `expires_at` (server timestamp; required only after retention policy is approved)
- `active_plan_id` (nullable reference)
- `version` (monotonic integer for optimistic concurrency)
- `cancel_requested` (boolean, default false)
- `budget_units_reserved`, `budget_units_consumed` (non-negative integers; monetary budget is a separate unresolved control)

Avoid embedding growing step histories or full conversation transcripts in the task document.

### `agent_plans_v1/{plan_id}`

- `schema_version`, `task_id`, `owner_id`
- `status` (draft, awaiting_approval, approved, superseded, completed)
- `steps` (bounded typed step descriptors; never arbitrary code, shell, SQL, URL, or import instructions)
- `acceptance_criteria` (bounded structured criteria)
- `evidence_refs` (IDs/paths to validated, owner-scoped evidence only)
- `estimated_units`, `created_at`, `updated_at`
- `approved_at`, `approved_by` (nullable, server-recorded; required before dispatch)

Plan size and step-count limits must be set in backend policy, not chosen freely by model output.

### `agent_steps_v1/{step_id}`

- `schema_version`, `task_id`, `plan_id`, `owner_id`
- `ordinal`, `tool_id`, `tool_version` (registry identifiers)
- `status` (queued, claimed, running, succeeded, failed, needs_reconciliation, cancelled)
- `input_ref` (validated structured reference; avoid duplicating sensitive data)
- `idempotency_key` (unique within task/tool scope)
- `attempt_count`, `max_attempts`
- `claim_owner`, `lease_expires_at` (nullable execution lease)
- `output_ref` (nullable structured result reference)
- `error_category` (safe enum; no raw provider response or secret-bearing trace)
- `created_at`, `updated_at`, `started_at`, `finished_at`

A timed-out external operation must move to reconciliation when its outcome is unknown. Never blindly replay a potentially side-effecting operation.

### `agent_events_v1/{event_id}`

Append-only, owner-scoped audit event:
- `schema_version`, `task_id`, `owner_id`
- `actor_type` (user, system, approved_tool)
- `event_type` (allowlisted enum)
- `from_state`, `to_state` (nullable where not a state transition)
- `safe_metadata` (bounded, allowlisted fields only)
- `created_at`

Events must not contain image data, secrets, access tokens, unrestricted prompts, or raw provider payloads. Client-supplied actor/time fields are ignored.

## Transaction and concurrency contract

1. Task state/version updates use a transaction or compare-and-set; stale versions fail without overwriting newer state.
2. Approval and transition to execution are persisted atomically. The executor rechecks persisted approval, current state, owner, cancellation, budget and plan version before claiming work.
3. Step claim is atomic and includes a lease expiry. A worker may reclaim only an expired lease and must first check idempotency/reconciliation state.
4. Completion writes the typed result reference and step status atomically; task advancement must not rely on an in-memory queue as source of truth.
5. Budget reservation is atomic and cannot be bypassed by concurrent tasks. Unit budgets do not replace provider-dollar limits or project-level cost controls.
6. Retry only classified transient errors with bounded attempts/backoff. Unknown outcomes become `needs_reconciliation`.
7. Firestore transaction contention, unavailable service, invalid schema, authorization failure, and quota exhaustion fail closed with typed errors.

## Security and privacy checks required before implementation

- Enforce owner scope in repository methods and API authorization; test cross-owner reads/writes.
- Define service-account least privilege and verify production IAM separately.
- Decide retention, TTL, user delete/export, legal hold and audit event retention before setting `expires_at` or TTL.
- Decide Firestore database/location and document size/indexing strategy before provisioning.
- Redact logs and telemetry; verify no image bytes or secret-bearing data enters documents, events, crash logs or traces.
- Add schema validation, version migration strategy, idempotency collision tests, concurrent claim tests, lease-expiry recovery, restart recovery, cancellation races and budget reservation tests.
- Validate emulator tests separately from real-cloud IAM, TTL, quota, latency and cost acceptance.

## Decisions required before A2 production implementation

| Decision | Required owner/product input | Safe default until decided |
|---|---|---|
| User identity and ownership | Which authenticated subject is canonical; account deletion behavior | Persistence feature disabled |
| Retention and deletion/export | Task, plan, step and event retention; user-requested deletion/export | Do not create TTL or persist production tasks |
| Firestore location/database | Approved data residency and cost choice | No provisioning |
| Lease/recovery policy | Worker model, max lease, heartbeat, reclaim and reconciliation | No executor dispatch |
| Monetary budget | Per task/user limits, reservation and provider spend ceiling | Paid agent execution disabled |
| Approval UX | Whole-plan vs per-step approval; reapproval on plan changes | Require explicit approval of exact immutable plan |
| Evidence storage | Whether any non-image derived scene facts persist and for how long | Store references only; no image content |
| Indexing/quotas | Expected task volume and required queries | No production schema rollout |

## Acceptance criteria for a future implementation PR

- Repository contract is typed and independent of FastAPI route handlers.
- Unit tests prove owner isolation, schema/version rejection, transition/approval enforcement, optimistic concurrency and idempotency.
- Firestore emulator integration tests prove transaction behavior, concurrent claims, lease expiry and restart recovery.
- Production mode cannot silently fall back to SQLite, Redis or in-memory state.
- TTL and retention tests are present only after policy is approved.
- Cost/budget enforcement is atomic and separate from AI unit accounting.
- CodeRabbit, Codex, security gates, full CI, and release-register review pass on the exact candidate SHA.
- Staging remains blocked until cloud owner checks and release-register acceptance are complete.
