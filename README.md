# EmailEngine conformance suite

A black-box conformance suite for [EmailEngine](https://github.com/postalsys/emailengine). It runs unchanged against any EmailEngine build, given only the command that starts it, and checks every externally observable behavior: the REST API, webhooks, the IMAP, Gmail API and Microsoft Graph backends, sending, the SMTP server, the IMAP proxy, the admin UI, MCP, configuration, metrics, logs, the requests EmailEngine makes to the servers it talks to, and the data it keeps in Redis.

The Node.js build is the reference implementation while the suite is built. Each EmailEngine repository pins a release of this suite in its CI.

**Status:** early. The runner, fixtures and scenarios arrive in phases; see the plan in the EmailEngine repository.

## Running

Requires Node.js 22.19 or newer and a Redis server.

```
npm ci
EE_SUT_CMD="node /path/to/emailengine/server.js" \
EE_SUT_REDIS="redis://127.0.0.1:6379/14" \
npm test
```

- `EE_SUT_CMD`: the command that starts the build under test, a `node` command or a binary.
- `EE_SUT_REDIS`: a Redis URL with a database number. The suite flushes that database, so never point it at data you want to keep.
- `EE_CI_LICENSE_TOKEN`: optional. Postal Systems CI only. Without it, the scenarios that need a licensed instance (running workers) are skipped and the summary says how many.

## License

Licensed under the [EmailEngine License Agreement](LICENSE_EMAILENGINE.txt). The agreement applies to this suite as part of EmailEngine. Running the suite to develop, test or verify EmailEngine builds is permitted, and does not need a license key of your own.
