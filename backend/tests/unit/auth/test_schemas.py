"""Tests for authentication request and response schemas."""

import uuid

import pytest
from pydantic import ValidationError

from app.api.auth.profile_stats import ProfileStatsData
from app.api.auth.roles import UserRole
from app.api.auth.schemas import (
    PublicProfileView,
    RefreshTokenRequest,
    TrustedUserCreate,
    UserRead,
    UserRegister,
    UserUpdate,
)

VALID_PASSWORD = "correct-horse-battery-staple-v42"


@pytest.mark.parametrize("schema_cls", [UserRegister, UserUpdate])
def test_username_is_stripped_and_lowercased(schema_cls: type[UserRegister | UserUpdate]) -> None:
    """Username input should normalize before validation."""
    schema = schema_cls(email="test@example.com", password=VALID_PASSWORD, username="  Alice_123  ")

    assert schema.username == "alice_123"


@pytest.mark.parametrize("username", ["alice.smith", "alice-smith", "alice smith", "álîcé"])
def test_user_create_rejects_non_slug_usernames(username: str) -> None:
    """Usernames should stay URL-safe and ASCII-only."""
    with pytest.raises(ValidationError):
        UserRegister(email="test@example.com", password=VALID_PASSWORD, username=username)


@pytest.mark.parametrize("schema", [UserRegister, TrustedUserCreate, UserUpdate])
def test_reserved_usernames_are_rejected_after_normalization(
    schema: type[UserRegister | TrustedUserCreate | UserUpdate],
) -> None:
    """Every schema that sets a username checks the reserved list after normalization."""
    with pytest.raises(ValidationError, match="reserved username"):
        schema(email="test@example.com", password=VALID_PASSWORD, username="  Admin  ")


@pytest.mark.parametrize("field_name", ["organization_id", "organization"])
def test_user_create_rejects_removed_organization_fields(field_name: str) -> None:
    """The user creation schema rejects organization signup fields."""
    with pytest.raises(ValidationError, match=field_name):
        UserRegister(email="test@example.com", password=VALID_PASSWORD, username="alice", **{field_name: "removed"})


def test_user_update_rejects_removed_organization_id() -> None:
    """User updates cannot change organization membership."""
    with pytest.raises(ValidationError, match="organization_id"):
        # organization_id is deliberately absent from the schema; the test pins that
        # pydantic rejects it at runtime as an unknown field.
        UserUpdate(organization_id="1fa85f64-5717-4562-b3fc-2c963f66afa6")  # ty: ignore[unknown-argument]


type PublicUserSchema = type[UserRegister | UserUpdate]


@pytest.mark.parametrize("schema_cls", [UserRegister, UserUpdate])
@pytest.mark.parametrize("field_name", ["is_superuser", "is_active", "is_verified"])
def test_public_user_schemas_reject_privileged_fields(schema_cls: PublicUserSchema, field_name: str) -> None:
    """Public user payloads must not expose FastAPI-Users control fields."""
    payload = {
        "email": "test@example.com",
        "password": VALID_PASSWORD,
        "username": "public_user",
        field_name: True,
    }

    with pytest.raises(ValidationError, match=field_name):
        schema_cls.model_validate(payload)


@pytest.mark.parametrize("field_name", ["terms_accepted_version", "terms_accepted_at"])
def test_terms_acceptance_is_not_client_settable(field_name: str) -> None:
    """A user must not be able to PATCH themselves into having accepted the terms.

    Acceptance is the evidence behind the contributor licence grant, so it is recorded by
    the server at registration and nowhere else. Forging it through a profile update would
    manufacture exactly the proof the field exists to provide.
    """
    with pytest.raises(ValidationError, match=field_name):
        UserUpdate.model_validate({field_name: "2026-08-13T00:00:00Z" if field_name.endswith("at") else 99})


def test_terms_acceptance_is_readable_and_defaults_to_never_accepted() -> None:
    """Accounts predating acceptance tracking report null rather than a fabricated version."""
    user = UserRead(id=uuid.uuid4(), email="test@example.com", is_active=True, is_superuser=False, is_verified=False)

    assert user.terms_accepted_version is None
    assert user.terms_accepted_at is None


def test_refresh_token_request_rejects_unknown_fields() -> None:
    """Refresh-token requests should not silently accept extra client-controlled fields."""
    with pytest.raises(ValidationError, match="is_superuser"):
        RefreshTokenRequest.model_validate({"refresh_token": "token", "is_superuser": True})


@pytest.mark.parametrize("schema_cls", [UserRegister, UserUpdate])
def test_role_is_not_client_settable(schema_cls: PublicUserSchema) -> None:
    """No public user payload may set the contributor tier.

    Role is what gates research-file upload and the larger quota, so a user able to
    PATCH their own role could grant themselves both. fastapi-users' safe update path
    strips only a fixed set of privileged fields and would pass this one straight
    through, which is why role is absent from these schemas rather than filtered out
    of them.
    """
    payload = {
        "email": "test@example.com",
        "password": VALID_PASSWORD,
        "username": "public_user",
        "role": "lab",
    }

    with pytest.raises(ValidationError, match="role"):
        schema_cls.model_validate(payload)


def test_user_read_defaults_to_the_contributor_tier() -> None:
    """A user payload without an explicit role must not read as lab."""
    user = UserRead(id=uuid.uuid4(), email="test@example.com", is_active=True, is_superuser=False, is_verified=False)

    assert user.role == UserRole.CONTRIBUTOR


def test_public_profile_without_products_has_no_top_category() -> None:
    """No products means no category: null, never the literal string "None"."""
    view = PublicProfileView.from_profile_stats(username="alice", created_at=None, stats=ProfileStatsData())

    assert view.top_category is None


def test_public_profile_weight_keeps_whole_grams() -> None:
    """164 g reads as 0.164 kg, so a client can show "164 g" rather than a rounded 160."""
    view = PublicProfileView.from_profile_stats(
        username="alice", created_at=None, stats=ProfileStatsData(total_weight_g=164)
    )

    assert view.total_weight_kg == 0.164
