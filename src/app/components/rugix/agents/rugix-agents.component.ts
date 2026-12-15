///
/// Rugix management extension for ThingsBoard
///

import { ChangeDetectorRef, Component, ElementRef, NgZone, HostListener, Input, OnDestroy, OnInit } from '@angular/core';
import { MatDialog } from '@angular/material/dialog';
import { PageEvent } from '@angular/material/paginator';
import { WidgetContext } from '@home/models/widget-component.models';
import { forkJoin, from, Observable, of, Subject, Subscription, timer } from 'rxjs';
import { catchError, map, mergeMap, takeUntil, toArray } from 'rxjs/operators';
import { Device } from '@shared/models/device.models';
import { AuditLogService } from '@core/public-api';
import { AuditLog, EntityType, OtaPackageInfo, OtaUpdateType, TimePageLink } from '@shared/public-api';
import {
  mergeRugixSettings,
  RugixApp,
  RugixAppAction,
  RugixComponent,
  RugixChartSeries,
  RugixDevice,
  RugixIssue,
  RugixMachineStat,
  RugixSystemAction,
  RUGIX_STATS_RANGES,
  RugixStatsRange,
  RugixWidgetSettings
} from '../models/rugix.models';
import { RugixAppGeneration, RugixAppInfo, RugixDaemonFeature, RugixJobEvent, RugixJobState, RugixJobStatus } from '../models/rugix.models';
import { RugixDonutSegment } from '../charts/rugix-donut.component';
import { revpiSerial, splitDescription, backupNameIssue, hashParts, isRebootJob, isTerminalStatus, channelTarget, CHANNEL_NAME, displayUrl, compareVersions, appTarget, jobLabel, foldJobEvent, formatDateTime, fixMojibake, appStatusLabel, appStatusMessage, applyValue, downsample, capabilityLabel, mergeApps, providedIds, formatBytes, newDevice, parseSlots, firmwareState, sameVersion } from '../models/rugix-parse';
import { buildPdf, PdfCell } from '../models/rugix-pdf';
import { deviceSections, jobSections, sectionsToRows } from '../models/rugix-report';
import { REVPI_ICON, ALOIS_MUELLER_LOGO } from '../models/rugix-icons';
import { RugixJobHandle, RugixRpcService } from '../services/rugix-rpc.service';
import {
  RugixConfirmDialogComponent,
  RugixConfirmDialogData,
  RugixConfirmDialogResult
} from '../dialogs/rugix-confirm-dialog.component';
import {
  RugixInstallDialogComponent,
  RugixInstallDialogData,
  RugixInstallDialogResult
} from '../dialogs/rugix-install-dialog.component';
import { RugixJobDialogComponent, RugixJobDialogData } from '../dialogs/rugix-job-dialog.component';
import { RugixChannelDialogComponent, RugixChannelDialogData, RugixChannelDialogResult } from '../dialogs/rugix-channel-dialog.component';
import { RugixPackageDialogComponent, RugixPackageDialogData } from '../dialogs/rugix-package-dialog.component';

interface FleetAlert {
  severity: 'error' | 'warning';
  category: string;
  deviceId: string;
  device: string;
  message: string;
  ts?: number;
}

/** An open task of a device (shown on the details page with a button that starts it). */
interface DeviceTask {
  id: string;
  icon: string;
  title: string;
  detail: string;
  button: string;
  kind: 'commit' | 'firmware' | 'app-update' | 'app-start';
  app?: RugixApp;
  blocked: boolean;
}

interface JobGroup {
  id: string;
  title: string;
  kind: string;
  status: string;
  start: number;
  end: number;
  progress: number | null;
  failure: string;
  lines: { ts: number; text: string; kind: 'stdout' | 'stderr' | 'meta' }[];
}

interface SystemActionInfo {
  action: RugixSystemAction;
  icon: string;
  label: string;
  message: (d: RugixDevice) => string;
  warn?: boolean;
  /** Visually pre-warns the user (amber) before a risky but reversible action. */
  caution?: boolean;
  /** Text of the checkbox the user has to tick before the action can be confirmed. */
  ack: string;
}

/**
 * Rugix device management widget – modelled after ThingsBoard's "Edge management → Agents" page:
 * an entity table with status, a details panel with tabs and action dialogs with job progress.
 *
 * Widget type: latest values. Datasource: device(s) with Rugix attributes (see README).
 */
interface ChannelRollout {
  name: string; target: string; isDefault: boolean; total: number;
  current: number; updating: number; awaiting: number; unknown: number; offline: number; pct: number;
}

@Component({
  selector: 'tb-rugix-agents',
  templateUrl: './rugix-agents.component.html',
  styleUrls: ['./rugix-agents.component.scss'],
  standalone: false
})
export class RugixAgentsComponent implements OnInit, OnDestroy {

  @Input() ctx: WidgetContext;

  settings: RugixWidgetSettings;
  devices: RugixDevice[] = [];
  selectedId: string | null = null;
  checked = new Set<string>();
  search = '';
  pageIndex = 0;
  pageSize = 10;
  busy = new Set<string>();
  /** Running actions per device: the buttons stay disabled until the last one has answered. */
  private busyCount = new Map<string, number>();

  private busyStart(id: string): void {
    this.busyCount.set(id, (this.busyCount.get(id) || 0) + 1);
    this.busy.add(id);
  }

  private busyEnd(id: string): void {
    const n = (this.busyCount.get(id) || 1) - 1;
    if (n <= 0) {
      this.busyCount.delete(id);
      this.busy.delete(id);
    } else {
      this.busyCount.set(id, n);
    }
  }
  searchOpen = false;
  tabIndex = 0;

  private readonly destroy$ = new Subject<void>();
  private staleTimer: any;

  // ---- app generations (GET /api/apps/{app} via the gateway RPC "appInfo")
  appOpen = new Set<string>();
  appInfos = new Map<string, { loading: boolean; error: string; info?: RugixAppInfo }>();
  /** Apps page: devices whose app list is being refreshed, and the last list fetched per device by the refresh button. */
  appsRefreshing = new Set<string>();
  appsRefreshError = new Map<string, string>();
  private appsOverride = new Map<string, { apps: RugixApp[]; until: number }>();

  private appKey(d: RugixDevice, a: RugixApp): string {
    return d.id + '|' + a.name;
  }

  isAppOpen(d: RugixDevice, a: RugixApp): boolean {
    return this.appOpen.has(this.appKey(d, a));
  }

  appState(d: RugixDevice, a: RugixApp): { loading: boolean; error: string; info?: RugixAppInfo } | undefined {
    return this.appInfos.get(this.appKey(d, a));
  }

  toggleApp(d: RugixDevice, a: RugixApp): void {
    const key = this.appKey(d, a);
    if (this.appOpen.has(key)) {
      this.appOpen.delete(key);
    } else {
      this.appOpen.add(key);
      this.loadAppInfo(d, a);
    }
  }

  /**
   * Refresh button of the Apps page: fetch the app list now through the gateway RPC `getApps` instead of waiting for the
   * gateway's polling interval (attribute `apps.apps`). The fresh list is kept for 90 s, after that the attribute wins again.
   */
  refreshApps(d: RugixDevice): void {
    if (this.appsRefreshing.has(d.id)) {
      return;
    }
    this.appsRefreshing.add(d.id);
    this.appsRefreshError.delete(d.id);
    this.rpc.getApps(this.settings, d).pipe(takeUntil(this.destroy$)).subscribe({
      next: ({apps: answer, raw}) => {
        this.appsRefreshing.delete(d.id);
        if (!answer.length && d.apps.length) {
          // the answer names no app although the device reports some: do not drop them, show what the gateway said
          this.appsRefreshError.set(d.id, 'The gateway returned an empty app list, the last known list is kept. Answer: ' + raw.slice(0, 160));
          this.cd.markForCheck();
          return;
        }
        // overlay the fresh values on the known app: an answer without status / orchestrator must not blank what is known
        const apps = answer.map(a => {
          const known = d.apps.find(k => k.name === a.name);
          const fresh = Object.fromEntries(Object.entries(a).filter(([, v]) => v !== undefined && v !== null)) as unknown as RugixApp;
          return {...known, ...fresh};
        });
        this.appsOverride.set(d.id, {apps, until: Date.now() + 90000});
        d.apps = mergeApps(apps, d.componentList);
        this.openApps(d).forEach(a => this.loadAppInfo(d, a));
        this.cd.markForCheck();
      },
      error: err => {
        this.appsRefreshing.delete(d.id);
        this.appsRefreshError.set(d.id, err?.error?.message || err?.message || 'The app list could not be loaded (RPC "getApps" configured in the gateway?).');
        this.cd.markForCheck();
      }
    });
  }

  /** Apps of a device whose generation list is open. */
  private openApps(d: RugixDevice): RugixApp[] {
    return d.apps.filter(a => this.appOpen.has(this.appKey(d, a)));
  }

  loadAppInfo(d: RugixDevice, a: RugixApp): void {
    const key = this.appKey(d, a);
    const prev = this.appInfos.get(key);
    this.appInfos.set(key, {loading: true, error: '', info: prev?.info});
    this.rpc.appInfo(this.settings, d, a.name).pipe(takeUntil(this.destroy$)).subscribe({
      next: info => { this.appInfos.set(key, {loading: false, error: '', info}); this.cd.markForCheck(); },
      error: err => {
        this.appInfos.set(key, {loading: false, error: err?.error?.message || err?.message || 'Generations could not be loaded (RPC "appInfo" configured in the gateway?).', info: prev?.info});
        this.cd.markForCheck();
      }
    });
  }

  /** Lifecycle hint of an app (starting / stopping / switching / error), nothing for active / inactive. */
  lifecycleNotice(info?: RugixAppInfo): { tone: 'info' | 'err'; text: string } | null {
    const l = info?.lifecycle;
    if (!l) { return null; }
    const g = (n: any) => n === undefined || n === null ? '–' : String(n);
    switch (l.state) {
      case 'starting': return {tone: 'info', text: `Starting generation ${g(l.generation)}.`};
      case 'stopping': return {tone: 'info', text: `Stopping generation ${g(l.generation)}.`};
      case 'switching': return {tone: 'info', text: `${l.recovery ? 'Recovering application' : 'Switching generation'}: ${g(l.from)} → ${g(l.to)}.`};
      case 'error': return {tone: 'err', text: `Generation transition failed (${g(l.from)} → ${g(l.to)}): ${l.message || ''}`};
      default: return null;
    }
  }

  activateGeneration(d: RugixDevice, app: RugixApp, g: RugixAppGeneration): void {
    if (this.blocked(d, 'install', 'app_lifecycle')) {
      return;
    }
    this.dialog.open<RugixConfirmDialogComponent, RugixConfirmDialogData, RugixConfirmDialogResult>(
      RugixConfirmDialogComponent, {
        data: {title: `Activate generation ${g.number}`, message: '', confirmLabel: 'Activate', caution: true,
          acknowledge: `I understand that generation ${g.number} of app "${app.name}" becomes the active generation.`},
        autoFocus: false, restoreFocus: true, maxWidth: '95vw'
      }).afterClosed().subscribe(r => {
      if (r) {
        this.track(d, `Activate ${app.name} (generation ${g.number})`, this.rpc.appAction(this.settings, d, 'appActivate', app.name, {generation: g.number}));
        setTimeout(() => this.loadAppInfo(d, app), 8000);
      }
    });
  }

  // ---- boot groups: reboot into a specific group (rugix-admin: reboot = active group, reboot-spare = the other group)
  bootGroupAction(d: RugixDevice, group: string): SystemActionInfo | undefined {
    if (group === d.activeGroup) {
      return this.systemActions.find(a => a.action === 'reboot');
    }
    const inactive = d.bootGroups.filter(g => g !== d.activeGroup);
    return inactive.length === 1 && inactive[0] === group ? this.systemActions.find(a => a.action === 'rebootSpare') : undefined;
  }

  // ---- fleet job list (Jobs view)
  fleetJobs: { device: RugixDevice; job: JobGroup }[] = [];
  fleetLoading = false;
  fleetDays = 7;
  fleetStatus: '' | 'running' | 'failed' | 'succeeded' = '';
  fleetSearch = '';
  fleetPageIndex = 0;
  fleetPageSize = 10;
  private fleetTimer?: Subscription;

  get fleetFiltered(): { device: RugixDevice; job: JobGroup }[] {
    const q = this.fleetSearch.trim().toLowerCase();
    return this.fleetJobs.filter(f => {
      const s = f.job.status;
      const statusOk = !this.fleetStatus || (this.fleetStatus === 'running' ? (s === 'running' || s === 'queued') : s === this.fleetStatus);
      return statusOk && (!q || [f.device.label, f.device.name, jobLabel(f.job.title, f.job.kind), f.job.id, f.job.status].some(v => (v || '').toLowerCase().includes(q)));
    });
  }

  get fleetPage(): { device: RugixDevice; job: JobGroup }[] {
    return this.fleetFiltered.slice(this.fleetPageIndex * this.fleetPageSize, (this.fleetPageIndex + 1) * this.fleetPageSize);
  }

  /** Devices with a running or queued job – known from the live device data, so the tab badge works before the Jobs view was opened. */
  get runningJobs(): number {
    return this.devices.filter(d => this.isJobActive(d)).length;
  }

  fleetCount(status: 'running' | 'failed' | 'succeeded'): number {
    return this.fleetJobs.filter(f => status === 'running' ? (f.job.status === 'running' || f.job.status === 'queued') : f.job.status === status).length;
  }

  setFleetDays(d: number): void {
    this.fleetDays = d;
    this.fleetPageIndex = 0;
    this.loadFleetJobs();
  }

  /** Job history of all devices (jobEvent telemetry), refreshed every 30 s while the Jobs view is open. */
  private syncFleet(): void {
    this.fleetTimer?.unsubscribe();
    this.fleetTimer = undefined;
    this.fleetGen++;
    if (this.view === 'jobs') {
      this.fleetTimer = timer(0, 30000).subscribe(i => this.loadFleetJobs(i > 0));
    }
  }

  /** Counts the rounds of `loadFleetJobs`: a slow older round must not overwrite a newer one. */
  private fleetGen = 0;

  loadFleetJobs(silent = false): void {
    const devices = [...this.devices];
    const gen = ++this.fleetGen;
    if (!devices.length) {
      this.fleetJobs = [];
      this.fleetLoading = false;
      return;
    }
    this.fleetLoading = !silent || !this.fleetJobs.length;
    from(devices).pipe(
      mergeMap(d => this.rpc.loadJobEvents(this.settings, d, 2000, Date.now() - this.fleetDays * 86400000)
        .pipe(map(events => this.groupJobs(events).map(job => ({device: d, job})))), 4),
      toArray(),
      takeUntil(this.destroy$)
    ).subscribe(parts => {
      if (gen !== this.fleetGen) {
        return;
      }
      this.fleetJobs = ([] as { device: RugixDevice; job: JobGroup }[]).concat(...parts).sort((a, b) => b.job.start - a.job.start);
      this.fleetLoading = false;
      this.fleetPageIndex = Math.min(this.fleetPageIndex, Math.max(0, Math.ceil(this.fleetFiltered.length / this.fleetPageSize) - 1));
      this.cd.markForCheck();
    });
  }

