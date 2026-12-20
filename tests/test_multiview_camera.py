"""Exercise the shipped multi-view entity and client method against synthetic HA boundaries.

Trusted integration AST is loaded without a Home Assistant installation. These
fixtures own discovery, stream URLs and renewals, never a gateway or an NVR.
"""
from __future__ import annotations

import ast
import asyncio
import json
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock
from urllib.parse import quote, urlsplit

ROOT = Path(__file__).parents[1] / "custom_components/eufy_event_gateway"


class GatewayError(Exception):
    """Represent the client's fixed failure boundary for isolated method tests."""


class StationEntity:
    """Own only the coordinator binding the real station base entity provides."""

    def __init__(self, coordinator, serial):
        self.coordinator, self.serial = coordinator, serial

    @property
    def station(self):
        """Read the same station row as the real base entity."""
        return self.coordinator.stations.get(self.serial, {})

    @property
    def available(self):
        """Stand in for the base rule: present in current inventory."""
        return bool(self.station)


class Camera:
    """Own the stream options and stream the real Camera base provides."""

    def __init__(self):
        self.stream_options = {}
        self.stream = None

    async def async_create_stream(self):
        """Return HA's cached stream while the real entity owns renewal decisions."""
        return self.stream


def namespace():
    """Compile the real multi-view class and the platform's discovery."""
    tree = ast.parse((ROOT / "camera.py").read_text())
    names = {"EufyGatewayMultiViewCamera", "async_setup_entry", "_live_talkback_camera", "_shared_lens_profile", "_async_renew_nvr_view_source"}
    def features(value=0):
        """Stand in for HA's flag type: no features is 0, streaming is 2."""
        return value
    features.STREAM = 2
    env = {"EufyStationEntity": StationEntity, "Camera": Camera, "CameraEntityFeature": features,
           "GatewayClientError": GatewayError, "HomeAssistantError": GatewayError, "CONF_USE_WALLCLOCK_AS_TIMESTAMPS": "wallclock",
           "Path": Path, "asyncio": asyncio, "STREAM_URL_RENEWAL_TIMEOUT": 10,
           "_LOGGER": SimpleNamespace(debug=lambda *args: None)}
    exec(compile(ast.Module(body=[n for n in tree.body if getattr(n, "name", None) in names], type_ignores=[]),
                 str(ROOT / "camera.py"), "exec"), env)
    return env


