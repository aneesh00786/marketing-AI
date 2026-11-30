import { of } from 'rxjs';
import { AppComponent } from './app.component';

describe('Leads: ticking leads on several pages', () => {
  it('keeps the leads ticked on earlier pages and assigns them all', () => {
    const app = new AppComponent({} as any, {} as any, {} as any, {} as any);
    const page = (p: number) => Array.from({ length: 50 }, (_, i) => ({ id: (p - 1) * 50 + i + 1, name: 'L' + i, accessLevel: 'admin' }));
    const api: any = {
      getLeads: jasmine.createSpy().and.callFake((params: any) => of({ leads: page(params.page), total: 120, canManageAccess: true, views: [], statuses: [] })),
      getMembers: () => of({ members: [{ userId: 9, displayName: 'Sam', status: 'Active', role: 'Member' }] }),
      getLeadProducts: () => of({ products: [] }),
      bulkLeadOwner: jasmine.createSpy().and.returnValue(of({ changed: 4 }))
    };
    (app as any).apiService = api;
    spyOn(app as any, 'hasModule').and.returnValue(true);
    spyOn(app as any, 'loadNotifications');
    spyOn(app as any, 'loadLeadProducts');
    spyOn(window, 'confirm').and.returnValue(true);
    app.loadLeads();
    app.toggleLeadSelected(1); app.toggleLeadSelected(2);
    app.changeLeadPage(1);
    expect(app.leadPage).toBe(2);
    app.toggleLeadSelected(51); app.toggleLeadSelected(52);
    app.bulkOwnerId = 9;
    app.assignSelectedLeads();
    expect(api.bulkLeadOwner.calls.mostRecent().args[0].sort((a: number, b: number) => a - b)).toEqual([1, 2, 51, 52]);
  });

  it('shows how many ticked leads are on other pages, and selects every matching lead in one go', () => {
    const app = new AppComponent({} as any, {} as any, {} as any, {} as any);
    const page = (p: number) => Array.from({ length: 50 }, (_, i) => ({ id: (p - 1) * 50 + i + 1, name: 'L' + i, accessLevel: 'admin' }));
    const api: any = {
      getLeads: (params: any) => of({ leads: page(params.page), total: 120, canManageAccess: true, views: [], statuses: [] }),
      getMembers: () => of({ members: [] }),
      getLeadIds: jasmine.createSpy().and.returnValue(of({ ids: Array.from({ length: 120 }, (_, i) => i + 1), truncated: false, max: 1000 }))
    };
    (app as any).apiService = api;
    spyOn(app as any, 'hasModule').and.returnValue(true);
    spyOn(app as any, 'loadNotifications');
    spyOn(app as any, 'loadLeadProducts');
    app.leadFilters.view = 'unassigned';
    app.loadLeads();
    app.toggleLeadSelected(3);
    app.changeLeadPage(1);
    expect(app.selectedOffPage).toBe(1);
    expect(app.canSelectAllMatching).toBeFalse();
    app.toggleAllShownLeads();
    expect([app.selectedLeadIds.size, app.canSelectAllMatching]).toEqual([51, true]);
    app.selectAllMatchingLeads();
    expect(api.getLeadIds.calls.mostRecent().args[0]).toEqual({ view: 'unassigned' });
    expect([app.selectedLeadIds.size, app.canSelectAllMatching]).toEqual([120, false]);
    app.toggleAllShownLeads();
    expect(app.selectedLeadIds.size).toBe(70, 'unticking the page box unticks only this page');
  });
});
