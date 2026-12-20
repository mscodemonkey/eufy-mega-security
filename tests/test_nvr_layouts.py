"""Exercise the shipped NVR Layout camera, its selects and its client method against synthetic HA boundaries.

Trusted integration AST is loaded without a Home Assistant installation. These
fixtures own the entity registry, streams and gateway answers, never a gateway
or an NVR. Nothing here qualifies a layout on hardware.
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
CONST = {}
exec(compile(ast.Module(body=[n for n in ast.parse((ROOT / "const.py").read_text()).body
                              if isinstance(n, ast.Assign) and any(getattr(t, "id", "").startswith("NVR_LAYOUT") for t in n.targets)],
                        type_ignores=[]), str(ROOT / "const.py"), "exec"), CONST)


class GatewayError(Exception):
    """Represent the client's fixed failure boundary, with the status it may carry."""

    def __init__(self, message, *, status=None, code=None):
        super().__init__(message)
        self.status, self.code = status, code


class StationEntity:
    """Own only the coordinator binding the real station base entity provides."""

    def __init__(self, coordinator, serial):
        self.coordinator, self.serial = coordinator, serial

    @property
    def station(self):
        return self.coordinator.stations.get(self.serial, {})

    @property
    def available(self):
        return bool(self.station)


class Camera:
    """Own the stream options and stream the real Camera base provides."""

    def __init__(self):
        self.stream_options = {}
        self.stream = None

    async def async_create_stream(self):
        """Hand back the cached stream unchanged, or a new one from stream_source, as HA does."""
        if self.stream is None:
            source = await self.stream_source()
            if not source:
                return None
            self.stream = SimpleNamespace(source=source, outputs=dict, available=True,
                                          dynamic_stream_settings=SimpleNamespace(preload_stream=False))
        return self.stream


class RestoreEntity:
    """Stand in for HA's restore boundary with one optional saved value."""

    saved = None

    async def async_added_to_hass(self):
        self.removers = []

    async def async_get_last_extra_data(self):
        return None if self.saved is None else SimpleNamespace(as_dict=lambda: self.saved)

    def async_on_remove(self, remover):
        self.removers.append(remover)


class Extra:
    """Keep what the entity asks HA to save."""

    def __init__(self, value):
        self.value = value


class Registry:
    """Map entity ids to registry entries the way HA's entity registry does."""

    def __init__(self, entries):
        self.entries = entries

    def async_get(self, entity_id):
        return self.entries.get(entity_id)

    def async_get_entity_id(self, domain, platform, unique_id):
        return next((entity_id for entity_id, entry in self.entries.items()
                     if (entry.domain, entry.platform, entry.unique_id) == (domain, platform, unique_id)), None)


def entry(unique_id, platform="fixture", domain="camera"):
    return SimpleNamespace(unique_id=unique_id, platform=platform, domain=domain)


def namespace(registry):
    """Compile the real Layout camera, its restore check and the platform's discovery."""
    tree = ast.parse((ROOT / "camera.py").read_text())
    names = {"EufyGatewayLayoutCamera", "_layout_choice", "async_setup_entry", "_live_talkback_camera", "_shared_lens_profile", "_async_renew_nvr_view_source"}

    def features(value=0):
        return value
    features.STREAM = 2
    env = {"EufyStationEntity": StationEntity, "Camera": Camera, "RestoreEntity": RestoreEntity, "RestoredExtraData": Extra,
           "CameraEntityFeature": features, "GatewayClientError": GatewayError, "HomeAssistantError": GatewayError,
           "CONF_USE_WALLCLOCK_AS_TIMESTAMPS": "wallclock", "Path": Path, "DOMAIN": "fixture", "asyncio": asyncio,
           "NVR_LAYOUTS": CONST["NVR_LAYOUTS"], "callback": lambda fn: fn, "Any": object,
           "er": SimpleNamespace(async_get=lambda hass: registry), "_LOGGER": SimpleNamespace(debug=lambda *args: None),
           "async_track_time_interval": lambda *args: (lambda: None), "STREAM_SOURCE_REFRESH_INTERVAL": None,
           "STREAM_URL_RENEWAL_TIMEOUT": 10}
    exec(compile(ast.Module(body=[n for n in tree.body if getattr(n, "name", None) in names], type_ignores=[]),
                 str(ROOT / "camera.py"), "exec"), env)
    return env


