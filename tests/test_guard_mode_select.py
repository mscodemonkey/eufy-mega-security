"""Exercise guard-mode mapping and Home Assistant select service dispatch.

Mapping tests own inert entity boundaries. The service test owns a temporary
Home Assistant instance and a synthetic coordinator consumed by the production
select platform. No test contacts an account, gateway or physical station.
"""

from __future__ import annotations

import ast
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from typing import Any, ClassVar
import unicodedata
import unittest
from unittest.mock import AsyncMock, Mock, PropertyMock, patch


ROOT = Path(__file__).parents[1] / "custom_components/eufy_event_gateway"


class HomeAssistantError(Exception):
    """Stand in for Home Assistant's user-visible service error."""


class GatewayClientError(Exception):
    """Stand in for a validated gateway client failure."""


class StationEntity:
    """Provide the coordinator state boundary used by the production select."""

    def __init__(self, coordinator: Any, serial: str) -> None:
        """Retain the synthetic coordinator and station identity."""
        self.coordinator = coordinator
        self.serial = serial

    @property
    def station(self) -> dict[str, Any]:
        """Return the current synthetic station state."""
        return self.coordinator.stations[self.serial]

    def set_confirmed_station(self, station: dict[str, Any]) -> None:
        """Publish the synthetic gateway-confirmed station state."""
        self.coordinator.stations[self.serial] = station


class SelectEntity:
    """Provide the inert Home Assistant entity lifecycle needed by the class."""

    def __init__(self) -> None:
        """Create an entity without registry side effects."""


