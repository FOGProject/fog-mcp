# Test fixtures

Each file is an answer of a real FOG server, as `{ status, headers, body }`.
`headers` keeps only the headers the tests need. `scripts/capture-fixtures.js`
sends the requests and writes the files, so it is the list of which request
made which file.

They were captured on 2026-12-22 through `/fog/api/v2`, from the scratch FOG
of [FOGProject/fog-sdk](https://github.com/FOGProject/fog-sdk)
(`ci/scratch-fog`) with the location plugin installed. It ran FOGProject/fogproject
commit `1d7c46a22be6ff32e4734d49a45c176a0b2481d4`.

Three files are not a plain copy:

- `openapi.json` is the served document, cut to the resources the tests use,
  their 2xx answers, and the components these refer to.
- `openapi-secrets.json` (cut the same way) and `webhook-created.json` come from
  commit `efdb6c6d152dad5164e74ca5863cc4c27aadd92c` of the fogproject branch
  `feat/v2-secret-routes`, which was not merged then. It adds the v2 operations
  whose answer holds a secret one time. The secret in `webhook-created.json` is
  replaced by an example.

FOG withholds credential fields from these answers. The masking test adds some
by hand, and says so.
