"""Reusable value objects and enums for core application settings."""

from enum import StrEnum

from pydantic import BaseModel, Field

from app.core.constants import DAY, HOUR, MINUTE

DEFAULT_BOOTSTRAP_SUPERUSER_EMAIL = "your-email@example.com"
DEFAULT_CORS_ORIGIN_REGEX = r"https?://(localhost|127\.0\.0\.1|192\.168\.\d+\.\d+)(:\d+)?"


class CacheNamespace(StrEnum):
    """Cache namespace identifiers for different application areas."""

    REFERENCE_DATA = "reference-data"
    STATS = "stats"
    PROFILE_STATS = "profile-stats"
    EXTERNAL_DATA = "external-data"


class CacheSettings(BaseModel):
    """Centralized cache configuration for the application."""

    prefix: str = "fastapi-cache"
    ttls: dict[CacheNamespace, int] = Field(
        default_factory=lambda: {
            CacheNamespace.REFERENCE_DATA: DAY,
            CacheNamespace.STATS: 12 * HOUR,
            # Short: other viewers may see a profile this far behind its owner's edits.
            CacheNamespace.PROFILE_STATS: 5 * MINUTE,
            # iFixit's API terms allow caching a response for at most 24 hours.
            CacheNamespace.EXTERNAL_DATA: 12 * HOUR,
        }
    )


class StorageBackend(StrEnum):
    """Available file storage backends."""

    FILESYSTEM = "filesystem"
    S3 = "s3"


class Environment(StrEnum):
    """Application execution environment."""

    DEV = "dev"
    STAGING = "staging"
    PROD = "prod"
    TESTING = "testing"