class GuardModeSelectTest(unittest.IsolatedAsyncioTestCase):
    """Protect label display and reverse mapping for security modes."""

    def setUp(self) -> None:
        """Load the production helper and select class with inert boundaries."""
        constants_tree = ast.parse((ROOT / "const.py").read_text())
        constants = {}
        mode_nodes = [
            node
            for node in constants_tree.body
            if isinstance(node, ast.Assign)
            and any(
                isinstance(target, ast.Name) and target.id.startswith("GUARD_MODE")
                for target in node.targets
            )
        ]
        exec(
            compile(
                ast.Module(body=mode_nodes, type_ignores=[]),
                str(ROOT / "const.py"),
                "exec",
            ),
            constants,
        )
        helper_tree = ast.parse((ROOT / "guard_mode_options.py").read_text())
        helper_nodes = [
            node for node in helper_tree.body if isinstance(node, ast.FunctionDef)
        ]
        select_tree = ast.parse((ROOT / "select.py").read_text())
        select_classes = [
            node
            for node in select_tree.body
            if isinstance(node, ast.ClassDef)
            and node.name in {"_GuardModeOptions", "EufyGuardModeSelect"}
        ]
        namespace = {
            "Any": Any,
            "ClassVar": ClassVar,
            "EufyGatewayCoordinator": object,
            "EufyStationEntity": StationEntity,
            "GatewayClientError": GatewayClientError,
            "GUARD_MODES": constants["GUARD_MODES"],
            "HomeAssistantError": HomeAssistantError,
            "SelectEntity": SelectEntity,
            "unicodedata": unicodedata,
        }
        exec(
            compile(
                ast.Module(body=helper_nodes, type_ignores=[]),
                str(ROOT / "guard_mode_options.py"),
                "exec",
            ),
            namespace,
        )
        exec(
            compile(
                ast.Module(body=select_classes, type_ignores=[]),
                str(ROOT / "select.py"),
                "exec",
            ),
            namespace,
        )
        self.client = SimpleNamespace()
        self.sent_modes: list[int] = []

        async def set_station_guard_mode(serial: str, mode: int) -> dict[str, Any]:
            self.sent_modes.append(mode)
            return {"serial": serial, "guardMode": mode}

        self.client.set_station_guard_mode = set_station_guard_mode
        coordinator = SimpleNamespace(
            client=self.client,
            stations={
                "station": {
                    "serial": "station",
                    "guardMode": 3,
                    "guardModeNames": {"3": "Garden"},
                }
            },
        )
        self.select = namespace["EufyGuardModeSelect"](coordinator, "station")

    async def test_options_current_state_and_commands_share_one_mapping(self) -> None:
        """Send the numeric mode represented by each displayed option."""
        self.assertIn("Garden", self.select.options)
        self.assertEqual(self.select.current_option, "Garden")
        await self.select.async_select_option("Garden")
        await self.select.async_select_option("geofencing")
        self.assertEqual(self.sent_modes, [3, 47])

    async def test_only_custom_titles_accept_case_variants(self) -> None:
        """Keep built-in and unnamed custom tokens exact at the entity boundary."""
        self.assertIn("garden", self.select.options)
        self.assertNotIn("garden", list(self.select.options))
        for option in ("HOME", "CUSTOM_2", "Garden "):
            self.assertNotIn(option, self.select.options)
            with self.assertRaises(HomeAssistantError):
                await self.select.async_select_option(option)
        self.assertEqual(self.sent_modes, [])
        await self.select.async_select_option("garden")
        self.assertEqual(self.sent_modes, [3])

    async def test_colliding_custom_titles_have_no_alias(self) -> None:
        """Reject ambiguous titles before issuing a gateway command."""
        self.select.coordinator.stations["station"]["guardModeNames"] = {
            "3": "Lighting",
            "4": "lighting",
        }
        for option in ("Lighting", "lighting"):
            self.assertNotIn(option, self.select.options)
            with self.assertRaises(HomeAssistantError):
                await self.select.async_select_option(option)
        self.assertEqual(self.sent_modes, [])

    async def test_unknown_option_and_gateway_failure_remain_visible(self) -> None:
        """Reject unknown labels and wrap validated client failures."""
        with self.assertRaises(HomeAssistantError):
            await self.select.async_select_option("Not a mode")

        async def fail(_serial: str, _mode: int) -> dict[str, Any]:
            raise GatewayClientError("offline")

        self.client.set_station_guard_mode = fail
        with self.assertRaisesRegex(HomeAssistantError, "Could not change"):
            await self.select.async_select_option("home")

    def test_boolean_state_is_not_decoded_as_home(self) -> None:
        """Keep booleans outside the numeric security-mode contract."""
        self.select.coordinator.stations["station"]["guardMode"] = True
        self.assertIsNone(self.select.current_option)

    def test_helper_has_no_logging_side_effects(self) -> None:
        """Keep private labels out of this boundary's logs."""
        source = (ROOT / "guard_mode_options.py").read_text()
        self.assertNotIn("logger", source.casefold())
        self.assertNotIn("logging", source.casefold())


