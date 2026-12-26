"""Verify durable camera fallbacks using private temporary storage.

Tests load the shipped cache with a synthetic client exception boundary. No
HA runtime, vendor connection, real device identifier or private image is used.
"""

from __future__ import annotations

import ast
import asyncio
from contextlib import asynccontextmanager
import importlib.util
from pathlib import Path
import sys
import tempfile
from types import ModuleType, SimpleNamespace
import unittest
from unittest.mock import AsyncMock


ROOT = Path(__file__).parents[1] / "custom_components/eufy_event_gateway"
CLIENT = ModuleType("image_cache_test.client")
CLIENT.GatewayClientError = type("GatewayClientError", (Exception,), {})
sys.modules["image_cache_test.client"] = CLIENT
SPEC = importlib.util.spec_from_file_location("image_cache_test.image_cache", ROOT / "image_cache.py")
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class ImageCacheTest(unittest.IsolatedAsyncioTestCase):
    """Keep last-good images through missing responses and process restarts."""

    async def test_real_image_survives_restart_and_placeholder_response(self) -> None:
        """Do not replace a durable picture with a temporary waiting image."""
        placeholder = (ROOT / "waiting-image.jpg").read_bytes()
        good = placeholder[:2] + b"\xff\xfe\x00\x06test" + placeholder[2:]
        with tempfile.TemporaryDirectory() as directory:
            cache = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)

            async def current() -> bytes:
                return good

            self.assertEqual(await cache.async_image("synthetic", "snapshot", current), good)
            filenames = list(Path(directory).iterdir())
            self.assertEqual(len(filenames), 1)
            self.assertNotIn("synthetic", filenames[0].name)
            self.assertEqual(filenames[0].stat().st_mode & 0o777, 0o600)
            restarted = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)

            async def waiting() -> bytes:
                return placeholder

            self.assertEqual(await restarted.async_image("synthetic", "snapshot", waiting), good)
            self.assertEqual(await restarted.async_image("synthetic", "event-image", waiting), good)

    async def test_attached_t8420x_waiting_image_cannot_reveal_a_durable_fallback(self) -> None:
        """Keep previously cached files private when the gateway withholds the still."""
        camera = {"model": "T8420X", "deviceType": 3, "stationSerial": "station"}
        self.assertFalse(MODULE.allow_retained_fallback(camera))
        self.assertFalse(MODULE.allow_retained_fallback({**camera, "stationSerial": "flood"}))
        self.assertTrue(MODULE.allow_retained_fallback({**camera, "model": "T8425"}))
        placeholder = (ROOT / "waiting-image.jpg").read_bytes()
        old = b"\xff\xd8old\xff\xd9"
        current = b"\xff\xd8new\xff\xd9"
        with tempfile.TemporaryDirectory() as directory:
            cache = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)

            async def old_image() -> bytes:
                """Seed the legacy cache as an older integration would."""
                return old

            async def waiting() -> bytes:
                """Return the gateway's reply while no verified source is ready."""
                return placeholder

            async def trusted() -> bytes:
                """Return a picture the gateway has approved for this camera."""
                return current

            await cache.async_image("flood", "snapshot", old_image)
            restarted = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)
            for kind in ("snapshot", "event-image"):
                self.assertEqual(await restarted.async_image("flood", kind, waiting, allow_fallback=False), placeholder)
                self.assertEqual(await restarted.async_image("flood", kind, trusted, allow_fallback=False), current)
            self.assertEqual(await restarted.async_image("flood", "snapshot", waiting), old)

    async def test_shared_panes_never_borrow_each_other_or_whole_camera_images(self) -> None:
        """Durable fallbacks remain in the exact pane cache after a process restart."""
        placeholder = (ROOT / "waiting-image.jpg").read_bytes()
        whole = placeholder[:2] + b"\xff\xfe\x00\x06full" + placeholder[2:]
        fixed = placeholder[:2] + b"\xff\xfe\x00\x06pane" + placeholder[2:]
        with tempfile.TemporaryDirectory() as directory:
            cache = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)
            async def full(): return whole
            async def pane(): return fixed
            async def waiting(): return placeholder
            await cache.async_image("test", "snapshot", full)
            await cache.async_image("test", "event-image", full)
            self.assertEqual(await cache.async_image("test", "snapshot-fixed", waiting), placeholder)
            await cache.async_image("test", "snapshot-fixed", pane)
            self.assertEqual(await cache.async_image("test", "snapshot-movable", waiting), placeholder)
            restarted = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)
            self.assertEqual(await restarted.async_image("test", "snapshot-fixed", waiting), fixed)
            self.assertEqual(await restarted.async_image("test", "snapshot-movable", waiting), placeholder)

    async def test_main_lens_keeps_its_own_picture_and_waiting_image(self) -> None:
        """The E340 crop must never borrow a combined image, even after restart."""
        placeholder = (ROOT / "waiting-image.jpg").read_bytes()
        combined = b"\xff\xd8combined\xff\xd9"
        cropped = b"\xff\xd8main\xff\xd9"
        with tempfile.TemporaryDirectory() as directory:
            cache = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)

            async def full() -> bytes:
                """Supply the whole camera picture under each ordinary image key."""
                return combined

            async def main() -> bytes:
                """Supply the independent crop returned by the gateway."""
                return cropped

            async def waiting() -> bytes:
                """Model the gateway response before it has a retained crop."""
                return placeholder

            await cache.async_image("e340", "snapshot", full)
            await cache.async_image("e340", "event-image", full)
            self.assertEqual(await cache.async_image("e340", "snapshot-main", waiting), placeholder)
            self.assertEqual(await cache.async_image("e340", "snapshot-main", main), cropped)
            restarted = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)
            self.assertEqual(await restarted.async_image("e340", "snapshot-main", waiting), cropped)
            self.assertEqual(await restarted.async_image("e340", "snapshot", waiting), combined)

    async def test_empty_failed_and_truncated_responses_never_return_nothing(self) -> None:
        """Supply a labelled picture even before the first successful capture."""
        with tempfile.TemporaryDirectory() as directory:
            cache = MODULE.CameraImageCache(Path(directory), asyncio.to_thread)
            placeholder = (ROOT / "waiting-image.jpg").read_bytes()

            async def failed() -> bytes:
                raise CLIENT.GatewayClientError("Unavailable")

            self.assertEqual(await cache.async_image("synthetic", "snapshot", failed), placeholder)
            for data in (None, b"", b"\xff\xd8truncated", b"not a picture"):
                async def invalid() -> bytes | None:
                    return data

                self.assertEqual(await cache.async_image("synthetic", "snapshot", invalid), placeholder)
            self.assertEqual(list(Path(directory).iterdir()), [])


    async def test_fresh_snapshot_save_never_uses_ha_fallback(self) -> None:
        """Write complete live bytes only and leave an existing file alone on failure."""
        source = ROOT / "camera.py"
        model = ast.parse(source.read_text())
        camera = next(node for node in model.body if getattr(node, "name", "") == "EufyGatewayCamera")
        methods = [node for node in camera.body if getattr(node, "name", "") in (
            "async_capture_snapshot", "_async_capture_snapshot_image"
        )]
        env = {"HomeAssistantError": RuntimeError, "GatewayClientError": CLIENT.GatewayClientError,
               "_atomic_write": object(), "usable_image": MODULE.usable_image}
        exec(compile(ast.Module(body=methods, type_ignores=[]), str(source), "exec"), env)
        image = b"\xff\xd8live\xff\xd9"
        client = SimpleNamespace(capture_snapshot=AsyncMock(return_value=image))
        executor = AsyncMock()
        ha = SimpleNamespace(config=SimpleNamespace(is_allowed_path=lambda _: True), async_add_executor_job=executor)
        entity = SimpleNamespace(camera={"streamSupported": True}, serial="synthetic",
                                 coordinator=SimpleNamespace(client=client), hass=ha)
        entity._async_capture_snapshot_image = env["_async_capture_snapshot_image"].__get__(entity)

        await env["async_capture_snapshot"](entity, "snapshot.jpg")
        executor.assert_awaited_once_with(env["_atomic_write"], "snapshot.jpg", image)
        executor.reset_mock()
        client.capture_snapshot.return_value = b"invalid"
        with self.assertRaisesRegex(RuntimeError, "complete JPEG"):
            await env["async_capture_snapshot"](entity, "snapshot.jpg")
        executor.assert_not_awaited()

    async def test_fresh_capture_fetches_only_the_requested_pane_revision(self) -> None:
        """Keep fresh pane captures on the cropped endpoint even if bytes disappear."""
        source = ROOT / "client.py"
        tree = ast.parse(source.read_text())
        client_class = next(node for node in tree.body if getattr(node, "name", "") == "GatewayClient")
        methods = [node for node in client_class.body if getattr(node, "name", "") in (
            "capture_snapshot", "shared_lens_snapshot"
        )]
        env = {"GatewayClientError": CLIENT.GatewayClientError, "ClientError": OSError,
               "quote": lambda value, **_: value}
        exec(compile(ast.Module(body=methods, type_ignores=[]), str(source), "exec"), env)
        image = b"\xff\xd8pane\xff\xd9"
        reply = SimpleNamespace(headers={"ETag": '"22"'}, read=AsyncMock(return_value=image))

        @asynccontextmanager
        async def get(path, *, headers):
            self.assertEqual(path, "/api/cameras/synthetic/snapshot-movable?live_revision=22")
            yield reply

        client = SimpleNamespace(
            _json=AsyncMock(return_value={"snapshot": {"source": "live", "revision": 22}}),
            snapshot=AsyncMock(),
            _session=SimpleNamespace(get=get),
            _headers={},
            _url=lambda path: path,
            _raise_for_status=lambda reply: None,
        )
        client.shared_lens_snapshot = env["shared_lens_snapshot"].__get__(client)
        self.assertEqual(await env["capture_snapshot"](client, "synthetic", lens="movable"), image)
        reply.headers["ETag"] = '"23"'
        with self.assertRaisesRegex(CLIENT.GatewayClientError, "no longer available"):
            await env["capture_snapshot"](client, "synthetic", lens="movable")
        reply.read.assert_awaited_once()
        client.snapshot.assert_not_awaited()
