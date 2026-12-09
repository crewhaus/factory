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
- **Leases.** `refreshLeases` mints an installation token per binding, narrowed to that one
  repository and to the binding's scope, and writes it under the harness
  (`.crewhaus/run/control/keys/codehost/<binding>.json`, 0600). The bundle side reads leases
  through `@crewhaus/tool-codehost/credentials`. `releaseLease` revokes and deletes one.
- **Webhooks.** `verifyGithubSignature` checks `X-Hub-Signature-256`; `parseDelivery` reads
  structure only; `githubConsumers` dispatches a delivery to registered consumers.
- **Flows.** `startFlow` returns a single-use state whose digest only is stored for an hour;
  `takeFlow` uses it once, for its purpose and Host.

- **Home.** `createAppRecord`, `completeConversion` and `storeConverted` record an app as
  it is created; `syncApp` keeps its installations and their repositories in step with
  GitHub; `removeInstallation` and `disconnectApp` revoke every lease under them and remove
  the records and the app's secrets.

Every request goes to the GitHub server the owner connected, through
`assertCodehostOrigin`, with redirects refused, a 30-second deadline and capped bodies.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