@unittest.skipUnless(find_spec("homeassistant") is not None, "Requires Home Assistant")
class GuardModeServiceTest(unittest.IsolatedAsyncioTestCase):
    """Exercise production registration and real Home Assistant select services.

    Each test owns a temporary service registry and synthetic station inventory.
    Only the mocked gateway can confirm a command.
    """

    async def test_guard_mode_service(self) -> None:
        """Check capability filtering, service validation and confirmed spelling."""
        from homeassistant import bootstrap
        from homeassistant.exceptions import HomeAssistantError as ServiceError
        from homeassistant.helpers.entity_component import EntityComponent
        from homeassistant.setup import async_setup_component

        from custom_components.eufy_event_gateway.select import (
            EufyGuardModeSelect,
            async_setup_entry,
        )

        directory = TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        Path(directory.name, "configuration.yaml").write_text("homeassistant: {}\n")
        components = []
        original_setup = EntityComponent.async_setup

        async def capture_setup(component, config):
            if component.domain == "select":
                components.append(component)
            return await original_setup(component, config)

        runtime_config = getattr(bootstrap, "RuntimeConfig", None)
        if runtime_config is None:
            from homeassistant.runner import RuntimeConfig

            runtime_config = RuntimeConfig

        # Bootstrap may load the select component before explicit setup.
        with patch.object(EntityComponent, "async_setup", capture_setup):
            hass = await bootstrap.async_setup_hass(
                runtime_config(config_dir=directory.name, skip_pip=True)
            )
            self.assertIsNotNone(hass)
            self.addAsyncCleanup(hass.async_stop)
            if not hass.is_running:
                await hass.async_start()
            self.assertTrue(await async_setup_component(hass, "select", {}))
        self.assertEqual(len(components), 1)

        station = {
            "serial": "dev1",
            "guardMode": 1,
            "guardModeNames": {"3": "Lighting"},
            "guardModeControlSupported": True,
        }
        unsupported = {
            **station,
            "serial": "dev2",
            "guardModeControlSupported": False,
        }
        write = AsyncMock(return_value={**station, "guardMode": 3})
        coordinator = SimpleNamespace(
            hass=hass,
            client=SimpleNamespace(set_station_guard_mode=write),
            stations={"dev1": station, "dev2": unsupported},
            cameras={},
            locks={},
            config_entry=None,
            last_update_success=True,
            async_add_listener=Mock(return_value=Mock()),
            async_request_refresh=AsyncMock(),
        )
        entry = SimpleNamespace(
            entry_id="test1",
            runtime_data=SimpleNamespace(coordinator=coordinator),
            async_on_unload=Mock(),
        )
        registered = []
        await async_setup_entry(hass, entry, registered.extend)
        self.assertEqual(len(registered), 1)
        entity = registered[0]
        self.assertIsInstance(entity, EufyGuardModeSelect)
        self.assertEqual(entity.serial, "dev1")
        entity.entity_id = "select.dev1_guard_mode"

        def confirm(response: dict[str, Any]) -> None:
            coordinator.stations[response["serial"]] = response
            entity.async_write_ha_state()

        coordinator.async_set_station = confirm
        await components[0].async_add_entities(registered)
        await hass.async_block_till_done()
        self.assertIsNotNone(hass.states.get(entity.entity_id))
        self.assertEqual(hass.states.get(entity.entity_id).state, "home")
        write.assert_not_called()

        async def select(option: str) -> None:
            await hass.services.async_call(
                "select",
                "select_option",
                {"entity_id": entity.entity_id, "option": option},
                blocking=True,
            )
            await hass.async_block_till_done()

        async def assert_rejected(option: str) -> None:
            with self.assertRaises(ServiceError, msg=option):
                await select(option)
            write.assert_not_called()
            self.assertEqual(hass.states.get(entity.entity_id).state, "home")

        canonical = list(entity.options)
        self.assertEqual(canonical.count("Lighting"), 1)
        self.assertNotIn("lighting", canonical)
        dispatch = AsyncMock(wraps=entity.async_select_option)

        # Restore ordinary membership to isolate validation before dispatch.
        with (
            patch.object(entity, "async_select_option", dispatch),
            patch.object(
                type(entity), "options", new_callable=PropertyMock, return_value=canonical
            ),
        ):
            await assert_rejected("lighting")
            dispatch.assert_not_called()
            await select("Lighting")
            dispatch.assert_awaited_once()
            write.assert_called_once_with("dev1", 3)
            write.assert_awaited_once_with("dev1", 3)
            self.assertEqual(hass.states.get(entity.entity_id).state, "Lighting")

        for option in ("Lighting", "lighting"):
            with self.subTest(option=option):
                confirm(station)
                write.reset_mock()
                self.assertEqual(hass.states.get(entity.entity_id).state, "home")
                await select(option)
                write.assert_called_once_with("dev1", 3)
                write.assert_awaited_once_with("dev1", 3)
                state = hass.states.get(entity.entity_id)
                self.assertEqual(state.state, "Lighting")
                self.assertEqual(list(state.attributes["options"]), canonical)
                self.assertEqual(coordinator.stations["dev2"], unsupported)

        confirm(station)
        write.reset_mock()
        for option in ("HOME", "Away", "CUSTOM_2", "Lighting ", "Unknown title"):
            await assert_rejected(option)

        confirm({**station, "guardModeNames": {"3": "Lighting", "4": "lighting"}})
        for option in ("Lighting", "lighting"):
            await assert_rejected(option)


if __name__ == "__main__":
    unittest.main()
