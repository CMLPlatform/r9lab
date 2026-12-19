"""Upload a built dataset release into a Zenodo DRAFT.

A published Zenodo record cannot be withdrawn or have its files changed, so this
fills a *draft* and stops. Publishing is a second invocation with ``--publish``,
which prompts first.

The token is read from ``secrets/<ENVIRONMENT>/zenodo_token`` (or ``/run/secrets`` in a
container), with ``ZENODO_TOKEN`` as an override. It needs the ``deposit:write`` scope,
plus ``deposit:actions`` to publish.

The DOI is part of the files (README, CITATION.cff, croissant.json), so the draft comes
first: create it in the Zenodo web UI, reserve its DOI, build with ``--doi``, then upload
into that draft. A build that still holds the placeholder DOI is refused. From ``backend/``::

    just release-build --out dist/dataset-v1.0 --doi 10.5281/zenodo.1234567 --software-doi ...
    just release-deposit --dir dist/dataset-v1.0 --deposition 1234567
    # inspect the draft in the Zenodo web UI, then:
    just release-deposit --dir dist/dataset-v1.0 --deposition 1234567 --publish
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import time
from pathlib import Path
from typing import TYPE_CHECKING, Any

import httpx
import yaml

from app.core.env import get_secrets_dir
from app.core.logging import setup_logging
from scripts.build_dataset_release import PLACEHOLDER_DOI, REVIEW_DIR, iter_archive_files, verify

if TYPE_CHECKING:
    from collections.abc import Mapping, Sequence

setup_logging()
logger = logging.getLogger(__name__)

ZENODO_API = "https://zenodo.org/api"
ZENODO_SANDBOX_API = "https://sandbox.zenodo.org/api"
TIMEOUT = httpx.Timeout(30.0, read=600.0, write=600.0)
# Zenodo bucket PUTs overwrite the same key, so a retry cannot duplicate a file.
UPLOAD_ATTEMPTS = 3
UPLOAD_BACKOFF_SECONDS = 2.0
# Zenodo's per-record file limit (help.zenodo.org/docs/deposit/manage-files).
ZENODO_MAX_FILES = 100


def read_token(sandbox: bool) -> str:  # noqa: FBT001  # single flag, mirrors the CLI switch
    """Return the Zenodo API token from the environment or the repo secrets convention."""
    if token := os.environ.get("ZENODO_TOKEN"):
        return token
    secrets_dir = get_secrets_dir()
    name = "zenodo_sandbox_token" if sandbox else "zenodo_token"
    token_file = secrets_dir / name if secrets_dir else None
    if token_file and token_file.is_file() and (token := token_file.read_text(encoding="utf-8").strip()):
        return token
    msg = f"No Zenodo token. Set ZENODO_TOKEN or write one to secrets/<env>/{name}."
    raise SystemExit(msg)


def read_croissant(directory: Path) -> dict[str, Any]:
    """Return the built release's croissant.json."""
    return json.loads((directory / "croissant.json").read_text(encoding="utf-8"))


def read_citation(directory: Path) -> dict[str, Any]:
    """Return the built release's CITATION.cff."""
    return yaml.safe_load((directory / "CITATION.cff").read_text(encoding="utf-8"))


def zenodo_creator(author: Mapping[str, str]) -> dict[str, str]:
    """Return one Zenodo creator for a CITATION.cff author entry."""
    name = author.get("name") or f"{author['family-names']}, {author['given-names']}"
    creator = {"name": name, "affiliation": author["affiliation"]}
    if orcid := author.get("orcid"):
        creator["orcid"] = orcid.rsplit("/", 1)[-1]
    return creator


def build_metadata(citation: Mapping[str, Any], croissant: Mapping[str, Any]) -> dict[str, Any]:
    """Return the Zenodo deposition metadata for a built release.

    Everything is read from the release's own files, so the record describes the archive it
    holds: the creators from CITATION.cff (with any --credit names the build added), the
    rest from croissant.json.
    """
    return {
        "title": f"{croissant['name']} v{croissant['version']}",
        "upload_type": "dataset",
        "description": croissant["description"],
        "creators": [zenodo_creator(author) for author in citation["authors"]],
        "license": "cc-by-4.0",
        "access_right": "open",
        "version": croissant["version"],
        "keywords": list(croissant["keywords"]),
        "related_identifiers": [
            {
                # Provenance pins the version DOI, not the concept DOI.
                "identifier": croissant["isBasedOn"].removeprefix("https://doi.org/"),
                "relation": "isDerivedFrom",
                "resource_type": "software",
                "scheme": "doi",
            }
        ],
    }


