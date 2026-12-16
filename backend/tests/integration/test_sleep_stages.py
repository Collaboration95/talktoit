"""Synthetic V2 CLI import + ASGI HTTP regression for sleep stage breakdown."""

from __future__ import annotations

from httpx import ASGITransport, AsyncClient

from app.db.connection import dataset_snapshot
from app.main import create_app
from app.state.app_state import AppStateRepository
from tests.integration.test_dataset_crash_recovery import _child


def _sleep_record(start: str, end: str, value: str, source: str = "SyntheticWatch") -> str:
    return (
        '<Record type="HKCategoryTypeIdentifierSleepAnalysis" '
        f'sourceName="{source}" startDate="{start} +0800" endDate="{end} +0800" '
        f'value="{value}"/>'
    )


async def test_v2_imported_sleep_stages_http_regression(tmp_path, monkeypatch):
    monkeypatch.setenv("TTI_DB_PATH", str(tmp_path / "health.duckdb"))
    monkeypatch.setenv("TTI_APP_STATE_PATH", str(tmp_path / "state.sqlite"))
    monkeypatch.setenv("TTI_INGEST_SHARDS", str(tmp_path / "shards"))

    full = "HKCategoryValueSleepAnalysis"
    records = [
        # Day 1: dense same-stage duplicates + masked cross-stage conflict + excluded AutoSleep.
        _sleep_record("2026-06-01 21:00:00", "2026-06-01 23:00:00", f"{full}AsleepCore"),
        _sleep_record("2026-06-01 21:00:00", "2026-06-01 23:00:00", f"{full}AsleepCore"),
        _sleep_record("2026-06-01 21:15:00", "2026-06-01 21:45:00", f"{full}AsleepCore"),
        _sleep_record("2026-06-01 21:30:00", "2026-06-01 22:15:00", f"{full}AsleepCore"),
        _sleep_record("2026-06-01 22:30:00", "2026-06-01 23:30:00", f"{full}AsleepREM"),
        _sleep_record("2026-06-01 23:30:00", "2026-06-02 03:00:00", f"{full}Asleep"),
        _sleep_record("2026-06-01 20:00:00", "2026-06-02 05:00:00", f"{full}Asleep", "AutoSleep"),
        # Day 2: partial stages, corrupt label, reversed row, InBed, and 20s+20s touching intervals.
        _sleep_record("2026-06-02 22:00:00", "2026-06-02 22:00:20", "AsleepCore"),
        _sleep_record("2026-06-02 22:00:20", "2026-06-02 22:00:40", f"{full}AsleepREM"),
        _sleep_record("2026-06-02 22:05:00", "2026-06-02 23:05:00", "AsleepExtra"),
        _sleep_record("2026-06-02 22:10:00", "2026-06-02 22:09:00", f"{full}AsleepDeep"),
        _sleep_record("2026-06-02 21:00:00", "2026-06-02 23:00:00", f"{full}InBed"),
    ]
    export = tmp_path / "export.xml"
    export.write_text('<HealthData locale="en_SG">' + "".join(records) + "</HealthData>")

    _child(tmp_path, "import", export)
    active = AppStateRepository().get_active()
    assert active is not None and active.counts["records"] == len(records)

    with dataset_snapshot() as snapshot:
        assert snapshot.connection.execute(
            "SELECT COUNT(*), COUNT(value), COUNT(text_value) FROM records "
            "WHERE type = 'HKCategoryTypeIdentifierSleepAnalysis'"
        ).fetchone() == (len(records), 0, len(records))

    expected = [
        ("2026-06-01", 6.0, {}, "success", True),
        ("2026-06-02", 0.01, {"core": 0.01, "rem": 0.01}, "success", False),
        ("2026-06-03", 0.0, {}, "empty", False),
    ]
    async with AsyncClient(
        transport=ASGITransport(app=create_app()), base_url="http://test"
    ) as client:
        for day, total, stages, state, overlap in expected:
            resp = await client.get(f"/api/dashboard/sleep/stages?start={day}&end={day}")
            assert resp.status_code == 200
            body = resp.json()
            assert body["total_asleep_hours"] == total
            assert body["stages_hours"] == stages
            assert body["stage_data_available"] is bool(stages)
            assert not overlap or "overlap" in body["message"].lower()
            res = body["resource"]
            assert res["state"] == state
            assert res["dataset_version_id"] == active.id
            assert (res["effective_start"], res["effective_end"]) == (day, day)
