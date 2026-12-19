"""Build a reproducible, publishable dataset release directory from the live database.

Output layout (``--out``)::

    records.parquet          in-scope records, owner identity pseudonymised
    record_materials.parquet bill-of-materials rows for those records
    images.zip               image files under images/, content-addressed names
    manifest.csv             image file -> record id, checksum, dimensions
    reference/               frozen taxonomy, categories, materials, product types, units
    README.md LICENSE.txt CITATION.cff CONTRIBUTORS.md CHANGELOG.md croissant.json
    SHA256SUMS
    review/                  human-review extracts, including every excluded record and the
                             rule that excluded it; NOT part of the published archive

Tabular data is Parquet with declared column types, so a null mass is not an empty
string and an all-null column keeps its type between releases. Reference tables are
frozen into the release so records keep their meaning.

The verification pass at the end fails the build rather than warning.

Scope is decided by consent: a record is in scope when its owner accepted the contributor
terms. ``--owner`` narrows within that set, never past it, and every exclusion is counted,
logged and listed in ``review/excluded-records.csv``.

Run with: python -m scripts.build_dataset_release --out <dir>
Or, to see what a release would contain without writing one:
    python -m scripts.build_dataset_release --inventory
"""

from __future__ import annotations

import argparse
import asyncio
import contextlib
import csv
import hashlib
import hmac
import io
import json
import logging
import os
import re
import shutil
import statistics
import sys
import zipfile
from collections import Counter, defaultdict, deque
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime
from enum import Enum
from pathlib import Path, PurePosixPath
from typing import IO, TYPE_CHECKING, Any

import pyarrow as pa
import pyarrow.parquet as pq
from PIL import Image as PILImage
from PIL.ExifTags import IFD
from sqlalchemy import select

from app.api.auth.models import User
from app.api.auth.terms import MINIMUM_RELEASE_TERMS_VERSION
from app.api.common.models.enums import Unit
from app.api.data_collection.models.product import MaterialProductLink, Product
from app.api.file_storage.crud.support_paths import stored_file_path
from app.api.file_storage.models import Image, MediaParentType
from app.api.reference_data.models import (
    Category,
    CategoryMaterialLink,
    CategoryProductTypeLink,
    Material,
    ProductType,
    Taxonomy,
)
from app.core.database import async_session_context, close_async_engine
from app.core.env import get_secrets_dir
from app.core.images.constants import PRESERVED_EXIF_TAGS
from app.core.logging import setup_logging

if TYPE_CHECKING:
    from collections.abc import Iterable, Iterator, Mapping, Sequence

    from sqlalchemy.ext.asyncio import AsyncSession

setup_logging()
logger = logging.getLogger(__name__)

ASSETS_DIR = Path(__file__).parent / "assets"
REVIEW_DIR = "review"
CHECKSUM_FILE = "SHA256SUMS"
CSV_SUFFIX = ".csv"
PARQUET_SUFFIX = ".parquet"
PARQUET_MEDIA_TYPE = "application/vnd.apache.parquet"
# The unregistered name that mlcroissant and Hugging Face read Parquet by; croissant.json
# lists it after the registered one so both kinds of reader find a format they know.
PARQUET_LEGACY_MEDIA_TYPE = "application/x-parquet"

# Bumped when the shape of records.parquet / manifest.csv / reference/ changes.
SCHEMA_VERSION = "1"

_TIMESTAMP = pa.timestamp("us", tz="UTC")


def _column(name: str, type_: pa.DataType, description: str, *, nullable: bool = True) -> pa.Field:
    """Declare one release column.

    The description travels with the schema, so it reaches both croissant.json and the
    published codebook without being retyped anywhere. Write it for someone holding the
    Parquet file and nothing else.
    """
    return pa.field(name, type_, nullable=nullable, metadata={"description": description})


# Nullable numerics stay nullable so an absent mass reads as null, not zero.
RECORDS_SCHEMA = pa.schema(
    [
        _column(
            "id",
            pa.int64(),
            "Record identifier, unique within the release. It is the platform's database primary key, "
            "so it is stable across releases: a record has the same id in every release that includes it.",
            nullable=False,
        ),
        _column("parent_id", pa.int64(), "Record this one was taken out of; null for a whole product."),
        _column("amount_in_parent", pa.int64(), "How many of this component the parent holds; null if not counted."),
        _column(
            "owner_pseudonym",
            pa.string(),
            "Stable pseudonymous code for the contributing account. Salted hash, not reversible. "
            "Equal codes mean the same contributor across releases that share a salt fingerprint.",
            nullable=False,
        ),
        _column("name", pa.string(), "Contributor-given name of the product or component.", nullable=False),
        _column("description", pa.string(), "Free-text notes the contributor added."),
        _column("brand", pa.string(), "Brand as read off the product or its label; null if absent or unreadable."),
        _column("model", pa.string(), "Model or type number as read off the product; null if absent or unreadable."),
        _column("product_type_id", pa.int64(), "Row in reference/product_types.parquet; null if untyped."),
        _column("weight_g", pa.float64(), "Measured mass in grams."),
        _column("height_cm", pa.float64(), "Measured height in centimetres."),
        _column("width_cm", pa.float64(), "Measured width in centimetres."),
        _column("depth_cm", pa.float64(), "Measured depth in centimetres."),
        _column(
            "volume_cm3",
            pa.float64(),
            "Bounding-box volume in cubic centimetres, height x width x depth. Null unless all three "
            "are present. It is the box the product fits in, not the volume of material in it.",
        ),
        # Free-form JSONB on the platform side; no fixed key set to type.
        _column(
            "circularity_properties",
            pa.string(),
            "Circularity notes as a JSON object string, with optional recyclability, "
            "disassemblability and remanufacturability keys. Contributor judgement, not measurement.",
        ),
        _column("created_at", _TIMESTAMP, "When the record was first saved (UTC)."),
        _column("updated_at", _TIMESTAMP, "When the record was last changed (UTC)."),
    ]
)

RECORD_MATERIALS_SCHEMA = pa.schema(
    [
        _column("product_id", pa.int64(), "Record this material line belongs to (records.parquet id).", nullable=False),
        _column("material_id", pa.int64(), "Row in reference/materials.parquet.", nullable=False),
        _column("quantity", pa.float64(), "Amount of the material in the record, in unit.", nullable=False),
        _column("unit", pa.string(), "Unit name for quantity; see reference/units.parquet.", nullable=False),
    ]
)

TAXONOMIES_SCHEMA = pa.schema(
    [
        _column("id", pa.int64(), "Taxonomy identifier.", nullable=False),
        _column("name", pa.string(), "Name of the classification system.", nullable=False),
        _column("version", pa.string(), "Version of the source taxonomy, where it declares one."),
        _column("description", pa.string(), "What the taxonomy covers."),
        _column(
            "domains",
            pa.list_(pa.string()),
            "What the taxonomy classifies: materials, products, or other.",
            nullable=False,
        ),
        _column("source", pa.string(), "Citation or URL for the taxonomy."),
    ]
)

CATEGORIES_SCHEMA = pa.schema(
    [
        _column("id", pa.int64(), "Category identifier.", nullable=False),
        _column("name", pa.string(), "Category name as used by its taxonomy.", nullable=False),
        _column("description", pa.string(), "What the category covers."),
        _column("external_id", pa.string(), "Identifier the source taxonomy uses, where it has one."),
        _column("supercategory_id", pa.int64(), "Parent category; null at the top of the tree."),
        _column("taxonomy_id", pa.int64(), "Taxonomy this category belongs to.", nullable=False),
    ]
)

MATERIALS_SCHEMA = pa.schema(
    [
        _column("id", pa.int64(), "Material identifier.", nullable=False),
        _column("name", pa.string(), "Material name.", nullable=False),
        _column("description", pa.string(), "What the material entry covers."),
        _column("source", pa.string(), "Citation or URL for the material entry."),
        _column("density_kg_m3", pa.float64(), "Reference density in kg/m3, where known."),
        _column("is_crm", pa.bool_(), "Whether the material is an EU Critical Raw Material (CRM)."),
    ]
)

PRODUCT_TYPES_SCHEMA = pa.schema(
    [
        _column("id", pa.int64(), "Product type identifier.", nullable=False),
        _column("name", pa.string(), "Product type name.", nullable=False),
        _column("description", pa.string(), "What the product type covers."),
    ]
)

CATEGORY_MATERIAL_LINKS_SCHEMA = pa.schema(
    [
        _column("category_id", pa.int64(), "Row in reference/categories.parquet.", nullable=False),
        _column("material_id", pa.int64(), "Row in reference/materials.parquet.", nullable=False),
    ]
)

CATEGORY_PRODUCT_TYPE_LINKS_SCHEMA = pa.schema(
    [
        _column("category_id", pa.int64(), "Row in reference/categories.parquet.", nullable=False),
        _column("product_type_id", pa.int64(), "Row in reference/product_types.parquet.", nullable=False),
    ]
)

UNITS_SCHEMA = pa.schema(
    [
        _column("name", pa.string(), "Unit name, as it appears in record_materials.unit.", nullable=False),
        _column("symbol", pa.string(), "Symbol for the unit.", nullable=False),
    ]
)


@dataclass(frozen=True)
class ReleaseTable:
    """One tabular file in the archive: where it sits and what shape it has."""

    path: str
    schema: pa.Schema
    description: str


# The archive's tabular layout in one place, for croissant.json and the published codebook.
# NOTE: build() writes the two top-level files and export_reference_data() writes reference/;
# a new table has to be added in both places.
RELEASE_TABLES = (
    ReleaseTable("records.parquet", RECORDS_SCHEMA, "One row per documented product or component."),
    ReleaseTable(
        "record_materials.parquet",
        RECORD_MATERIALS_SCHEMA,
        "Material composition lines, one per record and material pair.",
    ),
    ReleaseTable("reference/taxonomies.parquet", TAXONOMIES_SCHEMA, "Classification systems the categories belong to."),
    ReleaseTable("reference/categories.parquet", CATEGORIES_SCHEMA, "Categories, nested through supercategory_id."),
    ReleaseTable("reference/materials.parquet", MATERIALS_SCHEMA, "Materials referenced by record_materials."),
    ReleaseTable(
        "reference/product_types.parquet", PRODUCT_TYPES_SCHEMA, "Product types referenced by records.product_type_id."
    ),
    ReleaseTable(
        "reference/category_material_links.parquet",
        CATEGORY_MATERIAL_LINKS_SCHEMA,
        "Which categories each material falls under.",
    ),
    ReleaseTable(
        "reference/category_product_type_links.parquet",
        CATEGORY_PRODUCT_TYPE_LINKS_SCHEMA,
        "Which categories each product type falls under.",
    ),
    ReleaseTable("reference/units.parquet", UNITS_SCHEMA, "Units used by record_materials.unit."),
)


def field_description(field: pa.Field) -> str:
    """Return the authored description carried on a release schema field."""
    return (field.metadata or {}).get(b"description", b"").decode()


