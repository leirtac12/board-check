# Third-party notices

Board Check is licensed under the GNU General Public License v3.0 or later (see [LICENSE](LICENSE)).
It contains or is derived from the work below. Board Check is independent and is not affiliated with
or endorsed by any of these projects or people.

## Code and definitions

### VESC Tool and VESC firmware (bldc)

- Projects: [vedderb/vesc_tool](https://github.com/vedderb/vesc_tool) and [vedderb/bldc](https://github.com/vedderb/bldc)
- Copyright: Benjamin Vedder and contributors
- License: GPL-3.0
- Used in Board Check:
  - `defs/vesc_*_parameters_*.xml`: VESC Tool's parameter files, copied verbatim.
  - `src/core/defs/*.json`: firmware settings layouts generated from VESC Tool's `res/config/<version>/parameters_*.xml`.
  - `src/core/data/hardware.json`: controller hardware limits (`HW_LIM_*`), generated from bldc `hwconf/**.h`.
  - `src/core/protocol/` and `src/core/config/`: the VESC protocol (packet framing, CRC, command IDs and number encodings), implemented from the firmware and VESC Tool sources.

### Refloat

- Project: [lukash/refloat](https://github.com/lukash/refloat)
- Copyright: Lukas Hrazky, Benjamin Vedder and contributors
- License: GPL-3.0-or-later
- Used in Board Check:
  - `src/core/tune/refloat.ts`: ported from Refloat v1.3.1's package UI (`ui.qml.in`): the tune blacklist (`paramIsTune`), the tune migrations, and the 1.3 torque conversion.
  - `defs/refloat_1.3.1_settings.xml`: Refloat's settings file, copied verbatim.
  - `src/core/data/packages.json`: Refloat settings layouts and voltage units, generated from the release tags.

### Refloat ADV2 build

- Project: [surfdado/refloat](https://github.com/surfdado/refloat), `adv2_bms` branch (a fork of lukash/refloat)
- Copyright: Dado Mista (surfdado) and the Refloat contributors
- License: GPL-3.0
- Used in Board Check:
  - `defs/refloat_dado-1.1.1-adv2_settings.xml`
  - the ADV2 entries in `src/core/data/packages.json`

## Data sources (not redistributed)

### Float Hub documentation

- Source: the Float Hub documentation post on pev.dev (https://pev.dev/t/2406)
- Used in Board Check:
  - `src/core/data/floathub.json`: the factual values (controllers, motors, batteries, cells) taken from the post's tables.
  - `sources/floathub-tables.md`: a snapshot of only those tables and the post's section headings, kept so data changes show up in review.
  - The rules the post describes in prose are written as code in `src/core/profile.ts`, with credit.
- Not redistributed: the post's prose.
- Float Hub's app is a separate product with its own license. Board Check is not affiliated with Float Hub.

### Floatwheel Atom Technical Reference Manual v2

- What it is: a community manual compiled from the official Floatwheel Atom Discord.
- How Board Check uses it: the Atom checks cite it by name.
- Not redistributed: the manual itself is not part of this repository.
- It is community guidance, not a manufacturer specification.

## Runtime dependencies

| Package | License |
|---|---|
| [astro](https://github.com/withastro/astro) | MIT |
| [@vercel/blob](https://github.com/vercel/storage) | Apache-2.0 |
| [@fontsource-variable/inter](https://github.com/fontsource/font-files): Inter font by Rasmus Andersson, shipped in the built site | SIL Open Font License 1.1 |

Development-only tools (TypeScript, Vitest, tsx, @types/node) are not shipped in the site. Each keeps its own license.
