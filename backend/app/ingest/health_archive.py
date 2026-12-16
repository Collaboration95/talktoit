"""Stream one Apple Health export.xml without extracting archive paths.

The directory is limited to 50,000 members and 16 MiB. Only stored and DEFLATE
members are supported. The caller's max_bytes applies independently to the ZIP
and its uncompressed XML. Parsing and route opt-in belong to the caller.

Each requested GPX can be up to 16 MiB. An open archive has a 512 MiB route
budget. Starting a read reserves its declared size, including repeated reads
and attempts that fail integrity checks. No route payloads are cached.
"""

from __future__ import annotations

import copy
import os
import stat
import struct
import unicodedata
import zipfile
import zlib
from collections.abc import Generator
from contextlib import ExitStack, closing
from pathlib import Path
from typing import BinaryIO, Self

MAX_MEMBERS = 50_000
MAX_DIRECTORY_BYTES = 16 * 1024 * 1024
MAX_ROUTE_BYTES = 16 * 1024 * 1024
MAX_TOTAL_ROUTE_BYTES = 512 * 1024 * 1024

_CHUNK_SIZE = 64 * 1024
_ROUTE_DIR = "workout-routes/"
_ALLOWED_METHODS = frozenset({zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED})
_ENCRYPTED_FLAGS = 0x0001 | 0x0040 | 0x2000
_UNSUPPORTED_FLAGS = _ENCRYPTED_FLAGS | 0x0020
_BAD_DOS_ATTRS = 0x0008 | 0x0010 | 0x0400  # volume label, dir, reparse point
_ZIP_ERRORS = (
    zipfile.BadZipFile,
    zlib.error,
    EOFError,
    struct.error,
    OverflowError,
    RuntimeError,
    OSError,
    ValueError,
)

_INVALID_ARCHIVE_MSG = "Could not read the archive. Choose a fresh Apple Health ZIP export."
_SIZE_ERROR = "The ZIP or export.xml exceeds the import limit. Choose a smaller export."
_INTEGRITY_ERROR_MSG = "The archive is incomplete or damaged. Choose a fresh Apple Health ZIP."


class HealthArchiveError(ValueError):
    """Actionable error raised when a local health archive is invalid or unsafe."""


def _is_safe_segment(seg: str) -> bool:
    if not seg or seg in (".", "..") or "/" in seg or "\\" in seg:
        return False
    if len(seg) >= 2 and seg[0].isascii() and seg[0].isalpha() and seg[1] == ":":
        return False
    return not any(unicodedata.category(ch) in {"Cc", "Zl", "Zp"} for ch in seg)


def _looks_like_export_xml(info: zipfile.ZipInfo) -> bool:
    """Count ambiguous spellings too, but never use a normalized name to open a file."""
    if info.orig_filename == info.filename and info.filename.startswith("__MACOSX/"):
        return False
    for raw in (info.orig_filename, info.filename):
        name = raw.partition("\x00")[0].replace("\\", "/").rstrip("/")
        if name.rpartition("/")[2].strip() == "export.xml":
            return True
    return False


def _is_valid_member(info: zipfile.ZipInfo) -> bool:
    return (
        info.orig_filename == info.filename
        and info.file_size > 0
        and not info.is_dir()
        and not (info.external_attr & _BAD_DOS_ATTRS)
        and stat.S_IFMT(info.external_attr >> 16) in (0, stat.S_IFREG)
        and info.volume == 0
        and (info.flag_bits & _UNSUPPORTED_FLAGS) == 0
        and info.compress_type in _ALLOWED_METHODS
        and info.compress_size > 0
        and (info.compress_type != zipfile.ZIP_STORED or info.compress_size == info.file_size)
    )


def _open_archive(path: str, flags: int) -> int:
    # Avoid following a symlink or blocking on a FIFO before fstat verifies the file.
    return os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK)


