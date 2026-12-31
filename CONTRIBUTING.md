# Contributing

Bug reports and small fixes are welcome. For anything larger, please open an issue first, so that nobody builds something twice.

## How this repository works

SARA is developed in a private repository. This one is an export of it, and each update arrives here as one commit. We take accepted changes over into the private repository, and they come back with the next update. That is why a pull request is closed instead of merged. We name you in the commit.

The export replaces the names of people and companies in tests with invented ones, removes references to our internal task numbers, and leaves out a few old pages.

## Checks

```bash
pnpm install --frozen-lockfile
pnpm --filter "./packages/*" --filter "./apps/plugin-*" typecheck
pnpm -C apps/web exec vitest run <file>
pnpm -C apps/core exec vitest run <file>
```

The workflow in `.github/workflows/check.yml` runs a small set of these. Please run the tests next to the code you change. A type check of `apps/web` or `apps/core` reports errors we already know.

- Texts for users go into `apps/web/messages/en` and `apps/web/messages/de`.
- Database changes are new files in `database/migrations`. Existing ones are never changed.
- Never put real names, addresses or keys into code or tests. Use `example.test`.

## License of your contribution

By contributing you agree that your contribution is licensed under AGPL-3.0-only, like the rest of SARA.
