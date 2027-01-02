# Using your sessions from the web app (app.threadbase.sh)

The Threadbase web app at **https://app.threadbase.sh** runs in a browser, so it can reach your streamer only if the streamer says it may.
Out of the box it does not: browser CORS is **off by default**, and the app's pairing screen fails with *"Could not reach that server"* even though the streamer is running and the tunnel is up.
The native mobile app is unaffected, because it sends no `Origin` header.

This guide allows the web app and makes sure the pairing link carries an address a browser can open.

## Connect Threadbase Desktop

On the same Mac, use `http://127.0.0.1:8766` with the streamer's actual port.
You can skip the tunnel and public address steps below.
The packaged app uses `tauri://localhost` in both release and debug builds.
The development window uses `http://localhost:8081`, which needs browser CORS separately.

Fresh configurations created by `serve` or `set-key` include `desktop_cors: true` in `~/.threadbase/server.yaml`.
If the file already exists, an upgrade leaves it alone.
For an existing setup, run the following on the streamer host.

```bash
tb-streamer desktop enable
tb-streamer desktop status
```

`status` reads the configuration in the current shell.
The running process picks up changes [after a restart](#apply-it), which can interrupt live sessions.
Use `tb-streamer desktop disable` and restart to revoke the origin, even if you previously listed it in `browser_cors`.
Both commands preserve the web origin list.
An explicit `browser_cors: false` blocks all origins, including desktop.
If set, `THREADBASE_ALLOW_BROWSER_CORS` takes precedence over `browser_cors`, so check the service environment too.

To check the running streamer's pairing endpoint without using a token, run this on the Mac.

```bash
curl -si -X OPTIONS http://127.0.0.1:8766/api/pair/exchange \
  -H 'Origin: tauri://localhost' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: content-type'
```

Expect `204` with `Access-Control-Allow-Origin: tauri://localhost`.
A `403` means the running streamer still rejects the origin.
Once the check passes, pair with `tb-streamer pair`.
Other Tauri apps can share this origin, so protected requests from it still need credentials even with `--local-no-auth`.

## Before you start

- The streamer must be reachable over **HTTPS** from the internet (a tunnel, funnel or reverse proxy — see [remote-access](remote-access/README.md)).
  An `https://` page cannot call a plain `http://` server; the browser blocks it as mixed content.
- Run the steps below **on the machine that runs the streamer**.

## Set your public address

Skip this if `~/.threadbase/server.yaml` already has a `public_url:` line with your HTTPS address.

`tb-streamer pair` puts one address in the pairing link, and without `public_url` it is the machine's local one, such as `http://192.168.1.5:8766`.
A browser blocks that address, so pasting the link into the web app fails even when the tunnel works.
Add your own HTTPS address to `~/.threadbase/server.yaml`, unquoted:

```yaml
public_url: https://tb.example.com
```

Use the file rather than `THREADBASE_PUBLIC_URL`: `tb-streamer pair` reads only the file.
Don't put a temporary tunnel address here: it changes on every run, and the next pairing link would point nowhere.

Then allow the web app with one of the two options below.

## Option 1 — run the script

```bash
bash scripts/allow-web-app.sh
```

That adds `https://app.threadbase.sh` to `browser_cors:` in `~/.threadbase/server.yaml`.
It keeps any origins you already listed, does nothing if the origin is already there, and saves a `server.yaml.bak-<timestamp>` copy first.
Pass another origin as the argument to allow a self-hosted build of the web app: `bash scripts/allow-web-app.sh https://web.example.com`.

It does not restart the streamer — see [Apply it](#apply-it).

## Option 2 — edit `server.yaml` yourself

Open `~/.threadbase/server.yaml` and add one line:

```yaml
browser_cors: https://app.threadbase.sh
```

To allow more than one origin, separate them with commas and no spaces:

```yaml
browser_cors: https://app.threadbase.sh,https://web.example.com
```

Rules the streamer is strict about:

- The value is the exact **origin**: `https://` + host (+ port), with **no trailing slash and no path**. `https://app.threadbase.sh/` does not match.
- Write it **unquoted**.
- Do not leave a commented `# browser_cors: …` line above the real one — the streamer reads the first `browser_cors:` it finds in the file, comments included.
- Listing any origin also allows the local dev origins (`http://localhost:8081`, `:19006`, `:3000`).

Prefer an environment variable on a supervised install where you do not want to touch the file?
`THREADBASE_ALLOW_BROWSER_CORS=https://app.threadbase.sh` does the same and **wins over** `server.yaml`.

## Apply it

The streamer reads these settings at boot, so restart it:

```bash
tb-streamer service restart
```

**A restart ends live sessions.**
Do it when nothing is running that you care about; `idle` sessions keep their history and can be resumed afterwards.

## Check that it worked

Replay the preflight request the browser sends, with your own hostname:

```bash
curl -si -X OPTIONS https://tb.example.com/healthz \
  -H 'Origin: https://app.threadbase.sh' \
  -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: authorization'
```

- `HTTP/2 204` with `access-control-allow-origin: https://app.threadbase.sh` — allowed. Run `tb-streamer pair` for a fresh link and pair from the web app.
- `HTTP/2 403` with no `access-control-allow-origin` — the origin is not allowed yet. Recheck the value against the rules above, and that the streamer restarted.

If you put **Cloudflare Access** in front of the tunnel and the check still returns 403 after a restart, Access may be answering the preflight itself.
Browsers send preflights without credentials, so the Access policy needs a bypass for the `OPTIONS` method.
See [remote-access/cloudflare.md](remote-access/cloudflare.md).

## Security note

Allowing an origin does not open the streamer: every request still needs the `Authorization: Bearer <api_key>` header, and the API key is what protects your sessions.
`browser_cors:` only lets a web page from that origin *attempt* an authenticated request, so list only origins you trust.

See also: [Troubleshooting → Browser clients](../troubleshooting.md#browser-clients-expo-web).
