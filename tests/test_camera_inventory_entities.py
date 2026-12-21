"""Test inventory-only HA entities against synthetic coordinator dictionaries.

The integration owns entity creation and allowlisted attributes. Actual shipped
callbacks are compiled without HA imports so late discovery and optional
settings can be verified without vendor connections or live control writes.
"""

from __future__ import annotations

import ast
from pathlib import Path
from types import SimpleNamespace
import unittest


ROOT = Path(__file__).parents[1] / "custom_components/eufy_event_gateway"


def load_function(filename: str, name: str, namespace: dict, class_name: str | None = None):
    """Compile the actual callback, retaining postponed optional annotations."""
    source = ROOT / filename
    tree = ast.parse(source.read_text())
    nodes = tree.body
    if class_name:
        nodes = next(node.body for node in nodes if isinstance(node, ast.ClassDef) and node.name == class_name)
    function = next(node for node in nodes if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name == name)
    function.decorator_list = []
    exec(compile(ast.Module(body=[tree.body[1], function], type_ignores=[]), str(source), "exec"), namespace)
    return namespace[name]


class CameraInventoryEntitiesTest(unittest.IsolatedAsyncioTestCase):
    """Protect late telemetry and read-only, privacy-safe settings presentation."""

    def test_mains_camera_migration_only_retires_suppressed_battery_ids(self) -> None:
        """Keep foreign profiles and genuine batteries while repairing upgrades."""
        removed = []
        registry = SimpleNamespace(
            async_get_entity_id=lambda platform, domain, unique: (platform, unique),
            async_remove=removed.append,
        )
        namespace = {"DOMAIN": "eufy_event_gateway", "er": SimpleNamespace(async_get=lambda hass: registry)}
        migrate = load_function("__init__.py", "_remove_mains_camera_battery_entities", namespace)
        cameras = {
            "wired": {"model": "T8442", "deviceType": 46, "battery": None},
            "usb": {"model": "T817L", "battery": None},
            "foreign-type": {"model": "T8442", "deviceType": 45},
            "foreign-model": {"model": "T8441", "deviceType": 46},
            "alias": {"model": "T8442-extra", "deviceType": 46},
            "real-battery": {"model": "T8442", "deviceType": 46, "battery": {"supported": ["level"]}},
        }
        migrate(None, SimpleNamespace(cameras=cameras))
        self.assertEqual(len(removed), 8)
        self.assertEqual({unique.rsplit("_battery", 1)[0] for _, unique in removed}, {"wired", "usb"})
        self.assertTrue(all(unique.endswith(("battery_level", "battery_health", "battery_temperature", "battery_charging")) for _, unique in removed))

    async def test_signal_entity_can_arrive_after_initial_discovery(self) -> None:
        """Create the diagnostic once when its own reading first appears."""
        listeners, added = [], []
        coordinator = SimpleNamespace(cameras={"camera": {}}, stations={}, sensors={}, locks={})
        coordinator.async_add_listener = lambda callback: listeners.append(callback)
        entry = SimpleNamespace(runtime_data=SimpleNamespace(coordinator=coordinator), async_on_unload=lambda value: None)
        namespace = {
            "DOMAIN": "eufy_event_gateway",
            "er": SimpleNamespace(async_get=lambda hass: None),
            "_migrate_storage_display_units": lambda *args: None,
            "EufyRecognizedPersonSensor": lambda *args: ("person", args[1]),
            "EufyCameraSignalStrength": lambda *args: ("rssi", args[1]),
        }
        setup = load_function("sensor.py", "async_setup_entry", namespace)
        await setup(None, entry, added.extend)
        self.assertNotIn(("rssi", "camera"), added)
        coordinator.cameras["camera"]["rssi"] = -61
        listeners[0]()
        listeners[0]()
        self.assertEqual(added.count(("rssi", "camera")), 1)

    async def test_backup_battery_arrives_later_without_duplicating_primary(self) -> None:
        """Admit a late AA field once and keep missing later readings unknown."""
        listeners, added = [], []
        coordinator = SimpleNamespace(cameras={"camera": {}}, stations={}, sensors={}, locks={})
        coordinator.async_add_listener = lambda callback: listeners.append(callback)
        entry = SimpleNamespace(runtime_data=SimpleNamespace(coordinator=coordinator), async_on_unload=lambda value: None)
        namespace = {
            "DOMAIN": "eufy_event_gateway",
            "er": SimpleNamespace(async_get=lambda hass: None),
            "_migrate_storage_display_units": lambda *args: None,
            "EufyRecognizedPersonSensor": lambda *args: ("person", args[1]),
            "EufyCameraSignalStrength": lambda *args: ("rssi", args[1]),
            "EufyCameraBatterySensor": lambda *args: ("battery", args[1], args[2]),
        }
        setup = load_function("sensor.py", "async_setup_entry", namespace)
        await setup(None, entry, added.extend)
        coordinator.cameras["camera"]["battery"] = {"supported": ["level", "backupLevel"], "level": 93, "backupLevel": 57}
        listeners[0]()
        listeners[0]()
        self.assertEqual(added.count(("battery", "camera", "backupLevel")), 1)
        getter = load_function("sensor.py", "native_value", {}, "EufyCameraBatterySensor")
        sensor = SimpleNamespace(camera=coordinator.cameras["camera"], field="backupLevel")
        self.assertEqual(getter(sensor), 57)
        sensor.camera["battery"] = {"supported": ["level", "backupLevel"], "level": 93, "backupLevel": None}
        self.assertIsNone(getter(sensor))
        sensor.camera["battery"] = {"supported": ["level"], "level": 93}
        self.assertIsNone(getter(sensor))

    async def test_audio_attributes_are_allowlisted_and_keep_false_values(self) -> None:
        """Do not publish raw settings or infer missing values as disabled."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        state = {"audioSettings": {"microphoneEnabled": False, "speakerEnabled": None, "speakerVolume": 60, "raw": "private"}}
        self.assertEqual(getter(SimpleNamespace(camera=state)), {
            "reported_microphone_enabled": False, "reported_speaker_volume": 60,
        })
        self.assertEqual(getter(SimpleNamespace(camera={})), {})

    async def test_reported_manual_light_override_keeps_false_and_missing_distinct(self) -> None:
        """Expose a supplied override without inferring that the light is on."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        for value in (False, True, None, 0, "false"):
            with self.subTest(value=value):
                entity = SimpleNamespace(camera={"reportedSettings": {"manualFloodlightEnabled": value}})
                attributes = getter(entity)
                if type(value) is bool:
                    self.assertIs(attributes["reported_manual_floodlight_enabled"], value)
                else:
                    self.assertNotIn("reported_manual_floodlight_enabled", attributes)

    async def test_nvr_s4_reports_tracking_without_inferring_activity(self) -> None:
        """Expose only the allowed model's reported setting while preserving false."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        entity = SimpleNamespace(camera={"model": "T8E00", "nvrLiveControlsSupported": True})
        for value in (False, True, None, 0, "false"):
            with self.subTest(value=value):
                entity.camera["aiTrackingEnabled"] = value
                attributes = getter(entity)
                if type(value) is bool:
                    self.assertIs(attributes["reported_ai_tracking_enabled"], value)
                else:
                    self.assertNotIn("reported_ai_tracking_enabled", attributes)
        entity.camera.update(aiTrackingEnabled=True, nvrLiveControlsSupported=False)
        self.assertNotIn("reported_ai_tracking_enabled", getter(entity))

    async def test_reported_settings_are_read_only_and_strictly_boolean(self) -> None:
        """Retain false settings without leaking raw inventory or unknown values."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        state = {"reportedSettings": {"imageFlipped": False, "statusLedEnabled": True,
                                      "soundDetectionEnabled": "unknown", "raw": "private"}}
        self.assertEqual(getter(SimpleNamespace(camera=state)), {
            "reported_image_flipped": False, "reported_status_indicator_enabled": True,
        })

    async def test_optional_metadata_and_quality_keep_zero_and_false(self) -> None:
        """Expose validated device metadata and ranks without inventing a resolution."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        state = {"firmwareSubVersion": "1.2.3", "firmwareUpdateAvailable": False,
                 "reportedSettings": {"ringtoneVolume": 0, "soundDetectionSensitivity": 3,
                                      "soundDetectionType": 2, "streamingQualityTier": 0,
                                      "recordingQualityTier": 3}}
        self.assertEqual(getter(SimpleNamespace(camera=state)), {
            "reported_secondary_firmware": "1.2.3", "reported_firmware_update_available": False,
            "reported_ringtone_volume": 0, "reported_sound_detection_sensitivity": 3,
            "reported_sound_detection_type": 2, "reported_streaming_quality_tier": 0,
            "reported_recording_quality_tier": 3,
        })
        for invalid in (True, "3", {}, [], -1, 101):
            state = {"firmwareSubVersion": {}, "firmwareUpdateAvailable": "0",
                     "reportedSettings": {"ringtoneVolume": invalid, "recordingQualityTier": invalid,
                                          "soundDetectionSensitivity": invalid}}
            self.assertEqual(getter(SimpleNamespace(camera=state)), {})

    async def test_nvr_reported_camera_enabled_keeps_false_and_omits_unknown(self) -> None:
        """Expose reported NVR camera power only when inventory has a boolean."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        for value, expected in ((True, {"reported_camera_enabled": True}),
                                (False, {"reported_camera_enabled": False}),
                                (None, {}), (0, {}), ("false", {})):
            state = {"reportedSettings": {"cameraEnabled": value}}
            self.assertEqual(getter(SimpleNamespace(camera=state)), expected)

    async def test_c31_sound_attributes_preserve_the_native_settings(self) -> None:
        """Keep every admitted C31 step and type visible to HA automations."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        for sound_type in (128, 256):
            for sensitivity in range(1, 6):
                camera = {"serial": "fixture-camera", "stationSerial": "fixture-camera",
                          "model": "T817L", "deviceType": 10031, "reportedSettings": {
                    "soundDetectionType": sound_type, "soundDetectionSensitivity": sensitivity,
                }}
                self.assertEqual(getter(SimpleNamespace(camera=camera, serial="fixture-camera")), {
                    "reported_sound_detection_type": sound_type,
                    "reported_sound_detection_sensitivity": sensitivity,
                })

    async def test_c31_sound_values_require_the_exact_standalone_profile(self) -> None:
        """Do not transfer C31 meanings to aliases, foreign types or attached cameras."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        for identity in ({}, {"model": "T817L121", "deviceType": 10031},
                         {"model": "T817L", "deviceType": 88},
                         {"model": "T817L", "deviceType": 10031, "stationSerial": "fixture-parent"}):
            for sound_type, sensitivity in ((128, 2), (256, 4)):
                camera = {**identity, "reportedSettings": {
                    "soundDetectionType": sound_type, "soundDetectionSensitivity": sensitivity,
                }}
                self.assertEqual(getter(SimpleNamespace(camera=camera, serial="fixture-camera")), {})
            camera["reportedSettings"] = {"soundDetectionType": 2, "soundDetectionSensitivity": 3}
            self.assertEqual(getter(SimpleNamespace(camera=camera, serial="fixture-camera")), {
                "reported_sound_detection_type": 2, "reported_sound_detection_sensitivity": 3,
            })

    async def test_c31_sound_attributes_keep_missing_and_invalid_values_unknown(self) -> None:
        """A known profile must not coerce missing, boolean or out-of-range data."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        for value in (None, True, False, "128", 128.0, 0, -1, 257):
            camera = {"model": "T817L", "deviceType": 10031,
                      "reportedSettings": {"soundDetectionType": value}}
            self.assertEqual(getter(SimpleNamespace(camera=camera, serial="fixture-camera")), {})
        for value in (None, True, False, "2", 2.0, 0, -1, 6):
            camera["reportedSettings"] = {"soundDetectionSensitivity": value}
            self.assertEqual(getter(SimpleNamespace(camera=camera, serial="fixture-camera")), {})
        camera["reportedSettings"] = {}
        self.assertEqual(getter(SimpleNamespace(camera=camera, serial="fixture-camera")), {})

    async def test_solar_intensity_is_unitless_and_boolean_is_strict(self) -> None:
        """Do not rescale solar input or mistake malformed values for disconnected."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        self.assertEqual(getter(SimpleNamespace(camera={"reportedSettings": {
            "solarIntensity": 125.5, "solarConnected24h": False,
        }})), {"reported_solar_intensity": 125.5, "reported_solar_connected_24h": False})
        for invalid in (True, "0", None, -1, float("nan"), float("inf")):
            self.assertEqual(getter(SimpleNamespace(camera={"reportedSettings": {
                "solarIntensity": invalid, "solarConnected24h": "1",
            }})), {})

    async def test_doorbell_attributes_keep_false_and_reject_unknown_values(self) -> None:
        """Expose only validated settings, never raw notification configuration."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        state = {"reportedSettings": {
            "homebaseChimeEnabled": False, "mechanicalChimeEnabled": True,
            "wideDynamicRangeEnabled": "1", "highCompressionEncoding": False,
            "chimeVolume": 25, "doorbellVideoQuality": 0, "raw": "private",
        }}
        self.assertEqual(getter(SimpleNamespace(camera=state)), {
            "reported_homebase_chime_enabled": False, "reported_mechanical_chime_enabled": True,
            "reported_high_compression_encoding": False, "reported_chime_volume": 25,
            "reported_doorbell_video_quality": 0,
        })
        for invalid in (True, "3", -1, 101, None, 2.5):
            state = {"reportedSettings": {"chimeVolume": invalid, "doorbellVideoQuality": invalid}}
            self.assertEqual(getter(SimpleNamespace(camera=state)), {})

    async def test_recording_policy_attributes_are_allowlisted_and_keep_zero(self) -> None:
        """Configuration reporting must not imply that a recording was made."""
        getter = load_function("camera.py", "extra_state_attributes", {}, "EufyGatewayCamera")
        state = {"reportedSettings": {"workingMode": "Customize Recording",
                 "recordingDurationSeconds": 60, "recordingIntervalSeconds": 0,
                 "recordingAutoStop": False}}
        self.assertEqual(getter(SimpleNamespace(camera=state)), {
            "reported_working_mode": "Customize Recording", "reported_recording_duration_seconds": 60,
            "reported_recording_interval_seconds": 0, "reported_recording_auto_stop": False,
        })
        state = {"reportedSettings": {"workingMode": "unknown", "recordingDurationSeconds": True,
                                      "recordingIntervalSeconds": -1, "recordingAutoStop": "0"}}
        self.assertEqual(getter(SimpleNamespace(camera=state)), {})
