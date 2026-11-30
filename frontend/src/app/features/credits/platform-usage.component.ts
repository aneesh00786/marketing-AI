import { Component, EventEmitter, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { apiRoot } from '../../core/api-base';
import { DailyRow, PROVIDER_ICONS, SERVICE_ICONS, ServiceUsage, barsFor, fmt, providerLabel } from './credits-ui';

const err = (e: any): string => e?.error?.error || e?.message || 'Request failed.';

/**
 * Platform Admin → Usage (read only). Workspaces pay their AI providers directly with their own keys, so this shows
 * what each workspace used and which accounts it connected (never the keys), platform-wide usage by provider, and
 * the balances of the accounts the platform itself still pays for (calling, transactional email).
 */
@Component({
  selector: 'app-platform-usage',
  standalone: true,
  imports: [CommonModule, FormsModule],
  styleUrls: ['./credits.css'],
  styles: [`
    .pu-prov { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 12px; }
    .pu-prov .cr-card.off { opacity: .7; }
    .pu-amt { font-size: 1.35rem; font-weight: 800; font-variant-numeric: tabular-nums; }
    .pu-amt small { font-size: 0.78rem; font-weight: 600; color: var(--text-muted); margin-left: 4px; }
    .pu-toolbar { display: flex; gap: 10px; align-items: center; flex-wrap: wrap; margin-bottom: 12px; }
    .pu-chips { display: flex; flex-wrap: wrap; gap: 4px; }
    .pu-backdrop { position: fixed; inset: 0; background: var(--scrim, rgba(5,7,12,.6)); z-index: 60; display: flex; justify-content: flex-end; backdrop-filter: blur(2px); }
    .pu-drawer { width: min(820px, 100%); height: 100%; overflow: auto; background: var(--bg, var(--surface)); border-left: 1px solid var(--border-strong); box-shadow: -12px 0 40px rgba(0,0,0,.3); }
    .pu-drawer-head { position: sticky; top: 0; z-index: 2; display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 16px 20px; background: var(--bg-elev, var(--surface)); border-bottom: 1px solid var(--border); }
    .pu-drawer-head h3 { margin: 0; font-size: 1.1rem; }
    .pu-drawer-head p { margin: 2px 0 0; font-size: 0.8rem; color: var(--text-muted); }
    .pu-drawer-body { padding: 18px 20px 28px; display: flex; flex-direction: column; gap: 18px; }
    .pu-close { width: 34px; height: 34px; padding: 0; font-size: 1.1rem; }
    .pu-err { color: var(--danger-text); font-size: 0.8rem; }
  `],
  template: `
  <div class="cr-page" style="margin-top: 6px">
    <div class="cr-alert error" *ngIf="error" role="alert"><span class="cr-alert-icon">⚠️</span><div>{{ error }} <button type="button" class="cr-btn ghost sm" (click)="load()">Try again</button></div></div>
    <div class="cr-alert info" role="note"><span class="cr-alert-icon">🔑</span><div>Workspaces connect their own AI accounts (OpenAI, Gemini, Groq, OpenRouter, ElevenLabs, fal, Runway, Google Places) and pay those providers directly. Your server keys are not used for them.</div></div>

    <!-- The platform's own accounts -->
    <section class="cr-panel">
      <div class="cr-section-head">
        <div><h3>Your platform accounts</h3><p>The services the platform itself still pays for, shared by every workspace.</p></div>
        <div style="display:flex; gap:8px; align-items:center">
          <span class="cr-muted cr-small" *ngIf="providersAt">Checked {{ providersAt | date:'h:mm a' }}</span>
          <button type="button" class="cr-btn" (click)="loadProviders(true)" [disabled]="providersLoading"><span class="spin" *ngIf="providersLoading"></span>{{ providersLoading ? 'Checking' : '↻ Check balances' }}</button>
        </div>
      </div>
      <div class="pu-prov">
        <article class="cr-card" *ngFor="let p of providers" [class.off]="p.status === 'not_configured'" [class.out]="p.status === 'error'">
          <div class="cr-card-head"><h4>{{ p.name }}<small>{{ p.usedFor }}</small></h4>
            <span class="cr-pill" [class.ok]="p.status === 'ok'" [class.out]="p.status === 'error'" [class.info]="p.status === 'dashboard_only'">{{ providerStatus(p) }}</span></div>
          <div class="pu-amt" *ngIf="p.status === 'ok' && p.amount !== null && p.amount !== undefined">{{ p.amount | number:'1.2-2' }}<small>{{ p.currency }}</small></div>
          <span class="cr-muted cr-small" *ngIf="p.detail">{{ p.detail }}</span>
          <span class="cr-muted cr-small" *ngIf="p.status === 'dashboard_only'">No balance through the API.</span>
          <span class="cr-muted cr-small" *ngIf="p.status === 'not_configured'">No key on the server.</span>
          <span class="pu-err" *ngIf="p.status === 'error'">{{ p.error }}</span>
          <div class="cr-card-foot"><a class="cr-btn ghost sm" [href]="p.dashboard" target="_blank" rel="noopener noreferrer">Billing page ↗</a></div>
        </article>
      </div>
    </section>

    <!-- Usage by provider -->
    <section class="cr-panel">
      <div class="cr-section-head"><div><h3>Usage this month by provider</h3><p>{{ monthLabel }}, across all workspaces.</p></div></div>
      <div class="cr-empty" *ngIf="!usage.length && !loading"><span class="cr-empty-icon">📊</span>No usage yet this month.</div>
      <div class="cr-table-wrap" *ngIf="usage.length">
        <table class="cr-table">
          <thead><tr><th>Service</th><th>Provider</th><th class="num">Used</th><th class="num">Workspaces</th></tr></thead>
          <tbody><tr *ngFor="let u of usage">
            <td class="strong"><span aria-hidden="true">{{ sIcon(u.service) }}</span> {{ u.label }}</td><td>{{ providerLabel(u.provider) }}</td>
            <td class="num">{{ fmt(u.quantity) }} <span class="cr-muted cr-small">{{ u.units }}</span></td><td class="num">{{ u.workspaces }}</td>
          </tr></tbody>
        </table>
      </div>
    </section>

    <!-- Workspaces -->
    <section class="cr-panel">
      <div class="cr-section-head"><div><h3>Workspaces</h3><p>What each workspace used this month and which AI accounts it connected.</p></div></div>
      <div class="pu-toolbar">
        <div class="cr-search"><input class="cr-input" type="search" [(ngModel)]="q" (ngModelChange)="onSearch()" placeholder="Search workspaces" aria-label="Search workspaces" /></div>
        <span class="cr-muted cr-small" *ngIf="workspaces.length">{{ workspaces.length }} workspace{{ workspaces.length === 1 ? '' : 's' }}</span>
      </div>
      <div class="cr-skel" *ngIf="loading && !workspaces.length" style="min-height: 120px"></div>
      <div class="cr-empty" *ngIf="!loading && !workspaces.length"><span class="cr-empty-icon">🏢</span>{{ q ? 'No workspaces match.' : 'No workspaces yet.' }}</div>
      <div class="cr-table-wrap" *ngIf="workspaces.length" style="max-height: 560px; overflow: auto">
        <table class="cr-table">
          <thead><tr><th>Workspace</th><th>Connected</th><th class="num" *ngFor="let s of services">{{ sIcon(s.service) }} {{ s.label }}</th><th></th></tr></thead>
          <tbody>
            <tr *ngFor="let w of workspaces">
              <td><button type="button" class="cr-link" (click)="open(w.id)">{{ w.name }}</button></td>
              <td>
                <div class="pu-chips" *ngIf="w.providers.length"><span class="cr-pill plain" *ngFor="let p of w.providers" [class.ok]="p.status === 'connected'" [class.out]="p.status === 'invalid'" [title]="p.name">{{ pIcon(p.provider) }} {{ p.name }}</span></div>
                <span class="cr-muted cr-small" *ngIf="!w.providers.length">None</span>
              </td>
              <td class="num" *ngFor="let s of services">{{ w.usage[s.service] ? fmt(w.usage[s.service]) : '—' }}</td>
              <td class="num"><button type="button" class="cr-btn sm" (click)="open(w.id)">Details</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <p class="cr-note cr-small" *ngIf="truncated" style="margin-top: 10px">Showing the newest 200 workspaces. Search to find others.</p>
    </section>
  </div>

  <div class="pu-backdrop" *ngIf="detail" (click)="detail = null">
    <aside class="pu-drawer" role="dialog" aria-modal="true" aria-labelledby="pu-title" (click)="$event.stopPropagation()">
      <div class="pu-drawer-head">
        <div><h3 id="pu-title">{{ detail.workspace.name }}</h3><p>Connected accounts and usage this month</p></div>
        <button type="button" class="cr-btn pu-close" (click)="detail = null" aria-label="Close">×</button>
      </div>
      <div class="pu-drawer-body">
        <section class="cr-panel">
          <div class="cr-section-head"><div><h3>Connected accounts</h3><p>Keys are never shown, here or anywhere.</p></div></div>
          <div class="cr-table-wrap">
            <table class="cr-table">
              <thead><tr><th>Provider</th><th>Used for</th><th>Status</th><th>Checked</th></tr></thead>
              <tbody><tr *ngFor="let p of detail.providers">
                <td class="strong">{{ pIcon(p.provider) }} {{ p.name }}</td><td class="cr-muted">{{ p.usedFor }}</td>
                <td><span class="cr-pill" [class.ok]="p.status === 'connected'" [class.low]="p.status === 'unverified'" [class.out]="p.status === 'invalid'">{{ statusText(p.status) }}</span></td>
                <td class="cr-muted">{{ p.checkedAt ? (p.checkedAt | date:'MMM d, h:mm a') : '—' }}</td>
              </tr></tbody>
            </table>
          </div>
        </section>
        <div class="cr-grid">
          <article class="cr-card" *ngFor="let s of detail.services">
            <div class="cr-card-head"><span class="cr-icon" aria-hidden="true">{{ sIcon(s.service) }}</span><h4>{{ s.label }}<small>{{ s.units }} this month</small></h4></div>
            <div><span class="cr-big">{{ fmt(s.used) }}</span></div>
            <div class="cr-card-foot" *ngIf="s.byProvider.length">{{ providersOf(s) }}</div>
          </article>
        </div>
        <section class="cr-panel">
          <div class="cr-section-head">
            <div><h3>Last 30 days</h3></div>
            <div class="cr-tabs" role="tablist" aria-label="Service">
              <button *ngFor="let s of detail.services" type="button" role="tab" [class.on]="chartService === s.service" [attr.aria-selected]="chartService === s.service" (click)="chartService = s.service">{{ sIcon(s.service) }} {{ s.label }}</button>
            </div>
          </div>
          <ng-container *ngIf="bars as b">
            <div class="cr-chart" role="img" [attr.aria-label]="'Daily usage of ' + chartLabel">
              <div class="cr-bar" *ngFor="let d of b" [class.zero]="!d.value" tabindex="0"><i [style.height.%]="d.pct"></i><span class="cr-tip">{{ d.date | date:'EEE, MMM d' }} · <b>{{ fmt(d.value) }}</b></span></div>
            </div>
            <div class="cr-axis"><span>{{ b[0].date | date:'MMM d' }}</span><span>{{ b[b.length - 1].date | date:'MMM d' }}</span></div>
          </ng-container>
        </section>
      </div>
    </aside>
  </div>`
})
export class PlatformUsageComponent implements OnInit {
  @Output() toast = new EventEmitter<string>();
  private base = `${apiRoot()}/api/v1/platform`;
  services: { service: string; label: string; units: string }[] = [];
  usage: any[] = [];
  workspaces: any[] = [];
  providers: any[] = [];
  providersAt: string | null = null;
  providersLoading = false;
  month = '';
  truncated = false;
  q = '';
  loading = false;
  error = '';
  detail: { workspace: any; providers: any[]; services: ServiceUsage[]; daily: DailyRow[] } | null = null;
  chartService = 'ai_text';
  private timer: any = null;
  private seq = 0;
  readonly fmt = fmt;
  readonly providerLabel = providerLabel;

  constructor(private http: HttpClient) {}
  ngOnInit(): void { this.load(); this.loadProviders(false); }

  load(): void {
    const mine = ++this.seq;
    this.loading = true; this.error = '';
    const q = this.q.trim();
    this.http.get<any>(`${this.base}/usage`, { params: q ? { q } : {} }).subscribe({
      next: r => { if (mine !== this.seq) return; this.loading = false; this.services = r.services || []; this.usage = r.usage || []; this.workspaces = r.workspaces || []; this.month = r.month || ''; this.truncated = !!r.truncated; },
      error: e => { if (mine !== this.seq) return; this.loading = false; this.error = err(e); }
    });
  }
  onSearch(): void { clearTimeout(this.timer); this.timer = setTimeout(() => this.load(), 300); }

  loadProviders(refresh: boolean): void {
    this.providersLoading = true;
    this.http.get<any>(`${this.base}/usage/providers`, { params: refresh ? { refresh: '1' } : {} }).subscribe({
      next: r => { this.providersLoading = false; this.providers = r.providers || []; this.providersAt = r.checkedAt; },
      error: e => { this.providersLoading = false; this.toast.emit(err(e)); }
    });
  }

  open(id: number): void {
    this.http.get<any>(`${this.base}/workspaces/${id}/usage`).subscribe({ next: r => this.detail = r, error: e => this.toast.emit(err(e)) });
  }

  sIcon(k: string): string { return SERVICE_ICONS[k] || '•'; }
  pIcon(k: string): string { return PROVIDER_ICONS[k] || '🔑'; }
  statusText(s: string): string { return ({ connected: 'Connected', unverified: 'Saved', invalid: 'Key refused', not_connected: 'Not connected' } as any)[s] || s; }
  providerStatus(p: any): string { return ({ ok: 'Live', error: 'Error', dashboard_only: 'Billing page', not_configured: 'Not set up' } as any)[p.status] || p.status; }
  providersOf(s: ServiceUsage): string { return s.byProvider.map(p => `${providerLabel(p.provider)} ${fmt(p.quantity)}`).join(' · '); }
  get monthLabel(): string { return this.month ? new Date(this.month + '-01T00:00:00Z').toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }) : 'This month'; }
  get bars() { return this.detail?.daily?.length ? barsFor(this.detail.daily, this.chartService) : null; }
  get chartLabel(): string { return this.detail?.services.find(s => s.service === this.chartService)?.label || ''; }
}
