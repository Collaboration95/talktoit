"""Chat orchestrator: question → LLM plan → local dispatch → template envelope.

One-shot design (no history). The LLM is given the tool catalog and calls
exactly one tool per question. Robust to: malformed planner output,
unknown tool names, tool errors, and empty data.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from typing import TYPE_CHECKING, Any, Literal

from app.db.async_worker import run_db_worker
from app.db.data_profile import DataProfile, get_data_profile
from app.db.queries import get_fallback
from app.llm.answer_facts import (
    comparison_needs_local_text,
    narration_facts,
    trend_narration_misstates,
    workout_coverage,
)
from app.llm.client import DEFAULT_MODEL
from app.llm.local_planner import (
    SOURCE_CLARIFICATION,
    is_sleep_question,
    names_data_source,
    plan_drops_requested_activity,
    plan_local_question,
)
from app.llm.local_presentation import (
    RESULT_NARRATIVES,
    empty_ranked_fallback_text,
    local_answer_text,
)
from app.llm.provider_gateway import ProviderGateway, ProviderUnavailableError
from app.llm.provider_projection import narration_projection, planning_projection
from app.llm.tools import (
    LOCAL_ONLY_ARGUMENTS,
    REMOTE_TOOL_NAMES,
    TOOL_NAMES,
    dispatch_tool,
    normalize_tool_name,
    render_tool_catalog,
)
from app.models.chat import ChatResponse, ResponseMetadata
from app.models.templates import FallbackData, FallbackReason
from app.state.diagnostics import (
    DiagnosticsBuffer,
    DiagnosticsRepository,
    safe_record,
    timed_record,
)

if TYPE_CHECKING:
    import duckdb
    import openai

logger = logging.getLogger(__name__)

_PLANNER_PROMPT = """You are a planning assistant for a personal health data app.
Choose exactly one tool for the user's question and return only a JSON object.

Allowed tools:
{tool_catalog}

Return JSON with this shape:
{{
  "tool_name": "get_last_workout",
  "arguments": {{}}
}}

Rules:
1. tool_name must be one of: {tool_names}
2. Use get_fallback_answer if no other tool fits the question.
3. Keep arguments valid JSON and only include fields the tool accepts.
4. Interpret date ranges in the Asia/Singapore timezone.
5. Dataset context (generated locally): {data_context}
6. Use the dataset's "today" when resolving relative dates, never the computer clock.
7. Map common wording as follows: run/jog → Running; bike → Cycling;
   gym/weights → Traditional Strength Training. For "longest", rank by duration;
   for "highest heart rate", rank by avg_hr.
8. For a request to compare periods, use get_comparison. For training volume in a
   single period, use get_period_summary. For a metric over time, use get_trend.
"""

_NARRATIVE_PROMPT = """You are a personal health data assistant for an Apple Health user.
You have already received the tool result for the user's question.

Rules:
1. Write a short narrative (1-2 sentences) that answers naturally.
2. Never mention raw database rows, SQL, JSON, or implementation details.
3. Be concise and friendly.
4. The user's timezone is Asia/Singapore (+0800).
5. {anchor_rule}
6. State only facts present in the tool result. Do not call a workout long, intense,
   or a best effort unless the result itself establishes that claim.
