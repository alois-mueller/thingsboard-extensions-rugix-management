# Rugix management widget – open items

State: all requested features are implemented and checked against the simulated 20-device fleet (see `local-test/`).
Everything below is what is still open, roughly in priority order.

## 1. Verify against real systems (not yet done)
- [ ] IoT Gateway: SSE job events (`jobEvent`) and real `install-progress` payloads, app install progress.
- [ ] Gateway connector mappings (see README, "Gateway connector – recommended changes"): `GET /api/daemon` → `daemon.features`, `GET /api/info` → `admin.version`, `GET /api/apps` / RPC `appInfo`. Without them Daemon Capabilities, Admin version and app generations stay empty.
- [ ] Customer users: only the `access` setting was tested, never a real customer login. Check that the tenant attribute `rugix.channels` is readable (otherwise the widget falls back to the widget settings) and that OTA packages are listed.
- [ ] Bundle download from Azure Blob: decide how the access token is added without exposing it (reverse proxy / Front Door, or gateway config – not in ThingsBoard, see "Security notes" in the README).
- [ ] Accessibility: axe-core and keyboard checks pass (`local-test/e2e`), but a manual screen reader pass (NVDA / VoiceOver) and a check with browser zoom 200 % / forced colors are still open.
- [ ] Real phone / tablet test: emulated devices (iPhone SE / 14, Pixel 7, iPad portrait and landscape in Chromium) pass, real devices and Safari / WebKit were not tested.

## 2. Next features
- [ ] Staged rollouts (first N % of devices, wait for success, then the rest; pause / abort).
- [ ] Scheduled updates (maintenance window).
- [ ] Automatic commit after a health check, otherwise roll back into the spare slot.
- [ ] Real ThingsBoard alarms / notifications through a rule chain (failed job, offline too long) – alerts exist only inside the widget today.
- [ ] Groups / tags, filter by customer, site or device profile.
- [x] Compliance report (PDF / CSV) of the fleet and per-device report with job log.
- [ ] CSV export of the job list.
- [ ] Deep links and saved filters.
- [ ] Cancel a running job (if Rugix Admin supports it).
- [ ] Per-device configuration editor, remote access / commands.
- [ ] Device onboarding / decommissioning.
- [ ] Translations (UI is English only).

- [ ] More package metadata in `rugix-meta` (see README): minimum running version, release date (hash, architecture and hardware are done).
- [ ] Alarms through a rule chain for failed jobs (also see CRA/IEC 62443 gaps in `COMPLIANCE.md`).

- [ ] Verify the rule chain *Rugix_refresh_after_job* against a real gateway (format of the RPC answers, reboot jobs).

## 3. Decisions left open

## 4. Known limitations
- The chosen device table columns are stored in the browser (`localStorage`), not per ThingsBoard user.
- The warning triangle also counts *Auto-commit disabled* (red in the details): devices without auto-commit are all marked.
- Auto-commit is evaluated by the rule chain (after a reconnect); no rule chain reacts to the refreshed boot info after a job yet.
- The Apps *Refresh* result is kept for 90 s per browser tab; the app target comparison needs the app version from `/api/apps` or the components list.
- Job log loads at most 5000 events per device, the Jobs view 2000 (a hint is shown).
- Donut legends are narrow and truncate long labels ("Cu…", "Heal…").
- Two admins saving the Channels view at the same time overwrite each other (last write wins).
- ThingsBoard treats title, version, tag and URL of an OTA package as immutable: *Edit* replaces the package (removes and re-adds it).
- The GitHub version badges on the Overview page load from `camo.githubusercontent.com` (needs internet access, exposes the viewer's IP).
- Permissions are only hidden in the UI (`access.*`); ThingsBoard decides what is really allowed.

## 5. Quality
- [ ] CRA / IEC 62443 process items: threat model, SAST (CodeQL), signed releases, support period, named owner for the 24 h vulnerability report, dependency license review (see `COMPLIANCE.md`).
- [ ] Check `yarn audit` in CI: the local run in the sandbox audited 0 packages (no registry access), so the result of the CI job has not been seen yet.
- [ ] No automated tests yet. Worth adding unit tests for `compareVersions` / `firmwareState`, `foldJobEvent` / `parseJobEvent`, `urlIssue`, `channelTarget`.
- [x] Browser checks for phone / tablet sizes, accessibility and keyboard: `local-test/e2e` (Playwright, run by hand, not in CI yet).
