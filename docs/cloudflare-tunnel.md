# Cloudflare Tunnel for native DSH Web and signed nodes

The optional public route uses one named Cloudflare Tunnel and separate browser and node hostnames. Publish the node hostname only after a signed task listener and explicit grants exist. The browser hostname serves the complete native DSH Web application. The node hostname serves only the signed task command route. Existing private access stays configured until an operator explicitly migrates it. This repository does not provision DNS, Access applications, credentials or tunnels.

## Identity and protocol

| Entry | Cloudflare Access policy | Application authority |
| --- | --- | --- |
| Browser Web | Allow the intended human identities; require normal interactive login | Native DSH browser authentication and its existing owner permissions |
| Node commands | Service Auth with a separate service token per node | Existing Ed25519 node key, audience, operations, workspace and capability grants |

Use distinct Access application AUDs. Do not add a browser Allow or Bypass rule to the node application. A service token does not grant native Web access. Cloudflare terminates public HTTPS and forwards HTTP to a loopback origin; it can see the HTTP content. This is encrypted transport between hops, not application end-to-end encryption. The DSH versions supported here use standard HTTP and WebSocket. Arbitrary TCP published applications would instead require `cloudflared access tcp` on the client and do not provide a direct browser URL.

Cloudflare's connector validates the Access JWT using `originRequest.access.required`, `teamName` and `audTag` on each upstream rule. The origin ports must remain reachable only through the approved private network or local connector. The optional signed task listener binds loopback only. Local processes on that host remain trusted. Access admission never replaces DSH authentication or task signature verification. Do not point the public route at the historical Tailscale login bridge: that bridge has a different identity contract and reads native credentials from logs.

## Dashboard managed deployment

For an existing remotely managed tunnel, configure its published application routes in the Cloudflare dashboard. The local JSON generator below is an optional alternative, not a required deployment step.

1. Create a self-hosted Access application for the approved Web hostname. Allow only the intended human identities. Record its AUD and the Access team name in device-local configuration.
2. Add that hostname to the named tunnel with HTTP service pointing at the current DSH private origin on the same VPS. Preserve the existing concrete private bind address, port and private proxy route. Add the public authority with `--trusted-host` through the host's existing startup configuration. Preserve all other startup flags and trusted authorities. If an existing private login bridge relies on the startup URL, keep `--public-url` unchanged initially. Validate the new public entry through native browser pairing and recheck the old private bridge before changing the advertised URL. `publicUrl` changes announcements, not request admission, so it is not required for this first step.
3. Enable the route's **Protect with Access** option with `required: true`, the team name and the Web application's AUD. Preserve the public Host. Verify the saved effective route configuration and deny fallback before starting the connector.
4. Install the official `cloudflared` binary and run the remotely managed tunnel with its protected token file. For systemd, use `LoadCredential` and `--token-file`; do not put a tunnel token in command arguments, Git, process output or browser chat. The connector token authorizes a connector; it is different from a node Service Auth token.
5. Leave the node hostname unpublished while the task connection is unconfigured. When explicitly enabled later, add only its exact command path, its loopback task origin, a separate Access application/AUD, and a Service Auth policy selecting the intended node token or an explicitly managed node-only service-token tag. Give each node its own token. Do not select all service tokens or share the human application policy. Reject all other paths and hostnames.

The dashboard must retain per-route Access JWT validation. A local `cloudflared` token does not encode those application policies. Verify them in the dashboard/effective configuration; do not assume the connector being online proves they are active.

On a new browser, pass Access login and use native DSH's sign-in page to request pairing. On a browser already signed in to that same DSH host, open **Settings → Remote connection** and approve only the matching pairing code. The applicant then enters the native application. A login link can also be copied by the user from that settings page. Neither flow requires an agent to retrieve a secret from logs, cookies or files. An existing private cookie remains scoped to its private authority; preserving the private route keeps that signed-in device available to approve the new one.

## Optional locally managed configuration

Store the input outside Git, using the two approved hostnames and real application AUDs. The following values are examples only:

