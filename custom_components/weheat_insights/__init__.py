"""Weheat Insights: local analysis of data from the core Weheat integration.

This is an unofficial community project and is not affiliated with Weheat.
"""

from __future__ import annotations

from dataclasses import dataclass

from homeassistant.components.recorder import get_instance
from homeassistant.config_entries import ConfigEntry
from homeassistant.const import Platform
from homeassistant.core import CALLBACK_TYPE, Event, HomeAssistant, callback
from homeassistant.exceptions import ConfigEntryNotReady
from homeassistant.helpers import config_validation as cv, entity_registry as er
from homeassistant.helpers.event import async_track_state_change_event
from homeassistant.helpers.typing import ConfigType
from homeassistant.util import dt as dt_util

from .config_flow import (
    async_control_curve,
    parse_control_curve,
    resolve_entity_id,
    with_control_curve,
)
from .const import (
    CONF_HEAT_PUMP_ID,
    CONF_INDOOR_ENTITY,
    CONF_OUTDOOR_ENTITY,
    CONTROL_DOMAIN,
    DOMAIN,
    WEHEAT_DOMAIN,
)
from .coordinator import WeheatInsightsCoordinator
from .discovery import (
    ControlKey,
    WeheatHeatPump,
    WeheatKey,
    async_get_heat_pump,
    async_map_control_entities,
    async_map_heat_pump_entities,
)
from .frontend import async_register_frontend
from .house import HouseCoordinator
from .operating_tracker import OperatingTracker
from .websocket_api import async_register as async_register_websocket

PLATFORMS: list[Platform] = [Platform.SENSOR]

CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)


@dataclass(slots=True)
class WeheatInsightsData:
    """Resolved configuration for one analysed heat pump."""

    pump: WeheatHeatPump
    entities: dict[WeheatKey, str]
    outdoor_entity_id: str | None
    indoor_entity_id: str | None
    coordinator: WeheatInsightsCoordinator | None = None
    house: HouseCoordinator | None = None
    operating: OperatingTracker | None = None


type WeheatInsightsConfigEntry = ConfigEntry[WeheatInsightsData]


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Register the dashboard strategy and its WebSocket API."""
    await async_register_frontend(hass)
    async_register_websocket(hass)
    return True


async def async_setup_entry(
    hass: HomeAssistant, entry: WeheatInsightsConfigEntry
) -> bool:
    """Set up Weheat Insights from a config entry."""
    uuid: str = entry.data[CONF_HEAT_PUMP_ID]
    pump = async_get_heat_pump(hass, uuid)
    if pump is None:
        raise ConfigEntryNotReady(
            translation_domain=DOMAIN,
            translation_key="heat_pump_not_found",
            translation_placeholders={"uuid": uuid},
        )

    # Store the curve weheat_control reads from Weheat before the settings
    # are read, so a change made in the app counts as a curve change.
    _async_store_control_curve(hass, entry, async_control_curve(hass))

    entry.runtime_data = WeheatInsightsData(
        pump=pump,
        entities=async_map_heat_pump_entities(hass, pump),
        outdoor_entity_id=resolve_entity_id(
            hass, entry.options.get(CONF_OUTDOOR_ENTITY)
        ),
        indoor_entity_id=resolve_entity_id(hass, entry.options.get(CONF_INDOOR_ENTITY)),
    )

    coordinator = WeheatInsightsCoordinator(hass, entry)
    entry.runtime_data.coordinator = coordinator
    await coordinator.async_config_entry_first_refresh()
    house = HouseCoordinator(hass, entry)
    entry.runtime_data.house = house
    await house.async_config_entry_first_refresh()
    if state_entity := entry.runtime_data.entities.get(WeheatKey.STATE):
        tracker = OperatingTracker(hass, entry.entry_id, state_entity)
        await tracker.async_start()
        entry.runtime_data.operating = tracker

    entry.async_on_unload(_async_watch_weheat_entities(hass, entry, uuid))
    if curve_entity := async_map_control_entities(hass).get(ControlKey.HEATING_CURVE):
        entry.async_on_unload(_async_follow_control_curve(hass, entry, curve_entity))
    # 0.8.0 published the hot-water tank target as an external statistic;
    # the chart now uses the tank sensor's own statistics.
    get_instance(hass).async_clear_statistics(
        [f"{DOMAIN}:dhw_target_{uuid.replace('-', '_').lower()}"]
    )

    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    return True


async def async_unload_entry(
    hass: HomeAssistant, entry: WeheatInsightsConfigEntry
) -> bool:
    """Unload a config entry."""
    unloaded = await hass.config_entries.async_unload_platforms(entry, PLATFORMS)
    if unloaded and entry.runtime_data.operating is not None:
        await entry.runtime_data.operating.async_stop()
    return unloaded


def _async_watch_weheat_entities(
    hass: HomeAssistant, entry: WeheatInsightsConfigEntry, uuid: str
) -> CALLBACK_TYPE:
    """Reload when the pump's Weheat entities appear, vanish or get renamed."""
    registry = er.async_get(hass)
    prefix = f"{uuid}_"

    @callback
    def _is_relevant(event_data: er.EventEntityRegistryUpdatedData) -> bool:
        if event_data["action"] == "update" and not (
            {"entity_id", "disabled_by"} & event_data.get("changes", {}).keys()
        ):
            # Only renames and (en/dis)abling matter for the mapping.
            return False
        entity_id = event_data["entity_id"]
        if event_data["action"] == "remove":
            # Removed entries are gone from the registry; check our own mapping.
            return entity_id in entry.runtime_data.entities.values()
        reg_entry = registry.async_get(entity_id)
        if reg_entry is None:
            return False
        if reg_entry.platform == CONTROL_DOMAIN:
            # The weheat_control plan appeared: add the plan target sensor;
            # its heating curve appeared: read the curve from it.
            return event_data["action"] == "create" and reg_entry.unique_id.endswith(
                (f"_{ControlKey.DHW_PLAN.value}", f"_{ControlKey.HEATING_CURVE.value}")
            )
        return reg_entry.platform == WEHEAT_DOMAIN and reg_entry.unique_id.startswith(
            prefix
        )

    @callback
    def _handle(event: Event[er.EventEntityRegistryUpdatedData]) -> None:
        hass.config_entries.async_schedule_reload(entry.entry_id)

    return hass.bus.async_listen(
        er.EVENT_ENTITY_REGISTRY_UPDATED, _handle, event_filter=_is_relevant
    )


@callback
def _async_store_control_curve(
    hass: HomeAssistant,
    entry: WeheatInsightsConfigEntry,
    curve: dict[str, float] | None,
) -> bool:
    """Store a curve read from weheat_control; True when the options changed."""
    if curve is None:
        return False
    old = dict(entry.options)
    new = with_control_curve(old, curve, dt_util.now().date().isoformat())
    if new == old:
        return False
    hass.config_entries.async_update_entry(entry, options=new)
    return True


def _async_follow_control_curve(
    hass: HomeAssistant, entry: WeheatInsightsConfigEntry, entity_id: str
) -> CALLBACK_TYPE:
    """Reload with the new curve when it is changed in the Weheat app."""

    @callback
    def _handle(event: Event) -> None:
        curve = parse_control_curve(event.data["new_state"])
        if _async_store_control_curve(hass, entry, curve):
            hass.config_entries.async_schedule_reload(entry.entry_id)

    return async_track_state_change_event(hass, entity_id, _handle)
