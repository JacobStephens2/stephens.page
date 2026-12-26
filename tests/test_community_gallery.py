"""Exercise Community gallery publication through PHP CLI and real files."""

import base64
import fcntl
import json
import os
import select
import shutil
import subprocess
import tempfile
import threading
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from struct import unpack_from
from zlib import crc32


ROOT = Path(__file__).resolve().parents[1]
PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4//8/AAX+Av4N70a4AAAAAElFTkSuQmCC"
)
PUBLISH = r"""
require 'inkvoke/community_gallery.php';
if (isset($argv[2])) {
    pcntl_signal(SIGXFSZ, SIG_IGN);
    $limit = (int) $argv[2];
    if (!posix_setrlimit(POSIX_RLIMIT_FSIZE, $limit, $limit)) {
        exit(2);
    }
}
[$payload, $prompt, $by, $cost] = json_decode(stream_get_contents(STDIN), true, 512, JSON_THROW_ON_ERROR);
echo json_encode(CommunityGallery::publish($argv[1], $payload, $prompt, $by, $cost), JSON_THROW_ON_ERROR);
"""


def publication_input(image=PNG, prompt="a paper boat", by="", cost=None):
    return json.dumps([base64.b64encode(image).decode(), prompt, by, cost])


def run_publication(gallery, image=PNG, prompt="a paper boat", by="", cost=None, limit=None):
    command = ["php", "-r", PUBLISH, "--", str(gallery)]
    if limit is not None:
        command.append(str(limit))
    result = subprocess.run(
        command, input=publication_input(image, prompt, by, cost),
        cwd=ROOT, capture_output=True, text=True, timeout=5,
    )
    if result.returncode:
        raise AssertionError(f"PHP publication exited {result.returncode}\n{result.stderr}")
    return result


def publish(gallery, **kwargs):
    return json.loads(run_publication(gallery, **kwargs).stdout)


def item(id, **fields):
    return {"id": id, "file": f"{id}.png", "url": f"gallery/{id}.png", **fields}


