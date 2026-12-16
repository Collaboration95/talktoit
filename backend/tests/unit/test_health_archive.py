"""Generated Apple Health ZIPs, including intentionally inconsistent metadata."""

from __future__ import annotations

import io
import stat
import struct
import tempfile
import warnings
import zipfile
import zlib

import pytest

import app.ingest.health_archive as ha
from app.ingest.health_archive import HealthArchive, HealthArchiveError

XML = b'<?xml version="1.0" encoding="UTF-8"?><HealthData><Record value="1"/></HealthData>'
GPX = b'<?xml version="1.0" encoding="UTF-8"?><gpx><trk/></gpx>'
PRIVATE_STEM = "private-export-7f3a"
PRIVATE_DATA = "SENSITIVE_PAYLOAD_9B2C"
LIMIT = 1024 * 1024
ROUTES = "workout-routes/"


def _symlink(name):
    info = zipfile.ZipInfo(name)
    info.create_system, info.external_attr = 3, (stat.S_IFLNK | 0o777) << 16
    return info


def _zip(path, entries, comp=zipfile.ZIP_DEFLATED):
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="Duplicate name", category=UserWarning)
        with zipfile.ZipFile(path, "w", compression=comp) as zf:
            for item, data in entries:
                zf.writestr(item, data)
    return path


def _patch_member(path, member, *, encrypt=False, size_crc=None):
    """Patch both headers of a uniquely named member in a comment-free fixture."""
    raw = bytearray(path.read_bytes())
    with zipfile.ZipFile(path) as zf:
        local = zf.getinfo(member).header_offset
    central = raw.rindex(member.encode()) - 46
    assert raw[central : central + 4] == b"PK\x01\x02"
    for flags, crc in ((local + 6, local + 14), (central + 8, central + 16)):
        if encrypt:
            raw[flags] |= 1
        if size_crc is not None:
            size, checksum = size_crc
            struct.pack_into("<I", raw, crc, checksum)
            struct.pack_into("<I", raw, crc + 8, size)
    path.write_bytes(raw)


def _read_xml(archive):
    out = io.BytesIO()
    assert archive.write_xml(out) is None and not out.closed
    return out.getvalue()


def _raises_safe(path, max_bytes=LIMIT, *forbidden):
    with pytest.raises(HealthArchiveError) as exc:
        with HealthArchive(path, max_bytes=max_bytes) as archive:
            archive.write_xml(io.BytesIO())
    msg = str(exc.value).strip()
    assert isinstance(exc.value, ValueError) and msg
    banned = (str(path.parent), path.name, PRIVATE_STEM, *forbidden)
    assert all(not tok or tok not in msg for tok in banned)


class _SinkIO(io.BytesIO):
    def __init__(self, *, limit=None, error=None, fail_at=1):
        super().__init__()
        self.limit, self.error, self.fail_at, self.calls = limit, error, fail_at, 0
        self.largest_write = 0

    def write(self, b):
        self.calls += 1
        self.largest_write = max(self.largest_write, len(b))
        if self.error is not None and self.calls >= self.fail_at:
            raise self.error
        return super().write(memoryview(b)[: self.limit])


@pytest.mark.parametrize("prefix", ["", "apple_health_export/", "custom_2025/"])
def test_layouts_and_route_scoping(tmp_path, prefix):
    entries = [
        (f"{prefix}export.xml", XML),
        (f"{prefix}export_cda.xml", b"<ClinicalDocument/>"),
        (f"{prefix}electrocardiograms/ecg.csv", b"a,b\n"),
        (f"{prefix}{ROUTES}run.gpx", GPX),
        (f"{prefix}unrelated.txt", b"ignored"),
        (f"__MACOSX/{prefix}export.xml", b"<HealthData>mac</HealthData>"),
        (f"other/{ROUTES}other.gpx", b"<gpx>other</gpx>"),
    ]
    if prefix:
        entries.append((f"{ROUTES}stray.gpx", b"<gpx>stray</gpx>"))
    with HealthArchive(_zip(tmp_path / "layout.zip", entries), max_bytes=LIMIT) as archive:
        assert archive.xml_size == len(XML) and _read_xml(archive) == XML
        assert archive.read_gpx(f"/{ROUTES}run.gpx") == GPX
        assert archive.read_gpx(f"{ROUTES}run.gpx") == GPX
        assert archive.read_gpx(f"{ROUTES}other.gpx") is None
        assert archive.read_gpx(f"/{ROUTES}stray.gpx") is None