class MultiViewCameraTests(unittest.IsolatedAsyncioTestCase):
    """One optional native multi-view per NVR, unavailable when nothing can convert it."""

    def coordinator(self, supported=True, doorbell=False):
        client = SimpleNamespace(multiview_stream_url=AsyncMock(return_value="signed-grid"))
        return SimpleNamespace(stations={"nvr": {"model": "T8N00", "nvrMultiViewSupported": supported, "nvrMultiViewDoorbellSupported": doorbell}},
                               cameras={}, last_update_success=True, client=client, multiview_doorbell={})

    async def test_entity_is_optional_native_and_follows_the_gateway_admission(self):
        """The NVR's device gets a disabled-by-default camera that streams only the signed multi-view."""
        env = namespace()
        coordinator = self.coordinator()
        entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
        self.assertEqual(entity._attr_unique_id, "nvr_multiview_camera")
        self.assertEqual(entity._attr_translation_key, "multiview")
        self.assertFalse(entity._attr_entity_registry_enabled_default)
        self.assertEqual(entity.stream_options, {"wallclock": True}, "raw video is timed on arrival")
        self.assertTrue(entity.available)
        self.assertEqual(entity.supported_features, 2)
        self.assertEqual(await entity.stream_source(), "signed-grid")
        coordinator.client.multiview_stream_url.assert_awaited_once_with("nvr")
        self.assertIsNone(await entity._async_get_supported_webrtc_provider(None), "HLS keeps renewing the expiring URL")
        coordinator.stations["nvr"]["nvrMultiViewSupported"] = False
        self.assertFalse(entity.available)
        self.assertEqual(entity.supported_features, 0)
        self.assertIsNone(await entity.stream_source())
        coordinator.stations["nvr"]["nvrMultiViewSupported"] = True
        coordinator.last_update_success = False
        self.assertFalse(entity.available)
        coordinator.client.multiview_stream_url.assert_awaited_once()

    async def test_compatibility_makes_the_multi_view_unavailable_without_asking_for_a_stream(self):
        """Nothing converts the 3840x2160 picture, so with H.264 compatibility on it never opens."""
        env = namespace()
        coordinator = self.coordinator()
        entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr", h264_compatibility=True)
        self.assertFalse(entity.available)
        self.assertEqual(entity.supported_features, 0)
        self.assertIsNone(await entity.stream_source())
        coordinator.client.multiview_stream_url.assert_not_awaited()

    async def test_renewal_stores_a_fresh_url_only_while_the_stream_is_watched(self):
        """A running view keeps its worker; the next reconnect uses the new signature."""
        env = namespace()
        coordinator = self.coordinator()
        entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
        entity.hass = object()
        outputs = {}
        entity.stream = SimpleNamespace(source="old", outputs=lambda: outputs,
                                        dynamic_stream_settings=SimpleNamespace(preload_stream=False))
        await entity._async_refresh_stream_source(None)
        self.assertEqual(entity.stream.source, "old")
        coordinator.client.multiview_stream_url.assert_not_awaited()
        outputs["hls"] = object()
        await entity._async_refresh_stream_source(None)
        self.assertEqual(entity.stream.source, "signed-grid")
        coordinator.client.multiview_stream_url.side_effect = GatewayError("offline")
        entity.stream.source = "kept"
        await entity._async_refresh_stream_source(None)
        self.assertEqual(entity.stream.source, "kept")

    async def test_doorbell_route_only_while_its_switch_is_on_and_the_gateway_can_wake_one(self):
        """The doorbell choice picks the stream, at open and at renewal; off, the request is exactly as before."""
        env = namespace()
        coordinator = self.coordinator(doorbell=True)
        entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
        await entity.stream_source()
        coordinator.client.multiview_stream_url.assert_awaited_with("nvr")
        coordinator.multiview_doorbell["nvr"] = True
        await entity.stream_source()
        coordinator.client.multiview_stream_url.assert_awaited_with("nvr", doorbell=True)
        entity.hass = object()
        entity.stream = SimpleNamespace(source="old", outputs=lambda: {"hls": object()},
                                        dynamic_stream_settings=SimpleNamespace(preload_stream=False))
        coordinator.client.multiview_stream_url.reset_mock()
        await entity._async_refresh_stream_source(None)
        coordinator.client.multiview_stream_url.assert_awaited_once_with("nvr", doorbell=True)
        coordinator.stations["nvr"]["nvrMultiViewDoorbellSupported"] = False
        await entity.stream_source()
        coordinator.client.multiview_stream_url.assert_awaited_with("nvr")

    async def test_a_doorbell_change_drops_the_running_stream_but_never_a_recording(self):
        """The next view opens on the new choice; an HA recording refuses the change and keeps its stream."""
        env = namespace()
        entity = env["EufyGatewayMultiViewCamera"](self.coordinator(doorbell=True), "nvr")
        await entity._async_doorbell_changed()
        stream = SimpleNamespace(stop=AsyncMock(), outputs=lambda: {"hls": object()})
        entity.stream = stream
        await entity._async_doorbell_changed()
        stream.stop.assert_awaited_once()
        self.assertIsNone(entity.stream)
        recording = SimpleNamespace(stop=AsyncMock(), outputs=lambda: {"recorder": object()})
        entity.stream = recording
        with self.assertRaisesRegex(GatewayError, "recording"):
            await entity._async_doorbell_changed()
        recording.stop.assert_not_awaited()
        self.assertIs(entity.stream, recording)

    async def test_entity_actions_answer_cleanly(self):
        """The platform's actions reach every camera entity, so the multi-view answers each one."""
        env = namespace()
        requested = AsyncMock(return_value="/api/hls/token/master_playlist.m3u8")
        env.update(async_request_stream=requested, get_url=lambda hass: "http://ha")
        coordinator = self.coordinator()
        entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
        entity.hass, entity.entity_id = object(), "camera.nvr_multi_view"
        self.assertEqual(await entity.async_get_stream_url(), {"url": "http://ha/api/hls/token/master_playlist.m3u8",
                                                               "content_type": "application/vnd.apple.mpegurl"})
        requested.assert_awaited_once_with(entity.hass, "camera.nvr_multi_view", "hls")
        for action, args in (("async_record_clip", ("/media/x.mp4", 15)), ("async_capture_snapshot", ("/media/x.jpg",)),
                             ("async_play_audio", ("/media/x.aac",))):
            with self.assertRaises(GatewayError):
                await getattr(entity, action)(*args)
        coordinator.stations["nvr"]["nvrMultiViewSupported"] = False
        with self.assertRaises(GatewayError):
            await entity.async_get_stream_url()
        requested.assert_awaited_once()
        coordinator.client.multiview_stream_url.assert_not_awaited()

    async def test_name_is_translated(self):
        """The entity takes its name from the translation key, beside the NVR's device name."""
        for locale, name, lens in (("en", "Multi-view", "Multi-view lens"), ("da", "Multivisning", "Linse i multivisning")):
            entities = json.loads((ROOT / f"translations/{locale}.json").read_text())["entity"]
            self.assertEqual(entities["camera"]["multiview"]["name"], name)
            self.assertEqual(entities["select"]["nvr_multiview_lens"]["name"], lens)
            self.assertEqual(set(entities["select"]["nvr_multiview_lens"]["state"]), {"fixed", "movable"})

    async def test_discovery_adds_one_multi_view_per_nvr_that_reports_it(self):
        """A station whose gateway reports the field gets one entity; others get none."""
        env = namespace()
        listeners, added = [], []
        coordinator = SimpleNamespace(cameras={}, stations={"hub": {"model": "T8030"}},
                                      async_add_listener=lambda fn: listeners.append(fn))
        entry = SimpleNamespace(runtime_data=SimpleNamespace(coordinator=coordinator), options={"compat": True},
                                async_on_unload=lambda fn: None)

        class Schema:
            """Ignore registration schemas, outside the discovery boundary being tested."""
            def __getattr__(self, name): return lambda *args, **kwargs: name
        env.update(er=SimpleNamespace(async_get=lambda hass: SimpleNamespace(async_get_entity_id=lambda *args: None)),
                   DOMAIN="fixture", CONF_SHORT_HLS_IDLE="short", CONF_FAST_NATIVE_HLS="fast", CONF_H264_COMPATIBILITY="compat",
                   async_get_current_platform=lambda: SimpleNamespace(async_register_entity_service=lambda *args, **kwargs: None),
                   vol=Schema(), cv=Schema(), CONF_FILENAME="filename", CONF_DURATION="duration",
                   SupportsResponse=SimpleNamespace(ONLY="only", OPTIONAL="optional"), NVR_LAYOUTS=("auto",))
        await env["async_setup_entry"](None, entry, added.extend)
        self.assertEqual(added, [], "a HomeBase reports no multi-view")
        coordinator.stations["nvr"] = {"model": "T8N00", "nvrMultiViewSupported": False}
        listeners[0](); listeners[0]()
        self.assertEqual([entity.serial for entity in added], ["nvr"], "added once, while not yet admitted, so it can show unavailable")
        self.assertTrue(added[0]._h264_compatibility)


    async def test_idle_or_failed_cached_stream_reopens_with_fresh_credentials(self):
        """An expired idle URL is replaced before reuse without dropping the stream or its doorbell choice."""
        for outputs, available in (({}, True), ({"hls": object()}, False)):
            with self.subTest(available=available):
                env = namespace()
                coordinator = self.coordinator(doorbell=True)
                coordinator.multiview_doorbell["nvr"] = True
                entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
                entity.hass = object()
                cached = SimpleNamespace(source="expired-grid", outputs=lambda: outputs, available=available,
                                         dynamic_stream_settings=SimpleNamespace(preload_stream=False))
                entity.stream = cached
                self.assertIs(await entity.async_create_stream(), cached)
                self.assertEqual(cached.source, "signed-grid")
                coordinator.client.multiview_stream_url.assert_awaited_once_with("nvr", doorbell=True)

    async def test_reopen_preserves_active_recording_and_preload(self):
        """Renewal cannot replace a live consumer's source."""
        cases = (({"hls": object()}, True, False), ({"recorder": object()}, False, False), ({}, False, True))
        for outputs, available, preload in cases:
            with self.subTest(preload=preload, outputs=list(outputs)):
                env = namespace()
                coordinator = self.coordinator()
                entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
                entity.hass = object()
                cached = SimpleNamespace(source="kept-grid", outputs=lambda: outputs, available=available,
                                         dynamic_stream_settings=SimpleNamespace(preload_stream=preload))
                entity.stream = cached
                self.assertIs(await entity.async_create_stream(), cached)
                self.assertEqual(cached.source, "kept-grid")
                coordinator.client.multiview_stream_url.assert_not_awaited()

    async def test_two_viewers_reopening_share_the_fresh_source(self):
        """A second viewer waits for the first request instead of starting an expired URL."""
        env = namespace()
        coordinator = self.coordinator()
        request_started = asyncio.Event()
        response = asyncio.get_running_loop().create_future()

        async def load(*args, **kwargs):
            """Delay credential renewal until both viewers have attempted to reopen."""
            request_started.set()
            return await response

        coordinator.client.multiview_stream_url.side_effect = load
        entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
        entity.hass = object()
        cached = SimpleNamespace(source="expired-grid", outputs=dict, available=False,
                                 dynamic_stream_settings=SimpleNamespace(preload_stream=False))
        entity.stream = cached
        first = asyncio.create_task(entity.async_create_stream())
        await asyncio.wait_for(request_started.wait(), timeout=1)
        second = asyncio.create_task(entity.async_create_stream())
        try:
            await asyncio.sleep(0)
            self.assertFalse(second.done())
        finally:
            response.set_result("fresh-grid")
            streams = await asyncio.gather(first, second)
        self.assertEqual(streams, [cached, cached])
        self.assertEqual(cached.source, "fresh-grid")
        coordinator.client.multiview_stream_url.assert_awaited_once_with("nvr")

    async def test_reopen_failure_preserves_source_and_releases_the_refresh_guard(self):
        """A refused or timed-out renewal keeps the cached source and allows a later attempt."""
        for error in (GatewayError("offline"), asyncio.TimeoutError()):
            with self.subTest(error=type(error).__name__):
                env = namespace()
                coordinator = self.coordinator()
                coordinator.client.multiview_stream_url.side_effect = error
                entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
                entity.hass = object()
                cached = SimpleNamespace(source="kept-grid", outputs=lambda: {}, available=True,
                                         dynamic_stream_settings=SimpleNamespace(preload_stream=False))
                entity.stream = cached
                self.assertIs(await entity.async_create_stream(), cached)
                self.assertEqual(cached.source, "kept-grid")
                self.assertFalse(entity._source_renewal_lock.locked())


    async def test_reopen_timeout_cancels_only_its_pending_renewal(self):
        """The bounded credential request retires while HA retains the cached stream."""
        env = namespace()
        env["STREAM_URL_RENEWAL_TIMEOUT"] = 0.001
        coordinator = self.coordinator()
        pending = asyncio.get_running_loop().create_future()

        async def load(*args, **kwargs):
            """Hold the synthetic request until the entity's timeout cancels it."""
            return await pending

        coordinator.client.multiview_stream_url.side_effect = load
        entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
        entity.hass = object()
        entity.stream = SimpleNamespace(source="kept-grid", outputs=lambda: {}, available=True,
                                        dynamic_stream_settings=SimpleNamespace(preload_stream=False))
        cached = entity.stream
        self.assertIs(await entity.async_create_stream(), cached)
        self.assertTrue(pending.cancelled())
        self.assertEqual(cached.source, "kept-grid")
        self.assertFalse(entity._source_renewal_lock.locked())

    async def test_late_reopen_renewal_cannot_replace_a_new_streams_source(self):
        """A replaced HA stream keeps its own credentials when the old request completes."""
        env = namespace()
        coordinator = self.coordinator()
        pending = asyncio.get_running_loop().create_future()

        async def load(*args, **kwargs):
            """Complete the old stream's synthetic renewal after its replacement."""
            return await pending

        coordinator.client.multiview_stream_url.side_effect = load
        entity = env["EufyGatewayMultiViewCamera"](coordinator, "nvr")
        entity.hass = object()
        cached = SimpleNamespace(source="old-grid", outputs=lambda: {}, available=True,
                                 dynamic_stream_settings=SimpleNamespace(preload_stream=False))
        entity.stream = cached
        task = asyncio.create_task(entity.async_create_stream())
        await asyncio.sleep(0)
        entity.stream = replacement = SimpleNamespace(source="replacement-grid")
        pending.set_result("late-grid")
        self.assertIs(await task, cached)
        self.assertEqual(cached.source, "old-grid")
        self.assertEqual(replacement.source, "replacement-grid")
        self.assertFalse(entity._source_renewal_lock.locked())