# NOTE: manifest.csv, SHA256SUMS and review/ stay plain text: humans grep them.
MANIFEST_FILE = "manifest.csv"
# One archive instead of one file per photograph: a Zenodo record takes at most 100 files.
IMAGES_ARCHIVE = "images.zip"
# A fixed member timestamp, so the same images always give the same archive bytes.
_ZIP_EPOCH = (1980, 1, 1, 0, 0, 0)
# (column, Croissant type, description), in file order.
MANIFEST_FIELDS = (
    ("file", "sc:Text", "Image path inside images.zip."),
    ("record_id", "sc:Integer", "Record the image shows (records.parquet id)."),
    ("sha256", "sc:Text", "SHA-256 of the image file; also its file name."),
    ("width", "sc:Integer", "Width in pixels."),
    ("height", "sc:Integer", "Height in pixels."),
    ("bytes", "sc:Integer", "File size in bytes."),
    ("format", "sc:Text", "Image format as Pillow names it, for example JPEG or PNG."),
)
MANIFEST_HEADER = tuple(name for name, _, _ in MANIFEST_FIELDS)


### Release metadata ###
@dataclass(frozen=True)
class Creator:
    """A named dataset creator."""

    family_names: str
    given_names: str
    orcid: str

    @property
    def short(self) -> str:
        """Return the ``Family, G.`` form used in the attribution string."""
        return f"{self.family_names}, {self.given_names[:1]}."


# Stands in for a DOI not yet known; the deposit script refuses a build that still holds it.
PLACEHOLDER_DOI = "10.5281/zenodo.XXXXXXX"
# A bare DOI, as the release files cite it: no https://doi.org/ prefix.
DOI_PATTERN = re.compile(r"10\.\d{4,9}/\S+")

# Version DOI of software release v0.2.0, the last one to ship the pilot SQL dump.
PILOT_DUMP_RELEASE_DOI = "10.5281/zenodo.19703316"

BASE_KEYWORDS = ("circular economy", "computer vision", "life cycle assessment", "product teardown")
# Zenodo and Croissant keywords are for search, not a full list; the README carries all of them.
MAX_PRODUCT_TYPE_KEYWORDS = 10


def product_type_label(name: str, description: str | None) -> str:
    """Return the readable name of a product type.

    CPV-seeded types keep the code in the name and the label in the description
    (``scripts/seed/taxonomies/cpv.py``), so "CPV: 3023741" reads as its label instead.
    """
    if name.startswith("CPV:") and description:
        return description
    return name


def tally_product_classes(
    records: Iterable[Mapping[str, Any]], type_labels: Mapping[int, str]
) -> tuple[tuple[tuple[str, int], ...], int]:
    """Count base products per product type, most first, and the base products with no type.

    Components are left out: the product class of a release is what was taken apart, not
    the type of each part that came out of it.
    """
    counts: Counter[str] = Counter()
    untyped = 0
    for record in records:
        if record["parent_id"] is not None:
            continue
        if record["product_type_id"] is None:
            untyped += 1
        else:
            # A dangling id is left for verify() to report, not raised here.
            type_id = record["product_type_id"]
            counts[type_labels.get(type_id, f"product type {type_id}")] += 1
    return tuple(sorted(counts.items(), key=lambda item: (-item[1], item[0]))), untyped


@dataclass(frozen=True)
class ReleaseMetadata:
    """Everything the archive artefacts are rendered from."""

    # The title becomes permanent once the Zenodo record is published.
    title: str = "R9lab Teardown Dataset"
    version: str = "1.0"
    # The build date: datePublished in croissant.json, date-released in CITATION.cff.
    released: date = field(default_factory=lambda: datetime.now(tz=UTC).date())
    # The DOI reserved on the Zenodo draft, passed as --doi.
    doi: str = PLACEHOLDER_DOI
    # Names the salt generation, so two releases can be checked for linkability without the salt.
    pseudonym_salt_fingerprint: str = ""
    # The concept DOI resolves to the newest software release (same value as CITATION.cff).
    # Provenance links must name one frozen release, so the version DOI of the release the
    # data was exported from comes from --software-doi; the concept record lists them.
    software_concept_doi: str = "10.5281/zenodo.16637742"
    # Must equal the title in the repository's CITATION.cff (tests/test_project_identity.py).
    software_title: str = "R9lab: an open research platform for product disassembly data"
    software_version_doi: str = PLACEHOLDER_DOI
    affiliation: str = "Institute of Environmental Sciences (CML), Leiden University"
    licence_name: str = "CC BY 4.0"
    licence_spdx: str = "CC-BY-4.0"
    licence_url: str = "https://creativecommons.org/licenses/by/4.0/"
    homepage: str = "https://r9lab.io"
    repository: str = "https://github.com/CMLPlatform/r9lab"
    # (product type, base products) pairs for the records in scope, most products first.
    # The build fills this from the data; the description, keywords and README scope
    # derive from it, so no release can claim a product class it does not hold.
    product_classes: tuple[tuple[str, int], ...] = ()
    untyped_products: int = 0
    # Editorial, not derived from any database flag. Other contributors are credited
    # collectively and appear only as pseudonymous codes.
    named_lab_contributors: tuple[str, ...] = ("Oskar Imiolek",)
    creators: tuple[Creator, ...] = (
        Creator("Van Lierde", "Simon", "https://orcid.org/0009-0006-6953-909X"),
        Creator("Donati", "Franco", "https://orcid.org/0000-0002-8287-2413"),
    )

    @property
    def description(self) -> str:
        """Return the one-paragraph description, naming every product type in scope."""
        labels = [label for label, _ in self.product_classes]
        scope = "disassembled products"
        if labels:
            plural = "s" if len(labels) > 1 else ""
            scope += f" of {len(labels)} product type{plural} ({', '.join(labels)})"
        return (
            f"Teardown records and photographs of {scope}, collected at the {self.affiliation}, "
            "to support computer vision and life cycle assessment research on circular-economy strategies."
        )

    @property
    def keywords(self) -> tuple[str, ...]:
        """Return the fixed subject keywords plus the most frequent product types."""
        return BASE_KEYWORDS + tuple(label for label, _ in self.product_classes[:MAX_PRODUCT_TYPE_KEYWORDS])

    @property
    def year(self) -> int:
        """Return the year of release, as cited."""
        return self.released.year

    @property
    def attribution(self) -> str:
        """Return the verbatim attribution string reusers must reproduce."""
        # ``short`` already ends in the initial's period; the join must not add a second.
        authors = " & ".join(creator.short for creator in self.creators)
        return (
            f"{self.title} v{self.version} ({self.year}). {authors} "
            f"{self.affiliation}. DOI: {self.doi}. Licensed under {self.licence_name}."
        )


@dataclass
class BuildStats:
    """Counts and ranges the README reports, filled in during the build."""

    records: int = 0
    images: int = 0
    owners: int = 0
    collection_start: datetime | None = None
    collection_end: datetime | None = None

    @property
    def collection_period(self) -> str:
        """Return the human-readable collection period, or a placeholder when empty."""
        if self.collection_start is None or self.collection_end is None:
            return "unknown"
        return f"{self.collection_start:%Y-%m-%d} to {self.collection_end:%Y-%m-%d}"


# Names that mark a record as scratch work rather than a real teardown.
DEFAULT_EXCLUDED_NAME_WORDS: frozenset[str] = frozenset(
    {"delete", "dummy", "example", "ignore", "sample", "temp", "test", "tmp"}
)


@dataclass(frozen=True)
class SelectionRules:
    """What a build includes, and everything it deliberately leaves out."""

    # Optional narrowing *within* the consenting set. Empty means every consenting account.
    owner_usernames: frozenset[str] = frozenset()
    excluded_owner_usernames: frozenset[str] = frozenset()
    excluded_product_ids: frozenset[int] = frozenset()
    # Empty switches the name filter off for the run.
    excluded_name_words: frozenset[str] = DEFAULT_EXCLUDED_NAME_WORDS


def has_release_consent(terms_version: object) -> bool:
    """Return whether an account's terms acceptance covers publication in a release."""
    return isinstance(terms_version, int) and terms_version >= MINIMUM_RELEASE_TERMS_VERSION


def matched_name_word(name: str, words: Iterable[str]) -> str | None:
    """Return the excluded word *name* starts or ends with, or None.

    Whole words only, at either end, case-insensitively. A substring match on "test" would
    also hit "Contest", "Testa" and "Detest", quietly dropping plausible product names from
    a published dataset.
    """
    for word in sorted(words):
        if re.search(rf"^{re.escape(word)}\b|\b{re.escape(word)}$", name, re.IGNORECASE):
            return word
    return None


def _direct_exclusion(  # noqa: PLR0911  # one return per exclusion rule, in priority order
    record: Mapping[str, Any], owner: Mapping[str, Any], rules: SelectionRules
) -> tuple[str, str] | None:
    """Return the (rule, detail) excluding *record* on its own merits, or None to keep it."""
    username = owner.get("username") or ""
    if not has_release_consent(owner.get("terms_version")):
        return ("no-terms-acceptance", f"owner {username or record['owner_id']} has not accepted the terms")
    if username in SHARED_ACCOUNTS:
        return ("shared-account", username)
    if username in rules.excluded_owner_usernames:
        return ("excluded-owner", username)
    if rules.owner_usernames and username not in rules.owner_usernames:
        return ("not-in-owner-selection", username)
    if record["id"] in rules.excluded_product_ids:
        return ("excluded-product", str(record["id"]))
    if word := matched_name_word(record["name"] or "", rules.excluded_name_words):
        return ("excluded-name-word", word)
    return None


def select_records(
    records: Sequence[Mapping[str, Any]], owners: Mapping[Any, Mapping[str, Any]], rules: SelectionRules
) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    """Split *records* into what a release keeps and what it drops, with a reason each.

    Exclusion runs down the tree, never up: dropping a component drops its descendants, and
    dropping a base product drops the whole tree. Keeping a component whose parent is gone
    would leave a dangling ``parent_id``; the verification pass would catch it, but it
    should never get that far.
    """
    by_id = {record["id"]: record for record in records}
    excluded: dict[int, dict[str, Any]] = {}
    for record in records:
        owner = owners.get(record["owner_id"], {})
        if found := _direct_exclusion(record, owner, rules):
            rule, detail = found
            excluded[record["id"]] = {
                "id": record["id"],
                "name": record["name"],
                "owner": owner.get("username") or "",
                "rule": rule,
                "detail": detail,
            }

    children: dict[int, list[int]] = defaultdict(list)
    for record in records:
        if record["parent_id"] is not None:
            children[record["parent_id"]].append(record["id"])
    queue = deque(excluded)
    while queue:
        parent_id = queue.popleft()
        for child_id in children[parent_id]:
            if child_id in excluded:
                continue
            child = by_id[child_id]
            excluded[child_id] = {
                "id": child_id,
                "name": child["name"],
                "owner": owners.get(child["owner_id"], {}).get("username") or "",
                "rule": "ancestor-excluded",
                "detail": f"parent {parent_id}",
            }
            queue.append(child_id)

    kept = [dict(record) for record in records if record["id"] not in excluded]
    return kept, sorted(excluded.values(), key=lambda entry: entry["id"])