def answer(layout="stacked_2", cells=(("cam1", None), ("s4", "movable"))):
    """A gateway answer for these cameras, in the order given."""
    sizes = {"single": (None, None, 1, 1), "stacked_2": (1920, 2160, 2, 1), "grid_3x3": (3840, 2160, 3, 3)}
    width, height, rows, columns = sizes[layout]
    return {"url": "http://gateway/api/stations/nvr/live-layout-native.annexb?layout=x", "layout": layout,
            "width": width, "height": height, "rows": rows, "columns": columns,
            "cells": [{"camera": camera, "lens": lens, "row": index // columns, "column": index % columns,
                       "x": 0, "y": index * 1080 if width else 0, "width": 1920 if width else None, "height": 1080 if width else None}
                      for index, (camera, lens) in enumerate(cells)]}


class LayoutCameraTests(unittest.IsolatedAsyncioTestCase):
    """One optional Layout camera per NVR, chosen by an action or selects, replaced for every viewer."""

    def setUp(self):
        self.registry = Registry({"camera.cam1": entry("cam1_camera"), "camera.s4": entry("s4_camera"),
                                  "camera.elsewhere": entry("far_camera"), "camera.nvr_multi_view": entry("nvr_multiview_camera"),
                                  "camera.other_integration": entry("cam1_camera", platform="other")})
        self.env = namespace(self.registry)
        self.client = SimpleNamespace(nvr_layout=AsyncMock(return_value=answer()))
        self.updates = []
        self.coordinator = SimpleNamespace(
            stations={"nvr": {"model": "T8N00", "nvrMultiViewSupported": True}},
            cameras={"cam1": {"stationSerial": "nvr", "nvrLayoutLenses": 1}, "s4": {"stationSerial": "nvr", "nvrLayoutLenses": 2},
                     "far": {"stationSerial": "other-nvr", "nvrLayoutLenses": 1}},
            last_update_success=True, client=self.client, nvr_layouts={}, nvr_layout_cameras={},
            async_update_listeners=lambda: self.updates.append(True))

    def entity(self, **kwargs):
        camera = self.env["EufyGatewayLayoutCamera"](self.coordinator, "nvr", **kwargs)
        camera.hass, camera.entity_id = object(), "camera.nvr_layout"
        camera.async_write_ha_state = lambda: None
        return camera

    async def test_entity_is_optional_native_and_streams_only_once_cameras_are_chosen(self):
        camera = self.entity()
        self.assertEqual(camera._attr_unique_id, "nvr_layout_camera")
        self.assertEqual(camera._attr_translation_key, "nvr_layout")
        self.assertFalse(camera._attr_entity_registry_enabled_default)
        self.assertEqual(camera.stream_options, {"wallclock": True})
        self.assertTrue(camera.available, "available with nothing chosen, so the action can choose")
        self.assertEqual(camera.supported_features, 0)
        self.assertIsNone(await camera.stream_source())
        self.assertEqual(camera.extra_state_attributes, {})
        self.client.nvr_layout.assert_not_awaited()
        for row in self.coordinator.cameras.values():
            row["nvrLayoutLenses"] = 0
        self.assertFalse(camera.available, "no camera on the NVR can be in a layout: the gateway doesn't offer them")
        self.coordinator.cameras["s4"]["nvrLayoutLenses"] = 2
        self.assertTrue(camera.available)
        self.assertFalse(self.entity(h264_compatibility=True).available, "nothing converts the picture")
        self.coordinator.last_update_success = False
        self.assertFalse(camera.available)

    async def test_action_places_the_cameras_and_returns_the_cell_map_by_entity(self):
        camera = self.entity()
        result = await camera.async_set_nvr_layout(["camera.s4", "camera.cam1"], lenses={"camera.s4": "movable"})
        self.client.nvr_layout.assert_awaited_once_with("nvr", "auto", [("s4", "movable"), ("cam1", None)])
        self.assertEqual(result, {"layout": "stacked_2", "width": 1920, "height": 2160, "rows": 2, "columns": 1, "cells": [
            {"entity_id": "camera.cam1", "lens": None, "row": 0, "column": 0, "x": 0, "y": 0, "width": 1920, "height": 1080},
            {"entity_id": "camera.s4", "lens": "movable", "row": 1, "column": 0, "x": 0, "y": 1080, "width": 1920, "height": 1080}]})
        self.assertEqual(camera.extra_state_attributes, result, "the same map is on the camera's attributes")
        self.assertNotIn('"camera"', json.dumps(result), "cells name entities, never serials")
        self.assertEqual(self.coordinator.nvr_layouts["nvr"], {"layout": "auto", "cells": [["s4", "movable"], ["cam1", None]]})
        self.assertEqual(camera.extra_restore_state_data.value, {"layout": "auto", "cells": [["s4", "movable"], ["cam1", None]]},
                         "saved by serial")
        self.assertEqual(camera.supported_features, 2)
        self.assertTrue(self.updates, "the selects hear the change")
        self.client.nvr_layout.reset_mock()
        self.assertEqual(await camera.stream_source(), answer()["url"])
        self.client.nvr_layout.assert_awaited_once_with("nvr", "auto", [("s4", "movable"), ("cam1", None)])
        await camera.async_set_nvr_layout(["camera.cam1"], layout="grid_3x3")
        self.assertEqual(self.client.nvr_layout.await_args.args[1:], ("grid_3x3", [("cam1", None)]))

    async def test_action_refuses_other_entities_before_asking_the_gateway(self):
        camera = self.entity()
        for cameras, lenses in ((["camera.elsewhere"], {}), (["camera.nvr_multi_view"], {}), (["camera.missing"], {}),
                                (["camera.other_integration"], {}), (["camera.cam1"], {"camera.s4": "fixed"})):
            with self.assertRaises(GatewayError):
                await camera.async_set_nvr_layout(cameras, lenses=lenses)
        self.client.nvr_layout.assert_not_awaited()
        self.assertEqual(self.coordinator.nvr_layouts, {})

    async def test_a_gateway_refusal_keeps_the_choice_and_says_why(self):
        camera = self.entity()
        await camera.async_set_nvr_layout(["camera.cam1"])
        self.client.nvr_layout.side_effect = GatewayError("The NVR has no free call for the layout", status=409)
        with self.assertRaisesRegex(GatewayError, "no free call"):
            await camera.async_set_nvr_layout(["camera.cam1", "camera.s4"])
        self.assertEqual(self.coordinator.nvr_layouts["nvr"]["cells"], [["cam1", None]])

    async def test_a_new_choice_replaces_the_picture_for_every_viewer_but_never_a_recording(self):
        camera = self.entity()
        await camera.async_set_nvr_layout(["camera.cam1"])
        outputs = {"hls": object()}
        stream = SimpleNamespace(outputs=lambda: outputs, stop=AsyncMock())
        camera.stream = stream
        await camera.async_set_nvr_layout(["camera.cam1"])
        stream.stop.assert_not_awaited()
        self.assertIs(camera.stream, stream, "the same choice keeps the running view")
        await camera.async_set_nvr_layout(["camera.cam1", "camera.s4"])
        stream.stop.assert_awaited_once()
        self.assertIsNone(camera.stream, "the next view opens the new picture")
        recorder = SimpleNamespace(outputs=lambda: {"recorder": object()}, stop=AsyncMock())
        camera.stream = recorder
        with self.assertRaisesRegex(GatewayError, "recording"):
            await camera.async_set_nvr_layout(["camera.s4"])
        recorder.stop.assert_not_awaited()
        self.assertEqual(self.coordinator.nvr_layouts["nvr"]["cells"], [["cam1", None], ["s4", None]])

    async def test_late_url_refresh_cannot_restore_an_old_cell_map(self):
        """A renewal that overlaps a new layout leaves its old map and URL unused."""
        camera = self.entity()
        old_answer = answer("single", (("cam1", None),))
        self.client.nvr_layout.return_value = old_answer
        await camera.async_set_nvr_layout(["camera.cam1"], layout="single")
        started, finish = asyncio.Event(), asyncio.Event()

        async def respond(_station, layout, _cells):
            """Leave the old request pending until the replacement has committed."""
            if layout == "single":
                started.set()
                await finish.wait()
                return old_answer
            return answer("grid_3x3")

        self.client.nvr_layout.side_effect = respond
        old_source = asyncio.create_task(camera.stream_source())
        await asyncio.wait_for(started.wait(), timeout=1)
        try:
            current = await camera.async_set_nvr_layout(["camera.cam1", "camera.s4"], layout="grid_3x3")
        finally:
            finish.set()
        with self.assertRaisesRegex(GatewayError, "layout changed"):
            await old_source
        self.assertEqual(camera.extra_state_attributes, current)
        self.assertEqual(current["layout"], "grid_3x3")

    async def test_a_view_coming_back_to_an_unwatched_stream_gets_a_fresh_url(self):
        camera = self.entity()
        await camera.async_set_nvr_layout(["camera.cam1"])
        self.client.nvr_layout.reset_mock()
        self.client.nvr_layout.return_value = {**answer(), "url": "fresh"}
        stream = await camera.async_create_stream()
        self.assertEqual(stream.source, "fresh")
        self.client.nvr_layout.assert_awaited_once_with("nvr", "auto", [("cam1", None)])
        self.client.nvr_layout.reset_mock()
        stream.source = "expired"
        self.assertIs(await camera.async_create_stream(), stream)
        self.assertEqual(stream.source, "fresh", "HA starts its kept stream again with the stored URL, so it's renewed first")
        self.client.nvr_layout.assert_awaited_once_with("nvr", "auto", [("cam1", None)])
        outputs = {"hls": object()}
        stream.outputs, stream.source = (lambda: outputs), "running"
        self.client.nvr_layout.reset_mock()
        await camera.async_create_stream()
        self.assertEqual(stream.source, "running", "a watched, working view keeps its source; the timer renews it")
        self.client.nvr_layout.assert_not_awaited()
        stream.available = False
        await camera.async_create_stream()
        self.assertEqual(stream.source, "fresh", "a watched view whose worker is down is renewed")
        for kept_outputs, preload in (({"recorder": object()}, False), ({}, True)):
            stream.outputs, stream.source = (lambda: kept_outputs), "kept"
            stream.dynamic_stream_settings.preload_stream = preload
            self.client.nvr_layout.reset_mock()
            await camera.async_create_stream()
            self.assertEqual(stream.source, "kept", "a recording or preload keeps its source")
            self.client.nvr_layout.assert_not_awaited()
        stream.outputs, stream.available, stream.source = dict, True, "old"
        stream.dynamic_stream_settings.preload_stream = False
        self.client.nvr_layout.side_effect = GatewayError("The NVR has no free call for the layout", status=409)
        self.assertIs(await camera.async_create_stream(), stream)
        self.assertEqual(stream.source, "old", "a refusal keeps the previous URL; the gateway refuses the open itself")

    async def test_overlapping_layout_opens_wait_for_the_fresh_url(self):
        """Both viewers receive fresh credentials from one retained layout request."""
        camera = self.entity()
        await camera.async_set_nvr_layout(["camera.cam1"])
        stream = await camera.async_create_stream()
        stream.source = "expired"
        started = asyncio.Event()
        response = asyncio.get_running_loop().create_future()

        async def renew(*args):
            """Hold the credential request until the other viewer attempts to open."""
            started.set()
            return await response

        self.client.nvr_layout.reset_mock()
        self.client.nvr_layout.side_effect = renew
        first = asyncio.create_task(camera.async_create_stream())
        await asyncio.wait_for(started.wait(), timeout=1)
        second = asyncio.create_task(camera.async_create_stream())
        try:
            await asyncio.sleep(0)
            self.assertFalse(second.done())
        finally:
            response.set_result({**answer(), "url": "fresh"})
            streams = await asyncio.gather(first, second)
        self.assertEqual(streams, [stream, stream])
        self.assertEqual(stream.source, "fresh")
        self.client.nvr_layout.assert_awaited_once()

    async def test_choosing_no_cameras_stops_the_picture_and_asks_the_gateway_nothing(self):
        camera = self.entity()
        await camera.async_set_nvr_layout(["camera.cam1"])
        self.client.nvr_layout.reset_mock()
        await camera.async_apply_layout("single", [])
        self.client.nvr_layout.assert_not_awaited()
        self.assertEqual((camera.supported_features, camera.extra_state_attributes), (0, {}))
        self.assertEqual(self.coordinator.nvr_layouts["nvr"], {"layout": "single", "cells": []})

    async def test_restore_takes_only_a_well_formed_choice_and_registers_for_the_selects(self):
        check = self.env["_layout_choice"]
        self.assertEqual(check({"layout": "grid_2x2", "cells": [["cam1", None], ["s4", "movable"]]}),
                         {"layout": "grid_2x2", "cells": [["cam1", None], ["s4", "movable"]]})
        for wrong in (None, [], {"layout": "grid_4x4", "cells": []}, {"layout": "auto"}, {"layout": "auto", "cells": [["cam1"]]},
                      {"layout": "auto", "cells": [["cam1", "both"]]}, {"layout": "auto", "cells": [[1, None]]},
                      {"layout": "auto", "cells": [["c", None]] * 10}):
            self.assertIsNone(check(wrong), wrong)
        camera = self.entity()
        camera.saved = {"layout": "grid_3x3", "cells": [["cam1", None]]}
        camera.hass = SimpleNamespace(async_create_task=lambda coroutine: coroutine.close())
        await camera.async_added_to_hass()
        self.assertEqual(self.coordinator.nvr_layouts["nvr"], {"layout": "grid_3x3", "cells": [["cam1", None]]})
        self.assertIs(self.coordinator.nvr_layout_cameras["nvr"], camera)
        camera._async_unregister()
        self.assertNotIn("nvr", self.coordinator.nvr_layout_cameras)

    async def test_entity_actions_answer_cleanly(self):
        camera = self.entity()
        requested = AsyncMock(return_value="/api/hls/token/master_playlist.m3u8")
        self.env.update(async_request_stream=requested, get_url=lambda hass: "http://ha")
        with self.assertRaises(GatewayError):
            await camera.async_get_stream_url()
        await camera.async_set_nvr_layout(["camera.cam1"])
        self.assertEqual((await camera.async_get_stream_url())["url"], "http://ha/api/hls/token/master_playlist.m3u8")
        for action, args in (("async_record_clip", ("/media/x.mp4", 15)), ("async_capture_snapshot", ("/media/x.jpg",)),
                             ("async_play_audio", ("/media/x.aac",))):
            with self.assertRaises(GatewayError):
                await getattr(camera, action)(*args)

    async def test_discovery_adds_one_layout_camera_per_nvr_whose_gateway_offers_layouts(self):
        listeners, added = [], []
        coordinator = SimpleNamespace(cameras={}, stations={"nvr": {"model": "T8N00", "nvrMultiViewSupported": True}},
                                      async_add_listener=lambda fn: listeners.append(fn))
        config = SimpleNamespace(runtime_data=SimpleNamespace(coordinator=coordinator), options={}, async_on_unload=lambda fn: None)
        registered = []

        class Schema:
            def __getattr__(self, name): return lambda *args, **kwargs: name
        self.env.update(er=SimpleNamespace(async_get=lambda hass: SimpleNamespace(async_get_entity_id=lambda *args: None)),
                        CONF_SHORT_HLS_IDLE="short", CONF_FAST_NATIVE_HLS="fast", CONF_H264_COMPATIBILITY="compat",
                        CONF_PLANNED_HLS_HANDOVER="planned", EufyGatewayMultiViewCamera=lambda coordinator, serial, **kwargs: ("multi", serial),
                        EufyGatewayCamera=lambda coordinator, serial, **kwargs: ("camera", serial), WebRTCAnswer=None, WebRTCError=None,
                        async_get_current_platform=lambda: SimpleNamespace(
                            async_register_entity_service=lambda name, schema, method, **kwargs: registered.append((name, method, kwargs))),
                        vol=Schema(), cv=Schema(), CONF_FILENAME="filename", CONF_DURATION="duration",
                        SupportsResponse=SimpleNamespace(ONLY="only", OPTIONAL="optional"))
        await self.env["async_setup_entry"](None, config, added.extend)
        self.assertEqual([entity for entity in added if not isinstance(entity, tuple)], [], "an older gateway reports no layout lenses")
        coordinator.cameras["cam1"] = {"stationSerial": "nvr", "nvrLayoutLenses": 0, "model": "T8416"}
        listeners[0](); listeners[0]()
        layouts = [entity for entity in added if not isinstance(entity, tuple)]
        self.assertEqual([entity.serial for entity in layouts], ["nvr"], "added once, while not yet admitted, so it can show unavailable")
        self.assertIn(("set_nvr_layout", "async_set_nvr_layout", {"supports_response": "optional"}), registered)


