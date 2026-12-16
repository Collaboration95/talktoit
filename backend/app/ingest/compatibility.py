"""Import safety checks: the shared export-root contract and V2 activation gates.

The V2 checks intentionally operate on the canonical staging database, rather
than parser counters alone. A V2 import may only progress to activation after
the public tables, typed category values, and child relations agree.
"""

from __future__ import annotations

from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING

from lxml import etree  # type: ignore[import-untyped]

if TYPE_CHECKING:
    import duckdb


_COUNT_QUERIES = {
    "records": "SELECT COUNT(*) FROM records",
    "record_metadata": "SELECT COUNT(*) FROM record_metadata",
    "hrv_beats": "SELECT COUNT(*) FROM hrv_beats",
    "workouts": "SELECT COUNT(*) FROM workouts",
    "workout_events": "SELECT COUNT(*) FROM workout_events",
    "workout_statistics": "SELECT COUNT(*) FROM workout_statistics",
    "workout_routes": "SELECT COUNT(*) FROM workout_routes",
    "workout_metadata": "SELECT COUNT(*) FROM workout_metadata",
    "activity_summaries": "SELECT COUNT(*) FROM activity_summaries",
}

_CHILD_RELATIONS = (
    (
        "record_metadata",
        "SELECT COUNT(*) FROM record_metadata c LEFT JOIN records p "
        "ON c.record_id = p.id WHERE p.id IS NULL",
    ),
    (
        "hrv_beats",
        "SELECT COUNT(*) FROM hrv_beats c LEFT JOIN records p "
        "ON c.record_id = p.id WHERE p.id IS NULL",
    ),
    (
        "workout_events",
        "SELECT COUNT(*) FROM workout_events c LEFT JOIN workouts p "
        "ON c.workout_id = p.id WHERE p.id IS NULL",
    ),
    (
        "workout_statistics",
        "SELECT COUNT(*) FROM workout_statistics c LEFT JOIN workouts p "
        "ON c.workout_id = p.id WHERE p.id IS NULL",
    ),
    (
        "workout_routes",
        "SELECT COUNT(*) FROM workout_routes c LEFT JOIN workouts p "
        "ON c.workout_id = p.id WHERE p.id IS NULL",
    ),
    (
        "workout_metadata",
        "SELECT COUNT(*) FROM workout_metadata c LEFT JOIN workouts p "
        "ON c.workout_id = p.id WHERE p.id IS NULL",
    ),
)


@dataclass(frozen=True)
class CompatibilityReport:
    """Versioned, non-sensitive V2 activation report."""

    version: str
    errors: tuple[str, ...]
    checks: tuple[str, ...]

    @property
    def accepted(self) -> bool:
        """Whether this staged database can become active."""
        return not self.errors


class V2CompatibilityError(RuntimeError):
    """Raised before activation if reconciled V2 output is incompatible."""


EXPORT_ROOT_TAG = "HealthData"
_ROOT_REQUIREMENT = "XML root must be HealthData"
# Elements both parsers import as health rows when they are bare-named HealthData children.
HEALTH_ROW_TAGS = frozenset({"Record", "Workout", "ActivitySummary"})
NAMESPACED_HEALTH_ROWS = "Unsupported export: health data elements must not use an XML namespace"
NO_SUPPORTED_ROWS = "Unsupported export: no records, workouts or activity summaries found"
MALFORMED_EXPORT = "Unsupported export: malformed XML export"


class UnsupportedExportError(ValueError):
    """Raised before activation when a file is not an importable Apple Health export.

    Messages are fixed text: they never echo element names, XML content or paths.
    """


def is_namespaced_health_row(tag: object) -> bool:
    """Whether an lxml tag is a Record, Workout or ActivitySummary inside a namespace.

    Apple exports declare no namespaces. Both parsers match rows by their bare
    name, so ``x:Record`` would be skipped and ``<Record xmlns="urn:...">`` would be
    imported by the byte scanner but skipped by legacy. Neither is guessed at.
    """
    return (
        isinstance(tag, str) and tag.startswith("{") and tag.rpartition("}")[2] in HEALTH_ROW_TAGS
    )


def require_supported_rows(counts: Mapping[str, object]) -> None:
    """Refuse to activate an import that produced no supported health rows.

    Default V2 already rejects such a file; this keeps ``--legacy`` and the V2
    fallback from replacing the active dataset with an empty one. Sparse exports
    (for example only activity summaries) still pass.
    """
    if not any(counts.get(name) for name in ("records", "workouts", "activity_summaries")):
        raise UnsupportedExportError(NO_SUPPORTED_ROWS)


