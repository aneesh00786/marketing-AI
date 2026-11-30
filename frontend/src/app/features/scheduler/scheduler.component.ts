import { Component, ElementRef, EventEmitter, HostListener, Input, OnDestroy, OnInit, Output, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpClient } from '@angular/common/http';
import { apiRoot } from '../../core/api-base';

type View = 'month' | 'week' | 'day' | 'agenda';
interface Ev {
  /** A Scheduler event (number) or a lead follow-up ("followup-12", source 'lead_followup'). */
  id: number | string; source?: 'scheduler' | 'lead_followup'; followupId?: number; followupType?: string; durationMinutes?: number | null;
  title: string; type: string; start: string; end: string; allDay: boolean; status: string;
  location: string | null; description: string | null; leadId: number | null; leadName: string | null;
  contactName: string | null; contactEmail: string | null; contactPhone: string | null;
  assignedUserId: number | null; assigneeName: string | null; reminderMinutes: number | null; canEdit: boolean; timezone: string | null;
}
interface Placed { ev: Ev; top: number; height: number; left: number; width: number; }

const TYPES = [
  { key: 'demo', label: 'Demo' }, { key: 'appointment', label: 'Appointment' }, { key: 'meeting', label: 'Meeting' },
  { key: 'call', label: 'Call' }, { key: 'task', label: 'Task' }, { key: 'other', label: 'Other' }
];
const HOUR_PX = 48;
const SNAP_MIN = 15;
const DAY_MS = 864e5;

/**
 * Scheduler: the workspace calendar of demos, appointments, meetings, calls and tasks, in month, week, day and agenda
 * views. Everything is shown in the viewer's own time zone; the server stores UTC. Members see their own events;
 * Owners/Admins see everyone's and can filter by person. Click an empty day or slot to add an event; drag an event to
 * move it (week and day views: drag its bottom edge to change its length; month view: drag it to another day).
 */
