import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { SchedulerComponent } from './scheduler.component';

describe('SchedulerComponent', () => {
  let f: ComponentFixture<SchedulerComponent>;
  let c: SchedulerComponent;
  let http: HttpTestingController;
  const el = () => f.nativeElement as HTMLElement;
  const button = (t: string) => Array.from(el().querySelectorAll('button')).find(b => b.textContent!.trim().includes(t)) as HTMLButtonElement | undefined;
  const at = (h: number, m = 0, dayOffset = 0) => { const d = new Date(); d.setDate(d.getDate() + dayOffset); d.setHours(h, m, 0, 0); return d.toISOString(); };
  const ev = (o: any = {}) => ({ id: 1, title: 'Demo with Acme', type: 'demo', start: at(10), end: at(11), allDay: false, status: 'scheduled', location: null, description: null,
    leadId: null, leadName: null, contactName: 'Kim', contactEmail: null, contactPhone: null, assignedUserId: 5, assigneeName: 'Sam', reminderMinutes: 30, canEdit: true, timezone: null, ...o });
  const events = () => http.expectOne(r => r.method === 'GET' && r.url.endsWith('/api/v1/scheduler/events'));

  beforeEach(() => {
    try { localStorage.removeItem('mt_scheduler_view'); } catch { /* storage unavailable */ }
    TestBed.configureTestingModule({ imports: [SchedulerComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
    f = TestBed.createComponent(SchedulerComponent);
    c = f.componentInstance;
    f.detectChanges();
    http.expectOne(r => r.url.endsWith('/api/v1/scheduler/team')).flush({ team: [{ id: 5, name: 'Sam' }, { id: 6, name: 'Lee' }], canSeeAll: true, me: 5 });
  });
  afterEach(() => http.verify());

  it('opens on the week, asks the server for that week, and shows today\'s events in the time grid', () => {
    const req = events();
    const from = new Date(req.request.params.get('from')!), to = new Date(req.request.params.get('to')!);
    expect(Math.round((to.getTime() - from.getTime()) / 864e5)).toBe(7);
    expect(from.getDay()).toBe(1, 'weeks start on Monday');
    req.flush({ events: [ev()], types: [], statuses: [] });
    f.detectChanges();
    expect(el().querySelectorAll('.sc-col').length).toBe(7);
    const box = el().querySelector('.sc-ev') as HTMLElement;
    expect(box.textContent).toContain('Demo with Acme');
    expect(parseFloat(box.style.top)).toBe(10 * 48);
    expect(parseFloat(box.style.height)).toBe(48);
    expect(el().querySelector('.sc-now')).not.toBeNull();
  });

  it('switches to month (42 days) and agenda; overlapping events sit side by side', () => {
    events().flush({ events: [], types: [], statuses: [] });
    c.events = [ev({ id: 1 }), ev({ id: 2, title: 'Call', type: 'call', start: at(10, 30), end: at(11, 30) }), ev({ id: 3, start: at(13), end: at(14) })];
    const placed = c.placedOn(new Date());
    expect(placed.map(p => [p.ev.id, p.left, p.width])).toEqual([[1, 0, 0.5], [2, 0.5, 0.5], [3, 0, 1]]);
    button('Month')!.click();
    const req = events();
    expect(Math.round((new Date(req.request.params.get('to')!).getTime() - new Date(req.request.params.get('from')!).getTime()) / 864e5)).toBe(42);
    req.flush({ events: [ev()], types: [], statuses: [] });
    f.detectChanges();
    expect(el().querySelectorAll('.sc-cell').length).toBe(42);
    expect(el().querySelector('.sc-cell.today .sc-pill')!.textContent).toContain('Demo with Acme');
    button('Agenda')!.click();
    events().flush({ events: [ev()], types: [], statuses: [] });
    f.detectChanges();
    expect(el().querySelector('.sc-agenda')!.textContent).toContain('Demo with Acme');
  });

  it('hiding a type in the legend hides its events', () => {
    events().flush({ events: [ev(), ev({ id: 2, type: 'call', title: 'Call Lee' })], types: [], statuses: [] });
    c.toggleType('call');
    expect(c.visible.map(e => e.id)).toEqual([1]);
  });

  it('creates an event in local time; the server gets ISO times and the time zone; an overlap is shown as a warning', () => {
    events().flush({ events: [], types: [], statuses: [] });
    const tomorrow = new Date(); tomorrow.setDate(tomorrow.getDate() + 1);
    c.newEvent(tomorrow, false, 14, 30);
    expect([c.form.startTime, c.form.endTime, c.form.assignedUserId]).toEqual(['14:30', '15:30', 5]);
    c.form.title = '';
    c.save();
    expect(c.formError).toBe('Enter a title.');
    c.form.title = 'Demo for Lee';
    c.form.endTime = '14:00';
    c.save();
    expect(c.formError).toBe('The end must be after the start.');
    c.form.endTime = '15:15';
    c.save();
    const req = http.expectOne(r => r.method === 'POST' && r.url.endsWith('/scheduler/events'));
    const b = req.request.body;
    expect(new Date(b.start).getHours()).toBe(14);
    expect(new Date(b.end).getMinutes()).toBe(15);
    expect([b.type, b.allDay, b.assignedUserId, b.timezone]).toEqual(['demo', false, 5, c.zone]);
    req.flush({ event: ev({ id: 9 }), conflicts: [{ id: 3, title: 'Weekly sync', start: b.start, end: b.end }] });
    events().flush({ events: [], types: [], statuses: [] });
    expect(c.form).toBeNull();
    expect(c.conflictNote).toContain('Weekly sync');
  });

  it('dragging an event moves it by 15-minute steps; a refusal puts it back', () => {
    events().flush({ events: [ev()], types: [], statuses: [] });
    f.detectChanges();
    const e = c.events[0];
    c.startDrag({ button: 0, clientX: 100, clientY: 100, stopPropagation() {}, currentTarget: el().querySelector('.sc-ev') } as any, e, 'move');
    c.onPointerMove({ clientX: 100, clientY: 100 + 48 + 12 } as any);
    c.onPointerUp();
    const req = http.expectOne(r => r.method === 'PATCH' && r.url.endsWith('/scheduler/events/1'));
    expect(new Date(req.request.body.start).getHours()).toBe(11);
    expect(new Date(req.request.body.start).getMinutes()).toBe(15);
    req.flush({ error: 'Not allowed' }, { status: 403, statusText: 'x' });
    expect(new Date(c.events[0].start).getHours()).toBe(10, 'put back');
  });

  it('an event someone else owns opens read-only; a notification opens its event', () => {
    events().flush({ events: [], types: [], statuses: [] });
    c.open(ev({ canEdit: false }) as any);
    f.detectChanges();
    expect(c.form.readOnly).toBeTrue();
    expect(button('Create event')).toBeUndefined();
    expect(button('Delete')).toBeUndefined();
    c.form = null;
    f.componentRef.setInput('openEventId', 1);
    http.expectOne(r => r.url.endsWith('/scheduler/events/1')).flush({ event: ev() });
    events().flush({ events: [ev()], types: [], statuses: [] });
    expect(c.form.title).toBe('Demo with Acme');
  });

  it('a lead follow-up shows with a Lead tag; dragging or saving it goes through the Leads API; it can be marked done or open its lead', () => {
    const fu = ev({ id: 'followup-7', source: 'lead_followup', followupId: 7, followupType: 'call', type: 'call', title: 'Call Ravi', leadId: 42, leadName: 'Ravi Traders' });
    events().flush({ events: [fu], types: [], statuses: [] });
    f.detectChanges();
    expect(el().querySelector('.sc-ev .sc-lead-tag')!.textContent).toContain('Lead');
    c.startDrag({ button: 0, clientX: 100, clientY: 100, stopPropagation() {}, currentTarget: el().querySelector('.sc-ev') } as any, c.events[0], 'move');
    c.onPointerMove({ clientX: 100, clientY: 100 + 48 } as any);
    c.onPointerUp();
    const drag = http.expectOne(r => r.method === 'PATCH' && r.url.endsWith('/api/v1/leads/42/followups/7'));
    expect(new Date(drag.request.body.dueAt).getHours()).toBe(11);
    expect(drag.request.body.durationMinutes).toBe(60);
    drag.flush({ followup: {} });
    events().flush({ events: [fu], types: [], statuses: [] });
    c.open(fu as any);
    f.detectChanges();
    expect(el().querySelector('.sc-followup')!.textContent).toContain('Ravi Traders');
    expect(button('Delete')).toBeUndefined();
    c.form.endTime = '12:30';
    c.save();
    const save = http.expectOne(r => r.method === 'PATCH' && r.url.endsWith('/api/v1/leads/42/followups/7'));
    expect([save.request.body.title, save.request.body.durationMinutes]).toEqual(['Call Ravi', 90]);
    save.flush({ followup: {} });
    events().flush({ events: [fu], types: [], statuses: [] });
    c.open(fu as any);
    f.detectChanges();
    button('Mark done')!.click();
    const done = http.expectOne(r => r.method === 'PATCH' && r.url.endsWith('/api/v1/leads/42/followups/7'));
    expect(done.request.body).toEqual({ action: 'complete' });
    done.flush({ followup: {} });
    events().flush({ events: [], types: [], statuses: [] });
    c.open(fu as any);
    f.detectChanges();
    let opened = 0;
    c.openLead.subscribe(id => opened = id);
    button('Open lead')!.click();
    expect(opened).toBe(42);
    expect(c.form).toBeNull();
  });

  it('clicking a date, a "+" or an empty time slot starts a new event on that day', () => {
    events().flush({ events: [], types: [], statuses: [] });
    f.detectChanges();
    const col = el().querySelectorAll('.sc-col')[2] as HTMLElement;
    const top = col.getBoundingClientRect().top;
    col.dispatchEvent(new PointerEvent('pointermove', { clientY: top + 14.5 * 48 + 5, bubbles: true }));
    f.detectChanges();
    expect(el().querySelector('.sc-ghost')!.textContent).toContain('+');
    col.dispatchEvent(new MouseEvent('click', { clientY: top + 14.5 * 48 + 5, bubbles: true }));
    expect([c.form.id, c.form.startTime, c.form.endTime]).toEqual([null, '14:30', '15:30']);
    expect(c.form.date).toBe(c.gridDays[2].getFullYear() + '-' + String(c.gridDays[2].getMonth() + 1).padStart(2, '0') + '-' + String(c.gridDays[2].getDate()).padStart(2, '0'));
    c.form = null;
    button('Month')!.click();
    events().flush({ events: [], types: [], statuses: [] });
    f.detectChanges();
    const cells = el().querySelectorAll('.sc-cell');
    (cells[20].querySelector('.sc-add') as HTMLButtonElement).click();
    const d = c.monthDays[20];
    expect(c.form.date).toBe(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'));
    if (!c.isToday(d)) expect(c.form.startTime).toBe('09:00');
  });
});
