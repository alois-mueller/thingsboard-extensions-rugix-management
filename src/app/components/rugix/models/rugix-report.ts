///
/// Rugix management extension for ThingsBoard
///

import { PdfCell, PdfSection } from './rugix-pdf';
import { RugixComponentProblem, RugixDevice } from './rugix.models';
import { appStatusLabel, appStatusMessage, capabilityLabel, formatBytes, hashParts, jobLabel } from './rugix-parse';

/** What the report needs from the component (channel resolution, open tasks, readable problem texts, time formatting). */
export interface DeviceReportContext {
  now: number;
  channel: string;
  /** Release time of the installed firmware package (ms), if known. */
  released?: number;
  tasks: { title: string; detail: string }[];
  problemTitle: (p: RugixComponentProblem) => string;
  problemText: (p: RugixComponentProblem) => string;
  fmt: (ts?: number) => string;
}

const yn = (v?: boolean) => v === undefined ? 'unknown' : v ? 'yes' : 'no';
const days = (now: number, ts?: number) => ts ? `${Math.floor((now - ts) / 86400000)} days` : '';

/** All details of one device as report sections (rendered to PDF and flattened to CSV). */
export function deviceSections(d: RugixDevice, c: DeviceReportContext): PdfSection[] {
  const hw = d.hardware;
  const since = d.stateSince || d.lastSeen;
  const issues = (d.issues || []);
  const bad = d.health === 'error' || d.health === 'warning' || d.health === 'offline';
  const job = d.job;
  const jobBad = job?.status === 'failed';
  const apps = d.apps || [];
  const sections: PdfSection[] = [];

  sections.push({title: 'Device', kv: [
    {label: 'Name', value: d.name},
    {label: 'Label', value: d.label},
    {label: 'Status', value: d.health || 'unknown', bad, good: d.health === 'healthy'},
    {label: 'Connection', value: d.active ? 'online' : 'offline', bad: !d.active, good: d.active},
    {label: d.active ? 'Online since' : 'Offline since', value: c.fmt(since), bad: !d.active},
    {label: 'Offline duration', value: d.active ? '' : days(c.now, since), bad: !d.active},
    {label: 'Device id', value: d.id}
  ].filter(r => r.value !== '' || r.label === 'Label')});

  sections.push({title: `Warnings and errors (${issues.length})`,
    ...(issues.length ? {
      columns: [{title: 'Severity', width: 60}, {title: 'Category', width: 70}, {title: 'Message', width: 310}, {title: 'Since', width: 90}],
      rows: issues.map((i): PdfCell[] => [{text: i.severity, bad: true}, i.category, {text: i.message, bad: true}, c.fmt(i.ts)])
    } : {note: 'No open warnings or errors.'})});

  sections.push({title: `Open tasks (${c.tasks.length})`,
    ...(c.tasks.length ? {
      columns: [{title: 'Task', width: 140}, {title: 'Detail', width: 390}],
      rows: c.tasks.map((t): PdfCell[] => [t.title, t.detail])
    } : {note: 'No open tasks.'})});

  sections.push({title: 'Firmware and updates', kv: [
    {label: 'Edge OS version', value: hw.osVersion || 'unknown', bad: d.firmware === 'differs', good: d.firmware === 'current'},
    {label: 'Release channel', value: c.channel},
    {label: 'Channel target', value: d.target || ''},
    {label: 'Firmware state', value: d.firmware === 'current' ? 'up to date' : d.firmware === 'differs' ? 'differs from channel target' : 'unknown', bad: d.firmware === 'differs', good: d.firmware === 'current'},
    {label: 'Firmware released', value: c.released ? c.fmt(c.released) : ''},
    {label: 'Patch age', value: days(c.now, c.released)},
    {label: 'Apps differing from target', value: String(d.appsOutdated || 0), bad: !!d.appsOutdated, good: d.appsOutdated === 0},
    {label: 'Commit pending', value: yn(d.commitPending), bad: d.commitPending, good: !d.commitPending},
    {label: 'Auto-commit', value: yn(d.autoCommit)},
    {label: 'Last job', value: job ? `${jobLabel(job.title, job.kind)} - ${job.status}${job.failure ? ': ' + job.failure : ''} (${c.fmt(job.ts)})` : 'none', bad: jobBad, good: job?.status === 'succeeded'}
  ].filter(r => r.value !== '')});

  const feats = d.daemon || {};
  sections.push({title: 'Security', kv: [
    {label: 'Security bypass', value: d.insecure === undefined ? 'unknown' : d.insecure ? 'enabled (development only)' : 'disabled', bad: !!d.insecure, good: d.insecure === false},
    {label: 'State management', value: `${d.stateStatus || 'unknown'}${d.stateMessage && d.stateStatus === 'error' ? ': ' + d.stateMessage : ''}`, bad: d.stateStatus === 'error', good: d.stateStatus === 'active'},
    {label: 'Components consistent', value: yn(d.componentsConsistent), bad: d.componentsConsistent === false, good: d.componentsConsistent === true},
    ...Object.keys(feats).map(k => ({label: `Daemon: ${k.replace(/_/g, ' ')}`, value: (feats as any)[k] ? 'enabled' : 'disabled'}))
  ]});

  sections.push({title: 'Boot and storage', kv: [
    {label: 'Boot flow', value: d.bootFlow || ''},
    {label: 'Active boot group', value: d.activeGroup || ''},
    {label: 'Default boot group', value: d.defaultGroup || ''},
    {label: 'Boot groups', value: (d.bootGroups || []).join(', ')},
    {label: 'Data partition', value: d.dataPartition || ''}
  ].filter(r => r.value !== '')});
  if (d.slots?.length) {
    sections.push({
      columns: [{title: 'Slot', width: 70}, {title: 'Active', width: 40}, {title: 'Size', width: 60}, {title: 'Updated', width: 110}, {title: 'Hash', width: 250}],
      rows: d.slots.map((s): PdfCell[] => [s.name, s.active ? 'yes' : 'no', formatBytes(s.size), s.updatedAt || '',
        Object.keys(s.hashes || {}).map(k => { const h = hashParts(k, (s.hashes as any)[k]); return `${h.algo}:${h.digest}`; }).join(' ')])
    });
  }

  sections.push({title: 'Hardware and software', kv: [
    {label: 'Vendor', value: hw.vendor || ''},
    {label: 'Model', value: hw.model || ''},
    {label: 'Board version', value: hw.boardVersion || ''},
    {label: 'Serial number', value: hw.serial || ''},
    {label: 'Product id', value: hw.productId || ''},
    {label: 'CPU module', value: hw.cpuModule || ''},
    {label: 'Architecture', value: hw.arch || ''},
    {label: 'Rugix Ctrl', value: hw.rugixCtrl || ''},
    {label: 'Rugix Admin', value: d.adminVersion || ''},
    {label: 'API version', value: d.apiVersion || ''},
    {label: 'Docker', value: hw.docker || ''},
    {label: 'piControl', value: hw.picontrol || ''}
  ].filter(r => r.value !== '')});

  sections.push({title: `Apps (${apps.length})`,
    ...(apps.length ? {
      columns: [{title: 'App', width: 110}, {title: 'Version', width: 70}, {title: 'Target', width: 70}, {title: 'Version state', width: 70}, {title: 'Status', width: 150}, {title: 'Gen.', width: 40}],
      rows: apps.map((a): PdfCell[] => {
        const st = appStatusLabel(a.status);
        const msg = appStatusMessage(a.status);
        const badStatus = st === 'failed' || st === 'unhealthy' || st === 'stopped';
        return [a.name, a.version || '', a.target || '',
          {text: a.versionState === 'differs' ? 'differs' : a.versionState === 'current' ? 'up to date' : '', bad: a.versionState === 'differs', good: a.versionState === 'current'},
          {text: st + (msg ? ': ' + msg : ''), bad: badStatus, good: st === 'running' || st === 'healthy'}, a.generation === undefined ? '' : String(a.generation)];
      })
    } : {note: 'No apps installed.'})});

  if (d.componentsProblems?.length) {
    sections.push({title: `Component problems (${d.componentsProblems.length})`,
      columns: [{title: 'Problem', width: 140}, {title: 'Detail', width: 390}],
      rows: d.componentsProblems.map((p): PdfCell[] => [{text: c.problemTitle(p), bad: true}, {text: c.problemText(p), bad: true}])});
  }

  sections.push({title: `Components (${d.componentList?.length || 0})`,
    ...(d.componentList?.length ? {
      columns: [{title: 'Component', width: 170}, {title: 'Version', width: 70}, {title: 'Kind', width: 70}, {title: 'App', width: 80}, {title: 'Provides', width: 140}],
      rows: d.componentList.map((k): PdfCell[] => [k.id, k.version || '', k.kind, k.app || '', k.provides.map(capabilityLabel).join(', ')])
    } : {note: 'No components reported.'})});
  return sections;
}