class LayoutSelectTests(unittest.IsolatedAsyncioTestCase):
    """The Layout select and the In layout selects change the Layout camera's choice through it."""

    def load(self, name):
        tree = ast.parse((ROOT / "select.py").read_text())
        node = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == name)

        class Base:
            available = True

            def __init__(self, coordinator, serial):
                self.coordinator, self.serial = coordinator, serial

            @property
            def camera(self):
                return self.coordinator.cameras.get(self.serial, {})

        env = {"EufyGatewayEntity": Base, "EufyStationEntity": Base, "SelectEntity": type("Select", (), {"__init__": lambda self: None}),
               "EntityCategory": SimpleNamespace(CONFIG="config"), "HomeAssistantError": GatewayError,
               "EufyGatewayCoordinator": object, **CONST}
        exec(compile(ast.Module(body=[node], type_ignores=[]), "select.py", "exec"), env)
        return env[name]

    def setUp(self):
        self.applied = []
        layouts = {"nvr": {"layout": "auto", "cells": [["cam1", None]]}}

        async def apply(layout, cells):
            self.applied.append((layout, cells))
            layouts["nvr"] = {"layout": layout, "cells": [list(cell) for cell in cells]}
        self.layout_camera = SimpleNamespace(available=True, async_apply_layout=apply)
        self.coordinator = SimpleNamespace(
            cameras={"cam1": {"stationSerial": "nvr", "nvrLayoutLenses": 1}, "s4": {"stationSerial": "nvr", "nvrLayoutLenses": 2},
                     "doorbell": {"stationSerial": "nvr", "nvrLayoutLenses": 0}},
            nvr_layouts=layouts, nvr_layout_cameras={"nvr": self.layout_camera})

    async def test_layout_select_offers_auto_and_each_layout_and_refuses_one_too_small(self):
        select = self.load("EufyNvrLayoutSelect")(self.coordinator, "nvr")
        self.assertEqual(select._attr_unique_id, "nvr_nvr_layout")
        self.assertEqual(select._attr_translation_key, "nvr_layout")
        self.assertFalse(select._attr_entity_registry_enabled_default)
        self.assertEqual(select._attr_options, ["auto", "single", "stacked_2", "stacked_3", "grid_2x2", "grid_3x3"])
        self.assertEqual(select.current_option, "auto")
        await select.async_select_option("grid_3x3")
        self.assertEqual(self.applied, [("grid_3x3", [("cam1", None)])], "the cameras stay as chosen")
        self.coordinator.nvr_layouts["nvr"]["cells"] = [["cam1", None], ["s4", None]]
        with self.assertRaisesRegex(GatewayError, "holds 1 cameras; 2 are chosen"):
            await select.async_select_option("single")
        self.assertEqual(len(self.applied), 1, "refused without asking")
        del self.coordinator.nvr_layout_cameras["nvr"]
        self.assertFalse(select.available, "only while the Layout camera is enabled")

    async def test_in_layout_select_adds_removes_and_changes_a_camera_and_its_lens(self):
        cls = self.load("EufyNvrLayoutCellSelect")
        cam1, s4, doorbell = cls(self.coordinator, "cam1"), cls(self.coordinator, "s4"), cls(self.coordinator, "doorbell")
        self.assertEqual((cam1._attr_unique_id, cam1._attr_translation_key), ("cam1_nvr_layout_cell", "nvr_layout_cell"))
        self.assertEqual((cam1.options, cam1.current_option), (["off", "on"], "on"))
        self.assertEqual((s4.options, s4.current_option), (["off", "fixed", "movable"], "off"))
        self.assertEqual((doorbell.options, doorbell.available, doorbell.current_option), ([], False, None))
        await s4.async_select_option("movable")
        self.assertEqual(self.applied[-1], ("auto", [("cam1", None), ("s4", "movable")]))
        self.assertEqual(s4.current_option, "movable")
        await cam1.async_select_option("off")
        self.assertEqual(self.applied[-1], ("auto", [("s4", "movable")]))
        self.assertEqual(cam1.current_option, "off")
        with self.assertRaises(GatewayError):
            await cam1.async_select_option("movable")


