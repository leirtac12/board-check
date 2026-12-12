# Research notes (2026-11-09)

Everything the rules and the phase 2/3 protocol code rely on, with where it came from.

## Reference board: the test fixtures

The fixtures (`fixtures/atom_motor.xml`, `fixtures/atom_refloat.xml`) are a Floatwheel Atom's exported settings. What they show:

| Item | Finding | How |
|---|---|---|
| VESC firmware | **7.00** | `atom_motor.xml` has exactly the 202 serialized fields of vesc_tool `res/config/7.00/parameters_mcconf.xml`. 6.06 is missing 4 of them, and 7.01 adds 3 that the file lacks. |
| MCCONF signature for 7.00 | **1470992211** | Computed from the 7.00 definitions with VESC Tool's algorithm (`ConfigParams::getSignature`, CRC32C over name+type+vTx+enum names). It matches `MCCONF_SIGNATURE` in bldc `release_7_00/confgenerator.h`. The same check on 6.06 also matches its firmware value (788332866). |
| Refloat | **1.3.0 or 1.3.1** | `atom_refloat.xml` matches the 172 serialized fields of both. They differ only in help text, so the binary format is identical. |
| Controller family | **Floatwheel ADV-derived** | Floatwheel's product page: "VESC-based, derived from the flagship ADV". The fixture's values `foc_f_zv = 26000`, `l_temp_fet 70/85` and `l_min_vin 18` match bldc `hwconf/floatwheel/hw_adv_core.h` defaults exactly. |

## Float Hub doc (pev.dev/t/float-hub-documentation/2406, v0.33.3, updated 10/26/26)

The values in the spec were confirmed against the doc:
- Cutoffs 2.7 / 2.5 V per cell x S.
- Battery current max = cell max x P, capped at 90 A.
- Regen = -(cell max x P), capped at **35 A for 1P**, 45 A for 2P, 20 A x P for 3P+.
- Cell table: **Reliance RS50 = 60 A**.
- Motor table: **BabyCore (Atom): current max 95 A, 30 poles, R 125-165 mOhm (margin 20), L 290-350 uH (margin 20), flux 25-31 mWb (margin 2)**. The 95 A comes from this table; it is not a guess. No manufacturer spec was found.
- Abs max = 150% of motor max; if that exceeds the controller rating, use the rating.
- Controller table: **Floatwheel Atom: rated 180 A, max input "99 or FW max", default tire 240 mm**.
- **Tire override:** Board Check uses 254 mm (10 in) for the Atom, not Float Hub's 240 mm. Floatwheel's Atom product page (floatwheel.co, read 2026-11-12) says "Production Atom comes with our 10×6-5 slick tire on a 5-inch hub", and that the early beta boards used a smaller tire. Set in `STOCK_TIRES` in src/core/profile.ts.
- **Wheel size check:** the app asks the rider's tire size (inches, the first sidewall number) after the first read and remembers it per controller UUID. `si_wheel_diameter` is only checked against that size (±6.35 mm, a quarter inch, for real rolling diameter vs nominal) and is "Minor". Without a rider size it is not checked. Example sizes in the popup: Atom 10×6-5 and Burris 11×5-5 (floatwheel.co), Onewheel Pint 10.5×4.5-6 and XR 11.5×6.5-6 (onewheel.com tire pages).
- Atom-specific overrides: **ERPM Limit Start 90%** (`l_erpm_start` 0.9) and **Short Low-Side FETs on Zero Duty: Enabled**.
- Temp comp enabled (forced on for all Floatwheel controllers). BMS limit modes all disabled. Min input 18 V.
- Field-weakening current tiers: >=30S -> 0. >=24S, or >=20S with 1P: total>=60 -> 20, >=45 -> 15, >=30 -> 10, else 0. Otherwise: >=80 -> 45, >=60 -> 40, >=40 -> 35, >=30 -> 30, else = total. **22S1P, 60 A -> 20 A.**

Float Hub values that were **not** in the original spec. Since 2026-11-11 they are regular rules, on by default (temperature limits are ceilings: lower passes):
- Controller cutoff 70/80 C (fixture: 70/85). Motor cutoff 80/90 C (fixture: 85/100).
- FW duty start 60% (fixture: 70%). FW ramp time 300 ms (fixture: 500 ms).

Check-only items. These are motor-control tuning, never written:
- Observer for BabyCore: MXLemming Lambda Comp, saturation compensation Disabled. Fixture: Ortega Lambda Comp, "Lambda and Factor". A different community guide (pev.dev VESCTool Configuration Guide, Jan 2025) recommends exactly the fixture's setting, so this is a judgment call.
- Calibrate on boot: Off. Fixture: On.
- Zero vector frequency 28 kHz. Fixture: 26 kHz, the ADV firmware default. Not flagged.

