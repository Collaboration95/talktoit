"""Compatibility failures retry only in a fresh, explicitly opted-in staging DB."""

from __future__ import annotations

import sys
from pathlib import Path

import duckdb
import pytest

from app.db.dataset_lifecycle import DatasetLifecycle
from app.ingest import run
from app.ingest.compatibility import UnsupportedExportError, V2CompatibilityError
from app.state.app_state import AppStateRepository

pytestmark = pytest.mark.ingest_contract

_STEP = (
    '<Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
    'startDate="2024-01-01 00:00:00 +0000" endDate="2024-01-01 00:01:00 +0000" value="12"/>'
)


_URN = "urn:example:synthetic"
_NS = f'xmlns:x="{_URN}"'
_META = '<ExportDate value="2024-01-02 00:00:00 +0000"/><Me/>'
_MODES = {"legacy": {"legacy": True}, "v2-fallback": {}, "v2": {"fallback": False}}


def _import(
    monkeypatch: pytest.MonkeyPatch, export: Path, *, legacy: bool = False, fallback: bool = True
) -> None:
    """Run the CLI as ``--legacy``, or as default V2 with the legacy fallback opted in or not."""
    monkeypatch.setenv("TTI_INGEST_FALLBACK_LEGACY", "1" if fallback and not legacy else "0")
    monkeypatch.setattr(sys, "argv", ["ingest", *(["--legacy"] if legacy else []), str(export)])
    run.main()


def _cases(documents: dict[str, str], reason: str, modes: tuple[str, ...]) -> list[object]:
    return [
        pytest.param(document, reason, mode, id=f"{name}-{mode}")
        for name, document in documents.items()
        for mode in modes
    ]


