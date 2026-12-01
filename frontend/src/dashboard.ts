/**
 * Turns the integration's resolved entities into a Lovelace dashboard.
 *
 * Pure functions only: no Home Assistant calls here, so the output is easy
 * to reason about. Missing entities are skipped instead of producing
 * "entity not found" cards, because the core Weheat integration only
 * creates sensors that the heat pump actually reports.
 */
import { DHW_CARD_TAG } from "./dhw-card";
import type { Localize } from "./localize";
import { PERFORMANCE_CARD_TAG } from "./performance-card";
import { OPERATING_CARD_TAG, OPERATING_STATES } from "./operating-card";
import { SCATTER_CARD_TAG } from "./scatter-card";
import type {
  HeatPumpConfig,
  LovelaceCardConfig,
  LovelaceConfig,
  LovelaceSectionConfig,
  LovelaceViewConfig,
} from "./types";

type Entity = { entity: string; name?: string };

const present = <T>(items: (T | null | undefined | false)[]): T[] =>
  items.filter((item): item is T => Boolean(item));

function heading(text: string, icon?: string): LovelaceCardConfig {
  return { type: "heading", heading: text, heading_style: "title", ...(icon ? { icon } : {}) };
}

function tile(entity: string | null | undefined, name: string): LovelaceCardConfig | null {
  return entity ? { type: "tile", entity, name } : null;
}

/**
 * Show a card only while the heat pump is (or is not) in one of `states`.
 * Without a state entity the card is always shown when `show` is false
 * (it is a heating-only card) and never when true (a hot-water-only card).
 */
function duringStates(
  card: LovelaceCardConfig | null,
  stateEntity: string | undefined,
  states: string[],
  show: boolean,
): LovelaceCardConfig | null {
  if (!card) return null;
  if (!stateEntity) return show ? null : card;
  return {
    ...card,
    visibility: [{ condition: "state", entity: stateEntity, [show ? "state" : "state_not"]: states }],
  };
}

/** Two tiles side by side; when only one exists it takes the full row. */
function pair(a: LovelaceCardConfig | null, b: LovelaceCardConfig | null): (LovelaceCardConfig | null)[] {
  if (a && b) return [a, b];
  const only = a ?? b;
  return only ? [{ ...only, grid_options: { columns: "full" } }] : [];
}

/** Show a card only while its entity has a value. */
function whenAvailable(card: LovelaceCardConfig | null): LovelaceCardConfig | null {
  if (!card) return null;
  const entityId = card.entity as string;
  return {
    type: "conditional",
    conditions: [
      { condition: "state", entity: entityId, state_not: "unavailable" },
      { condition: "state", entity: entityId, state_not: "unknown" },
    ],
    card,
  };
}

function entity(entityId: string | null | undefined, name: string): Entity | null {
  return entityId ? { entity: entityId, name } : null;
}

function historyGraph(title: string, entities: Entity[], hours: number): LovelaceCardConfig | null {
  return entities.length
    ? { type: "history-graph", title, hours_to_show: hours, entities, grid_options: { columns: "full" } }
    : null;
}

function statisticsGraph(title: string, entities: Entity[], days: number): LovelaceCardConfig | null {
  return entities.length
    ? {
        type: "statistics-graph",
        title,
        entities,
        days_to_show: days,
        period: "hour",
        stat_types: ["mean"],
        chart_type: "line",
        grid_options: { columns: "full" },
      }
    : null;
}

function section(
  cards: (LovelaceCardConfig | null)[],
  columnSpan?: number,
  noHeading = false,
): LovelaceSectionConfig | null {
  const real = present(cards);
  // A section with only its heading is noise.
  if (real.length <= (noHeading ? 0 : 1)) return null;
  return { type: "grid", cards: real, ...(columnSpan ? { column_span: columnSpan } : {}) };
}

/** The "Weheat Insights" explanation at the bottom of a tab, two columns wide. */
function aboutSection(
  t: Localize,
  key: "definitions" | "house_definitions" | "curve_definitions" | "op_definitions" | "dhw_definitions",
  extra = "",
) {
  return section(
    [heading(t("title"), "mdi:information-outline"), {
      type: "markdown",
      content: `${t(key)}${extra}\n\n_${t("disclaimer")}_`,
      // A card fills one column of a section by default, also in a wide one.
      grid_options: { columns: "full" },
    }],
    2,
  );
}

