# EmailEngine conformance suite

A black-box conformance suite for [EmailEngine](https://github.com/postalsys/emailengine). It runs unchanged against any EmailEngine build, given only the command that starts it, and checks every externally observable behavior: the REST API, webhooks, the IMAP, Gmail API and Microsoft Graph backends, sending, the SMTP server, the IMAP proxy, the admin UI, MCP, configuration, metrics, logs, the requests EmailEngine makes to the servers it talks to, and the data it keeps in Redis.

The Node.js build is the reference implementation while the suite is built. Each EmailEngine repository pins a release of this suite in its CI.

**Status:** early. The runner, fixtures and scenarios arrive in phases; see the plan in the EmailEngine repository.

## Running

Requires Node.js 22.19 or newer and a Redis server.

```
npm ci
EE_SUT_CMD="node /path/to/emailengine/bin/emailengine.js" \
EE_SUT_REDIS="redis://127.0.0.1:6379/14" \
npm run scenarios
```

`npm test` runs the suite's own unit tests, which need no build.

- `EE_SUT_CMD`: the command that runs the build under test, a `node` command or a binary. Scenarios also run its CLI commands through it (`tokens issue`, `password`), so point it at `bin/emailengine.js`, not `server.js`, which starts the server whatever it is given.
- `EE_SUT_REDIS`: a Redis URL with a database number. The suite flushes that database, so never point it at data you want to keep.
- `EE_SUT_REDIS_SECOND`: optional. The database for a second build, in scenarios that run two installs side by side; by default the one after `EE_SUT_REDIS` on the same server. Flushed the same way.
- `EE_CI_LICENSE_TOKEN`: optional. Postal Systems CI only. Without it, the scenarios that need a licensed instance (running workers) are skipped and the summary says how many.

## Upgrade tier

`scenarios/upgrade-snapshot.test.ts` starts the build under test on Redis data an earlier build wrote, from every snapshot in `snapshots/`, and checks that it carries on: the account syncs without repeating known messages, everything reads back unchanged, queued work goes out (a delayed message, a failed one retried, waiting entries of paused queues, and a delivery the recording build was cut off in the middle of), completed queue entries are kept, a finished export is served decrypted with the messages it held, and the stored admin password with its TOTP seed, the stored passkey and the stored session work. A snapshot recorded before one of these parts existed has no expectation for it, and its replay skips that part. `goldens/key-schema.json` is the key schema of the newest snapshot; an older snapshot may lack a key a later release added, but never carries one the golden does not list.

To add a snapshot, record one against the build that should write it:

```
UPDATE_SNAPSHOT=1 SNAPSHOT_NAME=2.92.0 EE_SUT_CMD="node /path/to/that/build/bin/emailengine.js" \
EE_SUT_REDIS="redis://127.0.0.1:6379/14" EE_CI_LICENSE_TOKEN=... \
node --test scenarios/upgrade-snapshot.test.ts
```

Without a CI license at hand, run the Record snapshot workflow (`gh workflow run record-snapshot.yml -f ref=v2.93.0 -f name=2.93.0`) and commit the snapshot and key schema it uploads. `SNAPSHOT_NAME` defaults to the version the build reports. Record every snapshot again when the recording script gains a step, so the key schema stays comparable. A snapshot is committed, so the recording leaves out the license, stack traces and job locks, and stores the export directory as a placeholder; check a new one for anything of the machine that recorded it. Its TOTP seed and passkey are test credentials of a throwaway instance.

## License

Licensed under the [EmailEngine License Agreement](LICENSE_EMAILENGINE.txt). The agreement applies to this suite as part of EmailEngine. Running the suite to develop, test or verify EmailEngine builds is permitted, and does not need a license key of your own.
