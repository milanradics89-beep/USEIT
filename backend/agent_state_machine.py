"""Deterministic, side-effect-free lifecycle contract for Agent Core V1.

This module validates task-state transitions only. It does not dispatch tools,
persist state, call an LLM, or perform external actions.
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum


class TaskState(StrEnum):
    CREATED = "created"
    CLARIFYING = "clarifying"
    PLANNED = "planned"
    AWAITING_USER_APPROVAL = "awaiting_user_approval"
    RUNNING = "running"
    VERIFYING = "verifying"
    COMPLETED = "completed"
    PAUSED = "paused"
    CANCELLED = "cancelled"
    FAILED = "failed"
    NEEDS_HUMAN = "needs_human"
    EXPIRED = "expired"


TERMINAL_STATES = frozenset({
    TaskState.COMPLETED,
    TaskState.CANCELLED,
    TaskState.FAILED,
    TaskState.EXPIRED,
})

_ALLOWED_TRANSITIONS: dict[TaskState, frozenset[TaskState]] = {
    TaskState.CREATED: frozenset({TaskState.CLARIFYING, TaskState.PLANNED, TaskState.CANCELLED, TaskState.EXPIRED}),
    TaskState.CLARIFYING: frozenset({TaskState.PLANNED, TaskState.NEEDS_HUMAN, TaskState.CANCELLED, TaskState.EXPIRED}),
    TaskState.PLANNED: frozenset({TaskState.AWAITING_USER_APPROVAL, TaskState.CLARIFYING, TaskState.CANCELLED, TaskState.EXPIRED}),
    TaskState.AWAITING_USER_APPROVAL: frozenset({TaskState.RUNNING, TaskState.PLANNED, TaskState.PAUSED, TaskState.CANCELLED, TaskState.EXPIRED}),
    TaskState.RUNNING: frozenset({TaskState.VERIFYING, TaskState.PAUSED, TaskState.NEEDS_HUMAN, TaskState.FAILED, TaskState.CANCELLED, TaskState.EXPIRED}),
    TaskState.VERIFYING: frozenset({TaskState.COMPLETED, TaskState.PLANNED, TaskState.RUNNING, TaskState.NEEDS_HUMAN, TaskState.FAILED, TaskState.CANCELLED, TaskState.EXPIRED}),
    TaskState.PAUSED: frozenset({TaskState.PLANNED, TaskState.AWAITING_USER_APPROVAL, TaskState.RUNNING, TaskState.CANCELLED, TaskState.EXPIRED}),
    TaskState.NEEDS_HUMAN: frozenset({TaskState.CLARIFYING, TaskState.PLANNED, TaskState.CANCELLED, TaskState.EXPIRED}),
    TaskState.COMPLETED: frozenset(),
    TaskState.CANCELLED: frozenset(),
    TaskState.FAILED: frozenset(),
    TaskState.EXPIRED: frozenset(),
}


class InvalidTransition(ValueError):
    """Raised when a requested lifecycle transition is not permitted."""


@dataclass(frozen=True, slots=True)
class Transition:
    source: TaskState
    target: TaskState
    user_approved: bool = False


def validate_transition(transition: Transition) -> TaskState:
    """Return target state when valid; fail closed otherwise."""
    if transition.target not in _ALLOWED_TRANSITIONS[transition.source]:
        raise InvalidTransition(
            f"Transition {transition.source.value} -> {transition.target.value} is not allowed."
        )
    approval_gated_sources = {TaskState.AWAITING_USER_APPROVAL, TaskState.PAUSED}
    if transition.target == TaskState.RUNNING and transition.source in approval_gated_sources:
        if not transition.user_approved:
            raise InvalidTransition("Explicit user approval is required before running or resuming.")
    elif transition.user_approved:
        raise InvalidTransition("Approval flag is only valid for approval-gated execution or resumption.")
    return transition.target


def can_transition(source: TaskState, target: TaskState, *, user_approved: bool = False) -> bool:
    """Boolean convenience wrapper around the canonical transition validator."""
    try:
        validate_transition(Transition(source, target, user_approved))
    except InvalidTransition:
        return False
    return True