def release_files(directory: Path) -> list[Path]:
    """Return the files to upload: the published archive, never the review extracts.

    The build verified this directory, but the upload is a separate invocation and the
    directory may have been edited between the two. Verification is re-run here because a
    Zenodo record's files can never be changed once published.
    """
    files = [*iter_archive_files(directory), directory / "SHA256SUMS"]
    missing = [path for path in files if not path.is_file()]
    if missing:
        msg = f"Missing release files: {', '.join(str(path) for path in missing)}"
        raise SystemExit(msg)
    if len(files) > ZENODO_MAX_FILES:
        msg = f"{directory} holds {len(files)} files; a Zenodo record takes at most {ZENODO_MAX_FILES}."
        raise SystemExit(msg)
    if PLACEHOLDER_DOI.casefold() in (directory / "croissant.json").read_text(encoding="utf-8").casefold():
        msg = (
            f"{directory} was built with the placeholder DOI {PLACEHOLDER_DOI}. Reserve the DOI on the "
            "Zenodo draft, rebuild with --doi and --software-doi, and upload into that draft."
        )
        raise SystemExit(msg)
    violations = verify(directory)
    if violations:
        for violation in violations:
            logger.error("Verification failed: %s", violation)
        msg = f"{len(violations)} verification failure(s) in {directory}; refusing to upload."
        raise SystemExit(msg)
    if (directory / REVIEW_DIR).exists():
        logger.info("Excluding %s/ from the upload; it is for human review only.", REVIEW_DIR)
    return files


def fetch_deposition(client: httpx.Client, base: str, deposition_id: int) -> dict[str, Any]:
    """Return the draft the release goes into; a resumed run reuses its bucket."""
    response = client.get(f"{base}/deposit/depositions/{deposition_id}")
    response.raise_for_status()
    return response.json()


def upload_files(client: httpx.Client, bucket_url: str, directory: Path, files: Sequence[Path]) -> None:
    """Upload each file to the deposition bucket under its path relative to *directory*."""
    for path in files:
        name = path.relative_to(directory).as_posix()
        for attempt in range(1, UPLOAD_ATTEMPTS + 1):
            try:
                with path.open("rb") as handle:
                    response = client.put(f"{bucket_url}/{name}", content=handle)
                response.raise_for_status()
            except httpx.HTTPError:
                if attempt == UPLOAD_ATTEMPTS:
                    raise
                delay = UPLOAD_BACKOFF_SECONDS * 2 ** (attempt - 1)
                logger.warning("Upload of %s failed (attempt %d); retrying in %.0fs.", name, attempt, delay)
                time.sleep(delay)
            else:
                break
        logger.info("Uploaded %s", name)


def check_reserved_doi(deposition: Mapping[str, Any], croissant: Mapping[str, Any]) -> None:
    """Refuse a draft whose reserved DOI is missing or is not the one the release files cite.

    Without a reserved DOI, Zenodo mints a new one at publish, which the files would not cite.
    """
    reserved = (deposition.get("metadata", {}).get("prereserve_doi") or {}).get("doi")
    cited = croissant["identifier"].removeprefix("https://doi.org/")
    if not reserved:
        msg = (
            f"Draft {deposition['id']} has no reserved DOI. Reserve the DOI on the draft in the Zenodo "
            "web UI, rebuild with it as --doi, and upload again."
        )
        raise SystemExit(msg)
    if reserved.casefold() != cited.casefold():
        msg = f"Draft {deposition['id']} reserved {reserved}, but the release cites {cited}; stopping."
        raise SystemExit(msg)