  toggleFleetSearch(): void {
    this.searchOpen = !this.searchOpen;
    if (!this.searchOpen) {
      this.fleetSearch = '';
      this.fleetPageIndex = 0;
    }
  }

  openDeviceJobs(f: { device: RugixDevice }): void {
    const d = this.devices.find(x => x.id === f.device.id);
    if (!d) {
      return;
    }
    if (this.selectedId !== d.id) {
      this.select(d);
    }
    this.tabIndex = this.jobsTab;
    this.loadJobs(true);
  }

  // ---- device creation time (device entity), loaded when a device is opened
  createdTimes = new Map<string, number>();

  private loadCreated(id: string | null): void {
    if (!id || this.createdTimes.has(id)) {
      return;
    }
    this.rpc.getDeviceCreated(id).pipe(takeUntil(this.destroy$)).subscribe(ts => {
      if (ts) {
        this.createdTimes.set(id, ts);
        this.cd.markForCheck();
      }
    });
  }

  now(): number {
    return Date.now();
  }

  // ---- current job per device (folded from the latest jobEvent of each update)
  private jobStates = new Map<string, RugixJobState>();
  /** Job id -> time of the last history request (a job without `job-changed` event in the log must not reload on every tick). */
  private jobSeeding = new Map<string, number>();

  private verifyTimers = new Map<string, any>();
  private streamRestarts = new Map<string, { n: number; at: number }>();

  /** Silence of a running job (no event) after which the gateway is asked for the event stream again; every further ask waits this much longer. */
  private static readonly STREAM_SILENCE_MS = 60000;
  private static readonly STREAM_RETRY_STEP_MS = 30000;

  /**
   * The event stream lives in the memory of the IoT Gateway: a rebooting device or a gateway that updates itself drops it without
   * any sign (the gateway is not necessarily marked inactive). So a running job that stays silent is simply subscribed again, with a
   * growing pause (60 s, 90 s, 120 s, ...) until events flow or the job ends. The request is safe to repeat; while the gateway is
   * away it fails and the next try follows. A rebooting device is only asked once it answers again.
   */
  private resubscribeStream(d: RugixDevice, job: RugixJobState): void {
    const r = this.streamRestarts.get(job.id) || {n: 0, at: 0};
    if (job.ts > r.at) {
      r.n = 0; // events arrived after the last request: the stream is alive
    }
    const pause = RugixAgentsComponent.STREAM_SILENCE_MS + RugixAgentsComponent.STREAM_RETRY_STEP_MS * r.n;
    const silent = Date.now() - Math.max(job.ts, r.at);
    if (silent < pause || (isRebootJob(job) && !d.active)) {
      this.streamRestarts.set(job.id, r);
      return;
    }
    this.streamRestarts.set(job.id, {n: r.n + 1, at: Date.now()});
    this.rpc.startJobStream(this.settings, d, job.id).pipe(takeUntil(this.destroy$)).subscribe({error: () => undefined});
  }

  private trackJob(d: RugixDevice): void {
    const ev = d.lastJobEvent;
    let st = this.jobStates.get(d.id);
    if (ev && ev.ts > (st?.ts || 0)) {
      st = foldJobEvent(st, ev);
      if (st) {
        this.jobStates.set(d.id, st);
      }
    }
    d.job = st;
    // we joined in the middle of a job: only progress/output events seen, load the history to learn the title/status
    if (st?.partial && Date.now() - (this.jobSeeding.get(st.id) || 0) > 60000) {
      this.jobSeeding.set(st.id, Date.now());
      this.rpc.loadJobEvents(this.settings, d, 500, Date.now() - 24 * 3600000).pipe(takeUntil(this.destroy$)).subscribe(events => {
        let rebuilt: RugixJobState | undefined;
        for (const e of [...events].sort((a, b) => a.ts - b.ts).filter(e => e.jobId === st.id)) {
          rebuilt = foldJobEvent(rebuilt, e);
        }
        const cur = this.jobStates.get(d.id);
        if (rebuilt && (!cur || cur.id === rebuilt.id)) {
          this.jobStates.set(d.id, {...rebuilt, ts: Math.max(rebuilt.ts, cur?.ts || 0), progress: cur?.progress ?? rebuilt.progress});
          this.onDataUpdated();
        }
      });
    }
    // fast jobs (commit, reboot): only the newest `jobEvent` value is delivered, so the final status can be missed – look at the whole log
    if (st && this.isJobActive(d)) {
      this.scheduleVerify(d.id, 2500);
    }
  }

  private scheduleVerify(deviceId: string, delay: number): void {
    if (this.verifyTimers.has(deviceId)) {
      return;
    }
    this.verifyTimers.set(deviceId, setTimeout(() => {
      this.verifyTimers.delete(deviceId);
      this.verifyJob(deviceId);
    }, delay));
  }

  /** Fold all events of the running job (the log is complete even when the latest-value subscription skipped events). */
  private verifyJob(deviceId: string): void {
    const d = this.devices.find(x => x.id === deviceId);
    const st = this.jobStates.get(deviceId);
    if (!d || !st || isTerminalStatus(st.status)) {
      return;
    }
    this.rpc.loadJobEvents(this.settings, d, 500, Date.now() - 24 * 3600000).pipe(takeUntil(this.destroy$)).subscribe(events => {
      let rebuilt: RugixJobState | undefined;
      for (const e of [...events].sort((a, b) => a.ts - b.ts).filter(e => e.jobId === st.id)) {
        rebuilt = foldJobEvent(rebuilt, e);
      }
      const cur = this.jobStates.get(deviceId);
      if (!cur || cur.id !== st.id) {
        return;
      }
      if (rebuilt && (rebuilt.status !== cur.status || (rebuilt.progress ?? -1) !== (cur.progress ?? -1))) {
        this.jobStates.set(deviceId, {...rebuilt, ts: Math.max(rebuilt.ts, cur.ts), progress: rebuilt.progress ?? cur.progress});
        this.onDataUpdated();
      }
      const now = this.jobStates.get(deviceId);
      if (now && !isTerminalStatus(now.status) && this.isJobActive(d)) {
        this.resubscribeStream(d, now);
        this.scheduleVerify(deviceId, 8000);
      }
    });
  }

  /** A running job without any event for this long is treated as lost (stream broken, device gone), not as running. */
  static readonly STALE_JOB_MS = 30 * 60000;
  /** A failed job only marks the device as faulty for this long; the job stays visible in the job log. */
  static readonly FAILED_JOB_RELEVANT_MS = 24 * 3600000;

  isJobActive(d: RugixDevice): boolean {
    return (d.job?.status === 'running' || d.job?.status === 'queued')
      && Date.now() - (d.job.ts || 0) < RugixAgentsComponent.STALE_JOB_MS;
  }

  private isJobStale(d: RugixDevice): boolean {
    return (d.job?.status === 'running' || d.job?.status === 'queued') && !this.isJobActive(d);
  }

  // ---- fleet overview
  /** Selected view per widget; survives a re-initialisation of the widget (e.g. refresh -> updateAliases). */
  private static readonly lastView = new Map<string, 'overview' | 'devices' | 'jobs' | 'updates' | 'apps' | 'channels'>();
  view: 'overview' | 'devices' | 'jobs' | 'updates' | 'apps' | 'channels' = 'overview';

  private get widgetKey(): string {
    return String((this.ctx as any).widget?.id || (this.ctx as any).id || 'rugix');
  }

  overviewStatus: RugixDonutSegment[] = [];
  overviewOs: RugixDonutSegment[] = [];
  overviewJobs: RugixDonutSegment[] = [];
  channelRollouts: ChannelRollout[] = [];
  overviewFirmware: RugixDonutSegment[] = [];
  alerts: FleetAlert[] = [];
  readonly alertLimit = 5;
  alertsExpanded = false;

  /** Online / offline / error / warning counts for the Devices toolbar. */
  get fleetSummary(): { online: number; offline: number; error: number; warning: number; healthy: number; tasks: number } {
    const c = {online: 0, offline: 0, error: 0, warning: 0, healthy: 0, tasks: 0};
    for (const d of this.devices) {
      if (this.tasksOf(d).length) { c.tasks++; }
      if (d.active) { c.online++; } else { c.offline++; }
      if (d.health === 'error') { c.error++; } else if (d.health === 'warning') { c.warning++; } else if (d.health === 'healthy') { c.healthy++; }
    }
    return c;
  }

  // ---- overview summary tiles and collapsible charts
  private static readonly CHARTS_KEY = 'rugix.overviewCharts';
  chartsOpen = (() => { try { return localStorage.getItem(RugixAgentsComponent.CHARTS_KEY) === '1'; } catch { return false; } })();

  toggleCharts(): void {
    this.chartsOpen = !this.chartsOpen;
    try { localStorage.setItem(RugixAgentsComponent.CHARTS_KEY, this.chartsOpen ? '1' : '0'); } catch { /* not persisted */ }
  }

  get kpiOnline(): number { return this.devices.filter(d => d.active).length; }
  get kpiRunning(): number { return this.overviewJobs.find(j => j.key === 'running')?.value || 0; }
  get kpiUpToDate(): number {
    const known = this.overviewFirmware.filter(f => f.key !== 'unknown').reduce((a, f) => a + f.value, 0);
    const cur = this.overviewFirmware.find(f => f.key === 'current')?.value || 0;
    return known ? Math.round(cur / known * 100) : 0;
  }

  get shownAlerts(): FleetAlert[] {
    return this.alertsExpanded ? this.alerts : this.alerts.slice(0, this.alertLimit);
  }

  // ---- list or card layout per view (kept in the browser)
  private static readonly MODES_KEY = 'rugix.viewModes';
  viewModes: { [view: string]: 'cards' | 'list' } = RugixAgentsComponent.loadModes();

  private static loadModes(): { [view: string]: 'cards' | 'list' } {
    const modes: { [view: string]: 'cards' | 'list' } = {devices: 'list', jobs: 'list', updates: 'list', apps: 'list', channels: 'cards'};
    try {
      const v = JSON.parse(localStorage.getItem(RugixAgentsComponent.MODES_KEY) || 'null');
      if (v && typeof v === 'object') {
        Object.keys(modes).forEach(k => { if (v[k] === 'cards' || v[k] === 'list') { modes[k] = v[k]; } });
      }
    } catch { /* storage not available: defaults */ }
    return modes;
  }

  mode(view: string): 'cards' | 'list' {
    return this.viewModes[view] || 'list';
  }

  setMode(view: string, m: 'cards' | 'list'): void {
    this.viewModes = {...this.viewModes, [view]: m};
    try { localStorage.setItem(RugixAgentsComponent.MODES_KEY, JSON.stringify(this.viewModes)); } catch { /* not persisted */ }
  }

  setView(v: 'overview' | 'devices' | 'jobs' | 'updates' | 'apps' | 'channels'): void {
    this.view = v;
    this.selectedPkgId = null;
    this.selectedChannel = null;
    this.pkgPageIndex = 0;
    RugixAgentsComponent.lastView.set(this.widgetKey, v);
    setTimeout(() => this.centerView(true));
    this.syncFleet();
    if (v === 'overview' || v === 'updates' || v === 'apps') {
      this.closeDetails();
    }
  }

  /** Devices tab pre-filtered by the health class of an overview donut segment. */
  showDevices(health?: 'healthy' | 'warning' | 'error' | 'offline'): void {
    this.clearFilters();
    this.search = '';
    this.healthFilter = health || '';
    this.setView('devices');
  }

  openAlert(a: FleetAlert): void {
    const d = this.devices.find(x => x.id === a.deviceId);
    if (d && this.selectedId !== d.id) {
      this.select(d);
    }
  }

  onFirmwareSegment(key: string): void {
    this.clearFilters();
    this.search = '';
    // devices with an update available have at least a firmware task
    this.tasksFilter = key === 'differs';
    this.setView('devices');
  }

  onStatusSegment(key: string): void {
    this.showDevices(key as 'healthy' | 'warning' | 'error' | 'offline');
  }

  /** Everything that needs attention on a device, as short texts: pending commit, security bypasses and what is red in the details. */
  warningsOf(d: RugixDevice): string[] {
    const r: string[] = [];
    if (d.commitPending) { r.push(`Commit pending: running boot group ${d.activeGroup}, default is ${d.defaultGroup}`); }
    if (d.insecure) { r.push('Security bypasses enabled (development only)'); }
    const feature: [string, string][] = [['factory_reset', 'Factory reset'], ['system_commit', 'System commit'], ['system_reboot', 'System reboot'], ['app_lifecycle', 'App lifecycle']];
    for (const [key, label] of feature) {
      if (d.daemon && (d.daemon as any)[key] === false) { r.push(`${label} not available`); }
    }
    if (!d.autoCommit) { r.push('Auto-commit disabled'); }
    if (d.stateStatus === 'error') { r.push('State management: ' + (d.stateMessage || 'error')); }
    if (d.componentsConsistent === false) { r.push('Components inconsistent'); }
    if (d.componentsProblems?.length) { r.push(`${d.componentsProblems.length} component ${d.componentsProblems.length === 1 ? 'problem' : 'problems'}`); }
    if (d.job?.status === 'failed') { r.push('Last job failed'); }
    for (const a of d.apps) {
      const st = appStatusLabel(a.status);
      if (st === 'failed' || st === 'stopped') { r.push(`App ${a.name} ${st}`); }
    }
    return r;
  }

  /** Tooltip of the warning marker: one line per warning. */
  warningTip(d: RugixDevice): string {
    const w = d.warnings || [];
    return (w.length === 1 ? 'Warning' : `${w.length} warnings`) + ':\n' + w.map(x => '• ' + x).join('\n');
  }