def require_health_data_root(xml_path: str | Path) -> None:
    """Reject a document whose root element is not an un-namespaced ``HealthData``.

    Parsing stops at the root start tag, so only the prolog (declaration, DTD,
    comments) and the first read chunk are consumed, whatever the export size.
    The caller's own streaming pass still owns well-formedness of the remainder.
    DTD declarations, unknown elements and optional attributes are not checked.
    """
    # Neither cause is chained: parser messages quote content, OS errors carry the path.
    try:
        with Path(xml_path).open("rb") as handle:
            events = etree.iterparse(handle, events=("start",), resolve_entities=False)
            root_tag = next((element.tag for _event, element in events), None)
    except etree.XMLSyntaxError:
        raise UnsupportedExportError(MALFORMED_EXPORT) from None
    except OSError:
        raise UnsupportedExportError("Unsupported export: the file could not be read") from None
    if root_tag != EXPORT_ROOT_TAG:
        raise UnsupportedExportError(f"Unsupported export: {_ROOT_REQUIREMENT}")


def require_well_formed_export(xml_path: str | Path) -> None:
    """Reject malformed or non-HealthData exports before the fast scan runs.

    The byte scanner intentionally does not construct an XML tree, so it cannot
    establish that a truncated document is structurally complete.  A streaming
    syntax pass supplies that activation invariant without retaining health
    observations in memory.

    The same pass rejects namespaced health rows below HealthData with
    ``UnsupportedExportError``: legacy rejects them too, so a fallback is pointless.
    Rows are only inspected once a namespace has been declared, which real
    exports never do, so their cost is one event type and a flag test.
    """
    try:
        root = None
        namespaced = False
        for event, element in etree.iterparse(str(xml_path), events=("start-ns", "end")):
            if event == "start-ns":
                namespaced = True
                continue
            if root is None:
                root = element.getroottree().getroot()
            if (
                namespaced
                and element.getparent() is root
                and root.tag == EXPORT_ROOT_TAG
                and is_namespaced_health_row(element.tag)
            ):
                raise UnsupportedExportError(NAMESPACED_HEALTH_ROWS)
            element.clear()
            # clear() releases contents but leaves a shell in the parent's
            # child list. Discard completed siblings at every nesting depth.
            parent = element.getparent()
            if parent is not None:
                while element.getprevious() is not None:
                    del parent[0]
    except (OSError, etree.XMLSyntaxError) as exc:
        # The message can become a stored fallback warning, so parser text and
        # paths stay only on the chained cause for local tracebacks.
        raise V2CompatibilityError("V2 compatibility gate failed: malformed XML export") from exc
    if root is None or root.tag != EXPORT_ROOT_TAG:
        raise V2CompatibilityError(f"V2 compatibility gate failed: {_ROOT_REQUIREMENT}")


def check_v2_compatibility(
    conn: duckdb.DuckDBPyConnection,
    expected_counts: Mapping[str, int],
) -> CompatibilityReport:
    """Validate canonical V2 output without retaining any health observations."""
    errors: list[str] = []
    checks: list[str] = ["canonical-counts", "child-relations", "category-capture"]
    for stat_name, query in _COUNT_QUERIES.items():
        expected = expected_counts.get(stat_name)
        if expected is None:
            errors.append(f"missing expected count for {stat_name}")
            continue
        row = conn.execute(query).fetchone()
        actual = int(row[0]) if row else -1
        if actual != expected:
            errors.append(f"{stat_name} count {actual} did not match parsed count {expected}")

    for child, query in _CHILD_RELATIONS:
        row = conn.execute(query).fetchone()
        orphan_count = int(row[0]) if row else -1
        if orphan_count:
            errors.append(f"{child} has {orphan_count} orphaned rows")

    category_row = conn.execute(
        "SELECT COUNT(*) FROM records "
        "WHERE type LIKE 'HKCategoryTypeIdentifier%' AND text_value IS NULL"
    ).fetchone()
    missing_category_text = int(category_row[0]) if category_row else -1
    if missing_category_text:
        errors.append(f"{missing_category_text} category records lost their text value")

    return CompatibilityReport(version="v2-compat-1", errors=tuple(errors), checks=tuple(checks))


def require_v2_compatibility(
    conn: duckdb.DuckDBPyConnection,
    expected_counts: Mapping[str, int],
) -> CompatibilityReport:
    """Return the report or prevent staging output from being activated."""
    report = check_v2_compatibility(conn, expected_counts)
    if not report.accepted:
        raise V2CompatibilityError("V2 compatibility gate failed: " + "; ".join(report.errors))
    return report
