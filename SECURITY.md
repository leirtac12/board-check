# Security

Board Check writes settings to the motor controller of a vehicle people stand on. A bug that lets it
write a wrong value can hurt someone, so please report these privately.

## Reporting a problem

Use GitHub's private vulnerability reporting:
[Security tab → Report a vulnerability](https://github.com/leirtac12/board-check/security/advisories/new).

Don't open a public issue for anything in scope below. Please include:

- the firmware and Refloat version
- the controller
- steps to reproduce
- the Board ID the app shows, if it helps

Never include the controller's serial number.

## In scope

- Anything that could make Board Check write an unsafe or unintended value to a board, including:
  - bypassing the whitelist
  - bypassing the payload check
  - bypassing the safety re-check, the backup or the read-back verify
  - wrong unit conversions
  - restoring a backup to the wrong controller
- Tune files or backups that a rider might be given which make the app write outside the installed
  Refloat version's ranges.
- The board report endpoint (`api/report.ts`), including:
  - storing reports that didn't come from the app
  - reading other riders' reports
  - exhausting storage
- Anything that breaks the page's security policy, such as loading outside scripts or sending data to another site.

## Out of scope

- Suggested values you disagree with. Open a normal issue and give a source.
- Problems in VESC firmware, VESC Tool, Refloat or Float Hub themselves. Report those to their projects.

## No warranty

Board Check is provided as is, without warranty of any kind (see sections 15 and 16 of the
[license](LICENSE)). Keep backups, and test the board gently after any change.