"""
_DATED_ANCHOR_RULE = (
    "The local dataset is current through {today}; use that date for relative language."
)
# Without a dated local day there is no "today": the computer clock is never one.
_UNDATED_ANCHOR_RULE = (
    "No dated local day is known; never use the computer clock, "
    "and give only the dates in the tool result."
)


_ACTIVITY_SCOPE_GUIDANCE = (
    "I couldn't limit this answer to the workout type you asked about, so it isn't shown. "
    "Try asking again, or ask about runs, rides or strength sessions, for example "
    "“Show my last ride”."
)


def _make_fallback_response(
    question: str,
    narrative: str = "",
    reason: FallbackReason = "unavailable",
    text: str | None = None,
) -> ChatResponse:
    """Build a fallback ChatResponse for error cases.

    Args:
        question: The original user question.
        narrative: Optional narrative text for the response.
        reason: Validated local outcome used for recovery guidance.
        text: Optional application guidance that replaces the reason's default.

    Returns:
        A :class:`ChatResponse` with template_id ``"fallback"``.
    """
    # Guidance comes from the application, never untrusted provider fallback prose.
    guidance = {
        "provider_unavailable": (
            "The question provider is unavailable or disabled. "
            "Check the saved provider in Settings, "
            "or try a supported trend or latest workout question."
        ),
        "clarification_needed": (
            "Please name a workout type, metric and date range, "
            "or select an answer with Ask about this answer."
        ),
        "unavailable": (
            "This answer could not be completed. "
            "Try a more specific metric, workout type or date range."
        ),
    }
    fallback: FallbackData = get_fallback(
        question, text=text or guidance.get(reason, guidance["unavailable"])
    )
    fallback.reason = reason
    return ChatResponse(
        template_id="fallback",
        data=fallback.model_dump(mode="json"),
        narrative=narrative,
        metadata=ResponseMetadata(provenance="fallback"),
    )


def _parse_tool_plan(content: str | None) -> dict[str, Any] | None:
    """Parse the model's planner response into a JSON object.

    The planner is instructed to return a single JSON object, but this helper
    still tolerates fenced code blocks or surrounding text so the caller can
    fall back cleanly when the model drifts.
    """
    if not content:
        return None

    text = content.strip()
    if text.startswith("```"):
        first_newline = text.find("\n")
        if first_newline != -1:
            text = text[first_newline + 1 :]
        if text.endswith("```"):
            text = text[:-3].strip()

    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end != -1 and end > start:
        text = text[start : end + 1]

    try:
        payload = json.loads(text)
    except (json.JSONDecodeError, ValueError):
        logger.warning("LLM planner returned invalid JSON")
        return None

    if not isinstance(payload, dict):
        logger.warning("LLM planner returned a non-object payload")
        return None

    return payload


def _validated_plan(
    plan: dict[str, Any] | None,
    *,
    allowed_tools: tuple[str, ...] = TOOL_NAMES,
) -> tuple[str, dict[str, Any]] | None:
    """Validate a model or local planner payload before dispatching it."""
    if plan is None:
        return None

    raw_tool_name = plan.get("tool_name", "")
    if not isinstance(raw_tool_name, str):
        return None
    tool_name = normalize_tool_name(raw_tool_name)
    if tool_name not in allowed_tools:
        return None

    args = plan.get("arguments", {})
    if not isinstance(args, dict):
        return None
    return tool_name, args


def _terminal_response(
    template_id: str,
    data: dict[str, Any],
    question: str = "",
    *,
    tool_name: str | None = None,
    args: dict[str, Any] | None = None,
    data_profile: DataProfile | None = None,
) -> ChatResponse | None:
    """Return terminal local results that must never be sent to narration.

    A fallback contains already-vetted local guidance.  Empty approved facts are
    also not useful narrator input, so supported templates retain a deterministic
    sentence rather than making an ungrounded model call.
    """
    series = data.get("series", [])
    if (
        (template_id == "ranked_list" and not data.get("rows"))
        or (template_id == "recent_workouts" and not data.get("workouts"))
        or (
            template_id == "trend_chart"
            and not any(
                isinstance(point, dict) and point.get("value") is not None for point in series
            )
        )
    ):
        text = (
            empty_ranked_fallback_text(args, data_profile)
            if template_id == "ranked_list" and tool_name == "get_top_workouts"
            else (
                "No matching measurements were found. Try a wider date range, "
                "another metric or workout type, or check available data in Settings."
            )
        )
        fallback = FallbackData(
            question=question,
            table=None,
            reason="no_matching_data",
            text=text,
        )
        return ChatResponse(
            template_id="fallback",
            data=fallback.model_dump(mode="json"),
            narrative="",
            metadata=ResponseMetadata(provenance="fallback"),
        )
    if template_id == "fallback":
        return ChatResponse(
            template_id=template_id,
            data=data,
            narrative="",
            metadata=ResponseMetadata(provenance="fallback"),
        )
    worded_by_result = template_id in RESULT_NARRATIVES
    if worded_by_result or not narration_facts(template_id, data):
        _, narrative = local_answer_text(
            tool_name or "", args or {}, template_id, data, data_profile
        )
        return ChatResponse(
            template_id=template_id,
            data=data,
            narrative=narrative,
            metadata=ResponseMetadata(
                provenance="deterministic_local" if worded_by_result else "remote_planned"
            ),
        )
    return None


class ChatOrchestrator:
    """Orchestrates one-shot LLM planning to answer health questions.

    Attributes:
        client: The async OpenAI-compatible client.
        conn: Open DuckDB connection for the request lifetime.
        model: LLM model identifier string.
    """

    def __init__(
        self,
        client: openai.AsyncOpenAI | None,
        conn: duckdb.DuckDBPyConnection,
        model: str = DEFAULT_MODEL,
        gateway: ProviderGateway | None = None,
        diagnostics_repository: DiagnosticsRepository | DiagnosticsBuffer | None = None,
    ) -> None:
        """Initialise the orchestrator.

        Args:
            client: An async OpenAI-compatible client (injectable for tests).
            conn: Open DuckDB connection.
            model: LLM model identifier.
            gateway: Optional app-owned provider lifecycle gateway.
            diagnostics_repository: Optional diagnostics collector threaded
                through the record calls so a request's events batch together.
        """
        self.client = client
        self.conn = conn
        self.model = model
        self.gateway = gateway
        self.diagnostics_repository = diagnostics_repository
        self.executed_plan: dict[str, Any] | None = None

    async def answer(
        self,
        question: str,
        plan_override: dict[str, Any] | None = None,
        data_profile: DataProfile | None = None,
        local_plan_checked: bool = False,
    ) -> ChatResponse:
        """Process a question and return a structured chat response.

        Recognized plans run entirely locally. For other questions the optional
        provider may select a remote-eligible tool and narrate projected facts.

        Args:
            question: The natural-language health question from the user.
            plan_override: Optional validated deterministic plan from a local
                follow-up resolver.
            data_profile: Optional profile prepared by the API prephase.
            local_plan_checked: Whether the prephase already attempted local planning.

        Returns:
            A :class:`ChatResponse` envelope with ``template_id``, ``data``,
            and ``narrative``.

        Note:
            Local DuckDB work (the data-profile query and tool dispatch) runs
            on worker threads. Cancellation drains each worker before returning
            so its caller can safely close the connection and snapshot lease.
        """
        self.executed_plan = None
        if data_profile is None:
            data_profile = await run_db_worker(get_data_profile, self.conn)
        latest = data_profile.latest_date
        anchor_rule = (
            _DATED_ANCHOR_RULE.format(today=latest.isoformat())
            if latest is not None
            else _UNDATED_ANCHOR_RULE
        )

        # ── Stage 1: deterministic local plan ────────────────────────────────
        # A recognised question must not touch the optional provider. This is
        # both the privacy boundary and the fast path for ordinary use.
        local_plan = _validated_plan(plan_override)
        if is_sleep_question(question):
            local_plan = _validated_plan(plan_local_question(question, data_profile))
        if local_plan is None and not local_plan_checked:
            local_plan = _validated_plan(plan_local_question(question, data_profile))
        if names_data_source(question) and (
            local_plan is None or local_plan[0] != "get_fallback_answer"
        ):
            # No tool keeps, groups or compares recording sources. Never run a plan, such
            # as an edit of an earlier answer, or ask the optional provider for one, that
            # would answer for every source.
            return _make_fallback_response(
                question, reason="clarification_needed", text=SOURCE_CLARIFICATION
            )
        if local_plan is not None:
            tool_name, args = local_plan
            self.executed_plan = {"tool_name": tool_name, "arguments": dict(args)}
            safe_record(
                self.diagnostics_repository,
                "planner",
                "local_plan",
                duration_ms=0.0,
                meta={"mode": "local", "model": "local", "error_class": ""},
            )
            try:
                template_id, data_dict = await run_db_worker(
                    self._dispatch_tool, tool_name, args, question
                )
            except Exception:
                logger.exception(
                    "llm.local_tool_dispatch_failed", extra={"payload": {"tool": tool_name}}
                )
                return _make_fallback_response(question)
            terminal = _terminal_response(
                template_id,
                data_dict,
                question,
                tool_name=tool_name,
                args=args,
                data_profile=data_profile,
            )
            if terminal is not None:
                return terminal
            presented, narrative = local_answer_text(
                tool_name, args, template_id, data_dict, data_profile
            )
            return ChatResponse(
                template_id=template_id,
                data=presented,
                narrative=narrative,
                metadata=ResponseMetadata(provenance="deterministic_local"),
            )

        # ── Stage 2: optional remote plan for unresolved wording ────────────
        planner_prompt = _PLANNER_PROMPT.format(
            data_context=data_profile.planner_summary(),
            tool_catalog=render_tool_catalog(),
            tool_names=", ".join(REMOTE_TOOL_NAMES),
        )
        planner_messages: list[dict[str, Any]] = [
            {"role": "system", "content": planner_prompt},
            {
                "role": "user",
                "content": json.dumps(
                    planning_projection(question, data_profile.planner_summary()),
                    separators=(",", ":"),
                ),
            },
        ]
        plan: dict[str, Any] | None = None
        provider_unavailable = False
        plan_started = time.perf_counter()
        try:
            planner_content = await self._complete_provider("planning", planner_messages)
            plan = _parse_tool_plan(planner_content)
            safe_record(
                self.diagnostics_repository,
                "planner",
                "remote_plan",
                duration_ms=round((time.perf_counter() - plan_started) * 1000, 3),
                meta={"mode": "remote", "model": self.model, "error_class": ""},
            )
        except ProviderUnavailableError:
            provider_unavailable = True
            logger.info("Remote planner unavailable or disabled")
            safe_record(
                self.diagnostics_repository,
                "planner",
                "remote_plan",
                duration_ms=round((time.perf_counter() - plan_started) * 1000, 3),
                meta={"mode": "remote", "model": self.model, "error_class": "provider_unavailable"},
            )

        resolved_plan = _validated_plan(plan, allowed_tools=REMOTE_TOOL_NAMES)
        if resolved_plan is None:
            return _make_fallback_response(
                question,
                reason="provider_unavailable" if provider_unavailable else "clarification_needed",
            )
        tool_name, args = resolved_plan
        if tool_name == "get_fallback_answer":
            return _make_fallback_response(question, reason="clarification_needed")
        self.executed_plan = {"tool_name": tool_name, "arguments": dict(args)}
        if LOCAL_ONLY_ARGUMENTS.intersection(args):
            # The provider catalog offers no display unit; reject one like any unknown argument.
            return _make_fallback_response(question)
        if plan_drops_requested_activity(question, tool_name, args):
            # Never show other workouts, or an unrelated measure, as the one type requested,
            # and never save the refused plan as the one this answer executed.
            self.executed_plan = None
            return _make_fallback_response(
                question, reason="clarification_needed", text=_ACTIVITY_SCOPE_GUIDANCE
            )

        # ── Execute the tool ─────────────────────────────────────────────────
        try:
            template_id, data_dict = await run_db_worker(
                self._dispatch_tool, tool_name, args, question
            )
        except Exception:
            logger.exception("llm.tool_dispatch_failed", extra={"payload": {"tool": tool_name}})
            return _make_fallback_response(question)

        terminal = _terminal_response(
            template_id,
            data_dict,
            question,
            tool_name=tool_name,
            args=args,
            data_profile=data_profile,
        )
        if terminal is not None:
            return terminal

        if tool_name == "get_sleep_trend" or data_dict.get("metric_label") == "Sleep":
            _, sleep_text = local_answer_text(tool_name, args, template_id, data_dict, data_profile)
            return ChatResponse(
                template_id=template_id,
                data=data_dict,
                narrative=sleep_text,
                metadata=ResponseMetadata(provenance="remote_planned"),
            )

        presented, fallback_narrative = local_answer_text(
            tool_name, args, template_id, data_dict, data_profile
        )
        partial = workout_coverage(template_id, presented) is not None
        if (
            partial
            or trend_narration_misstates(template_id, presented)
            or comparison_needs_local_text(template_id, presented)
        ):
            # Narration facts omit measured counts and round each reading, so provider
            # prose could state a partial total as complete, misstate a shown trend
            # reading, or lose or invent a measured comparison change. Only local text is exact.
            return ChatResponse(
                template_id=template_id,
                data=presented,
                narrative=fallback_narrative,
                metadata=ResponseMetadata(provenance="remote_planned"),
            )
        narrative_prompt = _NARRATIVE_PROMPT.format(anchor_rule=anchor_rule)
        projection = narration_projection(question, tool_name, data_dict, template_id=template_id)
        compact_result = json.dumps(projection, default=str, separators=(",", ":"))
        narrative_messages: list[dict[str, Any]] = [
            {"role": "system", "content": narrative_prompt},
            {
                "role": "user",
                "content": (f"Use this versioned, allowlisted projection only:\n{compact_result}"),
            },
        ]

        # ── Turn 2: narrative ────────────────────────────────────────────────
        narrative_started = time.perf_counter()
        try:
            narrative = await self._complete_provider("narration", narrative_messages)
            if not narrative.strip():
                narrative = fallback_narrative
            safe_record(
                self.diagnostics_repository,
                "narrator",
                "narrative",
                duration_ms=round((time.perf_counter() - narrative_started) * 1000, 3),
                meta={"mode": "remote", "model": self.model, "error_class": ""},
            )
        except ProviderUnavailableError:
            logger.info("Remote narrator unavailable or disabled")
            safe_record(
                self.diagnostics_repository,
                "narrator",
                "narrative",
                duration_ms=round((time.perf_counter() - narrative_started) * 1000, 3),
                meta={"mode": "local", "model": "local", "error_class": "provider_unavailable"},
            )
            narrative = fallback_narrative

        return ChatResponse(
            template_id=template_id,
            data=presented,
            narrative=narrative,
            metadata=ResponseMetadata(provenance="remote_planned"),
        )

    def _dispatch_tool(
        self, tool_name: str, args: dict[str, Any], question: str
    ) -> tuple[str, dict[str, Any]]:
        """Execute one validated local tool and record its query timing."""
        started_at = time.perf_counter()
        try:
            template_id, data_dict = dispatch_tool(tool_name, args, self.conn, question)
        except Exception:
            timed_record(
                self.diagnostics_repository,
                "query",
                tool_name,
                started_at,
                status="error",
                meta={"query_name": tool_name, "state": "error", "cache_outcome": "uncached"},
            )
            raise
        payload = json.dumps(data_dict, default=str)
        timed_record(
            self.diagnostics_repository,
            "query",
            tool_name,
            started_at,
            meta={
                "query_name": tool_name,
                "state": template_id,
                "cache_outcome": "uncached",
                "result_size_bytes": str(len(payload)),
            },
        )
        return template_id, data_dict

    async def _complete_provider(
        self, stage: Literal["planning", "narration"], messages: list[dict[str, Any]]
    ) -> str:
        """Use the process gateway when available; preserve CLI/test injection."""
        if self.gateway is not None:
            return await self.gateway.complete(stage, messages)
        if self.client is None:
            raise ProviderUnavailableError("Remote provider is unavailable")
        try:
            response = await self.client.chat.completions.create(
                model=self.model,
                messages=messages,  # type: ignore[arg-type]
            )
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            raise ProviderUnavailableError("Remote provider is unavailable") from exc
        if not response.choices:
            raise ProviderUnavailableError("Remote provider returned no answer")
        return response.choices[0].message.content or ""
