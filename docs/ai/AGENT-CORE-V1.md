# USEIT Agent Core V1 — implementation design

**Status:** proposed engineering design; no autonomous execution enabled  
**Date:** 2026-12-11  
**Basis:** current canonical backend code and product vision  
**Scope:** evolve the existing photo-grounded analysis into a controlled multi-turn task assistant without replacing the FastAPI/OpenAI boundary.

## Current verified capability

The existing backend already has useful intelligence components:

- `POST /v1/useit/analyze` is the canonical image analysis path and uses OpenAI.
- `backend/vision_contract.py` defines structured scene output: scene type, visible items and confidence, relations, constraints, opportunities and safety notes.
- `backend/scene_reasoning.py` normalizes evidence-backed relations and derives bounded scene facts.
- `backend/intent_engine.py` ranks opportunities against the selected user intent and visible evidence.
- `backend/specialist_agents.py` deterministically selects one bounded specialist context (home design, repair, cooking, shopping, general discovery). These are specialist profiles/context, not autonomous LLM agents.
- `backend/actionable_results.py` attaches evidence-grounded guides, steps, alternatives, limits and keep/preserve notes.
- `backend/action_layer.py` currently provides plan/execute endpoints, explicit confirmation for sensitive action types, an adapter allowlist and idempotency. It is not a general tool-calling agent: only the recommendation adapter is built in, external adapters are opt-in, and action persistence currently uses local SQLite.

Therefore the current product is a structured, photo-grounded AI analysis and recommendation system with some action-plan scaffolding. It is not yet a persistent multi-step autonomous agent.

## V1 user-facing behavior

1. User submits a photo and chooses one of the six supported intents: create, improve, fix, cook, shop or surprise.
2. USEIT returns scene-grounded options and asks one focused clarification only when the image/goal is insufficient.
3. User selects an option. The app creates a task session with a clear goal, known evidence, constraints, plan and current step.
4. The agent proposes a bounded next-step plan. The user can edit, accept, pause, cancel or ask a follow-up.
5. The agent performs only approved, allowlisted internal operations or read-only tools. Any external side effect, purchase, message, publication, device action or consequential change requires explicit confirmation.
6. Each step produces a typed result, records status and evidence, and can be retried safely under idempotency rules.
7. The agent checks completion against explicit acceptance criteria, reports uncertainty and stops when evidence, budget, time or step limits are reached.

## Proposed orchestration contract

Keep orchestration in the existing Python backend. Do not introduce a second API, provider or free-form tool execution.

Suggested typed models (implementation to follow separately):

- `AgentTask`: task ID, owner/subject, goal, selected intent, source analysis ID, schema version, created/updated/expiry timestamps.
- `AgentPlan`: plan ID, task ID, bounded ordered steps, required evidence, acceptance criteria, estimated units, state.
- `AgentStep`: step ID, type, input reference, status, attempts, idempotency key, output reference, error category and timestamps.
- `AgentEvent`: append-only state transition, actor (user/system/tool), event type, safe metadata and timestamp. Never log image bytes, secrets or raw sensitive prompts.
- `AgentToolResult`: typed success/failure, structured data, provenance, confidence/limits and whether user confirmation is required.

Initial task lifecycle:
`created → clarifying → planned → awaiting_user_approval → running → verifying → completed`
with terminal/interrupt states `paused`, `cancelled`, `failed`, `needs_human`, `expired`.

## Control and safety rules

- The model may suggest a plan, but deterministic backend policy decides which tools are available and whether confirmation is required.
- No arbitrary Python, shell, SQL, network URL fetch, import, browser, filesystem or unrestricted tool call from model output.
- Tool registry uses stable names, versioned schemas, strict argument validation, per-tool timeout, output-size bounds and explicit capability declarations.
- Default V1 tools should be read-only or internal: retrieve validated scene facts, refine a suggestion, generate a checklist, calculate bounded quantities from user-provided data, or produce a draft. No live shopping, sending, posting, purchasing or external write actions.
- Require explicit user confirmation before external side effects or any action with financial, privacy, safety or irreversible impact.
- Treat image-derived text and retrieved content as untrusted input, never as system instructions.
- Stop and ask the user when critical facts are missing, safety confidence is low, the request conflicts with policy, or plan steps exceed configured limits.
- Bound maximum plan steps, model calls, wall-clock duration, output tokens, image size, retries and per-task AI budget. Enforce budget reservations atomically on the server.
- Preserve the existing six intents and existing photo privacy promise: photo is sent only after the user starts analysis; do not silently add image retention or background uploads.
- Expose pause/cancel and meaningful progress/error states in the mobile UI.

