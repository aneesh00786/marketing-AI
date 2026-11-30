import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { DesignationsComponent } from './designations.component';

describe('DesignationsComponent', () => {
  let f: ComponentFixture<DesignationsComponent>;
  let c: DesignationsComponent;
  let http: HttpTestingController;
  const el = () => f.nativeElement as HTMLElement;
  const button = (t: string) => Array.from(el().querySelectorAll('button')).find(b => b.textContent!.includes(t)) as HTMLButtonElement | undefined;
  const CATALOG = [
    { group: 'Leads', capabilities: [{ key: 'leads.view', label: 'See leads', requires: null }, { key: 'leads.manage', label: 'Add, edit, assign and delete leads', requires: 'leads.view' }] },
    { group: 'Mail Center', capabilities: [{ key: 'mail.view', label: 'Open Mail Center (own mail)', requires: null }, { key: 'mail.send', label: 'Send email and approve drafts', requires: 'mail.view' }] }
  ];
  const DATA = {
    system: [{ name: 'Workspace Owner', description: 'Owns the workspace', capabilities: [], members: 1, system: true }, { name: 'Workspace Admin', description: 'Runs it', capabilities: [], members: 0, system: true }],
    roles: [{ id: 3, name: 'Member', description: 'Works leads', capabilities: ['leads.view', 'leads.manage'], members: 2 }],
    catalog: CATALOG
  };
  const roles = (r = DATA) => http.expectOne(q => q.method === 'GET' && q.url.endsWith('/api/v1/workspace/roles')).flush(r);

  function start(canManage: boolean): void {
    TestBed.configureTestingModule({ imports: [DesignationsComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
    f = TestBed.createComponent(DesignationsComponent);
    c = f.componentInstance;
    f.componentRef.setInput('canManage', canManage);
    f.detectChanges();
    roles();
    f.detectChanges();
  }
  afterEach(() => http.verify());

  it('lists the fixed roles and the designations with what each can do; read-only without members.manage', () => {
    start(false);
    for (const x of ['Member', '2 members', 'Leads 2/2', '2 of 4']) expect(el().textContent).toContain(x);
    expect(el().textContent).not.toContain('Mail Center 0/');
    button('Show permissions')!.click();
    f.detectChanges();
    for (const x of ['See leads', 'Add, edit, assign and delete leads']) expect(el().querySelector('.dz-perm-list')!.textContent).toContain(x);
    // Admin is the main user, not a designation: no card for it, and no Owner/Admin names.
    expect(el().querySelectorAll('[data-system]').length).toBe(0);
    for (const x of ['Workspace Owner', 'Workspace Admin', 'All permissions']) expect(el().textContent).not.toContain(x);
    expect(el().querySelector('.dz-num')!.textContent!.trim()).toBe('1');
    expect(button('New designation')).toBeUndefined();
    expect(button('Edit')).toBeUndefined();
  });

  it('creates a designation: ticking a permission ticks what it needs, which stays ticked while needed', () => {
    start(true);
    let changed = false;
    c.changed.subscribe(() => changed = true);
    button('New designation')!.click();
    f.detectChanges();
    c.form!.name = 'Sales Executive';
    c.toggle('mail.send');
    expect([...c.form!.caps]).toEqual(['mail.send', 'mail.view']);
    expect(c.neededBy('mail.view')).toBe('mail.send');
    // Select all / Clear per area; Clear keeps what a ticked permission elsewhere still needs.
    c.setGroup(CATALOG[0], true);
    expect(c.countIn(CATALOG[0])).toBe(2);
    c.setGroup(CATALOG[0], false);
    expect(c.countIn(CATALOG[0])).toBe(0);
    c.setGroup(CATALOG[1], false);
    expect([...c.form!.caps].sort()).toEqual([]);
    c.toggle('mail.send');
    c.save();
    const req = http.expectOne(q => q.method === 'POST' && q.url.endsWith('/api/v1/workspace/roles'));
    expect(req.request.body).toEqual({ name: 'Sales Executive', description: '', capabilities: ['mail.send', 'mail.view'] });
    req.flush({ role: { id: 9 } });
    roles();
    expect(changed).toBeTrue();
    expect(c.form).toBeNull();
  });

  it('edits and renames; a refusal is shown in the form; deleting one in use shows why', () => {
    start(true);
    button('Edit')!.click();
    f.detectChanges();
    expect(el().textContent).toContain('Changes apply to its 2 members straight away');
    c.form!.name = 'Associate';
    f.detectChanges();
    expect(el().textContent).toContain('they move to the new name');
    c.save();
    http.expectOne(q => q.method === 'PATCH' && q.url.endsWith('/roles/3')).flush({ error: 'There is already a designation called "Associate".' }, { status: 409, statusText: 'x' });
    expect(c.formError).toContain('already a designation');
    c.form = null;
    spyOn(window, 'confirm').and.returnValue(true);
    const toasts: string[] = [];
    c.toast.subscribe(t => toasts.push(t));
    f.detectChanges();
    button('Delete')!.click();
    http.expectOne(q => q.method === 'DELETE' && q.url.endsWith('/roles/3')).flush({ error: '2 members still have the Member designation. Give them another one first.' }, { status: 409, statusText: 'x' });
    expect(toasts[0]).toContain('Give them another one first');
  });
});