```json
{
  "tunnel": "12345678-1234-1234-1234-123456789abc",
  "credentialsFile": "/etc/cloudflared/named-tunnel.json",
  "teamName": "example-team",
  "webHostname": "web.example.test",
  "nodeHostname": "nodes.example.test",
  "webPort": 3080,
  "nodePort": 3086,
  "webAudience": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "nodeAudience": "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
}
```

Generate a reviewable JSON configuration, which is also valid YAML:

```sh
node scripts/cloudflare/config.mjs /absolute/path/local-input.json > /absolute/path/cloudflared.json
cloudflared tunnel --config /absolute/path/cloudflared.json ingress validate
cloudflared tunnel --config /absolute/path/cloudflared.json ingress rule https://web.example.test/
cloudflared tunnel --config /absolute/path/cloudflared.json ingress rule https://nodes.example.test/dsh-task/v1/commands
```

Omit `nodeHostname`, `nodePort` and `nodeAudience` to generate a browser-only configuration.

The generated rules deny task paths on the browser hostname, expose only the exact command path on the node hostname, and return 404 for all other hosts or paths. Keep each Access validation rule with its matching hostname. Before running the named tunnel, create the approved Access applications and DNS records through the account's normal administration flow. No Quick Tunnel is used.

For a new local deployment, configure the native DSH `webserver` entry to bind `127.0.0.1` and the selected Web port. For an existing private-address deployment, keep its bind and use that approved private origin in the dashboard instead of this local generator. Configure `web-runtime.publicUrl` to `https://web.example.test/` and add the public authority to `connection.trustedHosts`. Preserve the entries' other configuration keys and existing private trusted hosts: a Cordis patch replaces a row's whole config. `publicUrl` advertises the entry; `trustedHosts` admits its Host while preserving same-origin checks. The connector retains the public Host. Do not rewrite Origin to bypass a refusal. Existing private proxies can reach the same loopback listener if their approved route is retained and tested before switching the bind address.

Native DSH authentication remains enabled. The user can approve native browser pairing or use an official newly issued authenticated entry for that public authority; an existing private-host cookie belongs to a different authority. Obtain this through the host's supported authentication flow. Do not recover it from logs, cookies or credential files. An unauthenticated public request passing Access can still return native 401 until that authentication is complete.

## Optional signed node route

The remote plugin's signed mode can select a dedicated loopback listener instead of sharing the native Web listener:

```yaml
authMode: ed25519
exposeHttp: true
routePath: /dsh-task/v1/commands
signedLoopbackListener:
  port: 3086
  host: nodes.example.test
```

The generated and dashboard ingress examples use `/dsh-task/v1/commands`. If an existing remote entry uses another `routePath`, edit the node ingress regular expression to match that exact path and keep the executor endpoint consistent before enabling it.

Keep the existing `nodeId`, `audience`, `statePath` and explicit `peers` grants. The listener binds only `127.0.0.1`, requires the configured Host, rejects browser Origin headers, and does not serve native Web assets or APIs. Signature authentication works without an owner browser cookie. This option requires a central host with signed mode and configured peers. It cannot be combined with `trusted-network` on the same remote entry.

An executor keeps its existing signing identity and can opt into Access headers:

```yaml
authMode: ed25519
coordinator:
  endpoint: https://nodes.example.test/dsh-task/v1/commands
  audience: task-coordinator
  authMode: ed25519
  keyId: existing-node-key-id
  privateKeyEnv: DSH_EXISTING_NODE_KEY
  panelUrl: https://web.example.test/
  cloudflareAccess:
    origin: https://nodes.example.test
    clientIdEnv: DSH_CF_ACCESS_CLIENT_ID
    clientSecretEnv: DSH_CF_ACCESS_CLIENT_SECRET
```

Supply existing secrets through the host service's protected environment. Configuration contains references only. The client sends Access credentials only to the exact configured HTTPS origin and refuses redirects. A connection check aimed at another origin fails before sending credentials. Reload the affected idle remote plugin after changing the environment; credentials are captured for that activation. Keep the prior service token valid during a planned rotation until the new activation is verified, then revoke it. Expired or revoked credentials fail closed; they never trigger another route or identity mode.