/** Bars of the daily (or monthly) change of energy counters or degree days. */
function changeBars(
  title: string,
  entities: Entity[],
  period: "day" | "month",
  days: number,
  columns: number | "full" = "full",
): LovelaceCardConfig | null {
  return entities.length
    ? {
        type: "statistics-graph",
        title,
        entities,
        period,
        days_to_show: days,
        stat_types: ["change"],
        chart_type: "bar",
        grid_options: { columns },
      }
    : null;
}

/** Heat pump states that heat the tank instead of the house. */
const DHW_STATES = ["dhw", "legionella_prevention"];

/**
 * COP gauge, shown only while the pump runs: in standby the core sensor
 * reports 0, which a red gauge would present as bad performance. During a
 * hot-water run it is labelled as such: the COP is lower at tank
 * temperatures and not comparable with heating.
 */
function copGauges(
  cop: string | undefined,
  state: string | undefined,
  t: Localize,
): (LovelaceCardConfig | null)[] {
  if (!cop) return [];
  const gauge = (name: string) => ({
    type: "gauge",
    entity: cop,
    name,
    min: 0,
    max: 7,
    needle: true,
    severity: { red: 0, yellow: 3, green: 4 },
  });
  if (!state) return [gauge(t("cop"))];
  const when = (states: string[], name: string) => ({
    type: "conditional",
    conditions: [{ condition: "state", entity: state, state: states }],
    card: gauge(name),
  });
  return [when(["heating"], t("cop")), when(DHW_STATES, t("cop_dhw"))];
}

/** The room temperature: the user's chosen sensor wins over the thermostat's. */
function roomEntity(pump: HeatPumpConfig): string | undefined {
  return pump.indoor_entity_id ?? pump.weheat.thermostat_room_temperature;
}

