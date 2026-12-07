# openwrt-luci-demo-webui

The real, unmodified [LuCI](https://github.com/openwrt/luci) web interface, served by a fake OpenWrt backend so it runs on any machine without a router.

The browser gets upstream LuCI's own JavaScript, CSS and views. A small Node server stands in for the device side: the ucode dispatcher, uhttpd's ubus endpoint, rpcd, netifd, iwinfo, dnsmasq and cgi-io. It answers with simulated data from a fictional dual-band router.

## Quick start

```sh
mise install        # Node LTS, pinned in mise.toml
mise run dev        # fetches LuCI into vendor/ on first run, then serves on :8080
```

Open <http://localhost:8080/> and log in as `root` with any password.

You can use npm without mise: `npm run setup`, then `npm run dev`. This needs Node 22 or newer and git.

## Docker

```sh
docker run --rm -p 8080:8080 ghcr.io/wiiaam/openwrt-luci-demo-webui:latest
# or build it yourself:
docker build -t luci-demo .
docker run --rm -p 8080:8080 luci-demo
```

The [Docker image workflow](.github/workflows/docker.yml) publishes multi-arch images (amd64, arm64) to GHCR: `latest` and the commit SHA on every push to `main`, and version tags for `v*` git tags. Pull requests only build.

The image fetches the pinned LuCI revision at build time (`--build-arg LUCI_REF=<sha|branch>` picks another), runs as the unprivileged `node` user, and listens on `0.0.0.0:8080` inside the container. All the variables under [Configuration](#configuration) work with `-e`, for example `-e LUCI_PASSWORD=admin -e TRUST_PROXY=1`.

The default read-only mode writes nothing, so the container can run with `--read-only`. For persist mode, mount a volume at the state directory: `-v luci-state:/var/lib/luci-demo` and append `--persist` to the command (`docker run … luci-demo node server/main.js --persist`).


All 38 pages from luci-mod-status, luci-mod-network, luci-mod-system and luci-app-firewall load without errors, with plausible live data:

- **Status:** the overview (system, memory, storage, port status, upstream, DHCP leases, wireless, stations), routes, nftables, system and kernel logs, processes, and the realtime load, bandwidth, wireless and connection graphs (counters tick every second).
- **Configuration:** editing works as on a real device. Changes are staged per session, the "Unsaved changes" counter works, and Save & Apply runs the full checked apply. The change rolls back after 90 seconds if it is never confirmed. Revert, Save and "Apply unchecked" also work.
- **The device follows its config:** status pages are derived from the committed UCI. Rename the host, change the LAN IP or add a Wi-Fi interface and the overview, interfaces and wireless pages reflect it.
- **Extras:** backup download (a real `.tar.gz` of the current config), diagnostics (ping, traceroute, nslookup), startup scripts, crontab, SSH keys, LEDs and mount points.

Firmware flashing, reboot and factory reset are accepted and logged, but do nothing.

## Read-only by default

Visitors can edit and apply anything, but the device itself never changes. Each login session works on its own private copy of the configuration:

- Applied changes take effect in that session: status pages, menus and the hostname all follow them.
- Other sessions never see them. Logging out, the session expiring (after an hour idle) or restarting the server throws them away.
- Nothing is written to disk. File edits (crontab, SSH keys), enabling or disabling startup scripts, password changes and reboots are scoped the same way. A password change is accepted but ignored, so one visitor can't lock others out.

To make changes global and keep them across restarts, start with `--persist` (or `LUCI_DEMO_PERSIST=1`). Committed config is then saved to `.state/etc/config/`.

## Hosting publicly

The server never runs commands or reads files outside its own directories. Every shell command the UI triggers (ping, sysupgrade, backup restore, init scripts) is answered with canned output, and uploads are counted and hashed but never stored or unpacked. Files are only read from `vendor/luci/*/htdocs` and `data/`, and only written in `--persist` mode.

Built-in protections:

- **Session isolation** (the default read-only mode): nothing one visitor does is visible to another.
- **Limits:** request bodies are capped at 1 MiB (uploads at 64 MiB, four at a time), staged changes and written files per session are capped, and at most 1,000 sessions are kept. Expired sessions are swept, and the least recently used are evicted.
- **Downloads** are always served as `application/octet-stream` attachments, so files a visitor writes can't be rendered as HTML on your domain.
- **Headers:** CSP, `nosniff`, framing protection, and login posts from other origins are refused.

Deployment checklist:

- Run it behind a TLS reverse proxy, with `HOST=127.0.0.1` and `TRUST_PROXY=1` so the session cookie is marked `Secure`. The proxy must pass the original `Host` header through (e.g. nginx `proxy_set_header Host $host;`), or logins will be rejected as cross-site.
- Never use `--persist` publicly: any visitor could then change the device for everyone.
- Serve it from its own hostname. LuCI needs inline scripts and `eval`, so the CSP can't fully prevent script injection. Keep the demo away from cookies or apps on a shared parent domain.
- Add rate limiting at the proxy if you expect abuse. The server limits memory use, not request rate.


| Variable / flag     | Default             | Meaning                                                   |
|---------------------|---------------------|-----------------------------------------------------------|
| `PORT`              | `8080`              | Listen port                                               |
| `HOST`              | `127.0.0.1`         | Listen address (`0.0.0.0` to expose on the network)       |
| `LUCI_PASSWORD`     | unset (any password)| Require this root password                                |
| `--persist`, `LUCI_DEMO_PERSIST=1` | off  | Make changes global and save them (see above)             |
| `LUCI_DEMO_STATE`   | `.state/`           | Where persist mode saves committed config                 |
| `TRUST_PROXY`       | off                 | Trust `X-Forwarded-Proto` to mark the cookie `Secure`     |
| `LUCI_DEMO_MAX_SESSIONS` | `1000`         | Concurrent session cap (least recently used evicted)      |
| `LUCI_DEMO_MAX_UPLOAD`   | 64 MiB         | Maximum firmware/backup upload size                       |
| `--reset`           |                     | Delete saved persist-mode changes before starting         |
| `LUCI_REF`          | pinned commit       | LuCI revision for `scripts/fetch-luci.sh` to check out    |

For example: `PORT=9000 LUCI_PASSWORD=admin node server/main.js --reset`

## Customising the fake device

- `data/etc/config/*`: the initial UCI configuration, in normal OpenWrt `/etc/config` syntax.
- `data/board.json`: `/etc/board.json` (model, ports, radios).
- `data/device.json`: runtime facts such as the release, kernel, WAN lease, link speeds, DHCP and Wi-Fi clients, processes, mounts, LEDs, syslog and dmesg.

In persist mode, committed changes are written to `.state/etc/config/` and override the seed files. Delete that directory, or start with `--reset`, to go back to the seed config.

## How it works

```
browser (upstream LuCI JS) ──► server/main.js
   /luci-static/*            static files from vendor/luci/*/htdocs
   /cgi-bin/luci/*           port of luci-base's ucode dispatcher (menu.js, templates.js)
   /ubus/                    JSON-RPC ubus: uci, luci, luci-rpc, system, network.*,
                             iwinfo, file, rc, log, session (ubus.js)
   /cgi-bin/cgi-*            cgi-io: exec, download, upload, backup
                              │
                              ├─ scope.js   per-session state (the read-only demo mode)
                              ├─ uci.js     UCI parser, staged changes, commit, rollback
                              ├─ device.js  simulated netifd/iwinfo/dnsmasq state and counters
                              └─ fakefs.js  fake filesystem and canned command output
```

`scripts/fetch-luci.sh` sparse-checks out only the packages that are served. Add more by appending them to its `PATHS` list. The menu, ACLs, protocol handlers and static files are picked up automatically from whatever is in `vendor/luci`. A new application may still need backend data or ubus methods that the demo does not emulate yet.

Only the bootstrap theme is supported, including its dark and light variants. Other themes use server-side templates that have not been ported.
