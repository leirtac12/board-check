# Next steps

State after PR #2 ("Atom manual checks, Refloat tune help and settings carry-over").

## Done

- **Tunes** (Refloat tune section on the results page): open a Refloat tune JSON or a VESC Tool Refloat XML,
  see what would change (tick boxes), what is skipped and why, and the 1.3 torque conversion toggle; write
  through the review sheet (`buildRefloatPlan(..., 'tune')` then `applyPlan`). "Save my tune" downloads the
  board's tune in Refloat's own format (`tuneFromBoard`), which Refloat and Board Check both load.
- **Something feels off?**: a picker over `SYMPTOMS` with current values, advice, tips and the optional change.
- **Carry-over**: after a Refloat update, the newest backup of the same controller with another Refloat layout
  (`carryOverCandidate`) is offered as "Bring your settings over", with what is not carried and what is new.
  "Not needed" or a verified carry-over hides that backup's offer (localStorage).
- **Reports**: tune, symptom and carry-over writes are reported as kind `tune` (`writeKind` says which).
- Checked on the demo board in a headless browser: carry-over of a Dado 1.1.1 backup to Refloat 1.3.1
  (76 settings written and verified), a Refloat 1.2 tune with the conversion (4 verified), the symptom guide.

## 1. Before relying on it

- Try a carry-over and a tune on a real board (an Atom on Refloat 1.3.1 and an ADV2) over Bluetooth.
- Opened from files (no board), the tune and symptom sections are hidden; they could work read-only.

## 2. Refloat package install (not started)

How VESC Tool does it (vedderb/vesc_tool `codeloader.cpp`, `installVescPackage`): unpack the `.vescpkg`,
erase and write the Lisp code (COMM_LISP_ERASE_CODE 132 / COMM_LISP_WRITE_CODE 131), erase and write the QML UI
(COMM_QMLUI_ERASE 120 / COMM_QMLUI_WRITE 121), then start it (COMM_LISP_SET_RUNNING 133). Ids from bldc
master `datatypes.h`. Settings reset to defaults, hence the carry-over.

Plan:
- Bundle packages at build time from lukash/refloat releases in a sync script (CSP stays `connect-src 'self'`).
- Gates: the write gates plus battery level, a fresh full backup, Bluetooth signal, and verify the written code
  by reading it back (COMM_LISP_READ_CODE 130). Then carry-over.
- Risk to explain in the UI: an interrupted install leaves the board without Refloat until it is installed
  again (motor and app settings are untouched).
- Check the exact command ids and chunking against bldc `commands.c` / `lispif.c` before writing code.
- Test on a real board before shipping: the mock board does not implement these commands.