export function pumpView(pump: HeatPumpConfig, t: Localize, index: number): LovelaceViewConfig {
  const w = pump.weheat;
  const state = w.heat_pump_state;
  const room = roomEntity(pump);
  const outdoor = pump.outdoor_entity_id ?? w.outside_temperature;
  // Supply is the water going into the heating system (CH inlet sensor). The
  // pump's own outlet is shown apart: it differs during hot-water runs and
  // with a buffer or mixing in between.
  const supply = pump.supply_entity_id ?? w.water_outlet_temperature;
  const pumpOutlet = supply === w.water_outlet_temperature ? null : w.water_outlet_temperature;

  // Water and air on separate charts: on one shared axis (0–70 °C) the
  // room temperature becomes a flat line and supply/return hide each other.
  const waterTemperatures = present([
    entity(supply, t("supply")),
    entity(pumpOutlet, t("pump_outlet")),
    entity(w.water_inlet_temperature, t("return")),
    entity(w.thermostat_water_setpoint, t("supply_setpoint")),
  ]);
  const airTemperatures = present([
    entity(outdoor, t("outdoor")),
    entity(room, t("room")),
  ]);
  const power = present([
    entity(w.power_input, t("power_input")),
    entity(w.power_output, t("power_output")),
  ]);
  const deltaT = present([entity(pump.insights.delta_t, t("delta_t"))]);

  // Tiles in pairs that belong together, two per row; a pair missing one
  // tile gets the full row so the next pair stays aligned. Cards hidden by a
  // condition take no space, so a row swapped out during hot water keeps the
  // grid intact.
  const houseSupply = pumpOutlet ? supply : null;
  const notDhw = (card: LovelaceCardConfig | null) => duringStates(card, state, DHW_STATES, false);
  const onlyDhw = (card: LovelaceCardConfig | null) => duringStates(card, state, DHW_STATES, true);
  const live = section([
    heading(t("live"), "mdi:heat-pump"),
    ...pair(tile(w.heat_pump_state, t("state")), tile(w.compressor_percentage, t("compressor_short"))),
    ...copGauges(w.cop, state, t),
    ...pair(tile(room, t("room")), tile(outdoor, t("outdoor"))),
    // During a hot-water run the water goes through the tank coil: the house
    // supply sensor reads a stale loop and the supply setpoint does not
    // apply. The tank and its target take their place.
    ...pair(notDhw(tile(houseSupply, t("supply"))), notDhw(tile(w.thermostat_water_setpoint, t("supply_setpoint")))),
    ...pair(
      onlyDhw(tile(w.dhw_top_temperature, t("dhw_top"))),
      onlyDhw(tile(pump.control?.dhw_target_readback, t("dhw_pump_target"))),
    ),
    ...pair(
      tile(w.water_outlet_temperature, t(houseSupply ? "pump_outlet" : "supply")),
      tile(w.water_inlet_temperature, t("return")),
    ),
    ...pair(tile(w.power_input, t("power_input_short")), tile(w.power_output, t("power_output_short"))),
    tile(pump.insights.delta_t, t("delta_t_short")),
    // Only with a thermostat that reports a room target; without one the
    // sensor stays unavailable.
    whenAvailable(tile(w.thermostat_room_temperature_setpoint, t("room_setpoint"))),
  ]);

  const day = section([
    heading(t("last_24h"), "mdi:clock-outline"),
    historyGraph(t("water_temperatures"), waterTemperatures, 24),
    historyGraph(t("air_temperatures"), airTemperatures, 24),
    historyGraph(t("power"), power, 24),
    historyGraph(t("delta_t"), deltaT, 24),
  ]);

  // Seven days of raw history is heavy; hourly long-term statistics are not.
  // Temperatures only: hourly means of power, ΔT or COP mix running and idle
  // minutes of a cycling pump into spikes that mean little. Energy per day
  // is on the performance tab.
  const week = section([
    heading(t("last_7d"), "mdi:calendar-week"),
    statisticsGraph(t("water_temperatures"), waterTemperatures, 7),
    statisticsGraph(t("air_temperatures"), airTemperatures, 7),
  ]);

  return {
    title: pump.name,
    path: index === 0 ? "heat-pump" : `heat-pump-${index + 1}`,
    icon: "mdi:heat-pump-outline",
    type: "sections",
    max_columns: 3,
    sections: present([live, day, week]),
  };
}

export function performanceView(pump: HeatPumpConfig, t: Localize, index: number): LovelaceViewConfig {
  const w = pump.weheat;
  const i = pump.insights;

  const headline = section([
    heading(t("scop_heading"), "mdi:chart-bar"),
    tile(i.scop_heat_pump_season, t("heat_pump")),
    tile(i.scop_season, t("total")),
    tile(i.scop_heating_season, t("heating")),
    tile(i.scop_dhw_season, t("dhw")),
    tile(i.defrost_cop_impact_season, t("defrost_loss")),
    heading(t("cop_month"), "mdi:calendar-month"),
    tile(i.cop_heat_pump_month, t("heat_pump")),
    tile(i.cop_month, t("total")),
    heading(t("cop_today"), "mdi:calendar-today"),
    tile(i.cop_heat_pump_today, t("heat_pump")),
    tile(i.cop_today, t("total")),
  ]);

  // The card has its own title, so no heading above it.
  const history = section([{ type: `custom:${PERFORMANCE_CARD_TAG}`, entry_id: pump.entry_id }], 2, true);

  const energy = section(
    [
      heading(t("energy_per_day"), "mdi:lightning-bolt"),
      changeBars(
        `${t("energy_per_day")} · ${t("electricity")}`,
        present([
          entity(w.electricity_used_heating, t("heating")),
          entity(w.electricity_used_dhw, t("dhw")),
          entity(w.electricity_used_defrost, t("defrost")),
          entity(w.electricity_used_standby, t("standby")),
        ]),
        "day",
        30,
      ),
      changeBars(
        `${t("energy_per_day")} · ${t("heat")}`,
        present([
          entity(w.energy_output_heating, t("heating")),
          entity(w.energy_output_dhw, t("dhw")),
          entity(w.energy_output_defrost, t("defrost")),
        ]),
        "day",
        30,
      ),
    ],
    2,
  );

  const about = aboutSection(t, "definitions");

  return {
    title: `${pump.name} · ${t("performance")}`,
    path: index === 0 ? "performance" : `performance-${index + 1}`,
    icon: "mdi:chart-bar",
    type: "sections",
    max_columns: 4,
    sections: present([headline, history, energy, about]),
  };
}