  private computeOverview(): void {
    const OK = '#198038', WARN = '#ef6c00', ERR = '#d12730', OFF = '#9e9e9e';
    const count = {healthy: 0, warning: 0, error: 0, offline: 0};
    const alerts: FleetAlert[] = [];
    const os = new Map<string, number>();
    const jobs = {succeeded: 0, running: 0, failed: 0, none: 0};
    const fw = {current: 0, differs: 0, unknown: 0};
    const push = (d: RugixDevice, severity: 'error' | 'warning', category: string, message: string, ts?: number) => {
      alerts.push({severity, category, deviceId: d.id, device: d.label || d.name, message, ts});
      d.issues?.push({severity, category, message, ts});
    };
    for (const d of this.devices) {
      d.issues = [];
      let level: 'healthy' | 'warning' | 'error' | 'offline' = 'healthy';
      const raise = (l: 'warning' | 'error') => { if (level !== 'error') { level = (l === 'error' || level === 'healthy') ? l : level; } };
      if (!d.active) {
        level = 'offline';
        push(d, 'warning', 'connectivity', 'Device is offline', d.lastSeen);
      } else {
        if (d.insecure) {
          raise('warning'); push(d, 'warning', 'security', 'Rugix Ctrl security bypasses enabled (development only)');
        }
        if (d.stateStatus === 'error') {
          raise('error'); push(d, 'error', 'state', 'State management reports an error');
        }
        if (d.componentsConsistent === false) {
          raise('warning'); push(d, 'warning', 'components', 'Component set is inconsistent');
        }
        for (const a of d.apps) {
          const st = appStatusLabel(a.status);
          if (st === 'failed') {
            raise('error'); push(d, 'error', 'apps', `App ${a.name} failed${appStatusMessage(a.status) ? ': ' + appStatusMessage(a.status) : ''}`);
          } else if (st === 'unhealthy' || st === 'stopped') {
            raise('warning'); push(d, 'warning', 'apps', `App ${a.name} is ${st}${appStatusMessage(a.status) ? ': ' + appStatusMessage(a.status) : ''}`);
          }
        }
      }
      if (this.isJobStale(d)) {
        if (d.active) { raise('warning'); }
        push(d, 'warning', 'job', `Job ${jobLabel(d.job.title, d.job.kind)} reported no progress for ${Math.round(RugixAgentsComponent.STALE_JOB_MS / 60000)} min`.replace('  ', ' '), d.job.ts);
      }
      if (d.job?.status === 'failed' && Date.now() - d.job.ts < RugixAgentsComponent.FAILED_JOB_RELEVANT_MS) {
        push(d, 'error', 'job', `Job failed: ${d.job.failure || jobLabel(d.job.title, d.job.kind)}`.trim(), d.job.ts);
        if (d.active) { raise('error'); }
      }
      d.issues.sort((a, b) => (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1));
      d.health = level;
      d.warnings = this.warningsOf(d);
      count[level]++;
      fw[d.firmware || 'unknown']++;
      const v = d.hardware.osVersion || 'unknown';
      os.set(v, (os.get(v) || 0) + 1);
      const js = d.job?.status;
      if (js === 'succeeded') { jobs.succeeded++; } else if (this.isJobActive(d)) { jobs.running++; }
      else if (js === 'failed') { jobs.failed++; } else { jobs.none++; }
    }
    this.overviewStatus = [
      {key: 'healthy', label: 'Healthy', value: count.healthy, color: OK},
      {key: 'warning', label: 'Warning', value: count.warning, color: WARN},
      {key: 'error', label: 'Error', value: count.error, color: ERR},
      {key: 'offline', label: 'Offline', value: count.offline, color: OFF}
    ];
    const palette = ['#2f6fd1', '#7b4fd1', '#1aa5a5', '#e0a800', '#c2528b'];
    const sorted = Array.from(os.entries()).sort((a, b) => b[1] - a[1]);
    this.overviewOs = sorted.slice(0, 5).map(([v, n], i) => ({key: v, label: v, value: n, color: palette[i]}));
    const rest = sorted.slice(5).reduce((a, [, n]) => a + n, 0);
    if (rest) { this.overviewOs.push({key: 'other', label: 'Other', value: rest, color: OFF}); }
    this.overviewFirmware = [
      {key: 'current', label: 'Current', value: fw.current, color: OK},
      {key: 'differs', label: 'Update available', value: fw.differs, color: WARN},
      {key: 'unknown', label: 'No target', value: fw.unknown, color: OFF}
    ];
    this.overviewJobs = [
      {key: 'running', label: 'Running', value: jobs.running, color: '#2f6fd1'},
      {key: 'succeeded', label: 'Succeeded', value: jobs.succeeded, color: OK},
      {key: 'failed', label: 'Failed', value: jobs.failed, color: ERR},
      {key: 'none', label: 'No job yet', value: jobs.none, color: OFF}
    ];
    this.channelRollouts = this.channelNames.map(name => {
      const list = this.channelDevices(name);
      const current = list.filter(d => d.firmware === 'current').length;
      const updating = list.filter(d => d.firmware === 'differs' && this.isJobActive(d)).length;
      const awaiting = list.filter(d => d.firmware === 'differs').length - updating;
      const unknown = list.length - current - updating - awaiting;
      const offline = list.filter(d => !d.active).length;
      const pct = list.length ? Math.round(current / list.length * 1000) / 10 : 0;
      return {name, target: this.settings.channels[name] || '', isDefault: name === this.settings.defaultChannel,
        total: list.length, current, updating, awaiting, unknown, offline, pct};
    });
    const rank = (a: FleetAlert) => a.severity === 'error' ? 0 : 1;
    this.alerts = alerts.sort((a, b) => rank(a) - rank(b) || (b.ts || 0) - (a.ts || 0) || a.device.localeCompare(b.device));
  }

  alertIcon(a: FleetAlert): string {
    return a.severity === 'error' ? 'error' : 'warning';
  }

  // ---- job log (jobEvent telemetry of the last 30 days, grouped by job id)
  readonly jobsTab = 5;
  jobGroups: JobGroup[] = [];
  jobEventCount = 0;
  jobsTruncated = false;
  readonly logPageSize = 5;
  jobPageIndex = 0;
  auditPageIndex = 0;

  get jobPage(): JobGroup[] {
    return this.jobGroups.slice(this.jobPageIndex * this.logPageSize, (this.jobPageIndex + 1) * this.logPageSize);
  }

  get auditPage(): AuditLog[] {
    return this.auditLogs.slice(this.auditPageIndex * this.logPageSize, (this.auditPageIndex + 1) * this.logPageSize);
  }
  jobsLoading = false;
  jobsDeviceId = '';
  jobsLastTs = 0;
  jobsDays = 30;
  private jobToggled = new Set<string>();

  private jobsReloadTimer: any;

  /** New job events while the Job log is open: reload quietly (no spinner / button flicker), at most every 1.5 s. */
  private scheduleJobsReload(): void {
    if (this.jobsReloadTimer) {
      return;
    }
    this.jobsReloadTimer = setTimeout(() => {
      this.jobsReloadTimer = null;
      this.loadJobs(true, true);
    }, 1500);
  }

  loadJobs(force = false, silent = false): void {
    const d = this.selected;
    if (!d || this.tabIndex !== this.jobsTab || (!force && this.jobsDeviceId === d.id)) {
      return;
    }
    this.jobsDeviceId = d.id;
    this.jobsLastTs = d.lastJobEvent?.ts || 0;
    this.jobsLoading = !silent || !this.jobGroups.length;
    this.rpc.loadJobEvents(this.settings, d, 5000, Date.now() - this.jobsDays * 86400000).pipe(takeUntil(this.destroy$)).subscribe(events => {
      if (this.selectedId !== d.id) {
        return;
      }
      this.jobEventCount = events.length;
      this.jobsTruncated = events.length >= 5000;
      this.jobGroups = this.groupJobs(events);
      this.jobPageIndex = Math.min(this.jobPageIndex, Math.max(0, Math.ceil(this.jobGroups.length / this.logPageSize) - 1));
      this.jobsLoading = false;
      this.cd.markForCheck();
    });
  }

  private groupJobs(events: RugixJobEvent[]): JobGroup[] {
    const groups = new Map<string, JobGroup>();
    for (const e of [...events].sort((a, b) => a.ts - b.ts)) {
      if (!e.jobId) {
        continue;
      }
      let g = groups.get(e.jobId);
      if (!g) {
        g = {id: e.jobId, title: '', kind: '', status: 'unknown', start: e.ts, end: e.ts, progress: null, failure: '', lines: []};
        groups.set(e.jobId, g);
      }
      g.end = e.ts;
      switch (e.type) {
        case 'job-changed':
          g.title = e.title || g.title;
          g.kind = e.kind || g.kind;
          // a finished job stays finished when replayed events arrive later (same rule as `foldJobEvent`)
          if (e.status && e.status !== 'unknown' && !(isTerminalStatus(g.status as RugixJobStatus) && !isTerminalStatus(e.status))) {
            g.status = e.status;
          }
          if (e.failureMessage) {
            g.failure = e.failureMessage;
          }
          break;
        case 'install-progress':
          if (e.progress !== undefined && !isNaN(e.progress)) {
            g.progress = Math.max(0, Math.min(100, e.progress));
          }
          break;
        case 'job-output':
          if ((e.line || '').trim()) {
            g.lines.push({ts: e.ts, text: fixMojibake(e.line), kind: e.stream === 'stderr' ? 'stderr' : 'stdout'});
          }
          break;
        default:
          if (e.message) {
            g.lines.push({ts: e.ts, text: e.message, kind: 'meta'});
          }
      }
    }
    return Array.from(groups.values()).sort((a, b) => b.start - a.start);
  }

  jobOpen(j: JobGroup): boolean {
    return this.jobToggled.has(j.id);
  }

  toggleJob(j: JobGroup): void {
    if (this.jobToggled.has(j.id)) {
      this.jobToggled.delete(j.id);
    } else {
      this.jobToggled.add(j.id);
    }
  }

  jobIcon(kind: string): string {
    switch (kind) {
      case 'system-update': return 'download_for_offline';
      case 'app-install': return 'apps';
      case 'app-action': return 'tune';
      default: return 'settings';
    }
  }

  jobDuration(j: JobGroup): string {
    const s = Math.round((j.end - j.start) / 1000);
    if (s < 1) { return ''; }
    return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
  }

  copied = '';

  copy(text: string): void {
    try { navigator.clipboard?.writeText(text); } catch { /* ignore */ }
    this.copied = text;
    setTimeout(() => { this.copied = ''; this.cd.markForCheck(); }, 1500);
  }

  // ---- audit log (ThingsBoard audit logs of the device entity)
  readonly auditTab = 6;
  auditLogs: AuditLog[] = [];
  auditLoading = false;
  auditError = '';
  auditDeviceId = '';
  auditDays = 30;

  loadAudit(force = false): void {
    const id = this.selectedId;
    if (!id || this.tabIndex !== this.auditTab || (!force && this.auditDeviceId === id)) {
      return;
    }
    this.auditDeviceId = id;
    this.auditLoading = true;
    this.auditError = '';
    const now = Date.now();
    const link = new TimePageLink(100, 0, null, {property: 'createdTime', direction: 'DESC' as any}, now - this.auditDays * 86400000, now);
    this.auditService.getAuditLogsByEntityId({entityType: EntityType.DEVICE, id}, link, {ignoreLoading: true, ignoreErrors: true} as any).pipe(takeUntil(this.destroy$)).subscribe({
      next: page => {
        if (this.selectedId === id) {
          this.auditLogs = page.data || [];
          this.auditPageIndex = Math.min(this.auditPageIndex, Math.max(0, Math.ceil(this.auditLogs.length / this.logPageSize) - 1));
          this.auditLoading = false;
          this.cd.markForCheck();
        }
      },
      error: err => {
        this.auditLogs = [];
        this.auditLoading = false;
        this.auditError = err?.status === 403
          ? 'Audit logs are not available for your user role.'
          : (err?.error?.message || err?.message || 'Audit logs could not be loaded.');
        this.cd.markForCheck();
      }
    });
  }

  auditAction(l: AuditLog): string {
    const s = String(l.actionType || '').toLowerCase().replace(/_/g, ' ');
    return s.charAt(0).toUpperCase() + s.slice(1);
  }

  auditDetails(l: AuditLog): string {
    const data = l.actionData || {};
    const rpc = data.rpcRequest || data;
    let text = '';
    if (rpc?.method) {
      const params = typeof rpc.params === 'string' ? rpc.params : JSON.stringify(rpc.params ?? {});
      text = rpc.method + (params && !['{}', '{"query":{}}', 'null'].includes(params) ? ' ' + params : '');
    } else if (Object.keys(data).length) {
      text = JSON.stringify(data);
    }
    if (l.actionFailureDetails) {
      text = (text ? text + ' – ' : '') + l.actionFailureDetails;
    }
    return text;
  }

  // ---- resources (IoT Gateway machineStats)
  readonly resourcesTab = 4;
  readonly statsRanges = RUGIX_STATS_RANGES;
  statsRange: RugixStatsRange = RUGIX_STATS_RANGES[1];
  statsLatest?: RugixMachineStat;
  statsLoading = false;
  statsError = '';
  statsGateway: Device | null = null;
  cpuSeries: RugixChartSeries[] = [];
  memSeries: RugixChartSeries[] = [];
  rssSeries: RugixChartSeries[] = [];
  diskSeries: RugixChartSeries[] = [];
  private statsTimer?: Subscription;
  private gateways = new Map<string, Device>();

  readonly systemActions: SystemActionInfo[] = [
    {action: 'reboot', icon: 'restart_alt', label: 'Reboot',
      ack: 'I understand that the device is unavailable while it reboots.',
      message: () => ''},
    {action: 'rebootSpare', icon: 'swap_horiz', label: 'Reboot (Spare)', caution: true,
      ack: 'I understand that the device reboots into the spare system and falls back if it is not committed.',
      message: () => ''},
    {action: 'commit', icon: 'task_alt', label: 'Commit',
      ack: 'I understand that the running system becomes the default and the previous system is no longer the fallback.',
      message: () => ''},
    {action: 'factoryReset', icon: 'delete_forever', label: 'Factory reset', warn: true,
      ack: 'I understand that all persistent state is erased and the device reboots. This cannot be undone.',
      message: () => ''}
  ];

  readonly appActions: { action: RugixAppAction; icon: string; label: string; warn?: boolean }[] = [
    {action: 'appStart', icon: 'play_arrow', label: 'Start'},
    {action: 'appStop', icon: 'stop', label: 'Stop'},
    {action: 'appActivate', icon: 'bolt', label: 'Activate'},
    {action: 'appDeactivate', icon: 'power_settings_new', label: 'Deactivate'},
    {action: 'appRollback', icon: 'undo', label: 'Roll back'},
    {action: 'appGc', icon: 'cleaning_services', label: 'Remove old generations'},
    {action: 'appRemove', icon: 'delete', label: 'Remove', warn: true}
  ];

  readonly revpiIcon = REVPI_ICON;
  readonly brandLogo = ALOIS_MUELLER_LOGO;
  readonly capabilityLabel = capabilityLabel;
  componentFilter = '';
  readonly formatBytes = formatBytes;
  readonly appStatusLabel = appStatusLabel;
  readonly revpiSerial = revpiSerial;
  readonly appStatusMessage = appStatusMessage;
  readonly jt = jobLabel;

  constructor(private dialog: MatDialog,
              private rpc: RugixRpcService,
              private auditService: AuditLogService,
              private cd: ChangeDetectorRef,
              private host: ElementRef<HTMLElement>,
              private ngZone: NgZone) {
  }

  @HostListener('document:keydown.escape')
  onEscape(): void {
    // Escape closes an open menu or drop-down first, not the panel behind it
    if (document.querySelector('.cdk-overlay-pane .mat-mdc-menu-panel, .cdk-overlay-pane .mat-mdc-select-panel')) {
      return;
    }
    if (this.selectedChannel && !this.dialog.openDialogs.length) {
      this.closeChannel();
      this.cd.markForCheck();
    } else if (this.selectedPkgId && !this.dialog.openDialogs.length) {
      this.closePkg();
      this.cd.markForCheck();
    } else if (this.selectedId && !this.dialog.openDialogs.length) {
      this.closeDetails();
      this.cd.markForCheck();
    }
  }