The doc says nothing about regen cutoff, tiltback or fault angles.

## l_max_vin: why the 95 -> 99 change is held back

- bldc `hwconf/floatwheel/hw_adv_core.h`: `HW_LIM_VIN 18.0, 95.0` for both ADV variants. The firmware clamps any written `l_max_vin` to this limit.
- The fixture has 95 V, which is exactly that limit.
- Float Hub says "99 or FW max", so on ADV-family firmware Float Hub would itself end up at 95.
- Phase 2 reads the hardware name from the controller. If it is not an ADV-family build, the 99 V rule applies (`--hw-vin-max 99` simulates this). Phase 3 re-reads after writing, so a firmware clamp shows up as a mismatch either way.

## Refloat 1.3.x (lukash/refloat `src/conf/settings.xml`)

- `tiltback_hv` / `tiltback_lv` are **per-cell on firmware 6.05+**. Recommended and default: **HV 4.3, LV 3.0**. HV pushback "is most likely to be triggered when braking or going downhill on a full battery".
- `fault_pitch` / `fault_roll`: default **60 deg**, allowed range 45-90. Fixture: 80.
- Surfdado's pev.dev "Battery Voltage Configuration - Best Practices" (2023) gives the same per-cell numbers (HV 4.3, LV 3.0, cutoffs 2.7/2.5). It stresses that cutoffs must sit below LV tiltback, because an unannounced cut is "a guaranteed nosedive".

## Rider-proposed values (assessed, then removed)

**Removed 2026-11-11.** Board Check only uses documented sources. Before that, a rider's proposed values
were available as an optional, off-by-default rule set; the assessment is kept as a record.

- **Regen cutoff 90/93 V: not recommended.** A full 22S pack is 92.4 V (Floatwheel ships a 92.4 V charger), so braking would already be weakened right after charging. With these values on, the HV consistency check fails.
- **HV tiltback 4.2 V/cell: not recommended.** 4.2 V is full charge, so pushback would fire on ordinary braking on a fresh charge. Refloat and the community both use 4.3.
- **Extra cutoff margin 2.9/2.7 V/cell: reasonable.** It still sits below LV tiltback (66 V) and costs some range. The Atom's BMS is charge-only (Floatwheel product page), so the VESC cutoffs are the only discharge protection.
- Note: with `l_max_vin` capped at 95 V, the gap between HV tiltback (94.6 V) and the over-voltage fault (95 V) is 0.4 V. A useful regen cutoff design depends on the real hardware limit, so revisit it after phase 2.

## Cell data

Reliance RS50 retail listings show 70 A continuous discharge (Float Hub uses a more conservative 60 A), about 4 mOhm AC internal resistance, and **15 A max continuous charge**. Float Hub's 35 A regen for 1P is a short-burst braking figure, well above the continuous charge rating. No official Reliance datasheet was found.

## Protocol facts for phases 2-3 (verified in source)

- COMM_PACKET_ID (bldc `datatypes.h`): FW_VERSION 0, GET_VALUES 4, SET_MCCONF 13, GET_MCCONF 14, GET_MCCONF_DEFAULT 15, CUSTOM_APP_DATA 36, GET_CUSTOM_CONFIG_XML 92, GET_CUSTOM_CONFIG 93, GET_CUSTOM_CONFIG_DEFAULT 94, SET_CUSTOM_CONFIG 95.
- MCCONF 7.00 serialization: `confgenerator.c` (release_7_00). It mixes float32_auto, scaled float16 (e.g. `l_max_vin` x10, `l_erpm_start` x10000) and uint8 values. The order and types come from `defs/vesc_7.00_parameters_mcconf.xml`.
- VESC Tool's own BLE code (`bleuart.cpp`) uses Nordic UART 6E400001/2/3, writes **20-byte chunks with write-without-response**, and does no MTU negotiation. Web Bluetooth can do exactly the same.
- Refloat runtime state: CUSTOM_APP_DATA with package id 101. COMMAND_INFO (0) returns the version. COMMAND_GET_RTDATA (1): byte 14 low nibble = state (1-5 running, 0 startup, 6-13 idle/fault reasons, 14 charging, 15 disabled); byte 15 low nibble = footpad switch state.
- Mid-write disconnect: each SET is a single CRC-checked packet, so the VESC either gets all of it or discards it. The MCCONF write and the Refloat write are separate, so they are not atomic as a pair.

## ADV2 support (added 2026-11-09)