export function houseView(pump: HeatPumpConfig, t: Localize, index: number): LovelaceViewConfig {
  const i = pump.insights;

  const house = section([
    heading(t("house"), "mdi:home-thermometer"),
    tile(i.heat_loss_coefficient, t("heat_loss_short")),
    tile(i.heat_loss_design_load, t("heat_loss_design")),
    tile(i.balance_point, t("balance_point")),
    tile(i.cool_down_time_constant, t("cool_down_tau")),
    tile(i.cool_down_rate, t("cool_down_rate")),
    tile(i.thermal_mass, t("thermal_mass")),
  ]);
  const houseCharts = section(
    [{ type: `custom:${SCATTER_CARD_TAG}`, entry_id: pump.entry_id, mode: "heat_loss" }],
    2,
    true,
  );
  const explanation = aboutSection(t, "house_definitions");

  const degreeDays = pump.degree_days_statistic_id
    ? { entity: pump.degree_days_statistic_id, name: t("degree_days") }
    : null;
  const weather = section([
    heading(t("heat_per_degree_day"), "mdi:home-thermometer-outline"),
    tile(i.heat_per_degree_day_season, t("this_season")),
    tile(i.heat_per_degree_day_last_year, t("last_year_to_date")),
    tile(i.heat_per_degree_day_last_season, t("whole_last_season")),
    heading(t("degree_days"), "mdi:thermometer-lines"),
    tile(i.degree_days_month, t("this_month")),
    tile(i.degree_days_season, t("this_season")),
  ]);
  // Side by side in a wide section, so both columns end at about the same height.
  const degreeDayCharts = section(
    [
      degreeDays ? changeBars(t("degree_days_per_month"), [degreeDays], "month", 400, 12) : null,
      degreeDays ? changeBars(t("degree_days_per_day"), [degreeDays], "day", 30, 12) : null,
    ],
    2,
    true,
  );

  return {
    title: `${pump.name} · ${t("house")}`,
    path: index === 0 ? "house" : `house-${index + 1}`,
    icon: "mdi:home-thermometer-outline",
    type: "sections",
    max_columns: 4,
    sections: present([house, houseCharts, weather, degreeDayCharts, explanation]),
  };
}

const CURVE_POINTS: [number, string][] = [
  [-20, "curve_advice_minus_20"],
  [9, "curve_advice_9"],
  [15, "curve_advice_15"],
  [20, "curve_advice_20"],
  [25, "curve_advice_25"],
];