  ngOnInit(): void {
    this.ctx.$scope.rugixAgentsComponent = this;
    // polling must not trigger a change-detection run of the whole ThingsBoard app every 400 ms
    this.ngZone.runOutsideAngular(() => {
      this.arrowTimer = setInterval(() => {
        this.syncFlowMode();
        this.syncDetailsLayout();
        const vbar = this.host.nativeElement.querySelector('.view-tabs') as HTMLElement;
        if (vbar) {
          this.updateViewArrows(vbar);
        }
        const bar = this.host.nativeElement.querySelector('.tabbar') as HTMLElement;
        if (bar) {
          this.updateTabArrows(bar);
        } else if (this.tabCanLeft || this.tabCanRight) {
          this.ngZone.run(() => { this.tabCanLeft = this.tabCanRight = false; this.cd.markForCheck(); });
        }
      }, 400);
    });
    this.settings = mergeRugixSettings(this.ctx.settings);
    this.pageSize = this.settings.defaultPageSize;
    this.view = RugixAgentsComponent.lastView.get(this.widgetKey) || (this.settings.defaultView === 'devices' ? 'devices' : 'overview');
    this.syncFleet();
    this.onDataUpdated();
    // a job turns "stale" with the passing of time, without any new data: re-evaluate once a minute
    this.staleTimer = setInterval(() => { this.computeOverview(); this.cd.markForCheck(); }, 60000);
    this.loadChannels();
    this.loadPackages();
    setTimeout(() => this.centerView(false), 300);
  }

  ngOnDestroy(): void {
    clearInterval(this.arrowTimer);
    clearInterval(this.staleTimer);
    this.verifyTimers.forEach(t => clearTimeout(t));
    clearTimeout(this.jobsReloadTimer);
    this.fleetTimer?.unsubscribe();
    this.destroy$.next();
    this.destroy$.complete();
    this.restoreFlow();
    this.restoreClip();
    this.statsTimer?.unsubscribe();
    delete this.ctx.$scope.rugixAgentsComponent;
  }

  // ------------------------------------------------------------------ data

  onDataUpdated(): void {
    const byId = new Map<string, RugixDevice>();
    const slotRaw = new Map<string, { [name: string]: any }>();
    for (const item of (this.ctx.data || [])) {
      const ds = item.datasource;
      const id: string = ds?.entityId;
      if (!id) {
        continue;
      }
      let device = byId.get(id);
      if (!device) {
        device = newDevice(id, ds.entityName, ds.entityLabel);
        byId.set(id, device);
        slotRaw.set(id, {});
      }
      const last = item.data?.length ? item.data[item.data.length - 1] : null;
      if (last) {
        if (item.dataKey.name === this.settings.keys.active && last[0]) {
          device.stateSince = last[0];
          if (!device.lastSeen) {
            device.lastSeen = last[0];
          }
        }
        applyValue(device, item.dataKey.name, last[1], this.settings.keys, slotRaw.get(id));
        if (item.dataKey.name === this.settings.keys.jobEvent && device.lastJobEvent && last[0]) {
          device.lastJobEvent.ts = last[0];
        }
      }
    }
    this.devices = Array.from(byId.values()).map(d => {
      d.slots = parseSlots(slotRaw.get(d.id));
      const fresh = this.appsOverride.get(d.id);
      if (fresh && fresh.until < Date.now()) {
        this.appsOverride.delete(d.id);
      }
      d.apps = mergeApps(fresh && fresh.until >= Date.now() ? fresh.apps : d.apps, d.componentList);
      d.commitPending = !!d.activeGroup && !!d.defaultGroup && d.activeGroup !== d.defaultGroup;
      const pending = this.channelPending.get(d.id);
      if (pending) {
        if (d.channel === pending.channel || pending.until < Date.now()) {
          this.channelPending.delete(d.id);
        } else {
          d.channel = pending.channel;
        }
      }
      this.updateTargets(d);
      this.trackJob(d);
      return d;
    }).sort((a, b) => (a.label || a.name).localeCompare(b.label || b.name));
    this.computeOverview();
    const sel = this.selected;
    if (sel && this.tabIndex === this.jobsTab && (sel.lastJobEvent?.ts || 0) !== this.jobsLastTs) {
      this.scheduleJobsReload();
    }
    if (this.selectedId && !byId.has(this.selectedId)) {
      this.closeDetails();
    }
    this.pageIndex = Math.min(this.pageIndex, Math.max(0, Math.ceil(this.filtered.length / this.pageSize) - 1));
    [...this.checked].filter(id => !byId.has(id)).forEach(id => this.checked.delete(id));
    this.cd.markForCheck();
    this.ctx.detectChanges();
  }

  statusFilter: 'all' | 'online' | 'offline' = 'all';
  healthFilter: '' | 'healthy' | 'warning' | 'error' | 'offline' = '';

  /** Only devices with open tasks. */
  tasksFilter = false;
  channelSaving = false;

  // ---- Updates / Apps views (ThingsBoard OTA packages with an external URL)
  packagesAll: OtaPackageInfo[] = [];
  pkgLoading = false;

  get canEditPackages(): boolean {
    return (this.settings.access.packages || []).includes(this.ctx.currentUser?.authority) && this.ctx.currentUser?.authority !== 'SYS_ADMIN';
  }

  get pkgType(): OtaUpdateType {
    return this.view === 'apps' ? OtaUpdateType.SOFTWARE : OtaUpdateType.FIRMWARE;
  }

  get pkgList(): OtaPackageInfo[] {
    return this.packagesAll.filter(p => p.type === this.pkgType);
  }

  pkgPageIndex = 0;
  pkgPageSize = 10;

  /** The packages of the current page (same paging as the device table). */
  get pkgPage(): OtaPackageInfo[] {
    const max = Math.max(0, Math.ceil(this.pkgList.length / this.pkgPageSize) - 1);
    const i = Math.min(this.pkgPageIndex, max);
    return this.pkgList.slice(i * this.pkgPageSize, (i + 1) * this.pkgPageSize);
  }

  onPkgPage(e: PageEvent): void {
    this.pkgPageIndex = e.pageIndex;
    this.pkgPageSize = e.pageSize;
  }

  onFleetPage(e: PageEvent): void {
    this.fleetPageIndex = e.pageIndex;
    this.fleetPageSize = e.pageSize;
  }

  loadPackages(): void {
    this.pkgLoading = true;
    this.rpc.listPackages().pipe(takeUntil(this.destroy$)).subscribe({
      next: list => { this.packagesAll = list; this.pkgLoading = false; this.cd.markForCheck(); this.ctx.detectChanges(); },
      error: () => { this.pkgLoading = false; this.cd.markForCheck(); }
    });
  }

  displayUrl = displayUrl;

  selectedPkgId: string | null = null;

  get selectedPkg(): OtaPackageInfo | undefined {
    return this.selectedPkgId ? this.packagesAll.find(p => p.id.id === this.selectedPkgId) : undefined;
  }

  selectPkg(p: OtaPackageInfo): void {
    this.selectedPkgId = this.selectedPkgId === p.id.id ? null : p.id.id;
    setTimeout(() => this.syncDetailsLayout());
  }

  closePkg(): void {
    this.selectedPkgId = null;
    setTimeout(() => this.syncDetailsLayout());
  }

  // ---- channel details (side panel like the package details)
  selectedChannel: string | null = null;
  chDevFilter: 'all' | 'current' | 'differs' = 'all';

  selectChannel(name: string): void {
    this.closeDetails();
    this.selectedChannel = this.selectedChannel === name ? null : name;
    this.chDevFilter = 'all';
    setTimeout(() => this.syncDetailsLayout());
  }

  closeChannel(): void {
    this.selectedChannel = null;
    setTimeout(() => this.syncDetailsLayout());
  }

  /** The channel panel stays open only while the channel exists. */
  get channelOpen(): string | null {
    return this.selectedChannel !== null && this.chDraft.some(c => c.name === this.selectedChannel) ? this.selectedChannel : null;
  }

  /** Devices following a channel, optionally only the up-to-date or the outdated ones. */
  channelDevices(name: string, filter: 'all' | 'current' | 'differs' = 'all'): RugixDevice[] {
    return this.devices.filter(d => this.channelOf(d) === name && (filter === 'all' || d.firmware === filter));
  }

  /** The firmware package of the Updates view that matches the saved target version of a channel. */
  channelPackage(name: string): OtaPackageInfo | undefined {
    const v = this.settings.channels[name];
    return v ? this.packagesAll.find(p => p.type === OtaUpdateType.FIRMWARE && sameVersion(p.version, v)) : undefined;
  }

  /** Saved app targets of a channel with the number of devices that run the target version. */
  channelAppTargets(name: string): { app: string; version: string; devices: number; onTarget: number }[] {
    const list = this.channelDevices(name);
    return Object.entries(this.settings.appTargets?.[name] || {}).map(([app, version]) => {
      const running = list.map(d => d.apps.find(a => a.name.toLowerCase() === app.toLowerCase())).filter((a): a is RugixApp => !!a);
      return {app, version, devices: running.length, onTarget: running.filter(a => sameVersion(a.version, version)).length};
    });
  }

  openChannelFromOverview(name: string): void {
    this.setView('channels');
    this.selectChannel(name);
  }

  openChannelDevice(d: RugixDevice): void {
    this.selectedChannel = null;
    this.selectedId = null;
    this.select(d);
  }

  upgradeChannel(name: string): void {
    this.openInstall(this.channelDevices(name, 'differs'), 'system');
  }

  private metaCache = new Map<string, ReturnType<typeof splitDescription>>();

  /** Readable description text and metadata of a package (parsed once per description). */
  pkgInfo(p: OtaPackageInfo): ReturnType<typeof splitDescription> {
    const desc: string = p.additionalInfo?.description || '';
    const key = p.id.id + '\u0000' + desc;
    let v = this.metaCache.get(key);
    if (!v) {
      v = splitDescription(desc);
      this.metaCache.set(key, v);
    }
    return v;
  }
  hashParts = hashParts;

  /** Online devices whose update available from their channel target, grouped by target version. */
  get outdatedGroups(): { target: string; channels: string; devices: RugixDevice[] }[] {
    const map = new Map<string, RugixDevice[]>();
    for (const d of this.devices) {
      if (d.active && d.firmware === 'differs' && d.target) {
        map.set(d.target, [...(map.get(d.target) || []), d]);
      }
    }
    return Array.from(map.entries()).map(([target, devices]) => ({
      target, devices, channels: Array.from(new Set(devices.map(d => this.channelOf(d)))).join(', ')
    })).sort((a, b) => b.devices.length - a.devices.length);
  }

  /** Release channels whose target version is this firmware package (comma separated, empty when none). */
  channelsOf(p: OtaPackageInfo): string {
    return Object.entries(this.settings.channels).filter(([, v]) => sameVersion(v, p.version)).map(([k]) => k).join(', ');
  }

  /** Firmware versions known from the Updates view, newest first – the choices for a channel's target version. */
  get firmwareVersions(): string[] {
    const set = new Set(this.packagesAll.filter(p => p.type === OtaUpdateType.FIRMWARE && p.version).map(p => p.version));
    return Array.from(set).sort((a, b) => compareVersions(b, a) || 0);
  }

  /** Dropdown options for a target version; keeps a stored version that is no longer in the Updates list. */
  versionOptions(current: string): string[] {
    const list = this.firmwareVersions;
    return current && !list.some(v => sameVersion(v, current)) ? [current, ...list] : list;
  }

  openPackage(pkg?: OtaPackageInfo): void {
    if (!this.canEditPackages) {
      return;
    }
    this.dialog.open<RugixPackageDialogComponent, RugixPackageDialogData, boolean>(RugixPackageDialogComponent, {
      data: {type: this.pkgType as OtaUpdateType.FIRMWARE | OtaUpdateType.SOFTWARE, pkg, requireHttps: this.settings.security.requireHttps}, autoFocus: false, restoreFocus: true, maxWidth: '95vw', width: '520px'
    }).afterClosed().subscribe(saved => saved && this.loadPackages());
  }

  deletePackage(pkg: OtaPackageInfo): void {
    if (!this.canEditPackages) {
      return;
    }
    const used = pkg.type === OtaUpdateType.FIRMWARE ? Object.entries(this.settings.channels).filter(([, v]) => sameVersion(v, pkg.version)).map(([k]) => k) : [];
    this.dialog.open<RugixConfirmDialogComponent, RugixConfirmDialogData, RugixConfirmDialogResult>(RugixConfirmDialogComponent, {
      data: {
        title: `Remove ${pkg.type === OtaUpdateType.FIRMWARE ? 'firmware update' : 'app'}`,
        message: `Remove "${pkg.title || pkg.version}" (${pkg.version}) from ThingsBoard?${used.length ? ` The ${used.join(', ')} channel still targets this version.` : ''}`,
        confirmLabel: 'Remove', warn: true,
        acknowledge: 'I understand that the package is deleted and can no longer be installed from here.'
      }, autoFocus: false, restoreFocus: true, maxWidth: '95vw'
    }).afterClosed().subscribe(r => r && this.rpc.deletePackage(pkg.id.id).pipe(takeUntil(this.destroy$)).subscribe({
      next: () => this.loadPackages(),
      error: err => this.ctx.showErrorToast(`Could not remove: ${err?.error?.message || err?.message || err}`)
    }));
  }

  // ---- Channels view (config stored as tenant attribute)
  chDraft: { name: string; version: string }[] = [];
  /** App target versions of the draft: one row per channel and app. */
  chApps: { channel: string; app: string; version: string }[] = [];
  chDefault = '';
  chDirty = false;
  chSaving = false;
  /** The Channels view is read-only until the Edit button is pressed. */
  chEditing = false;
  /** Where the effective channel configuration comes from. */
  chSource: 'tenant' | 'widget' = 'widget';

  private get tenantId(): string | undefined {
    return (this.ctx.currentUser as any)?.tenantId;
  }

  get canEditChannels(): boolean {
    return !!this.tenantId && (this.settings.access.channels || []).includes(this.ctx.currentUser?.authority);
  }

  /** Reload the channels (and the packages their versions come from); not while the channels are being edited. */
  reloadChannels(): void {
    if (!this.chEditing && !this.chSaving) {
      this.loadChannels();
      this.loadPackages();
    }
  }

  private loadChannels(): void {
    this.resetDraft();
    if (!this.tenantId) {
      return;
    }
    this.rpc.loadChannelConfig(this.settings, this.tenantId).pipe(takeUntil(this.destroy$)).subscribe(cfg => {
      if (cfg) {
        this.settings.channels = cfg.channels;
        this.settings.appTargets = cfg.appTargets;
        this.settings.defaultChannel = Object.prototype.hasOwnProperty.call(cfg.channels, cfg.defaultChannel) ? cfg.defaultChannel : Object.keys(cfg.channels)[0] || '';
        this.chSource = 'tenant';
        this.resetDraft();
        this.refreshFirmware();
      }
    });
  }