def log_exclusion_tally(exclusions: Sequence[Mapping[str, Any]]) -> None:
    """Log how many records each rule removed. Nothing is allowed to disappear quietly."""
    if not exclusions:
        logger.info("No records were excluded.")
        return
    tally = Counter(entry["rule"] for entry in exclusions)
    logger.info("Excluded %d record(s):", len(exclusions))
    for rule, count in sorted(tally.items()):
        logger.info("  %-24s %d", rule, count)


# Logins used by many people. A shared login cannot carry a licence grant, so these
# records are never releasable; --inventory still counts them. Enforced in the selection
# pass and again by reject_shared_accounts for --owner runs.
SHARED_ACCOUNTS: frozenset[str] = frozenset({"demo"})


def reject_shared_accounts(usernames: Iterable[str]) -> None:
    """Abort a real build that names a shared account."""
    shared = sorted(name for name in usernames if name in SHARED_ACCOUNTS)
    if shared:
        msg = (
            f"Refusing to build a release from shared account(s): {', '.join(shared)}. "
            "A shared workshop login was used by many different people, so records under it "
            "belong to individuals who can no longer be identified, and no terms acceptance "
            "on a shared login can bind them. Use --inventory to count these records without "
            "publishing them."
        )
        raise SystemExit(msg)


### Pseudonymisation ###
# Fingerprint of the salt every release uses, so a changed or swapped salt fails the build.
# The salt itself must never be committed.
PINNED_SALT_FINGERPRINT = "f68c10a3e6836648"

# Versioned so the fingerprint scheme can change without looking like a changed salt.
_SALT_FINGERPRINT_MESSAGE = b"relab-dataset-release-salt-fingerprint-v1"


def pseudonymise(owner_id: object, salt: str) -> str:
    """Return a stable pseudonymous id for *owner_id* under *salt*.

    Keyed rather than plain-hashed: user ids are UUIDs, so an unkeyed digest would let
    anyone holding a candidate id confirm participation by recomputing the hash.
    Reusing the same salt across releases keeps pseudonyms comparable between them.
    """
    digest = hmac.new(salt.encode(), str(owner_id).encode(), hashlib.sha256).hexdigest()
    return f"owner-{digest[:16]}"


def salt_fingerprint(salt: str) -> str:
    """Return a short, non-secret fingerprint identifying which salt is in use.

    An HMAC keyed by the salt over a fixed public string. It is safe to commit and safe to
    print in an error message: recovering the salt from it means breaking HMAC-SHA256.
    """
    return hmac.new(salt.encode(), _SALT_FINGERPRINT_MESSAGE, hashlib.sha256).hexdigest()[:16]


def check_salt_fingerprint(salt: str, pinned: str = PINNED_SALT_FINGERPRINT) -> str:
    """Return the salt's fingerprint, aborting if it differs from the pinned one.

    A missing salt already fails loudly. The dangerous case is a salt that is merely
    *present*: someone who cannot find the original generates a fresh one, the build
    succeeds, and release 2's pseudonyms silently stop lining up with release 1's, which
    nobody notices until a reuser's contributor-level split has been leaking across
    releases for a year.
    """
    fingerprint = salt_fingerprint(salt)
    if not pinned:
        logger.warning(
            "No salt fingerprint is pinned yet, so this is treated as the first release. "
            "Record this fingerprint in PINNED_SALT_FINGERPRINT in %s and commit it, so "
            "every later release is checked against it: %s",
            Path(__file__).name,
            fingerprint,
        )
        return fingerprint
    if fingerprint != pinned:
        msg = (
            f"Pseudonymisation salt mismatch: this salt fingerprints as {fingerprint}, but "
            f"previous releases used {pinned}. Pseudonyms built with it will not line up "
            "with the ones already published, so contributor-level splits would silently "
            "leak across releases. Either the wrong salt was supplied, or the original was "
            "lost. Recover the original salt; do not build a release with this one."
        )
        raise SystemExit(msg)
    return fingerprint


PSEUDONYM_SALT_ENV = "R9LAB_PSEUDONYM_SALT"
# The salt fingerprint is public, so a short salt could be guessed offline from it.
MIN_PSEUDONYM_SALT_LENGTH = 32
_SALT_GENERATE_HINT = 'python -c "import secrets; print(secrets.token_urlsafe(32))"'


def read_pseudonym_salt(explicit: str | None) -> str:
    """Return the pseudonymisation salt from the environment, the CLI, or repo secrets.

    The salt must be at least MIN_PSEUDONYM_SALT_LENGTH characters. Generate one with
    ``python -c "import secrets; print(secrets.token_urlsafe(32))"`` and keep it for every
    future release.
    """
    salt = os.environ.get(PSEUDONYM_SALT_ENV) or explicit
    if not salt:
        secrets_dir = get_secrets_dir()
        salt_file = secrets_dir / "dataset_pseudonym_salt" if secrets_dir else None
        if salt_file and salt_file.is_file():
            salt = salt_file.read_text(encoding="utf-8").strip()
    if not salt:
        msg = (
            f"No pseudonymisation salt. Set {PSEUDONYM_SALT_ENV}, pass --pseudonym-salt, or write one "
            "to secrets/<env>/dataset_pseudonym_salt and keep it for every future release. "
            f"Generate one with: {_SALT_GENERATE_HINT}"
        )
        raise SystemExit(msg)
    if len(salt) < MIN_PSEUDONYM_SALT_LENGTH:
        msg = (
            f"The pseudonymisation salt is {len(salt)} characters; it needs at least "
            f"{MIN_PSEUDONYM_SALT_LENGTH}, because its fingerprint is public and a short salt can be "
            f"guessed from it. Generate one with: {_SALT_GENERATE_HINT}"
        )
        raise SystemExit(msg)
    return salt


### CSV helpers ###
def write_csv(path: Path, header: Sequence[str], rows: Iterable[Sequence[object]]) -> None:
    """Write *rows* to *path* with a deterministic header and newline handling."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("w", encoding="utf-8", newline="") as handle:
        writer = csv.writer(handle)
        writer.writerow(header)
        writer.writerows(rows)


def read_csv(path: Path) -> list[dict[str, str]]:
    """Read *path* as a list of row dicts."""
    with path.open(encoding="utf-8", newline="") as handle:
        return list(csv.DictReader(handle))


def read_csv_header(path: Path) -> list[str]:
    """Return the column names of *path*, or an empty list for an empty file."""
    with path.open(encoding="utf-8", newline="") as handle:
        return next(csv.reader(handle), [])


def _parquet_value(value: object, arrow_type: pa.DataType) -> object:
    """Coerce a database value into something the declared Arrow type accepts.

    A list or set bound for a list column stays a list, sorted so the file is stable between
    builds. Nulls sort last, since None does not compare with a value and the build would
    stop on it. Only a text column gets JSON: pyarrow would split a JSON string bound for a
    list column into one-character items.
    """
    if pa.types.is_list(arrow_type) and isinstance(value, list | tuple | set | frozenset):
        items = [_parquet_value(item, arrow_type.value_type) for item in value]
        nulls = [item for item in items if item is None]
        return sorted(item for item in items if item is not None) + nulls  # ty: ignore[invalid-argument-type]
    if isinstance(value, dict | list):
        return json.dumps(value, sort_keys=True)
    if isinstance(value, Enum):
        return value.value
    return value


def write_parquet(path: Path, schema: pa.Schema, rows: Iterable[dict[str, Any]]) -> None:
    """Write *rows* to *path* under the explicitly declared *schema*.

    The schema is passed rather than inferred: inference on an all-null column would give
    it a different type in the next release, silently breaking a reader that pinned to this
    one.
    """
    path.parent.mkdir(parents=True, exist_ok=True)
    records = [{field.name: _parquet_value(row.get(field.name), field.type) for field in schema} for row in rows]
    pq.write_table(pa.Table.from_pylist(records, schema=schema), path, compression="zstd")


def read_parquet(path: Path) -> list[dict[str, Any]]:
    """Read *path* as a list of row dicts with their declared types preserved."""
    return pq.read_table(path).to_pylist()


def _key(value: object) -> str:
    """Normalise a foreign-key value for comparison; manifest.csv carries its ids as text."""
    return "" if value is None else str(value)


### Database export ###
async def load_owners(session: AsyncSession) -> dict[Any, dict[str, Any]]:
    """Map every account id to its username and terms acceptance.

    Only these three columns are read. The rest of the ``User`` row (email, auth state,
    OAuth links, the quota ledger) is never fetched into the process.
    """
    rows = (await session.execute(select(User.id, User.username, User.terms_accepted_version))).all()
    return {
        user_id: {"username": username, "terms_version": terms_version} for user_id, username, terms_version in rows
    }


def check_owner_selection(rules: SelectionRules, owners: Mapping[Any, Mapping[str, Any]]) -> None:
    """Fail loudly on a ``--owner`` that does not exist or has not accepted the terms.

    Silently returning nothing would look like a working build of an empty release.
    """
    by_username = {owner["username"]: owner for owner in owners.values() if owner["username"]}
    unknown = sorted(name for name in rules.owner_usernames if name not in by_username)
    if unknown:
        msg = f"No such account(s): {', '.join(unknown)}"
        raise SystemExit(msg)
    without_consent = sorted(
        name for name in rules.owner_usernames if not has_release_consent(by_username[name]["terms_version"])
    )
    if without_consent:
        msg = (
            f"Account(s) named with --owner have not accepted the contributor terms at "
            f"version {MINIMUM_RELEASE_TERMS_VERSION} or later: {', '.join(without_consent)}. "
            "Their records carry no publication licence and cannot be released."
        )
        raise SystemExit(msg)


# Explicit columns, not ``Product`` instances, so the owner ``User`` row (email, auth
# state, quota ledger) is never loaded. Shared by inventory and build.
PRODUCT_COLUMNS = (
    Product.id,
    Product.parent_id,
    Product.amount_in_parent,
    Product.owner_id,
    Product.name,
    Product.description,
    Product.brand,
    Product.model,
    Product.product_type_id,
    Product.weight_g,
    Product.height_cm,
    Product.width_cm,
    Product.depth_cm,
    Product.circularity_properties,
    Product.created_at,
    Product.updated_at,
)


async def load_records(session: AsyncSession) -> list[dict[str, Any]]:
    """Return every product row, owner id included, for the selection pass to filter."""
    records = []
    for row in (await session.execute(select(*PRODUCT_COLUMNS).order_by(Product.id))).all():
        values = dict(row._mapping)  # noqa: SLF001  # documented SQLAlchemy Row accessor
        dimensions = (values["height_cm"], values["width_cm"], values["depth_cm"])
        values["volume_cm3"] = None if None in dimensions else dimensions[0] * dimensions[1] * dimensions[2]
        records.append(values)
    return records


def pseudonymise_owners(records: Iterable[dict[str, Any]], salt: str) -> list[dict[str, Any]]:
    """Replace each record's owner id with its stable pseudonym, dropping the id itself."""
    pseudonymised = []
    for record in records:
        values = dict(record)
        values["owner_pseudonym"] = pseudonymise(values.pop("owner_id"), salt)
        pseudonymised.append(values)
    return pseudonymised


