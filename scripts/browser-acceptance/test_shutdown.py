"""Loopback readiness and process-group cleanup on macOS and Linux."""

import contextlib
import io
import json
import os
import signal
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, call, patch

import run


class ReadinessTests(unittest.TestCase):
    """Readiness must never contact a proxy or a redirected destination."""

    def test_only_plain_http_on_the_loopback_listener(self) -> None:
        """Do not open a connection for invalid listener origins."""
        with patch.object(run.http.client, "HTTPConnection") as connect:
            for origin in (
                "http://example.invalid:42",
                "https://127.0.0.1:42",
                "http://127.0.0.1",
            ):
                with (
                    self.subTest(origin=origin),
                    self.assertRaisesRegex(ValueError, "loopback"),
                ):
                    run.ready(Mock(), origin)
            connect.assert_not_called()

    def test_redirect_retries_only_the_local_probe(self) -> None:
        """Close every connection, including the successful one."""
        process = Mock()
        process.poll.return_value = None
        with (
            patch.object(run.http.client, "HTTPConnection") as connect,
            patch.object(run.time, "sleep"),
        ):
            connection = connect.return_value
            connection.getresponse.return_value.__enter__.side_effect = [
                Mock(status=302),
                Mock(status=200),
            ]
            run.ready(process, "http://127.0.0.1:1234")
            self.assertEqual(
                connect.call_args_list, [call("127.0.0.1", 1234, timeout=1)] * 2
            )
            self.assertEqual(
                connection.request.call_args_list, [call("GET", "/health")] * 2
            )
            self.assertEqual(connection.close.call_count, 2)


class ShutdownTests(unittest.TestCase):
    """Only a group with no live members may ignore a denied signal."""

    def setUp(self) -> None:
        """Never signal a real process during these tests."""
        self.private = Path(self.enterContext(TemporaryDirectory()))
        self.group = os.getpgrp() + 1000
        self.process = Mock(pid=self.group, args=["synthetic"])
        self.enterContext(patch.object(run, "descendants", return_value={self.group}))
        self.signal = self.enterContext(patch.object(os, "killpg"))
        self.ps = self.enterContext(patch.object(run.subprocess, "check_output"))

    def test_zombie_only_group_can_be_reaped(self) -> None:
        """Treat a denied signal to an exited group as a race."""
        self.signal.side_effect = PermissionError()
        self.ps.return_value = f"{self.group} Z+\n{self.group + 1} S\n"
        run.stop(self.process, self.private, hard=True)
        self.process.wait.assert_called_with(timeout=5)
        self.assertEqual(
            self.signal.call_args_list, [call(self.group, signal.SIGKILL)] * 2
        )

    def test_last_member_exits_between_attempts(self) -> None:
        """Keep the final cleanup check if the group exits during teardown."""
        self.signal.side_effect = [None, PermissionError()]
        self.ps.return_value = f"{self.group + 1} S\n"
        run.stop(self.process, self.private)
        self.assertEqual(
            self.signal.call_args_list,
            [call(self.group, signal.SIGTERM), call(self.group, signal.SIGKILL)],
        )

    def test_denial_with_a_live_member_is_fatal(self) -> None:
        """Require the entire group to be gone."""
        self.signal.side_effect = PermissionError()
        self.ps.return_value = f"{self.group} Z\n{self.group} S+\n"
        with self.assertRaises(PermissionError):
            run.stop(self.process, self.private, hard=True)

    def test_own_group_is_never_signalled(self) -> None:
        """Do not target the test runner."""
        for unsafe in (os.getpgrp(), 1, 0, -1):
            with (
                self.subTest(unsafe=unsafe),
                patch.object(run, "descendants", return_value={unsafe}),
            ):
                with self.assertRaisesRegex(RuntimeError, "process-ownership"):
                    run.stop(self.process, self.private)
        self.signal.assert_not_called()


