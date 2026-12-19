"""Unit tests for the Zenodo deposit script, with no network involved."""

from typing import TYPE_CHECKING, Any

import httpx
import pytest

from scripts import zenodo_deposit as zenodo
from scripts.build_dataset_release import (
    CROISSANT_FILES,
    BuildStats,
    ReleaseMetadata,
    render_citation_cff,
    render_croissant,
)
from scripts.zenodo_deposit import (
    build_metadata,
    deposit,
    fetch_deposition,
    main,
    publish,
    read_citation,
    read_croissant,
    release_files,
    upload_files,
)

if TYPE_CHECKING:
    from collections.abc import Sequence
    from pathlib import Path

DROPPED = httpx.ConnectError("the connection dropped")
DIGESTS = dict.fromkeys(CROISSANT_FILES, "0" * 64)


def _release_dir(tmp_path: Path) -> Path:
    """Return a directory holding the files ``release_files`` reads before verifying."""
    root = tmp_path / "release"
    root.mkdir()
    (root / "README.md").write_text("a release\n", encoding="utf-8")
    (root / "croissant.json").write_text('{"identifier": "https://doi.org/10.5281/zenodo.1234567"}', encoding="utf-8")
    (root / "SHA256SUMS").write_text("abc  README.md\n", encoding="utf-8")
    return root


def test_release_files_refuses_a_directory_that_fails_verification(tmp_path, monkeypatch) -> None:
    """A published Zenodo file can never be changed, so the upload re-runs verification."""
    monkeypatch.setattr(zenodo, "verify", lambda _root: ["images/a.jpg: EXIF tag 0x8825 outside the allowlist"])
    with pytest.raises(SystemExit, match="refusing to upload"):
        release_files(_release_dir(tmp_path))


def test_release_files_returns_the_archive_when_verification_passes(tmp_path, monkeypatch) -> None:
    """A clean directory uploads, review extracts excluded as before."""
    monkeypatch.setattr(zenodo, "verify", lambda _root: [])
    root = _release_dir(tmp_path)
    names = sorted(path.name for path in release_files(root))
    assert names == ["README.md", "SHA256SUMS", "croissant.json"]


def test_release_files_reports_a_missing_file_before_verifying(tmp_path, monkeypatch) -> None:
    """An incomplete directory gets the specific error, not a verification traceback."""
    monkeypatch.setattr(zenodo, "verify", lambda _root: [])
    root = tmp_path / "release"
    root.mkdir()
    with pytest.raises(SystemExit, match="Missing release files"):
        release_files(root)


def test_upload_retries_a_dropped_connection(tmp_path, monkeypatch) -> None:
    """A part-uploaded release is worse than a failed one, so a flaky PUT is retried."""
    monkeypatch.setattr(zenodo.time, "sleep", lambda _seconds: None)
    attempts = []

    def handler(request: httpx.Request) -> httpx.Response:
        attempts.append(request.url.path)
        if len(attempts) < zenodo.UPLOAD_ATTEMPTS:
            raise DROPPED
        return httpx.Response(201, json={})

    path = tmp_path / "records.parquet"
    path.write_bytes(b"data")
    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        upload_files(client, "https://zenodo.test/bucket", tmp_path, [path])
    assert len(attempts) == zenodo.UPLOAD_ATTEMPTS


def test_upload_gives_up_after_the_last_attempt(tmp_path, monkeypatch) -> None:
    """Retrying forever would hide a broken token or a deleted bucket."""
    monkeypatch.setattr(zenodo.time, "sleep", lambda _seconds: None)

    def handler(_request: httpx.Request) -> httpx.Response:
        raise DROPPED

    path = tmp_path / "records.parquet"
    path.write_bytes(b"data")
    with (
        httpx.Client(transport=httpx.MockTransport(handler)) as client,
        pytest.raises(httpx.ConnectError),
    ):
        upload_files(client, "https://zenodo.test/bucket", tmp_path, [path])


