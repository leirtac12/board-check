# Contributing

Pull requests and issues are welcome. For questions or wrong suggestions, open an
[issue](https://github.com/leirtac12/board-check/issues). For anything that could write an unsafe
value to a board, use [SECURITY.md](SECURITY.md) instead.

## Setup

```bash
npm install
npm run dev        # http://localhost:4321 ("Try a demo board" needs no hardware)
```

## Before opening a pull request

```bash
npm run typecheck
npm test
npm run build
```

CI runs the same three checks on every pull request.

## Rules

- **Every suggested value needs a source.** Add it to `docs/RESEARCH.md`, with a link: Float Hub
  documentation, VESC or Refloat source, a manufacturer document, or a measured rider report marked as such.
- **Safety-model changes need tests.** That means anything in `src/core/device/session.ts`, the
  whitelist (`src/core/rules/whitelist.json`) or the write and restore paths. Add a test that fails
  without your change, using the simulated board in `src/core/device/mock.ts`.
- **Don't edit generated data by hand.** That means `src/core/data/` and `src/core/defs/`. Change the sync scripts in `scripts/` instead.
- Keep user-facing text short and plain. Riders read it on a phone, often next to their board.

## License

By contributing, you agree your contribution is licensed under the GNU General Public License v3.0
or later, the same as the rest of the project (see [LICENSE](LICENSE)).
