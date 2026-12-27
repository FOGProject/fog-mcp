# Test fixtures

Each file is an answer of a real FOG server, as `{ status, headers, body }`.
`headers` keeps only the headers the tests need. `scripts/capture-fixtures.js`
sends the requests and writes the files, so it is the list of which request
made which file.

They were captured on 2026-12-27 through `/fog/api/v2`, from the scratch FOG
of [FOGProject/fog-sdk](https://github.com/FOGProject/fog-sdk)
(`ci/scratch-fog`) with the subnetgroup and ldap plugins installed. It ran
FOGProject/fogproject commit `fced4a951d2a71125446781b8790f5c0054ec401`
(branch `working-1.9`).

These files are not a plain copy:

- `openapi.json` is the served document, cut to the resources the tests use,
  their 2xx answers, and the components these refer to.
- `webhook-created.json`, `boot-pin-created.json` and `agent-token-created.json`
  hold an example in place of the one-time secret.

FOG withholds credential fields from these answers. The masking test adds some
by hand, and says so.
