"""Push-first state coordinator for Eufy Mega Security.

The gateway sends state changes over one long-lived SSE connection. This
coordinator applies those changes immediately and keeps a sixty-second poll as
recovery for a dropped stream or a gateway restart. It owns reconnect/backoff
and the first inventory fetch; entity code only reads the coordinator's
normalized camera dictionary and never makes a protocol request of its own.
Camera, station, lock, and standalone-sensor inventories are replaced independently
so a partial event cannot erase state owned by another device family.
Device rows are replaced on observation. Recovery polls use that ownership
boundary to preserve newer events and command confirmations received in flight.
"""

from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta
from collections.abc import Awaitable, Callable
from pathlib import Path
from typing import Any

from homeassistant.core import HomeAssistant
from homeassistant.components import persistent_notification
from homeassistant.exceptions import HomeAssistantError
from homeassistant.helpers import device_registry as dr
from homeassistant.helpers.update_coordinator import DataUpdateCoordinator, UpdateFailed

from .client import (
    GatewayClient, GatewayClientError, doubt_lock_facts, keep_latest_lock_facts, keep_newer_lock_facts, latest_lock_facts,
    settle_lock_facts,
)
from .camera_control_queue import CameraControlNotSentError, CameraControlQueue
from .const import DOMAIN
from .image_cache import CameraImageCache

_LOGGER = logging.getLogger(__name__)