@Component({
  selector: 'app-scheduler',
  standalone: true,
  imports: [CommonModule, FormsModule],
  template: `
  <section class="sc" aria-labelledby="sc-title">
    <header class="sc-top">
      <div class="sc-title">
        <h2 id="sc-title">Scheduler</h2>
        <p>Demos, appointments, meetings, calls and tasks, in your time zone ({{ zone }}).</p>
      </div>
      <button type="button" class="sc-btn sc-btn-primary" (click)="newEvent()"><span aria-hidden="true">+</span> New event</button>
    </header>

    <div class="sc-bar">
      <div class="sc-nav">
        <button type="button" class="sc-btn sc-btn-ghost" (click)="today()">Today</button>
        <button type="button" class="sc-icon" (click)="step(-1)" aria-label="Previous">‹</button>
        <button type="button" class="sc-icon" (click)="step(1)" aria-label="Next">›</button>
        <h3 class="sc-range" aria-live="polite">{{ rangeLabel }}</h3>
      </div>
      <div class="sc-tools">
        <select *ngIf="canSeeAll" class="sc-select" [(ngModel)]="who" (ngModelChange)="load()" aria-label="Whose events">
          <option value="">Everyone</option>
          <option value="me">Mine</option>
          <option *ngFor="let t of team" [value]="t.id">{{ t.name }}</option>
        </select>
        <div class="sc-seg" role="tablist" aria-label="Calendar view">
          <button *ngFor="let v of views" type="button" role="tab" [class.on]="view === v.key" [attr.aria-selected]="view === v.key" (click)="setView(v.key)">{{ v.label }}</button>
        </div>
      </div>
    </div>

    <div class="sc-legend" aria-label="Event types (click to show or hide)">
      <button *ngFor="let t of types" type="button" class="sc-leg" [attr.data-type]="t.key" [class.off]="hidden.has(t.key)" (click)="toggleType(t.key)" [attr.aria-pressed]="!hidden.has(t.key)">
        <span class="sc-dot" aria-hidden="true"></span>{{ t.label }}
      </button>
    </div>

    <div class="sc-alert" *ngIf="error" role="alert">{{ error }} <button type="button" class="sc-link" (click)="load()">Try again</button></div>
    <div class="sc-warn" *ngIf="conflictNote" role="status">{{ conflictNote }} <button type="button" class="sc-link" (click)="conflictNote = ''">Dismiss</button></div>

    <!-- Month -->
    <div class="sc-month" *ngIf="view === 'month'">
      <div class="sc-wd" *ngFor="let d of weekdayNames">{{ d }}</div>
      <div *ngFor="let day of monthDays; trackBy: trackDay" class="sc-cell" [class.out]="day.getMonth() !== anchor.getMonth()" [class.today]="isToday(day)"
           (click)="newEvent(day)" (dragover)="$event.preventDefault()" (drop)="dropOnDay($event, day)" [title]="'Click to add an event on ' + (day | date:'EEE, MMM d')">
        <div class="sc-cell-top">
          <span class="sc-num">{{ day.getDate() }}</span>
          <button type="button" class="sc-add" (click)="newEvent(day); $event.stopPropagation()" [attr.aria-label]="'Add an event on ' + (day | date:'EEEE, MMM d')">+</button>
        </div>
        <button *ngFor="let e of eventsOn(day) | slice:0:3" type="button" class="sc-pill" [attr.data-type]="e.type" [class.done]="e.status !== 'scheduled'"
                [draggable]="e.canEdit" (dragstart)="dragId = e.id" (click)="open(e); $event.stopPropagation()" [title]="tooltip(e)">
          <span class="sc-pill-time" *ngIf="!e.allDay">{{ fmtTime(e.start) }}</span>{{ e.title }}
        </button>
        <button *ngIf="eventsOn(day).length > 3" type="button" class="sc-more" (click)="goDay(day); $event.stopPropagation()">+{{ eventsOn(day).length - 3 }} more</button>
      </div>
    </div>

    <!-- Week / Day -->
    <div class="sc-grid-wrap" *ngIf="view === 'week' || view === 'day'">
      <div class="sc-grid-head" [style.grid-template-columns]="cols">
        <div></div>
        <button *ngFor="let d of gridDays; trackBy: trackDay" type="button" class="sc-day-head" [class.today]="isToday(d)" (click)="goDay(d)">
          <span>{{ d | date:'EEE' }}</span><b>{{ d.getDate() }}</b>
        </button>
      </div>
      <div class="sc-allday" [style.grid-template-columns]="cols">
        <div class="sc-allday-label">All day</div>
        <div *ngFor="let d of gridDays; trackBy: trackDay" class="sc-allday-cell" (click)="newEvent(d, true)" title="Click to add an all-day event">
          <button *ngFor="let e of allDayOn(d)" type="button" class="sc-pill" [attr.data-type]="e.type" (click)="open(e); $event.stopPropagation()" [title]="tooltip(e)">{{ e.title }}</button>
        </div>
      </div>
      <div class="sc-scroll" #scroll>
        <div class="sc-grid" [style.grid-template-columns]="cols" [style.height.px]="24 * hourPx">
          <div class="sc-hours">
            <div *ngFor="let h of hours" class="sc-hour" [style.height.px]="hourPx"><span>{{ hourLabel(h) }}</span></div>
          </div>
          <div *ngFor="let d of gridDays; let i = index; trackBy: trackDay" class="sc-col" [class.today]="isToday(d)" (click)="slotClick($event, d)" [attr.data-col]="i"
               (pointermove)="hoverSlot($event, i)" (pointerleave)="hover = null">
            <div class="sc-ghost" *ngIf="hover?.col === i && !drag" [style.top.px]="hover!.mins / 60 * hourPx" [style.height.px]="hourPx / 2" aria-hidden="true">+ {{ hover!.label }}</div>
            <div *ngFor="let h of hours" class="sc-line" [style.top.px]="h * hourPx"></div>
            <div class="sc-now" *ngIf="isToday(d)" [style.top.px]="nowTop"><span></span></div>
            <div *ngFor="let p of placedOn(d)" class="sc-ev" [attr.data-type]="p.ev.type" [class.done]="p.ev.status !== 'scheduled'" [class.dragging]="drag?.ev?.id === p.ev.id"
                 [style.top.px]="p.top + (drag?.ev?.id === p.ev.id ? drag!.dy : 0)" [style.height.px]="Math.max(18, p.height + (drag?.ev?.id === p.ev.id ? drag!.dh : 0))"
                 [style.left]="'calc(' + p.left * 100 + '% + 2px)'" [style.width]="'calc(' + p.width * 100 + '% - 4px)'"
                 [style.transform]="drag?.ev?.id === p.ev.id ? 'translateX(' + drag!.dx + 'px)' : null"
                 (pointerdown)="startDrag($event, p.ev, 'move')" (click)="$event.stopPropagation()" [title]="tooltip(p.ev)" tabindex="0" (keydown.enter)="open(p.ev)">
              <b>{{ p.ev.title }}</b>
              <span>{{ fmtTime(p.ev.start) }} – {{ fmtTime(p.ev.end) }}<em class="sc-lead-tag" *ngIf="p.ev.source === 'lead_followup'">Lead</em></span>
              <span *ngIf="p.ev.contactName || p.ev.leadName" class="sc-ev-who">{{ p.ev.leadName || p.ev.contactName }}</span>
              <i *ngIf="p.ev.canEdit" class="sc-resize" (pointerdown)="startDrag($event, p.ev, 'resize')" aria-hidden="true"></i>
            </div>
          </div>
        </div>
      </div>
    </div>

    <!-- Agenda -->
    <div class="sc-agenda" *ngIf="view === 'agenda'">
      <p class="sc-empty" *ngIf="!agenda.length && !loading">Nothing scheduled in the next 30 days. <button type="button" class="sc-link" (click)="newEvent()">Add an event</button></p>
      <section *ngFor="let g of agenda" class="sc-ag-day">
        <h4 [class.today]="isToday(g.day)">{{ g.day | date:'EEEE, MMM d' }}
          <button type="button" class="sc-add on" (click)="newEvent(g.day)" [attr.aria-label]="'Add an event on ' + (g.day | date:'EEEE, MMM d')">+</button></h4>
        <button *ngFor="let e of g.events" type="button" class="sc-ag-row" [attr.data-type]="e.type" (click)="open(e)">
          <span class="sc-ag-time">{{ e.allDay ? 'All day' : fmtTime(e.start) + ' – ' + fmtTime(e.end) }}</span>
          <span class="sc-dot" aria-hidden="true"></span>
          <span class="sc-ag-main"><b>{{ e.title }}</b><small><em class="sc-lead-tag" *ngIf="e.source === 'lead_followup'">Lead follow-up</em> {{ typeLabel(e.type) }}{{ e.leadName || e.contactName ? ' · ' + (e.leadName || e.contactName) : '' }}{{ e.assigneeName && canSeeAll ? ' · ' + e.assigneeName : '' }}</small></span>
          <span class="sc-status" *ngIf="e.status !== 'scheduled'">{{ statusLabel(e.status) }}</span>
        </button>
      </section>
    </div>
    <p class="sc-muted" *ngIf="loading">Loading…</p>
  </section>

  <!-- Event dialog -->
  <div class="sc-backdrop" *ngIf="form" (click)="form = null">
    <form class="sc-dialog" role="dialog" aria-modal="true" aria-labelledby="sc-form-title" (click)="$event.stopPropagation()" (ngSubmit)="save()">
      <header class="sc-dialog-head">
        <h3 id="sc-form-title">{{ form.id ? (form.readOnly ? form.title : 'Edit event') : 'New event' }}</h3>
        <button type="button" class="sc-icon" (click)="form = null" aria-label="Close">×</button>
      </header>
      <fieldset class="sc-dialog-body" [disabled]="form.readOnly">
        <div class="sc-followup" *ngIf="form.followupId">
          <span><b>Lead follow-up</b> · {{ followupLabel(form.followupType) }} with {{ form.leadName }}{{ form.status !== 'scheduled' ? ' · ' + statusLabel(form.status) : '' }}</span>
          <button type="button" class="sc-link" (click)="openLead.emit(form.leadId); form = null">Open lead →</button>
        </div>
        <div class="sc-types" role="radiogroup" aria-label="Type" *ngIf="!form.followupId">
          <button *ngFor="let t of types" type="button" role="radio" class="sc-type" [attr.data-type]="t.key" [class.on]="form.type === t.key" [attr.aria-checked]="form.type === t.key" (click)="form.type = t.key">
            <span class="sc-dot" aria-hidden="true"></span>{{ t.label }}
          </button>
        </div>
        <label class="sc-field wide">Title <input class="sc-input" name="title" [(ngModel)]="form.title" maxlength="200" required placeholder="e.g. Product demo with Acme" /></label>
        <div class="sc-row">
          <label class="sc-field">Date <input class="sc-input" type="date" name="date" [(ngModel)]="form.date" required /></label>
          <label class="sc-field" *ngIf="!form.allDay">Starts <input class="sc-input" type="time" name="startTime" [(ngModel)]="form.startTime" step="900" required /></label>
          <label class="sc-field" *ngIf="!form.allDay">Ends <input class="sc-input" type="time" name="endTime" [(ngModel)]="form.endTime" step="900" required /></label>
          <label class="sc-check" *ngIf="!form.followupId"><input type="checkbox" name="allDay" [(ngModel)]="form.allDay" /> All day</label>
        </div>
        <ng-container *ngIf="!form.followupId">
        <div class="sc-row">
          <label class="sc-field" *ngIf="canSeeAll">For
            <select class="sc-input" name="assignee" [(ngModel)]="form.assignedUserId">
              <option *ngFor="let t of team" [ngValue]="t.id">{{ t.name }}</option>
            </select>
          </label>
          <label class="sc-field">Reminder
            <select class="sc-input" name="reminder" [(ngModel)]="form.reminderMinutes">
              <option [ngValue]="null">None</option><option [ngValue]="10">10 minutes before</option><option [ngValue]="30">30 minutes before</option>
              <option [ngValue]="60">1 hour before</option><option [ngValue]="1440">1 day before</option>
            </select>
          </label>
          <label class="sc-field" *ngIf="form.id">Status
            <select class="sc-input" name="status" [(ngModel)]="form.status">
              <option value="scheduled">Scheduled</option><option value="completed">Completed</option><option value="no_show">No-show</option><option value="cancelled">Cancelled</option>
            </select>
          </label>
        </div>
        <label class="sc-field wide">Lead <span class="sc-opt">optional</span>
          <input class="sc-input" name="leadSearch" [(ngModel)]="leadText" (ngModelChange)="searchLeads()" [attr.list]="'sc-leads'" placeholder="Search your leads…" autocomplete="off" />
          <datalist id="sc-leads"><option *ngFor="let l of leadOptions" [value]="leadLabel(l)"></option></datalist>
        </label>
        <div class="sc-row">
          <label class="sc-field">Contact name <input class="sc-input" name="contactName" [(ngModel)]="form.contactName" maxlength="255" /></label>
          <label class="sc-field">Email <input class="sc-input" type="email" name="contactEmail" [(ngModel)]="form.contactEmail" maxlength="255" /></label>
          <label class="sc-field">Phone <input class="sc-input" name="contactPhone" [(ngModel)]="form.contactPhone" maxlength="50" /></label>
        </div>
        <label class="sc-field wide">Location or meeting link <input class="sc-input" name="location" [(ngModel)]="form.location" maxlength="500" placeholder="Office, address, or https://meet…" /></label>
        </ng-container>
        <label class="sc-field wide">Notes <textarea class="sc-input" name="description" rows="3" [(ngModel)]="form.description" maxlength="5000"></textarea></label>
        <a *ngIf="form.readOnly && isLink(form.location)" class="sc-link" [href]="form.location" target="_blank" rel="noopener noreferrer">Open meeting link ↗</a>
        <p class="sc-muted" *ngIf="form.readOnly">Only its creator, the person it is for, or an Admin can change this event.</p>
        <div class="sc-alert" *ngIf="formError" role="alert">{{ formError }}</div>
      </fieldset>
      <footer class="sc-dialog-foot">
        <button *ngIf="form.id && !form.readOnly && !form.followupId" type="button" class="sc-btn sc-btn-danger" (click)="remove()" [disabled]="busy">Delete</button>
        <ng-container *ngIf="form.followupId && !form.readOnly && form.status === 'scheduled'">
          <button type="button" class="sc-btn sc-btn-danger" (click)="followupAction('cancel')" [disabled]="busy">Cancel follow-up</button>
          <button type="button" class="sc-btn sc-btn-ghost" (click)="followupAction('complete')" [disabled]="busy">Mark done</button>
        </ng-container>
        <span class="sc-grow"></span>
        <button type="button" class="sc-btn sc-btn-ghost" (click)="form = null">{{ form.readOnly ? 'Close' : 'Cancel' }}</button>
        <button *ngIf="!form.readOnly" type="submit" class="sc-btn sc-btn-primary" [disabled]="busy">{{ busy ? 'Saving…' : (form.id ? 'Save' : 'Create event') }}</button>
      </footer>
    </form>
  </div>
  `,
  styleUrls: ['./scheduler.component.css']
})
export class SchedulerComponent implements OnInit, OnDestroy {
  /** An event to open (from a notification). */
  @Input() set openEventId(id: number | null) { if (id) this.openById(id); }
  @Output() toast = new EventEmitter<string>();
  /** "Open lead" on a lead follow-up. */
  @Output() openLead = new EventEmitter<number>();
  @ViewChild('scroll') scrollEl?: ElementRef<HTMLDivElement>;