class LayoutClientTests(unittest.IsolatedAsyncioTestCase):
    """The client asks for this NVR's layout route and cell map, and accepts nothing else."""

    def load(self):
        tree = ast.parse((ROOT / "client.py").read_text())
        cls = next(n for n in tree.body if isinstance(n, ast.ClassDef) and n.name == "GatewayClient")
        method = next(n for n in cls.body if getattr(n, "name", None) == "nvr_layout")
        env = {"GatewayClientError": GatewayError, "urlsplit": urlsplit, "quote": quote, "Any": object}
        exec(compile(ast.Module(body=[method], type_ignores=[]), str(ROOT / "client.py"), "exec"), env)
        return env["nvr_layout"]

    async def test_client_sends_the_cameras_and_checks_the_route_and_every_cell(self):
        method = self.load()
        good = {"profile": "native", "view": "layout", "layout": "stacked_2", "width": 1920, "height": 2160, "rows": 2, "columns": 1,
                "path": "/api/stations/nvr/live-layout-native.annexb?layout=stacked_2&cells=cam1.0%2Cs4.1&access_token=native.1.x",
                "expiresAt": 1, "cells": [
                    {"camera": "cam1", "lens": None, "row": 0, "column": 0, "x": 0, "y": 0, "width": 1920, "height": 1080},
                    {"camera": "s4", "lens": "movable", "row": 1, "column": 0, "x": 0, "y": 1080, "width": 1920, "height": 1080}]}
        request = AsyncMock(return_value=good)
        client = SimpleNamespace(_json=request, _url=lambda path: "http://gateway" + path)
        result = await method(client, "nvr", "auto", [("s4", "movable"), ("cam1", None)])
        self.assertEqual(request.call_args.args[0], "/api/stations/nvr/layout-stream-token")
        self.assertEqual(request.call_args.kwargs["payload"],
                         {"layout": "auto", "cells": [{"camera": "s4", "lens": "movable"}, {"camera": "cam1"}]})
        self.assertEqual(result["url"], "http://gateway" + good["path"])
        self.assertEqual([result[key] for key in ("layout", "width", "height", "rows", "columns")], ["stacked_2", 1920, 2160, 2, 1])
        self.assertEqual(result["cells"], good["cells"])
        cells = good["cells"]
        for wrong in ({**good, "view": "multiview"}, {**good, "profile": "compatible"}, {**good, "layout": "grid_4x4"},
                      {**good, "path": "/api/stations/other/live-layout-native.annexb"},
                      {**good, "path": "//private.invalid/api/stations/nvr/live-layout-native.annexb"},
                      {**good, "width": None}, {**good, "rows": 0}, {**good, "cells": cells[:1]},
                      {**good, "cells": [cells[0], {**cells[1], "camera": "stranger"}]},
                      {**good, "cells": [cells[0], {**cells[1], "lens": "both"}]},
                      {**good, "cells": [cells[0], {**cells[1], "width": None}]}, None):
            request.reset_mock(); request.return_value = wrong
            with self.assertRaises(GatewayError):
                await method(client, "nvr", "auto", [("s4", "movable"), ("cam1", None)])
            self.assertEqual(request.await_count, 1, "never retried")
        single = {**good, "layout": "single", "width": None, "height": None, "rows": 1, "columns": 1,
                  "cells": [{**cells[0], "width": None, "height": None}]}
        request.return_value = single
        self.assertIsNone((await method(client, "nvr", "auto", [("cam1", None)]))["width"], "one camera's own picture has no fixed size")

    async def test_a_refusal_keeps_only_the_gateway_message(self):
        method = self.load()
        client = SimpleNamespace(_json=AsyncMock(side_effect=GatewayError("Gateway returned HTTP 409: The NVR has no free call for the layout", status=409)),
                                 _url=lambda path: path)
        with self.assertRaises(GatewayError) as raised:
            await method(client, "nvr", "auto", [("cam1", None)])
        self.assertEqual((str(raised.exception), raised.exception.status), ("The NVR has no free call for the layout", 409))
        client._json.side_effect = GatewayError("Gateway returned HTTP 500", status=500)
        with self.assertRaisesRegex(GatewayError, "HTTP 500"):
            await method(client, "nvr", "auto", [("cam1", None)])


class LayoutTranslationTests(unittest.TestCase):
    def test_names_are_translated(self):
        for locale, camera, layout, cell in (("en", "Layout", "Layout", "In layout"), ("da", "Layout", "Layout", "I layout")):
            entities = json.loads((ROOT / f"translations/{locale}.json").read_text())["entity"]
            self.assertEqual(entities["camera"]["nvr_layout"]["name"], camera)
            self.assertEqual(entities["select"]["nvr_layout"]["name"], layout)
            self.assertEqual(set(entities["select"]["nvr_layout"]["state"]), set(CONST["NVR_LAYOUTS"]))
            self.assertEqual(entities["select"]["nvr_layout_cell"]["name"], cell)
            self.assertEqual(set(entities["select"]["nvr_layout_cell"]["state"]), {"off", "on", "fixed", "movable"})


if __name__ == "__main__":
    unittest.main()
