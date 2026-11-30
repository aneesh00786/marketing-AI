import { Component, EventEmitter, Input, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { apiRoot } from '../../core/api-base';

/**
 * Designations: the roles below Owner and Admin, which each workspace defines itself (name, description and the
 * permissions they carry). Owners and Admins create, edit, rename and delete them; everyone who sees the team can
 * read them. The server checks every rule; a change applies to the designation's members on their next request.
 */
@Component({
  selector: 'app-designations',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
  <section class="dz" aria-labelledby="dz-title">
    <header class="dz-head">
      <div class="dz-head-text">
        <h3 id="dz-title">Designations <span class="dz-num" *ngIf="data">{{ data.roles.length }}</span></h3>
        <p>The designations you give your team, and what each one can do. Create, change or delete them as your team needs.</p>
      </div>
      <button *ngIf="canManage" class="dz-btn dz-btn-primary" type="button" (click)="startNew()">
        <span aria-hidden="true">+</span> New designation
      </button>
    </header>

    <div class="dz-alert" *ngIf="error" role="alert">{{ error }} <button type="button" class="dz-link" (click)="load()">Try again</button></div>
    <p class="dz-muted" *ngIf="!data && !error">Loading designations…</p>

    <div class="dz-grid" *ngIf="data">
      <article class="dz-card" *ngFor="let r of data.roles">
        <div class="dz-card-top">
          <span class="dz-avatar" aria-hidden="true">{{ initial(r.name) }}</span>
          <div class="dz-title">
            <b>{{ r.name }}</b>
            <span class="dz-count">{{ r.members }} {{ r.members === 1 ? 'member' : 'members' }}</span>
          </div>
          <span class="dz-badge">{{ r.capabilities.length }} of {{ total }}</span>
        </div>
        <p class="dz-desc" *ngIf="r.description">{{ r.description }}</p>
        <div class="dz-chips" *ngIf="r.capabilities.length; else none">
          <span class="dz-chip" *ngFor="let g of groupsOf(r)" [class.dz-chip-full]="g.on === g.of" [title]="g.labels.join(', ')">
            {{ g.group }} <em>{{ g.on }}/{{ g.of }}</em>
          </span>
        </div>
        <ng-template #none><p class="dz-muted">No permissions yet.</p></ng-template>
        <button *ngIf="r.capabilities.length" type="button" class="dz-link dz-more" (click)="toggleOpen(r.id)" [attr.aria-expanded]="open.has(r.id)">
          {{ open.has(r.id) ? 'Hide permissions' : 'Show permissions' }}
        </button>
        <ul class="dz-perm-list" *ngIf="open.has(r.id)">
          <li *ngFor="let c of r.capabilities"><span aria-hidden="true">✓</span>{{ label(c) }}</li>
        </ul>
        <footer class="dz-card-foot" *ngIf="canManage">
          <button class="dz-btn dz-btn-ghost" type="button" (click)="edit(r)">Edit</button>
          <button class="dz-btn dz-btn-danger" type="button" (click)="remove(r)" [disabled]="busy">Delete</button>
        </footer>
      </article>

      <button *ngIf="canManage && !data.roles.length" type="button" class="dz-card dz-card-empty" (click)="startNew()">
        <span aria-hidden="true">+</span>
        <b>Create your first designation</b>
        <span class="dz-muted">e.g. Sales Executive, Telecaller, Content Writer</span>
      </button>
    </div>
  </section>

  <div class="dz-backdrop" *ngIf="form" (click)="form = null">
    <form class="dz-dialog" role="dialog" aria-modal="true" aria-labelledby="dz-form-title" (click)="$event.stopPropagation()" (ngSubmit)="save()">
      <header class="dz-dialog-head">
        <div>
          <h3 id="dz-form-title">{{ form.id ? 'Edit ' + form.original : 'New designation' }}</h3>
          <p class="dz-muted" *ngIf="form.id && form.members">Changes apply to its {{ form.members }} {{ form.members === 1 ? 'member' : 'members' }} straight away{{ form.name.trim() !== form.original ? ', and they move to the new name' : '' }}.</p>
        </div>
        <button type="button" class="dz-x" (click)="form = null" aria-label="Close">×</button>
      </header>

      <div class="dz-dialog-body">
        <div class="dz-fields">
          <label>Name <input class="dz-input" name="name" [(ngModel)]="form.name" maxlength="50" required placeholder="e.g. Sales Executive" /></label>
          <label>Description <span class="dz-opt">optional</span>
            <input class="dz-input" name="description" [(ngModel)]="form.description" maxlength="255" placeholder="What this person does" />
          </label>
        </div>

        <div class="dz-perms-head">
          <b>Permissions</b>
          <span class="dz-muted">{{ form.caps.size }} of {{ total }} selected</span>
        </div>
        <div class="dz-groups">
          <fieldset class="dz-group" *ngFor="let g of data?.catalog">
            <legend>
              <span>{{ g.group }} <em>{{ countIn(g) }}/{{ g.capabilities.length }}</em></span>
              <button type="button" class="dz-link" (click)="setGroup(g, countIn(g) < g.capabilities.length)">{{ countIn(g) < g.capabilities.length ? 'Select all' : 'Clear' }}</button>
            </legend>
            <label class="dz-check" *ngFor="let c of g.capabilities" [class.on]="form.caps.has(c.key)" [class.locked]="neededBy(c.key)">
              <input type="checkbox" [checked]="form.caps.has(c.key)" (change)="toggle(c.key)" [disabled]="neededBy(c.key)" />
              <span class="dz-box" aria-hidden="true"></span>
              <span class="dz-check-text">{{ c.label }}<small *ngIf="neededBy(c.key)">Needed by "{{ label(neededBy(c.key)!) }}"</small></span>
            </label>
          </fieldset>
        </div>
        <p class="dz-muted dz-note">Managing members, designations, billing and the workspace stays with Admin and is not part of a designation. Which sections someone sees is still chosen per member.</p>
        <div class="dz-alert" *ngIf="formError" role="alert">{{ formError }}</div>
      </div>

      <footer class="dz-dialog-foot">
        <button class="dz-btn dz-btn-ghost" type="button" (click)="form = null">Cancel</button>
        <button class="dz-btn dz-btn-primary" type="submit" [disabled]="busy">{{ busy ? 'Saving…' : (form.id ? 'Save changes' : 'Create designation') }}</button>
      </footer>
    </form>
  </div>
  `,
  styles: [`
    :host { display: block; }
    .dz { margin-top: 28px; display: flex; flex-direction: column; gap: 14px; }
    .dz-head { display: flex; justify-content: space-between; align-items: flex-end; gap: 12px; flex-wrap: wrap; }
    .dz-head-text { min-width: 0; flex: 1 1 320px; }
    .dz-head h3 { margin: 0 0 4px; font-size: 1.05rem; display: flex; align-items: center; gap: 8px; }
    .dz-head p { margin: 0; color: var(--text-muted); font-size: 0.86rem; line-height: 1.45; }
    .dz-num { font-size: 0.72rem; font-weight: 700; padding: 1px 8px; border-radius: 999px; background: var(--accent-soft); color: var(--accent-text); }
    .dz-muted { margin: 0; color: var(--text-muted); font-size: 0.82rem; }

    /* Buttons (the page's own .btn styles do not reach this section) */
    .dz-btn { display: inline-flex; align-items: center; justify-content: center; gap: 6px; height: 34px; padding: 0 14px; border-radius: 9px; border: 1px solid transparent;
      font: inherit; font-size: 0.84rem; font-weight: 600; cursor: pointer; white-space: nowrap; transition: background .15s, border-color .15s, box-shadow .15s, transform .15s; }
    .dz-btn:focus-visible, .dz-link:focus-visible, .dz-x:focus-visible, .dz-card-empty:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .dz-btn:disabled { opacity: .5; cursor: not-allowed; }
    .dz-btn-primary { background: var(--accent-gradient, var(--accent)); color: #fff; box-shadow: 0 4px 14px rgba(123, 108, 246, .28); }
    .dz-btn-primary:hover:not(:disabled) { transform: translateY(-1px); box-shadow: 0 6px 18px rgba(123, 108, 246, .4); }
    .dz-btn-ghost { background: var(--surface-2); border-color: var(--border); color: var(--text); }
    .dz-btn-ghost:hover:not(:disabled) { background: var(--surface-3, var(--surface-2)); border-color: var(--border-strong, var(--border)); }
    .dz-btn-danger { background: transparent; border-color: transparent; color: var(--danger-text); }
    .dz-btn-danger:hover:not(:disabled) { background: var(--danger-soft); }
    .dz-link { background: none; border: 0; padding: 0; font: inherit; font-size: 0.8rem; font-weight: 600; color: var(--accent-text, var(--accent)); cursor: pointer; }
    .dz-link:hover { text-decoration: underline; }
    .dz-alert { background: var(--danger-soft); color: var(--danger-text); border-radius: 10px; padding: 10px 12px; font-size: 0.85rem; }

    /* Cards */
    .dz-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 290px), 1fr)); gap: 14px; align-items: start; }
    .dz-card { position: relative; display: flex; flex-direction: column; gap: 10px; padding: 16px; border-radius: 14px; border: 1px solid var(--border); background: var(--surface);
      min-width: 0; box-sizing: border-box; transition: border-color .15s, box-shadow .15s; }
    .dz-card:hover { border-color: var(--border-strong, var(--border)); box-shadow: 0 6px 20px rgba(0, 0, 0, .06); }
    .dz-card-top { display: flex; align-items: center; gap: 10px; }
    .dz-avatar { flex: none; width: 36px; height: 36px; border-radius: 10px; display: grid; place-items: center; font-weight: 700; font-size: 0.95rem;
      background: var(--surface-2); color: var(--text); border: 1px solid var(--border); }
    .dz-title { display: flex; flex-direction: column; min-width: 0; flex: 1; }
    .dz-title b { font-size: 0.95rem; overflow-wrap: anywhere; }
    .dz-count { font-size: 0.76rem; color: var(--text-muted); }
    .dz-badge { flex: none; font-size: 0.7rem; font-weight: 700; padding: 3px 9px; border-radius: 999px; background: var(--surface-2); color: var(--text-muted); border: 1px solid var(--border); }
    .dz-badge-accent { background: var(--accent-soft); color: var(--accent-text, var(--accent)); border-color: var(--accent-ring, var(--border)); }
    .dz-desc { margin: 0; font-size: 0.84rem; line-height: 1.45; color: var(--text-muted); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
    .dz-chips { display: flex; flex-wrap: wrap; gap: 6px; }
    .dz-chip { display: inline-flex; align-items: center; gap: 5px; font-size: 0.74rem; font-weight: 600; padding: 3px 9px; border-radius: 999px;
      background: var(--surface-2); border: 1px solid var(--border); color: var(--text); }
    .dz-chip em { font-style: normal; color: var(--text-muted); font-weight: 600; }
    .dz-chip-full { background: var(--success-soft); border-color: rgba(34, 197, 94, .3); color: var(--success-text); }
    .dz-chip-full em { color: inherit; opacity: .8; }
    .dz-more { align-self: flex-start; }
    .dz-perm-list { list-style: none; margin: 0; padding: 10px 12px; border-radius: 10px; background: var(--surface-2); display: flex; flex-direction: column; gap: 5px; font-size: 0.8rem; }
    .dz-perm-list li { display: flex; gap: 8px; line-height: 1.35; }
    .dz-perm-list li span { color: var(--success-text); font-weight: 700; }
    .dz-card-foot { display: flex; justify-content: flex-end; gap: 6px; padding-top: 10px; margin-top: 2px; border-top: 1px solid var(--border); }
    .dz-card-empty { align-items: center; justify-content: center; text-align: center; min-height: 150px; border-style: dashed; background: transparent; cursor: pointer; color: var(--text); font: inherit; }
    .dz-card-empty > span:first-child { font-size: 1.6rem; color: var(--accent-text, var(--accent)); }

    /* Editor */
    .dz-backdrop { position: fixed; inset: 0; z-index: 1100; background: rgba(15, 18, 30, .55); display: grid; place-items: center; padding: 16px; }
    .dz-dialog { width: min(820px, 100%); max-height: calc(100vh - 32px); display: flex; flex-direction: column; background: var(--surface); color: var(--text);
      border: 1px solid var(--border); border-radius: 16px; box-shadow: 0 24px 60px rgba(0, 0, 0, .3); box-sizing: border-box; overflow: hidden; }
    .dz-dialog-head { display: flex; align-items: flex-start; gap: 12px; padding: 18px 20px 12px; border-bottom: 1px solid var(--border); }
    .dz-dialog-head > div { flex: 1; min-width: 0; }
    .dz-dialog-head h3 { margin: 0 0 4px; font-size: 1.05rem; }
    .dz-x { flex: none; width: 32px; height: 32px; border-radius: 8px; border: 0; background: none; color: var(--text-muted); font-size: 1.4rem; line-height: 1; cursor: pointer; }
    .dz-x:hover { background: var(--surface-2); color: var(--text); }
    .dz-dialog-body { padding: 16px 20px; overflow: auto; display: flex; flex-direction: column; gap: 14px; }
    .dz-fields { display: grid; grid-template-columns: 1fr 1.4fr; gap: 12px; }
    .dz-fields label { display: flex; flex-direction: column; gap: 6px; font-size: 0.8rem; font-weight: 600; }
    .dz-opt { font-weight: 400; color: var(--text-muted); }
    .dz-input { font: inherit; font-weight: 400; font-size: 0.9rem; padding: 9px 12px; border-radius: 9px; border: 1px solid var(--border-strong, var(--border)); background: var(--surface-2); color: var(--text); outline: none; }
    .dz-input:focus { border-color: var(--accent); box-shadow: 0 0 0 3px var(--accent-soft); }
    .dz-perms-head { display: flex; justify-content: space-between; align-items: baseline; gap: 8px; }
    .dz-groups { display: grid; grid-template-columns: repeat(auto-fill, minmax(min(100%, 340px), 1fr)); gap: 10px; }
    .dz-group { margin: 0; padding: 6px 12px 10px; border: 1px solid var(--border); border-radius: 12px; background: var(--surface-2); min-width: 0; }
    .dz-group legend { display: flex; justify-content: space-between; align-items: center; gap: 8px; width: 100%; padding: 6px 0; font-size: 0.8rem; font-weight: 700; float: left; }
    .dz-group legend em { font-style: normal; font-weight: 600; color: var(--text-muted); margin-left: 4px; }
    .dz-check { clear: both; position: relative; display: flex; gap: 10px; align-items: flex-start; padding: 6px 4px; border-radius: 8px; font-size: 0.84rem; cursor: pointer; }
    .dz-check:hover { background: var(--surface-3, var(--surface)); }
    .dz-check input { position: absolute; opacity: 0; width: 18px; height: 18px; margin: 0; cursor: pointer; }
    .dz-box { flex: none; width: 18px; height: 18px; border-radius: 5px; border: 1.5px solid var(--border-strong, var(--text-muted)); background: var(--surface); margin-top: 1px;
      display: grid; place-items: center; transition: background .12s, border-color .12s; }
    .dz-check.on .dz-box { background: var(--accent); border-color: var(--accent); }
    .dz-check.on .dz-box::after { content: ''; width: 5px; height: 9px; border: solid #fff; border-width: 0 2px 2px 0; transform: rotate(45deg) translate(-1px, -1px); }
    .dz-check input:focus-visible + .dz-box { outline: 2px solid var(--accent); outline-offset: 2px; }
    .dz-check.locked { cursor: default; opacity: .85; }
    .dz-check-text { display: flex; flex-direction: column; line-height: 1.35; }
    .dz-check-text small { color: var(--text-muted); font-size: 0.74rem; }
    .dz-check.on .dz-check-text { font-weight: 600; }
    .dz-note { font-size: 0.78rem; }
    .dz-dialog-foot { display: flex; justify-content: flex-end; gap: 8px; padding: 12px 20px; border-top: 1px solid var(--border); background: var(--surface-2); }

    @media (max-width: 560px) {
      .dz-fields { grid-template-columns: 1fr; }
      .dz-head .dz-btn { width: 100%; }
      .dz-dialog-foot .dz-btn { flex: 1; }
    }
  `]
})
export class DesignationsComponent implements OnInit {
  @Input() canManage = false;
  /** A designation was created, renamed, changed or deleted: the member list reloads. */
  @Output() changed = new EventEmitter<void>();
  @Output() toast = new EventEmitter<string>();

  private base = `${apiRoot()}/api/v1/workspace/roles`;
  data: any = null;
  error = '';
  busy = false;
  form: { id: number | null; original: string; name: string; description: string; caps: Set<string>; members: number } | null = null;
  /** Cards whose full permission list is shown. */
  open = new Set<number>();
  formError = '';

  constructor(private http: HttpClient) {}

  ngOnInit(): void { this.load(); }

  load(): void {
    this.http.get<any>(this.base).subscribe({
      next: r => { this.data = r; this.error = ''; },
      error: e => { this.error = this.err(e); }
    });
  }

  /** How many permissions a designation can have. */
  get total(): number { return (this.data?.catalog || []).reduce((n: number, g: any) => n + g.capabilities.length, 0); }
  initial(name: string): string { return (String(name || '?').trim()[0] || '?').toUpperCase(); }
  toggleOpen(id: number): void { if (this.open.has(id)) this.open.delete(id); else this.open.add(id); }
  /** Per area: how many of its permissions the designation has (areas with none are left out). */
  groupsOf(r: any): { group: string; on: number; of: number; labels: string[] }[] {
    return (this.data?.catalog || []).map((g: any) => {
      const on = g.capabilities.filter((c: any) => r.capabilities.includes(c.key));
      return { group: g.group, on: on.length, of: g.capabilities.length, labels: on.map((c: any) => c.label) };
    }).filter((g: any) => g.on > 0);
  }
  countIn(g: any): number { return this.form ? g.capabilities.filter((c: any) => this.form!.caps.has(c.key)).length : 0; }
  /** "Select all" ticks the whole area (and what it needs); "Clear" unticks what nothing else still needs. */
  setGroup(g: any, on: boolean): void {
    if (!this.form) return;
    if (on) { for (const c of g.capabilities) if (!this.form.caps.has(c.key)) this.toggle(c.key); return; }
    for (const c of [...g.capabilities].reverse()) this.form.caps.delete(c.key);
    for (const k of [...this.form.caps]) { const req = this.requires(k); if (req) this.form.caps.add(req); }
  }
  private requires(key: string): string | null {
    for (const g of this.data?.catalog || []) for (const c of g.capabilities) if (c.key === key) return c.requires || null;
    return null;
  }

  label(key: string): string {
    for (const g of this.data?.catalog || []) for (const c of g.capabilities) if (c.key === key) return c.label;
    return key;
  }
  /** "Leads: see, add and edit · Mail Center: write, send" — a short summary for the card. */
  summary(caps: string[]): string {
    if (!caps.length) return 'No permissions yet.';
    const parts: string[] = [];
    for (const g of this.data?.catalog || []) {
      const on = g.capabilities.filter((c: any) => caps.includes(c.key)).map((c: any) => c.label.charAt(0).toLowerCase() + c.label.slice(1));
      if (on.length) parts.push(`${g.group}: ${on.join(', ')}`);
    }
    return parts.join(' · ');
  }

  /** A permission another ticked permission needs (it stays ticked while that one is). */
  neededBy(key: string): string | null {
    if (!this.form) return null;
    for (const g of this.data?.catalog || []) for (const c of g.capabilities) if (c.requires === key && this.form.caps.has(c.key)) return c.key;
    return null;
  }

  toggle(key: string): void {
    if (!this.form) return;
    if (this.form.caps.has(key)) { this.form.caps.delete(key); return; }
    // Ticking a permission ticks what it needs (as the server does).
    let k: string | null = key;
    while (k && !this.form.caps.has(k)) {
      this.form.caps.add(k);
      k = (this.data?.catalog || []).flatMap((g: any) => g.capabilities).find((c: any) => c.key === k)?.requires || null;
    }
  }

  startNew(): void { this.formError = ''; this.form = { id: null, original: '', name: '', description: '', caps: new Set(), members: 0 }; }
  edit(r: any): void { this.formError = ''; this.form = { id: r.id, original: r.name, name: r.name, description: r.description || '', caps: new Set(r.capabilities), members: r.members }; }

  save(): void {
    const f = this.form;
    if (!f) return;
    if (!f.name.trim()) { this.formError = 'Enter a name for the designation.'; return; }
    const body = { name: f.name.trim(), description: f.description.trim(), capabilities: [...f.caps] };
    this.busy = true;
    this.formError = '';
    const req = f.id ? this.http.patch<any>(`${this.base}/${f.id}`, body) : this.http.post<any>(this.base, body);
    req.subscribe({
      next: () => {
        this.busy = false;
        this.form = null;
        this.toast.emit(f.id ? `${body.name} was saved.` : `${body.name} was created.`);
        this.load();
        this.changed.emit();
      },
      error: e => { this.busy = false; this.formError = this.err(e); }
    });
  }

  remove(r: any): void {
    if (!confirm(`Delete the designation ${r.name}? This cannot be undone.`)) return;
    this.busy = true;
    this.http.delete<any>(`${this.base}/${r.id}`).subscribe({
      next: () => { this.busy = false; this.toast.emit(`${r.name} was deleted.`); this.load(); this.changed.emit(); },
      error: e => { this.busy = false; this.toast.emit(this.err(e)); }
    });
  }

  private err(e: any): string { return e?.error?.error || e?.message || 'Something went wrong.'; }
}