class BrowserSelectionTests(unittest.TestCase):
    """Browser selection defaults to Chromium and fails closed on invalid engines."""

    def test_default_and_explicit_browser_choices(self) -> None:
        """Accept omitted default Chromium and explicit Chromium or WebKit."""
        artifacts = Path("artifacts")
        self.assertEqual(
            run.parse_args(["--artifacts", str(artifacts)]),
            run.RunArgs(artifacts=artifacts, browser="chromium"),
        )
        self.assertEqual(
            run.parse_args(["--artifacts", str(artifacts), "--browser", "chromium"]),
            run.RunArgs(artifacts=artifacts, browser="chromium"),
        )
        self.assertEqual(
            run.parse_args(["--artifacts", str(artifacts), "--browser=chromium"]),
            run.RunArgs(artifacts=artifacts, browser="chromium"),
        )
        self.assertEqual(
            run.parse_args(["--artifacts", str(artifacts), "--browser", "webkit"]),
            run.RunArgs(artifacts=artifacts, browser="webkit"),
        )
        self.assertEqual(
            run.parse_args(["--artifacts", str(artifacts), "--browser=webkit"]),
            run.RunArgs(artifacts=artifacts, browser="webkit"),
        )

    def test_invalid_and_duplicate_browser_choices_fail_closed(self) -> None:
        """Reject unsupported, abbreviated, empty, path-like, and duplicate flags."""
        for invalid in ("firefox", "chrome", "", "Chromium", "/usr/bin/safari"):
            with (
                self.subTest(invalid=invalid),
                self.assertRaisesRegex(ValueError, "unsupported-browser-engine"),
            ):
                run.validate_browser(invalid)
            with (
                self.subTest(cli_invalid=invalid),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit) as exited,
            ):
                run.parse_args(["--artifacts", "artifacts", "--browser", invalid])
            self.assertEqual(exited.exception.code, 2)
        invalid_cli_cases = [
            ["--artifacts", "artifacts", "--browser="],
            ["--artifacts", "artifacts", "--browser"],
            ["--artifacts", "artifacts", "--b", "webkit"],
            ["--artifacts", "artifacts", "--b=webkit"],
            ["--artifacts", "artifacts", "--br", "chromium"],
            ["--art", "artifacts", "--browser", "webkit"],
            ["--artifacts", "artifacts", "--channel", "chrome"],
            ["--artifacts", "artifacts", "webkit"],
            [
                "--artifacts",
                "artifacts",
                "--browser",
                "chromium",
                "--browser",
                "chromium",
            ],
            [
                "--artifacts",
                "artifacts",
                "--browser",
                "webkit",
                "--browser",
                "webkit",
            ],
            [
                "--artifacts",
                "artifacts",
                "--browser",
                "webkit",
                "--browser=webkit",
            ],
            [
                "--artifacts",
                "artifacts",
                "--browser",
                "chromium",
                "--browser",
                "webkit",
            ],
        ]
        for argv in invalid_cli_cases:
            with (
                self.subTest(argv=argv),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit) as exited,
            ):
                run.parse_args(argv)
            self.assertEqual(exited.exception.code, 2)

    def test_invalid_browser_exits_before_network_filesystem_or_subprocesses(
        self,
    ) -> None:
        """Fail closed before creating artifacts, opening sockets, or spawning tools."""
        with TemporaryDirectory() as directory:
            artifacts = Path(directory) / "fresh-artifacts"
            with (
                patch.object(
                    run.sys,
                    "argv",
                    ["run.py", "--artifacts", str(artifacts), "--browser", "firefox"],
                ),
                patch.object(run.subprocess, "Popen") as popen,
                patch.object(run.subprocess, "check_output") as check_output,
                patch.object(run.socket, "socket") as sock,
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(SystemExit) as exited,
            ):
                run.main()
            self.assertEqual(exited.exception.code, 2)
            self.assertFalse(artifacts.exists())
            popen.assert_not_called()
            check_output.assert_not_called()
            sock.assert_not_called()

    def test_browser_command_passes_selected_engine_to_both_phases(self) -> None:
        """Forward the validated engine explicitly to both journey and recovery."""
        for browser in ("chromium", "webkit"):
            for phase in ("journey", "recovery"):
                with self.subTest(browser=browser, phase=phase):
                    argv = run.browser_command(
                        "/usr/bin/node",
                        phase,
                        "http://127.0.0.1:8123",
                        Path("private"),
                        Path("artifacts"),
                        "/usr/bin/python3",
                        browser,
                    )
                    self.assertEqual(argv[2], phase)
                    self.assertEqual(argv[-2:], ["--browser", browser])
        with self.assertRaisesRegex(ValueError, "unsupported-browser-engine"):
            run.browser_command(
                "/usr/bin/node",
                "journey",
                "http://127.0.0.1:8123",
                Path("private"),
                Path("artifacts"),
                "/usr/bin/python3",
                "firefox",
            )

    def test_browser_runtime_validation_preserves_chromium_and_checks_webkit(
        self,
    ) -> None:
        """Keep exact Chromium receipt shape and verify WebKit identity per phase."""
        chromium_runtime = {"playwright": "pw-test", "chromium": "chromium-test"}
        self.assertEqual(
            run.validate_browser_runtime(chromium_runtime, "chromium"),
            chromium_runtime,
        )
        webkit_runtime = {"playwright": "pw-test", "webkit": "webkit-test"}
        self.assertEqual(
            run.validate_browser_runtime(webkit_runtime, "webkit"),
            webkit_runtime,
        )
        self.assertEqual(
            run.validate_browser_runtime(
                webkit_runtime, "webkit", expected=webkit_runtime
            ),
            webkit_runtime,
        )
        invalid_payloads: list[tuple[object, str, dict[str, str] | None]] = [
            (chromium_runtime, "webkit", None),
            (webkit_runtime, "chromium", None),
            (
                {
                    "playwright": "pw-test",
                    "chromium": "chromium-test",
                    "webkit": "webkit-test",
                },
                "chromium",
                None,
            ),
            ({"playwright": "pw-test", "webkit": ""}, "webkit", None),
            ({"playwright": "", "webkit": "webkit-test"}, "webkit", None),
            (["webkit"], "webkit", None),
            (
                {"playwright": "pw-test", "webkit": "webkit-other"},
                "webkit",
                webkit_runtime,
            ),
            (
                {"playwright": "pw-other", "webkit": "webkit-test"},
                "webkit",
                webkit_runtime,
            ),
        ]
        for payload, engine, expected in invalid_payloads:
            with (
                self.subTest(payload=payload, engine=engine),
                self.assertRaisesRegex(RuntimeError, "browser-engine-mismatch"),
            ):
                run.validate_browser_runtime(payload, engine, expected=expected)

    def test_phase_browser_runtime_clears_stale_file_and_checks_recovery(
        self,
    ) -> None:
        """Clear stale runtime files, require fresh receipts, and detect phase drift."""
        with TemporaryDirectory() as directory:
            private = Path(directory)
            stale_chromium = {"playwright": "pw-test", "chromium": "chromium-test"}
            webkit_runtime = {"playwright": "pw-test", "webkit": "webkit-test"}

            stale_file = private / "browser-runtime.json"
            stale_file.write_text(json.dumps(stale_chromium))
            runtime = run.clear_browser_runtime(private)
            self.assertEqual(runtime, stale_file)
            self.assertFalse(runtime.exists())
            self.assertIsNone(
                run.verify_phase_browser_runtime(runtime, "webkit", exit_code=1)
            )
            with self.assertRaisesRegex(RuntimeError, "browser-runtime-missing"):
                run.verify_phase_browser_runtime(runtime, "webkit", exit_code=0)

            runtime.write_text(json.dumps(webkit_runtime))
            journey_runtime = run.verify_phase_browser_runtime(
                runtime, "webkit", exit_code=0
            )
            self.assertEqual(journey_runtime, webkit_runtime)

            runtime = run.clear_browser_runtime(private)
            self.assertFalse(runtime.exists())
            with self.assertRaisesRegex(RuntimeError, "browser-runtime-missing"):
                run.verify_phase_browser_runtime(
                    runtime, "webkit", exit_code=0, expected=journey_runtime
                )

            changed_recovery_payloads = [
                {"playwright": "pw-test", "webkit": "webkit-other"},
                {"playwright": "pw-other", "webkit": "webkit-test"},
                stale_chromium,
            ]
            for changed in changed_recovery_payloads:
                with (
                    self.subTest(changed=changed),
                    self.assertRaisesRegex(RuntimeError, "browser-engine-mismatch"),
                ):
                    runtime.write_text(json.dumps(changed))
                    run.verify_phase_browser_runtime(
                        runtime, "webkit", exit_code=0, expected=journey_runtime
                    )

            runtime.write_text(json.dumps(webkit_runtime))
            self.assertEqual(
                run.verify_phase_browser_runtime(
                    runtime, "webkit", exit_code=0, expected=journey_runtime
                ),
                journey_runtime,
            )


if __name__ == "__main__":
    unittest.main()