def check_draft_files(deposition: Mapping[str, Any], names: set[str], *, complete: bool = False) -> None:
    """Refuse a draft holding a file the release does not, or with *complete*, lacking one.

    A "New version" draft starts with the previous version's files, which would otherwise be
    published alongside this release. Refusing strays also keeps the draft within
    ZENODO_MAX_FILES, which release_files() checked for *names*.
    """
    held = {entry["filename"] for entry in deposition.get("files", [])}
    if strays := sorted(held - names):
        msg = (
            f"Draft {deposition['id']} holds files that are not in this release: {', '.join(strays)}. "
            "Delete them in the Zenodo web UI, then run again."
        )
        raise SystemExit(msg)
    if complete and (missing := sorted(names - held)):
        msg = f"Draft {deposition['id']} lacks {', '.join(missing)}; upload the release again before publishing."
        raise SystemExit(msg)


def deposit(directory: Path, *, sandbox: bool, deposition_id: int) -> dict[str, Any]:
    """Upload the release into an existing draft and set its metadata. Never publishes."""
    base = ZENODO_SANDBOX_API if sandbox else ZENODO_API
    files = release_files(directory)
    croissant = read_croissant(directory)
    headers = {"Authorization": f"Bearer {read_token(sandbox)}"}
    with httpx.Client(headers=headers, timeout=TIMEOUT) as client:
        deposition = fetch_deposition(client, base, deposition_id)
        check_reserved_doi(deposition, croissant)
        check_draft_files(deposition, {path.relative_to(directory).as_posix() for path in files})
        upload_files(client, deposition["links"]["bucket"], directory, files)
        response = client.put(
            f"{base}/deposit/depositions/{deposition_id}",
            json={"metadata": build_metadata(read_citation(directory), croissant)},
        )
        response.raise_for_status()
        # The PUT replaces the draft's metadata; the reservation must survive it.
        check_reserved_doi(response.json(), croissant)
    logger.info(
        "Draft %s ready at %s. Review it, then publish with --publish.", deposition_id, deposition["links"]["html"]
    )
    return response.json()


def publish(directory: Path, *, sandbox: bool, deposition_id: int) -> dict[str, Any]:
    """Publish an existing draft after checking it against the release and a confirmation. Irreversible."""
    base = ZENODO_SANDBOX_API if sandbox else ZENODO_API
    files = release_files(directory)
    croissant = read_croissant(directory)
    headers = {"Authorization": f"Bearer {read_token(sandbox)}"}
    with httpx.Client(headers=headers, timeout=TIMEOUT) as client:
        deposition = fetch_deposition(client, base, deposition_id)
        check_reserved_doi(deposition, croissant)
        check_draft_files(deposition, {path.relative_to(directory).as_posix() for path in files}, complete=True)
        prompt = f"Publish Zenodo deposition {deposition_id}? This cannot be undone. Type the id to confirm: "
        if input(prompt).strip() != str(deposition_id):
            msg = "Aborted; nothing was published."
            raise SystemExit(msg)
        response = client.post(f"{base}/deposit/depositions/{deposition_id}/actions/publish")
        response.raise_for_status()
    record = response.json()
    logger.info("Published: %s", record.get("doi_url") or record.get("doi"))
    return record


def parse_args(argv: Sequence[str] | None = None) -> argparse.Namespace:
    """Parse command-line arguments."""
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument(
        "--dir", type=Path, help="built release directory to upload, or to check the draft against before publishing"
    )
    parser.add_argument(
        "--deposition",
        type=int,
        default=None,
        help="id of the Zenodo draft whose reserved DOI the build carries: upload into it, or publish it",
    )
    parser.add_argument("--sandbox", action="store_true", help="use sandbox.zenodo.org instead of the real archive")
    parser.add_argument(
        "--publish",
        action="store_true",
        help="publish an existing draft. Irreversible, and never implied by a plain deposit run.",
    )
    return parser.parse_args(argv)


def main() -> None:
    """Deposit or publish from the command line."""
    args = parse_args()
    if args.deposition is None:
        msg = "--deposition <draft id> is required: create the draft and reserve its DOI before the build."
        raise SystemExit(msg)
    if args.dir is None:
        msg = "--dir is required: the release to upload, or to check the draft against before publishing."
        raise SystemExit(msg)
    if args.publish:
        publish(args.dir, sandbox=args.sandbox, deposition_id=args.deposition)
        return
    deposit(args.dir, sandbox=args.sandbox, deposition_id=args.deposition)


if __name__ == "__main__":
    main()