Exact-address `trusted-network` uses the real source IP as identity and deliberately rejects proxy headers. Cloudflare cannot preserve that contract. Migration requires an explicit node signing identity and equivalent grants; compare them before enabling. Keep the old config and recovery database. Pause or drain actual work first. Do not turn on the scheduler, auto-execution or existing nodes as part of installing this support. Do not reuse an old pending command under a new destination or authentication binding. Rollback restores the previous configuration and the original route; preserve both histories.

## Acceptance and rollback

First run isolated checks:

```sh
npm run build
node --test packages/task-system/test/remote/http-carrier.test.mjs tests/management/cloudflare-config.test.mjs
node scripts/cloudflare/verify-native-web.mjs /absolute/path/to/official-alpha3-runtime
```

Then check the approved real entry from a fresh browser: Access login, native DSH login, native page/assets, same-origin RPC and WebSocket, reconnect, and the retained private entry. Check that another identity is denied. A loopback test cannot establish real Access, DNS or mobile reachability.

Before any node migration, validate schema loading and a disposable signed executor through the public node route: missing/revoked service token, wrong key/audience/operation/workspace, denied native Web paths, successful heartbeat and authorized task result, then reconnect without duplicate execution. Use an isolated ledger and fixture model. A production node must not run a synthetic acceptance task in its real business ledger.

To roll back only public access, stop the new named tunnel connector and restore the previous Web bind/public URL and private proxy route if those changed. To roll back node migration, stop or drain that optional remote connection and restore its saved configuration. Keep task ledgers and recovery records. Remove DNS and Access changes only through the account's approved administration flow. Do not alter other Tunnel ingress rules or Tailscale routes.

## Verified scope

Local checks exercise the real signed transport, TLS validation, credential binding, ingress generation, and denial paths. Public Cloudflare Access, actual DNS, device identity login, native public authentication and mobile reachability require the approved real configuration and are separate acceptance results. A running connector or HTTP 200 alone does not establish them.

Protocol references: [Cloudflare published application protocols](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/protocols/), [Cloudflare origin and Access parameters](https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/configure-tunnels/origin-parameters/), and the installed official DSH `@deepseek-ai/dsh-host-webserver`, `@deepseek-ai/dsh-client-connection` and `@deepseek-ai/dsh-host-authentication-token` alpha.3 source.

## Device approval in task settings

1. In the central host’s collaboration settings, enable the existing signed listener. A new empty signed configuration can accept pairing proofs when explicitly enabled. It has no task grants. Keep the exact HTTPS command route and Service Auth policy described above. Create a [separate service token](https://developers.cloudflare.com/cloudflare-one/access-controls/service-credentials/service-tokens/) for the applicant and explicitly allow it on the node application.
2. Select **添加设备连接**. Share the node URL, audience and single-use code privately. Issuing another code invalidates its predecessor. The code and the subsequent review each expire after five minutes. Restarting the listener clears pending invitations.
3. On the new device select **连接远端中央服务**, save and open **使用配对码连接中央服务** over HTTPS or localhost. Check the destination before submitting the device token. The plugin generates an Ed25519 key locally. Protect the private device-keys directory beside the recovery store and its backups. Files contain the token and private key in plaintext with owner-only POSIX permissions. Existing environment-based deployments retain their original references.
4. Refresh applications on the central host. Compare the complete public key fingerprint and node ID on both devices before approving. Duplicate identities cannot replace an existing device. Approval gives only executorIdentity and demandRead. Expand a device to change additional operations. Session return requires sessionMessages and sessionMessageReply. Execution needs claim, lease maintenance, submission and receipt operations plus applicable workspaces, models and local execution policy.
5. Select **检验连接** on the applicant. Check both bootstrap and board reads. The test leaves the connection paused and creates no task. Resume explicitly when ready. For revocation, remove the device, save the changes and separately revoke its Cloudflare token. Native DSH browser sign-in does not approve a task device.
