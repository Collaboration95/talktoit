"""V2 activation checks run against canonical staged tables."""

from __future__ import annotations

import json
from pathlib import Path

import duckdb
import pytest

from app.db.schema import SQL_CREATE_TABLES
from app.ingest.compatibility import (
    UnsupportedExportError,
    V2CompatibilityError,
    require_health_data_root,
    require_supported_rows,
    require_v2_compatibility,
    require_well_formed_export,
)
from app.ingest.coordinator import ingest_v2
from app.ingest.parser import ingest as legacy_ingest

pytestmark = pytest.mark.ingest_contract

_SAMPLE = Path(__file__).parent.parent / "fixtures" / "sample.xml"
_STEP = (
    '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Synthetic Watch" '
    'startDate="2024-01-01 00:00:00 +0000" endDate="2024-01-01 00:01:00 +0000" value="3"/>'
)


@pytest.mark.parametrize(
    "document",
    [
        _SAMPLE.read_bytes(),
        b"<HealthData/>",
        b'\xef\xbb\xbf<!-- export --><HealthData locale="en_US"><Unknown/></HealthData>',
        b'<HealthData><Record type="x"',
    ],
    ids=["dtd-sample", "empty", "bom-comment-unknown-child", "truncated-after-root"],
)
def test_root_contract_accepts_health_data_documents(tmp_path, document) -> None:
    """Only the root is decided here; the parser's own pass owns later syntax."""
    export = tmp_path / "export.xml"
    export.write_bytes(document)
    require_health_data_root(export)


@pytest.mark.parametrize(
    ("document", "reason"),
    [
        (f'<HealthData xmlns="urn:example:synthetic">{_STEP}</HealthData>', "root must be"),
        (f'<h:HealthData xmlns:h="urn:example:synthetic">{_STEP}</h:HealthData>', "root must be"),
        (f"<SyntheticExport>{_STEP}</SyntheticExport>", "root must be"),
        ("type,value\nsteps,3\n", "malformed XML"),
        ("", "malformed XML"),
    ],
    ids=["default-namespace", "prefixed-root", "foreign-root", "not-xml", "empty-file"],
)
def test_root_contract_rejects_other_documents_without_echoing_them(
    tmp_path, document, reason
) -> None:
    export = tmp_path / "private-name.xml"
    export.write_text(document)
    with pytest.raises(UnsupportedExportError, match=reason) as caught:
        require_health_data_root(export)
    assert caught.value.__cause__ is None
    for private in ("urn:", "Synthetic", "Record", "steps", "private-name", str(tmp_path)):
        assert private not in str(caught.value)


def test_root_contract_reports_unreadable_files_without_their_path(tmp_path) -> None:
    unreadable = tmp_path / "private-name.xml"
    unreadable.mkdir()  # fails to open like a permission error, even when run as root
    with pytest.raises(UnsupportedExportError, match="could not be read") as caught:
        require_health_data_root(unreadable)
    assert caught.value.__cause__ is None
    assert "private-name" not in str(caught.value)


_NS = 'xmlns:x="urn:example:synthetic"'
_PARENTS = ("records", "workouts", "activity_summaries")


@pytest.mark.parametrize(
    ("document", "rejected"),
    [
        (f"<HealthData {_NS}>{_STEP}{_STEP.replace('<Record ', '<x:Record ')}</HealthData>", True),
        (
            f"<HealthData>{_STEP}"
            + _STEP.replace("<Record ", '<Record xmlns="urn:example:synthetic" ')
            + "</HealthData>",
            True,
        ),
        (f"<HealthData {_NS}>{_STEP}<x:Workout><x:WorkoutEvent/></x:Workout></HealthData>", True),
        (f"<HealthData {_NS}>{_STEP * 3}<!-- c --><x:ActivitySummary/></HealthData>", True),
        (f'<HealthData {_NS}>{_STEP}<x:Extension flag="1"/></HealthData>', False),
        (f"<HealthData {_NS}>{_STEP}<x:Extension><x:Record/></x:Extension></HealthData>", False),
        (f"<HealthData>{_STEP.replace('<Record ', '<Record xmlns="" ')}</HealthData>", False),
    ],
    ids=[
        "prefixed-record",
        "default-namespace-record",
        "prefixed-workout",
        "prefixed-summary-after-rows",
        "namespaced-extension",
        "namespaced-row-inside-extension",
        "undeclared-default-namespace",
    ],
)
def test_both_parsers_reject_exactly_the_namespaced_health_rows(
    tmp_path, document, rejected
) -> None:
    """Rows directly below HealthData must be bare-named; other namespaced content is ignored."""
    export = tmp_path / "private-name.xml"
    export.write_text(document)

    def legacy(path: Path) -> None:
        with duckdb.connect(":memory:") as conn:
            legacy_ingest(path, conn)

    outcomes = []
    for check in (require_well_formed_export, legacy):
        try:
            check(export)
        except UnsupportedExportError as error:
            assert str(error) == (
                "Unsupported export: health data elements must not use an XML namespace"
            )
            outcomes.append(True)
        else:
            outcomes.append(False)
    assert outcomes == [rejected, rejected]