async def export_record_materials(session: AsyncSession, record_ids: set[int]) -> list[dict[str, Any]]:
    """Return bill-of-materials rows for the in-scope records."""
    statement = (
        select(
            MaterialProductLink.product_id,
            MaterialProductLink.material_id,
            MaterialProductLink.quantity,
            MaterialProductLink.unit,
        )
        .where(MaterialProductLink.product_id.in_(record_ids))
        .order_by(MaterialProductLink.product_id, MaterialProductLink.material_id)
    )
    return [dict(row._mapping) for row in (await session.execute(statement)).all()]  # noqa: SLF001


async def export_images(session: AsyncSession, record_ids: set[int], archive: Path) -> list[dict[str, Any]]:
    """Write in-scope product images into the zip *archive* under content-addressed names.

    Returns the manifest rows. A name collision means two records share byte-identical
    pixels, so the copy is skipped and both records point at the one file. Members are
    stored uncompressed: photographs are already compressed.
    """
    # NOTE: blocking filesystem IO throughout; one-shot CLI, no event loop to starve.
    statement = (
        select(Image)
        .where(Image.parent_type == MediaParentType.PRODUCT, Image.parent_id.in_(record_ids))
        .order_by(Image.created_at, Image.id)
    )
    manifest: list[dict[str, Any]] = []
    written: set[str] = set()
    with zipfile.ZipFile(archive, "w") as bundle:
        for image in (await session.execute(statement)).scalars().all():
            path = stored_file_path(image)
            if path is None:
                logger.warning("Image %s is not on local storage; skipping", image.id)
                continue
            try:
                payload = path.read_bytes()
            except OSError:
                logger.exception("Could not read image %s; skipping", image.id)
                continue
            digest = hashlib.sha256(payload).hexdigest()
            suffix = Path(image.filename).suffix.lower() or ".jpg"
            name = f"images/{digest}{suffix}"
            if name not in written:
                member = zipfile.ZipInfo(name, date_time=_ZIP_EPOCH)
                member.external_attr = 0o644 << 16
                bundle.writestr(member, payload)
                written.add(name)
            with PILImage.open(io.BytesIO(payload)) as opened:
                width, height = opened.size
                image_format = opened.format or ""
            manifest.append(
                {
                    "file": name,
                    "record_id": image.parent_id,
                    "sha256": digest,
                    "width": width,
                    "height": height,
                    "bytes": len(payload),
                    "format": image_format,
                }
            )
    return manifest


def _columns(row: object, schema: pa.Schema) -> dict[str, Any]:
    """Pull the schema's columns off an ORM row."""
    return {name: getattr(row, name) for name in schema.names}


async def export_reference_data(session: AsyncSession, reference_dir: Path) -> dict[str, set[int]]:
    """Freeze the reference tables into *reference_dir* and return their id sets."""
    reference_dir.mkdir(parents=True, exist_ok=True)  # noqa: ASYNC240

    taxonomies = (await session.execute(select(Taxonomy).order_by(Taxonomy.id))).scalars().all()
    write_parquet(
        reference_dir / "taxonomies.parquet",
        TAXONOMIES_SCHEMA,
        (_columns(row, TAXONOMIES_SCHEMA) for row in taxonomies),
    )

    categories = (await session.execute(select(Category).order_by(Category.id))).scalars().all()
    write_parquet(
        reference_dir / "categories.parquet",
        CATEGORIES_SCHEMA,
        (_columns(row, CATEGORIES_SCHEMA) for row in categories),
    )

    materials = (await session.execute(select(Material).order_by(Material.id))).scalars().all()
    write_parquet(
        reference_dir / "materials.parquet",
        MATERIALS_SCHEMA,
        (_columns(row, MATERIALS_SCHEMA) for row in materials),
    )

    product_types = (await session.execute(select(ProductType).order_by(ProductType.id))).scalars().all()
    write_parquet(
        reference_dir / "product_types.parquet",
        PRODUCT_TYPES_SCHEMA,
        (_columns(row, PRODUCT_TYPES_SCHEMA) for row in product_types),
    )

    material_links = (
        (await session.execute(select(CategoryMaterialLink).order_by(CategoryMaterialLink.category_id))).scalars().all()
    )
    write_parquet(
        reference_dir / "category_material_links.parquet",
        CATEGORY_MATERIAL_LINKS_SCHEMA,
        (_columns(row, CATEGORY_MATERIAL_LINKS_SCHEMA) for row in material_links),
    )

    type_links = (
        (await session.execute(select(CategoryProductTypeLink).order_by(CategoryProductTypeLink.category_id)))
        .scalars()
        .all()
    )
    write_parquet(
        reference_dir / "category_product_type_links.parquet",
        CATEGORY_PRODUCT_TYPE_LINKS_SCHEMA,
        (_columns(row, CATEGORY_PRODUCT_TYPE_LINKS_SCHEMA) for row in type_links),
    )

    write_parquet(
        reference_dir / "units.parquet",
        UNITS_SCHEMA,
        ({"name": unit.name.lower(), "symbol": unit.value} for unit in Unit),
    )

    return {
        "taxonomy": {row.id for row in taxonomies},
        "category": {row.id for row in categories},
        "material": {row.id for row in materials},
        "product_type": {row.id for row in product_types},
    }


### Archive artefacts ###
def known_biases(meta: ReleaseMetadata) -> list[tuple[str, str]]:
    """Return the (label, text) bias notes shared by the README and croissant.json."""
    if meta.product_classes:
        count = len(meta.product_classes)
        product_class = (
            f"Base products span {count} product type{'s' if count > 1 else ''}, listed under Scope with "
            "their counts. The counts are uneven, and nothing here generalises to product types the "
            "release does not hold."
        )
    else:
        product_class = (
            "No base product carries a product type, so the release does not say which product classes it covers."
        )
    return [
        ("Product class", product_class),
        ("Geography", "Collected in the Netherlands, from Dutch second-hand and waste streams."),
        ("Sample size", "Small n. Treat aggregate figures as indicative, not representative."),
        (
            "Capture setup",
            (
                "Photographs come from a small number of teardown benches and cameras, so background and "
                "lighting are far more uniform than in the field."
            ),
        ),
    ]


def _product_type_table(meta: ReleaseMetadata) -> str:
    """Render the in-scope product types as a Markdown table, with the untyped count after it."""
    lines = ["| Product type | Base products |", "| --- | --- |"]
    lines += [f"| {label.replace('|', r'\|')} | {count} |" for label, count in meta.product_classes]
    if meta.untyped_products:
        lines += ["", f"{meta.untyped_products} base product(s) carry no product type."]
    return "\n".join(lines)


def render_readme(meta: ReleaseMetadata, stats: BuildStats) -> str:
    """Render README.md."""
    biases = "\n".join(f"- **{label}.** {text}" for label, text in known_biases(meta))
    return f"""# {meta.title} v{meta.version}

{meta.description}

## Scope

Release {meta.version} holds the records of contributors who accepted the R9lab contributor
terms at version {MINIMUM_RELEASE_TERMS_VERSION} or later, the version that grants the publication
licence. Records of other accounts, of shared workshop logins, and records named as scratch work
are left out.

{_product_type_table(meta)}

- Records: {stats.records}
- Images: {stats.images}
- Distinct contributors: {stats.owners}
- Collection period: {stats.collection_period}
- Schema version: {SCHEMA_VERSION}
- Pseudonym salt fingerprint: `{meta.pseudonym_salt_fingerprint}`

## Contents

| Path | What it holds |
| --- | --- |
| `records.parquet` | One row per record (a product or one of its components). |
| `record_materials.parquet` | Bill-of-materials rows linking records to `reference/materials.parquet`. |
| `images.zip` | Photographs under `images/`, each named by the SHA-256 of its own bytes. |
| `manifest.csv` | Image file to record id, with checksum and pixel dimensions. |
| `reference/` | Frozen taxonomy, categories, materials, product types and units. |
| `croissant.json` | MLCommons Croissant description of this release. |
| `SHA256SUMS` | Checksums for every file above. |

## Format

The tables are Apache Parquet with explicitly declared column types, so a missing mass
reads as null rather than as zero or an empty string, and integer counts stay integers.
Read one with any Arrow-aware tool:

```python
import pyarrow.parquet as pq

records = pq.read_table("records.parquet")
```

`manifest.csv` and `SHA256SUMS` are plain text: they are operational files for
looking up a path or a checksum by hand, not dataset tables.

The reference tables are frozen into the release rather than referenced remotely: a record
that points at a material or product type which is no longer in the live database would
otherwise lose its meaning.

Record ids are stable across releases. Each `id` in `records.parquet` is the record's
primary key in the R9lab database, so a record has the same id in every release that
includes it, and records can be matched between releases by id. Ids are never renumbered
or reused. A later release can add records, and it can leave out records that were deleted
or excluded since.

Owner identity is replaced by a stable pseudonym (`owner-<16 hex>`). The same person keeps
the same pseudonym across releases and cannot be re-identified from the release alone. The
salt fingerprint above identifies which salt generation produced them: two releases sharing
a fingerprint have comparable pseudonyms, and one that differs does not. It is derived from
the salt but does not reveal it.

## Known biases

{biases}

## Licence

All records and images are licensed under {meta.licence_name} ({meta.licence_url}).
The full text is in `LICENSE.txt`.

### Trademarks are not licensed

Teardown photographs of products show brand marks, logos and model numbers. That is
unavoidable in the subject matter. The licence covers the images and the data. It grants no
rights in the trademarks visible in them; CC BY 4.0 says so in section 2(b)(2). Research,
analysis, model training and publication of results are unaffected. If you intend to use
the images in a way that suggests endorsement by or affiliation with a brand, that is a
trademark question and you need to consider it separately from this licence.

### Personal data is not governed by the licence

An open licence grants copyright and database rights. It says nothing about data
protection. What makes this release publishable is the sanitisation and pseudonymisation
step, not {meta.licence_name}.

The release carries no account identifiers. Contributor identity appears only as a stable
pseudonymous code, and contributors are credited collectively rather than individually.
Re-identifying contributors, or combining this release with other sources in order to do so,
falls outside both the licence and the GDPR basis on which the release was published.

## Attribution

> {meta.attribution}

## Citation

See `CITATION.cff`. This dataset record is distinct from the R9lab software record
({meta.software_concept_doi}), which is licensed separately.
"""


def _cff_author(name: str, affiliation: str) -> list[str]:
    """Return CFF author lines for a plainly written personal name.

    Everything before the last space is treated as given names. Good enough for the handful
    of names a release is cut with; write the name differently if that ever gets it wrong.
    """
    given, _, family = name.rpartition(" ")
    if not given:
        return [f'  - name: "{name}"', f'    affiliation: "{affiliation}"']
    return [
        f'  - family-names: "{family}"',
        f'    given-names: "{given}"',
        f'    affiliation: "{affiliation}"',
    ]


