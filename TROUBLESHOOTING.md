# Troubleshooting

Start with the doctor — it checks every layer in order and names the broken one:

```bash
npm run doctor
```

```
bridge          ok            или "fail: Мост недоступен по адресу …"
protocol        ok
extension       ok            или "not connected"
contentScript   ok            или "fail: …"
permissions     debugger granted
```

Exit codes: `0` everything works, `1` something in the browser chain is broken,
`3` the bridge is not running.

## The panel says «нужно разрешение»

Chrome gives `debugger` only from a user gesture. Press **Разрешить управление**;
if Chrome does not show its prompt, a tab opens with the same button — click it
there. Without the permission everything still works, but clicks are synthetic
DOM events and `fullPage` screenshots fail.

## `NO_EXTENSION` (HTTP 503)

The bridge is up, the extension is not connected to it.

1. Is the extension loaded and enabled in `chrome://extensions`?
2. Open the service worker console: look for `WebSocket` errors.
3. The extension reads the token itself from `/pair/token`. If the bridge was
   restarted with a different port, reload the extension.

## `start.bat` prints «is not recognized as an internal or external command»

The file lost its CRLF line endings or picked up non-ASCII text. `cmd.exe`
parses batch files as bytes. Restore from git (`git checkout -- start.bat`) or
re-download the release archive; `npm run lint` fails if it happens again.

## Everything is slow or times out

* The service worker sleeps after ~30 s idle. The extension keeps it awake with
  an alarm; if you see gaps, check `chrome://serviceworker-internals`.
* A single CDP call on a heavy page (10k nodes) can take a second. `read_page`
  with `maxRefs` limits the extraction cost.
* Large screenshots travel as base64 in one frame: 1 MiB is roughly 0.7–1.0
  MiB/s over a remote tunnel. Use `format: 'jpeg', quality: 60` for previews.

## `STALE_REF`

The element is gone or the document was replaced. Run `read_page` again and use
the new refs. This is expected on SPAs that re-render.

## `POLICY_DENIED`

A policy rule forbids the tool. Check the settings page: `policy` and
`domainPolicy` in `chrome.storage.local`, plus `blockedHosts`.

## Cross-origin iframe or closed shadow root

Refused with `PERMISSION_DENIED` / `UNSUPPORTED`. The browser's own security
model is not bypassed; open the frame's URL in its own tab instead.

## The bridge port is taken

```bash
npm run bridge -- --port 8790
BROWSER_AGENT_URL=http://127.0.0.1:8790 npm run doctor
```

Reload the extension afterwards so it pairs with the new port.

## Nothing works and none of the above helps

Open an issue with: `npm run doctor` output, `node --version`, Chrome version,
and the service worker console lines around the failure. Do not paste tokens or
cookies.