@pytest.mark.parametrize(
    "document",
    [f"<HealthData>{_STEP}<SyntheticOpen></HealthData>", f"<HealthData>{_STEP}<SyntheticOpen>"],
    ids=["mismatched-tag", "truncated-after-rows"],
)
def test_legacy_reports_xml_broken_after_the_root_without_parser_detail(tmp_path, document) -> None:
    export = tmp_path / "private-name.xml"
    export.write_text(document)
    with (
        duckdb.connect(":memory:") as conn,
        pytest.raises(UnsupportedExportError, match="malformed XML export") as caught,
    ):
        legacy_ingest(export, conn)
    assert caught.value.__cause__ is None
    assert caught.value.__suppress_context__
    for private in ("SyntheticOpen", "HealthData", "line", "private-name", str(tmp_path)):
        assert private not in str(caught.value)


@pytest.mark.parametrize("table", ["records", "workouts", "activity_summaries"])
def test_supported_rows_accept_any_single_row_type(table) -> None:
    require_supported_rows({**dict.fromkeys(_PARENTS, 0), table: 1, "total_time_seconds": 0.1})


def test_supported_rows_reject_imports_without_any_parent_row() -> None:
    with pytest.raises(UnsupportedExportError, match="no records, workouts or activity summaries"):
        require_supported_rows({**dict.fromkeys(_PARENTS, 0), "total_time_seconds": 0.1})


def test_adversarial_corpus_manifest_declares_required_safe_outcomes() -> None:
    """The generated non-personal corpus documents every compatibility class."""
    path = Path(__file__).parent.parent / "fixtures" / "ingest_corpus_manifest.json"
    manifest = json.loads(path.read_text())
    assert manifest["version"] == "v1"
    fixtures = {item["name"]: item for item in manifest["fixtures"]}
    assert fixtures["reordered-escaped-record"]["outcome"] == "accept"
    assert fixtures["category-overlap"]["outcome"] == "accept"
    assert fixtures["timestamp-offset"]["outcome"] == "accept"
    assert fixtures["worker-boundary-child"]["outcome"] == "accept"
    assert fixtures["missing-required-field"]["outcome"] == "fallback_or_reject"
    assert fixtures["partial-export"]["outcome"] == "fallback_or_reject"


def _empty_db() -> duckdb.DuckDBPyConnection:
    conn = duckdb.connect(":memory:")
    conn.execute(SQL_CREATE_TABLES)
    return conn


def test_compatibility_accepts_matching_empty_canonical_output() -> None:
    conn = _empty_db()
    report = require_v2_compatibility(
        conn,
        {
            "records": 0,
            "record_metadata": 0,
            "hrv_beats": 0,
            "workouts": 0,
            "workout_events": 0,
            "workout_statistics": 0,
            "workout_routes": 0,
            "workout_metadata": 0,
            "activity_summaries": 0,
        },
    )
    assert report.accepted
    assert report.version == "v2-compat-1"


def test_compatibility_rejects_category_text_loss() -> None:
    conn = _empty_db()
    conn.execute(
        """INSERT INTO records VALUES
        (1, 'HKCategoryTypeIdentifierSleepAnalysis', 'Watch', NULL, NULL, NULL,
         NULL, '2024-01-01 22:00:00', '2024-01-02 06:00:00', NULL, NULL)"""
    )
    counts = {
        "records": 1,
        "record_metadata": 0,
        "hrv_beats": 0,
        "workouts": 0,
        "workout_events": 0,
        "workout_statistics": 0,
        "workout_routes": 0,
        "workout_metadata": 0,
        "activity_summaries": 0,
    }
    with pytest.raises(V2CompatibilityError, match="lost their text value"):
        require_v2_compatibility(conn, counts)


def test_v2_rejects_partial_xml_before_staging(tmp_path) -> None:
    """A truncated export must never be interpreted as an empty valid import."""
    export = tmp_path / "partial-export.xml"
    export.write_text(
        '<HealthData><Record type="HKQuantityTypeIdentifierStepCount" '
        'sourceName="Watch" startDate="2024-01-01 00:00:00 +0000"'
    )
    with pytest.raises(V2CompatibilityError, match="malformed XML export"):
        ingest_v2(export, duckdb.connect(":memory:"), n_workers=1)


def test_v2_rejects_records_missing_required_fields(tmp_path) -> None:
    """Required record fields cannot disappear between scan and canonical rows."""
    export = tmp_path / "missing-field.xml"
    export.write_text(
        "<HealthData>"
        '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
        'startDate="2024-01-01 00:00:00 +0000" value="42"/>'
        "</HealthData>"
    )
    with pytest.raises(V2CompatibilityError, match="scanner produced no canonical rows"):
        ingest_v2(export, duckdb.connect(":memory:"), n_workers=1)


def test_v2_keeps_long_child_relations_across_worker_boundaries(tmp_path) -> None:
    """A generated long child remains attached to its record after range splitting."""
    export = tmp_path / "worker-boundary.xml"
    long_value = "x" * 24_000
    export.write_text(
        "<HealthData>"
        '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
        'startDate="2024-01-01 00:00:00 +0000" endDate="2024-01-01 00:01:00 +0000" '
        'value="42"><MetadataEntry key="long-child" value="' + long_value + '"/></Record>'
        '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
        'startDate="2024-01-02 00:00:00 +0000" endDate="2024-01-02 00:01:00 +0000" '
        'value="7"/>'
        "</HealthData>"
    )
    conn = duckdb.connect(":memory:")
    stats = ingest_v2(export, conn, n_workers=2)

    assert stats["records"] == 2
    assert conn.execute("SELECT COUNT(*) FROM record_metadata").fetchone() == (1,)
    assert conn.execute(
        "SELECT value FROM record_metadata WHERE record_id IN (SELECT id FROM records)"
    ).fetchone() == (long_value,)