def render_citation_cff(meta: ReleaseMetadata) -> str:
    """Render the dataset CITATION.cff (distinct from the repository's software one)."""
    lines = [
        "cff-version: 1.2.0",
        'message: "If you use this dataset, please cite it as below."',
        "type: dataset",
        "authors:",
    ]
    for creator in meta.creators:
        lines += [
            f'  - family-names: "{creator.family_names}"',
            f'    given-names: "{creator.given_names}"',
            f'    orcid: "{creator.orcid}"',
            f'    affiliation: "{meta.affiliation}"',
        ]
    for name in meta.named_lab_contributors:
        lines += _cff_author(name, meta.affiliation)
    lines += [
        f'title: "{meta.title}"',
        # JSON strings are valid YAML double-quoted scalars, so a quote in a data-derived
        # product type label cannot break the file.
        f"abstract: {json.dumps(meta.description)}",
        f'version: "{meta.version}"',
        "identifiers:",
        "  - type: doi",
        f"    value: {meta.doi}",
        "    description: DOI for this dataset release",
        f"date-released: {meta.released.isoformat()}",
        f"url: {meta.homepage}",
        f'license: "{meta.licence_spdx}"',
        "keywords:",
        *[f"  - {json.dumps(keyword)}" for keyword in meta.keywords],
        "references:",
        "  - type: software",
        f'    title: "{meta.software_title}"',
        "    authors:",
        *[f'      - family-names: "{c.family_names}"\n        given-names: "{c.given_names}"' for c in meta.creators],
        "    identifiers:",
        "      - type: doi",
        f"        value: {meta.software_concept_doi}",
        "",
    ]
    return "\n".join(lines)


def render_contributors(meta: ReleaseMetadata, record_counts: Mapping[str, int]) -> str:
    """Render CONTRIBUTORS.md: collective credit, plus the pseudonymous codes and counts."""
    creators = "\n".join(f"- {c.given_names} {c.family_names} ({c.orcid})" for c in meta.creators)
    codes = "\n".join(f"| `{pseudonym}` | {record_counts[pseudonym]} |" for pseudonym in sorted(record_counts))
    return f"""# Contributors

Contributors to this dataset are credited collectively, as {meta.licence_name} intends: a
reuser credits the release, not each person who worked on it. The attribution string in
`README.md` is the whole of what attribution requires.

## Dataset creators

{creators}

## Contributor codes

Every record carries the pseudonymous code of the account that authored it. The codes are
stable across releases, so records can be grouped by contributor. A contributor-level
train/test split needs that. No code resolves to a person in the released data.

| Code | Records |
| --- | --- |
{codes}
"""


def render_changelog(meta: ReleaseMetadata, stats: BuildStats) -> str:
    """Render CHANGELOG.md."""
    return f"""# Changelog

## v{meta.version}: {meta.released.isoformat()}

- First public release: {stats.records} records and {stats.images} images from contributors
  who accepted the contributor terms, licensed under {meta.licence_name}.
- Tabular records plus an image archive. This is a new, differently scoped release, not a
  new version of the PostgreSQL dump (`RELab-pilot-dataset.sql.zst`) that shipped inside
  software release v0.2.0 ({PILOT_DUMP_RELEASE_DOI}); that pilot file stays as it was.
- Reference tables (taxonomy, categories, materials, product types, units) are frozen into
  the release so record foreign keys stay resolvable.
- Owner identity replaced by stable pseudonyms; no account data is included.
"""


# Croissant field types derive from the Parquet schema so the two cannot drift.
def _croissant_type(arrow_type: pa.DataType) -> str:
    """Return the Croissant data type for an Arrow column type (a list's item type for a list)."""
    if pa.types.is_list(arrow_type):
        return _croissant_type(arrow_type.value_type)
    if pa.types.is_boolean(arrow_type):
        return "sc:Boolean"
    if pa.types.is_integer(arrow_type):
        return "sc:Integer"
    if pa.types.is_floating(arrow_type):
        return "sc:Float"
    if pa.types.is_timestamp(arrow_type) or pa.types.is_date(arrow_type):
        return "sc:Date"
    return "sc:Text"


# The Croissant 1.1 JSON-LD context, as mlcroissant 1.1 writes it. A context that differs
# from the standard one only draws a warning, but a reader resolving terms against it
# would then disagree with every other Croissant tool.
CROISSANT_CONTEXT: dict[str, Any] = {
    "@language": "en",
    "@vocab": "https://schema.org/",
    "arrayShape": "cr:arrayShape",
    "citeAs": "cr:citeAs",
    "column": "cr:column",
    "conformsTo": "dct:conformsTo",
    "containedIn": "cr:containedIn",
    "cr": "http://mlcommons.org/croissant/",
    "rai": "http://mlcommons.org/croissant/RAI/",
    "data": {"@id": "cr:data", "@type": "@json"},
    "dataType": {"@id": "cr:dataType", "@type": "@vocab"},
    "dct": "http://purl.org/dc/terms/",
    "description": {"@container": "@language"},
    "equivalentProperty": "cr:equivalentProperty",
    "examples": {"@id": "cr:examples", "@type": "@json"},
    "extract": "cr:extract",
    "field": "cr:field",
    "fileProperty": "cr:fileProperty",
    "fileObject": "cr:fileObject",
    "fileSet": "cr:fileSet",
    "format": "cr:format",
    "includes": "cr:includes",
    "isArray": "cr:isArray",
    "isLiveDataset": "cr:isLiveDataset",
    "jsonPath": "cr:jsonPath",
    "key": "cr:key",
    "md5": "cr:md5",
    "name": {"@container": "@language"},
    "parentField": "cr:parentField",
    "path": "cr:path",
    "recordSet": "cr:recordSet",
    "references": "cr:references",
    "regex": "cr:regex",
    "repeated": "cr:repeated",
    "replace": "cr:replace",
    "samplingRate": "cr:samplingRate",
    "sc": "https://schema.org/",
    "separator": "cr:separator",
    "source": "cr:source",
    "subField": "cr:subField",
    "transform": "cr:transform",
}
CROISSANT_CONFORMS_TO = "http://mlcommons.org/croissant/1.1"
CROISSANT_RAI_CONFORMS_TO = "http://mlcommons.org/croissant/RAI/1.0"
IMAGE_FILE_SET = "image-files"
# Every file croissant.json describes one by one, each with its SHA-256.
CROISSANT_FILES = (*(table.path for table in RELEASE_TABLES), MANIFEST_FILE, IMAGES_ARCHIVE)


def _record_set_id(table: ReleaseTable) -> str:
    """Return a table's record set id: its file name without the folder or suffix."""
    return Path(table.path).stem


def _croissant_field(record_set: str, name: str, data_type: str, description: str, source: dict) -> dict[str, Any]:
    """Describe one Croissant field."""
    return {
        "@type": "cr:Field",
        "@id": f"{record_set}/{name}",
        "name": name,
        "description": description,
        "dataType": data_type,
        "source": source,
    }


def _croissant_record_set(table: ReleaseTable) -> dict[str, Any]:
    """Describe one Parquet table as a Croissant record set."""
    record_set = _record_set_id(table)
    fields = []
    for column in table.schema:
        entry = _croissant_field(
            record_set,
            column.name,
            _croissant_type(column.type),
            field_description(column),
            {"fileObject": {"@id": table.path}, "extract": {"column": column.name}},
        )
        if pa.types.is_list(column.type):
            entry["isArray"] = True
        fields.append(entry)
    return {
        "@type": "cr:RecordSet",
        "@id": record_set,
        "name": record_set,
        "description": table.description,
        "field": fields,
    }


def _manifest_record_set() -> dict[str, Any]:
    """Describe manifest.csv, whose record_id is the join from an image to its record."""
    fields = [
        _croissant_field(
            "manifest",
            name,
            data_type,
            description,
            {"fileObject": {"@id": MANIFEST_FILE}, "extract": {"column": name}},
        )
        for name, data_type, description in MANIFEST_FIELDS
    ]
    fields[MANIFEST_HEADER.index("record_id")]["references"] = {"field": {"@id": "records/id"}}
    return {
        "@type": "cr:RecordSet",
        "@id": "manifest",
        "name": "manifest",
        "description": "One row per image file, naming the record it shows.",
        "key": {"@id": "manifest/file"},
        "field": fields,
    }


def _images_record_set() -> dict[str, Any]:
    """Describe the photographs, joined through manifest.csv to the record each one shows."""
    from_files = {"fileSet": {"@id": IMAGE_FILE_SET}}
    path = _croissant_field(
        "images",
        "file",
        "sc:Text",
        "Image path inside the archive, as listed in manifest.csv.",
        # The regex turns the path object mlcroissant reads into the text manifest.csv holds,
        # so the join key compares equal.
        from_files | {"extract": {"fileProperty": "fullpath"}, "transform": {"regex": "^(images/[^/]+)$"}},
    )
    # The join keys point at manifest.csv itself, not at the manifest record set:
    # mlcroissant 1.1 joins file reads, and fails on a join against another record set.
    from_manifest = {"fileObject": {"@id": MANIFEST_FILE}}
    path["references"] = from_manifest | {"extract": {"column": "file"}}
    record_id = _croissant_field(
        "images",
        "record_id",
        "sc:Integer",
        "Record the photograph shows (records.parquet id).",
        from_manifest | {"extract": {"column": "record_id"}},
    )
    return {
        "@type": "cr:RecordSet",
        "@id": "images",
        "name": "images",
        "description": "One row per photograph, with the record it shows.",
        "key": {"@id": "images/file"},
        "field": [
            path,
            _croissant_field(
                "images",
                "image",
                "sc:ImageObject",
                "The photograph.",
                from_files | {"extract": {"fileProperty": "content"}},
            ),
            record_id,
        ],
    }


def _responsible_ai(meta: ReleaseMetadata, stats: BuildStats) -> dict[str, Any]:
    """Return the Croissant RAI properties: how the data was made and what it cannot carry."""
    fields: dict[str, Any] = {
        "rai:dataCollection": (
            "Contributors take products apart and document each one in the R9lab app: the product "
            "and each component as a record in a component tree, with measured mass and dimensions, "
            "materials, and photographs taken at the bench."
        ),
        "rai:dataCollectionType": ["Physical data collection", "Direct measurement"],
        "rai:dataCollectionMissingData": (
            "A value the contributor did not record is null, never zero or an empty string. "
            "Completeness varies by field and by contributor."
        ),
        "rai:dataPreprocessingProtocol": [
            (
                "Image metadata is cut to an allowlist of capture parameters at upload, and the build "
                "fails if any other EXIF tag remains."
            ),
            "Owner identity is replaced by a keyed hash (HMAC-SHA256) pseudonym; no account data is exported.",
            (
                "Records are selected by contributor consent; shared logins and records named as scratch "
                "work are excluded, and every exclusion is listed for review before publication."
            ),
        ],
        "rai:dataAnnotationProtocol": [
            (
                "Contributors assign the product type, materials and component hierarchy in the app while "
                "documenting a teardown."
            )
        ],
        "rai:dataBiases": [f"{label}: {text}" for label, text in known_biases(meta)],
        "rai:dataLimitations": [
            "volume_cm3 is the bounding box the product fits in, not the volume of material in it.",
            "circularity_properties holds contributor judgement, not measurement.",
        ],
        "rai:dataUseCases": [
            "Image-based classification of products and components.",
            "Design-for-disassembly and material composition studies.",
            "Primary product data for life cycle assessment.",
        ],
        "rai:personalSensitiveInformation": [
            (
                "Contributor identity appears only as a stable pseudonymous code; the release carries no "
                "account identifiers. Free-text fields are extracted for a manual read-through before "
                "publication."
            )
        ],
        "rai:dataReleaseMaintenancePlan": (
            "Each release is a new version under one Zenodo concept record; a published version is "
            "never edited. Pseudonyms stay comparable between releases that share a salt fingerprint "
            f"({meta.pseudonym_salt_fingerprint or 'not yet pinned'})."
        ),
    }
    if stats.collection_start is not None and stats.collection_end is not None:
        fields["rai:dataCollectionTimeframe"] = [stats.collection_start.isoformat(), stats.collection_end.isoformat()]
    return fields


