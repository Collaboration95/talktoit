"""Shared DuckDB query and row-transfer counter for numeric integration tests."""

from __future__ import annotations

from collections.abc import Callable, Sequence
from unittest.mock import Mock

import duckdb

type FetchedRows = list[tuple[object, ...]]
type FetchAllTransform = Callable[[FetchedRows], FetchedRows]


class _CountingCursor:
    def __init__(
        self,
        cursor: duckdb.DuckDBPyConnection,
        counter: QueryCounter,
        on_fetchall: FetchAllTransform | None = None,
    ) -> None:
        self._cursor = cursor
        self._counter = counter
        self._on_fetchall = on_fetchall

    def fetchall(self) -> FetchedRows:
        rows: FetchedRows = self._cursor.fetchall()
        self._counter.rows_fetched += len(rows)
        if self._on_fetchall is not None:
            return self._on_fetchall(rows)
        return rows


class QueryCounter:
    def __init__(
        self,
        conn: duckdb.DuckDBPyConnection,
        *,
        on_fetchall: FetchAllTransform | None = None,
    ) -> None:
        self._conn = conn
        self._on_fetchall = on_fetchall
        self.executes = 0
        self.rows_fetched = 0
        self.conn: duckdb.DuckDBPyConnection = Mock(spec_set=duckdb.DuckDBPyConnection, wraps=self)

    def execute(
        self,
        query: str,
        parameters: Sequence[object] | None = None,
    ) -> _CountingCursor:
        self.executes += 1
        cursor = (
            self._conn.execute(query)
            if parameters is None
            else self._conn.execute(query, parameters)
        )
        return _CountingCursor(cursor, self, self._on_fetchall)