  /** Firmware and app versions of a device compared with the targets of its release channel. */
  private updateTargets(d: RugixDevice): void {
    const channel = this.channelOf(d);
    d.target = channelTarget(this.settings.channels, channel);
    d.firmware = d.target ? firmwareState(d.hardware.osVersion, d.target) : 'unknown';
    for (const a of d.apps) {
      a.target = appTarget(this.settings.appTargets, channel, a.name);
      a.versionState = a.target ? firmwareState(a.version, a.target) : 'unknown';
    }
    d.appsOutdated = d.apps.filter(a => a.versionState === 'differs').length;
  }

  /** Apps of a device whose version differs from the channel target, for tooltips. */
  outdatedAppsText(d: RugixDevice): string {
    return d.apps.filter(a => a.versionState === 'differs').map(a => `${a.name} ${a.version || '?'} → ${a.target}`).join(', ');
  }

  private refreshFirmware(): void {
    for (const d of this.devices) {
      this.updateTargets(d);
    }
    this.computeOverview();
    this.cd.markForCheck();
    this.ctx.detectChanges();
  }

  cancelChannelEdit(): void {
    this.chEditing = false;
    this.resetDraft();
  }

  resetDraft(): void {
    this.chDraft = Object.entries(this.settings.channels).map(([name, version]) => ({name, version: version || ''}));
    this.chApps = [];
    for (const [channel, apps] of Object.entries(this.settings.appTargets || {})) {
      Object.entries(apps).forEach(([app, version]) => this.chApps.push({channel, app, version}));
    }

    this.chDefault = this.settings.defaultChannel;
    this.chDirty = false;
  }

  /** Devices following a channel, and how many of them are outdated. */
  channelStats(name: string): { devices: number; outdated: number; current: number } {
    const list = this.devices.filter(d => this.channelOf(d) === name);
    return {devices: list.length, outdated: list.filter(d => d.firmware === 'differs').length, current: list.filter(d => d.firmware === 'current').length};
  }

  /** Popup to add a channel (name and optional target version). */
  openAddChannel(): void {
    this.dialog.open<RugixChannelDialogComponent, RugixChannelDialogData, RugixChannelDialogResult>(RugixChannelDialogComponent, {
      data: {existing: this.chDraft.map(c => c.name), versions: this.firmwareVersions}, autoFocus: 'first-tabbable', restoreFocus: true, maxWidth: '95vw', width: '480px'
    }).afterClosed().subscribe(r => {
      if (r) {
        this.chDraft = [...this.chDraft, {name: r.name, version: r.version}];
        if (!this.chDefault) { this.chDefault = r.name; }
        this.chDirty = true;
        this.cd.markForCheck();
      }
    });
  }

  /** A click on a channel row (outside of its controls) opens the channel details. */
  onChannelRow(e: Event, name: string): void {
    if (!(e.target as HTMLElement).closest('button, mat-select, mat-form-field, input, a, .mat-mdc-select-panel')) {
      this.selectChannel(name);
    }
  }

  removeChannel(name: string): void {
    this.chDraft = this.chDraft.filter(c => c.name !== name);
    if (this.selectedChannel === name) { this.selectedChannel = null; }
    this.chApps = this.chApps.filter(r => r.channel !== name);
    if (this.chDefault === name) { this.chDefault = this.chDraft[0]?.name || ''; }
    this.chDirty = true;
  }

  /** `''` when the new channel name is acceptable. */
  chNameError(name: string): string {
    if (!name) { return 'Enter a name'; }
    if (!CHANNEL_NAME.test(name)) { return 'Use lower-case letters, digits, . _ -'; }
    return this.chDraft.some(c => c.name === name) ? 'Channel exists' : '';
  }

  appRows(channel: string): { channel: string; app: string; version: string }[] {
    return this.chApps.filter(r => r.channel === channel);
  }

  /** Apps that can still get a target in a channel: the apps of the Apps list (software packages) not set there yet. */
  appChoices(channel: string): string[] {
    const used = new Set(this.appRows(channel).map(r => r.app.toLowerCase()));
    const names = new Set(this.packagesAll.filter(p => p.type === OtaUpdateType.SOFTWARE && p.title).map(p => p.title));
    return Array.from(names).filter(n => !used.has(n.toLowerCase())).sort((a, b) => a.localeCompare(b));
  }

  addAppTarget(channel: string, app: string): void {
    if (!app || this.appRows(channel).some(r => r.app === app)) {
      return;
    }
    this.chApps = [...this.chApps, {channel, app, version: ''}];
    this.chDirty = true;
  }

  removeAppTarget(row: { channel: string; app: string }): void {
    this.chApps = this.chApps.filter(r => r !== row);
    this.chDirty = true;
  }

  /** Versions offered for an app: the versions of its software packages in the Apps list, nothing else. */
  appVersionOptions(app: string, current: string): string[] {
    const key = app.toLowerCase();
    const list: string[] = [];
    this.packagesAll.filter(p => p.type === OtaUpdateType.SOFTWARE && p.version && (p.title || '').toLowerCase() === key)
      .forEach(p => { if (!list.some(x => sameVersion(x, p.version))) { list.push(p.version); } });
    list.sort((a, b) => compareVersions(b, a) ?? b.localeCompare(a));
    return current && !list.some(x => sameVersion(x, current)) ? [current, ...list] : list;
  }

  chVersionInvalid(v: string): boolean {
    return !!v.trim() && compareVersions(v, v) === null;
  }

  get chValid(): boolean {
    return this.chDraft.length > 0 && this.chDraft.some(c => c.name === this.chDefault) && !this.chDraft.some(c => this.chVersionInvalid(c.version))
      && !this.chApps.some(r => this.chVersionInvalid(r.version));
  }

  saveChannels(): void {
    if (!this.canEditChannels || !this.chValid || this.chSaving) {
      return;
    }
    const channels: { [name: string]: string } = {};
    this.chDraft.forEach(c => channels[c.name] = c.version.trim());
    const apps: { [channel: string]: { [app: string]: string } } = {};
    this.chApps.filter(r => r.version.trim() && Object.prototype.hasOwnProperty.call(channels, r.channel)).forEach(r => {
      (apps[r.channel] = apps[r.channel] || {})[r.app] = r.version.trim();
    });
    const config = {channels, defaultChannel: this.chDefault, appTargets: apps};
    this.chSaving = true;
    this.rpc.saveChannelConfig(this.settings, this.tenantId, config).pipe(takeUntil(this.destroy$)).subscribe({
      next: () => {
        this.settings.channels = channels;
        this.settings.appTargets = apps;
        this.settings.defaultChannel = this.chDefault;
        this.chSource = 'tenant';
        this.chSaving = false;
        this.chEditing = false;
        this.resetDraft();
        this.refreshFirmware();
      },
      error: err => {
        this.chSaving = false;
        this.ctx.showErrorToast(`Could not save channels: ${err?.error?.message || err?.message || err}`);
        this.cd.markForCheck();
      }
    });
  }

  channelUsedBy(name: string): number {
    return this.channelStats(name).devices;
  }

  get filtersActive(): boolean {
    return this.statusFilter !== 'all' || !!this.healthFilter || this.tasksFilter;
  }

  toggleTasks(): void {
    this.tasksFilter = !this.tasksFilter;
    this.pageIndex = 0;
  }

  channelOf(d: RugixDevice): string {
    return d.channel || this.settings.defaultChannel;
  }

  get channelNames(): string[] {
    return Object.keys(this.settings.channels);
  }

  /** Ask for the new release channel of a device (server attribute) and re-evaluate its firmware state. */
  openChannelDialog(d: RugixDevice): void {
    if (this.channelSaving || !this.allowed('install') || !this.channelNames.length) {
      return;
    }
    const from = this.channelOf(d);
    const options = this.channelNames.includes(from) ? this.channelNames : [from, ...this.channelNames];
    this.dialog.open<RugixConfirmDialogComponent, RugixConfirmDialogData, RugixConfirmDialogResult>(
      RugixConfirmDialogComponent, {
        data: {
          title: 'Change release channel',
          message: '',
          confirmLabel: 'Change channel', caution: true,
          choice: {
            label: 'New release channel', options, value: from,
            describe: channel => {
              const target = channelTarget(this.settings.channels, channel);
              return `"${d.label || d.name}" will follow the ${channel} channel${target ? ` (target ${target})` : ''} instead of ${from}. This does not install anything by itself.`;
            }
          },
          reason: {required: this.settings.security.requireReason},
          acknowledge: 'I understand that the update status of this device is evaluated against the new channel.',
          transition: {from, to: from, caption: 'Channel'}
        },
        autoFocus: false, restoreFocus: true, maxWidth: '95vw'
      }).afterClosed().subscribe(r => {
      if (r?.choice && r.choice !== from) {
        this.record(d, 'setChannel', r.reason, r.choice);
        this.applyChannel(d, r.choice);
      }
    });
  }

  /** Set the release channel of all selected devices (one confirmation, one change record per device). */
  openBulkChannelDialog(): void {
    const devices = this.checkedDevices;
    if (this.channelSaving || !this.allowed('install') || !devices.length || !this.channelNames.length) {
      return;
    }
    const current = Array.from(new Set(devices.map(d => this.channelOf(d))));
    const from = current.length === 1 ? current[0] : `${current.length} channels`;
    const n = devices.length;
    const threshold = this.settings.security.bulkConfirmThreshold;
    this.dialog.open<RugixConfirmDialogComponent, RugixConfirmDialogData, RugixConfirmDialogResult>(
      RugixConfirmDialogComponent, {
        data: {
          title: `Change release channel of ${n} ${n === 1 ? 'device' : 'devices'}`,
          message: '',
          confirmLabel: 'Change channel', caution: true,
          choice: {
            label: 'New release channel', options: this.channelNames, value: current.length === 1 ? current[0] : '',
            describe: channel => {
              const target = channelTarget(this.settings.channels, channel);
              return `${n} ${n === 1 ? 'device' : 'devices'} will follow the ${channel} channel${target ? ` (target ${target})` : ''}. This does not install anything by itself.`;
            }
          },
          reason: {required: this.settings.security.requireReason},
          typeToConfirm: threshold > 0 && n > threshold ? String(n) : undefined,
          acknowledge: 'I understand that the update status of these devices is evaluated against the new channel.',
          transition: {from, to: from, caption: 'Channel'}
        },
        autoFocus: false, restoreFocus: true, maxWidth: '95vw'
      }).afterClosed().subscribe(r => {
      if (r?.choice) {
        this.applyChannelBulk(devices.filter(d => this.channelOf(d) !== r.choice), r.choice, r.reason);
      }
    });
  }

  private applyChannelBulk(devices: RugixDevice[], channel: string, reason?: string): void {
    if (!devices.length) {
      return;
    }
    this.channelSaving = true;
    forkJoin(devices.map(d => this.rpc.setChannel(this.settings, d, channel).pipe(
      map(() => ({d, error: ''})), catchError(err => of({d, error: err?.message || String(err)}))
    ))).pipe(takeUntil(this.destroy$)).subscribe(results => {
      this.channelSaving = false;
      for (const {d, error} of results) {
        if (!error) {
          this.record(d, 'setChannel', reason, channel);
          this.channelPending.set(d.id, {channel, until: Date.now() + RugixAgentsComponent.PENDING_MS});
          d.channel = channel;
          d.target = channelTarget(this.settings.channels, channel);
          d.firmware = d.target ? firmwareState(d.hardware.osVersion, d.target) : 'unknown';
        }
      }
      const failed = results.filter(r => r.error);
      if (failed.length) {
        this.ctx.showErrorToast(`Channel not changed on ${failed.length} of ${results.length} devices (${failed.slice(0, 3).map(f => f.d.label || f.d.name).join(', ')}${failed.length > 3 ? ', …' : ''}): ${failed[0].error}`);
      }
      this.computeOverview();
      this.cd.markForCheck();
      this.ctx.detectChanges();
    });
  }

  /** Channel just saved, until the attribute subscription delivers it (the next data update would show the old one). */
  private channelPending = new Map<string, { channel: string; until: number }>();
  private static readonly PENDING_MS = 60000;

  private applyChannel(d: RugixDevice, channel: string): void {
    this.channelSaving = true;
    this.rpc.setChannel(this.settings, d, channel).pipe(takeUntil(this.destroy$)).subscribe({
      next: () => {
        this.channelPending.set(d.id, {channel, until: Date.now() + RugixAgentsComponent.PENDING_MS});
        d.channel = channel;
        this.updateTargets(d);
        this.channelSaving = false;
        this.computeOverview();
        this.cd.markForCheck();
        this.ctx.detectChanges();
      },
      error: err => {
        this.channelSaving = false;
        this.ctx.showErrorToast(`Could not set channel: ${err?.message || err}`);
        this.cd.markForCheck();
      }
    });
  }

  autoCommitBusy = false;

  /** Enable or disable the automatic commit of a device (a rule chain commits a new system after the device reconnected). */
  openAutoCommitDialog(d: RugixDevice): void {
    if (this.autoCommitBusy || !this.allowed('power')) {
      return;
    }
    const enabled = !d.autoCommit;
    this.dialog.open<RugixConfirmDialogComponent, RugixConfirmDialogData, RugixConfirmDialogResult>(
      RugixConfirmDialogComponent, {
        data: {
          title: enabled ? 'Enable auto-commit' : 'Disable auto-commit',
          message: enabled
            ? `"${d.label || d.name}" is committed automatically when it runs a different boot group than the default one after it reconnected. The previous system is then no longer the fallback.`
            : `"${d.label || d.name}" is no longer committed automatically. A new system has to be committed by hand, otherwise the device falls back on the next reboot.`,
          confirmLabel: enabled ? 'Enable auto-commit' : 'Disable auto-commit', caution: enabled,
          reason: {required: this.settings.security.requireReason},
          acknowledge: enabled ? 'I understand that a new system is committed without a manual check.' : 'I understand that a new system has to be committed by hand.',
          transition: {from: enabled ? 'OFF' : 'ON', to: enabled ? 'ON' : 'OFF', caption: 'Auto-commit'}
        },
        autoFocus: false, restoreFocus: true, maxWidth: '95vw'
      }).afterClosed().subscribe(r => {
      if (!r) {
        return;
      }
      this.autoCommitBusy = true;
      this.rpc.setAutoCommit(this.settings, d, enabled).pipe(takeUntil(this.destroy$)).subscribe({
        next: () => {
          d.autoCommit = enabled;
          this.record(d, enabled ? 'autoCommitOn' : 'autoCommitOff', r.reason);
          this.autoCommitBusy = false;
          this.cd.markForCheck();
          this.ctx.detectChanges();
        },
        error: err => {
          this.autoCommitBusy = false;
          this.ctx.showErrorToast(`Could not change auto-commit: ${err?.message || err}`);
          this.cd.markForCheck();
        }
      });
    });
  }

  toggleHealth(h: 'healthy' | 'warning' | 'error'): void {
    this.healthFilter = this.healthFilter === h ? '' : h;
    this.pageIndex = 0;
  }

  setStatusFilter(v: 'all' | 'online' | 'offline'): void {
    this.statusFilter = v;
    this.pageIndex = 0;
  }

  clearFilters(): void {
    this.statusFilter = 'all';
    this.healthFilter = '';
    this.tasksFilter = false;
    this.pageIndex = 0;
  }

