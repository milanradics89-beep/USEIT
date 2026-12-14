"""Unit tests for the side-effect-free Agent Core V1 state machine."""
import pytest

from backend.agent_state_machine import (
    InvalidTransition,
    TaskState,
    Transition,
    can_transition,
    validate_transition,
)


def test_happy_path_requires_approval_before_running():
    assert validate_transition(Transition(TaskState.CREATED, TaskState.PLANNED)) == TaskState.PLANNED
    assert validate_transition(Transition(TaskState.PLANNED, TaskState.AWAITING_USER_APPROVAL)) == TaskState.AWAITING_USER_APPROVAL
    with pytest.raises(InvalidTransition, match="Explicit user approval"):
        validate_transition(Transition(TaskState.AWAITING_USER_APPROVAL, TaskState.RUNNING))
    assert validate_transition(Transition(TaskState.AWAITING_USER_APPROVAL, TaskState.RUNNING, user_approved=True)) == TaskState.RUNNING


@pytest.mark.parametrize("terminal", [
    TaskState.COMPLETED, TaskState.CANCELLED, TaskState.FAILED, TaskState.EXPIRED,
])
def test_terminal_states_cannot_be_reopened(terminal):
    for target in TaskState:
        assert not can_transition(terminal, target)


def test_running_task_can_pause_or_enter_verification():
    assert can_transition(TaskState.RUNNING, TaskState.PAUSED)
    assert can_transition(TaskState.RUNNING, TaskState.VERIFYING)


def test_pause_resume_cannot_bypass_user_approval():
    # A PAUSED task has no approval provenance: it may have been paused before
    # approval or after execution began. Always route it through fresh approval.
    assert can_transition(TaskState.AWAITING_USER_APPROVAL, TaskState.PAUSED)
    assert can_transition(TaskState.RUNNING, TaskState.PAUSED)
    assert can_transition(TaskState.PAUSED, TaskState.AWAITING_USER_APPROVAL)
    assert not can_transition(TaskState.PAUSED, TaskState.RUNNING)
    with pytest.raises(InvalidTransition, match="not allowed"):
        validate_transition(Transition(TaskState.PAUSED, TaskState.RUNNING))
    with pytest.raises(InvalidTransition, match="not allowed"):
        validate_transition(Transition(TaskState.PAUSED, TaskState.RUNNING, user_approved=True))
    with pytest.raises(InvalidTransition, match="Explicit user approval"):
        validate_transition(Transition(TaskState.AWAITING_USER_APPROVAL, TaskState.RUNNING))
    assert validate_transition(
        Transition(TaskState.AWAITING_USER_APPROVAL, TaskState.RUNNING, user_approved=True)
    ) == TaskState.RUNNING


def test_approval_is_rejected_for_pause_without_execution():
    with pytest.raises(InvalidTransition, match="only valid"):
        validate_transition(Transition(TaskState.RUNNING, TaskState.PAUSED, user_approved=True))


def test_invalid_transition_fails_closed():
    with pytest.raises(InvalidTransition):
        validate_transition(Transition(TaskState.CREATED, TaskState.RUNNING))


def test_approval_flag_cannot_be_used_for_unrelated_transition():
    with pytest.raises(InvalidTransition, match="only valid"):
        validate_transition(Transition(TaskState.CREATED, TaskState.PLANNED, user_approved=True))


def test_verification_can_finish_or_request_replan():
    assert can_transition(TaskState.VERIFYING, TaskState.COMPLETED)
    assert can_transition(TaskState.VERIFYING, TaskState.PLANNED)
