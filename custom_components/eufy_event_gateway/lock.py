"""Expose opt-in lock state and absolute lock actions through the gateway.

The coordinator owns cached inventory and SSE updates. These entities own no
vendor connection, never infer motor completion from an accepted request, and
publish command results only after the gateway's independent device readback.
"""

from __future__ import annotations

import asyncio
from datetime import datetime
from typing import Any

from homeassistant.components.lock import LockEntity
from homeassistant.components.sensor import SensorDeviceClass, SensorEntity, SensorStateClass
from homeassistant.const import PERCENTAGE
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers.device_registry import DeviceInfo
from homeassistant.helpers.entity import EntityCategory
from homeassistant.helpers.update_coordinator import CoordinatorEntity

from .client import GatewayClientError, keep_newer_lock_facts, lock_reading_is_current, lock_setting_is_current
from .const import DOMAIN
from .coordinator import EufyGatewayCoordinator


async def async_setup_entry(hass, entry, async_add_entities) -> None:
    """Discover lock entities once per stable identity, including late inventory."""
    coordinator = entry.runtime_data.coordinator
    known: set[str] = set()

    def add_new() -> None:
        serials = {
            serial for serial, state in coordinator.locks.items()
            if state.get("readOnly") is not True or state.get("controlSupported") is True
        } - known
        known.update(serials)
        async_add_entities([EufySmartLock(coordinator, serial) for serial in sorted(serials)])

    add_new()
    entry.async_on_unload(coordinator.async_add_listener(add_new))


class EufyLockEntity(CoordinatorEntity[EufyGatewayCoordinator]):
    """Borrow cached lock facts for one entity's config-entry lifetime.

    The coordinator owns updates and transport. Absence, failed queries and
    expired facts make the entity unavailable, including after gateway loss.
    """

    _attr_has_entity_name = True

    def __init__(self, coordinator: EufyGatewayCoordinator, serial: str) -> None:
        """Bind to the gateway's stable inventory identity."""
        super().__init__(coordinator)
        self.serial = serial

    @property
    def lock_state(self) -> dict[str, Any]:
        """Return the current cached record without waking the lock."""
        return self.coordinator.locks.get(self.serial, {})

    @property
    def available(self) -> bool:
        """Reject missing, explicitly unavailable or older-than-six-minute facts."""
        state = self.lock_state
        return super().available and state.get("available") is True and lock_reading_is_current(state.get("stateObservedAt"))

    @property
    def device_info(self) -> DeviceInfo:
        """Group lock and battery under the same physical device."""
        return DeviceInfo(identifiers={(DOMAIN, self.serial)},
                          name=self.lock_state.get("name") or "Smart Lock E30",
                          manufacturer="Eufy", model=self.lock_state.get("model"),
                          sw_version=self.lock_state.get("firmware"))

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        """Expose the observation time, never protocol or account fields."""
        attributes = {"state_observed_at": self.lock_state.get("stateObservedAt")}
        if self.lock_state.get("readOnly") is True:
            attributes["observation_source"] = self.lock_state.get("observationSource")
        return attributes


class EufySmartLock(EufyLockEntity, LockEntity):
    """Expose lock and unlock, with all authority and readback owned by EMS.

    No optimistic transition or latch-opening action is offered. Failed or
    unknown outcomes invalidate cached availability until a fresh observation.
    """

    _attr_name = None

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        """Expose reported access context only on the lock, separate from physical freshness."""
        attributes = {"state_observed_at": self.lock_state.get("stateObservedAt")}
        event = self.lock_state.get("lastEvent")
        if self.lock_state.get("model") == "T85F1" and isinstance(event, dict):
            attributes.update({"last_event_action": event["action"], "last_event_method": event["method"],
                               "last_event_user": event["userName"], "last_event_received_at": event["receivedAt"]})
        return attributes

    @property
    def available(self) -> bool:
        """Never retain motor controls after a profile becomes read-only."""
        state = self.lock_state
        return super().available and (state.get("readOnly") is not True or state.get("controlSupported") is True)

    def __init__(self, coordinator: EufyGatewayCoordinator, serial: str) -> None:
        """Assign a stable lock entity identifier."""
        super().__init__(coordinator, serial)
        self._attr_unique_id = f"{serial}_lock"

    @property
    def is_locked(self) -> bool | None:
        """Map only known confirmed values, leaving all other states unknown."""
        state = self.lock_state.get("state")
        return True if state == "locked" else False if state == "unlocked" else None

    async def async_lock(self, **kwargs: Any) -> None:
        """Request an absolute lock and publish its confirmed device state."""
        await self._operate(True)

    async def async_unlock(self, **kwargs: Any) -> None:
        """Request an absolute unlock and publish its confirmed device state."""
        await self._operate(False)

    async def _operate(self, locked: bool) -> None:
        """Run one command at a time, showing the action only while the gateway works.

        A further request fails before it can change the display or reach the
        gateway, so it cannot end the running command's indicator.
        """
        if self._attr_is_locking or self._attr_is_unlocking:
            raise HomeAssistantError("A lock or unlock command is already running")
        action = "_attr_is_locking" if locked else "_attr_is_unlocking"
        setattr(self, action, True)
        try:
            self.async_write_ha_state()
            await self._set_locked(locked)
        finally:
            setattr(self, action, False)
            self.async_write_ha_state()

    async def _set_locked(self, locked: bool) -> None:
        before = self.lock_state
        try:
            state = await self.coordinator.client.set_lock_state(self.serial, locked, before.get("model"))
        except (GatewayClientError, asyncio.CancelledError) as error:

            # Unless the gateway says that nothing moved, the bolt may have, also after a cancelled request.
            # An inventory update may have removed the lock meanwhile, and no reply may bring it back.
            if (self.serial in self.coordinator.locks and getattr(error, "code", None)
                    not in ("busy", "rate_limited", "unavailable", "disabled", "refused", "rejected")):
                self.coordinator.async_set_lock({**self.lock_state, "serial": self.serial,
                                                 "state": "unknown", "available": False})
            if isinstance(error, asyncio.CancelledError):
                raise
            raise HomeAssistantError(str(error)) from error
        if self.serial in self.coordinator.locks:
            self.coordinator.async_set_lock(keep_newer_lock_facts(before, self.lock_state, state))