  // ---- access control (UI level)
  allowed(kind: 'install' | 'power' | 'factoryReset'): boolean {
    const authority = this.ctx.currentUser?.authority;
    return (this.settings.access[kind] || []).includes(authority);
  }

  kindOf(a: SystemActionInfo): 'power' | 'factoryReset' {
    return a.action === 'factoryReset' ? 'factoryReset' : 'power';
  }

  /** Disabled when offline, not allowed for the user's role, or switched off in the device's Rugix Ctrl daemon. */
  blocked(d: RugixDevice, kind: 'install' | 'power' | 'factoryReset', feature?: RugixDaemonFeature): boolean {
    return !d.active || !this.allowed(kind) || this.jobLocked(d) || (!!feature && !this.featureOn(d, feature));
  }

  /** How long a job may report no event and still lock the device: a job that went silent must not block it for good. */
  private static readonly JOB_LOCK_MAX_AGE = 30 * 60 * 1000;

  /** A job is running on the device: actions that would interfere with it are blocked until it finishes. */
  jobLocked(d: RugixDevice): boolean {
    return this.isJobActive(d) && (!d.job?.ts || Date.now() - d.job.ts < RugixAgentsComponent.JOB_LOCK_MAX_AGE);
  }

  /** Unknown (attribute not provided) counts as enabled. */
  featureOn(d: RugixDevice, feature: RugixDaemonFeature): boolean {
    return d.daemon?.[feature] !== false;
  }

  featureOf(a: SystemActionInfo): RugixDaemonFeature {
    switch (a.action) {
      case 'factoryReset': return 'factory_reset';
      case 'commit': return 'system_commit';
      default: return 'system_reboot';
    }
  }

  featureLabel(d: RugixDevice, feature: RugixDaemonFeature): string {
    const v = d.daemon?.[feature];
    return v === undefined ? '—' : (v ? 'enabled' : 'disabled');
  }

  get restrictionNote(): string {
    const missing = (['install', 'power', 'factoryReset'] as const).filter(k => !this.allowed(k));
    if (!missing.length) {
      return '';
    }
    const names = {install: 'upgrade firmware / install apps', power: 'reboot/commit', factoryReset: 'factory reset'};
    return 'Your user role is not allowed to ' + missing.map(k => names[k]).join(', ') + '.';
  }

  /** `dd.MM.yyyy HH:mm Uhr` (24 h); accepts ms epoch or an ISO string. */
  fmt(ts: number | string | undefined, seconds = false): string {
    const n = typeof ts === 'string' ? Date.parse(ts) : ts;
    return n && !isNaN(n) ? formatDateTime(n, seconds) : '';
  }

  ago(ts?: number): string {
    if (!ts) {
      return '';
    }
    const s = Math.max(0, (Date.now() - ts) / 1000);
    if (s < 90) { return 'just now'; }
    if (s < 5400) { return Math.round(s / 60) + ' min ago'; }
    if (s < 129600) { return Math.round(s / 3600) + ' h ago'; }
    return Math.round(s / 86400) + ' d ago';
  }

  /** Release time of the installed firmware: creation time of the OTA package carrying the device's Edge OS version. */
  private firmwareReleased(d: RugixDevice): number | undefined {
    const v = (d.hardware.osVersion || '').trim();
    if (!v) { return undefined; }
    const p = this.packagesAll.find(x => x.type === OtaUpdateType.FIRMWARE && (x.version === v || x.title === v));
    return p?.createdTime;
  }

  /** Compliance report of the filtered devices (audit evidence: version, patch age, commit state, security flags, offline time). */
  private complianceRows(now: number): {head: string[]; rows: string[][]} {
    const days = (ts?: number) => ts ? String(Math.floor((now - ts) / 86400000)) : '';
    const iso = (ts?: number) => ts ? new Date(ts).toISOString() : '';
    const yn = (v?: boolean) => v === undefined ? '' : v ? 'yes' : 'no';
    const head = ['Device', 'Label', 'Serial', 'Status', 'Edge OS version', 'Channel', 'Channel target', 'Firmware state',
      'Firmware released', 'Patch age (days)', 'Apps outdated', 'Commit pending', 'Auto-commit', 'Security bypass',
      'State management', 'Components consistent', 'Online', 'Offline since', 'Offline duration (days)', 'Open issues'];
    const rows = this.filtered.map(d => {
      const released = this.firmwareReleased(d);
      const offline = d.active ? undefined : (d.stateSince || d.lastSeen);
      return [d.name, d.label, d.hardware.serial || '', d.health || '', d.hardware.osVersion || '', this.channelOf(d), d.target || '', d.firmware || '',
        iso(released), days(released), String(d.appsOutdated || 0), yn(d.commitPending), yn(d.autoCommit), yn(d.insecure),
        d.stateStatus || '', yn(d.componentsConsistent), yn(d.active), iso(offline), days(offline),
        (d.issues || []).filter(i => i.category !== 'connectivity').map(i => `${i.severity}: ${i.message}`).join(' | ')];
    });
    return {head, rows};
  }

  /** Semicolon separated (Excel, de), every cell quoted, spreadsheet formulas neutralised (CSV injection). */
  private toCsv(rows: string[][]): string {
    const cell = (v: string) => `"${(/^[=+\-@\t\r]/.test(v) ? '\'' + v : v).replace(/"/g, '""')}"`;
    return '\ufeff' + rows.map(r => r.map(cell).join(';')).join('\r\n');
  }