| Item | ADV2 value | Source |
|---|---|---|
| Pack | 20S2P Samsung 50S (5.0 Ah cells, 10 Ah pack) | Floatwheel ADV2 product page; Float Hub "Default Battery" |
| Cell discharge max | 35 A, so 70 A total | Float Hub cell table |
| Motor | CannonCore V3: 180 A, 30 poles, R 55-75 mOhm (margin 10), L 75-105 uH (margin 10), flux 24.5-27 mWb (margin 2) | Float Hub motor table |
| Controller rating | 225 A (early batch), 270 A (April '25+) | Float Hub controller table |
| Max input | 96 V (firmware may clamp lower) | Float Hub |
| Tire | 290 mm (stock default; the wheel check uses the rider's own size) | Float Hub |
| IMU sample rate | 832 Hz (LSM6DS3); Atom/ADV1 800 Hz (BMI160) | Float Hub "Sample Rate"; Refloat `hertz` help text |
| Observer | MXLemming Lambda Comp, sat. comp. off | Float Hub |
| Zero vector freq. | 25 kHz | Float Hub |
| BMS | Smart BMS on CAN (VESC BMS) | Floatwheel ADV2 product page |
| Controller hardware | "Upgraded from the ADV500" | Floatwheel product page |

Values the rules compute for an ADV2:
- battery current 70 / -45 A
- 20S2P falls outside the ">=20S with 1P" tier, so field weakening is 40 A
- cutoffs 54 / 50 V
- wheel 0.29 m
- April '25+: motor current 180 A, abs max 270 A
- early batch: Float Hub's rule applies (abs max capped at 225 A, motor current scaled to 225 / 1.5 = 150 A)

## The files Dado shared

**`ADV2_Refloat_Default.xml`** is not official Refloat. Its fields match exactly the `adv2_bms` branch of github.com/surfdado/refloat, version `1.1.1-adv2`, last commits March 2025 ("BMS tiltback fixup for ADV2 specifically"). In that build `tiltback_hv` / `tiltback_lv` are compared directly with pack voltage (`src/main.c`), so they are **pack volts**.

Official Refloat 1.3 (`src/motor_data.c`) treats values under 10 as V/cell and anything else as pack volts.

Checked against sources:
- HV 85 V on 20S = 4.25 V/cell. Refloat recommends 4.3, and both are above full charge. Accepted.
- LV 60 V = 3.0 V/cell. Matches the recommendation.
- `hertz` 832 matches the ADV2 IMU.
- Fault angles 60 match the Refloat default.
- Ride-feel values (kp, ATR, torque tilt, LEDs) are personal tuning and are not audited.

**`ADV1_AppCfg_Dado.xml`** is an **app config** (IMU, CAN, app selection) from VESC firmware 6.05/6.06 on an **ADV1**, not ADV2. Sample rate 800 Hz is correct for ADV1. Its IMU offsets are within datasheet limits.

`imu_conf.rot_*`, `accel_offsets`, `gyro_offsets` and `controller_id` are calibration results for **Dado's board** and must never be copied to another board.

## Board-specific values and the setup that regenerates them

| Values | Check | Setup to run when wrong |
|---|---|---|
| foc_motor_r/l/flux_linkage, observer gain, current KP/KI, temp-comp base temp | Float Hub motor ranges; KP = L(uH)/1000, KI = R(mOhm) | VESC Tool FOC motor setup wizard (board lifted) |
| foc_hall_table__0..7 (Hall sensor mode only) | states 0 and 7 = 255, states 1-6 are six different values 0..199 (how `mcpwm_foc.c` hall detection writes them) | Hall sensor detection |
| foc_offsets_current__0..2 | within 2048 +/- 620; firmware 7.00 `mc_interface.c` faults beyond `HW_MAX_CURRENT_OFFSET` = 620 | Offset calibration, board lifted, motor still |
| imu_conf gyro offsets | not all zero; within +/-10 deg/s (LSM6DS3 typ. +/-10, BMI160 typ. +/-3) | VESC Tool IMU Wizard: gyroscope calibration |
| imu_conf accel offsets | within +/-0.15 g (BMI160 lifetime +/-150 mg) | IMU Wizard: accelerometer calibration |
| imu_conf.rot_roll/pitch/yaw | board mounting; cannot be judged offline (phase 2 can compare live pitch with the board level) | IMU Wizard: orientation calibration |
| Refloat fault_adc1/2 | footpad-sensor specific | Compare with live footpad ADC readings |

None of these are ever written by the tool. The wizard names come from VESC Tool's source (`mobile/SetupWizardFoc.qml`, `DetectFocHall.qml`, `SetupWizardIMU.qml`).

## ADV2: Bluetooth via VESC Express, controller on CAN

Field report: the ADV2 answered FW_VERSION but never GET_MCCONF ("No reply to command 14").
The ADV2's Bluetooth is a VESC Express module (Floatwheel product page: "newer VESC Express"),
which answers FW_VERSION itself with `HW_TYPE_CUSTOM_MODULE` (2) and has no motor config.

- vesc_express `main/commands.c`: `COMM_FORWARD_CAN` sets `send_func_can_fwd = reply_func` and
  calls `comm_can_send_buffer(data[0], data + 1, len - 1, 0)`, so the request is `[34][canId][payload]`
  and the controller's reply comes back unwrapped. `COMM_PING_CAN` pings ids 0-254 and replies
  `[62][id...]`; `comm_can_ping` (main/comm_can.c) waits 10 ms per id, so up to ~2.6 s.
- VESC Tool `Commands::emitData` prefixes `COMM_FORWARD_CAN, mCanId` the same way when "CAN forward" is on.
- bldc `datatypes.h` HW_TYPE: 0 VESC, 1 VESC_BMS, 2 CUSTOM_MODULE.

Board Check: if FW_VERSION reports a hw type other than VESC, it pings the bus, reads FW_VERSION
from each id through the module, picks the device that reports HW_TYPE_VESC (preferring one with
a package such as Refloat installed), and forwards every later request to it. Backups and restore
use that controller's UUID. Not yet confirmed on real ADV2 hardware.

## Generated data (2026-11-10)

- **Float Hub tables**: parsed from https://pev.dev/raw/2406/1 (post edit 48, "LAST UPDATED 10/26/26 - v0.33.3").
  The post disagrees with itself twice; the battery table wins: Atom controller row "22s2p RS50" vs battery
  table 22s1p (the reference Atom is 22S1P), and PintV "Pint (15s2p VTC5D)" vs battery table 15s1p.
  Generated Floatwheel presets equal the earlier hand-checked ones, plus the ADV1 cell capacity
  (LR2170LA / DG40, 4.0 Ah) now sourced from the cell table.
- **Float Hub prose coded in `floatHubDefaults`**: observer per motor (Misc Parameters > Observer Defaults,
  Hypercore Crunch Fix on by default except JetFleet), zero vector 28 kHz / ADV2 25 kHz / JetFleet 30 kHz,
  "Firmware Max" = 200 V truncated to the hardware limit (Other Behaviors), Atom-only ERPM limit start 90% and
  short low-side FETs (Floatwheel Atom section; also JetFleet for the FETs), sensored ERPM start 0.9 x
  sensorless (JetFleet 0.8). Before this change, the ERPM-start and short-FET rules applied to every board.
- **Hardware limits**: bldc master e9e46af, `hwconf/**.h` run through a small preprocessor (defines, includes,
  `#if/#elif/#else`). The firmware truncates mcconf to `HW_LIM_VIN`, `HW_LIM_CURRENT`, `HW_LIM_CURRENT_IN`,
  `HW_LIM_CURRENT_ABS` (bldc commands.c). `DISABLE_HW_LIMITS` builds report the same HW_NAME with FW_NAME
  "no_hw_limits" and skip the clamp; Board Check always uses the limited build's values. ADV200: VIN 18-95, ABS 250 A;
  ADV500: VIN 18-95, ABS 320 A (the `#else` branch of hw_adv_core.h).
- **Firmware layouts**: VESC Tool master `res/config/{6.05,6.06,7.00,7.01}`. The TypeScript generator reproduces
  the previously bundled JSON exactly (deep-equal, same signatures). 6.05 stores "calibrate on boot" as
  `foc_offsets_cal_on_boot`; 6.06 moved it to bit 0 of `foc_offsets_cal_mode` (rule split accordingly).
- **Refloat voltage units**: lukash/refloat `src/motor_data.c` `motor_data_refresh_motor_config()` multiplies
  `lv/hv_threshold < 10` by `si_battery_cells`; settings.xml text: "Since Refloat 1.2, per-cell value is
  supported if on firmware version 6.05+". Builds where that code is not found are treated as pack volts,
  which per-cell builds also accept (values >= 10). 23 distinct layouts from v1.0.0-beta2 to testing-2026-11-01.

## Floatwheel Atom Technical Reference Manual v2 (added 2026-12-12)

Community manual compiled from the official Floatwheel Atom Discord (May 15 - Dec 10, 2026), weighted toward
surfdado, Tony (Floatwheel) and Nico Aleman (Float Hub). Rule source key `atom_manual`. Not a manufacturer spec.
Cited by name; the manual itself is not redistributed in this repository.

Already matched by existing rules, no change: 22S1P RS50, battery +60 / -35 A, motor 95 A, BMI160 at 800 Hz
(IMU and Refloat loop), ERPM limit start 0.9, max input voltage held at 95 V by the ADV200 hardware limit.

Added:
- `R.fault_moving_fault_disabled` (Atom only, info, check only). The manual's fix for footpad cutouts on the
  stock pad's steep concave. Never written: `^fault_` is in `neverWrite`, and Refloat warns DMF needs correct
  speed calibration and a tail-heavy board.
- `R.tiltback_speed` (all boards, info note when > 0). Production Atoms ship with 35 km/h speed pushback, which
  riders read as the motor running out (it fires around 58% duty).

Considered and left out:
- Cutoffs: the manual suggests 55 / 50 V (2.5 / 2.27 V/cell). Board Check keeps Float Hub's 2.7 / 2.5 V/cell
  (59.4 / 55 V); the Atom's BMS is charge-only, so the stricter VESC cutoff is the only discharge protection.
- Mahony pitch KP 1.5 for tail drag, and Reverse Stop: tune preferences, not checks (every rule here is on by
  default). Belong in tune help.
- Parking brake "1A or off": the manual's wording does not map cleanly to Refloat's `parking_brake_mode` enum
  plus `brake_current`.
- Refloat 1.3.0 vs 1.3.1: same binary layout (see Refloat 1.3.x above), so the config alone cannot tell
  whether a board has the 1.3.0 Simple Stop bug. The session already reads the version over Bluetooth
  (`Vesc.refloatInfo()`, INFO v2 gives major/minor/patch), so a 1.3.0 warning belongs there, not in rules.json.
- Wheel size: surfdado measured the production 10x6-5 at about 250 mm rolling (Burris 11x5.0-5 about 258 mm).
  Both are inside the existing +/- 6.35 mm window around the rider's nominal size.

## Tunes and settings carry-over (added 2026-12-12)

Ported from Refloat's own package UI, lukash/refloat tag v1.3.1, `ui.qml.in`, so Board Check treats tunes the
way the package does:

- **What a tune is** (`paramIsTune`): settings in the "General" group, except `haptic.*`, `hardware.*` and a
  blacklist (pushback voltages and speeds, duty pushback, `hertz`, `fault_adc1/2`, beeper flags, `disabled`,
  remote input type). Board Check also leaves out `fault_*` and `meta.*` (same rule as the audit whitelist).
- **Tune file format**: `{ version: "1.0", name, date, board, package: { name, version }, settings }`, with
  `settings` either `{ name: value }` or the older `[{ name, value, type }]`.
- **Migrations** (`tuneManager.migrations`): 1.1 -> 1.2 divides `tiltback_hv/lv` above 10 by the cell count on
  FW 6.05+; 1.2 -> 1.3 renames `leds.status.duty_threshold` to `leds.status.motor_utilization_threshold`.
  Board Check applies a step only when both versions are known and the target is new enough.
- **1.3 torque conversion**: 1.3 reads current-based options as torque on a reference motor (30 poles,
  27 mWb). Ratio = poles x flux / (30 x 0.027), 0 below FW 6.06 or without a motor detection. Multiplied:
  kp, kp2, ki, ki_limit, booster_current, brkbooster_current, torquetilt_start_current, atr_amps_accel_ratio,
  atr_amps_decel_ratio. Divided: torquetilt_strength, torquetilt_strength_regen. Refloat offers it as a
  choice, so Board Check does too. The Atom fixture's ratio is 1.102.
- **Restore scope**: Refloat's full backup is `fetchConfig(false)`: the whole General group (hardware LED
  settings included; on 1.3.1 the Internal group is only `meta.is_default`). Carry-over uses the same scope.
  Two differences: `disabled` ("Disable Package") is never carried, and the write gate re-derives every
  carried value from the backup (`buildRefloatPlan(..., { carryFrom })`).
- **Version of a layout**: a bundled layout spans several releases (1.3.0-beta1 to 1.3.1 share one), so
  `variantVersion` gives major.minor only. The torque conversion needs both versions known: a testing build
  without an INFO reply has no version and may be older than 1.3.

The Atom manual's "multiply Hypercore PIDs by 0.66x" was the pre-1.3 workaround for moving a Hypercore tune
to the BabyCore. On 1.3+ the conversion above replaces it.

Refloat 1.3.0 vs 1.3.1: the INFO v2 reply carries the patch number, so `refloatVersionWarnings` flags 1.3.0
(broken Reverse Stop and Simple Stop, per the Atom manual). It does not guess when the patch is unknown.