def render_croissant(
    meta: ReleaseMetadata, stats: BuildStats, digests: Mapping[str, str], image_formats: Sequence[str]
) -> str:
    """Render croissant.json (MLCommons Croissant 1.1 JSON-LD, with the RAI extension).

    *digests* maps each path in CROISSANT_FILES to its SHA-256; *image_formats* lists the
    media types the image files use.
    """
    descriptions = {table.path: table.description for table in RELEASE_TABLES} | {
        MANIFEST_FILE: "Image file to record lookup.",
        IMAGES_ARCHIVE: "Zip archive holding every photograph.",
    }
    formats = {".csv": "text/csv", ".zip": "application/zip"}
    distribution: list[dict[str, Any]] = [
        {
            "@type": "cr:FileObject",
            "@id": path,
            "name": path,
            "description": descriptions[path],
            "contentUrl": path,
            "encodingFormat": (
                [PARQUET_MEDIA_TYPE, PARQUET_LEGACY_MEDIA_TYPE]
                if path.endswith(PARQUET_SUFFIX)
                else formats[Path(path).suffix]
            ),
            "sha256": digests[path],
        }
        for path in CROISSANT_FILES
    ]
    distribution.append(
        {
            "@type": "cr:FileSet",
            "@id": IMAGE_FILE_SET,
            "name": IMAGE_FILE_SET,
            "description": "Photographs, named by the SHA-256 of their own bytes; manifest.csv lists each digest.",
            "containedIn": {"@id": IMAGES_ARCHIVE},
            "encodingFormat": list(image_formats),
            "includes": "images/*",
        }
    )
    document = {
        "@context": CROISSANT_CONTEXT,
        "@type": "sc:Dataset",
        "conformsTo": [CROISSANT_CONFORMS_TO, CROISSANT_RAI_CONFORMS_TO],
        "name": meta.title,
        "description": meta.description,
        "version": meta.version,
        "datePublished": meta.released.isoformat(),
        "license": meta.licence_url,
        "url": meta.homepage,
        "citeAs": meta.attribution,
        # schema.org/usageInfo: the standard slot for terms the licence field cannot carry.
        "usageInfo": (
            f"Licensed under {meta.licence_name}. The licence covers the images and the data only. "
            "It grants no rights in trademarks, logos or model numbers visible in the photographs "
            "(CC BY 4.0 section 2(b)(2)); using the images to suggest brand endorsement or "
            "affiliation is a trademark question separate from this licence. The licence also does "
            "not govern personal data: the release carries no account identifiers, contributor "
            "identity appears only as a stable pseudonymous code, contributors are credited "
            "collectively rather than individually, and re-identifying contributors "
            "falls outside both the licence and the GDPR basis on which the release was published."
        ),
        "keywords": list(meta.keywords),
        "creator": [
            {"@type": "sc:Person", "name": f"{c.given_names} {c.family_names}", "sameAs": c.orcid}
            for c in meta.creators
        ],
        "identifier": f"https://doi.org/{meta.doi}",
        "isBasedOn": f"https://doi.org/{meta.software_version_doi}",
        "temporalCoverage": stats.collection_period,
        **_responsible_ai(meta, stats),
        "distribution": distribution,
        "recordSet": [
            *(_croissant_record_set(table) for table in RELEASE_TABLES),
            _manifest_record_set(),
            _images_record_set(),
        ],
    }
    return json.dumps(document, indent=2) + "\n"


def image_media_types(manifest: Iterable[Mapping[str, Any]]) -> list[str]:
    """Return the media types of the manifest's images, sorted; JPEG when there are none."""
    # MIME stays empty until Pillow registers its format plugins.
    PILImage.init()
    types = {PILImage.MIME.get(str(row["format"]).upper(), "application/octet-stream") for row in manifest}
    return sorted(types) or ["image/jpeg"]


def write_artefacts(out: Path, meta: ReleaseMetadata, stats: BuildStats, record_counts: Mapping[str, int]) -> None:
    """Write every archive artefact from the one metadata object.

    Runs after the tables and manifest.csv are written: croissant.json carries their checksums.
    """
    (out / "README.md").write_text(render_readme(meta, stats), encoding="utf-8")
    (out / "CITATION.cff").write_text(render_citation_cff(meta), encoding="utf-8")
    (out / "CONTRIBUTORS.md").write_text(render_contributors(meta, record_counts), encoding="utf-8")
    (out / "CHANGELOG.md").write_text(render_changelog(meta, stats), encoding="utf-8")
    digests = {path: file_sha256(out / path) for path in CROISSANT_FILES}
    formats = image_media_types(read_csv(out / MANIFEST_FILE))
    (out / "croissant.json").write_text(render_croissant(meta, stats, digests, formats), encoding="utf-8")
    shutil.copyfile(ASSETS_DIR / "cc-by-4.0.txt", out / "LICENSE.txt")


### Checksums ###
def iter_archive_files(root: Path) -> Iterator[Path]:
    """Yield every published file under *root*, sorted, excluding review extracts."""
    for path in sorted(root.rglob("*")):
        if not path.is_file():
            continue
        relative = path.relative_to(root)
        if relative.parts[0] == REVIEW_DIR or relative.name == CHECKSUM_FILE:
            continue
        yield path