def test_fetch_deposition_reads_an_existing_draft() -> None:
    """Reusing a draft's bucket is what stops a retried run leaving orphan drafts behind."""
    seen = []

    def handler(request: httpx.Request) -> httpx.Response:
        seen.append(request.url.path)
        return httpx.Response(200, json={"id": 42, "links": {"bucket": "https://zenodo.test/bucket"}})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client:
        deposition = fetch_deposition(client, "https://zenodo.test/api", 42)
    assert seen == ["/api/deposit/depositions/42"]
    assert deposition["links"]["bucket"] == "https://zenodo.test/bucket"


def test_deposition_flag_uploads_into_the_named_draft(tmp_path, monkeypatch) -> None:
    """--deposition without --publish reuses that draft instead of creating another."""
    captured: dict[str, Any] = {}
    monkeypatch.setattr(zenodo, "deposit", lambda *_args, **kwargs: captured.update(kwargs))
    monkeypatch.setattr("sys.argv", ["zenodo_deposit", "--dir", str(tmp_path), "--deposition", "42"])
    main()
    assert captured["deposition_id"] == 42


def test_metadata_is_read_from_the_built_release(tmp_path) -> None:
    """The DOI record describes the archive it holds, not the script's defaults."""
    meta = ReleaseMetadata(
        version="1.1", product_classes=(("Coffee machines", 4),), software_version_doi="10.5281/zenodo.111"
    )
    (tmp_path / "croissant.json").write_text(
        render_croissant(meta, BuildStats(records=4), DIGESTS, ["image/jpeg"]), encoding="utf-8"
    )

    metadata = build_metadata({"authors": []}, read_croissant(tmp_path))

    assert metadata["title"] == f"{meta.title} v1.1"
    assert metadata["version"] == "1.1"
    assert "Coffee machines" in metadata["description"]
    assert "Coffee machines" in metadata["keywords"]
    assert metadata["related_identifiers"][0]["identifier"] == "10.5281/zenodo.111"


def _placeholder_build(tmp_path: Path) -> Path:
    """Return a release directory whose artefacts still carry the build's placeholder DOI."""
    root = _release_dir(tmp_path)
    meta = ReleaseMetadata(software_version_doi="10.5281/zenodo.111")
    (root / "croissant.json").write_text(
        render_croissant(meta, BuildStats(records=1), DIGESTS, ["image/jpeg"]), encoding="utf-8"
    )
    return root


def test_deposit_refuses_a_build_that_still_holds_the_placeholder_doi(tmp_path, monkeypatch) -> None:
    """A published record keeps its files forever, so a placeholder DOI never leaves the host."""
    monkeypatch.setattr(zenodo, "verify", lambda _root: [])

    def no_network(_sandbox: bool) -> str:  # noqa: FBT001  # mirrors read_token
        msg = "the deposit got past the placeholder check"
        raise AssertionError(msg)

    monkeypatch.setattr(zenodo, "read_token", no_network)
    with pytest.raises(SystemExit, match="placeholder DOI"):
        deposit(_placeholder_build(tmp_path), sandbox=True, deposition_id=42)


def test_zenodo_creators_are_the_citation_file_authors(tmp_path) -> None:
    """A --credit name in CITATION.cff is a creator on the Zenodo record too."""
    meta = ReleaseMetadata(named_lab_contributors=("Ada Lovelace",), software_version_doi="10.5281/zenodo.111")
    (tmp_path / "CITATION.cff").write_text(render_citation_cff(meta), encoding="utf-8")
    (tmp_path / "croissant.json").write_text(
        render_croissant(meta, BuildStats(records=1), DIGESTS, ["image/jpeg"]), encoding="utf-8"
    )

    creators = build_metadata(read_citation(tmp_path), read_croissant(tmp_path))["creators"]

    assert [creator["name"] for creator in creators] == ["Van Lierde, Simon", "Donati, Franco", "Lovelace, Ada"]
    assert creators[0]["orcid"] == "0009-0006-6953-909X"
    assert "orcid" not in creators[2]
    assert {creator["affiliation"] for creator in creators} == {meta.affiliation}


