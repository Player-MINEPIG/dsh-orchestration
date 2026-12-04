# DSH browser origin behind Cloudflare Access

The optional loopback entry preserves DSH authentication and request metadata. After an Access cross-site redirect, it serves a static click-through page only for a body-free, query-free `GET /` with `Sec-Fetch-Site: cross-site`, `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`, and no Origin. Its relative `/` link creates an explicit same-origin navigation to DSH. It uses no script, redirect, credential bridge, or automatic retry. All other HTTP requests and WebSocket upgrades retain DSH's admission checks.

The entry listens only on `127.0.0.1`, accepts one configured public Host, and forwards to one literal HTTP address assigned to the same machine. HTTP bodies and WebSocket traffic stream with backpressure. Every response is `no-store`. It has no request logging, observation API, or persistent request data.

Example operator configuration (non-secret):

```json
{"publicHost":"dsh.minepig.top","upstream":"http://100.85.216.39:3080","port":3082}
```

Install `web-origin.mjs` as `/usr/local/libexec/dsh-web-origin.mjs`, the configuration as `/etc/dsh-web-origin/config.json`, and the service example as `/etc/systemd/system/dsh-web-origin.service`. The example pins the existing AWS Node.js 24+ executable. For another approved installation or a runtime upgrade, set the bind source to the approved executable path reported by `readlink -f "$(command -v node)"`. The service runs as a dynamic user with a read-only executable mount and no home access. Keep the script/config root-owned and readable by the service; they contain no credentials. Verify the unit before `systemctl enable --now dsh-web-origin.service`.

In the remotely managed Tunnel, set the Web hostname upstream to `http://127.0.0.1:3082`, HTTP Host Header to the exact public Host, and preserve required Access JWT verification, team, and Web application audience. Preserve the execution protocol deny route and independent node hostname. Keep the existing DSH bind and private login route unchanged. New browsers still complete DSH's official pairing from an already authenticated device. Access login does not grant a native DSH session.

Run `node --test tests/management/cloudflare-web-origin.test.mjs`. On the real host, verify the special navigation gets the static page, the explicit same-origin click gets the native authentication page, wrong Host/Origin remain denied, private access reconnects, and paired public HTTP/WebSocket traffic works. Never collect cookies, JWTs, request query strings, or bodies as evidence.

Rollback: point only the Web hostname upstream back to its prior DSH HTTP origin, preserving the Access settings. Then stop/disable `dsh-web-origin.service`. The Access cross-site return will again encounter the native admission fence, while the private entry continues to work. Do not delete or modify DSH credentials, profile, ledger, sessions, or execution-node configuration. The local service can remain stopped for a reversible rollback. Remove any temporary diagnostic service and port after validation.

## AWS connector and local token input

Install `cloudflared` from the [official signed package repository](https://pkg.cloudflare.com/). The independently named `cloudflared-dsh.service.example` uses the official remotely managed [`--token-file`](https://developers.cloudflare.com/tunnel/reference/run-parameters/#token-file) option through systemd `LoadCredential`; the source file stays root-owned, mode 0600, under `/etc/cloudflared-dsh`. Create that directory with mode 0700. Install the unit as `/etc/systemd/system/cloudflared-dsh.service`, and keep it stopped until its token has been entered and the owner-only Access application is configured. Do not use a Quick Tunnel.

Install `store-tunnel-token.py` as root-owned executable `/usr/local/sbin/dsh-cloudflared-token`. The user runs `sudo /usr/local/sbin/dsh-cloudflared-token` in an interactive AWS SSH terminal and pastes either the Tunnel token alone or the single official `sudo cloudflared service install <token>` line. The helper reads hidden input, strictly parses that prefix without executing it, refuses non-interactive input or replacement of an existing token, and atomically stores the token locally. It does not start the connector. No token belongs in shell arguments, environment variables, the repository, chat, screenshots, or logs.

After the user has stored the token, check only root ownership, mode 0600 and nonzero file size, then enable/start the dedicated connector. Its unit contains only a credential file path, uses a dynamic service identity, disables core dumps and process output, and leaves other services untouched. Use the connector's local `/ready` endpoint and the official Cloudflare dashboard for readiness; do not inspect credentials or debug command-line endpoints. Stop/disable only `cloudflared-dsh.service` to roll back this connector. Keep its root-only token and the original DSH services for a reversible recovery.