  readonly Math = Math;
  readonly types = TYPES;
  readonly views: { key: View; label: string }[] = [{ key: 'month', label: 'Month' }, { key: 'week', label: 'Week' }, { key: 'day', label: 'Day' }, { key: 'agenda', label: 'Agenda' }];
  readonly hours = Array.from({ length: 24 }, (_, i) => i);
  readonly hourPx = HOUR_PX;
  readonly weekdayNames = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
  readonly zone = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch { return 'UTC'; } })();
  private base = `${apiRoot()}/api/v1/scheduler`;

  view: View = 'week';
  anchor = startOfDay(new Date());
  events: Ev[] = [];
  hidden = new Set<string>();
  who = '';
  team: { id: number; name: string }[] = [];
  canSeeAll = false;
  meId: number | null = null;
  loading = false;
  error = '';
  conflictNote = '';
  nowTop = 0;
  private nowTimer: any = null;
  private seq = 0;

  form: any = null;
  formError = '';
  busy = false;
  leadText = '';
  leadOptions: any[] = [];
  private leadTimer: any = null;
  dragId: number | string | null = null;
  drag: { ev: Ev; mode: 'move' | 'resize'; x0: number; y0: number; dx: number; dy: number; dh: number; colW: number; moved: boolean } | null = null;

  constructor(private http: HttpClient) {}

  ngOnInit(): void {
    try { const v = localStorage.getItem('mt_scheduler_view') as View; if (this.views.some(x => x.key === v)) this.view = v; } catch { /* storage unavailable */ }
    this.http.get<any>(`${this.base}/team`).subscribe({ next: r => { this.team = r.team || []; this.canSeeAll = !!r.canSeeAll; this.meId = r.me ?? null; }, error: () => {} });
    this.tickNow();
    this.nowTimer = setInterval(() => this.tickNow(), 60000);
    this.load();
  }
  ngOnDestroy(): void { if (this.nowTimer) clearInterval(this.nowTimer); if (this.leadTimer) clearTimeout(this.leadTimer); }

  // ---------------------------------------------------------------- range and loading
  get rangeStart(): Date {
    if (this.view === 'month') return startOfWeek(new Date(this.anchor.getFullYear(), this.anchor.getMonth(), 1));
    if (this.view === 'week') return startOfWeek(this.anchor);
    return startOfDay(this.anchor);
  }
  get rangeEnd(): Date {
    if (this.view === 'month') return addDays(this.rangeStart, 42);
    if (this.view === 'week') return addDays(this.rangeStart, 7);
    if (this.view === 'agenda') return addDays(this.rangeStart, 30);
    return addDays(this.rangeStart, 1);
  }
  get rangeLabel(): string {
    const f = (d: Date, o: Intl.DateTimeFormatOptions) => d.toLocaleDateString(undefined, o);
    if (this.view === 'month') return f(this.anchor, { month: 'long', year: 'numeric' });
    if (this.view === 'day') return f(this.anchor, { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
    const s = this.rangeStart, e = addDays(this.rangeEnd, -1);
    return `${f(s, { month: 'short', day: 'numeric' })} – ${f(e, { month: s.getMonth() === e.getMonth() ? undefined : 'short', day: 'numeric', year: 'numeric' })}`;
  }

  load(): void {
    const mine = ++this.seq;
    this.loading = true;
    this.error = '';
    const params: any = { from: this.rangeStart.toISOString(), to: this.rangeEnd.toISOString() };
    if (this.who) params.assignee = this.who;
    this.http.get<any>(`${this.base}/events`, { params }).subscribe({
      next: r => { if (mine !== this.seq) return; this.loading = false; this.events = r.events || []; setTimeout(() => this.scrollToMorning()); },
      error: e => { if (mine !== this.seq) return; this.loading = false; this.events = []; this.error = err(e); }
    });
  }

  setView(v: View): void {
    this.view = v;
    try { localStorage.setItem('mt_scheduler_view', v); } catch { /* storage unavailable */ }
    this.load();
  }
  today(): void { this.anchor = startOfDay(new Date()); this.load(); }
  step(n: number): void {
    const a = this.anchor;
    this.anchor = this.view === 'month' ? new Date(a.getFullYear(), a.getMonth() + n, 1)
      : addDays(a, n * (this.view === 'week' ? 7 : this.view === 'agenda' ? 30 : 1));
    this.load();
  }
  goDay(d: Date): void { this.anchor = startOfDay(d); this.setView('day'); }
  toggleType(t: string): void { if (this.hidden.has(t)) this.hidden.delete(t); else this.hidden.add(t); }

  private tickNow(): void { const n = new Date(); this.nowTop = (n.getHours() + n.getMinutes() / 60) * HOUR_PX; }
  private scrollToMorning(): void {
    const el = this.scrollEl?.nativeElement;
    if (el && !el.dataset['scrolled']) { el.scrollTop = 7.5 * HOUR_PX; el.dataset['scrolled'] = '1'; }
  }

  // ---------------------------------------------------------------- layout
  get visible(): Ev[] { return this.events.filter(e => !this.hidden.has(e.type)); }
  get monthDays(): Date[] { return Array.from({ length: 42 }, (_, i) => addDays(this.rangeStart, i)); }
  get gridDays(): Date[] { return this.view === 'day' ? [startOfDay(this.anchor)] : Array.from({ length: 7 }, (_, i) => addDays(this.rangeStart, i)); }
  get cols(): string { return `56px repeat(${this.gridDays.length}, minmax(0, 1fr))`; }
  trackDay = (_: number, d: Date) => d.getTime();
  isToday(d: Date): boolean { return sameDay(d, new Date()); }

  /** Events touching a day (month view and all-day row): all-day first, then by start. */
  eventsOn(day: Date): Ev[] {
    const s = startOfDay(day).getTime(), e = s + DAY_MS;
    return this.visible.filter(x => Date.parse(x.start) < e && Date.parse(x.end) > s)
      .sort((a, b) => Number(b.allDay) - Number(a.allDay) || Date.parse(a.start) - Date.parse(b.start));
  }
  allDayOn(day: Date): Ev[] { return this.eventsOn(day).filter(e => e.allDay || Date.parse(e.end) - Date.parse(e.start) >= DAY_MS); }

  /** Timed events of a day, placed in side-by-side columns where they overlap. */
  placedOn(day: Date): Placed[] {
    const s = startOfDay(day).getTime(), e = s + DAY_MS;
    const evs = this.visible.filter(x => !x.allDay && Date.parse(x.end) - Date.parse(x.start) < DAY_MS && Date.parse(x.start) < e && Date.parse(x.end) > s)
      .sort((a, b) => Date.parse(a.start) - Date.parse(b.start) || Date.parse(b.end) - Date.parse(a.end));
    const out: Placed[] = [];
    let group: { ev: Ev; col: number }[] = [];
    let groupEnd = 0;
    const flush = () => {
      const n = Math.max(1, ...group.map(g => g.col + 1));
      for (const g of group) {
        const st = Math.max(Date.parse(g.ev.start), s), en = Math.min(Date.parse(g.ev.end), e);
        out.push({ ev: g.ev, top: ((st - s) / 36e5) * HOUR_PX, height: ((en - st) / 36e5) * HOUR_PX, left: g.col / n, width: 1 / n });
      }
      group = [];
    };
    for (const ev of evs) {
      const st = Date.parse(ev.start);
      if (group.length && st >= groupEnd) flush();
      const used = new Set(group.filter(g => Date.parse(g.ev.end) > st).map(g => g.col));
      let col = 0; while (used.has(col)) col++;
      group.push({ ev, col });
      groupEnd = Math.max(groupEnd, Date.parse(ev.end));
    }
    if (group.length) flush();
    return out;
  }

  get agenda(): { day: Date; events: Ev[] }[] {
    const out: { day: Date; events: Ev[] }[] = [];
    for (let i = 0; i < 30; i++) {
      const d = addDays(this.rangeStart, i);
      const evs = this.eventsOn(d).filter(e => sameDay(new Date(e.start), d) || (i === 0 && Date.parse(e.start) < d.getTime()));
      if (evs.length) out.push({ day: d, events: evs });
    }
    return out;
  }

  // ---------------------------------------------------------------- labels
  fmtTime(iso: string): string { return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }); }
  hourLabel(h: number): string { return h === 0 ? '' : new Date(2000, 0, 1, h).toLocaleTimeString(undefined, { hour: 'numeric' }); }
  typeLabel(t: string): string { return TYPES.find(x => x.key === t)?.label || t; }
  followupLabel(t: string): string { return ({ call: 'Call', meeting: 'Meeting', demo: 'Demo', appointment: 'Appointment', email: 'Email', whatsapp: 'WhatsApp', sms: 'SMS', general: 'Follow-up' } as any)[t] || 'Follow-up'; }
  private followupUrl(f: { leadId: number | null; followupId?: number }): string { return `${apiRoot()}/api/v1/leads/${f.leadId}/followups/${f.followupId}`; }
  statusLabel(s: string): string { return ({ completed: 'Completed', cancelled: 'Cancelled', no_show: 'No-show' } as any)[s] || s; }
  tooltip(e: Ev): string { return `${this.typeLabel(e.type)}: ${e.title}${e.allDay ? ' (all day)' : `, ${this.fmtTime(e.start)} – ${this.fmtTime(e.end)}`}${e.leadName || e.contactName ? ` with ${e.leadName || e.contactName}` : ''}`; }
  isLink(v: string | null): boolean { return !!v && /^https:\/\//i.test(v); }
  leadLabel(l: any): string { return `${l.name}${l.companyName ? ' · ' + l.companyName : ''} (#${l.id})`; }

  // ---------------------------------------------------------------- creating and editing
  /** The time slot under the pointer in the week/day grid (shown as "+ 10:30"). */
  hover: { col: number; mins: number; label: string } | null = null;

  /** A new event. With no time given: today starts at the next whole hour, other days at 9:00. */
  newEvent(day: Date | null = null, allDay = false, hour?: number, minute = 0): void {
    const d = day ? startOfDay(day) : startOfDay(this.view === 'month' || this.view === 'agenda' ? new Date() : this.anchor);
    if (hour === undefined) {
      const now = new Date();
      hour = this.isToday(d) && now.getHours() >= 8 ? Math.min(23, now.getHours() + 1) : 9;
    }
    const start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hour, minute);
    this.openForm({ id: null, type: 'demo', title: '', start: start.toISOString(), end: new Date(start.getTime() + 3600e3).toISOString(), allDay,
      status: 'scheduled', assignedUserId: null, reminderMinutes: 30, canEdit: true } as any);
  }

  private slotAt(ev: MouseEvent): number {
    const rect = (ev.currentTarget as HTMLElement).getBoundingClientRect();
    return Math.max(0, Math.min(23 * 60 + 30, Math.floor(((ev.clientY - rect.top) / HOUR_PX) * 60 / 30) * 30));
  }

  /** A click on an empty slot of the week or day grid: a new event at that half hour. */
  slotClick(ev: MouseEvent, day: Date): void {
    if (this.drag) return;
    const mins = this.slotAt(ev);
    this.hover = null;
    this.newEvent(day, false, Math.floor(mins / 60), mins % 60);
  }

  hoverSlot(ev: PointerEvent, col: number): void {
    if (this.drag || ev.pointerType === 'touch') { this.hover = null; return; }
    const mins = this.slotAt(ev);
    if (this.hover?.col === col && this.hover.mins === mins) return;
    const t = new Date(); t.setHours(Math.floor(mins / 60), mins % 60, 0, 0);
    this.hover = { col, mins, label: this.fmtTime(t.toISOString()) };
  }

  open(e: Ev): void { this.openForm(e); }
  private openById(id: number): void {
    this.http.get<any>(`${this.base}/events/${id}`).subscribe({
      next: r => { this.anchor = startOfDay(new Date(r.event.start)); this.load(); this.openForm(r.event); },
      error: e => this.toast.emit(err(e))
    });
  }

  private openForm(e: Ev): void {
    const s = new Date(e.start), en = new Date(e.end);
    this.formError = '';
    this.leadText = e.leadId ? `${e.leadName || 'Lead'} (#${e.leadId})` : '';
    this.leadOptions = [];
    this.form = {
      id: e.id, readOnly: !!e.id && !e.canEdit, type: e.type || 'demo', title: e.title || '', date: ymd(s), startTime: hm(s), endTime: hm(en), allDay: !!e.allDay,
      assignedUserId: e.assignedUserId ?? this.myId(), reminderMinutes: e.reminderMinutes ?? null, status: e.status || 'scheduled',
      leadId: e.leadId ?? null, contactName: e.contactName || '', contactEmail: e.contactEmail || '', contactPhone: e.contactPhone || '',
      location: e.location || '', description: e.description || '',
      followupId: e.followupId ?? null, followupType: e.followupType ?? null, leadName: e.leadName || null
    };
  }
  private myId(): number | null { return this.meId; }

  searchLeads(): void {
    const m = /\(#(\d+)\)\s*$/.exec(this.leadText);
    if (m) { this.form.leadId = Number(m[1]); const l = this.leadOptions.find(x => x.id === this.form.leadId); if (l && !this.form.contactName) { this.form.contactName = l.name; this.form.contactEmail = this.form.contactEmail || l.email || ''; this.form.contactPhone = this.form.contactPhone || l.phone || ''; } return; }
    this.form.leadId = null;
    if (this.leadTimer) clearTimeout(this.leadTimer);
    const q = this.leadText.trim();
    if (q.length < 2) { this.leadOptions = []; return; }
    this.leadTimer = setTimeout(() => this.http.get<any>(`${apiRoot()}/api/v1/leads`, { params: { q, limit: '8' } }).subscribe({
      next: r => this.leadOptions = r.leads || [], error: () => this.leadOptions = []
    }), 250);
  }

  save(): void {
    const f = this.form;
    if (!f.title.trim()) { this.formError = 'Enter a title.'; return; }
    if (!f.date) { this.formError = 'Choose a date.'; return; }
    const [y, mo, d] = f.date.split('-').map(Number);
    let start: Date, end: Date;
    if (f.allDay) { start = new Date(y, mo - 1, d); end = new Date(y, mo - 1, d + 1); }
    else {
      const [sh, sm] = String(f.startTime).split(':').map(Number), [eh, em] = String(f.endTime).split(':').map(Number);
      start = new Date(y, mo - 1, d, sh, sm); end = new Date(y, mo - 1, d, eh, em);
      if (end <= start) { this.formError = 'The end must be after the start.'; return; }
    }
    if (f.followupId) {
      // A lead follow-up: changed through the Leads API (its title, time, length and notes).
      this.busy = true;
      this.http.patch<any>(this.followupUrl(f), { title: f.title.trim(), dueAt: start.toISOString(), durationMinutes: Math.round((end.getTime() - start.getTime()) / 60000), description: f.description.trim() || null }).subscribe({
        next: () => { this.busy = false; this.form = null; this.afterSave({}, 'Follow-up saved.'); },
        error: e => { this.busy = false; this.formError = err(e); }
      });
      return;
    }
    if (this.leadText.trim() && !f.leadId) { this.formError = 'Choose a lead from the list, or clear the field.'; return; }
    const body: any = {
      title: f.title.trim(), type: f.type, start: start.toISOString(), end: end.toISOString(), allDay: f.allDay, timezone: this.zone,
      reminderMinutes: f.reminderMinutes, leadId: f.leadId, contactName: f.contactName.trim(), contactEmail: f.contactEmail.trim(), contactPhone: f.contactPhone.trim(),
      location: f.location.trim(), description: f.description.trim()
    };
    if (this.canSeeAll && f.assignedUserId) body.assignedUserId = f.assignedUserId;
    if (f.id) body.status = f.status;
    this.busy = true;
    this.formError = '';
    const req = f.id ? this.http.patch<any>(`${this.base}/events/${f.id}`, body) : this.http.post<any>(`${this.base}/events`, body);
    req.subscribe({
      next: r => { this.busy = false; this.form = null; this.afterSave(r, f.id ? 'Event saved.' : 'Event created.'); },
      error: e => { this.busy = false; this.formError = err(e); }
    });
  }

  private afterSave(r: any, message: string): void {
    this.conflictNote = r.conflicts?.length ? `This overlaps ${r.conflicts.length === 1 ? `"${r.conflicts[0].title}"` : `${r.conflicts.length} other events`} at ${this.fmtTime(r.conflicts[0].start)}.` : '';
    this.toast.emit(message);
    this.load();
  }

  /** Mark a lead follow-up done, or cancel it (through the Leads API, as on the lead's page). */
  followupAction(action: 'complete' | 'cancel'): void {
    const f = this.form;
    if (!f?.followupId) return;
    if (action === 'cancel' && !confirm(`Cancel the follow-up "${f.title}"?`)) return;
    this.busy = true;
    this.http.patch<any>(this.followupUrl(f), { action }).subscribe({
      next: () => { this.busy = false; this.form = null; this.afterSave({}, action === 'complete' ? 'Follow-up done.' : 'Follow-up cancelled.'); },
      error: e => { this.busy = false; this.formError = err(e); }
    });
  }

  remove(): void {
    const f = this.form;
    if (!f?.id || !confirm(`Delete "${f.title}"? This cannot be undone.`)) return;
    this.busy = true;
    this.http.delete<any>(`${this.base}/events/${f.id}`).subscribe({
      next: () => { this.busy = false; this.form = null; this.toast.emit('Event deleted.'); this.load(); },
      error: e => { this.busy = false; this.formError = err(e); }
    });
  }

  // ---------------------------------------------------------------- dragging
  /** Month view: drop on another day keeps the time of day and the length. */
  dropOnDay(ev: DragEvent, day: Date): void {
    ev.preventDefault();
    const e = this.events.find(x => x.id === this.dragId);
    this.dragId = null;
    if (!e || sameDay(new Date(e.start), day)) return;
    const s = new Date(e.start), shift = startOfDay(day).getTime() - startOfDay(s).getTime();
    this.move(e, new Date(s.getTime() + shift), new Date(Date.parse(e.end) + shift));
  }

  startDrag(ev: PointerEvent, e: Ev, mode: 'move' | 'resize'): void {
    ev.stopPropagation();
    if (ev.button !== 0) return;
    if (!e.canEdit) { this.open(e); return; }
    const col = (ev.currentTarget as HTMLElement).closest('.sc-col') as HTMLElement | null;
    this.drag = { ev: e, mode, x0: ev.clientX, y0: ev.clientY, dx: 0, dy: 0, dh: 0, colW: col?.getBoundingClientRect().width || 1, moved: false };
  }

  @HostListener('document:pointermove', ['$event'])
  onPointerMove(ev: PointerEvent): void {
    const d = this.drag;
    if (!d) return;
    const snapPx = (HOUR_PX * SNAP_MIN) / 60;
    const dy = Math.round((ev.clientY - d.y0) / snapPx) * snapPx;
    const days = this.view === 'week' ? Math.round((ev.clientX - d.x0) / d.colW) : 0;
    if (Math.abs(ev.clientY - d.y0) > 3 || Math.abs(ev.clientX - d.x0) > 3) d.moved = true;
    if (d.mode === 'move') { d.dy = dy; d.dx = days * d.colW; } else { d.dh = dy; }
  }

  @HostListener('document:pointerup')
  onPointerUp(): void {
    const d = this.drag;
    if (!d) return;
    setTimeout(() => this.drag = null);
    if (!d.moved) { if (d.mode === 'move') this.open(d.ev); return; }
    const mins = (px: number) => Math.round((px / HOUR_PX) * 60);
    const s = new Date(d.ev.start), e = new Date(d.ev.end);
    if (d.mode === 'move') {
      const shift = mins(d.dy) * 60000 + Math.round(d.dx / d.colW) * DAY_MS;
      if (shift) this.move(d.ev, new Date(s.getTime() + shift), new Date(e.getTime() + shift));
    } else {
      const end = new Date(Math.max(s.getTime() + SNAP_MIN * 60000, e.getTime() + mins(d.dh) * 60000));
      if (end.getTime() !== e.getTime()) this.move(d.ev, s, end);
    }
  }

  private move(e: Ev, start: Date, end: Date): void {
    const before = { start: e.start, end: e.end };
    e.start = start.toISOString(); e.end = end.toISOString();
    const req = e.source === 'lead_followup'
      ? this.http.patch<any>(this.followupUrl(e), { dueAt: e.start, durationMinutes: Math.round((end.getTime() - start.getTime()) / 60000) })
      : this.http.patch<any>(`${this.base}/events/${e.id}`, { start: e.start, end: e.end });
    req.subscribe({
      next: r => this.afterSave(r, `Moved to ${start.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })}.`),
      error: x => { e.start = before.start; e.end = before.end; this.toast.emit(err(x)); }
    });
  }

  @HostListener('document:keydown.escape') onEscape(): void { this.form = null; this.drag = null; }
}

function startOfDay(d: Date): Date { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }
function addDays(d: Date, n: number): Date { return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n); }
/** Weeks start on Monday. */
function startOfWeek(d: Date): Date { const s = startOfDay(d); return addDays(s, -((s.getDay() + 6) % 7)); }
function sameDay(a: Date, b: Date): boolean { return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate(); }
function ymd(d: Date): string { return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
function hm(d: Date): string { return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }
const err = (e: any): string => e?.error?.error || e?.message || 'Something went wrong.';