class CommunityGalleryTests(unittest.TestCase):
    def setUp(self):
        folder = self.enterContext(tempfile.TemporaryDirectory())
        self.gallery = Path(folder) / "gallery"
        self.manifest = self.gallery / "manifest.json"

    def seed_manifest(self, items, **metadata):
        self.gallery.mkdir(exist_ok=True)
        original = json.dumps({"items": items, **metadata}, separators=(",", ":")).encode()
        self.manifest.write_bytes(original)
        return original

    def read_manifest(self):
        return json.loads(self.manifest.read_bytes())

    def test_first_publication_lists_the_complete_image_and_root_seed(self):
        entry = publish(self.gallery, prompt="<`" + "é" * 160 + ">", by="  ", cost=0.025)

        self.assertRegex(entry["id"], r"^\d{8}-\d{6}-[0-9a-f]{8}$")
        self.assertGreater(entry["ts"], 0)
        self.assertEqual(entry, {
            "id": entry["id"], "file": entry["id"] + ".png", "url": f"gallery/{entry['id']}.png",
            "prompt": "é" * 158, "by": "anonymous", "ts": entry["ts"], "model": "gpt-image-2",
            "quality": "medium", "size": "1024x1024", "cost_usd": 0.025,
        })
        image = (self.gallery / entry["file"]).read_bytes()
        self.assertEqual(image, PNG)
        offset = 8
        while offset < len(image):
            length, = unpack_from(">I", image, offset)
            end = offset + 8 + length
            chunk = image[offset + 4:end]
            expected, = unpack_from(">I", image, end)
            self.assertEqual(crc32(chunk), expected, f"bad PNG checksum in {chunk[:4]!r}")
            offset = end + 4
        published, seed = self.read_manifest()["items"]
        self.assertEqual(published, entry)
        self.assertEqual(seed["id"], "lighthouse")
        self.assertEqual(seed["url"], "lighthouse.png")
        self.assertIs(seed["pinned"], True)

    def test_accepted_payload_types_keep_their_file_extensions(self):
        for magic, extension in ((b"\xff\xd8\xff", ".jpg"), (b"RIFF\x00\x00\x00\x00WEBP", ".webp")):
            with self.subTest(extension=extension):
                image = magic.ljust(64, b"\x00")
                entry = publish(self.gallery, image=image, by="  Demo artist  ")
                self.assertTrue(entry["file"].endswith(extension))
                self.assertEqual(entry["by"], "Demo artist")
                self.assertIsNone(entry["cost_usd"])
                self.assertEqual(self.read_manifest()["items"][0], entry)
                self.assertEqual((self.gallery / entry["file"]).read_bytes(), image)

    def test_rejects_short_and_non_image_payloads(self):
        for image in (PNG[:30], b"text" * 20):
            with self.subTest(image=image):
                self.assertIsNone(publish(self.gallery, image=image))
                self.assertFalse(self.manifest.exists())

    def test_preserves_metadata_flags_and_first_occurrence_in_stored_order(self):
        lighthouse = item("lighthouse", url="lighthouse.png", hidden=True, metadata={})
        moderated = item("first", hidden=True, ts=10, metadata={"0": "kept"})
        later = item("second", ts=20)
        # A large duplicate makes the replacement shorter than the original.
        original = self.seed_manifest(
            [lighthouse, moderated, later, item("first", hidden=False, notes=" " * 4096)],
            updated_at=123, settings={},
        )
        inode = self.manifest.stat().st_ino

        entry = publish(self.gallery)

        self.assertEqual(self.read_manifest(), {
            "items": [entry, moderated, later, lighthouse], "updated_at": 123, "settings": {},
        })
        self.assertLess(self.manifest.stat().st_size, len(original))
        self.assertEqual(self.manifest.stat().st_ino, inode)

    def test_preserves_exact_numbers_in_manifest_and_retained_entries(self):
        marker = 2**64 - 1
        moderated = item("moderated", hidden=True, metadata={"external_id": marker, "notes": 'quoted "]}{'})
        original = {
            "metadata": {"items": [{"external_id": marker}]},
            "items": [moderated],
            "external_id": 9007199254740993123456,
        }
        self.gallery.mkdir()
        manifest = json.dumps(original).replace('"items": [{"id":', r'"it\u0065ms": [{"id":')
        self.manifest.write_text(manifest, encoding="utf-8")

        entry = publish(self.gallery)

        saved = self.read_manifest()
        self.assertEqual(saved["items"][:2], [entry, moderated])
        self.assertEqual(saved["external_id"], original["external_id"])
        self.assertEqual(saved["metadata"], original["metadata"])

    def test_preserves_long_escaped_metadata(self):
        metadata = {"notes": "x\n" * 1_000_000}
        existing = item("existing")
        self.seed_manifest([existing], metadata=metadata)

        entry = publish(self.gallery)

        self.assertIsNotNone(entry)
        manifest = self.read_manifest()
        self.assertEqual(manifest["items"][:2], [entry, existing])
        self.assertEqual(manifest["metadata"], metadata)

    def test_retention_keeps_pins_and_images_referenced_by_file_or_url(self):
        shared_file = item("shared-file")
        shared_url = item("shared-url")
        retained = [
            item("file-alias", file=shared_file["file"]),
            item("url-alias", url=shared_url["url"]),
            *(item(f"keep-{number}") for number in range(43)),
        ]
        pinned = item("pinned", pinned=True, hidden=True)
        removed = item("old", hidden=True)
        root_sample = item("root-sample", url="root-sample.png")
        self.seed_manifest([pinned, *retained, removed, shared_file, shared_url, root_sample])
        files = [pinned, removed, shared_file, shared_url, root_sample]
        for old in files:
            (self.gallery / old["file"]).write_bytes(PNG)

        entry = publish(self.gallery)

        items = self.read_manifest()["items"]
        self.assertEqual(len(items), 48)
        self.assertEqual(items[:-1], [entry, *retained, pinned])
        self.assertEqual(items[-1]["id"], "lighthouse")
        self.assertFalse((self.gallery / removed["file"]).exists())
        for old in (pinned, shared_file, shared_url, root_sample):
            self.assertEqual((self.gallery / old["file"]).read_bytes(), PNG)

    def test_pins_fill_the_gallery_and_leave_no_room_for_a_new_entry(self):
        original = self.seed_manifest([item(f"pin-{number}", pinned=True) for number in range(47)])

        self.assertIsNone(publish(self.gallery))
        self.assertEqual(self.manifest.read_bytes(), original)
        self.assertEqual(list(self.gallery.iterdir()), [self.manifest])

    def test_invalid_nonempty_manifest_is_untouched(self):
        self.gallery.mkdir()
        for original in (b" ", b"{broken", b"[]", b'{"items":{"0":{}}}', b'{"items":[null]}'):
            with self.subTest(original=original):
                self.manifest.write_bytes(original)
                self.assertIsNone(publish(self.gallery))
                self.assertEqual(self.manifest.read_bytes(), original)
                self.assertEqual(list(self.gallery.iterdir()), [self.manifest])

    def test_manifest_open_failure_leaves_no_gallery_image(self):
        self.manifest.mkdir(parents=True)

        self.assertIsNone(publish(self.gallery))
        self.assertEqual(list(self.gallery.iterdir()), [self.manifest])

    def test_short_image_write_leaves_the_manifest_and_removes_partial_image(self):
        original = self.seed_manifest([])

        self.assertIsNone(publish(self.gallery, limit=len(PNG) - 1))
        self.assertEqual(self.manifest.read_bytes(), original)
        self.assertEqual(list(self.gallery.iterdir()), [self.manifest])

    def seed_gallery_at_capacity(self):
        oldest = item("oldest")
        original = self.seed_manifest([*(item(f"live-{number}") for number in range(46)), oldest])
        old_image = self.gallery / oldest["file"]
        old_image.write_bytes(PNG)
        return original, old_image

    def test_uncertain_restoration_keeps_new_image_and_pruning_candidate(self):
        original, old_image = self.seed_gallery_at_capacity()
        self.assertLess(len(PNG), 256)
        self.assertGreater(len(original), 256)

        result = run_publication(self.gallery, limit=256)

        self.assertIsNone(json.loads(result.stdout))
        self.assertIn("failed restoring gallery manifest", result.stderr)
        self.assertEqual(old_image.read_bytes(), PNG)
        new_images = set(self.gallery.iterdir()) - {self.manifest, old_image}
        self.assertEqual(len(new_images), 1)
        self.assertEqual(new_images.pop().read_bytes(), PNG)

    def test_short_manifest_write_restores_original_bytes_without_pruning(self):
        original, old_image = self.seed_gallery_at_capacity()
        inode = self.manifest.stat().st_ino

        with tempfile.TemporaryDirectory() as directory:
            reference = Path(directory)
            reference_manifest = reference / "manifest.json"
            reference_manifest.write_bytes(original)
            self.assertIsNotNone(publish(reference))
            limit = len(original) + 20
            self.assertLess(max(len(PNG), len(original)), limit)
            self.assertLess(limit, reference_manifest.stat().st_size)

        self.assertIsNone(publish(self.gallery, limit=limit))
        self.assertEqual(self.manifest.read_bytes(), original)
        self.assertEqual(self.manifest.stat().st_ino, inode)
        self.assertEqual(old_image.read_bytes(), PNG)
        self.assertEqual(set(self.gallery.iterdir()), {self.manifest, old_image})

    @unittest.skipUnless(shutil.which("strace"), "requires strace to inject manifest write errors")
    def test_rejected_manifest_write_leaves_original_bytes_and_removes_new_image(self):
        original = self.seed_manifest([])
        result = subprocess.run(
            ["strace", "-qq", "-o", os.devnull, "-P", str(self.manifest), "-e", "trace=write",
             "-e", "inject=write:error=EIO:when=1+1", "php", "-r", PUBLISH, "--", str(self.gallery)],
            input=publication_input(), cwd=ROOT, capture_output=True, text=True, timeout=5,
        )

        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIsNone(json.loads(result.stdout))
        self.assertEqual(self.manifest.read_bytes(), original)
        self.assertEqual(list(self.gallery.iterdir()), [self.manifest])

    def test_publication_reads_moderation_changes_after_the_dashboard_unlocks(self):
        existing = item("moderated")
        self.seed_manifest([existing], updated_at=1)
        program = PUBLISH.replace(
            "echo json_encode(CommunityGallery::publish", 'echo "publishing\\n"; fflush(STDOUT);\n'
            "echo json_encode(CommunityGallery::publish",
        )
        with self.manifest.open("r+", encoding="utf-8") as dashboard:
            fcntl.flock(dashboard, fcntl.LOCK_EX)
            with subprocess.Popen(
                ["php", "-r", program, "--", str(self.gallery)], cwd=ROOT,
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
            ) as publisher:
                try:
                    publisher.stdin.write(publication_input())
                    publisher.stdin.close()
                    publisher.stdin = None
                    self.assertTrue(select.select([publisher.stdout], [], [], 5)[0], "publisher did not start")
                    self.assertEqual(publisher.stdout.readline(), "publishing\n")
                    with self.assertRaises(subprocess.TimeoutExpired):
                        publisher.wait(timeout=0.2)

                    moderated = {**existing, "hidden": True}
                    dashboard.seek(0)
                    dashboard.truncate()
                    json.dump({"items": [moderated], "updated_at": 2}, dashboard)
                    dashboard.flush()
                    fcntl.flock(dashboard, fcntl.LOCK_UN)
                    stdout, stderr = publisher.communicate(timeout=5)
                finally:
                    if publisher.poll() is None:
                        publisher.kill()
                        publisher.communicate(timeout=5)
        self.assertEqual(publisher.returncode, 0, stderr)
        entry = json.loads(stdout)
        manifest = self.read_manifest()
        self.assertEqual(manifest["items"][:2], [entry, moderated])
        self.assertEqual(manifest["updated_at"], 2)

    def test_concurrent_publications_retain_every_new_entry_and_image(self):
        ready = threading.Barrier(4, timeout=5)

        def publish_together(number):
            ready.wait()
            return publish(self.gallery, prompt=f"paper boat {number}")

        with ThreadPoolExecutor(max_workers=4) as executor:
            entries = list(executor.map(publish_together, range(4)))

        *items, seed = self.read_manifest()["items"]
        self.assertCountEqual(items, entries)
        self.assertEqual(seed["id"], "lighthouse")
        self.assertEqual(len({item["id"] for item in items}), 4)
        for entry in entries:
            self.assertEqual((self.gallery / entry["file"]).read_bytes(), PNG)
