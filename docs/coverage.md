# Coverage manifest

`coverage/manifest.json` lists every item of EmailEngine's published surface and says how the suite covers it:

- `covered`: by the scenarios named in `scenarios`, which have to exist.
- `planned`: by the plan phase in `phase` (1 to 7), until a scenario covers it.
- `dropped`: not verified, for the reason in `reason`.

`npm test` fails when an item of the surface has no entry, when an entry names an item the surface no longer has, or when an entry lacks what its status needs.

## Where the items come from

Most items come from `fixtures/emailengine/surface.json`, which EmailEngine generates itself (`test/conformance-surface-test.js` in `postalsys/emailengine`):

| Prefix     | Item                                                                                                                                                                                                       |
| ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `route:`   | Every route the API port serves: `/v1`, the admin UI and the rest (`/health`, tracking, OAuth callbacks). Routes that exist only in some configurations carry `conditional` (`mcp`, `sso`) in the fixture. |
| `event:`   | Every webhook event, including `test`, which only the "Test webhook" actions send.                                                                                                                         |
| `setting:` | Every key `POST /v1/settings` takes, marked `privileged` or `hidden` (deprecated) in the fixture.                                                                                                          |
| `env:`     | Every environment variable `ENVIRONMENT.md` documents.                                                                                                                                                     |
| `cli:`     | Every CLI command and subcommand; the fixture names the command without one `(server)`.                                                                                                                    |

Two kinds of item are the manifest's own:

| Prefix     | Item                                                                                   |
| ---------- | -------------------------------------------------------------------------------------- |
| `area:`    | The feature areas of the plan's coverage table.                                        |
| `runtime:` | The Node runtime items. Each carries a `decision`: `keep`, `map`, `drop` or `replace`. |

## When EmailEngine's surface changes

```
npm run sync-surface -- ../emailengine
```

copies the fixture, records the commit it came from in `fixtures/emailengine/source.json`, and lists the entries to add or remove. `npm run coverage` prints the counts by status and phase.
