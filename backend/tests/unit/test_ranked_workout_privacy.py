"""Unit regressions for RankedListRow link contracts and narration privacy."""

from __future__ import annotations

import json
import re
from collections.abc import Mapping, Sequence
from contextlib import closing
from typing import Any, Literal
from unittest.mock import MagicMock

import duckdb
import pytest
from pydantic import ValidationError

from app.db.schema import reset_schema
from app.llm.answer_facts import deterministic_narrative, narration_facts
from app.llm.orchestrator import ChatOrchestrator
from app.llm.provider_gateway import ProviderGateway
from app.llm.provider_projection import NARRATION_PROJECTION_VERSION, narration_projection
from app.llm.tools import dispatch_tool as real_dispatch_tool
from app.models.chat import ChatResponse
from app.models.templates import RankedListRow


class _FakeGateway(ProviderGateway):
    def __init__(self, responses: Sequence[str] = ()) -> None:
        super().__init__(MagicMock(), mode="remote_planning_and_narration", provider="groq")
        self._replies = iter(responses)
        self.calls: list[tuple[str, list[dict[str, Any]]]] = []

    async def complete(
        self, stage: Literal["planning", "narration"], messages: Sequence[Mapping[str, Any]]
    ) -> str:
        self.calls.append((stage, [dict(m) for m in messages]))
        return next(self._replies)


def test_ranked_list_old_payload_and_fingerprint_validation() -> None:
    """Old responses have no links and malformed link fields fail validation."""
    base: dict[str, Any] = {"rank": 1, "label": "Run — 2026-06-05", "value": 8.5, "unit": "km"}
    data = {"title": "Top runs", "rows": [base]}
    row = ChatResponse(template_id="ranked_list", data=data, narrative="").data["rows"][0]
    assert (row["workout_id"], row["workout_fingerprint"]) == (None, None)
    valid_fp, validate = "0123456789abcdef", RankedListRow.model_validate
    linked = validate({**base, "workout_id": 42, "workout_fingerprint": valid_fp})
    assert (linked.workout_id, linked.workout_fingerprint) == (42, valid_fp)
    for bad_fp in (
        valid_fp.upper(),
        valid_fp[:-1],
        valid_fp + "0",
        valid_fp[:-1] + "g",
        valid_fp + "\n",
        "",
    ):
        with pytest.raises(ValidationError):
            validate({**base, "workout_id": 42, "workout_fingerprint": bad_fp})
    for bad_id in ("not-an-int", 1.5):
        with pytest.raises(ValidationError):
            validate({**base, "workout_id": bad_id})


async def test_ranked_workout_sentinel_redaction_and_projection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Facts, projections, deterministic narrative, and provider messages strip sentinels."""
    with closing(duckdb.connect(":memory:")) as conn:
        reset_schema(conn)
        conn.execute("""
            INSERT INTO workouts
                (id, activity_type, duration, duration_unit, source_name, start_date, end_date)
            VALUES (42019, 'Running', 50.0, 'min', 'Alice Watch 99',
                    '2026-06-09 00:00:00', '2026-06-09 00:50:00');
            INSERT INTO workout_statistics (workout_id,type,sum,unit)
            VALUES (42019,'HKQuantityTypeIdentifierDistanceWalkingRunning',9500.0,'m');
            INSERT INTO workout_routes (workout_id,source_name,file_path)
            VALUES (42019,'Alice Watch 99','/private/routes/secret_route.gpx');
        """)
        local_gateway = _FakeGateway()
        local_answer = await ChatOrchestrator(MagicMock(), conn, gateway=local_gateway).answer(
            "Top 3 runs by distance"
        )
        fp = local_answer.data["rows"][0]["workout_fingerprint"]
        assert local_answer.data["rows"][0]["workout_id"] == 42019 and isinstance(fp, str)
        assert re.fullmatch(r"[0-9a-f]{16}", fp) and not local_gateway.calls

        polluted: dict[str, Any] = {}

        def _dispatch(t: str, a: dict[str, Any], c: duckdb.DuckDBPyConnection, q: str):
            tid, data = real_dispatch_tool(t, a, c, q)
            gps = {"type": "LineString", "coordinates": [[103.1111, 1.2222]]}
            data |= {"workout_id": 77321, "workout_fingerprint": "1122334455667788"}
            data |= {"source_name": "Alice Watch Top", "gps_route": gps, "top_sentinel": "TOP_SEC"}
            row = data["rows"][0]
            row |= {"id": 99123, "fingerprint": "ffeeddccbbaa9988", "gps_route": gps}
            row |= {"source_name": "Alice Watch Row", "row_sentinel": "ROW_SEC"}
            polluted.update(data)
            return tid, data

        plan = (
            '{"tool_name":"get_top_workouts","arguments":'
            '{"activity_type":"Running","metric":"distance","n":3}}'
        )
        q = "Which of my runs stood out?"
        recorder = _FakeGateway([plan, "The top run covered 9.5 km."])
        monkeypatch.setattr("app.llm.orchestrator.dispatch_tool", _dispatch)
        recorded_answer = await ChatOrchestrator(MagicMock(), conn, gateway=recorder).answer(q)
        recorded_row = recorded_answer.data["rows"][0]
        assert (recorded_row["workout_id"], recorded_row["workout_fingerprint"]) == (42019, fp)

    exp_row = {"rank": 1, "label": "Running — 2026-06-09", "value": 9.5, "unit": "km"}
    exp_row |= {"secondary_value": 50, "secondary_unit": "min"}
    exp_facts = {"title": "Top 3 Running by Distance", "rows": [exp_row]}
    exp_proj = {"projection_version": NARRATION_PROJECTION_VERSION, "question": q}
    exp_proj |= {"tool_name": "get_top_workouts", "facts": exp_facts}
    facts = narration_facts("ranked_list", polluted)
    proj = narration_projection(q, "get_top_workouts", polluted, template_id="ranked_list")
    assert facts == exp_facts and proj == exp_proj
    assert [stage for stage, _ in recorder.calls] == ["planning", "narration"]
    _, narration_messages = recorder.calls[1]
    prompt = narration_messages[-1]["content"]
    assert json.loads(prompt.split("\n", 1)[1]) == exp_proj

    messages = "\n".join(str(m.get("content", "")) for _, ms in recorder.calls for m in ms)
    bad = (
        "42019 77321 99123 1122334455667788 ffeeddccbbaa9988 workout_id workout_fingerprint "
        "source_name gps_route coordinates secret_route 103.1111 TOP_SEC ROW_SEC"
    )
    summary = deterministic_narrative("ranked_list", facts)
    text = f"{json.dumps(facts)}\n{json.dumps(proj)}\n{summary}\n"
    text += f"{local_answer.narrative}\n{recorded_answer.narrative}\n{messages}"
    assert not [tok for tok in (fp, "Alice Watch", *bad.split()) if tok in text]
