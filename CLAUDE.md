# CLAUDE.md

## Project

The black-box conformance suite for EmailEngine. It verifies the current Node.js build and the Rust rewrite (private repository `postalsys/emailengine-rs`, binaries released as assets of `postalsys/emailengine` releases) against the same scenarios. The plan, its phases and every decision behind it live in "EmailEngine conformance test harness plan" (revision 4 or later).

## Black-box rule

A scenario never learns which build it runs against. Everything it knows comes from:

- the start command (`EE_SUT_CMD`) and the values the runner passes to it, and
- public protocols: the REST API, webhooks, IMAP, SMTP, the admin UI, MCP, Redis, stdout.

Never import from an EmailEngine checkout or package, and never read one from disk. ESLint enforces the import part (`no-restricted-imports` in `eslint.config.js`). A fact about a build that no protocol exposes (the route list, the webhook event list, the log schema) is committed here as a fixture and checked against the Node build from the EmailEngine side.

## Licensing

Each CI job mints a license of at most 24 hours from `POST https://postalsys.com/licenses/ci` with the `EE_CI_LICENSE_TOKEN` secret (`src/license.ts`) and passes its `file` to the build as `EENGINE_PREPARED_LICENSE`. The license file is a secret: mask it (`githubMaskCommands()`) and never print it. Minting happens before the no-egress guard; nothing else in a hermetic run may reach the internet. Without the token, the scenarios that need running workers are skipped and counted in the summary, never failed or silently passed. A scenario that needs a limited license (the Developer plan or Starter, with an account cap, one worker of each kind and forced error reports) starts its instance with `licenseTier`, which asks `/licenses/ci` for a license of that tier (cached apart from the unlimited one); `scenarios/limited-license.test.ts` is the one that does.

## Commands

- `npm test`: the suite (`node --test` on the TypeScript sources; Node strips the types, so no build step).
- `npm run lint`: ESLint and the type check (`tsc`, no emit).
- `npm run format` / `npm run format:check`: Prettier, 160 columns, 4 spaces, single quotes.
- `npm run update`: refresh dependencies. Dependencies are pinned to exact versions.

## Code rules

- TypeScript that Node can run by stripping types: `erasableSyntaxOnly` (no enums, no parameter properties, no namespaces). Relative imports carry the `.ts` extension.
- Node 22.19 is the minimum, as for EmailEngine. CI runs 22.19.0 and 24 on Linux x64 and Windows x64, and macOS arm64 is run locally, so no shelling out to Unix tools and no platform-specific paths.
- Never use em or en dashes, or emojis, anywhere.
- Actions are pinned to commit SHAs with a version comment; Dependabot keeps them current.
- No AI attribution lines (Co-Authored-By, "Generated with") in commits or pull requests.
