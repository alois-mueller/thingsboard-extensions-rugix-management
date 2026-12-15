# Fleet management extension for Rugix devices

Widget `tb-rugix-agents` – manage [Rugix](https://github.com/rugix) devices from ThingsBoard, modelled after
**Edge management → Agents** of ThingsBoard 4.4 (entity table, details panel with tabs, action dialogs with job progress).

> **Trademarks:** Rugix is a trademark of Silitics GmbH. This extension is an independent project that works with Rugix; it is not affiliated with, endorsed or maintained by Silitics GmbH. The widget deliberately carries its own name and logo (see the [Rugix trademark policy](https://rugix.org/legal/trademark-policy/)). Revolution Pi is a trademark of KUNBUS GmbH; its logo only marks Revolution Pi devices.

```
widget ──RPC──▶ ThingsBoard ──▶ TB IoT Gateway (request connector) ──▶ Rugix Admin REST API
   ▲                                   │
   └──── attributes / telemetry ◀──────┘   (poll mappings + SSE stream of /api/jobs/{id}/events → `jobEvent`)
```

## Features
Six views in the top menu:

| View | What it shows |
|------|---------------|
| **Overview** | summary tiles (online, firmware up to date, running jobs, alerts), a **channel rollout** card (per channel: up to date, updating, update available, offline, click opens the channel details), recent alerts (top 5, offline, commit pending, failed jobs, state errors, security bypasses), collapsible charts (device status, Edge OS versions, firmware vs. channel, last job), logo, GitHub link and version badges |
| **Devices** | Sortable / searchable / paginated table (connection incl. online/offline since, Edge OS, active / default boot group, release channel, state, API, last job with live progress), health and connection filters, bulk *Upgrade Firmware* / *Install App*, details side panel |
| **Updates** / **Apps** | The firmware updates and app bundles that can be installed: ThingsBoard OTA packages (type firmware / software) that point to an external bundle URL. Add, edit (replace) and remove them here; the *Upgrade Firmware* / *Install App* dialogs offer the same packages |
| **Channels** | Release channels with target versions (dropdown of the firmware versions from *Updates*) and per-channel device counts (editable by tenant administrators) |
| **Jobs** | Job history of all devices (24 h / 7 d / 30 d), status filter, search; a row opens the device's job log |

The serial number comes from the component capability `hardware.revpi.serial` (digits, shown as `RevPi1234567`; `hardware.revpi.id` is the product with revision, e.g. `PR100011R01`). It is shown under the device name in the device table (devices without serial show their ThingsBoard name there), in the Hardware card with a copy button, and the device search finds it.

Details panel tabs: **Overview** (hardware, firmware, daemon capabilities, boot info, boot groups with *reboot into group*, device registration), **Slots**, **Apps** (start/stop/activate/deactivate/rollback/gc/remove, generations with *Activate*), **Components** (+ consistency problems), **Resources**, **Job log** (grouped by job id, 30 days) and **Audit log** (ThingsBoard audit log of the device).

Actions (single + bulk): *Upgrade Firmware* / *Install App* from an OTA package URL (advanced: reboot mode, boot group, overlay, bundle hash, compatibility check, root certificate, retries/backoff, range requests, bypass options on insecure daemons), *Reboot*, *Reboot (Spare)*, *Commit*, *Factory reset* (optional backup). Every action asks for confirmation with an acknowledge checkbox. Actions are disabled for offline devices, for features the Rugix Ctrl daemon switched off, while a job runs is shown as a banner, and by the `access` role settings (see below).

Live job state: progress of a running update is shown in the table, in the details banner and in the job dialog (from the `jobEvent` telemetry). Dates are shown as `dd.MM.yyyy HH:mm Uhr`.

## Preview
Screenshots of the real widget (ThingsBoard 4.4.1, local test instance with the simulated fleet from `local-test/`):

| | |
|---|---|
| ![Overview](preview/overview.png) | ![Devices](preview/devices.png) |
| ![Jobs](preview/jobs.png) | ![Details](preview/details-overview.png) |
| ![Job log](preview/details-job-log.png) | ![App generations](preview/details-apps-generations.png) |
| ![Mobile devices](preview/mobile-devices.png) | ![Mobile details](preview/mobile-details.png) |

## Resources tab (CPU / memory / storage)
The *Resources* tab charts the `machineStats` telemetry of the **TB IoT Gateway device that owns the Rugix device**
(found via the `Created` relation, same as for the job stream; key and relation type are widget settings).
`freeMemory` is, despite its name, the memory *usage* in percent (used as is); `diskUsage`, `totalCpuUsage` and
`gwProcessCpuUsage` as percent, `gwProcessMemoryFullInfo.rss` is shown in MiB. Ranges: 1 h, 6 h, 24 h, 7 d
(auto refresh every 30 s). No data keys have to be added to the widget datasource for this tab.

## Install
1. `yarn install && yarn build` → upload `target/generated-resources/thingsboard-extension-widgets.js` as **Extension** JS resource.
2. Create a **latest values** widget, add the extension as resource (*Is extension*), and use
   [`widget/template.html`](widget/template.html), [`widget/controller.js`](widget/controller.js); paste
   [`widget/default-config.json`](widget/default-config.json) as default config (data keys).
3. In dashboards use an entity alias for your device type (e.g. `RevolutionPi_Rugix`).

Widget settings (JSON, all optional) allow renaming RPC methods and data keys, see `DEFAULT_RUGIX_SETTINGS` in
[`rugix.models.ts`](../../src/app/components/rugix/models/rugix.models.ts).

### Settings
Widget settings (JSON, all optional): `title` (default "Devices"), `defaultView` (`overview` | `devices` | `jobs`), `defaultPageSize`,
`access` (see below), RPC method names (`rpc.*`, incl. `appInfo`, `getApps`), data keys (`keys.*`), SSE options.
The Apps tab generations list needs the `appInfo` RPC (see connector table); install options are passed as query string
(`root_cert`, `http_max_retries`, …) to the existing install RPCs.

### Release channels
Each device follows a release channel (e.g. `stable`, `testing`) that targets an Edge OS version. The **Channels** view shows one card per channel (target, device status bar, app targets; a click opens the details panel with package details and the devices filtered by all / up to date / update available) and is read-only until a tenant administrator presses **Edit**; there channels are edited (name, target version, default channel, devices per channel / up to date / update available) and stored as the **tenant server attribute** `rugix.channels`, so they are shared by all dashboards and widgets of the tenant:

```json
{"channels": {"stable": "0.5.0", "testing": "0.5.2-rc1"}, "defaultChannel": "stable",
 "apps": {"stable": {"my-app": "1.4.0"}, "testing": {"my-app": "1.5.0-rc1"}}}
```

Only users listed in `access.channels` (default `TENANT_ADMIN`) can save; everybody else sees the channels read-only. As long as nothing is stored, the widget settings `channels` / `defaultChannel` are used as initial values. A channel that devices still follow cannot be removed.

**App targets:** each channel row has an *App targets* block that can name the version an app should run (`"appTargets": {"stable": {"node-red": "1.2.0"}}` in the same tenant attribute). A device whose app runs a different version shows an update indicator in the *Apps* tab and an *Update to …* entry in the app menu (opens the install dialog with the matching package preselected). The app is added from a drop-down (apps running on devices), the version is chosen from the software packages. The comparison ignores a leading `v` and letter case, also for the app name. Any difference counts (a device running a newer version than the target is marked as well). If no software package with an external URL exists for the target version, the install dialog preselects nothing and says so, instead of offering another package. The Overview alerts also list apps that are `failed`, `unhealthy` or `stopped`.

The channel of a device is its server-scope attribute `rugix.channel` (add it as data key; devices without it use the default channel). The details panel shows the channel and its target version and lets users with the *install* permission switch the channel (with confirmation). Devices whose update available from their channel target (older **or** newer: the channel decides what a device should run) get an orange update icon (download in a circle) next to the device name; the **Update available** filter chip and the *Firmware vs. channel* donut on the Overview page list them (select them and use *Upgrade Firmware* for a bulk update). *Update to channel target* in the toolbar of the Devices view, next to search (one entry per target version) opens the install dialog for them. When the selected devices share one channel target, the dialog shows that firmware version as a fixed value (*channel target*); a different package or a manual URL can only be chosen under *Advanced*. Without a matching package, or when the devices have different targets, the dialog shows the package dropdown and warns. *Release channel* and *Enable / Disable auto-commit* are buttons (indigo) next to the other actions in the top row of the device details; both open a confirmation dialog like *Reboot* (the channel dialog has a selection and shows `stable → testing`, auto-commit shows `OFF → ON`). Versions are only compared for equality (a leading `v` and the case are ignored); the install dialog shows the running Edge OS version and the version to install as `0.5.1-dev3 → 0.5.2` (like the boot slot display of the reboot dialogs) and the channel target below it.

### Device table, selection and locking
- **List or cards:** every view (Devices, Jobs, Updates, Apps, Channels) can be shown as a list or as cards with the toggle in the toolbar; the choice is kept per view in the browser (`localStorage`). Channels start as cards, the other views as list.
- **Columns:** the *Select columns* button in the toolbar switches the columns of the device table. Default: Connection (wifi icon, crossed out when offline), Health and Last job; Edge OS, active / default group, release channel, auto-commit, state and Rugix API are optional. The choice is kept in the browser (`localStorage`, per browser, not per account). Narrow widgets still hide columns by priority.
- **Warning marker:** a triangle after the device name (red if any issue is an error, otherwise orange) lists the issues of the device; a badge shows the number of open tasks (commit, firmware upgrade, app update, app start). The *Open tasks* section in the details has a button per task. A device with an update available counts as *Warning* in the health filter and the Overview donut.
- **Reports:** the download button of the fleet toolbar exports the compliance report (PDF or CSV: version, patch age, commit state, security flags, offline time per device); the details page exports a per-device report (PDF or CSV) with all device details, the job log with old → new version and initiator, the generating user and a copyright line. Good values are green, bad ones red.
- **Set channel:** with devices selected, *Set channel* changes the release channel of all of them with one confirmation (a reason / ticket id and the typed count above the bulk threshold, like the install dialog).
- **Job lock:** while a job runs on a device, upgrade / install, reboot, commit and factory reset are disabled for it (also in bulk). A job without any event for 30 minutes counts as stalled and no longer locks.
- **Event stream recovery:** the SSE stream of a job lives in the memory of the IoT Gateway and is lost when the gateway restarts (for example when it updates itself) or a device reboots. A running job that stays silent for 60 s is subscribed again, with a pause that grows by 30 s each time (60 s, 90 s, 120 s, ...) until events flow or the job ends (after 30 minutes without events it counts as stalled). This does not depend on the gateway being marked inactive. A rebooting device is only asked once it answers again.
- **Apps tab:** *Refresh* fetches the app list through the gateway RPC `getApps` right away (kept for 90 s, then the polled attribute takes over).

### Updates and Apps (OTA packages)
The two views list and manage ThingsBoard OTA packages (*Firmware* → Updates, *Software* → Apps). A package needs a title, version, device profile and an **external bundle URL** (Rugix pulls the bundle itself, uploaded files cannot be installed). ThingsBoard treats title, version, tag and URL as immutable and only allows changing the description, so *Edit* replaces the package (removes and re-adds it, restoring the old one if adding fails) when one of those fields changes. Users in `access.packages` (default `TENANT_ADMIN`) can add / edit / remove, everybody else sees the lists read-only. Removing a firmware version that a channel still targets shows a warning.

### Accessibility and small screens

Tested with Playwright in Chromium (phone and tablet profiles from 320 px, see `local-test/e2e`): no horizontal overflow, touch targets of at
least 24 px, no axe-core violations in any view, panel or dialog, full keyboard use (Enter / Space / Escape, visible focus ring, dialogs trap focus and
return it to the opening button). Not covered: real devices, Safari, screen reader pass.

### Package metadata (`rugix-meta`)

ThingsBoard has no fields for the signature state or release information of an OTA package, so the widget keeps them in the
package description (the only part that can be changed later). The description is free text; an optional last line holds JSON:

```
Fixes CVE-2026-1234.
rugix-meta: {"size":184549376,"signed":true,"security":true,"advisory":"https://…","notes":"https://…","hash":"sha512-256:…","arch":["aarch64"],"hardware":["RevPi Connect"]}
```

| Field | Meaning |
|---|---|
| `signed` | `true` / `false`: the bundle is (not) signed. Shown as badge `signed` / `unsigned` |
| `size` | Bundle size in bytes |
| `security`, `advisory` | Security update flag with a link to the advisory |
| `notes` | Link to the release notes |
| `hash` | Bundle hash: prefilled as *Expected bundle hash* (advanced) when the package is chosen in the install dialog |
| `arch`, `hardware` | Architectures (`aarch64`, `armv7`, …) and hardware names (parts of the model / product id, e.g. `RevPi Connect`) the bundle is meant for. The install dialog warns when a selected device differs (hint only, Rugix checks compatibility itself) |

All fields are optional and are edited in the *Add / Edit update* dialog (section *Details*). Invalid values and non-http(s) links
are ignored. This is information only, not integrity protection: whoever may edit a package may change it. The signature itself is
checked by Rugix on the device. The hash only prefills the install field, it does not replace the signature check.

### Security notes

Safety guards can be set in the widget settings (`security`): `requireHttps` (default `true`), `requireReason`
(default `false`), `bulkConfirmThreshold` (default `5`) and `changeAttribute` (default `rugix.lastChange`). Factory reset
asks for the device name. CRA / IEC 62443 mapping:
[COMPLIANCE.md](COMPLIANCE.md).
- **Device data is untrusted.** Attributes and telemetry (channel, components, job events, …) come from the devices and are only rendered as text; the channel attribute accepts plain names only and is looked up on own properties of the channel map.
- **Bundle URLs:** only `http(s)` URLs are accepted. The dialogs warn about plain `http` and about credentials or SAS tokens (`sig=` …) inside the URL, and the Updates list shows the URL without its query string. Everything stored in ThingsBoard (OTA package, widget settings) and sent in an RPC is visible to users with access and ends up in the audit log, so do not put tokens there – let a reverse proxy or the gateway add them.
- **Permissions are enforced by ThingsBoard, not by the widget.** `access.*` only hides buttons. Restrict who may open the dashboard, send RPC to the gateway and write tenant attributes / OTA packages.
- The local test stack publishes its ports on `127.0.0.1` only and uses the demo credentials of ThingsBoard – never expose it.

### Role restrictions and last seen
`access` in the widget settings limits which ThingsBoard user authorities may use an action class
(`SYS_ADMIN`, `TENANT_ADMIN`, `CUSTOMER_USER`). Default: install and reboot/commit for everyone, factory reset for
tenant/system administrators only:

```json
{"access": {"install": ["TENANT_ADMIN", "CUSTOMER_USER"], "power": ["TENANT_ADMIN"], "factoryReset": ["TENANT_ADMIN"]}}
```

This is a **UI-level** gate. The server side RPC permission is still decided by ThingsBoard (customer roles /
dashboard access), so restrict who may open the dashboard or send RPC as well.

Offline devices show "offline since" (timestamp of the `active` attribute, or the optional `lastActivityTime` data key); online devices show "online since" on hover.

## Rule chain: refresh after jobs

The gateway connector polls Rugix Admin with a scan period (`/api/apps` every 60 s, `/api/system/info` and `/api/components` every 600 s). After
an install or action, attributes like the app generation, boot groups or slots stay old until the next scan. To refresh them as soon as a job has
finished successfully:

1. Add the three RPCs `getSystemInfo`, `getApps` and `getComponents` to the connector (see [gateway/rugix-admin-connector.json](gateway/rugix-admin-connector.json)).
2. Import [gateway/Rugix_refresh_after_job.rulechain.json](gateway/Rugix_refresh_after_job.rulechain.json) as a new rule chain *Rugix_refresh_after_job*.
3. In the rule chain that handles the Rugix devices (the one with the *Message Type Switch*) add a **Rule Chain** node that points to *Rugix_refresh_after_job* and connect
   *Message Type Switch* → *Rule Chain* node with the relation **Post telemetry** (keep the existing connection to *Save Timeseries*).

What it does: the node *job succeeded* checks every `jobEvent` telemetry (`job-changed` with status `succeeded`). On a hit it sends the three RPCs to the
device, turns the answers into attributes (`apps.apps`, `boot.*`, `state.*`, `slots`, `slots.<name>`, `components.*`, client scope like the connector) and telemetry
(`boot.activeGroup`, `boot.defaultGroup`) and saves them. The gateway returns RPC answers as text, often as a Python dict (`{'apps': [...]}`); the transform
nodes convert this (quotes, `True` / `False` / `None`). Strings that contain a `'` can break that conversion. The answers of a job that reboots the device may time out,
the next scan then fills in the data.

`node docs/rugix/gateway/verify-rule-chain.js docs/rugix/gateway/rugix-admin-connector.json` checks the chain scripts offline against the wire format of Rugix Admin (object, JSON text and Python text answers, error answers, job events) and against the keys of the connector mapping.

Tested against the local simulator (answers as Python text, attributes kept stale on purpose): after an app activation the generation, slots and boot groups were updated within
two seconds. Not tested with a real gateway.

## Gateway connector – recommended changes
Derived from `rugix-request-connector-v1-0`. A complete corrected connector is in [gateway/rugix-admin-connector.json](gateway/rugix-admin-connector.json) (changes marked in [gateway/rugix-admin-connector.annotated.jsonc](gateway/rugix-admin-connector.annotated.jsonc); RPC URLs are left as they were, without leading `/`):

| # | Finding | Recommendation |
|---|---------|----------------|
| 1 | No app list is polled | Add mapping `GET /api/apps` → attribute `apps.apps = ${apps}` (needed for the Apps tab) |
| 2 | `scanPeriod` 600 s for `/api/system/info` | After a reboot/commit the UI shows stale boot groups for up to 10 min. Use 30–60 s |
| 3 | `deviceNameJsonExpression` hard-coded to one device | One connector instance per Rugix device (host differs) or generate them from a template |
| 4 | `factoryReset` returns `${job}`, others `${job.id}` | Use `${job.id}` everywhere |
| 5 | `installUpdateFromUrl` / `installAppFromUrl` have no `responseValueExpression` | Fine for this extension (it passes its own job UUID, Rugix accepts it in the path); optionally add `${job.id}` |
| 6 | RPC URLs lack leading `/` (`api/system/...`) while mappings have it | Make consistent (`/api/...`) |
| 7 | `jobEvent` telemetry gets one row per output line | Set a telemetry TTL / retention for the device profile |
| 8 | `auto_commit` toggle | The device details have an *Enable / Disable auto-commit* button (server attribute `auto_commit`, both directions ask for confirmation; the button is orange while auto-commit is off and green while it is on, like the other actions). Boot-Info shows *enabled* (green) or *disabled* (red). A rule chain has to consume it: after a device (re)connected and runs a different boot group than the default one it sends `commit` (see your device rule chain: delay, fetch attribute, filter, RPC) |
| 10 | Daemon policy and Admin version are not polled | Add `GET /api/daemon` → attribute `daemon.features = ${features}` and `daemon.dangerouslyInsecure = ${dangerouslyInsecure}` (the whole response body in `daemon.features` also works) and `GET /api/info` → attribute `admin.version = ${version}` (**not** `api.version`: `/api/info` returns the version of Rugix Admin). Add the data keys `daemon.features`, `daemon.dangerouslyInsecure` and `admin.version` to the widget. Used to disable actions the daemon switched off, to show the "security bypasses enabled" warning and the Rugix Admin version |
| 11 | No RPC for `GET /api/apps/{app}` | Add a server side RPC `appInfo` (GET `/api/apps/${params.app}`, return the response body). Used for the generations list of an app (Apps tab → click a row) incl. lifecycle state. Activating a generation uses the existing `appActivate` RPC with query `generation=<n>` |
| 12 | Query options | Rugix Admin reads the query parameters of the install and action endpoints in camelCase (`bundleHash`, `bootGroup`, `keepOverlay`, `backupName`, ... as used by its own frontend and tests). The widget sends them in camelCase through `${params.query}`; keep `?${params.query}` in the RPC URLs |
| 9 | `anonymous` security + `SSLVerify: false` | OK for tests; protect Rugix Admin / use TLS in production |