class EufyGatewayCoordinator(
    DataUpdateCoordinator[dict[str, dict[str, dict[str, Any]]]]
):
    """Own normalized config-entry state and its single SSE listener.

    The coordinator is created once per config entry, performs the initial and
    recovery inventory polls, merges gateway events by device family, and
    notifies every entity from one shared state snapshot. Entities may issue
    explicit commands through its client but never own transport lifecycle.
    """

    def __init__(self, hass: HomeAssistant, client: GatewayClient) -> None:
        """Create the coordinator with the gateway client and recovery interval."""
        super().__init__(
            hass,
            logger=_LOGGER,
            name=DOMAIN,
            update_interval=timedelta(seconds=60),
            always_update=False,
        )
        self.client = client

        # Recordings whose NVR call the gateway has not confirmed it will keep.
        # While any is open, cameras give new views no mark, so none takes a call.
        self.recording_holds: set[object] = set()

        # Each NVR's chosen layout and cameras, owned and restored by its Layout
        # camera, which registers here so its action and selects change it.
        self.nvr_layouts: dict[str, dict[str, Any]] = {}
        self.nvr_layout_cameras: dict[str, Any] = {}
        self.image_cache = CameraImageCache(
            Path(hass.config.path(".storage", DOMAIN, "camera-images")),
            hass.async_add_executor_job,
        )
        self._event_task: asyncio.Task[None] | None = None

        # How many inventory events have named each lock. A poll compares these
        # to tell a gateway event from a command reply, which changes no count.
        self._lock_events: dict[str, int] = {}

        # Facts that a cancelled or uncertain request put in doubt, by lock, with the
        # last time known before it acted. They stay withheld until a strictly newer
        # reading, whichever way it arrives. The counts, kept for each
        # fact on its own, tell a running poll which doubts are new.
        self._lock_doubts: dict[str, dict[str, datetime | None]] = {}
        self._lock_doubt_counts: dict[str, dict[str, int]] = {}

        # When each lock's bolt and settings were last read, and what was published for
        # them. This outlasts the cached record, so a lock that is removed and comes back
        # cannot bring an older reading with it.
        self._lock_latest: dict[str, dict[str, tuple[datetime, dict[str, Any]]]] = {}

        # How many full lock inventories have replaced the cache. One that arrives
        # during a poll also settles which locks are absent.
        self._lock_inventories = 0
        self.camera_controls = CameraControlQueue(
            lambda operation: self.config_entry.async_create_background_task(
                self.hass, operation, "Eufy camera setting"
            ),
            self.async_set_camera,
            self._camera_control_failed,
            self.async_update_listeners,
        )

        # Each camera's Live audio choice, owned by its switch and read when a
        # stream URL is made. A camera registers to drop its cached stream.
        self.live_audio: dict[str, bool] = {}
        self._live_audio_locks: dict[str, asyncio.Lock] = {}
        self.live_audio_changed: dict[str, Callable[[], Awaitable[None]]] = {}

        # Each NVR's Multi-view doorbell choice, owned by its switch and read
        # when the multi-view's stream URL is made. The multi-view camera
        # registers to drop its cached stream.
        self.multiview_doorbell: dict[str, bool] = {}
        self._multiview_doorbell_locks: dict[str, asyncio.Lock] = {}
        self.multiview_doorbell_changed: dict[str, Callable[[], Awaitable[None]]] = {}

    async def async_set_multiview_doorbell(self, serial: str, enabled: bool) -> None:
        """Serialize one NVR's doorbell choice, as Live audio does.

        The multi-view refuses the change while Home Assistant records it, and
        a refused change leaves the restored choice untouched.
        """
        lock = self._multiview_doorbell_locks.setdefault(serial, asyncio.Lock())
        async with lock:
            changed = self.multiview_doorbell.get(serial, False) is not enabled
            callback = self.multiview_doorbell_changed.get(serial)
            if changed and callback is not None:
                await callback()
            self.multiview_doorbell[serial] = enabled

    async def async_set_live_audio(self, serial: str, enabled: bool) -> None:
        """Serialize local audio changes and publish only after the camera accepts one.

        The camera can refuse while a recorder is active or awaiting protection.
        A rejected change leaves the restored choice untouched. Locks belong to
        this coordinator and prevent overlapping changes from reordering state.
        """
        lock = self._live_audio_locks.setdefault(serial, asyncio.Lock())
        async with lock:
            changed = self.live_audio.get(serial, False) is not enabled
            callback = self.live_audio_changed.get(serial)
            if changed and callback is not None:
                await callback()
            self.live_audio[serial] = enabled

    def submit_camera_control(self, serial: str, action: str, enabled: bool) -> None:
        """Accept only the two approved switch operations without optimistic state."""
        camera = self.cameras.get(serial)
        if camera is None or action not in {"enabled", "motion"}:
            raise HomeAssistantError("Camera setting is unavailable")
        operation = (self.client.set_camera_enabled if action == "enabled"
                     else self.client.set_camera_motion_detection)
        binding = (camera.get("model"), camera.get("stationSerial"))
        capability = "enableControlSupported" if action == "enabled" else "motionDetectionControlSupported"

        async def execute() -> dict[str, Any]:
            current = self.cameras.get(serial)
            if (current is None or (current.get("model"), current.get("stationSerial")) != binding
                    or current.get(capability) is not True):
                raise CameraControlNotSentError("Camera control route changed before dispatch")
            return await operation(serial, enabled)

        try:
            self.camera_controls.submit(
                camera.get("stationSerial") or serial, serial, action, execute,
            )
        except RuntimeError as error:
            raise HomeAssistantError(str(error)) from error

    def _camera_control_failed(
        self, serial: str, action: str, reason: str, dispatched: bool,
    ) -> None:
        """Make background failure visible without exposing backend error contents."""
        label = "motion detection" if action == "motion" else "camera enablement"
        name = self.cameras.get(serial, {}).get("name") or "the camera"
        detail = ("The result is unknown. Check the camera's setting before retrying."
                  if dispatched else "The request was not sent.")
        _LOGGER.warning("Camera setting not confirmed: action=%s reason=%s", action, reason)
        if not self.hass.is_stopping:
            persistent_notification.async_create(
                self.hass, f"Eufy could not confirm {label} for {name}. {detail}",
                title="Eufy setting not confirmed",
                notification_id=f"eufy_camera_control_{serial}_{action}",
            )

    async def _async_update_data(self) -> dict[str, dict[str, dict[str, Any]]]:
        """Recover inventory without replacing updates received during the fetch.

        Event and confirmed-command rows are replaced rather than mutated.
        Their identity therefore marks a newer observation, including additions
        and removals, while unchanged rows can still recover from this poll.

        A lock command's reply is no inventory. If only a reply changed a lock, the
        poll still decides whether that lock is present and may be controlled.

        A full lock inventory that arrives during the poll is newer than the poll, so
        a lock that it leaves out stays absent, even if no copy of the cache had it.

        If a request ends in doubt during the poll, the poll may have read the lock
        before the request acted, so even a newer polled reading does not settle it.
        That goes only for what this request put in doubt. The poll may settle the rest.
        """
        before = {family: dict((self.data or {}).get(family, {}))
                  for family in ("cameras", "stations", "sensors", "locks")}
        lock_events, lock_inventories = dict(self._lock_events), self._lock_inventories
        lock_doubts = dict(self._lock_doubt_counts)

        # Polling is recovery only. Normal updates arrive through the long-lived
        # SSE connection started after the first successful refresh.
        try:
            cameras, stations, sensors, locks = await asyncio.gather(
                self.client.cameras(), self.client.stations(), self.client.sensors(), self.client.locks()
            )
        except GatewayClientError as error:
            raise UpdateFailed(str(error)) from error
        updated = {
            "cameras": {camera["serial"]: camera for camera in cameras},
            "stations": {station["serial"]: station for station in stations},
            "sensors": {sensor["serial"]: sensor for sensor in sensors},
            "locks": {lock["serial"]: lock for lock in locks},
        }
        for serial, polled in updated["locks"].items():
            self._outdate_reading(serial, lock_doubts.get(serial, {}), polled)
        for family, previous in before.items():
            current = (self.data or {}).get(family, {})
            for serial in previous.keys() | current.keys():
                if serial not in current:
                    updated[family].pop(serial, None)
                elif current[serial] is not previous.get(serial):
                    if family == "locks":

                        # Only an event says whether the lock exists and what it is called. Its readings go by their own times.
                        event = serial not in previous or self._lock_events.get(serial) != lock_events.get(serial)
                        polled = updated[family].get(serial)
                        if polled:
                            updated[family][serial] = keep_newer_lock_facts(previous.get(serial, {}), current[serial], polled,
                                                                            inventory=current[serial] if event else polled)
                        elif event:
                            updated[family][serial] = current[serial]
                    else:
                        updated[family][serial] = current[serial]
        if self._lock_inventories != lock_inventories:
            present = (self.data or {}).get("locks", {})
            updated["locks"] = {serial: lock for serial, lock in updated["locks"].items() if serial in present}
        updated["locks"] = {serial: self._settle_lock(lock) for serial, lock in updated["locks"].items()}
        self._sync_device_names(updated)
        return updated

    @property
    def cameras(self) -> dict[str, dict[str, Any]]:
        """Return the latest camera state indexed by serial."""
        return (self.data or {}).get("cameras", {})

    @property
    def stations(self) -> dict[str, dict[str, Any]]:
        """Return the latest HomeBase state indexed by serial."""
        return (self.data or {}).get("stations", {})

    @property
    def sensors(self) -> dict[str, dict[str, Any]]:
        """Return the latest standalone sensor state indexed by serial."""
        return (self.data or {}).get("sensors", {})

    @property
    def locks(self) -> dict[str, dict[str, Any]]:
        """Return cached opt-in lock facts without querying the lock."""
        return (self.data or {}).get("locks", {})

    def async_set_lock(self, lock: dict[str, Any]) -> None:
        """Publish normalized lock facts and separate event context, preserving other families."""
        updated = {"cameras": dict(self.cameras), "stations": dict(self.stations),
                   "sensors": dict(self.sensors), "locks": dict(self.locks)}
        updated["locks"][lock["serial"]] = self._settle_lock(lock)
        self._sync_device_names(updated)
        self.async_set_updated_data(updated)

    def _settle_lock(self, lock: dict[str, Any]) -> dict[str, Any]:
        """Make one record fit to publish, whichever way it arrived.

        Readings older than the last ones published are replaced by those. Facts that an
        earlier request put in doubt are withheld, unless this record has a newer reading.
        """
        serial = lock["serial"]
        latest = self._lock_latest.get(serial, {})
        lock = keep_latest_lock_facts(lock, latest)
        if serial in self._lock_doubts:
            lock, left = settle_lock_facts(lock, self._lock_doubts[serial])
            if left:
                self._lock_doubts[serial] = left
            else:
                del self._lock_doubts[serial]
        self._lock_latest[serial] = latest_lock_facts(lock, latest)
        return lock

    def _outdate_reading(self, serial: str, earlier: dict[str, int], reading: dict[str, Any]) -> None:
        """Keep an answer from settling doubts that arose while it was on its way.

        ``earlier`` counts the doubts when the question left. The answer may have been
        read before the later request acted, so it proves nothing about those facts.
        """
        if serial in self._lock_doubts:
            doubt = self._lock_doubts[serial]
            fresh = tuple(fact for fact in doubt if self._lock_doubt_counts[serial][fact] != earlier.get(fact))
            self._lock_doubts[serial] = doubt_lock_facts(doubt, fresh, reading)

    def lock_doubt_counts(self, serial: str) -> dict[str, int]:
        """Count the doubts so far, to compare when the reply to a request arrives."""
        return self._lock_doubt_counts.get(serial, {})

    def async_confirm_lock(self, serial: str, before: dict[str, Any], doubts: dict[str, int], reply: dict[str, Any]) -> None:
        """Publish a confirmed reply, given the cached record and doubt counts when its request left."""
        self._outdate_reading(serial, doubts, reply)
        if serial in self.locks:
            self.async_set_lock(keep_newer_lock_facts(before, self.locks[serial], reply))

    def async_doubt_lock(self, serial: str, before: dict[str, Any], *facts: str) -> None:
        """Withhold facts that a cancelled or uncertain request may have changed.

        ``before`` is the cached record when the request left. A lock that was removed
        meanwhile stays removed, but its old reading must not come back with it later.
        """
        self._lock_doubts[serial] = doubt_lock_facts(self._lock_doubts.get(serial, {}), facts, before, self.locks.get(serial, {}),
                                                    latest=self._lock_latest.get(serial))
        counts = self._lock_doubt_counts.get(serial, {})
        self._lock_doubt_counts[serial] = {**counts, **{fact: counts.get(fact, 0) + 1 for fact in facts}}
        if serial in self.locks:
            self.async_set_lock({**self.locks[serial], "serial": serial})

    def async_set_station(self, station: dict[str, Any]) -> None:
        """Merge confirmed station state and refresh owned HA device metadata."""
        serial = station.get("serial")
        if not isinstance(serial, str):
            return
        updated = {
            "cameras": dict(self.cameras),
            "stations": dict(self.stations),
            "sensors": dict(self.sensors),
            "locks": dict(self.locks),
        }
        updated["stations"][serial] = station
        self._sync_device_names(updated)
        self.async_set_updated_data(updated)

    def async_set_camera(self, camera: dict[str, Any]) -> None:
        """Merge confirmed camera state and refresh owned HA device metadata."""
        serial = camera.get("serial")
        if not isinstance(serial, str):
            return
        updated = {
            "cameras": dict(self.cameras),
            "stations": dict(self.stations),
            "sensors": dict(self.sensors),
            "locks": dict(self.locks),
        }
        updated["cameras"][serial] = camera
        self._sync_device_names(updated)
        self.async_set_updated_data(updated)

    def start_event_listener(self) -> None:
        """Start one reconnecting SSE task after the first poll succeeds."""
        if self._event_task is None:
            self._event_task = self.config_entry.async_create_background_task(
                self.hass, self._listen_forever(), "Eufy gateway events"
            )

    async def async_shutdown(self) -> None:
        """Cancel the SSE task so unloading never leaves a background request."""
        await self.camera_controls.close()
        if self._event_task is not None:
            self._event_task.cancel()
            await asyncio.gather(self._event_task, return_exceptions=True)
            self._event_task = None

    async def _listen_forever(self) -> None:
        """Reconnect with capped exponential backoff until Home Assistant cancels us."""
        delay = 1
        while True:
            try:
                async for event in self.client.events():
                    delay = 1
                    self._apply_event(event)
                raise GatewayClientError("Gateway event stream ended")
            except asyncio.CancelledError:
                raise
            except GatewayClientError as error:
                self.logger.debug("Gateway event stream reconnecting: %s", error)
                await asyncio.sleep(delay)
                delay = min(delay * 2, 60)
            else:
                delay = 1

    def _apply_event(self, event: dict[str, Any]) -> None:
        """Merge full inventories or individual devices without losing siblings."""
        cameras = event.get("cameras")
        if isinstance(cameras, list):
            normalized = {
                camera["serial"]: camera
                for camera in cameras
                if isinstance(camera, dict) and isinstance(camera.get("serial"), str)
            }
            updated = {
                "cameras": normalized,
                "stations": dict(self.stations),
                "sensors": dict(self.sensors),
                "locks": dict(self.locks),
            }
            self._sync_device_names(updated)
            self.async_set_updated_data(updated)

        stations = event.get("stations")
        if isinstance(stations, list):
            normalized = {
                station["serial"]: station
                for station in stations
                if isinstance(station, dict) and isinstance(station.get("serial"), str)
            }
            updated = {
                "cameras": dict(self.cameras),
                "stations": normalized,
                "sensors": dict(self.sensors),
                "locks": dict(self.locks),
            }
            self._sync_device_names(updated)
            self.async_set_updated_data(updated)

        camera = event.get("camera")
        if isinstance(camera, dict) and isinstance(camera.get("serial"), str):
            self.async_set_camera(camera)

        station = event.get("station")
        if isinstance(station, dict) and isinstance(station.get("serial"), str):
            self.async_set_station(station)

        sensors = event.get("sensors")
        if isinstance(sensors, list):
            normalized = {
                sensor["serial"]: sensor
                for sensor in sensors
                if isinstance(sensor, dict) and isinstance(sensor.get("serial"), str)
            }
            updated = {
                "cameras": dict(self.cameras),
                "stations": dict(self.stations),
                "sensors": normalized,
                "locks": dict(self.locks),
            }
            self._sync_device_names(updated)
            self.async_set_updated_data(updated)

        sensor = event.get("sensor")
        if isinstance(sensor, dict) and isinstance(sensor.get("serial"), str):
            updated = {
                "cameras": dict(self.cameras),
                "stations": dict(self.stations),
                "sensors": dict(self.sensors),
                "locks": dict(self.locks),
            }
            updated["sensors"][sensor["serial"]] = sensor
            self._sync_device_names(updated)
            self.async_set_updated_data(updated)

        locks = event.get("locks")
        if isinstance(locks, list):
            updated = {"cameras": dict(self.cameras), "stations": dict(self.stations),
                       "sensors": dict(self.sensors), "locks": {}}
            self._lock_inventories += 1
            for lock in locks:
                try:
                    normalized = self.client._lock_state(lock)
                except GatewayClientError:
                    continue
                updated["locks"][normalized["serial"]] = self._settle_lock(normalized)
                self._lock_events[normalized["serial"]] = self._lock_events.get(normalized["serial"], 0) + 1
            self._sync_device_names(updated)
            self.async_set_updated_data(updated)

        lock = event.get("lock")
        if isinstance(lock, dict):
            try:
                normalized = self.client._lock_state(lock)
            except GatewayClientError:
                return
            self._lock_events[normalized["serial"]] = self._lock_events.get(normalized["serial"], 0) + 1
            self.async_set_lock(normalized)

    def _sync_device_names(
        self, data: dict[str, dict[str, dict[str, Any]]]
    ) -> None:
        """Refresh owned metadata and attach children only to reported HomeBases."""
        stations = data.get("stations", {})
        for family in ("cameras", "stations", "sensors", "locks"):
            for serial, device in data.get(family, {}).items():
                parent = device.get("stationSerial")
                self._sync_device_name(
                    serial, device.get("name"), firmware=device.get("firmware"),
                    parent_serial=parent if family != "stations" and isinstance(parent, str) and parent in stations else None,
                )

    def _sync_device_name(
        self, serial: str, name: object, *, firmware: object = None, parent_serial: object = None
    ) -> None:
        """Update reported metadata only on a device owned by this config entry.

        Missing metadata never clears an existing version or parent. Parent lookup
        uses the same config entry as the child and never creates a device.
        """
        updates = {}
        if isinstance(name, str) and name.strip():
            updates["name"] = name
        if isinstance(firmware, str) and len(firmware) <= 100 and firmware.strip():
            updates["sw_version"] = firmware.strip()
        registry = dr.async_get(self.hass)

        def lookup(identifier: str) -> Any:
            """Resolve only registry devices belonging to this integration entry."""
            scoped_lookup = getattr(registry, "async_get_device_by_identifier", None)
            if scoped_lookup is not None:
                return scoped_lookup((DOMAIN, identifier), self.config_entry.entry_id)
            device = registry.async_get_device(identifiers={(DOMAIN, identifier)})
            if device is not None:
                owner = getattr(device, "config_entry_id", None)
                owned = owner == self.config_entry.entry_id if owner is not None else self.config_entry.entry_id in device.config_entries
                if owned:
                    return device
            return None

        device = lookup(serial)
        if device is not None and isinstance(parent_serial, str) and 0 < len(parent_serial) <= 128 and parent_serial != serial:
            parent = lookup(parent_serial)
            if parent is not None and parent.id != device.id and getattr(parent, "via_device_id", None) is None:
                updates["via_device_id"] = parent.id
        if device is not None:
            updates = {key: value for key, value in updates.items() if getattr(device, key, None) != value}
            if updates:
                registry.async_update_device(device.id, **updates)