class EufyLockBattery(EufyLockEntity, SensorEntity):
    """Expose only device-reported battery data from the shared lock query.

    The sensor does not initiate reads or own polling. It shares the lock's
    availability and expires along with the same confirmed observation.
    """

    _attr_translation_key = "battery"
    _attr_device_class = SensorDeviceClass.BATTERY
    _attr_state_class = SensorStateClass.MEASUREMENT
    _attr_native_unit_of_measurement = PERCENTAGE
    _attr_entity_category = EntityCategory.DIAGNOSTIC

    def __init__(self, coordinator: EufyGatewayCoordinator, serial: str) -> None:
        """Assign a stable battery entity identifier."""
        super().__init__(coordinator, serial)
        self._attr_unique_id = f"{serial}_lock_battery"

    @property
    def native_value(self) -> int | None:
        """Preserve zero and reject malformed or absent battery values."""
        value = self.lock_state.get("batteryPercent")
        return value if type(value) is int and 0 <= value <= 100 else None


class EufyLockKeypadLockout(EufyLockEntity, SensorEntity):
    """Expose when the lock last reported a wrong-try keypad lockout.

    The value is the notification receipt time. It is independent of lock
    state freshness and never implies the lockout is still in effect.
    """

    _attr_translation_key = "keypad_lockout"
    _attr_device_class = SensorDeviceClass.TIMESTAMP
    _attr_icon = "mdi:lock-alert"

    def __init__(self, coordinator: EufyGatewayCoordinator, serial: str) -> None:
        """Assign a stable lockout entity identifier."""
        super().__init__(coordinator, serial)
        self._attr_unique_id = f"{serial}_lock_keypad_lockout"

    @property
    def available(self) -> bool:
        """Follow gateway and inventory presence, not lock-query freshness."""
        return CoordinatorEntity.available.fget(self) and self.serial in self.coordinator.locks

    @property
    def native_value(self) -> datetime | None:
        """Return the last lockout receipt time, or unknown if none since the gateway started."""
        try:
            return datetime.fromisoformat(self.lock_state["keypadLockoutAt"].replace("Z", "+00:00"))
        except (KeyError, TypeError, ValueError, AttributeError):
            return None


class EufyLockSettingEntity(EufyLockEntity):
    """Borrow one setting's independent observation for a config-entry lifetime.

    The gateway owns writes and confirmation. This entity never re-ages cached
    facts or invalidates physical lock state after a settings failure.
    """

    _attr_entity_category = EntityCategory.CONFIG

    def __init__(self, coordinator: EufyGatewayCoordinator, serial: str, setting: str) -> None:
        """Bind a stable setting identity under the lock's physical device."""
        super().__init__(coordinator, serial)
        self.setting = setting
        self._attr_unique_id = f"{serial}_lock_{setting}"

    @property
    def setting_value(self) -> bool | int | None:
        """Return only the coordinator's last reported value."""
        return self.lock_state.get("settings", {}).get(self.setting)

    @property
    def available(self) -> bool:
        """Expire device settings independently from cloud notification settings."""
        settings = self.lock_state.get("settings")
        return (super().available and isinstance(settings, dict) and self.setting_value is not None
                and lock_setting_is_current(settings, self.setting))

    async def async_set_setting(self, value: bool | int) -> None:
        """Publish confirmed facts; ambiguous failures and cancellation clear settings alone."""
        before = self.lock_state
        try:
            state = await self.coordinator.client.set_lock_setting(self.serial, self.setting, value)
        except (GatewayClientError, asyncio.CancelledError) as error:
            cancelled = isinstance(error, asyncio.CancelledError)

            # The gateway may still apply a cancelled change, so the old settings must not stay.
            # A lock that was removed meanwhile stays removed.
            if self.serial in self.coordinator.locks and (cancelled or error.code in (None, "outcome_unknown")):
                state = {**self.lock_state, "serial": self.serial}
                state.pop("settings", None)
                self.coordinator.async_set_lock(state)
            if cancelled:
                raise
            raise HomeAssistantError(str(error)) from error
        if self.serial in self.coordinator.locks:
            self.coordinator.async_set_lock(keep_newer_lock_facts(before, self.lock_state, state))
