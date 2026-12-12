/**
 * COMM_PACKET_ID values used by this tool. Computed from the enum in
 * vesc_tool datatypes.h and checked identical in bldc release_6_05,
 * release_6_06, release_7_00 and master (see docs/RESEARCH.md).
 */
export const COMM = {
  FW_VERSION: 0,
  GET_VALUES: 4,
  SET_MCCONF: 13,
  GET_MCCONF: 14,
  SET_APPCONF: 16,
  GET_APPCONF: 17,
  PRINT: 21,
  ALIVE: 30,
  FORWARD_CAN: 34,
  CUSTOM_APP_DATA: 36,
  PING_CAN: 62,
  GET_CUSTOM_CONFIG_XML: 92,
  GET_CUSTOM_CONFIG: 93,
  SET_CUSTOM_CONFIG: 95,
} as const;

/** HW_TYPE from bldc datatypes.h, sent near the end of the COMM_FW_VERSION reply. */
export const HW_TYPE = {
  VESC: 0,
  VESC_BMS: 1,
  /** e.g. a VESC Express Bluetooth/WiFi module (vesc_express commands.c). */
  CUSTOM_MODULE: 2,
} as const;

/** Refloat package id and commands (lukash/refloat src/main.c). */
export const REFLOAT = {
  PACKAGE_ID: 101,
  INFO: 0,
  GET_RTDATA: 1,
} as const;

/** mc_fault_code from bldc datatypes.h. */
export const FAULT_NAMES = [
  'None', 'Over voltage', 'Under voltage', 'DRV', 'Absolute over current', 'MOSFET over temperature',
  'Motor over temperature', 'Gate driver over voltage', 'Gate driver under voltage', 'MCU under voltage',
  'Booted from watchdog reset', 'Encoder SPI', 'Encoder sin/cos below min amplitude', 'Encoder sin/cos above max amplitude',
  'Flash corruption', 'High offset current sensor 1', 'High offset current sensor 2', 'High offset current sensor 3',
  'Unbalanced currents', 'BRK', 'Resolver LOT', 'Resolver DOS', 'Resolver LOS', 'Flash corruption (app config)',
  'Flash corruption (motor config)', 'Encoder no magnet', 'Encoder magnet too strong', 'Phase filter', 'Encoder fault',
  'LV output fault', 'Encoder slip', 'Overspeed', 'Underspeed', 'Absolute overspeed',
];