/** Flatten report sections to CSV rows `[section, item, property, value]`. */
export function sectionsToRows(sections: PdfSection[]): string[][] {
  const out: string[][] = [];
  let current = '';
  for (const s of sections) {
    current = s.title ? s.title.replace(/\s*\(\d+\)$/, '') : current;
    (s.kv || []).forEach(r => out.push([current, '', r.label, r.value]));
    if (s.columns && s.rows) {
      const cols = s.columns.map(x => x.title);
      s.rows.forEach(r => {
        const cells = r.map(x => typeof x === 'string' ? x : x.text);
        cols.slice(1).forEach((name, i) => out.push([current, cells[0], name, cells[i + 1]]));
      });
    }
  }
  return out;
}

/** A job with its log, as reported to the user (subset of the component's job group). */
export interface ReportJob {
  id: string;
  title: string;
  kind: string;
  status: string;
  start: number;
  end: number;
  failure: string;
  /** Version change of the job, e.g. `0.5.0 → 0.5.1` (from the RPC audit log; empty if unknown). */
  change?: string;
  /** User who started the job (audit log). */
  by?: string;
  lines: { ts: number; text: string; kind: string }[];
}

const MAX_LOG_LINES = 300;

/** Job history and per-job log of a device; `jobs` newest first. */
export function jobSections(jobs: ReportJob[] | null, days: number, fmt: (ts?: number) => string): PdfSection[] {
  if (!jobs) {
    return [{title: 'Job log', note: 'The job log could not be loaded.'}];
  }
  if (!jobs.length) {
    return [{title: 'Job log', note: `No jobs in the last ${days} days.`}];
  }
  const dur = (j: ReportJob) => {
    const sec = Math.max(0, Math.round((j.end - j.start) / 1000));
    return sec < 90 ? `${sec} s` : `${Math.round(sec / 60)} min`;
  };
  const sections: PdfSection[] = [{
    title: `Job log - last ${days} days (${jobs.length} ${jobs.length === 1 ? 'job' : 'jobs'})`,
    columns: [{title: 'Started', width: 112}, {title: 'Job', width: 90}, {title: 'Version change', width: 118}, {title: 'Status', width: 56}, {title: 'Duration', width: 46}, {title: 'Started by', width: 105}],
    rows: jobs.map((j): PdfCell[] => [fmt(j.start), jobLabel(j.title, j.kind) || j.id,
      j.change || '', {text: j.status + (j.failure ? ': ' + j.failure : ''), bad: j.status === 'failed' || !!j.failure, good: j.status === 'succeeded'}, dur(j), j.by || ''])
  }];
  for (const j of jobs) {
    const shown = j.lines.slice(-MAX_LOG_LINES);
    sections.push({
      title: `${jobLabel(j.title, j.kind) || 'Job'} - ${fmt(j.start)}`,
      note: `${j.change ? j.change + ' - ' : ''}Job ${j.id}${j.lines.length > shown.length ? ` - showing the last ${shown.length} of ${j.lines.length} log lines` : ''}`,
      ...(shown.length ? {
        columns: [{title: 'Time', width: 120}, {title: 'Stream', width: 45}, {title: 'Message', width: 365}],
        rows: shown.map((l): PdfCell[] => [fmt(l.ts), l.kind, {text: l.text, bad: /\b(error|fail(ed|ure)?|fatal|panic)\b/i.test(l.text)}])
      } : {})
    });
  }
  return sections;
}
