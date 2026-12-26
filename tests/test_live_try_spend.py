#!/usr/bin/env python3
"""Live-try spend.

The behavior lives in PHP (one lock, in-memory backfill, both copies).
This wrapper runs that file so the Python suite fails when the spend tests fail.
"""

import json
import os
import shutil
import signal
import socket
import subprocess
import tempfile
import time
import unittest
import urllib.error
import urllib.request
from contextlib import suppress
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PHP_TEST = ROOT / "tests" / "test_live_try_spend.php"
GALLERY_SPEND = ROOT / "inkvoke" / "gallery" / "spend.json"


class LiveTrySpendTests(unittest.TestCase):
    def test_php_spend_suite(self):
        with subprocess.Popen(
            ["php", str(PHP_TEST)],
            cwd=ROOT,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        ) as suite:
            try:
                stdout, stderr = suite.communicate(timeout=8)
            except subprocess.TimeoutExpired:
                with suppress(ProcessLookupError):
                    os.killpg(suite.pid, signal.SIGKILL)
                stdout, stderr = suite.communicate()
                self.fail(f"PHP spend suite timed out after 8 seconds\n{stdout}{stderr}")
        self.assertEqual(
            suite.returncode,
            0,
            stdout + stderr,
        )
        self.assertIn(
            "PASS test_corrupt_public_file_plus_trials_records_the_trial_sum_plus_this_try",
            stdout,
        )

    def test_failed_public_write_preserves_the_prior_tally(self):
        program = """
require 'inkvoke/live_try_spend.php';
pcntl_signal(SIGXFSZ, SIG_IGN);
if (!posix_setrlimit(POSIX_RLIMIT_FSIZE, (int) $argv[1], (int) $argv[1])) {
    exit(2);
}
echo json_encode(LiveTrySpend::record(0.25, 4, $argv[2], $argv[3], $argv[4]));
"""
        original = b'{"total_usd":1,"image_count":2,"updated_at":3}'
        for limit in (0, 16):
            with self.subTest(limit=limit), tempfile.TemporaryDirectory() as directory:
                public, durable, trials = (Path(directory) / name for name in ("public", "durable", "trials"))
                public.write_bytes(original)
                durable.write_bytes(b"prior durable bytes")
                public.chmod(0o600)
                completed = subprocess.run(
                    [
                        "php", "-d", "display_errors=1", "-d", "log_errors=0",
                        "-r", program, "--", str(limit), str(public), str(durable), str(trials),
                    ],
                    cwd=ROOT, capture_output=True, text=True, timeout=5,
                )
                self.assertEqual(completed.returncode, 0, completed.stderr)
                self.assertEqual(
                    json.loads(completed.stdout), {"total_usd": 1, "image_count": 2, "updated_at": 3},
                )
                self.assertEqual(public.read_bytes(), original)
                self.assertEqual(public.stat().st_mode & 0o777, 0o600)
                self.assertEqual(durable.read_bytes(), b"prior durable bytes")
                if limit == 16:
                    self.assertIn("failed restoring", completed.stderr)

    def test_public_open_failure_returns_the_readable_durable_tally(self):
        program = """
require 'inkvoke/live_try_spend.php';
ini_set('open_basedir', $argv[1]);
set_error_handler(static function (int $severity, string $message): never {
    throw new ErrorException($message, 0, $severity);
});
echo json_encode(LiveTrySpend::record(0.25, 4, $argv[2], $argv[3], $argv[4]));
"""
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            allowed = root / "allowed"
            allowed.mkdir()
            durable = allowed / "durable"
            durable.write_text('{"total_usd":1,"image_count":2,"updated_at":3}', encoding="utf-8")
            completed = subprocess.run(
                [
                    "php", "-r", program, "--", str(allowed), str(root / "public"),
                    str(durable), str(allowed / "trials"),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=5,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            self.assertEqual(json.loads(completed.stdout), {"total_usd": 1, "image_count": 2, "updated_at": 3})

    @unittest.skipUnless(shutil.which("strace"), "requires strace to inject a durable write error")
    def test_exception_during_durable_write_preserves_the_prior_copy(self):
        program = """
require 'inkvoke/live_try_spend.php';
set_error_handler(static function (int $severity, string $message): never {
    throw new ErrorException($message, 0, $severity);
});
echo json_encode(LiveTrySpend::record(0.5, 101, $argv[1], $argv[2], $argv[3]));
"""
        with tempfile.TemporaryDirectory() as directory:
            public, durable, trials = (Path(directory) / name for name in ("public", "durable", "trials"))
            original = b'{"total_usd":0.25,"image_count":1,"updated_at":100}'
            public.write_bytes(original)
            durable.write_bytes(original)
            durable.chmod(0o600)
            completed = subprocess.run(
                [
                    "strace", "-qq", "-o", os.devnull, "-P", str(durable), "-e", "trace=write",
                    "-e", "inject=write:error=EIO:when=1+1",
                    "php", "-r", program, "--", str(public), str(durable), str(trials),
                ],
                cwd=ROOT, capture_output=True, text=True, timeout=5,
            )
            self.assertEqual(completed.returncode, 0, completed.stderr)
            updated = {"total_usd": 0.75, "image_count": 2, "updated_at": 101}
            self.assertEqual(json.loads(completed.stdout), updated)
            public_tally = json.loads(public.read_bytes())
            self.assertEqual({key: public_tally[key] for key in updated}, updated)
            self.assertEqual(durable.read_bytes(), original)
            self.assertEqual(durable.stat().st_mode & 0o777, 0o600)
            self.assertIn(str(durable), completed.stderr)
            self.assertNotIn("failed restoring", completed.stderr)

    def test_web_request_does_not_run_the_spend_harness(self):
        before = GALLERY_SPEND.read_bytes()
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        server = subprocess.Popen(
            ["php", "-S", f"127.0.0.1:{port}", "-t", str(ROOT)],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            deadline = time.time() + 5
            while time.time() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), 0.2):
                        break
                except OSError:
                    time.sleep(0.05)
            else:
                self.fail("local php server did not accept a connection")
            url = f"http://127.0.0.1:{port}/tests/test_live_try_spend.php"
            try:
                with urllib.request.urlopen(url, timeout=30) as response:
                    status = response.status
                    content_type = response.headers.get("Content-Type", "")
                    body = response.read(4000)
            except urllib.error.HTTPError as error:
                status = error.code
                content_type = error.headers.get("Content-Type", "")
                body = error.read(4000)
        finally:
            server.kill()
            server.wait(timeout=5)
        self.assertEqual(
            status,
            404,
            f"a web request ran the harness (status {status}, {content_type})",
        )
        self.assertNotIn("application/json", content_type)
        self.assertNotIn(b"PASS ", body)
        self.assertNotIn(b"FAIL ", body)
        self.assertEqual(GALLERY_SPEND.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()