def _preflight_central_directory(fp: BinaryIO, file_size: int) -> int:
    """Validate EOCD/ZIP64 directory bounds and walk central records before ZipFile loads."""
    # Use the same end record as CPython's ZipFile, which otherwise reads the entire
    # directory and constructs a ZipInfo for every entry before we can apply limits.
    end_rec_fn = getattr(zipfile, "_EndRecData", None)
    rec = end_rec_fn(fp) if callable(end_rec_fn) else None
    if not isinstance(rec, list) or len(rec) < 9:
        raise HealthArchiveError(_INVALID_ARCHIVE_MSG)
    sig, disk, cd_disk, here, count, size, offset, comment_len = rec[:8]
    # Accept standard ZIP64 trailers (56-byte end record and 20-byte locator).
    eocd_len = 22 + comment_len + (76 if sig == b"PK\x06\x06" else 0)
    if disk or cd_disk or here != count or len(rec[8]) != comment_len:
        raise HealthArchiveError(_INVALID_ARCHIVE_MSG)
    if offset + size + eocd_len != file_size:
        raise HealthArchiveError(_INVALID_ARCHIVE_MSG)
    if size > MAX_DIRECTORY_BYTES or count > MAX_MEMBERS:
        raise HealthArchiveError("The ZIP directory is too large. Choose a smaller export.")
    # Check the actual record boundaries. ZipFile does not trust the declared count.
    pos, end = offset, offset + size
    for _ in range(count):
        if pos + 46 > end:
            raise HealthArchiveError(_INVALID_ARCHIVE_MSG)
        fp.seek(pos)
        header = fp.read(46)
        if len(header) != 46 or header[:4] != b"PK\x01\x02":
            raise HealthArchiveError(_INVALID_ARCHIVE_MSG)
        pos += 46 + sum(struct.unpack_from("<HHH", header, 28))  # name, extra, comment
    if pos != end:
        raise HealthArchiveError(_INVALID_ARCHIVE_MSG)
    return offset


def _check_local_header(fp: BinaryIO, info: zipfile.ZipInfo) -> None:
    # ZipFile checks the filename but uses the directory's flags and compression.
    fp.seek(info.header_offset + 6)
    if struct.unpack("<HH", fp.read(4)) != (info.flag_bits, info.compress_type):
        raise HealthArchiveError(_INVALID_ARCHIVE_MSG)


def _iter_member_chunks(
    zf: zipfile.ZipFile, fp: BinaryIO, info: zipfile.ZipInfo, max_bytes: int
) -> Generator[bytes, None, None]:
    """Stream verified chunks via ``ZipFile.open`` with a +1 byte EOF/overrun sentinel."""
    try:
        _check_local_header(fp, info)
        remaining = info.file_size
        if remaining > max_bytes:
            raise HealthArchiveError(_SIZE_ERROR)
        # ZipExtFile silently clips at file_size, even if a forged CRC matches just
        # that prefix. Give the decoder one byte of headroom, never the destination.
        sentinel = copy.copy(info)
        sentinel.file_size = remaining + 1
        with zf.open(sentinel, mode="r") as stream:
            while remaining:
                request = min(_CHUNK_SIZE, remaining)
                chunk = stream.read(request)
                if not chunk or len(chunk) > request:
                    raise HealthArchiveError(_INTEGRITY_ERROR_MSG)
                remaining -= len(chunk)
                yield chunk
            # Probe for a hidden suffix without advancing past the declared size.
            if not isinstance(stream, zipfile.ZipExtFile) or stream.peek(1):
                raise HealthArchiveError(_INTEGRITY_ERROR_MSG)
            if info.compress_type == zipfile.ZIP_DEFLATED:
                # CPython-specific check (3.12-3.14): ZipExtFile marks EOF when compressed
                # bytes end even if the DEFLATE terminator is missing or trailing data remains.
                decompressor = getattr(stream, "_decompressor", None)
                if (
                    decompressor is None
                    or not getattr(decompressor, "eof", False)
                    or getattr(decompressor, "unused_data", b"")
                ):
                    raise HealthArchiveError(_INTEGRITY_ERROR_MSG)
    except HealthArchiveError:
        raise
    except _ZIP_ERRORS:
        raise HealthArchiveError(_INTEGRITY_ERROR_MSG) from None


def _write_all(output: BinaryIO, data: bytes) -> None:
    with memoryview(data) as view:
        offset = 0
        while offset < len(view):
            written = output.write(view[offset:])
            if type(written) is not int or written <= 0 or written > len(view) - offset:
                raise OSError("Output stream failed to make valid write progress.")
            offset += written


