# Board Check

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](LICENSE)

Live at **https://boardcheck.vercel.app**. How it works and what data it uses: [/about](https://boardcheck.vercel.app/about).

Checks and safely fixes the VESC motor and Refloat settings of VESC onewheels (every controller in
Float Hub's tables: Floatwheel, Fungineers, Ennoid, JetFleet, Tronic, conversion kits and more) over Bluetooth,
from Chrome on Android or desktop (Bluefy on iPhone). Static Astro site; checks and backups run on the phone. One small function (`api/report.ts`) stores board reports.

## Use at your own risk

Board Check writes settings to the motor controller of a vehicle you stand on. It is provided **as is,
without warranty of any kind** (GPL-3.0 sections 15 and 16). Its suggestions are a starting point, not a
guarantee: you decide what to apply.

- Keep the backups it makes, and know how to restore one (in the app, or by loading the XML in VESC Tool).
- After any change, test the board gently, at low speed, before riding hard.
- If you're unsure about a setting, ask first: [open an issue](https://github.com/leirtac12/board-check/issues).

Board Check is independent and not affiliated with Floatwheel, Float Hub or the VESC project.

```bash
npm install
npm run dev        # http://localhost:4321 ("Try a demo board" needs no hardware)
npm test           # CRC, framing, codec, safety gates, write/verify/restore on a simulated board, data sources
npm run sync       # refresh board data from upstream (also runs weekly in GitHub Actions)
npm run build      # static site in dist/
npm run audit -- --motor fixtures/atom_motor.xml --refloat fixtures/atom_refloat.xml   # CLI, offline
```

## How it is built

- `src/core/` is shared by the app, the CLI and the tests (no browser APIs).
  - `protocol/`: CRC-16/XMODEM, packet framing and reassembly, VESC number encodings, command ids
  - `config/`: per-firmware definitions (`defs/*.json`, generated from VESC Tool and checked against
    the firmware signatures), params-XML parser for Refloat, binary codec, XML export
  - `device/`: transport-agnostic client, VESC/Refloat commands, session (read, plan, safety gates,
    backup, write + verify, restore), a simulated board for tests and demo mode
  - `rules/`: data-driven rules (`rules.json`) and the write whitelist
  - `data/`: generated board data (see below)
  - `sources/floathub.ts`: parser for the Float Hub documentation tables
  - `profile.ts`: boards built from that data, plus Float Hub's prose rules (`floatHubDefaults`)
  - `tune/`: Refloat tunes and settings carry-over, ported from Refloat's own package UI
    (`refloat.ts`: what counts as a tune, version migrations, 1.3 torque conversion; `plan.ts`: tune
    import and carry-over plans; `symptoms.ts`: "my board does X" guide)
- `src/web/`: Web Bluetooth transport, IndexedDB backups, board reports (`telemetry.ts`, the on/off switch in `sharing.ts`), the UI
- `src/pages/index.astro` (the app), `src/pages/about.astro` (how it works, what data it uses, last update),
  `src/layouts/Base.astro` (shared header and footer), `src/build-info.ts` (commit date at build time), `src/styles/app.css`
- `docs/RESEARCH.md`: the source for every value and every protocol detail
- `sources/floathub-tables.md`: snapshot of the Float Hub post's tables and section headings (data only, no prose), kept so changes show in review
- `docs/NEXT.md`: what is left, and the plan for Refloat package install

## Keeping the board data current

The app fetches no board data at run time. Data is refreshed at build time by
`npm run sync`, and weekly by `.github/workflows/sync-sources.yml`, which opens a pull request with a
report. Nothing is merged automatically.

| Data | Source | Script |
|---|---|---|
| Controllers, motors, batteries, cells (`src/core/data/floathub.json`) | [Float Hub documentation](https://pev.dev/t/2406) tables | `sync:floathub` |
| Firmware config layouts (`src/core/defs/`) | VESC Tool `res/config/<ver>/parameters_*.xml` | `sync:firmware` |
| Controller hardware limits (`src/core/data/hardware.json`) | bldc `hwconf/**.h` (`HW_LIM_*`) | `sync:hardware` |
| Refloat layouts and voltage units (`src/core/data/packages.json`) | lukash/refloat tags, surfdado/refloat `adv2_bms` | `sync:packages` |

Both the firmware layouts and the Refloat layouts include VESC Tool's own `<Grouping>`, so the app can name the exact page, tab and label of every setting for the board's firmware (`src/core/vesctool.ts`), on desktop and in the phone app.

What a person still has to check in those pull requests:

- **Float Hub prose**: rules written as text in the post (observer per motor, Atom extras, JetFleet
  exceptions, cutoffs) are coded in `profile.ts`. Only the tables are stored in the repo; each prose
  section is fingerprinted in `floathub.json`, and the report names any section that changed so a person
  reads it in the [live post](https://pev.dev/t/2406) and updates the code.
- **Floatwheel values**: `test/legacy-presets.json` pins the Floatwheel boards; a change there fails a test
  on purpose.
- **Stale docs**: the run fails (and GitHub emails the owner) if Float Hub's app had a release more than
  30 days after its documentation was last edited.

Safety does not depend on the data being current: a firmware or Refloat layout that is not bundled is
never decoded or written, an unknown controller's voltage limit is "needs the board", and Refloat voltage
units default to pack volts unless the per-cell code is found in that build's source.

One-time GitHub setting: Settings > Actions > General > "Allow GitHub Actions to create and approve pull requests".

## Safety model (enforced in `src/core/device/session.ts`)

- Only firmware 6.05 / 6.06 / 7.00 / 7.01, and each config must match the firmware signature
- `serialize(parse(raw)) === raw` for every config before writing
- Only whitelisted fields can change, and the new payload may differ only in those fields' bytes
- Battery changes (cell count, cutoffs, voltage limits) are refused unless the live pack voltage divided by
  the cell count is 2.5–4.35 V per cell, which catches a clearly wrong battery pick (the per-cell range is wide because the charge level is unknown, so it can't catch every mismatch)
- Wheel stopped (ERPM 0), no fault, Refloat not engaged, footpad free, board lifted (confirmed), re-checked right before writing
- The settings must be unchanged since the check
- A backup is saved (IndexedDB, verified) before writing; if saving fails, nothing is written. It is also
  offered as a download (best effort, not checked)
- Every changed field is read back and compared; firmware clamping and silent rejections are reported
- Restore only to the controller the backup came from
- Refloat tunes and symptom fixes (`buildRefloatPlan`, kind `tune`/`symptom`) may change only Refloat's own
  tune settings, never fault, meta or hardware settings, and only inside the installed version's ranges
- Settings carry-over after a Refloat update (kind `carry-over`) writes the rider's own previous values
  (fault settings included, like Refloat's own restore; "Disable Package" never). The write gate itself checks
  this: `buildRefloatPlan` needs the backup (`carryFrom`), refuses another controller's, and accepts only the
  values `planCarryOver` derives from it, so per-cell voltages are never written to a build that may read pack
  volts
- The 1.3 torque conversion is offered only when both the tune's and the board's Refloat versions are known

The production page has a Content-Security-Policy with `connect-src 'self'`. It is set both as a meta tag
and as an HTTP header in `vercel.json`, so the page can only talk to its own site.

## Board reports and analytics

After each read, change, tune write, restore or error over Bluetooth (and for loaded files), the app posts a report to
`/api/report`, which stores it as private JSON in Vercel Blob at
`reports/<date>/<boardId>/<time>-<kind>-<suffix>.json`. A report holds the settings (raw bytes and VESC Tool
XML), firmware and hardware, live values, the chosen board/parts/tire, every finding and suggested fix, what was
selected and written and the read-back result, step timings, and browser info. No part of the controller UUID is
sent (backup IDs in reports are redacted), and neither are the names of loaded files:
`boardId` is the first 10 hex characters of SHA-256(`board-check:<uuid>`) and is shown in the app as **Board ID**,
so a rider can quote it when asking for help. Demo boards are not reported. Reports are on by default; the app shows a
one-time notice the first time a board is connected, and riders can switch reports off on the start screen or
the About page (stored in localStorage). The function needs `BLOB_READ_WRITE_TOKEN` (added when a Blob store is
connected to the project). `npm run reports` lists and downloads them.

The endpoint is public, so it is hardened: it accepts only same-site requests (an `Origin` header matching the
host is required), caps the body size, rejects malformed reports with 400, and a Vercel Firewall rule rate-limits
`/api/report` per IP. Treat stored reports as unauthenticated input.

Page views use Vercel Web Analytics (`/_vercel/insights/script.js`, cookieless), enabled in the Vercel dashboard.

## Contributing, security and license

- Questions, wrong suggestions, missing boards: [GitHub Issues](https://github.com/leirtac12/board-check/issues).
- Contributing: see [CONTRIBUTING.md](CONTRIBUTING.md). CI runs typecheck, tests and build on every pull request.
- Anything that could write an unsafe value to a board: report privately, see [SECURITY.md](SECURITY.md).
- License: [GPL-3.0-or-later](LICENSE). Parts are ported from or generated from VESC Tool, the VESC firmware and
  Refloat (all GPL-3.0); credits in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