/** Text safe inside a single-quoted Jinja string. */
const jinja = (text: string) => text.replace(/\\/g, "\\\\").replace(/'/g, "\\'");

/** Keep a table label or header on one line (non-breaking spaces and hyphens). */
const noWrap = (text: string) => text.replace(/ /g, "\u00a0").replace(/-/g, "\u2011");

/** Jinja expression printing a number in the language's notation, '–' if none. */
function jinjaNum(expr: string, sep: string, digits = 1): string {
  return `{{ (('%.${digits}f' | format(${expr})) | replace('.', '${sep}')) if (${expr}) is not none else '–' }}`;
}


/** Markdown table with a Jinja template, so it updates without a custom card. */
export function curveTable(pump: HeatPumpConfig, t: Localize): string | null {
  const rows = CURVE_POINTS.filter(([, key]) => pump.insights[key]);
  if (!rows.length) return null;
  const first = pump.insights[rows[0][1]]!;
  const sep = t("decimal_separator");
  // One decimal in the language's notation (37,3 in Dutch); '–' when unknown.
  const num = (expr: string) => jinjaNum(expr, sep);
  const flagged = (e: string) =>
    `state_attr('${e}', 'extrapolated') and not state_attr('${e}', 'no_heat_needed')`;
  const ids = JSON.stringify(rows.map(([, key]) => pump.insights[key]));
  const lines = [
    `{% set reason = state_attr('${first}', 'no_advice_reason') %}`,
    // The "Current" column appears once the user entered their current curve.
    `{% set cur = ${ids} | map('state_attr', 'current') | reject('none') | list | count > 0 %}`,
    `**${t("curve_target")}:** ${num(`state_attr('${first}', 'target_room_temperature')`)} °C` +
      ` · ${t("curve_measured")}: ${num(`state_attr('${first}', 'measured_indoor_temperature')`)} °C`,
    "",
    `**${t("curve_emitters")}:** {{ {'radiators': '${jinja(t("emitter_radiators"))}', 'underfloor': '${jinja(t("emitter_underfloor"))}', 'mixed': '${jinja(t("emitter_mixed"))}'}.get(state_attr('${first}', 'emitter_type'), '–') }}`,
    "",
    `{% if reason %}${t("curve_no_advice")} {{ {'no_heat_loss': '${jinja(t("reason_no_heat_loss"))}', 'too_few_steady_hours': '${jinja(t("reason_too_few_steady_hours"))}'}.get(reason, reason) }}{% endif %}`,
    "",
    `| ${noWrap(`${t("curve_outdoor")} (°C)`)} | {% if cur %}${noWrap(`${t("curve_current")} (°C)`)} | {% endif %}${noWrap(`${t("curve_advice")} (°C)`)} | ${noWrap(`${t("curve_range")} (°C)`)} |`,
    "|---:|{% if cur %}---:|{% endif %}---:|:---|",
    ...rows.map(([outdoor, key]) => {
      const e = pump.insights[key]!;
      const value = `states('${e}') | float(none)`;
      return (
        // The asterisk marks advice that is based on extrapolation.
        `| ${outdoor} | ` +
        `{% if cur %}${num(`state_attr('${e}', 'current')`)} | {% endif %}` +
        `{% if (${value}) is not none %}**${num(value)}**{% if ${flagged(e)} %}\\*{% endif %}{% else %}–{% endif %} | ` +
        `{% if state_attr('${e}', 'no_heat_needed') %}${t("curve_no_heat")}{% elif state_attr('${e}', 'range_low') is not none %}` +
        `${num(`state_attr('${e}', 'range_low')`)}–${num(`state_attr('${e}', 'range_high')`)}{% endif %} |`
      );
    }),
    "",
    // Footnote only when a point that needs heat is extrapolated.
    `{% if ${ids} | select('is_state_attr', 'extrapolated', true) | reject('is_state_attr', 'no_heat_needed', true) | list | count > 0 %}` +
      `\\* ${t("curve_extrapolated_note")}{% endif %}`,
    "",
    `{% if not cur %}_${t("curve_enter_current")}_{% endif %}`,
  ];
  return lines.join("\n");
}

export function curveView(pump: HeatPumpConfig, t: Localize, index: number): LovelaceViewConfig {
  const i = pump.insights;
  const table = curveTable(pump, t);
  const advice = section(
    [heading(t("curve_advice"), "mdi:chart-bell-curve-cumulative"),
      table ? { type: "markdown", content: table, grid_options: { columns: "full" } } : null,
    ],
    2,
  );
  const chart = section(
    [{ type: `custom:${SCATTER_CARD_TAG}`, entry_id: pump.entry_id, mode: "supply_curve", days: 365 }],
    2,
    true,
  );
  const comparison = section([
    heading(t("before_after"), "mdi:swap-vertical"),
    tile(i.heating_electricity_per_degree_day_before, t("per_degree_day_before")),
    tile(i.heating_electricity_per_degree_day_after, t("per_degree_day_after")),
    tile(i.heating_curve_change_effect, t("change_effect")),
  ]);
  const explanation = aboutSection(t, "curve_definitions");
  return {
    title: `${pump.name} · ${t("heating_curve")}`,
    path: index === 0 ? "heating-curve" : `heating-curve-${index + 1}`,
    icon: "mdi:chart-bell-curve-cumulative",
    type: "sections",
    max_columns: 4,
    sections: present([advice, chart, comparison, explanation]),
  };
}

export function operationView(pump: HeatPumpConfig, t: Localize, index: number): LovelaceViewConfig {
  const i = pump.insights;
  const w = pump.weheat;
  const label = (g: string) => (g === "standby" ? t("standby") : t(g as never));
  const counters = (suffix: string, groups: readonly string[]) =>
    present(groups.map((g) => entity(i[`${g}${suffix}`], label(g))));

  const cardEntities = Object.fromEntries(
    OPERATING_STATES.filter((g) => i[`operating_${g}`]).map((g) => [g, i[`operating_${g}`]]),
  );
  const summary = section(
    [
      heading(t("operation"), "mdi:state-machine"),
      // Current state first, then time per state and the table (one card).
      historyGraph(t("op_timeline"), present([entity(w.heat_pump_state, t("state"))]), 24),
      Object.keys(cardEntities).length
        ? { type: `custom:${OPERATING_CARD_TAG}`, entities: cardEntities, grid_options: { columns: "full" } }
        : null,
    ],
    2,
  );
  const perDay = section(
    [
      changeBars(t("op_periods_per_day"), counters("_periods_total", ["heating", "dhw", "defrost", "legionella"]), "day", 30),
      changeBars(t("op_hours_per_day"), counters("_time_total", ["heating", "dhw", "defrost", "legionella"]), "day", 30),
    ],
    2,
    true,
  );
  const degreeDays = pump.degree_days_statistic_id
    ? { entity: pump.degree_days_statistic_id, name: t("degree_days") }
    : null;
  const defrost = section(
    [
      heading(t("op_defrost_vs_cold"), "mdi:snowflake-melt"),
      changeBars(t("defrost"), counters("_periods_total", ["defrost"]), "day", 30, 12),
      degreeDays ? changeBars(t("degree_days_per_day"), [degreeDays], "day", 30, 12) : null,
    ],
    2,
  );
  const explanation = aboutSection(t, "op_definitions");
  return {
    title: `${pump.name} · ${t("operation")}`,
    path: index === 0 ? "operation" : `operation-${index + 1}`,
    icon: "mdi:state-machine",
    type: "sections",
    max_columns: 4,
    sections: present([summary, perDay, defrost, explanation]),
  };
}

/**
 * The Weheat Intelligence hot-water plan from the weheat_control extension.
 * Without it there are no control entities and no sections; outside
 * Intelligence mode its plan sensor is unavailable and the sections hide.
 */
function planSections(pump: HeatPumpConfig, t: Localize): LovelaceSectionConfig[] {
  const c = pump.control ?? {};
  const plan = c.dhw_plan;
  if (!plan) return [];
  const visibility = [{ condition: "state", entity: plan, state_not: "unavailable" }];
  const days = present([
    entity(c.dhw_plan_yesterday, t("dhw_plan_yesterday")),
    entity(c.dhw_plan_today, t("dhw_plan_today")),
    entity(c.dhw_plan_tomorrow, t("dhw_plan_tomorrow")),
  ]);
  return present([
    section(
      [
        heading(t("dhw_plan_vs_actual"), "mdi:calendar-check"),
        historyGraph(
          t("last_48h"),
          present([
            // Our reduced plan sensor: "standby" in the raw plan only means no hot water.
            entity(pump.insights.dhw_plan_activity ?? plan, t("dhw_plan")),
            entity(pump.insights.dhw_activity, t("dhw_actual")),
          ]),
          48,
        ),
      ],
      2,
    ),
    section(
      [
        heading(t("dhw_plan_title"), "mdi:calendar-clock"),
        c.dhw_plan_next ? { ...tile(c.dhw_plan_next, t("dhw_plan_next"))!, grid_options: { columns: "full" } } : null,
        days.length ? { type: "entities", entities: days, grid_options: { columns: "full" } } : null,
      ],
      2,
    ),
    section(
      [
        heading(t("dhw_plan_target_title"), "mdi:thermometer-water"),
        historyGraph(
          t("last_48h"),
          present([
            entity(pump.insights.dhw_plan_target, t("dhw_plan_target")),
            entity(c.dhw_target_readback, t("dhw_pump_target")),
            entity(pump.weheat.dhw_bottom_temperature, t("dhw_bottom")),
          ]),
          48,
        ),
      ],
      2,
    ),
  ]).map((s) => ({ ...s, visibility }));
}

export function hotWaterView(pump: HeatPumpConfig, t: Localize, index: number): LovelaceViewConfig | null {
  const w = pump.weheat;
  if (!pump.has_dhw) return null;
  const dhw = (mode: string, extra: Record<string, unknown> = {}): LovelaceCardConfig => ({
    type: `custom:${DHW_CARD_TAG}`,
    entry_id: pump.entry_id,
    mode,
    ...extra,
  });
  const tank = section(
    [
      heading(t("hot_water_tab"), "mdi:water-boiler"),
      dhw("summary"),
      // 48 hours: a week of heating and tapping is too busy to read.
      historyGraph(
        t("dhw_tank_48h"),
        present([entity(w.dhw_top_temperature, t("dhw_top")), entity(w.dhw_bottom_temperature, t("dhw_bottom"))]),
        48,
      ),
    ],
    2,
  );
  // 14 days: more bars that go up and down are hard to read.
  const tankTargets = present([entity(w.dhw_bottom_temperature, t("dhw_bottom"))]);
  const perDay = section(
    [
      heading(t("dhw_per_day"), "mdi:calendar-today"),
      tankTargets.length
        ? {
            type: "statistics-graph",
            title: t("dhw_target_title"),
            entities: tankTargets,
            period: "day",
            days_to_show: 14,
            // What the tank was heated to: the day's highest bottom temperature,
            // legionella prevention included.
            stat_types: ["max"],
            chart_type: "bar",
            // From 0 the differences of a degree or two disappear.
            fit_y_data: true,
            grid_options: { columns: "full" },
          }
        : null,
      changeBars(
        t("dhw_energy_title"),
        present([entity(w.energy_output_dhw, t("dhw_heat")), entity(w.electricity_used_dhw, t("dhw_electricity"))]),
        "day",
        14,
      ),
    ],
    2,
  );
  const efficiency = section(
    [heading(t("dhw_efficiency"), "mdi:gauge"), dhw("cop_target", { days: 90 }), dhw("cop_outdoor", { days: 90 })],
    2,
  );
  const habits = section(
    [heading(t("dhw_habits"), "mdi:clock-outline"), dhw("start_hours"), dhw("standing_loss")],
    2,
  );
  const plan = planSections(pump, t);
  // The plan's definition continues the list of hot-water definitions.
  const about = aboutSection(t, "dhw_definitions", plan.length ? `\n${t("dhw_plan_definitions")}` : "");
  return {
    title: `${pump.name} · ${t("hot_water_tab")}`,
    path: index === 0 ? "hot-water" : `hot-water-${index + 1}`,
    icon: "mdi:water-boiler",
    type: "sections",
    max_columns: 4,
    sections: present([tank, ...plan, perDay, efficiency, habits, about]),
  };
}

function messageView(t: Localize, title: string, body: string): LovelaceViewConfig {
  return {
    title: t("title"),
    path: "weheat-insights",
    type: "panel",
    cards: [{ type: "markdown", content: `## ${title}\n\n${body}\n\n_${t("disclaimer")}_` }],
  };
}

export function generateDashboard(pumps: HeatPumpConfig[], t: Localize): LovelaceConfig {
  if (!pumps.length) {
    return { title: t("title"), views: [messageView(t, t("no_pumps_title"), t("no_pumps_body"))] };
  }
  return {
    title: t("title"),
    // Performance first: it is the default tab; live status second.
    views: pumps.flatMap((pump, index) =>
      present([
        performanceView(pump, t, index),
        houseView(pump, t, index),
        curveView(pump, t, index),
        operationView(pump, t, index),
        hotWaterView(pump, t, index),
        pumpView(pump, t, index),
      ]),
    ),
  };
}

export function errorDashboard(t: Localize, detail: string): LovelaceConfig {
  return {
    title: t("title"),
    views: [messageView(t, t("error_title"), `${t("error_body")}\n\n\`${detail}\``)],
  };
}