def test_an_upload_names_the_draft_whose_doi_the_build_carries(tmp_path, monkeypatch) -> None:
    """A fresh draft gets a DOI the build cannot have, so an upload always names its draft."""
    monkeypatch.setattr("sys.argv", ["zenodo_deposit", "--dir", str(tmp_path)])
    with pytest.raises(SystemExit, match="--deposition"):
        main()


RESERVED = {"prereserve_doi": {"doi": "10.5281/zenodo.1234567"}}
RELEASE_NAMES = ["README.md", "SHA256SUMS", "croissant.json"]


def _fake_zenodo(
    monkeypatch,
    draft_metadata: dict[str, Any],
    *,
    held: Sequence[str] = (),
    after_put: dict[str, Any] | None = None,
) -> list[str]:
    """Serve one draft to the deposit script and return the requests it sent, as "METHOD path".

    *held* names the files already in the draft; *after_put* is the metadata the update returns.
    """
    monkeypatch.setattr(zenodo, "verify", lambda _root: [])
    monkeypatch.setattr(zenodo, "read_token", lambda _sandbox: "token")
    sent: list[str] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(f"{request.method} {request.url.path}")
        updated = request.method == "PUT" and request.url.path.endswith("/42") and after_put is not None
        return httpx.Response(
            200,
            json={
                "id": 42,
                "metadata": after_put if updated else draft_metadata,
                "files": [{"filename": name} for name in held],
                "links": {"bucket": "https://zenodo.test/bucket", "html": "https://zenodo.test/42"},
            },
        )

    real_client = httpx.Client
    monkeypatch.setattr(
        zenodo.httpx, "Client", lambda **kwargs: real_client(transport=httpx.MockTransport(handler), **kwargs)
    )
    return sent


def test_deposit_refuses_a_draft_reserved_under_another_doi(tmp_path, monkeypatch) -> None:
    """Files that cite one DOI must not land in a record that resolves under another."""
    sent = _fake_zenodo(monkeypatch, {"prereserve_doi": {"doi": "10.5281/zenodo.7654321"}})
    with pytest.raises(SystemExit, match=r"10\.5281/zenodo\.7654321"):
        deposit(_release_dir(tmp_path), sandbox=True, deposition_id=42)
    assert sent == ["GET /api/deposit/depositions/42"]


def test_deposit_refuses_a_draft_with_no_reserved_doi(tmp_path, monkeypatch) -> None:
    """Zenodo mints a fresh DOI at publish when none is reserved, and the files would not cite it."""
    sent = _fake_zenodo(monkeypatch, {})
    with pytest.raises(SystemExit, match="no reserved DOI"):
        deposit(_release_dir(tmp_path), sandbox=True, deposition_id=42)
    assert sent == ["GET /api/deposit/depositions/42"]


def test_release_files_refuses_more_files_than_a_zenodo_record_takes(tmp_path, monkeypatch) -> None:
    """Zenodo stops at 100 files per record; finding out halfway through an upload is too late."""
    monkeypatch.setattr(zenodo, "verify", lambda _root: [])
    root = _release_dir(tmp_path)
    for index in range(98):
        (root / f"extra-{index}.txt").write_text("x\n", encoding="utf-8")
    with pytest.raises(SystemExit, match="101 files"):
        release_files(root)


def test_release_files_refuses_the_placeholder_doi_in_any_case(tmp_path, monkeypatch) -> None:
    """DOIs are case-insensitive, so a lowercased placeholder is still a placeholder."""
    monkeypatch.setattr(zenodo, "verify", lambda _root: [])
    root = _release_dir(tmp_path)
    (root / "croissant.json").write_text('{"identifier": "https://doi.org/10.5281/zenodo.xxxxxxx"}', encoding="utf-8")
    with pytest.raises(SystemExit, match="placeholder DOI"):
        release_files(root)