class MultiViewClientTests(unittest.IsolatedAsyncioTestCase):
    """The client asks for the NVR's native multi-view and accepts nothing else."""

    async def test_client_requires_the_exact_native_multi_view_without_retry(self):
        tree = ast.parse((ROOT / "client.py").read_text())
        cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "GatewayClient")
        method = next(n for n in cls.body if getattr(n, "name", None) == "multiview_stream_url")
        env = {"GatewayClientError": GatewayError, "urlsplit": urlsplit, "quote": quote}
        exec(compile(ast.Module(body=[method], type_ignores=[]), str(ROOT / "client.py"), "exec"), env)
        good = {"profile": "native", "view": "multiview", "path": "/api/stations/nvr/live-multiview-native.annexb?access_token=native.1.x"}
        request = AsyncMock(return_value=good)
        client = SimpleNamespace(_json=request, _url=lambda path: "http://gateway" + path)
        self.assertEqual(await env[method.name](client, "nvr"), "http://gateway" + good["path"])
        self.assertEqual(request.call_args.args[0], "/api/stations/nvr/stream-token")
        self.assertEqual(request.call_args.kwargs["payload"], {"profile": "native", "audio": "off"})
        for value in ({**good, "profile": "compatible"}, {**good, "view": None}, {key: good[key] for key in ("profile", "path")},
                      {**good, "path": "/api/stations/other/live-multiview-native.annexb"},
                      {**good, "path": "/api/cameras/nvr/live-native.annexb"},
                      {**good, "path": "//private.invalid/api/stations/nvr/live-multiview-native.annexb"}, None):
            request.reset_mock(); request.return_value = value
            with self.assertRaises(GatewayError):
                await env[method.name](client, "nvr")
            self.assertEqual(request.await_count, 1)
        request.reset_mock(); request.side_effect = GatewayError("The multi-view is unavailable")
        with self.assertRaises(GatewayError):
            await env[method.name](client, "nvr")
        self.assertEqual(request.await_count, 1)

    async def test_client_asks_for_the_doorbell_route_and_accepts_only_that(self):
        tree = ast.parse((ROOT / "client.py").read_text())
        cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "GatewayClient")
        method = next(n for n in cls.body if getattr(n, "name", None) == "multiview_stream_url")
        env = {"GatewayClientError": GatewayError, "urlsplit": urlsplit, "quote": quote}
        exec(compile(ast.Module(body=[method], type_ignores=[]), str(ROOT / "client.py"), "exec"), env)
        good = {"profile": "native", "view": "multiview", "doorbell": "on",
                "path": "/api/stations/nvr/live-multiview-doorbell-native.annexb?access_token=native.1.x"}
        plain = {"profile": "native", "view": "multiview", "path": "/api/stations/nvr/live-multiview-native.annexb?access_token=native.1.x"}
        request = AsyncMock(return_value=good)
        client = SimpleNamespace(_json=request, _url=lambda path: "http://gateway" + path)
        self.assertEqual(await env[method.name](client, "nvr", doorbell=True), "http://gateway" + good["path"])
        self.assertEqual(request.call_args.kwargs["payload"], {"profile": "native", "audio": "off", "doorbell": "on"})
        for value in (plain, {**plain, "doorbell": "on"}, {**good, "doorbell": None}):
            request.reset_mock(); request.return_value = value
            with self.assertRaises(GatewayError):
                await env[method.name](client, "nvr", doorbell=True)
        request.return_value = good
        with self.assertRaises(GatewayError, msg="the doorbell route is never taken for the plain multi-view"):
            await env[method.name](client, "nvr")


