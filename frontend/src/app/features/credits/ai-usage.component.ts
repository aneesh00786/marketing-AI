import { Component, EventEmitter, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { apiRoot } from '../../core/api-base';
import { DailyRow, GROUPS, PROVIDER_ICONS, SERVICE_ICONS, ServiceUsage, barsFor, fmt, providerLabel } from './credits-ui';

const err = (e: any): string => e?.error?.error || e?.message || 'Request failed.';

interface Provider {
  provider: string; name: string; groups: string[]; usedFor: string; keysUrl: string; billingUrl: string;
  settingFields: { key: string; label: string; placeholder: string }[];
  connected: boolean; maskedKey: string | null; settings: { agentId?: string; model?: string; voiceId?: string; [k: string]: string | undefined }; status: string; statusMessage: string | null; checkedAt: string | null;
  balance?: { amount: number; unit?: string; currency?: string; used?: number; limit?: number; plan?: string | null; renewsAt?: string | null } | null;
}

/**
 * AI & Usage (Owners/Admins). Providers: the workspace's own AI and third-party accounts. Each key is checked with
 * the provider, stored encrypted and never shown again; credit is bought from the provider directly. Usage: what
 * the workspace used this month and over the last 30 days.
 */
@Component({
  selector: 'app-ai-usage',
  standalone: true,
  imports: [CommonModule, FormsModule],
  styleUrls: ['./credits.css'],
  styles: [`
    .au-group { display: flex; flex-direction: column; gap: 10px; }
    .au-group + .au-group { margin-top: 22px; }
    .au-group-head h4 { margin: 0; font-size: 0.95rem; }
    .au-group-head p { margin: 3px 0 0; font-size: 0.8rem; color: var(--text-muted); }
    .au-key { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.82rem; color: var(--text-muted); }
    .au-actions { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .au-links { display: flex; flex-wrap: wrap; gap: 2px; }
    .au-form { display: flex; flex-direction: column; gap: 10px; border-top: 1px dashed var(--border); padding-top: 12px; }
    .au-msg { font-size: 0.8rem; line-height: 1.45; }
    .au-msg.bad { color: var(--danger-text); }
    .au-msg.warn { color: var(--warning-text); }
    .au-prefs { display: grid; grid-template-columns: repeat(auto-fill, minmax(240px, 1fr)); gap: 12px; }
    .au-bal { display: flex; align-items: baseline; gap: 6px; }
    .au-bal b { font-size: 1.15rem; font-variant-numeric: tabular-nums; }
    .au-prov-rows { display: flex; flex-direction: column; gap: 4px; font-size: 0.8rem; }
    .au-prov-rows div { display: flex; justify-content: space-between; gap: 8px; color: var(--text-muted); }
    .au-prov-rows b { color: var(--text); font-variant-numeric: tabular-nums; }
  `],
  template: `
  <section class="cr-page">
    <div class="cr-panel">
      <div class="cr-head">
        <div>
          <h2>AI & Usage</h2>
          <p>Connect your own AI and data accounts. You buy credit from each provider directly and pay them; your keys are checked when you add them, stored encrypted, and never shown again.</p>
        </div>
        <div class="cr-tabs" role="tablist" aria-label="Section">
          <button type="button" role="tab" [class.on]="tab === 'providers'" [attr.aria-selected]="tab === 'providers'" (click)="tab = 'providers'">🔑 Providers</button>
          <button type="button" role="tab" [class.on]="tab === 'usage'" [attr.aria-selected]="tab === 'usage'" (click)="showUsage()">📊 Usage</button>
        </div>
      </div>
    </div>

    <div class="cr-alert error" *ngIf="error" role="alert"><span class="cr-alert-icon">⚠️</span><div>{{ error }} <button type="button" class="cr-btn ghost sm" (click)="reload()">Try again</button></div></div>

    <!-- ================================================================ Providers -->
    <ng-container *ngIf="tab === 'providers'">
      <div class="cr-alert" *ngIf="loaded && !textConnected" role="status">
        <span class="cr-alert-icon">✍️</span>
        <div><b>No AI writing account connected.</b> AI features (email and post writing, lead advice, Mark) stay off until you connect OpenAI, Google Gemini, Groq or OpenRouter below.</div>
      </div>

      <div class="cr-panel" *ngIf="loaded">
        <div class="cr-section-head">
          <div><h3>Which account to use first</h3><p>When several are connected, this one is used first; the others are tried if it does not answer.</p></div>
          <button type="button" class="cr-btn sm" (click)="loadProviders(true)" [disabled]="busy"><span class="spin" *ngIf="checkingBalances"></span>↻ Refresh balances</button>
        </div>
        <div class="au-prefs">
          <label class="cr-field">AI writing
            <select class="cr-select" [(ngModel)]="textProvider" (ngModelChange)="savePrefs()" name="tp" [disabled]="busy">
              <option [ngValue]="null">Automatic</option>
              <option *ngFor="let k of textProviders" [ngValue]="k" [disabled]="!isConnected(k)">{{ nameOf(k) }}{{ isConnected(k) ? '' : ' (not connected)' }}</option>
            </select></label>
          <label class="cr-field">Images
            <select class="cr-select" [(ngModel)]="imageProvider" (ngModelChange)="savePrefs()" name="ip" [disabled]="busy">
              <option [ngValue]="null">Automatic</option>
              <option *ngFor="let k of imageProviders" [ngValue]="k" [disabled]="!isConnected(k)">{{ nameOf(k) }}{{ isConnected(k) ? '' : ' (not connected)' }}</option>
            </select></label>
        </div>
      </div>

      <div class="cr-grid" *ngIf="!loaded"><div class="cr-skel" *ngFor="let s of [1,2,3]"></div></div>

      <div class="cr-panel" *ngIf="loaded">
        <div class="au-group" *ngFor="let g of groups">
          <div class="au-group-head"><h4>{{ g.label }}</h4><p>{{ g.hint }}</p></div>
          <div class="cr-grid">
            <article class="cr-card" *ngFor="let p of inGroup(g.key)" [class.out]="p.status === 'invalid'">
              <div class="cr-card-head">
                <span class="cr-icon" aria-hidden="true">{{ pIcon(p.provider) }}</span>
                <h4>{{ p.name }}<small>{{ p.usedFor }}</small></h4>
                <span class="cr-pill" [ngClass]="statusClass(p)">{{ statusText(p) }}</span>
              </div>

              <ng-container *ngIf="p.connected">
                <div class="au-key">Key {{ p.maskedKey }}<ng-container *ngIf="p.settings.agentId"> · Agent {{ p.settings.agentId }}</ng-container><ng-container *ngIf="p.settings.model"> · {{ p.settings.model }}</ng-container></div>
                <div class="au-bal" *ngIf="p.balance">
                  <b>{{ p.balance.currency ? (p.balance.amount | number:'1.2-2') : fmt(p.balance.amount) }}</b>
                  <span class="cr-muted cr-small">{{ p.balance.currency || p.balance.unit }} left{{ p.balance.plan ? ' · ' + p.balance.plan : '' }}</span>
                </div>
                <div *ngIf="p.balance?.limit">
                  <div class="cr-meter" [class.low]="lowBalance(p)"><i [style.width.%]="usedShare(p)"></i></div>
                  <div class="cr-meter-label"><span>{{ fmt(p.balance!.used) }} used</span><span *ngIf="p.balance!.renewsAt">renews {{ p.balance!.renewsAt | date:'MMM d' }}</span></div>
                </div>
                <p class="au-msg" [class.bad]="p.status === 'invalid'" [class.warn]="p.status === 'unverified'" *ngIf="p.statusMessage && p.status !== 'connected'">{{ p.statusMessage }}</p>
              </ng-container>
              <p class="cr-note cr-small" *ngIf="!p.connected">Not connected. Create a key in your {{ p.name }} account and paste it here.</p>

              <form class="au-form" *ngIf="editing === p.provider" (ngSubmit)="save(p)">
                <label class="cr-field">{{ p.connected ? 'New API key (leave empty to keep the saved one)' : 'API key' }}
                  <input class="cr-input" type="password" name="key" [(ngModel)]="draftKey" autocomplete="off" spellcheck="false" [placeholder]="p.connected ? p.maskedKey : 'Paste your key'" /></label>
                <label class="cr-field" *ngFor="let f of p.settingFields">{{ f.label }}
                  <input class="cr-input" [name]="'s-' + f.key" [(ngModel)]="draftSettings[f.key]" [placeholder]="f.placeholder" autocomplete="off" /></label>
                <p class="au-msg bad" *ngIf="formError" role="alert">{{ formError }}</p>
                <div class="au-actions">
                  <button type="submit" class="cr-btn primary sm" [disabled]="busy || (!p.connected && !draftKey.trim())"><span class="spin" *ngIf="busy"></span>{{ busy ? 'Checking' : 'Save & check' }}</button>
                  <button type="button" class="cr-btn sm" (click)="cancelEdit()" [disabled]="busy">Cancel</button>
                </div>
              </form>

              <div class="cr-card-foot" *ngIf="editing !== p.provider">
                <div class="au-actions">
                  <button type="button" class="cr-btn sm" [class.primary]="!p.connected" (click)="edit(p)">{{ p.connected ? 'Change' : 'Connect' }}</button>
                  <button type="button" class="cr-btn sm" *ngIf="p.connected" (click)="check(p)" [disabled]="busy">Check</button>
                  <button type="button" class="cr-btn danger sm" *ngIf="p.connected" (click)="remove(p)" [disabled]="busy">Remove</button>
                </div>
                <div class="au-links" style="margin-top: 6px">
                  <a class="cr-btn ghost sm" [href]="p.keysUrl" target="_blank" rel="noopener noreferrer">Get a key ↗</a>
                  <a class="cr-btn ghost sm" [href]="p.billingUrl" target="_blank" rel="noopener noreferrer">Buy credit ↗</a>
                </div>
              </div>
            </article>
          </div>
        </div>
      </div>
    </ng-container>

    <!-- ================================================================ Usage -->
    <ng-container *ngIf="tab === 'usage'">
      <div class="cr-grid" *ngIf="!usage"><div class="cr-skel" *ngFor="let s of [1,2,3]"></div></div>
      <ng-container *ngIf="usage">
        <div class="cr-alert info" role="note"><span class="cr-alert-icon">ℹ️</span><div>What this workspace used in {{ monthLabel }}. You pay each provider directly; check their billing pages for the cost.</div></div>
        <div class="cr-grid">
          <article class="cr-card" *ngFor="let s of usage.services">
            <div class="cr-card-head">
              <span class="cr-icon" aria-hidden="true">{{ sIcon(s.service) }}</span>
              <h4>{{ s.label }}<small>{{ s.why }}</small></h4>
            </div>
            <div><span class="cr-big">{{ fmt(s.used) }}</span><span class="cr-big-unit">{{ s.units }} this month</span></div>
            <div class="au-prov-rows" *ngIf="s.byProvider.length">
              <div *ngFor="let p of s.byProvider"><span>{{ providerLabel(p.provider) }}</span><b>{{ fmt(p.quantity) }}</b></div>
            </div>
            <div class="cr-card-foot" *ngIf="!s.byProvider.length">Nothing used yet this month.</div>
          </article>
        </div>

        <div class="cr-panel">
          <div class="cr-section-head">
            <div><h3>Last 30 days</h3><p>Daily usage of one service. Point at a bar for the day's number.</p></div>
            <div class="cr-tabs" role="tablist" aria-label="Service">
              <button *ngFor="let s of usage.services" type="button" role="tab" [class.on]="chartService === s.service" [attr.aria-selected]="chartService === s.service" (click)="chartService = s.service"><span aria-hidden="true">{{ sIcon(s.service) }}</span>{{ s.label }}</button>
            </div>
          </div>
          <ng-container *ngIf="bars as b">
            <div class="cr-chart-kpis">
              <div><span>Total</span><b>{{ fmt(chartTotal) }} <small class="cr-muted cr-small">{{ chartUnits }}</small></b></div>
              <div><span>Daily average</span><b>{{ fmt(chartTotal / b.length) }}</b></div>
              <div><span>Busiest day</span><b>{{ busiest ? (busiest.date | date:'MMM d') + ' · ' + fmt(busiest.value) : '—' }}</b></div>
            </div>
            <div class="cr-chart" role="img" [attr.aria-label]="chartLabel">
              <div class="cr-bar" *ngFor="let d of b" [class.zero]="!d.value" tabindex="0"><i [style.height.%]="d.pct"></i><span class="cr-tip">{{ d.date | date:'EEE, MMM d' }} · <b>{{ fmt(d.value) }}</b> {{ chartUnits }}</span></div>
            </div>
            <div class="cr-axis"><span>{{ b[0].date | date:'MMM d' }}</span><span>{{ b[15].date | date:'MMM d' }}</span><span>{{ b[b.length - 1].date | date:'MMM d' }}</span></div>
          </ng-container>
          <div style="margin-top: 12px"><button type="button" class="cr-btn ghost sm" (click)="showTable = !showTable" [attr.aria-expanded]="showTable">{{ showTable ? '▴ Hide table' : '▾ Show as table' }}</button></div>
          <div class="cr-table-wrap" *ngIf="showTable" style="margin-top: 10px; max-height: 360px; overflow: auto">
            <table class="cr-table">
              <thead><tr><th>Date</th><th class="num" *ngFor="let s of usage.services">{{ s.label }}</th></tr></thead>
              <tbody><tr *ngFor="let d of usage.daily"><td>{{ d.date | date:'EEE, MMM d' }}</td><td class="num" *ngFor="let s of usage.services">{{ fmt(+d[s.service]) }}</td></tr></tbody>
            </table>
          </div>
        </div>
      </ng-container>
    </ng-container>
  </section>`
})
export class AiUsageComponent implements OnInit {
  @Output() toast = new EventEmitter<string>();
  private base = `${apiRoot()}/api/v1/workspace`;
  tab: 'providers' | 'usage' = 'providers';
  readonly groups = GROUPS;
  providers: Provider[] = [];
  textProviders: string[] = [];
  imageProviders: string[] = [];
  textProvider: string | null = null;
  imageProvider: string | null = null;
  loaded = false;
  busy = false;
  checkingBalances = false;
  error = '';
  editing: string | null = null;
  draftKey = '';
  draftSettings: Record<string, string> = {};
  formError = '';
  usage: { month: string; services: ServiceUsage[]; daily: DailyRow[] } | null = null;
  chartService = 'ai_text';
  showTable = false;
  readonly fmt = fmt;
  readonly providerLabel = providerLabel;

  constructor(private http: HttpClient) {}
  ngOnInit(): void { this.loadProviders(true); }

  reload(): void { this.tab === 'usage' ? this.loadUsage() : this.loadProviders(true); }

  private apply(r: any): void {
    this.providers = r.providers || [];
    this.textProviders = r.textProviders || [];
    this.imageProviders = r.imageProviders || [];
    this.textProvider = r.textProvider ?? null;
    this.imageProvider = r.imageProvider ?? null;
    this.loaded = true;
  }

  loadProviders(balances = false): void {
    this.error = '';
    this.checkingBalances = balances;
    this.http.get<any>(`${this.base}/ai-providers`, { params: balances ? { balances: '1' } : {} }).subscribe({
      next: r => { this.checkingBalances = false; this.apply(r); },
      error: e => { this.checkingBalances = false; this.loaded = true; this.error = err(e); }
    });
  }

  showUsage(): void { this.tab = 'usage'; if (!this.usage) this.loadUsage(); }
  loadUsage(): void {
    this.error = '';
    this.http.get<any>(`${this.base}/usage`).subscribe({
      next: r => this.usage = { month: r.month, services: r.services || [], daily: r.daily || [] },
      error: e => this.error = err(e)
    });
  }

  inGroup(g: string): Provider[] {
    // A provider is listed once, under its first group (OpenAI writes and makes images: listed under AI writing).
    return this.providers.filter(p => p.groups[0] === g);
  }
  isConnected(k: string): boolean { return !!this.providers.find(p => p.provider === k)?.connected; }
  nameOf(k: string): string { return this.providers.find(p => p.provider === k)?.name || k; }
  get textConnected(): boolean { return this.textProviders.some(k => this.isConnected(k)); }
  pIcon(k: string): string { return PROVIDER_ICONS[k] || '🔑'; }
  sIcon(k: string): string { return SERVICE_ICONS[k] || '•'; }
  statusText(p: Provider): string { return ({ connected: 'Connected', unverified: 'Saved', invalid: 'Key refused', not_connected: 'Not connected' } as any)[p.status] || p.status; }
  statusClass(p: Provider): string { return ({ connected: 'ok', unverified: 'low', invalid: 'out' } as any)[p.status] || ''; }
  usedShare(p: Provider): number { const b = p.balance; return b?.limit ? Math.min(100, Math.round(((b.used || 0) / b.limit) * 100)) : 0; }
  lowBalance(p: Provider): boolean { return this.usedShare(p) >= 80; }

  edit(p: Provider): void { this.editing = p.provider; this.draftKey = ''; this.draftSettings = { ...(p.settings as Record<string, string>) }; this.formError = ''; }
  cancelEdit(): void { this.editing = null; this.draftKey = ''; this.formError = ''; }

  save(p: Provider): void {
    const key = this.draftKey.trim();
    if (!p.connected && !key) { this.formError = 'Paste the API key.'; return; }
    const settings: Record<string, string> = {};
    for (const f of p.settingFields) { const v = (this.draftSettings[f.key] || '').trim(); if (v) settings[f.key] = v; }
    this.busy = true; this.formError = '';
    this.http.put<any>(`${this.base}/ai-providers/${p.provider}`, { ...(key ? { apiKey: key } : {}), settings }).subscribe({
      next: r => {
        this.busy = false; this.apply(r); this.cancelEdit();
        this.toast.emit(r.result?.status === 'connected' ? `${p.name} connected.` : `${p.name} saved. ${r.result?.message || ''}`.trim());
        this.loadProviders(true);
      },
      error: e => { this.busy = false; this.formError = err(e); }
    });
  }

  check(p: Provider): void {
    this.busy = true;
    this.http.post<any>(`${this.base}/ai-providers/${p.provider}/check`, {}).subscribe({
      next: r => { this.busy = false; this.apply(r); this.toast.emit(`${p.name}: ${r.result?.message || 'checked.'}`); },
      error: e => { this.busy = false; this.toast.emit(err(e)); }
    });
  }

  remove(p: Provider): void {
    if (!confirm(`Remove your ${p.name} key? Features that use ${p.name} stop until a key is added again.`)) return;
    this.busy = true;
    this.http.delete<any>(`${this.base}/ai-providers/${p.provider}`).subscribe({
      next: r => { this.busy = false; this.apply(r); this.toast.emit(`${p.name} removed.`); },
      error: e => { this.busy = false; this.toast.emit(err(e)); }
    });
  }

  savePrefs(): void {
    this.busy = true;
    this.http.put<any>(`${this.base}/ai-preferences`, { textProvider: this.textProvider, imageProvider: this.imageProvider }).subscribe({
      next: () => { this.busy = false; this.toast.emit('Saved.'); },
      error: e => { this.busy = false; this.toast.emit(err(e)); }
    });
  }

  get monthLabel(): string { return this.usage?.month ? new Date(this.usage.month + '-01T00:00:00Z').toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' }) : 'this month'; }
  get bars() { return this.usage?.daily?.length ? barsFor(this.usage.daily, this.chartService) : null; }
  get chartUnits(): string { return this.usage?.services.find(s => s.service === this.chartService)?.units || ''; }
  get chartTotal(): number { return (this.usage?.daily || []).reduce((n, d) => n + (Number(d[this.chartService]) || 0), 0); }
  get busiest(): { date: string; value: number } | null {
    const top = (this.bars || []).reduce((m, d) => (d.value > (m?.value ?? 0) ? d : m), null as any);
    return top && top.value ? top : null;
  }
  get chartLabel(): string {
    const s = this.usage?.services.find(x => x.service === this.chartService);
    return `${s?.label || ''}: ${fmt(this.chartTotal)} ${this.chartUnits} in the last 30 days`;
  }
}