def test_deposit_uploads_into_a_draft_reserved_under_the_cited_doi(tmp_path, monkeypatch) -> None:
    """DOIs are case-insensitive, so a reservation in upper case still matches the files."""
    monkeypatch.setattr(zenodo, "build_metadata", lambda *_args: {})
    monkeypatch.setattr(zenodo, "read_citation", lambda _directory: {})
    reserved = {"prereserve_doi": {"doi": "10.5281/ZENODO.1234567"}}
    sent = _fake_zenodo(monkeypatch, reserved, held=["README.md"], after_put=reserved)
    deposit(_release_dir(tmp_path), sandbox=True, deposition_id=42)
    assert sent[-1] == "PUT /api/deposit/depositions/42"
    assert sorted(path.rsplit("/", 1)[-1] for path in sent if "/bucket/" in path) == RELEASE_NAMES


def test_deposit_stops_when_the_metadata_update_drops_the_reserved_doi(tmp_path, monkeypatch) -> None:
    """The metadata PUT replaces the draft's metadata, and a lost reservation must not reach --publish."""
    monkeypatch.setattr(zenodo, "build_metadata", lambda *_args: {})
    monkeypatch.setattr(zenodo, "read_citation", lambda _directory: {})
    _fake_zenodo(monkeypatch, RESERVED, after_put={})
    with pytest.raises(SystemExit, match="no reserved DOI"):
        deposit(_release_dir(tmp_path), sandbox=True, deposition_id=42)


def test_deposit_refuses_a_draft_holding_files_not_in_the_release(tmp_path, monkeypatch) -> None:
    """A "New version" draft starts with the previous version's files; they must not ship again."""
    sent = _fake_zenodo(monkeypatch, RESERVED, held=["README.md", "images-v0.zip"])
    with pytest.raises(SystemExit, match=r"not in this release: images-v0\.zip\. Delete them"):
        deposit(_release_dir(tmp_path), sandbox=True, deposition_id=42)
    assert sent == ["GET /api/deposit/depositions/42"]


@pytest.mark.parametrize(
    ("draft_metadata", "held", "error"),
    [
        ({}, RELEASE_NAMES, "no reserved DOI"),
        ({"prereserve_doi": {"doi": "10.5281/zenodo.7654321"}}, RELEASE_NAMES, "reserved 10.5281/zenodo.7654321"),
        (RESERVED, [*RELEASE_NAMES, "old.parquet"], "not in this release: old.parquet"),
        (RESERVED, ["README.md"], "lacks SHA256SUMS, croissant.json"),
    ],
    ids=["no-reserved-doi", "other-doi", "stray-file", "missing-file"],
)
def test_publish_checks_the_draft_before_it_prompts(tmp_path, monkeypatch, draft_metadata, held, error) -> None:
    """Publishing is irreversible, so the draft is checked against the release before the prompt."""

    def prompted(_prompt: str) -> str:
        msg = "publish prompted before checking the draft"
        raise AssertionError(msg)

    monkeypatch.setattr("builtins.input", prompted)
    sent = _fake_zenodo(monkeypatch, draft_metadata, held=held)
    with pytest.raises(SystemExit, match=error):
        publish(_release_dir(tmp_path), sandbox=True, deposition_id=42)
    assert sent == ["GET /api/deposit/depositions/42"]


def test_publish_posts_a_draft_that_matches_the_release(tmp_path, monkeypatch) -> None:
    """A draft holding exactly the release under the cited DOI is published after the prompt."""
    monkeypatch.setattr("builtins.input", lambda _prompt: "42")
    sent = _fake_zenodo(monkeypatch, RESERVED, held=RELEASE_NAMES)
    publish(_release_dir(tmp_path), sandbox=True, deposition_id=42)
    assert sent == ["GET /api/deposit/depositions/42", "POST /api/deposit/depositions/42/actions/publish"]


def test_publish_needs_the_release_directory(monkeypatch) -> None:
    """--publish checks the draft against the local release, so it cannot run without --dir."""
    monkeypatch.setattr("sys.argv", ["zenodo_deposit", "--deposition", "42", "--publish"])
    with pytest.raises(SystemExit, match="--dir is required"):
        main()