class MultiViewDoorbellSwitchTests(unittest.IsolatedAsyncioTestCase):
    """One NVR's choice to wake and show its doorbell: a restored HA choice, off and disabled by default."""

    def load(self):
        tree = ast.parse((ROOT / "switch.py").read_text())
        node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "EufyNvrMultiViewDoorbellSwitch")

        class Base(StationEntity):
            async def async_added_to_hass(self):
                return None

        class Restore:
            last_state = None

            async def async_get_last_state(self):
                return self.last_state

        class Switch:
            def __init__(self):
                self.written = 0

            def async_write_ha_state(self):
                self.written += 1
        env = {"EufyStationEntity": Base, "SwitchEntity": Switch, "RestoreEntity": Restore,
               "EntityCategory": SimpleNamespace(CONFIG="config"), "EufyGatewayCoordinator": object}
        exec(compile(ast.Module(body=[node], type_ignores=[]), "switch.py", "exec"), env)
        return env["EufyNvrMultiViewDoorbellSwitch"]

    def coordinator(self, supported=True):
        method = next(n for n in next(n for n in ast.parse((ROOT / "coordinator.py").read_text()).body
                                      if isinstance(n, ast.ClassDef) and n.name == "EufyGatewayCoordinator").body
                      if getattr(n, "name", None) == "async_set_multiview_doorbell")
        env = {"asyncio": asyncio}
        exec(compile(ast.Module(body=[method], type_ignores=[]), "coordinator.py", "exec"), env)
        coordinator = SimpleNamespace(stations={"nvr": {"model": "T8N00", "nvrMultiViewDoorbellSupported": supported}},
                                      multiview_doorbell={}, multiview_doorbell_changed={}, _multiview_doorbell_locks={})
        coordinator.async_set_multiview_doorbell = lambda serial, enabled: env["async_set_multiview_doorbell"](coordinator, serial, enabled)
        return coordinator

    async def test_off_by_default_restored_when_known_and_written_to_nothing(self):
        cls = self.load()
        coordinator = self.coordinator()
        switch = cls(coordinator, "nvr")
        self.assertEqual(switch._attr_unique_id, "nvr_multiview_doorbell")
        self.assertEqual(switch._attr_translation_key, "nvr_multiview_doorbell")
        self.assertEqual(switch._attr_entity_category, "config")
        self.assertFalse(switch._attr_entity_registry_enabled_default)
        await switch.async_added_to_hass()
        self.assertIs(switch.is_on, False)
        restored = cls(coordinator, "nvr")
        restored.last_state = SimpleNamespace(state="on")
        await restored.async_added_to_hass()
        self.assertIs(restored.is_on, True)
        await restored.async_turn_off()
        self.assertIs(coordinator.multiview_doorbell["nvr"], False)
        self.assertEqual(restored.written, 1)
        self.assertTrue(restored.available)
        coordinator.stations["nvr"]["nvrMultiViewDoorbellSupported"] = False
        self.assertFalse(restored.available, "no doorbell within the grid")

    async def test_a_change_reaches_the_multi_view_once_and_a_refusal_keeps_the_choice(self):
        coordinator = self.coordinator()
        changed = AsyncMock()
        coordinator.multiview_doorbell_changed["nvr"] = changed
        await coordinator.async_set_multiview_doorbell("nvr", False)
        changed.assert_not_awaited()
        await coordinator.async_set_multiview_doorbell("nvr", True)
        await coordinator.async_set_multiview_doorbell("nvr", True)
        self.assertEqual(changed.await_count, 1)
        changed.side_effect = GatewayError("Wait for the recording to finish")
        with self.assertRaises(GatewayError):
            await coordinator.async_set_multiview_doorbell("nvr", False)
        self.assertIs(coordinator.multiview_doorbell["nvr"], True)

    async def test_offered_once_per_nvr_that_can_hold_a_doorbell(self):
        tree = ast.parse((ROOT / "switch.py").read_text())
        setup = next(node for node in tree.body if isinstance(node, ast.AsyncFunctionDef) and node.name == "async_setup_entry")
        added, listeners = [], []
        coordinator = SimpleNamespace(cameras={}, locks={}, async_add_listener=listeners.append,
                                      stations={"hub": {"model": "T8030"}, "plain": {"nvrMultiViewDoorbellSupported": False}})
        namespace = {"camera_preference_value": lambda *args: None, "EufyNvrMultiViewDoorbellSwitch": lambda *args: ("doorbell", args[1])}
        exec(compile(ast.Module(body=[setup], type_ignores=[]), "switch.py", "exec"), namespace)
        entry = SimpleNamespace(runtime_data=SimpleNamespace(coordinator=coordinator), async_on_unload=lambda callback: None)
        await namespace["async_setup_entry"](None, entry, added.extend)
        self.assertEqual(added, [])
        coordinator.stations["nvr"] = {"nvrMultiViewDoorbellSupported": True}
        listeners[0](); listeners[0]()
        self.assertEqual(added, [("doorbell", "nvr")])

    async def test_name_is_translated(self):
        for locale, name in (("en", "Multi-view doorbell"), ("da", "Dørklokke i multivisning")):
            entities = json.loads((ROOT / f"translations/{locale}.json").read_text())["entity"]
            self.assertEqual(entities["switch"]["nvr_multiview_doorbell"]["name"], name)