@pytest.fixture
def stores(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    target = tmp_path / "health.duckdb"
    monkeypatch.setenv("TTI_DB_PATH", str(target))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    return target


@pytest.mark.parametrize(
    ("document", "reason", "mode"),
    [
        # Default V2 rejects the next two groups as V2CompatibilityError (see its own tests).
        *_cases(
            {
                "namespaced-root": f'<HealthData xmlns="{_URN}">{_STEP}</HealthData>',
                "foreign-root": f"<SyntheticExport>{_STEP}</SyntheticExport>",
            },
            "XML root must be HealthData",
            ("legacy", "v2-fallback"),
        ),
        *_cases(
            {
                "empty": "<HealthData/>",
                "metadata-and-unknown-only": f"<HealthData>{_META}<SyntheticUnknown/></HealthData>",
            },
            "no records, workouts or activity summaries found",
            ("legacy", "v2-fallback"),
        ),
        *_cases(
            {
                "prefixed-row": f"<HealthData {_NS}>{_STEP}"
                + _STEP.replace("<Record ", "<x:Record ")
                + "</HealthData>",
                "default-namespace-row": f"<HealthData>{_STEP}"
                + _STEP.replace("<Record ", f'<Record xmlns="{_URN}" ')
                + "</HealthData>",
            },
            "health data elements must not use an XML namespace",
            ("legacy", "v2-fallback", "v2"),
        ),
    ],
)
def test_unimportable_export_never_replaces_the_active_dataset(
    stores: Path,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    document: str,
    reason: str,
    mode: str,
) -> None:
    """Bare-name row matching must not turn another, empty or partial document into an import."""
    valid = tmp_path / "valid.xml"
    valid.write_text(f"<HealthData>{_STEP}</HealthData>")
    _import(monkeypatch, valid)
    previous = DatasetLifecycle(stores).active()
    assert previous is not None
    database = previous.database_path.read_bytes()
    unsupported = tmp_path / "unsupported.xml"
    unsupported.write_text(document)

    with pytest.raises(UnsupportedExportError, match=reason) as caught:
        _import(monkeypatch, unsupported, **_MODES[mode])

    for private in ("urn:", "Synthetic", "x:", "unsupported", str(tmp_path)):
        assert private not in str(caught.value)
    assert DatasetLifecycle(stores).active() == previous
    assert AppStateRepository().get_active() == previous.dataset
    assert previous.database_path.read_bytes() == database
    assert not list((DatasetLifecycle(stores).root / "staging").glob("*/health.duckdb"))


def test_fallback_warning_keeps_v2_parser_detail_out_of_the_manifest(
    stores: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """V2 rejects an undeclared entity that legacy skips; the stored reason stays generic."""
    export = tmp_path / "private-name.xml"
    export.write_text(
        f'<!DOCTYPE HealthData SYSTEM "absent.dtd"><HealthData>&privateEntity;{_STEP}</HealthData>'
    )
    _import(monkeypatch, export, legacy=False)

    active = AppStateRepository().get_active()
    assert active is not None
    assert (active.parser_version, active.counts["records"]) == ("legacy-v1-fallback", 1)
    assert list(active.warnings) == [
        "v2 compatibility fallback: V2 compatibility gate failed: malformed XML export"
    ]


@pytest.mark.parametrize("mode", ["legacy", "v2"])
@pytest.mark.parametrize(
    ("rows", "table"),
    [
        (_STEP, "records"),
        (
            '<Workout workoutActivityType="HKWorkoutActivityTypeRunning" duration="30" '
            'durationUnit="min" sourceName="Watch" startDate="2024-01-01 07:00:00 +0000" '
            'endDate="2024-01-01 07:30:00 +0000"/>',
            "workouts",
        ),
        (
            '<ActivitySummary dateComponents="2024-01-01" activeEnergyBurned="0" '
            'activeEnergyBurnedGoal="400" activeEnergyBurnedUnit="Cal" appleMoveTime="0" '
            'appleExerciseTime="0" appleExerciseTimeGoal="30" appleStandHours="0"/>',
            "activity_summaries",
        ),
    ],
    ids=["record-only", "workout-only", "goal-summary-only"],
)
def test_sparse_exports_with_one_supported_row_type_still_activate(
    stores: Path, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rows: str, table: str, mode: str
) -> None:
    """The no-rows check counts any supported row type, and leaves its counts unchanged."""
    export = tmp_path / "export.xml"
    export.write_text(f'<HealthData locale="en_US">{_META}{rows}</HealthData>')
    _import(monkeypatch, export, **_MODES[mode])

    active = AppStateRepository().get_active()
    assert active is not None
    assert active.parser_version == ("legacy-v1" if mode == "legacy" else "v2")
    assert {name: count for name, count in active.counts.items() if count} == {table: 1}


def test_v2_compatibility_failure_can_fallback_to_legacy_staging(tmp_path, monkeypatch) -> None:
    export = tmp_path / "export.xml"
    export.write_text(
        '<HealthData><Record type="HKQuantityTypeIdentifierStepCount" sourceName="Watch" '
        'startDate="2024-01-01 00:00:00 +0000" endDate="2024-01-01 00:01:00 +0000" '
        'value="12" /></HealthData>'
    )
    target = tmp_path / "health.duckdb"
    monkeypatch.setenv("TTI_DB_PATH", str(target))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setattr(sys, "argv", ["ingest", str(export)])
    monkeypatch.setenv("TTI_INGEST_FALLBACK_LEGACY", "1")

    import app.ingest.coordinator as coordinator

    monkeypatch.setattr(
        coordinator,
        "ingest_v2",
        lambda **_kwargs: (_ for _ in ()).throw(V2CompatibilityError("forced incompatibility")),
    )
    run.main()

    generation = DatasetLifecycle(target).active()
    assert generation is not None
    conn = duckdb.connect(str(generation.database_path), read_only=True)
    assert conn.execute("SELECT COUNT(*) FROM records").fetchone() == (1,)
    conn.close()
    activated = AppStateRepository().get_active()
    assert activated is not None
    assert activated.parser_version == "legacy-v1-fallback"
    assert "forced incompatibility" in activated.warnings[0]