  private saveBlob(blob: Blob, name: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  exportCompliance(format: 'csv' | 'pdf'): void {
    const now = Date.now();
    const {head, rows} = this.complianceRows(now);
    const stamp = new Date(now).toISOString().slice(0, 10);
    if (format === 'csv') {
      const csv = this.toCsv([[...head, 'Report time', 'Generated by'], ...rows.map(r => [...r, new Date(now).toISOString(), this.reportUser()]), [this.copyright(now)]]);
      this.saveBlob(new Blob([csv], {type: 'text/csv;charset=utf-8'}), `rugix-compliance-${stamp}.csv`);
      return;
    }
    const list = this.filtered;
    const count = (f: (d: RugixDevice) => boolean) => list.filter(f).length;
    const pick = ['Device', 'Serial', 'Status', 'Edge OS version', 'Channel target', 'Patch age (days)', 'Apps outdated', 'Commit pending', 'Security bypass', 'Offline duration (days)', 'Open issues'];
    const widths: {[k: string]: number} = {'Device': 125, 'Serial': 52, 'Status': 48, 'Edge OS version': 62, 'Channel target': 62, 'Patch age (days)': 60, 'Apps outdated': 50, 'Commit pending': 50, 'Security bypass': 50, 'Offline duration (days)': 56, 'Open issues': 250};
    const shortHead: {[k: string]: string} = {'Edge OS version': 'Edge OS', 'Channel target': 'Target', 'Patch age (days)': 'Patch (d)', 'Apps outdated': 'Apps old', 'Commit pending': 'Commit', 'Security bypass': 'Bypass', 'Offline duration (days)': 'Offline (d)'};
    const idx = pick.map(h => head.indexOf(h));
    const col = (h: string) => head.indexOf(h);
    const tone = (h: string, v: string, r: string[]): {bad: boolean; good: boolean} => {
      const bad = (x: boolean) => ({bad: x, good: false});
      const good = (x: boolean) => ({bad: false, good: x});
      switch (h) {
        case 'Status': return v === 'healthy' ? good(true) : bad(v === 'error' || v === 'warning' || v === 'offline');
        case 'Edge OS version': return r[col('Firmware state')] === 'differs' ? bad(true) : good(r[col('Firmware state')] === 'current');
        case 'Apps outdated': return Number(v) > 0 ? bad(true) : good(true);
        case 'Commit pending': return v === 'yes' ? bad(true) : good(v === 'no');
        case 'Security bypass': return v === 'yes' ? bad(true) : good(v === 'no');
        case 'Offline duration (days)': return bad(r[col('Online')] === 'no');
        case 'Open issues': return bad(v !== '');
        default: return {bad: false, good: false};
      }
    };
    const blob = buildPdf({
      landscape: true,
      title: 'Device compliance report',
      info: [
        `Generated ${new Date(now).toLocaleString()} (${new Date(now).toISOString()}) - ${list.length} ${list.length === 1 ? 'device' : 'devices'}${this.search || this.tasksFilter ? ' (filtered view)' : ''}`,
        `Generated by ${this.reportUser()}`,
        `Healthy ${count(d => d.health === 'healthy')} - Warning ${count(d => d.health === 'warning')} - Error ${count(d => d.health === 'error')} - Offline ${count(d => d.health === 'offline')} - Update pending commit ${count(d => d.commitPending)} - Security bypass enabled ${count(d => !!d.insecure)} - Firmware differs from channel target ${count(d => d.firmware === 'differs')}`
      ],
      sections: [{
        columns: pick.map(h => ({title: shortHead[h] || h, width: widths[h]})),
        rows: rows.map(r => pick.map((h, k): PdfCell => ({text: r[idx[k]], ...tone(h, r[idx[k]], r)})))
      }],
      footer: `${this.settings.title} - patch age = days since the installed firmware package was added to ThingsBoard`,
      copyright: this.copyright(now)
    });
    this.saveBlob(blob, `rugix-compliance-${stamp}.pdf`);
  }

  /** User generating a report: "First Last (login)", falling back to the login. */
  private reportUser(): string {
    const u = this.ctx.currentUser as any;
    const name = [u?.firstName, u?.lastName].filter(Boolean).join(' ');
    const login = u?.sub || u?.email || u?.userId || 'unknown';
    return name ? `${name} (${login})` : String(login);
  }

  private copyright(now: number): string {
    return `\u00a9 ${new Date(now).getFullYear()} Alois M\u00fcller. All rights reserved.`;
  }

  /** All details of one device as PDF or CSV. */
  exportDevice(d: RugixDevice, format: 'csv' | 'pdf'): void {
    const days = this.jobsDays;
    const now = Date.now();
    const link = new TimePageLink(1000, 0, null, {property: 'createdTime', direction: 'DESC' as any}, now - days * 86400000, now);
    forkJoin([
      this.rpc.loadJobEvents(this.settings, d, 5000, now - days * 86400000).pipe(
        map(events => this.groupJobs(events).sort((a, b) => b.start - a.start)), catchError(() => of(null))),
      this.auditService.getAuditLogsByEntityId({entityType: EntityType.DEVICE, id: d.id}, link, {ignoreLoading: true, ignoreErrors: true} as any).pipe(
        map(page => page.data || []), catchError(() => of([] as AuditLog[])))
    ]).pipe(takeUntil(this.destroy$)).subscribe(([jobs, logs]) =>
      this.buildDeviceReport(d, format, jobs ? this.withVersionChanges(jobs, logs) : null, days));
  }

  /** Version of an install URL: the OTA package pointing to it, else the bundle file name. */
  private versionOfUrl(url: string): string {
    const pkg = this.packagesAll.find(p => p.url === url);
    if (pkg) {
      return pkg.version || pkg.title;
    }
    const file = decodeURIComponent((url.split('?')[0].split('/').pop() || '')).replace(/\.rugixb(_signed)?$/i, '');
    return file;
  }

  /**
   * Adds target version and initiator to jobs: the audit log of the install RPC carries the job id (`uuid`) and bundle URL.
   * The old version of a firmware upgrade is the target of the previous successful upgrade (unknown for the first one).
   */
  private withVersionChanges(jobs: JobGroup[], logs: AuditLog[]): (JobGroup & {change?: string; by?: string})[] {
    const byJob = new Map<string, {url: string; user: string}>();
    for (const l of logs) {
      const rpc = (l.actionData as any)?.rpcRequest || l.actionData;
      if (!rpc || !/FromUrl$/i.test(String(rpc.method || ''))) { continue; }
      try {
        const params = typeof rpc.params === 'string' ? JSON.parse(rpc.params) : rpc.params;
        if (params?.uuid && params?.url) { byJob.set(String(params.uuid), {url: String(params.url), user: l.userName || ''}); }
      } catch { /* params are not JSON */ }
    }
    let previous = '';
    const out = [...jobs].sort((a, b) => a.start - b.start).map(j => {
      const info = byJob.get(j.id);
      if (!info) { return {...j}; }
      const target = this.versionOfUrl(info.url);
      const firmware = /system|firmware|update/i.test(`${j.title} ${j.kind}`) && !/app/i.test(`${j.title} ${j.kind}`);
      const change = firmware ? `${previous || 'unknown'} \u2192 ${target}` : target;
      if (firmware && j.status === 'succeeded') { previous = target; }
      return {...j, change, by: info.user};
    });
    return out.sort((a, b) => b.start - a.start);
  }

  private buildDeviceReport(d: RugixDevice, format: 'csv' | 'pdf', jobs: JobGroup[] | null, days: number): void {
    const now = Date.now();
    const fmt = (ts?: number) => ts ? this.fmt(ts, true).replace(/\s*Uhr$/, '') : '';
    const sections = [...deviceSections(d, {
      now, channel: this.channelOf(d), released: this.firmwareReleased(d),
      tasks: this.tasksOf(d).map(t => ({title: t.title, detail: t.detail})),
      problemTitle: p => this.problemTitle(p), problemText: p => this.problemText(p), fmt
    }), ...jobSections(jobs, days, fmt)];
    const base = `rugix-${(d.name || d.id).replace(/[^A-Za-z0-9._-]+/g, '_')}-${new Date(now).toISOString().slice(0, 10)}`;
    if (format === 'csv') {
      const rows = [['Section', 'Item', 'Property', 'Value'], ['Device', '', 'Report time', new Date(now).toISOString()], ['Device', '', 'Generated by', this.reportUser()], ...sectionsToRows(sections), [this.copyright(now)]];
      this.saveBlob(new Blob([this.toCsv(rows)], {type: 'text/csv;charset=utf-8'}), base + '.csv');
      return;
    }
    this.saveBlob(buildPdf({
      title: `Device report: ${d.label || d.name}`,
      info: [`${d.name}${(d.hardware.serial ? ' - serial ' + d.hardware.serial : '')}`, `Generated ${new Date(now).toLocaleString()} (${new Date(now).toISOString()}) by ${this.reportUser()}`],
      sections,
      footer: `${this.settings.title} - patch age = days since the installed firmware package was added to ThingsBoard`,
      copyright: this.copyright(now)
    }), base + '.pdf');
  }

  sortKey = 'name';
  sortDir: 'asc' | 'desc' = 'asc';

  sortBy(key: string): void {
    if (this.sortKey === key) {
      this.sortDir = this.sortDir === 'asc' ? 'desc' : 'asc';
    } else {
      this.sortKey = key;
      this.sortDir = 'asc';
    }
    this.pageIndex = 0;
  }

  // ---- column selection of the device table
  readonly tableColumns = [
    {key: 'connection', label: 'Connection'}, {key: 'health', label: 'Health'}, {key: 'os', label: 'Edge OS'},
    {key: 'group', label: 'Active / default'}, {key: 'channel', label: 'Release channel'}, {key: 'autocommit', label: 'Auto-commit'}, {key: 'state', label: 'State'},
    {key: 'api', label: 'Rugix API'}, {key: 'job', label: 'Last job'}
  ];
  private static readonly DEFAULT_COLUMNS = ['connection', 'health', 'job'];
  private static readonly COLUMNS_STORAGE = 'rugix.deviceTable.columns';
  visibleCols = new Set<string>(RugixAgentsComponent.loadColumns());

  private static loadColumns(): string[] {
    try {
      const v = JSON.parse(localStorage.getItem(RugixAgentsComponent.COLUMNS_STORAGE) || 'null');
      if (Array.isArray(v)) {
        return v.filter(k => typeof k === 'string');
      }
    } catch { /* storage unavailable or invalid */ }
    return RugixAgentsComponent.DEFAULT_COLUMNS;
  }

  col(key: string): boolean {
    return this.visibleCols.has(key);
  }

  get visibleColCount(): number {
    return this.tableColumns.filter(c => this.visibleCols.has(c.key)).length;
  }

  get columnsCustomized(): boolean {
    const def = RugixAgentsComponent.DEFAULT_COLUMNS;
    return this.visibleCols.size !== def.length || def.some(k => !this.visibleCols.has(k));
  }

  toggleCol(key: string): void {
    if (this.visibleCols.has(key)) {
      this.visibleCols.delete(key);
      if (this.sortKey === (key === 'connection' ? 'status' : key)) {
        this.sortKey = 'name';
        this.sortDir = 'asc';
      }
    } else {
      this.visibleCols.add(key);
    }
    this.saveColumns();
  }

  resetCols(): void {
    this.visibleCols = new Set(RugixAgentsComponent.DEFAULT_COLUMNS);
    this.saveColumns();
  }

  private saveColumns(): void {
    try {
      localStorage.setItem(RugixAgentsComponent.COLUMNS_STORAGE, JSON.stringify([...this.visibleCols]));
    } catch { /* storage unavailable */ }
  }

  private sortValue(d: RugixDevice, key: string): string {
    switch (key) {
      case 'status': return d.active ? '1' : '0';
      case 'health': return ({error: '0', warning: '1', offline: '2', healthy: '3'} as {[k: string]: string})[d.health || ''] || '4';
      case 'os': return d.hardware.osVersion || '';
      case 'group': return d.activeGroup || '';
      case 'channel': return this.channelOf(d) || '';
      case 'state': return d.stateStatus || '';
      case 'autocommit': return d.autoCommit ? '1' : '0';
      case 'api': return d.apiVersion || '';
      case 'job': return d.job?.status || '';
      default: return d.label || d.name;
    }
  }

  get filtered(): RugixDevice[] {
    const q = this.search.trim().toLowerCase();
    const base = this.devices.filter(d =>
      (this.statusFilter === 'all' || (this.statusFilter === 'online') === d.active)
      && (!this.healthFilter || d.health === this.healthFilter)
      && (!this.tasksFilter || this.tasksOf(d).length > 0));
    const list = q ? base.filter(d =>
      [d.name, d.label, d.hardware.osVersion, d.hardware.model, d.hardware.serial, revpiSerial(d.hardware.serial), d.hardware.productId, d.bootFlow, this.channelOf(d), d.activeGroup, d.defaultGroup,
        d.stateStatus, d.apiVersion, d.channel, d.job?.status, d.job?.title, d.active ? 'online' : 'offline']
        .some(v => (v || '').toLowerCase().includes(q))) : base;
    const dir = this.sortDir === 'asc' ? 1 : -1;
    return [...list].sort((a, b) =>
      dir * this.sortValue(a, this.sortKey).localeCompare(this.sortValue(b, this.sortKey), undefined, {numeric: true, sensitivity: 'base'})
      || (a.label || a.name).localeCompare(b.label || b.name));
  }

  get page(): RugixDevice[] {
    return this.filtered.slice(this.pageIndex * this.pageSize, (this.pageIndex + 1) * this.pageSize);
  }

  get selected(): RugixDevice | undefined {
    return this.devices.find(d => d.id === this.selectedId);
  }

  get tableActions(): SystemActionInfo[] {
    return this.systemActions.filter(a => a.action !== 'factoryReset');
  }

  get checkedOnline(): RugixDevice[] {
    return this.checkedDevices.filter(d => d.active && !this.jobLocked(d));
  }

  get checkedDevices(): RugixDevice[] {
    return this.devices.filter(d => this.checked.has(d.id));
  }

  get allChecked(): boolean {
    return this.page.length > 0 && this.page.every(d => this.checked.has(d.id));
  }

  /** After a mouse click the checkbox keeps its focus ring ("round shadow"); drop the focus again. */
  releaseFocus(): void {
    setTimeout(() => (document.activeElement as HTMLElement | null)?.blur?.());
  }

  toggleAll(): void {
    const all = this.allChecked;
    this.page.forEach(d => all ? this.checked.delete(d.id) : this.checked.add(d.id));
  }

  toggle(d: RugixDevice): void {
    if (this.checked.has(d.id)) {
      this.checked.delete(d.id);
    } else {
      this.checked.add(d.id);
    }
  }

  select(d: RugixDevice): void {
    this.selectedId = this.selectedId === d.id ? null : d.id;
    this.resetDeviceState();
    this.loadCreated(this.selectedId);
    this.tabIndex = 0;
    this.auditDeviceId = '';
    this.jobsDeviceId = '';
    this.jobPageIndex = 0;
    this.auditPageIndex = 0;
    this.loadAudit();
    this.syncStats();
    setTimeout(() => this.syncDetailsLayout());
  }

  /** Data of the previously opened device must not show up under the next one while it loads. */
  private resetDeviceState(): void {
    this.jobGroups = [];
    this.jobEventCount = 0;
    this.jobsTruncated = false;
    this.auditLogs = [];
    this.auditError = '';
    this.statsLatest = undefined;
    this.statsError = '';
    this.statsLoading = false;
    this.jobsLoading = false;
    this.statsGateway = null;
    this.cpuSeries = [];
    this.memSeries = [];
    this.rssSeries = [];
    this.diskSeries = [];
  }

  closeDetails(): void {
    this.selectedId = null;
    this.resetDeviceState();
    this.syncStats();
    setTimeout(() => this.syncDetailsLayout());
  }

  private clipSaved: { el: HTMLElement; overflow: string; zIndex: string }[] = [];

  /**
   * The dashboard grid leaves a gap around every widget. While the details panel is open it is stretched to the edges
   * of the dashboard area (top, right, bottom) by letting it overflow the widget and its clipping ancestors.
   */
  private syncDetailsLayout(): void {
    const root = this.host.nativeElement;
    const panel = root.querySelector('.rugix-details') as HTMLElement;
    const backdrop = root.querySelector('.rugix-backdrop') as HTMLElement;
    const grid = root.closest('gridster') as HTMLElement;
    if (!panel || !grid || !(this.selectedId || this.selectedPkgId || this.selectedChannel)) {
      this.restoreClip();
      return;
    }
    if (!this.clipSaved.length) {
      // the docked panel scrolls on its own: hide the dashboard's own scrollbar (small screens) so there is only one
      this.clipSaved.push({el: grid, overflow: grid.style.overflow, zIndex: grid.style.zIndex});
      grid.style.overflow = 'hidden';
      let el: HTMLElement | null = root.querySelector('.rugix') as HTMLElement;
      while (el && el !== grid) {
        this.clipSaved.push({el, overflow: el.style.overflow, zIndex: el.style.zIndex});
        el.style.overflow = 'visible';
        if (el.tagName.toLowerCase() === 'gridster-item') {
          el.style.zIndex = '1000';
        }
        el = el.parentElement;
      }
    }
    const w = (root.querySelector('.rugix') as HTMLElement).getBoundingClientRect();
    const g = grid.getBoundingClientRect();
    const top = g.top - w.top;
    const bottom = w.bottom - g.bottom;
    const right = w.right - g.right;
    const left = g.left - w.left;
    panel.style.top = top + 'px';
    panel.style.bottom = bottom + 'px';
    panel.style.right = right + 'px';
    panel.style.width = Math.min(780, g.width) + 'px';
    if (backdrop) {
      backdrop.style.inset = `${top}px ${right}px ${bottom}px ${left}px`;
    }
  }

  private flowSaved: { el: HTMLElement; height: string; overflow: string; prio: string }[] = [];

  /**
   * On small screens ThingsBoard stacks the widgets in a scrolling dashboard with a fixed widget height. The overview is longer than
   * that, which gave two nested scrollbars. In that case let the widget grow with its content so only the dashboard scrolls.
   */
  private syncFlowMode(): void {
    const root = this.host.nativeElement as HTMLElement;
    const grid = root.closest('gridster') as HTMLElement | null;
    const widget = root.querySelector('.rugix') as HTMLElement | null;
    if (!widget || !grid) {
      return;
    }
    const want = grid.classList.contains('mobile') && this.view === 'overview' && !this.selectedId;
    widget.classList.toggle('flow', want);
    if (want && !this.flowSaved.length) {
      let el: HTMLElement | null = root;
      while (el && el !== grid) {
        this.flowSaved.push({el, height: el.style.getPropertyValue('height'), overflow: el.style.overflow, prio: el.style.getPropertyPriority('height')});
        el.style.setProperty('height', 'auto', 'important');
        el.style.overflow = 'visible';
        el = el.parentElement;
      }
    } else if (!want && this.flowSaved.length) {
      this.restoreFlow();
    }
  }

  private restoreFlow(): void {
    for (const s of this.flowSaved) {
      s.el.style.removeProperty('height');
      if (s.height) { s.el.style.setProperty('height', s.height, s.prio); }
      s.el.style.overflow = s.overflow;
    }
    this.flowSaved = [];
  }

  private restoreClip(): void {
    for (const s of this.clipSaved) {
      s.el.style.overflow = s.overflow;
      s.el.style.zIndex = s.zIndex;
    }
    this.clipSaved = [];
  }

  tabLabels(d: RugixDevice): { i: number; label: string }[] {
    return ['Overview', `Slots (${d.slots.length})`, `Apps (${d.apps.length})`, `Components (${d.componentList.length})`,
      'Resources', 'Job log', 'Audit log'].map((label, i) => ({i, label}));
  }

  /** Select a tab and scroll it to the middle of the tab bar (clamped at both ends, so first/last stay put). */
  private arrowTimer: any;
  vtCanLeft = false;
  vtCanRight = false;
  tabCanLeft = false;
  tabCanRight = false;

  updateTabArrows(bar: HTMLElement): void {
    const left = bar.scrollLeft > 2;
    const right = bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 2;
    if (left !== this.tabCanLeft || right !== this.tabCanRight) {
      this.ngZone.run(() => {
        this.tabCanLeft = left;
        this.tabCanRight = right;
        this.cd.markForCheck();
      });
    }
  }

  /** Scroll the active view tab to the middle of the bar (clamped at both ends, like the details tabs). */
  private centerView(smooth: boolean): void {
    const bar = this.host.nativeElement.querySelector('.view-tabs') as HTMLElement | null;
    const tab = bar?.querySelector('.view-tab.active') as HTMLElement | null;
    if (bar && tab) {
      bar.scrollTo({left: tab.offsetLeft - (bar.clientWidth - tab.offsetWidth) / 2, behavior: smooth ? 'smooth' : 'auto'});
    }
  }

  /** Arrows of the main view bar (Overview / Devices / Jobs / Channels) when it does not fit. */
  updateViewArrows(bar: HTMLElement): void {
    const left = bar.scrollLeft > 2;
    const right = bar.scrollLeft + bar.clientWidth < bar.scrollWidth - 2;
    if (left !== this.vtCanLeft || right !== this.vtCanRight) {
      this.ngZone.run(() => {
        this.vtCanLeft = left;
        this.vtCanRight = right;
        this.cd.markForCheck();
      });
    }
  }

  scrollTabs(dir: number, bar: HTMLElement): void {
    bar.scrollBy({left: dir * Math.max(120, bar.clientWidth * 0.6), behavior: 'smooth'});
  }

  selectTab(i: number, ev: Event): void {
    const el = ev.currentTarget as HTMLElement;
    const bar = el.parentElement;
    bar.scrollTo({left: el.offsetLeft - (bar.clientWidth - el.offsetWidth) / 2, behavior: 'smooth'});
    this.onTabChange(i);
  }

  onTabChange(index: number): void {
    this.tabIndex = index;
    this.loadAudit();
    this.loadJobs();
    this.syncStats();
  }

  setStatsRange(r: RugixStatsRange): void {
    this.statsRange = r;
    this.loadStats(true);
  }

  /** Load the gateway statistics while the Resources tab of a device is open and refresh them every 30s. */
  private syncStats(): void {
    this.statsTimer?.unsubscribe();
    this.statsTimer = undefined;
    if (this.selectedId && this.tabIndex === this.resourcesTab) {
      this.statsTimer = timer(0, 30000).subscribe(i => this.loadStats(i === 0));
    }
  }

  private loadStats(spinner: boolean): void {
    const device = this.selected;
    if (!device) {
      return;
    }
    if (spinner) {
      this.statsLoading = true;
      this.statsError = '';
    }
    const gateway$ = this.gateways.has(device.id)
      ? new Observable<Device>(s => { s.next(this.gateways.get(device.id)); s.complete(); })
      : this.rpc.resolveGateway(this.settings, device.id);
    const end = Date.now();
    const range = this.statsRange;
    gateway$.pipe(takeUntil(this.destroy$),
      mergeMap(gw => {
        this.gateways.set(device.id, gw);
        this.statsGateway = gw;
        return this.rpc.loadMachineStats(this.settings, gw.id.id, end - this.statsRange.ms, end);
      })
    ).subscribe({
      next: stats => {
        if (this.selectedId !== device.id || this.statsRange !== range) {
          return;
        }
        this.statsLoading = false;
        this.statsError = '';
        this.statsLatest = stats[stats.length - 1];
        this.buildSeries(downsample(stats, 300));
        this.cd.markForCheck();
      },
      error: err => {
        if (this.selectedId === device.id && this.statsRange === range) {
          this.statsLoading = false;
          this.statsError = err?.message || 'Gateway statistics could not be loaded.';
          this.cd.markForCheck();
        }
      }
    });
  }

  private buildSeries(stats: RugixMachineStat[]): void {
    const pick = (f: (s: RugixMachineStat) => number | undefined): [number, number][] =>
      stats.filter(s => f(s) !== undefined).map(s => [s.ts, f(s)] as [number, number]);
    this.cpuSeries = [
      {name: 'System CPU', color: '#2196f3', data: pick(s => s.cpu)},
      {name: 'Gateway CPU', color: '#ff9800', data: pick(s => s.gwCpu)}
    ];
    this.memSeries = [
      {name: 'Memory used', color: '#9c27b0', data: pick(s => s.memUsed)},
      {name: 'Gateway memory', color: '#4caf50', data: pick(s => s.gwMemory)}
    ];
    this.rssSeries = [{name: 'Gateway RSS', color: '#4caf50', data: pick(s => s.gwRssMiB)}];
    this.diskSeries = [{name: 'Disk used', color: '#f44336', data: pick(s => s.diskUsage)}];
  }

  onPage(e: PageEvent): void {
    this.pageIndex = e.pageIndex;
    this.pageSize = e.pageSize;
  }

  toggleSearch(): void {
    this.searchOpen = !this.searchOpen;
    if (!this.searchOpen) {
      this.search = '';
      this.onSearch();
    }
  }

  refresh(): void {
    this.ctx.updateAliases();
  }

  clearSelection(): void {
    this.checked.clear();
  }

  onSearch(): void {
    this.pageIndex = 0;
  }

  // ------------------------------------------------------------------ actions

  /** Open tasks of a device: firmware upgrade to the channel target, app updates, apps that are not running. */
  tasksOf(d: RugixDevice): DeviceTask[] {
    const tasks: DeviceTask[] = [];
    const install = this.blocked(d, 'install');
    if (d.commitPending) {
      tasks.push({id: 'commit', icon: 'task_alt', kind: 'commit', button: 'Commit', blocked: this.blocked(d, 'power', 'system_commit'),
        title: 'Commit the new system',
        detail: `Running boot group ${d.activeGroup}, the default is ${d.defaultGroup} – without a commit the device falls back on the next boot`});
    }
    if (d.firmware === 'differs' && d.target) {
      tasks.push({id: 'firmware', icon: 'download_for_offline', kind: 'firmware', button: 'Upgrade Firmware', blocked: install,
        title: `Upgrade firmware to ${d.target}`,
        detail: `Edge OS ${d.hardware.osVersion || '—'} → ${d.target} (${this.channelOf(d)} channel)`});
    }
    for (const a of d.apps) {
      if (a.versionState === 'differs' && a.target) {
        tasks.push({id: 'app-update:' + a.name, icon: 'apps', kind: 'app-update', app: a, button: 'Update App', blocked: install,
          title: `Update ${a.name} to ${a.target}`,
          detail: `${a.version || '—'} → ${a.target} (${this.channelOf(d)} channel)`});
      }
      const st = appStatusLabel(a.status);
      if (st === 'stopped' || st === 'failed') {
        tasks.push({id: 'app-start:' + a.name, icon: 'play_arrow', kind: 'app-start', app: a, button: 'Start App',
          blocked: this.blocked(d, 'install', 'app_lifecycle'),
          title: `Start ${a.name}`,
          detail: `The app is ${st}${appStatusMessage(a.status) ? ': ' + appStatusMessage(a.status) : ''}`});
      }
    }
    return tasks;
  }

  /** Issues listed on the details page and marked in the table: the offline notice has its own place. */
  detailIssues(d: RugixDevice): RugixIssue[] {
    return (d.issues || []).filter(i => i.category !== 'connectivity');
  }

  /** Worst severity of a device's issues (red triangle for errors, orange for warnings). */
  issueLevel(d: RugixDevice): 'error' | 'warning' | null {
    const list = this.detailIssues(d);
    return list.some(i => i.severity === 'error') ? 'error' : (list.length ? 'warning' : null);
  }

  issueTitle(d: RugixDevice): string {
    return this.detailIssues(d).map(i => `${i.severity === 'error' ? 'Error' : 'Warning'}: ${i.message}`).join(' · ');
  }

  taskTitles(tasks: DeviceTask[]): string {
    return tasks.map(t => t.title).join(' · ');
  }

  commit(d: RugixDevice): void {
    const info = this.systemActions.find(a => a.action === 'commit');
    if (info) {
      this.runSystemAction(info, d);
    }
  }

  runTask(d: RugixDevice, t: DeviceTask): void {
    if (t.blocked) {
      return;
    }
    if (t.kind === 'commit') {
      this.commit(d);
    } else if (t.kind === 'firmware') {
      this.openInstall([d], 'system');
    } else if (t.kind === 'app-update' && t.app) {
      this.updateApp(d, t.app);
    } else if (t.kind === 'app-start' && t.app) {
      this.runAppAction(d, t.app, 'appStart', 'Start');
    }
  }

  /** Quick update of one app to the version its release channel targets. */
  updateApp(d: RugixDevice, a: RugixApp): void {
    if (a.target) {
      this.openInstall([d], 'app', {app: a.name, version: a.target});
    }
  }

  openInstall(devices: RugixDevice[], mode: 'system' | 'app', preselect?: { app: string; version: string }): void {
    const all = devices;
    devices = devices.filter(d => d.active && !this.jobLocked(d));
    if (!this.allowed('install')) {
      return;
    }
    const skipped = all.length - devices.length;
    if (skipped) {
      const why = `${skipped} of ${all.length} ${all.length === 1 ? 'device is' : 'devices are'} offline or busy with another job`;
      this.ctx.showToast(devices.length ? 'warn' : 'error', devices.length ? `${why} and will be skipped.` : `Nothing to start: ${why}.`, 4000, 'top', 'left');
    }
    if (!devices.length) {
      return;
    }
    this.dialog.open<RugixInstallDialogComponent, RugixInstallDialogData, RugixInstallDialogResult>(
      RugixInstallDialogComponent, {
        data: {mode, devices, settings: this.settings, preselect,
          targets: mode === 'system' ? Array.from(new Set(devices.map(d => d.target).filter((t): t is string => !!t))) : (preselect ? [preselect.version] : undefined)},
        autoFocus: false, restoreFocus: true, disableClose: true, maxWidth: '95vw'
      }).afterClosed().subscribe(result => {
      if (result?.failed?.length) {
        this.ctx.showErrorToast(`Could not start on ${result.failed.map(f => f.device.label || f.device.name).join(', ')}: ${result.failed[0].message}`, 'top', 'left');
      }
      if (result?.jobs?.length) {
        result.jobs.forEach(j => this.record(j.device, mode === 'system' ? 'installUpdate' : 'installApp', result.reason));
        this.ctx.showSuccessToast(`Installation started on ${result.jobs.length} device(s).`, 3000, 'top', 'left');
        if (result.jobs.length === 1) {
          this.openJob(result.jobs[0].device, result.jobs[0].handle.jobId, mode === 'system' ? 'Upgrade Firmware' : 'Install App');
        }
      }
    });
  }

  /** Active slot (boot group) before and after a reboot, e.g. A → A for a reboot, A → B for reboot (spare). */
  private bootTransition(info: SystemActionInfo, d: RugixDevice): { from: string; to: string } | undefined {
    if (info.action !== 'reboot' && info.action !== 'rebootSpare') {
      return undefined;
    }
    const from = d.activeGroup;
    if (!from) {
      return undefined;
    }
    const to = info.action === 'reboot' ? from : (d.bootGroups.find(g => g !== from) || '?');
    return {from: from.toUpperCase(), to: to.toUpperCase()};
  }

  runSystemAction(info: SystemActionInfo, device: RugixDevice): void {
    if (this.blocked(device, this.kindOf(info), this.featureOf(info))) {
      return;
    }
    const data: RugixConfirmDialogData = {
      title: info.label,
      message: info.message(device),
      confirmLabel: info.label,
      warn: info.warn,
      caution: info.caution,
      acknowledge: info.ack,
      reason: {required: this.settings.security.requireReason},
      danger: info.action === 'factoryReset' ? {headline: `All persistent data on "${device.label || device.name}" is erased`,
        items: ['Configuration, app data and the root filesystem overlay are reset.', 'The device reboots immediately.', 'Without a backup this cannot be undone.']} : undefined,
      typeToConfirm: info.action === 'factoryReset' ? (device.label || device.name) : undefined,
      transition: this.bootTransition(info, device),
      checkbox: info.action === 'factoryReset' ? {label: 'Keep the old state as a backup profile', checked: true} : undefined,
      textWhenChecked: info.action === 'factoryReset' ? {label: 'Backup name (optional)', validate: backupNameIssue} : undefined
    };
    this.dialog.open<RugixConfirmDialogComponent, RugixConfirmDialogData, RugixConfirmDialogResult>(
      RugixConfirmDialogComponent, {data, autoFocus: false, restoreFocus: true, maxWidth: '95vw'}).afterClosed().subscribe(result => {
      if (!result) {
        return;
      }
      this.record(device, info.action, result.reason);
      this.track(device, info.label, this.rpc.systemAction(this.settings, device, info.action,
        {backup: result.checked, backupName: result.checked ? result.text || undefined : undefined}));
    });
  }

  runAppAction(device: RugixDevice, app: RugixApp, action: RugixAppAction, label: string, warn?: boolean): void {
    if (this.blocked(device, 'install', 'app_lifecycle')) {
      return;
    }
    const ack: { [a in RugixAppAction]: string } = {
      appStart: `I understand that app "${app.name}" is started on the device.`,
      appStop: `I understand that app "${app.name}" is stopped and its service is interrupted.`,
      appActivate: `I understand that the active generation of app "${app.name}" changes.`,
      appDeactivate: `I understand that app "${app.name}" is deactivated.`,
      appRollback: `I understand that app "${app.name}" is rolled back to its previous generation.`,
      appGc: `I understand that old generations of app "${app.name}" are removed permanently.`,
      appRemove: `I understand that app "${app.name}" is removed from the device.`
    };
    this.dialog.open<RugixConfirmDialogComponent, RugixConfirmDialogData, RugixConfirmDialogResult>(
      RugixConfirmDialogComponent, {
        data: {title: `${label} app`, message: `${label} app "${app.name}" on "${device.label || device.name}"?`,
          confirmLabel: label, warn, acknowledge: ack[action], reason: {required: this.settings.security.requireReason}},
        autoFocus: false, restoreFocus: true, maxWidth: '95vw'
      }).afterClosed().subscribe(r => {
      if (r) {
        this.record(device, action, r.reason, app.name);
        this.track(device, `${label} ${app.name}`, this.rpc.appAction(this.settings, device, action, app.name));
      }
    });
  }

  garbageCollectApps(device: RugixDevice): void {
    if (this.blocked(device, 'install', 'app_lifecycle')) {
      return;
    }
    this.dialog.open<RugixConfirmDialogComponent, RugixConfirmDialogData, RugixConfirmDialogResult>(
      RugixConfirmDialogComponent, {
        data: {title: 'Clean up all apps', message: `Remove unused generations of all apps on "${device.label || device.name}"?`,
          confirmLabel: 'Clean up', warn: true, acknowledge: 'I understand that old app generations are removed permanently.'},
        autoFocus: false, restoreFocus: true, maxWidth: '95vw'
      }).afterClosed().subscribe(r => r && this.track(device, 'App garbage collection',
      this.rpc.appsGarbageCollect(this.settings, device)));
  }

  /** Remember who started which change on the device (best effort, ThingsBoard keeps its own audit log too). */
  private record(device: RugixDevice, action: string, reason?: string, detail?: string): void {
    const user = (this.ctx.currentUser as any)?.sub || (this.ctx.currentUser as any)?.userId || '';
    this.rpc.recordChange(this.settings, device, {action, user, reason: reason || undefined, detail}).subscribe();
  }

  openJob(device: RugixDevice, jobId: string, title: string, since = Date.now() - 5000): void {
    this.dialog.open<RugixJobDialogComponent, RugixJobDialogData>(RugixJobDialogComponent, {
      data: {device, settings: this.settings, jobId, title, since},
      autoFocus: false, restoreFocus: true, maxWidth: '95vw'
    });
  }

  /** Start the job, subscribe the gateway to the job's event stream and show progress. */
  private track(device: RugixDevice, title: string, start$: Observable<RugixJobHandle>): void {
    this.busyStart(device.id);
    const startedAt = Date.now() - 5000;
    start$.pipe(
      mergeOnStream(this.rpc, this.settings, device)
    ).subscribe({
      next: handle => {
        this.busyEnd(device.id);
        this.openJob(device, handle.jobId, title, startedAt);
        this.cd.markForCheck();
      },
      error: err => {
        this.busyEnd(device.id);
        const timedOut = err?.status === 504 || /time.?out/i.test(String(err?.error?.message || err?.message || ''));
        // a device that reboots or goes down while it answers can time out although the command was accepted
        this.ctx.showErrorToast(`${title} failed: ${err?.error?.message || err?.message || err}${timedOut ? ' – the device did not answer in time. Check the Job log before you try again.' : ''}`);
        this.cd.markForCheck();
      }
    });
  }

  statusClass(d: RugixDevice): string {
    return d.active ? 'online' : 'offline';
  }

  slotCount(d: RugixDevice): string {
    const active = d.slots.find(s => s.active);
    return active ? active.name : '—';
  }

  /** Human readable text of a component consistency problem (rugix-admin `ComponentProblem`). */
  problemTitle(p: { type: string }): string {
    const t = String(p.type || 'problem').replace(/([a-z])([A-Z])/g, '$1 $2');
    return t.charAt(0).toUpperCase() + t.slice(1).toLowerCase();
  }

  problemText(p: { type: string; detail: any }): string {
    const d = p.detail || {};
    const sel = (x: any) => x ? `${x.id}${x.version ? ' ' + x.version : ''}${x.value ? ' = ' + x.value : ''}` : '';
    switch (p.type) {
      case 'UnsatisfiedRequirement': return `${d.component?.id} requires ${sel(d.selector)}`;
      case 'Conflict': return `${d.component?.id} conflicts with ${d.provider?.id} (${sel(d.capability || d.selector)})`;
      case 'DuplicateComponent': return `Component ${d.id} is declared more than once`;
      case 'DuplicateClaim': return `Resource ${d.id} is claimed by ${(d.components || []).map((c: any) => c.id).join(', ')}`;
      default: return this.jsonOf(p.detail);
    }
  }

  jsonOf(value: any): string {
    return value === undefined || value === null ? '' : JSON.stringify(value, null, 2);
  }

  filteredComponents(d: RugixDevice): RugixComponent[] {
    const q = this.componentFilter.trim().toLowerCase();
    return q ? d.componentList.filter(c =>
      [c.id, c.version, c.kind, c.app].some(v => (v || '').toLowerCase().includes(q))) : d.componentList;
  }

  /** `true` if nothing in the system provides the required capability. */
  isUnsatisfied(d: RugixDevice, id: string): boolean {
    return !providedIds(d.componentList).has(id);
  }

  kindClass(kind: string): string {
    return 'kind-' + (kind || 'unknown').toLowerCase();
  }

  /** Revolution Pi devices are recognized by their hardware component (or the device name as fallback). */
  isRevPi(d: RugixDevice): boolean {
    return d.componentList.some(c => c.id === 'hardware.revpi') || /revpi|revolution.?pi/i.test(`${d.name} ${d.label}`);
  }

  trackById(_: number, d: RugixDevice): string {
    return d.id;
  }
}

/** Operator: after the action started, ask the gateway to stream the job events (best effort). */
function mergeOnStream(rpc: RugixRpcService, settings: RugixWidgetSettings, device: RugixDevice) {
  return (source: Observable<RugixJobHandle>): Observable<RugixJobHandle> => source.pipe(
    mergeMap(handle => new Observable<RugixJobHandle>(subscriber => {
      rpc.startJobStream(settings, device, handle.jobId).subscribe({
        next: () => undefined,
        error: () => { subscriber.next(handle); subscriber.complete(); },
        complete: () => { subscriber.next(handle); subscriber.complete(); }
      });
    }))
  );
}