def test_write_xml_short_writes_and_caller_failures(tmp_path):
    xml = b"<HealthData>" + b"A" * (256 * 1024) + b"</HealthData>"
    path = _zip(tmp_path / "stream.zip", [("export.xml", xml)])
    short = _SinkIO(limit=4096)
    with HealthArchive(path, max_bytes=len(xml)) as archive:
        archive.write_xml(short)
    assert not short.closed and short.getvalue() == xml and short.calls >= len(xml) // 4096
    assert short.largest_write < len(xml)

    class SinkError(RuntimeError):
        pass

    for err, fail_at in ((OSError("disk full"), 1), (SinkError("aborted"), 2)):
        sink = _SinkIO(error=err, fail_at=fail_at)
        with pytest.raises(type(err)) as failure:
            with HealthArchive(path, max_bytes=len(xml)) as archive:
                archive.write_xml(sink)
        assert failure.value is err
        assert not sink.closed and sink.calls == fail_at


def test_lazy_access_and_no_extraction(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    bad = [
        ("export_cda.xml", b"BAD_CDA"),
        ("electrocardiograms/ecg.csv", b"BAD_ECG"),
        ("__MACOSX/export.xml", b"BAD_MAC"),
        (f"{ROUTES}unread_bad.gpx", b"BAD_GPX"),
    ]
    path = _zip(
        tmp_path / "lazy.zip",
        [
            ("export.xml", XML),
            (f"{ROUTES}good.gpx", GPX),
            *((zipfile.ZipInfo(n), d) for n, d in bad),
            ("unrelated_enc.bin", b"secret"),
            (_symlink("unrelated_link.txt"), b"/etc/passwd"),
        ],
    )
    raw = bytearray(path.read_bytes())
    for _, marker in bad:
        raw[raw.index(marker)] ^= 0xFF
    path.write_bytes(raw)
    _patch_member(path, "unrelated_enc.bin", encrypt=True)

    opened, real_open = [], zipfile.ZipFile.open

    def _spy(self, name, *a, **kw):
        opened.append(name.filename if isinstance(name, zipfile.ZipInfo) else name)
        return real_open(self, name, *a, **kw)

    def _forbid(*_a, **_kw):
        raise AssertionError("HealthArchive must not extract")

    for attr, fn in (("open", _spy), ("extract", _forbid), ("extractall", _forbid)):
        monkeypatch.setattr(zipfile.ZipFile, attr, fn)
    with HealthArchive(path, max_bytes=LIMIT) as archive:
        assert _read_xml(archive) == XML
        assert opened == ["export.xml"]
        assert archive.read_gpx(f"{ROUTES}good.gpx") == GPX
        assert opened == ["export.xml", f"{ROUTES}good.gpx"]
    assert list(tmp_path.iterdir()) == [path]


@pytest.mark.parametrize("comp", [zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED])
def test_utf8_and_zip64(tmp_path, monkeypatch, comp):
    xml = '<HealthData><Record sourceName="Montre été 東京"/></HealthData>'.encode()
    gpx = "<gpx><trk><name>Course café 東京</name></trk></gpx>".encode()
    path = tmp_path / f"utf8_z64_{comp}.zip"
    members = [
        ("export_café_東京/export.xml", xml),
        (f"export_café_東京/{ROUTES}parcours_été_🏃.gpx", gpx),
    ]
    with monkeypatch.context() as mp:
        mp.setattr(zipfile, "ZIP64_LIMIT", 64)
        _zip(path, members, comp)
    assert b"PK\x06\x06" in path.read_bytes()
    with HealthArchive(path, max_bytes=LIMIT) as archive:
        assert archive.xml_size == len(xml) and _read_xml(archive) == xml
        assert archive.read_gpx(f"/{ROUTES}parcours_été_🏃.gpx") == gpx


def test_max_bytes_and_forged_small_size(tmp_path):
    big = b"<HealthData>" + b"A" * (2 * 1024 * 1024) + b"</HealthData>"
    ratio = _zip(tmp_path / f"{PRIVATE_STEM}_ratio.zip", [("export.xml", big)])
    assert len(big) // ratio.stat().st_size >= 100
    with HealthArchive(ratio, max_bytes=len(big)) as archive:
        assert _read_xml(archive) == big
    _raises_safe(ratio, len(big) - 1)
    _raises_safe(ratio, max(ratio.stat().st_size * 4, 64 * 1024))

    in_entries = [("export.xml", XML), ("pad", bytes(range(256)) * 16)]
    stored = _zip(tmp_path / f"{PRIVATE_STEM}_in.zip", in_entries, zipfile.ZIP_STORED)
    in_size = stored.stat().st_size
    assert len(XML) < in_size
    with HealthArchive(stored, max_bytes=in_size) as archive:
        assert archive.xml_size == len(XML)
    _raises_safe(stored, in_size - 1)

    forged_xml = b"<HealthData>" + b"B" * (64 * 1024) + b"</HealthData>"
    forged = _zip(tmp_path / f"{PRIVATE_STEM}_forged.zip", [("export.xml", forged_xml)])
    _patch_member(forged, "export.xml", size_crc=(64, zlib.crc32(forged_xml[:64])))
    _raises_safe(forged, 8192)
    _patch_member(forged, "export.xml", size_crc=(len(forged_xml) + 1, zlib.crc32(forged_xml)))
    _raises_safe(forged)


_BAD_XML = (
    "__MACOSX/export.xml a/b/export.xml ../export.xml /export.xml dir\\export.xml C:/export.xml"
).split()


@pytest.mark.parametrize(
    "entries",
    [
        [],
        [("export_cda.xml", b"<ClinicalDocument/>"), (f"{ROUTES}r.gpx", GPX)],
        [("export.xml/", b"")],
        [("export.xml", b"")],
        [("export.xml", XML), ("dir/export.xml", XML)],
        [("a/export.xml", XML), ("b/export.xml", XML)],
        [("export.xml", XML), ("export.xml", XML)],
        [(_symlink("export.xml"), b"/etc/passwd")],
        *([(p, XML)] for p in _BAD_XML),
    ],
)
def test_invalid_xml_layouts_raise_safe_error(tmp_path, entries):
    _raises_safe(_zip(tmp_path / f"{PRIVATE_STEM}_bad.zip", entries), LIMIT, "/etc/passwd")


def test_unreadable_corrupt_encrypted_and_nul_xml(tmp_path):
    secret = f"<HealthData>{PRIVATE_DATA}</HealthData>".encode()
    missing, directory = tmp_path / f"{PRIVATE_STEM}_missing.zip", tmp_path / f"{PRIVATE_STEM}_dir"
    directory.mkdir()
    plain, trunc = tmp_path / f"{PRIVATE_STEM}_plain.zip", tmp_path / f"{PRIVATE_STEM}_trunc.zip"
    plain.write_bytes(secret)
    full = _zip(tmp_path / "base.zip", [("export.xml", XML)]).read_bytes()
    trunc.write_bytes(full[: len(full) // 2])
    enc = _zip(tmp_path / f"{PRIVATE_STEM}_enc.zip", [("export.xml", XML)])
    _patch_member(enc, "export.xml", encrypt=True)
    nul = _zip(tmp_path / f"{PRIVATE_STEM}_nul.zip", [("export.xmlX.txt", XML)])
    nul.write_bytes(nul.read_bytes().replace(b"export.xmlX.txt", b"export.xml\x00.txt"))
    scrc = _zip(tmp_path / f"{PRIVATE_STEM}_scrc.zip", [("export.xml", secret)], zipfile.ZIP_STORED)
    raw = bytearray(scrc.read_bytes())
    raw[raw.index(PRIVATE_DATA.encode())] ^= 0xFF
    scrc.write_bytes(raw)
    dcrc = _zip(tmp_path / f"{PRIVATE_STEM}_dcrc.zip", [("export.xml", secret)])
    _patch_member(dcrc, "export.xml", size_crc=(len(secret), zlib.crc32(secret) ^ 1))
    for bad in (missing, directory, plain, trunc, enc, nul, scrc, dcrc):
        _raises_safe(bad, LIMIT, PRIVATE_DATA)


def test_directory_and_member_guards(tmp_path, monkeypatch):
    monkeypatch.setattr(ha, "MAX_MEMBERS", 3)
    ok = _zip(tmp_path / "ok.zip", [("export.xml", XML), ("a", b"1"), ("b", b"2")])
    with HealthArchive(ok, max_bytes=LIMIT) as archive:
        assert archive.xml_size == len(XML)
    four = [("export.xml", XML), ("a", b"1"), ("b", b"2"), ("c", b"3")]
    many = _zip(tmp_path / f"{PRIVATE_STEM}_many.zip", four)
    over = _zip(tmp_path / f"{PRIVATE_STEM}_over.zip", [("export.xml", XML)])
    under = tmp_path / f"{PRIVATE_STEM}_under.zip"
    under.write_bytes(many.read_bytes())
    for p, cnt in ((under, 1), (over, 10)):
        raw = bytearray(p.read_bytes())
        struct.pack_into("<HH", raw, raw.rfind(b"PK\x05\x06") + 8, cnt, cnt)
        p.write_bytes(raw)
    long_dir = [("export.xml", XML), (f"{ROUTES}{'x' * 80}.gpx", GPX)]
    large = _zip(tmp_path / f"{PRIVATE_STEM}_dir.zip", long_dir)

    def must_not_load_directory(*args, **kwargs):
        pytest.fail("Reject this directory before ZipFile allocates the entries")

    monkeypatch.setattr(zipfile.ZipFile, "__init__", must_not_load_directory)
    for bad in (many, under, over):
        _raises_safe(bad)
    monkeypatch.setattr(ha, "MAX_DIRECTORY_BYTES", 100)
    _raises_safe(large)


def test_two_names_cannot_share_a_local_header(tmp_path):
    path = _zip(tmp_path / "overlap.zip", [("export.xml", XML), ("other", GPX)])
    raw = bytearray(path.read_bytes())
    struct.pack_into("<I", raw, raw.rindex(b"PK\x01\x02") + 42, 0)
    path.write_bytes(raw)
    _raises_safe(path)


def test_invalid_routes_return_none_without_blocking_xml(tmp_path, monkeypatch):
    monkeypatch.setattr(ha, "MAX_ROUTE_BYTES", 256)
    forged_gpx = b"<gpx>" + b"G" * (64 * 1024) + b"</gpx>"
    gpx_names = "good.gpx dup.gpx dup.gpx enc.gpx nul.gpxX.txt ../escape.gpx sub/nested.gpx".split()
    entries = [
        ("export.xml", XML),
        *((f"{ROUTES}{n}", GPX) for n in gpx_names),
        (zipfile.ZipInfo(f"{ROUTES}corrupt.gpx"), b"<gpx>CORRUPT_ROUTE</gpx>"),
        (f"{ROUTES}empty.gpx", b""),
        (_symlink(f"{ROUTES}link.gpx"), b"/etc/passwd"),
        ("workout-routes\\win.gpx", GPX),
        (f"{ROUTES}notes.txt", b"not gpx"),
        ("electrocardiograms/ecg.csv", b"ecg"),
        (f"{ROUTES}forged.gpx", forged_gpx),
    ]
    path = _zip(tmp_path / "bad_routes.zip", entries)
    raw = bytearray(path.read_bytes())
    raw[raw.index(b"CORRUPT_ROUTE")] ^= 0xFF
    path.write_bytes(bytes(raw).replace(b"nul.gpxX.txt", b"nul.gpx\x00.txt"))
    _patch_member(path, f"{ROUTES}enc.gpx", encrypt=True)
    _patch_member(path, f"{ROUTES}forged.gpx", size_crc=(64, zlib.crc32(forged_gpx[:64])))

    bad_names = (
        "corrupt.gpx empty.gpx dup.gpx link.gpx enc.gpx nul.gpx win.gpx "
        "escape.gpx notes.txt sub/nested.gpx missing.gpx forged.gpx ../export.xml"
    ).split()
    other_refs = (
        f"/{ROUTES}../export.xml ../export.xml workout-routes\\good.gpx export.xml "
        f"/export.xml electrocardiograms/ecg.csv good.gpx /good.gpx //{ROUTES}good.gpx"
    ).split()
    refs = [*(f"{ROUTES}{n}" for n in bad_names), *other_refs, f"{ROUTES}good.gpx\x00", "", "   "]
    with HealthArchive(path, max_bytes=LIMIT) as archive:
        assert _read_xml(archive) == XML and archive.read_gpx(f"{ROUTES}good.gpx") == GPX
        assert [ref for ref in refs if archive.read_gpx(ref) is not None] == []


def test_route_budgets(tmp_path, monkeypatch):
    monkeypatch.setattr(ha, "MAX_ROUTE_BYTES", 128)
    monkeypatch.setattr(ha, "MAX_TOTAL_ROUTE_BYTES", 300)
    exact, over = GPX.ljust(128), GPX.ljust(129)
    ra, rb = GPX.ljust(100), GPX.ljust(100, b"\n")
    routes = [("exact.gpx", exact), ("over.gpx", over), ("a.gpx", ra), ("b.gpx", rb)]
    path = _zip(
        tmp_path / "budgets.zip", [("export.xml", XML), *((f"{ROUTES}{k}", v) for k, v in routes)]
    )
    for calls, expected in (
        ((f"{ROUTES}exact.gpx", f"{ROUTES}over.gpx", f"{ROUTES}a.gpx"), [exact, None, ra]),
        (
            (f"{ROUTES}a.gpx", f"/{ROUTES}a.gpx", f"{ROUTES}a.gpx", f"{ROUTES}a.gpx"),
            [ra, ra, ra, None],
        ),
        (
            (f"{ROUTES}a.gpx", f"{ROUTES}b.gpx", f"{ROUTES}a.gpx", f"{ROUTES}b.gpx"),
            [ra, rb, ra, None],
        ),
    ):
        with HealthArchive(path, max_bytes=LIMIT) as archive:
            assert [archive.read_gpx(r) for r in calls] == expected
            assert _read_xml(archive) == XML

    # Corrupt reads still consume the budget. A new context gets a new budget.
    _patch_member(path, f"{ROUTES}a.gpx", size_crc=(len(ra), zlib.crc32(ra) ^ 1))
    monkeypatch.setattr(ha, "MAX_TOTAL_ROUTE_BYTES", len(ra))
    reader = HealthArchive(path, max_bytes=LIMIT)
    with reader:
        assert reader.read_gpx(f"{ROUTES}a.gpx") is None
        assert reader.read_gpx(f"{ROUTES}b.gpx") is None
    with reader:
        assert reader.read_gpx(f"{ROUTES}b.gpx") == rb


def test_truncated_deflate_stream_raises_safe(tmp_path):
    path = _zip(tmp_path / f"{PRIVATE_STEM}_deflate.zip", [("export.xml", b"<HealthData/>")])
    raw = bytearray(path.read_bytes())
    cd = raw.index(b"PK\x01\x02")
    csize = struct.unpack_from("<I", raw, 18)[0]
    assert csize == struct.unpack_from("<I", raw, cd + 20)[0] > 1
    struct.pack_into("<I", raw, 18, csize - 1)
    struct.pack_into("<I", raw, cd + 20, csize - 1)
    path.write_bytes(raw)
    _raises_safe(path)


def test_unicode_path_extra_field_alias_ignored(tmp_path):
    def _alias_info(alias: bytes) -> zipfile.ZipInfo:
        info = zipfile.ZipInfo("unrelated.bin")
        info.extra = (
            struct.pack("<HHBI", 0x7075, 5 + len(alias), 1, zlib.crc32(b"unrelated.bin")) + alias
        )
        return info

    _raises_safe(_zip(tmp_path / f"{PRIVATE_STEM}_u_xml.zip", [(_alias_info(b"export.xml"), XML)]))
    gpx_zip = _zip(
        tmp_path / "u_gpx.zip",
        [("export.xml", XML), (_alias_info(f"{ROUTES}alias.gpx".encode()), GPX)],
    )
    with HealthArchive(gpx_zip, max_bytes=LIMIT) as archive:
        assert _read_xml(archive) == XML and archive.read_gpx(f"{ROUTES}alias.gpx") is None


def test_source_symlink_and_local_encrypted_flag_rejected(tmp_path):
    target = _zip(tmp_path / f"{PRIVATE_STEM}_target.zip", [("export.xml", XML)])
    link = tmp_path / f"{PRIVATE_STEM}_link.zip"
    link.symlink_to(target)
    _raises_safe(link, LIMIT, target.name)

    lf_enc = _zip(tmp_path / f"{PRIVATE_STEM}_lf_enc.zip", [("export.xml", XML)])
    raw = bytearray(lf_enc.read_bytes())
    struct.pack_into("<H", raw, 6, struct.unpack_from("<H", raw, 6)[0] | 0x1)
    lf_enc.write_bytes(raw)
    _raises_safe(lf_enc)


def test_write_xml_no_progress_sink_raises_oserror(tmp_path):
    path = _zip(tmp_path / "valid.zip", [("export.xml", XML)])
    sink = _SinkIO(limit=0, error=AssertionError("zero-progress write retried"), fail_at=2)
    with pytest.raises(OSError):
        with HealthArchive(path, max_bytes=LIMIT) as archive:
            archive.write_xml(sink)
    assert not sink.closed and sink.calls == 1