def file_sha256(path: Path) -> str:
    """Return the SHA-256 hex digest of *path*."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        while chunk := handle.read(1024 * 1024):
            digest.update(chunk)
    return digest.hexdigest()


def write_checksums(root: Path) -> None:
    """Write SHA256SUMS in ``sha256sum`` format over the published files."""
    lines = [f"{file_sha256(path)}  {path.relative_to(root).as_posix()}\n" for path in iter_archive_files(root)]
    (root / CHECKSUM_FILE).write_text("".join(lines), encoding="utf-8")


def parse_checksums(text: str) -> dict[str, str]:
    """Parse ``sha256sum`` output into a ``{relative path: digest}`` mapping."""
    entries: dict[str, str] = {}
    for line in text.splitlines():
        if not line.strip():
            continue
        digest, _, name = line.partition("  ")
        if not name:
            msg = f"Malformed checksum line: {line!r}"
            raise ValueError(msg)
        entries[name] = digest
    return entries


def checksum_violations(root: Path) -> list[str]:
    """Return one message per missing, extra or mismatched checksum entry."""
    expected = parse_checksums((root / CHECKSUM_FILE).read_text(encoding="utf-8"))
    actual = {path.relative_to(root).as_posix(): file_sha256(path) for path in iter_archive_files(root)}
    violations = [f"checksum: {name} is listed but absent" for name in expected.keys() - actual.keys()]
    violations += [f"checksum: {name} is present but unlisted" for name in actual.keys() - expected.keys()]
    violations += [
        f"checksum: {name} does not match" for name in expected.keys() & actual.keys() if expected[name] != actual[name]
    ]
    return sorted(violations)


### Verification pass ###
# No output may carry a column or JSON key from accounts, sessions, OAuth links or quotas.
FORBIDDEN_COLUMNS: frozenset[str] = frozenset(
    {
        "access_token",
        "email",
        "hashed_password",
        "ip",
        "ip_address",
        "is_active",
        "is_superuser",
        "is_verified",
        "last_login_at",
        "mfa_confirmed_at",
        "mfa_enabled",
        "mfa_recovery_codes",
        "mfa_totp_secret",
        "oauth_accounts",
        "oauth_name",
        "owner_id",
        "password",
        "preferences",
        "profile_stats",
        "profile_stats_computed_at",
        "refresh_token",
        "upload_file_count",
        "upload_size_bytes",
        "upload_total_bytes",
        "user_id",
        "username",
    }
)

_EMAIL_RE = r"[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}"
_IPV4_RE = r"(?<![\d.])((25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?![\d.])"
# Four or more colon-separated hex groups: an ISO timestamp ("12:34:56") has at most
# three, so this does not fire on every created_at column.
_IPV6_RE = r"(?<![:\w])(?:[0-9A-Fa-f]{1,4}:){3,7}[0-9A-Fa-f]{1,4}(?![:\w])"


def forbidden_column_names(header: Iterable[str]) -> list[str]:
    """Return the header names that must never appear in a published table."""
    return sorted(name for name in header if name.lower() in FORBIDDEN_COLUMNS)


def forbidden_values(text: str) -> list[str]:
    """Return email addresses and IP addresses found anywhere in *text*."""
    found = {match.group(0) for match in re.finditer(_EMAIL_RE, text)}
    found |= {match.group(0) for match in re.finditer(_IPV4_RE, text)}
    found |= {match.group(0) for match in re.finditer(_IPV6_RE, text)}
    return sorted(found)


def exif_tags(img: PILImage.Image) -> dict[int, Any]:
    """Return every EXIF tag of *img*, sub-IFDs flattened into one mapping.

    The Exif sub-IFD pointer itself is dropped: it is structure, not payload, and Pillow
    writes it back for any image that keeps a single allowlisted capture parameter, so
    leaving it in would make every processed photograph look like a violation.
    """
    exif = img.getexif()
    tags = dict(exif)
    for ifd in (IFD.Exif, IFD.GPSInfo, IFD.Interop):
        # Pillow raises rather than returning empty when the sub-IFD is absent.
        with contextlib.suppress(KeyError, ValueError, OSError, TypeError):
            tags |= dict(exif.get_ifd(ifd))
    tags.pop(IFD.Exif, None)
    return tags


def exif_violations(path: Path | IO[bytes]) -> list[int]:
    """Return the EXIF tag ids in *path* that are outside the preserved allowlist.

    This is the backstop for multi-frame images, which skip EXIF processing at ingest by
    design and can therefore still carry GPS coordinates and vendor MakerNote blocks.
    """
    try:
        with PILImage.open(path) as img:
            tags = set(exif_tags(img))
    except AttributeError, ValueError, OSError, TypeError:
        return []
    return sorted(tags - PRESERVED_EXIF_TAGS)


def missing_references(rows: Iterable[dict[str, str]], column: str, allowed: set[str], label: str) -> list[str]:
    """Return one message per row whose *column* points outside *allowed*."""
    return sorted(
        {
            f"{label}: {column}={value!r} does not resolve"
            for row in rows
            if (value := _key(row.get(column))) and value not in allowed
        }
    )


def image_archive_violations(root: Path) -> tuple[dict[str, str], list[str]]:
    """Return each archived image's sha256 by member name, and the archive's own violations.

    SHA256SUMS covers the archive as one file, so each image is checked here.
    """
    violations: list[str] = []
    image_digests: dict[str, str] = {}
    if (root / IMAGES_ARCHIVE).is_file():
        with zipfile.ZipFile(root / IMAGES_ARCHIVE) as bundle:
            names = bundle.namelist()
            # A duplicate name extracts as whichever copy comes last, so reusers may see another image.
            if len(names) != len(set(names)):
                violations.append(f"{IMAGES_ARCHIVE}: duplicate member names")
            for name in names:
                payload = bundle.read(name)
                image_digests[name] = hashlib.sha256(payload).hexdigest()
                member = PurePosixPath(name)
                if member.parent != PurePosixPath("images") or member.stem != image_digests[name]:
                    violations.append(f"{IMAGES_ARCHIVE}: {name} is not named images/<its sha256>")
                violations += [
                    f"{member.name}: EXIF tag 0x{tag:04X} outside the allowlist"
                    for tag in exif_violations(io.BytesIO(payload))
                ]
    else:
        violations.append(f"{IMAGES_ARCHIVE} is missing")
    return image_digests, violations


def verify(root: Path) -> list[str]:
    """Run every verification check over the built directory and return the violations."""
    violations: list[str] = []

    text_suffixes = {CSV_SUFFIX, ".json", ".md", ".txt", ".cff"}
    for path in iter_archive_files(root):
        suffix = path.suffix.lower()
        if suffix in text_suffixes:
            violations += [
                f"{path.name}: leaked value {value!r}" for value in forbidden_values(path.read_text("utf-8"))
            ]
        if suffix == CSV_SUFFIX:
            # Check the header row itself: DictReader yields nothing for a header-only table.
            violations += [
                f"{path.name}: forbidden column {name!r}" for name in forbidden_column_names(read_csv_header(path))
            ]
        if suffix == PARQUET_SUFFIX:
            table = pq.read_table(path)
            violations += [
                f"{path.name}: forbidden column {name!r}" for name in forbidden_column_names(table.schema.names)
            ]
            # Parquet is compressed; scan cell values, not file bytes.
            violations += [
                f"{path.name}: leaked value {value!r}" for value in forbidden_values(parquet_cell_text(table))
            ]

    image_digests, archive_problems = image_archive_violations(root)
    violations += archive_problems

    records = read_parquet(root / "records.parquet")
    manifest = read_csv(root / "manifest.csv")
    materials_used = read_parquet(root / "record_materials.parquet")
    record_ids = {_key(row["id"]) for row in records}

    for row in manifest:
        if row["file"] not in image_digests:
            violations.append(f"manifest: {row['file']} is not in {IMAGES_ARCHIVE}")
        elif image_digests[row["file"]] != row["sha256"]:
            violations.append(f"manifest: sha256 of {row['file']} does not match the archived file")
    # And the other way round: an image nobody references is an unattributed publication.
    manifest_files = {row["file"] for row in manifest}
    violations += [
        f"images: {name} is not listed in manifest.csv" for name in sorted(image_digests.keys() - manifest_files)
    ]
    violations += missing_references(manifest, "record_id", record_ids, "manifest")
    violations += missing_references(records, "parent_id", record_ids, "records")
    violations += missing_references(
        records, "product_type_id", _ids(root / "reference/product_types.parquet"), "records"
    )
    violations += missing_references(materials_used, "product_id", record_ids, "record_materials")
    violations += missing_references(
        materials_used, "material_id", _ids(root / "reference/materials.parquet"), "record_materials"
    )
    categories = read_parquet(root / "reference/categories.parquet")
    category_ids = {_key(row["id"]) for row in categories}
    violations += missing_references(
        categories, "taxonomy_id", _ids(root / "reference/taxonomies.parquet"), "categories"
    )
    violations += missing_references(categories, "supercategory_id", category_ids, "categories")
    violations += checksum_violations(root)
    violations += croissant_violations(root)
    return violations


def croissant_violations(root: Path) -> list[str]:
    """Return one message per croissant.json problem: a stale checksum, or what mlcroissant rejects."""
    import mlcroissant as mlc  # noqa: PLC0415  # seconds to import; only this check needs it

    path = root / "croissant.json"
    violations = []
    for entry in json.loads(path.read_text(encoding="utf-8"))["distribution"]:
        # Only file objects carry a digest; the image file set relies on manifest.csv.
        if (expected := entry.get("sha256")) is None:
            continue
        target = root / entry["contentUrl"]
        if not target.is_file() or file_sha256(target) != expected:
            violations.append(f"croissant.json: sha256 of {entry['contentUrl']} does not match the file")
    try:
        mlc.Dataset(jsonld=path)
    except mlc.ValidationError as error:
        violations += [f"croissant.json: {line.strip()}" for line in str(error).splitlines() if line.strip()]
    return violations


def _ids(path: Path) -> set[str]:
    """Return the ``id`` column of a reference table as a set of comparison keys."""
    return {_key(row["id"]) for row in read_parquet(path)}


def parquet_cell_text(table: pa.Table) -> str:
    """Return every non-null cell value of *table*, one per line.

    One per line so an IPv4 or IPv6 match cannot be manufactured by two adjacent cells
    running together.
    """
    return "\n".join(str(value) for column in table.columns for value in column.to_pylist() if value is not None)


### Human-review extracts (written to the build directory, excluded from the archive) ###
EXCLUSION_HEADER = ("id", "name", "owner", "rule", "detail")


def write_review_extracts(
    root: Path,
    records: Sequence[dict[str, Any]],
    manifest: Sequence[dict[str, Any]],
    exclusions: Sequence[Mapping[str, Any]] = (),
) -> None:
    """Write the extracts a human has to read before the release is published.

    The exclusion list is here rather than in the archive: a record dropped from
    a release is not part of it, but a maintainer still has to be able to see what went and
    why. A silently dropped record reads as "we never collected it".
    """
    review = root / REVIEW_DIR
    review.mkdir(parents=True, exist_ok=True)

    notes = []
    for record in records:
        notes.extend(
            f"record {record['id']}\t{field_name}\t{value}"
            for field_name in ("name", "description", "brand", "model")
            if (value := record.get(field_name))
        )
        notes.extend(
            f"record {record['id']}\tcircularity.{key}\t{value}"
            for key, value in (record.get("circularity_properties") or {}).items()
            if value
        )
    (review / "free-text-notes.tsv").write_text("".join(f"{line}\n" for line in notes), encoding="utf-8")

    rows = []
    with zipfile.ZipFile(root / IMAGES_ARCHIVE) as bundle:
        for entry in manifest:
            with bundle.open(entry["file"]) as image:
                reasons = provenance_flags(image, entry["width"], entry["height"])
            if reasons:
                rows.append((entry["file"], entry["record_id"], "; ".join(reasons)))
    write_csv(review / "provenance-candidates.csv", ("file", "record_id", "reasons"), rows)
    write_csv(
        review / "excluded-records.csv",
        EXCLUSION_HEADER,
        ([entry[name] for name in EXCLUSION_HEADER] for entry in exclusions),
    )


# Aspect ratios a hand-held or bench camera actually produces, either orientation.
_CAMERA_ASPECT_RATIOS = (4 / 3, 3 / 2, 16 / 9, 1.0)
_ASPECT_TOLERANCE = 0.02
_UNIFORM_BORDER_STDDEV = 6.0


def provenance_flags(path: Path | IO[bytes], width: int, height: int) -> list[str]:
    """Return reasons why *path* may not be an in-house teardown photograph.

    Heuristics only, and loose: this surfaces candidates for a
    third-party-copyright read-through, it does not adjudicate any of them.
    """
    reasons = []
    ratio = max(width, height) / min(width, height) if min(width, height) else 0
    if not any(abs(ratio - candidate) <= _ASPECT_TOLERANCE for candidate in _CAMERA_ASPECT_RATIOS):
        reasons.append(f"unusual aspect ratio {ratio:.3f}")
    try:
        with PILImage.open(path) as img:
            tags = exif_tags(img)
            has_camera = bool(tags.get(0x010F) or tags.get(0x0110))
            border = _border_stddev(img)
    except AttributeError, ValueError, OSError, TypeError:
        return [*reasons, "unreadable image"]
    if not has_camera:
        reasons.append("no camera make/model in EXIF")
    if border is not None and border < _UNIFORM_BORDER_STDDEV:
        reasons.append(f"uniform background (border stddev {border:.1f})")
    return reasons


def _border_stddev(img: PILImage.Image) -> float | None:
    """Return the greyscale standard deviation of the image border, or None if unreadable."""
    thumb = img.convert("L").resize((64, 64))
    pixels = list(thumb.tobytes())
    border = [
        pixels[row * 64 + column] for row in range(64) for column in range(64) if row in (0, 63) or column in (0, 63)
    ]
    return statistics.pstdev(border) if border else None


### Inventory (read-only dry run) ###
INVENTORY_HEADER = (
    "username",
    "shared",
    "terms_version",
    "consenting",
    "in_scope",
    "excluded",
    "base_products",
    "components",
    "records",
    "images",
    "brand_pct",
    "model_pct",
    "description_pct",
    "component_type_pct",
    "component_mass_pct",
    "component_geometry_pct",
    "component_image_pct",
)


def _pct(count: int, total: int) -> str:
    """Return a one-decimal completeness percentage, or blank when there is nothing to divide."""
    return "" if total == 0 else f"{100 * count / total:.1f}"


def summarise_owner(
    username: str,
    terms_version: object,
    products: Sequence[dict[str, Any]],
    imaged_product_ids: set[int],
    in_scope_ids: set[int] = frozenset(),  # ty: ignore[invalid-parameter-default]
) -> dict[str, Any]:
    """Summarise one account's records: counts, what a build would take, and completeness.

    Completeness is reported over *all* the account's records, not just the releasable ones:
    aggregate counts are facts about the records rather than republication of them, so the
    paper can cite them whether or not the records themselves can be published.
    """
    base = [row for row in products if row["parent_id"] is None]
    components = [row for row in products if row["parent_id"] is not None]
    geometry = ("height_cm", "width_cm", "depth_cm")
    in_scope = sum(1 for row in products if row["id"] in in_scope_ids)
    return {
        "username": username,
        "shared": "yes" if username in SHARED_ACCOUNTS else "no",
        "terms_version": "" if terms_version is None else terms_version,
        "consenting": "yes" if has_release_consent(terms_version) else "no",
        "in_scope": in_scope,
        "excluded": len(products) - in_scope,
        "base_products": len(base),
        "components": len(components),
        "records": len(products),
        "images": sum(1 for row in products if row["id"] in imaged_product_ids),
        "brand_pct": _pct(sum(1 for row in base if row["brand"]), len(base)),
        "model_pct": _pct(sum(1 for row in base if row["model"]), len(base)),
        "description_pct": _pct(sum(1 for row in base if row["description"]), len(base)),
        "component_type_pct": _pct(sum(1 for row in components if row["product_type_id"] is not None), len(components)),
        "component_mass_pct": _pct(sum(1 for row in components if row["weight_g"] is not None), len(components)),
        "component_geometry_pct": _pct(
            sum(1 for row in components if all(row[name] is not None for name in geometry)), len(components)
        ),
        "component_image_pct": _pct(sum(1 for row in components if row["id"] in imaged_product_ids), len(components)),
    }


def render_inventory_csv(rows: Sequence[dict[str, Any]]) -> str:
    """Render inventory rows as CSV text, so one command feeds both scoping and the paper."""
    buffer = io.StringIO()
    writer = csv.DictWriter(buffer, fieldnames=INVENTORY_HEADER, lineterminator="\n")
    writer.writeheader()
    writer.writerows(rows)
    return buffer.getvalue()


async def collect_inventory(session: AsyncSession, rules: SelectionRules) -> list[dict[str, Any]]:
    """Return one summary row per account holding records, sorted by username.

    Every account is reported, not only the ones a build would select: the point is to show
    what is being left out as well as what is going in. The same ``select_records`` a build
    uses decides the in-scope counts, so the report cannot disagree with the build.
    """
    # NOTE: aggregates in Python; n is a few thousand. Push into SQL if that outgrows one process.
    products: dict[Any, list[dict[str, Any]]] = defaultdict(list)
    for row in (await session.execute(select(*PRODUCT_COLUMNS))).all():
        values = dict(row._mapping)  # noqa: SLF001  # documented SQLAlchemy Row accessor
        # Keep owner_id in the row: select_records reads it.
        products[values["owner_id"]].append(values)

    imaged_product_ids = {
        parent_id
        for (parent_id,) in (
            await session.execute(
                select(Image.parent_id).where(Image.parent_type == MediaParentType.PRODUCT).distinct()
            )
        ).all()
    }

    owners = await load_owners(session)
    selected, exclusions = select_records(
        [record for owner_records in products.values() for record in owner_records], owners, rules
    )
    log_exclusion_tally(exclusions)
    in_scope_ids = {record["id"] for record in selected}
    rows = [
        summarise_owner(
            owner["username"] or f"<no username: {user_id}>",
            owner["terms_version"],
            products[user_id],
            imaged_product_ids,
            in_scope_ids,
        )
        for user_id, owner in owners.items()
        if products[user_id]
    ]
    rows.sort(key=lambda row: row["username"])
    return [*rows, _inventory_total(rows)]


def _inventory_total(rows: Sequence[dict[str, Any]]) -> dict[str, Any]:
    """Return the TOTAL row: counts summed, percentages recomputed over the pooled rows."""
    counted = ("in_scope", "excluded", "base_products", "components", "records", "images")
    total = {"username": "TOTAL", "shared": "", "terms_version": "", "consenting": ""} | {
        name: sum(row[name] for row in rows) for name in counted
    }
    for name in INVENTORY_HEADER:
        if name.endswith("_pct"):
            base = "components" if name.startswith("component_") else "base_products"
            weighted = sum(float(row[name]) * row[base] for row in rows if row[name] != "")
            total[name] = _pct(0, 0) if total[base] == 0 else f"{weighted / total[base]:.1f}"
    return total


async def _read_inventory(rules: SelectionRules) -> list[dict[str, Any]]:
    """Open a session, collect the inventory, and always dispose the engine."""
    try:
        async with async_session_context() as session:
            return await collect_inventory(session, rules)
    finally:
        await close_async_engine()


def inventory(destination: Path | None, rules: SelectionRules = SelectionRules()) -> None:
    """Report what a release would contain and exit without writing an archive.

    Read-only by construction: it needs no pseudonymisation salt, takes no owner selection,
    and writes nothing but the summary it is asked for.
    """
    report = render_inventory_csv(asyncio.run(_read_inventory(rules)))
    if destination is None:
        sys.stdout.write(report)
        return
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_text(report, encoding="utf-8")
    logger.info("Wrote inventory to %s.", destination)


### Build ###
async def build(out: Path, rules: SelectionRules, salt: str, meta: ReleaseMetadata) -> None:
    """Build the release directory, then verify it."""
    reject_shared_accounts(rules.owner_usernames)
    if out.exists() and any(out.iterdir()):  # noqa: ASYNC240  # local filesystem, before any I/O work
        # export_images only adds files, so leftovers would be checksummed and published.
        msg = f"{out} is not empty. Point --out at a new directory, or remove this one yourself."
        raise SystemExit(msg)
    out.mkdir(parents=True, exist_ok=True)  # noqa: ASYNC240
    try:
        await _build(out, rules, salt, meta)
    finally:
        await close_async_engine()


async def _build(out: Path, rules: SelectionRules, salt: str, meta: ReleaseMetadata) -> None:
    """Export, render and verify; ``build`` owns the engine lifecycle around it."""
    async with async_session_context() as session:
        owners = await load_owners(session)
        check_owner_selection(rules, owners)
        selected, exclusions = select_records(await load_records(session), owners, rules)
        records = pseudonymise_owners(selected, salt)
        record_ids = {row["id"] for row in records}
        record_materials = await export_record_materials(session, record_ids)
        manifest = await export_images(session, record_ids, out / IMAGES_ARCHIVE)
        await export_reference_data(session, out / "reference")

    log_exclusion_tally(exclusions)
    if not records:
        msg = "Every record was excluded; nothing to publish. Run --inventory to see why."
        raise SystemExit(msg)

    write_parquet(out / "records.parquet", RECORDS_SCHEMA, records)
    write_parquet(out / "record_materials.parquet", RECORD_MATERIALS_SCHEMA, record_materials)
    write_csv(out / MANIFEST_FILE, MANIFEST_HEADER, ([row[name] for name in MANIFEST_HEADER] for row in manifest))

    # Read back from the frozen table, so the scope text names what the archive ships.
    type_labels = {
        row["id"]: product_type_label(row["name"], row["description"])
        for row in read_parquet(out / "reference/product_types.parquet")
    }
    classes, untyped = tally_product_classes(records, type_labels)
    meta = replace(meta, product_classes=classes, untyped_products=untyped)

    created = [row["created_at"] for row in records if row["created_at"]]
    stats = BuildStats(
        records=len(records),
        images=len(manifest),
        owners=len({row["owner_pseudonym"] for row in records}),
        collection_start=min(created, default=None),
        collection_end=max(created, default=None),
    )
    write_artefacts(out, meta, stats, Counter(row["owner_pseudonym"] for row in records))
    write_review_extracts(out, records, manifest, exclusions)
    write_checksums(out)

    violations = verify(out)
    if violations:
        for violation in violations:
            logger.error("VERIFICATION FAILURE: %s", violation)
        msg = f"{len(violations)} verification failure(s); the release is not publishable."
        raise SystemExit(msg)

    logger.info("Built %d records and %d images in %s.", stats.records, stats.images, out)
    logger.info("Read %s/%s before publishing; it is excluded from the archive.", out, REVIEW_DIR)


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse command-line arguments."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--owner",
        action="append",
        metavar="USERNAME",
        help=(
            "narrow the release to these accounts, within the consenting set; repeat for several. "
            "Omitted, every account that accepted the contributor terms is in scope."
        ),
    )
    parser.add_argument(
        "--exclude-owner", action="append", metavar="USERNAME", default=None, help="drop this account's records"
    )
    parser.add_argument(
        "--exclude-product",
        action="append",
        type=int,
        metavar="ID",
        default=None,
        help="drop this product and everything under it",
    )
    parser.add_argument(
        "--exclude-name-word",
        action="append",
        metavar="WORD",
        default=None,
        help=(
            "also drop records whose name starts or ends with this word; repeat for several. "
            f"Defaults: {', '.join(sorted(DEFAULT_EXCLUDED_NAME_WORDS))}"
        ),
    )
    parser.add_argument("--no-name-filter", action="store_true", help="keep records whose names look like scratch work")
    parser.add_argument(
        "--inventory",
        action="store_true",
        help="report what a release would contain, for every account, and exit without writing one",
    )
    parser.add_argument(
        "--inventory-out",
        type=Path,
        default=None,
        metavar="PATH",
        help="write the --inventory report here instead of to stdout",
    )
    parser.add_argument("--out", type=Path, default=Path("dist/dataset-release"), help="output directory")
    parser.add_argument(
        "--credit",
        action="append",
        metavar="NAME",
        default=None,
        help=(
            "name a lab contributor in the dataset CITATION.cff; repeat for several. Editorial, "
            f"decided per release; replaces the default ({', '.join(ReleaseMetadata.named_lab_contributors)}). "
            'Pass --credit "" to name nobody.'
        ),
    )
    parser.add_argument("--version", default=ReleaseMetadata.version, help="dataset version")
    parser.add_argument(
        "--doi",
        default=ReleaseMetadata.doi,
        help="DOI reserved on the Zenodo draft; the deposit refuses a build without one",
    )
    parser.add_argument(
        "--software-doi",
        default=ReleaseMetadata.software_version_doi,
        help="version DOI of the R9lab release the data was exported from (provenance link)",
    )
    parser.add_argument(
        "--pseudonym-salt",
        default=None,
        help=(
            f"salt for owner pseudonyms. Prefer ${PSEUDONYM_SALT_ENV}, which wins over this flag and "
            "keeps the salt out of the shell history and the process list; otherwise the salt is read "
            "from secrets/<env>/dataset_pseudonym_salt"
        ),
    )
    return parser.parse_args(argv)


def selection_rules(args: argparse.Namespace) -> SelectionRules:
    """Build the selection rules from parsed arguments."""
    words = (
        frozenset() if args.no_name_filter else DEFAULT_EXCLUDED_NAME_WORDS | frozenset(args.exclude_name_word or ())
    )
    return SelectionRules(
        owner_usernames=frozenset(args.owner or ()),
        excluded_owner_usernames=frozenset(args.exclude_owner or ()),
        excluded_product_ids=frozenset(args.exclude_product or ()),
        excluded_name_words=words,
    )


def main() -> None:
    """Build a dataset release from the command line."""
    args = parse_args()
    rules = selection_rules(args)
    if args.inventory:
        # Reads and reports only; no salt needed.
        inventory(args.inventory_out, rules)
        return
    for flag, value in (("--doi", args.doi), ("--software-doi", args.software_doi)):
        if not DOI_PATTERN.fullmatch(value):
            sys.exit(f"{flag} {value!r} is not a bare DOI such as 10.5281/zenodo.1234567")
    if args.software_doi.casefold() == PLACEHOLDER_DOI.casefold():
        sys.exit("--software-doi is required: provenance must pin one frozen software release")
    meta = ReleaseMetadata(version=args.version, doi=args.doi, software_version_doi=args.software_doi)
    if args.credit is not None:
        meta = replace(meta, named_lab_contributors=tuple(name for name in args.credit if name))
    salt = read_pseudonym_salt(args.pseudonym_salt)
    meta = replace(meta, pseudonym_salt_fingerprint=check_salt_fingerprint(salt))
    asyncio.run(build(args.out, rules, salt, meta))


if __name__ == "__main__":
    main()
