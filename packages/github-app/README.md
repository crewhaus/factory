# @crewhaus/github-app

Each Home's own GitHub App. Home registers a private app for every account or organization
you connect, keeps its key in this computer's keychain (or a private file where there is
none), and gives a harness a token for one repository that lasts at most an hour.

- **Manifest flow.** `buildManifest` describes the app (`public: false`, permissions from a
  preset), `formTarget` is where the form posts, and `convertManifest` exchanges GitHub's
  single-use code for the app's id, key and secrets.
- **Presets.** `read` asks for `metadata, contents, issues, pull_requests, checks, actions:
  read`; `propose` adds `contents, pull_requests: write`; `issuesWrite` adds `issues: write`.
  No other permission is ever asked for.
- **App tokens.** `appJwt` signs a ten-minute App JWT (RS256) from GitHub's PKCS#1 key.
- **Secrets.** An app's key, webhook secret and client secret are stored under the app's
  connection id (`appSecretName`), because each GitHub server numbers its own apps.
- **Leases.** `refreshLeases` mints an installation token per binding, narrowed to that one
  repository and to the binding's scope, and writes it under the harness
  (`.crewhaus/run/control/keys/codehost/<binding>.json`, 0600). The bundle side reads leases
  through `@crewhaus/tool-codehost/credentials`.
- **Home's record of them.** Home keeps every lease's token that has not expired in its own
  secret store, beside the app's key, recorded by harness and binding in
  `connections/github-tokens.json` (0600, no token in it). Everything about a lease is decided
  from Home's own records; the file under the harness is what the harness reads. A new token
  replaces the old one and the old one is revoked. A bind that changes the scope, the
  connection or the repository ends the old token in the same command, and unbinding, retiring
  and disconnecting end it whatever the harness's file says. A token that arrives after its
  binding ended is revoked and written nowhere. `endLeases` sends a revoke only to the server
  of the app's own record, and calls a token ended only when GitHub confirmed it; any other is
  named with the time it stays valid until, and is asked for again until then. A token is on
  that record, marked as one that is to end, before its value is stored, so a mint that stops
  half-way leaves nothing Home does not know of. A token under a removed connection,
  installation or app ends whatever the other records say; one passed over because a record
  cannot be read is named the same way, with the reason.
- **Webhooks.** `verifyGithubSignature` checks `X-Hub-Signature-256`; `parseDelivery` reads
  structure only; `githubConsumers` dispatches a delivery to registered consumers.
- **Flows.** `startFlow` returns a single-use state, stored as a digest for an hour, and a
  value for a cookie of the flow's own in the browser that started it (`flowCookie`,
  HttpOnly). `takeFlow` uses the state once, for its purpose and Host, and only with that
  browser's cookie. Home answers a path of its own rather than GitHub's address, so the state
  is in no answer, receipt or log. GitHub sends people back to the address an app was created
  at, so that address is kept with the app: `wayBackOf` says whether a flow started at Home's
  address can come back, and asks GitHub for the app's homepage when the record names another;
  `recordWayBack` records an app its owner moved.
- **Home.** `createAppRecord`, `completeConversion` and `storeConverted` record an app as
  it is created; `syncApp` keeps its installations and their repositories in step with
  GitHub, once each however many syncs run (`seeApp` asks, `recordApp` writes, and
  `whatIsNew` says whether there is anything to write). When GitHub lists more than
  `LIST_LIMIT` of something, the sync says so and judges none of them gone; `uncreatedApps` names the apps whose
  flow is over with nothing created, for `endUncreatedApp`; `settleConversions` finishes an app whose key was
  stored and whose record was not, or deletes that key when the app is gone; `disconnectApp`
  removes the records and Home's bindings to them, ends every token under them and deletes the
  app's secrets, naming any secret the store kept. It can be run again by the app's id until nothing is left, and
  `clearRemovedApps` (the sweep's) deletes what a removed app still has in the store;
  `connections/github-cleared.json` lists the apps the store confirmed. The name Home proposes is at most `APP_NAME_MAX` characters, and
  `settingsPageOf` is the app's settings page, or nothing when the address cannot be shown whole.

Every request goes to the GitHub server the owner connected, through
`assertCodehostOrigin`, with redirects refused, a 30-second deadline and capped bodies.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
