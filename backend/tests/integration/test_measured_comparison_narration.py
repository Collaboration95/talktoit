"""Remote-planned measured comparisons skip narration when rounded facts misstate them."""

from __future__ import annotations

from datetime import datetime

import duckdb
import pytest

from app.llm.orchestrator import ChatOrchestrator
from tests.bench import bench_numeric_timezones as numeric
from tests.integration import test_workout_measured_sessions as measured

conn = measured.conn
_TYPES = {"resting_hr": numeric.RESTING_HR, "hrv": numeric.HRV, "steps": numeric.STEPS}
_DAYS = {"this_start": "2024-06-02", "this_end": "2024-06-02", "this_label": "This"}
_DAYS |= {"last_start": "2024-06-01", "last_end": "2024-06-01", "last_label": "Last"}


@pytest.mark.parametrize(
    ("metric", "this", "last", "narrated"),
    [
        ("resting_hr", 60.51, 60.49, False),
        ("resting_hr", 60.03, 60.01, False),
        ("resting_hr", 60.01, 60.03, False),
        ("hrv", 48.1, None, False),
        ("steps", 0.4, 0.4, False),
        ("resting_hr", 60.0, 58.0, True),
        ("resting_hr", 60.5, 60.0, True),
        ("hrv", 48.1, 48.1, True),
    ],
)
async def test_provider_narrates_only_when_rounded_facts_match_the_table(
    conn: duckdb.DuckDBPyConnection, metric: str, this: float, last: float | None, narrated: bool
) -> None:
    days = ((datetime(2024, 6, 2), this), (datetime(2024, 6, 1), last))
    numeric.insert_rows(conn, [(_TYPES[metric], at, v) for at, v in days if v is not None])
    plan = {"tool_name": "get_comparison", "arguments": {**_DAYS, "metric_ids": [metric]}}
    provider = measured._FakeProvider(plan)
    remote = await ChatOrchestrator(None, conn, gateway=provider).answer(
        "How did these two days compare?", local_plan_checked=True
    )
    local = await ChatOrchestrator(None, conn).answer("q", plan_override=plan)
    assert (remote.template_id, remote.metadata.provenance) == ("comparison", "remote_planned")
    assert remote.data == local.data
    stages = [stage for stage, _ in provider.calls]
    assert stages == (["planning", "narration"] if narrated else ["planning"])
    # Only the controls keep the provider sentence, which differs from the local text.
    assert (remote.narrative != local.narrative) is narrated
    if metric == "steps" and this == 0.4:
        assert remote.narrative == "A positive average that rounds to zero is shown as less than 1."