class MultiViewLensSelectTests(unittest.IsolatedAsyncioTestCase):
    """The S4's multi-view lens is its own closed choice, never Camera view."""

    def load(self):
        tree = ast.parse((ROOT / "select.py").read_text())
        node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "EufyNvrMultiViewLensSelect")

        class Base:
            """Provide the availability fact normally owned by the coordinator."""
            available = True

            def __init__(self, coordinator, serial):
                self.coordinator, self.serial = coordinator, serial

            @property
            def camera(self):
                return self.coordinator.cameras.get(self.serial, {})

        env = {"EufyGatewayEntity": Base, "SelectEntity": type("Select", (), {"__init__": lambda self: None}),
               "EntityCategory": SimpleNamespace(CONFIG="config"), "HomeAssistantError": GatewayError,
               "GatewayClientError": GatewayError, "EufyGatewayCoordinator": object}
        exec(compile(ast.Module(body=[node], type_ignores=[]), "select.py", "exec"), env)
        return env["EufyNvrMultiViewLensSelect"]

    async def test_choice_is_closed_optional_and_confirmed_by_the_gateway(self):
        cls = self.load()
        row = {"nvrMultiViewLensOptions": ["Fixed", "Movable"], "nvrMultiViewLens": 0, "nvrViewOptions": ["Fixed", "Movable", "Both"], "nvrSelectedView": 1}
        client = SimpleNamespace(set_nvr_multiview_lens=AsyncMock(return_value={"serial": "s4", "nvrMultiViewLens": 1}))
        coordinator = SimpleNamespace(cameras={"s4": row}, client=client, async_set_camera=lambda camera: row.update(camera))
        entity = cls(coordinator, "s4")
        self.assertEqual(entity._attr_unique_id, "s4_nvr_multiview_lens")
        self.assertEqual(entity._attr_translation_key, "nvr_multiview_lens")
        self.assertEqual(entity._attr_entity_category, "config")
        self.assertFalse(entity._attr_entity_registry_enabled_default)
        self.assertEqual((entity.options, entity.current_option), (["fixed", "movable"], "fixed"), "not Camera view's Movable")
        await entity.async_select_option("movable")
        client.set_nvr_multiview_lens.assert_awaited_once_with("s4", 1)
        self.assertEqual(entity.current_option, "movable")
        with self.assertRaises(GatewayError):
            await entity.async_select_option("both")
        client.set_nvr_multiview_lens.side_effect = GatewayError("NVR control busy")
        with self.assertRaisesRegex(GatewayError, "busy"):
            await entity.async_select_option("fixed")
        for raw in ([], ["Fixed"], ["Movable", "Fixed"], None):
            row["nvrMultiViewLensOptions"] = raw
            self.assertEqual((entity.options, entity.available, entity.current_option), ([], False, None))

    async def test_client_sends_only_the_closed_lens_and_checks_the_camera(self):
        tree = ast.parse((ROOT / "client.py").read_text())
        cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "GatewayClient")
        method = next(n for n in cls.body if getattr(n, "name", None) == "set_nvr_multiview_lens")

        class Error(Exception):
            def __init__(self, message, code=None):
                super().__init__(message); self.code = code
        env = {"GatewayClientError": Error, "Any": object}
        exec(compile(ast.Module(body=[method], type_ignores=[]), str(ROOT / "client.py"), "exec"), env)
        request = AsyncMock(return_value={"serial": "s4", "nvrMultiViewLens": 1})
        client = SimpleNamespace(_json=request)
        self.assertEqual((await env[method.name](client, "s4", 1))["nvrMultiViewLens"], 1)
        self.assertEqual(request.call_args.args[0], "/api/cameras/s4/nvr-multiview-lens")
        self.assertEqual(request.call_args.kwargs["payload"], {"lens": 1})
        for wrong in (2, -1, True, "1"):
            with self.assertRaises(Error):
                await env[method.name](client, "s4", wrong)
        request.return_value = {"serial": "other"}
        with self.assertRaisesRegex(Error, "outcome is unknown"):
            await env[method.name](client, "s4", 0)


if __name__ == "__main__":
    unittest.main()