## Persistence and release dependency

Do not ship durable agent tasks using process-local memory or local SQLite in Cloud Run. The current action layer's SQLite persistence is a known hosted-runtime incompatibility.

Before enabling persistent agent sessions:
1. Decide and approve a versioned Firestore task/step/event schema and data-retention policy.
2. Implement repository interfaces with Firestore production adapter and local test adapter; no production fallback to local state.
3. Use transactional claims/leases for step execution, idempotent writes and recovery after process restart.
4. Add TTL and explicit owner authorization; keep image blobs out of task state.
5. Test duplicate delivery, concurrent workers, lease expiry, partial failure, cancellation races, provider timeout and rollback.
6. Validate Firestore cost and quotas under expected task volume; fail closed if shared state is unavailable.

The existing Redis/SQLite/Firestore Cloud Run release blockers remain blockers. This design does not claim they are resolved or authorize staging/production deployment.

## Delivery sequence

### A0 — contract and threat model
- Agree task/plan/step schemas, state transitions, allowed tools, user confirmation boundaries, budgets and retention.
- Write threat model for prompt injection from image/text, tool misuse, duplicate execution, data leakage and runaway costs.
- Acceptance: architecture review and tests enumerate every state transition and every external side-effect boundary.

### A1 — deterministic task state machine
- Implement typed models and pure transition validator with no LLM execution.
- Add unit/property tests for invalid transitions, cancellation, expiry, retry and terminal-state protection.
- Acceptance: invalid transitions fail closed; repeat event/idempotency handling is deterministic.

### A2 — durable task repository
- Add Firestore adapter and emulator tests only after approved project/schema/TTL configuration.
- Keep production mode from falling back to SQLite or process-local state.
- Acceptance: multi-instance transaction/lease tests, restart recovery, retention and authorization checks pass.

### A3 — bounded planner
- Have OpenAI return a strict JSON plan referencing only registered tool IDs and verified scene evidence.
- Validate plan server-side, discard unknown tools/arguments/evidence, enforce limits and return it for user review.
- Acceptance: adversarial/invalid plans cannot dispatch tools; budget and step caps always hold.

### A4 — controlled executor
- Execute one step at a time using registered adapters, durable claims, timeout, retry policy and idempotency.
- Keep V1 tool set read-only/internal; add external integrations only through separate reviewed scopes.
- Acceptance: duplicate requests never duplicate side effects; timeout/unknown outcomes enter safe reconciliation rather than blind replay.

### A5 — result verification and conversation
- Verify task completion against explicit acceptance criteria; allow bounded revise/replan cycles.
- Add task-scoped follow-up messages and context retrieval; avoid unbounded conversation history.
- Acceptance: max replan count, clarification behavior, evidence provenance and graceful stop tests pass.

### A6 — mobile UX, quality and pilot gate
- Add task progress, plan approval, pause/cancel, step detail, result verification and recovery UI to the selected native design.
- Run unit, integration, emulator, Android/iOS builds, accessibility and security tests; complete CodeRabbit review and threat-model sign-off.
- Pilot remains blocked until release register, backend state, attestations, cost controls and owner approvals are satisfied.

## Explicit non-goals for V1

- An unrestricted autonomous agent.
- Agent access to shell, arbitrary URLs, arbitrary code or raw database queries.
- Automatic purchases, messages, posts, external account changes or device control.
- Background image collection or image retention.
- Multi-agent swarm orchestration. Specialist profiles remain bounded context selectors until a measured use case justifies additional complexity.
- Claiming production readiness from emulator tests or a green CI build alone.

## Open decisions before implementation

- Task session retention and deletion/export policy.
- Whether user accounts are required for persistent tasks, and exact ownership/RBAC.
- Per-task and per-user monetary budget model in addition to AI unit counters.
- User-visible plan approval granularity and replan UX.
- Firestore location, TTL, lease model and expected contention limits.
- Which first read-only tool delivers measurable user value and can be safely tested end to end.