class HealthArchive:
    """Context manager for safe, bounded access to a local Apple Health ZIP archive."""

    def __init__(self, path: Path, *, max_bytes: int) -> None:
        """Initialize the reader with an independent file and XML byte limit."""
        if type(max_bytes) is not int or max_bytes <= 0:
            raise HealthArchiveError("Maximum archive byte limit must be a positive integer.")
        self._path, self._max_bytes = Path(path), max_bytes
        self._resources = ExitStack()
        self._fp: BinaryIO | None = None
        self._zf: zipfile.ZipFile | None = None
        self._xml_info: zipfile.ZipInfo | None = None
        self._routes: dict[str, zipfile.ZipInfo | None] = {}
        self._route_bytes_charged = 0

    def __enter__(self) -> Self:
        """Open and validate archive metadata without extracting or reading payloads."""
        if self._fp is not None:
            raise HealthArchiveError("Health archive is already open.")
        with ExitStack() as stack:
            try:
                fp = stack.enter_context(open(self._path, "rb", opener=_open_archive))
                source = os.fstat(fp.fileno())
                if not stat.S_ISREG(source.st_mode):
                    raise HealthArchiveError(_INVALID_ARCHIVE_MSG)
                if source.st_size > self._max_bytes:
                    raise HealthArchiveError(_SIZE_ERROR)
                start_dir = _preflight_central_directory(fp, source.st_size)
                zf = stack.enter_context(zipfile.ZipFile(fp))
                infos = zf.infolist()
                offsets = {i.header_offset for i in infos if 0 <= i.header_offset < start_dir}
                if len(offsets) != len(infos):
                    raise HealthArchiveError(_INVALID_ARCHIVE_MSG)
                root, xml = self._select_xml(infos)
                _check_local_header(fp, xml)
                self._routes = self._index_routes(infos, root)
            except HealthArchiveError:
                raise
            except _ZIP_ERRORS:
                raise HealthArchiveError(_INVALID_ARCHIVE_MSG) from None
            self._fp, self._zf, self._xml_info = fp, zf, xml
            self._resources = stack.pop_all()
        return self

    def __exit__(self, *_exc: object) -> None:
        """Close archive handles and clear per-context state."""
        self._zf = self._fp = self._xml_info = None
        self._routes.clear()
        self._route_bytes_charged = 0
        self._resources.close()

    def _require_open(self) -> tuple[zipfile.ZipFile, BinaryIO, zipfile.ZipInfo]:
        if self._zf is None or self._fp is None or self._xml_info is None:
            raise HealthArchiveError("Health archive must be opened with a context manager.")
        return self._zf, self._fp, self._xml_info

    def _select_xml(self, infos: list[zipfile.ZipInfo]) -> tuple[str, zipfile.ZipInfo]:
        candidates = [info for info in infos if _looks_like_export_xml(info)]
        if len(candidates) != 1:
            raise HealthArchiveError(
                "Choose an Apple Health ZIP containing exactly one export.xml."
            )
        xml = candidates[0]
        folder, separator, name = xml.filename.rpartition("/")
        if name != "export.xml" or (separator and not _is_safe_segment(folder)):
            raise HealthArchiveError(
                "Choose a ZIP with export.xml at the top level or inside a single folder."
            )
        if not _is_valid_member(xml):
            raise HealthArchiveError(
                "Choose an Apple Health ZIP with a nonempty, unencrypted export.xml."
            )
        if xml.file_size > self._max_bytes:
            raise HealthArchiveError(_SIZE_ERROR)
        return folder + separator, xml

    @staticmethod
    def _index_routes(
        infos: list[zipfile.ZipInfo], selected_root: str
    ) -> dict[str, zipfile.ZipInfo | None]:
        prefix = selected_root + _ROUTE_DIR
        routes: dict[str, zipfile.ZipInfo | None] = {}
        for info in infos:
            # A Unicode override or NUL truncation makes both spellings ambiguous.
            for path in {info.filename, info.orig_filename}:
                if not path.startswith(prefix) or not path.endswith(".gpx"):
                    continue
                name = path.removeprefix(prefix)
                if len(name) > 4 and _is_safe_segment(name):
                    key = _ROUTE_DIR + name
                    routes[key] = info if key not in routes and _is_valid_member(info) else None
        return routes

    @property
    def xml_size(self) -> int:
        """Uncompressed byte size of the validated ``export.xml`` member."""
        return self._require_open()[2].file_size

    def write_xml(self, output: BinaryIO) -> None:
        """Stream into a caller-owned handle. Discard partial output if an error occurs."""
        zf, fp, xml_info = self._require_open()
        with closing(_iter_member_chunks(zf, fp, xml_info, self._max_bytes)) as chunks:
            for chunk in chunks:
                _write_all(output, chunk)

    def read_gpx(self, reference: str) -> bytes | None:
        """Read one GPX route on demand, returning ``None`` for invalid or over-budget routes."""
        zf, fp, _ = self._require_open()
        if type(reference) is not str:
            return None
        info = self._routes.get(reference.removeprefix("/"))
        limit = min(MAX_ROUTE_BYTES, MAX_TOTAL_ROUTE_BYTES - self._route_bytes_charged)
        if info is None or info.file_size > limit:
            return None
        self._route_bytes_charged += info.file_size
        try:
            return b"".join(_iter_member_chunks(zf, fp, info, limit))
        except HealthArchiveError:
            return None
