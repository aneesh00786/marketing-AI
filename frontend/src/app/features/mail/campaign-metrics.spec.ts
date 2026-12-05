import { ComponentFixture, TestBed, fakeAsync, tick } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { CampaignMetricsComponent, num, rate } from './campaign-metrics.component';
import { ComposeRequestService } from '../../core/compose-request.service';

describe('CampaignMetricsComponent', () => {
  let fixture: ComponentFixture<CampaignMetricsComponent>;
  let comp: CampaignMetricsComponent;
  let http: HttpTestingController;
  const el = () => fixture.nativeElement as HTMLElement;
  const tile = (label: string) => Array.from(el().querySelectorAll('.cm-tile')).find(t => t.querySelector('span')!.textContent === label)!;
  const sum = (label: string) => Array.from(el().querySelectorAll('.cm-sum')).find(t => t.querySelector('span')!.textContent === label) as HTMLElement;

  function init(o: Partial<CampaignMetricsComponent>): void {
    fixture = TestBed.createComponent(CampaignMetricsComponent);
    comp = fixture.componentInstance;
    Object.assign(comp, { campaignId: 7, status: 'submitted', ...o });
    fixture.detectChanges();
  }

  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [CampaignMetricsComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
  });
  afterEach(() => http.verify());

  it('missing figures are "Unavailable", never 0; rates are computed only from reported figures', () => {
    init({ report: { emails_sent_count: '200', delivered_count: '190', opens_count: '57', bounces_count: '10', hardbounce_count: '6', softbounce_count: '4' } });
    expect(sum('Sent').querySelector('b')!.textContent).toBe('200');
    expect(sum('Delivered').textContent).toContain('95.0%');
    expect(sum('Unique opens').querySelector('b')!.textContent).toBe('57');
    expect(sum('Unique opens').textContent).withContext('of delivered').toContain('30.0%');
    expect(tile('Delivery rate').querySelector('b')!.textContent).toBe('95.0%');
    expect(tile('Open rate').querySelector('b')!.textContent).toBe('30.0%');
    expect(sum('Unique clicks').querySelector('b')!.textContent).toBe('—');
    expect(tile('Click-through rate').querySelector('b')!.textContent).toBe('Unavailable');
    expect(sum('Unsubscribed').querySelector('b')!.textContent).toBe('—');
    expect(sum('Complaints').querySelector('b')!.textContent).toBe('—');
    expect(tile('Bounced').textContent).toContain('Hard 6 · Soft 4');
    expect(el().textContent).toContain('Opens are counted only when the email\'s images load');
    expect(el().textContent).toContain('A click is never counted as an open');
    expect(Array.from(el().querySelectorAll('.cm-group-title')).map(h => h.textContent!.trim())).toEqual(['Delivery reported by Amazon SES', 'Engagement tracked by Marketech.ai']);
  });

  it('uses the reported percentages when given', () => {
    init({ report: { emails_sent_count: 100, delivered_count: 90, delivered_percent: '91.5', open_percent: '40%', opens_count: 36 } });
    expect(tile('Delivery rate').querySelector('b')!.textContent).toBe('91.5%');
    expect(tile('Open rate').querySelector('b')!.textContent).toBe('40%');
  });

  it('without a report it says what to do instead of showing zeros', () => {
    init({ report: null });
    expect(el().querySelectorAll('.cm-tile').length).toBe(0);
    expect(el().textContent).toContain('click Refresh');
    fixture.destroy();
    init({ report: null, status: 'draft' });
    expect(el().textContent).toContain('Results appear after the campaign is sent');
    expect(el().textContent).not.toContain('recipient activity');
  });

  it('recipient activity: only for mail.send roles; a popup loads people with full details, tabs and paging', () => {
    init({ report: {}, canViewRecipients: false });
    expect(el().textContent).toContain('visible to owners, admins, marketing managers and approvers');
    expect(Array.from(el().querySelectorAll('button')).some(b => b.textContent!.includes('View recipients'))).toBeFalse();
    fixture.destroy();
    init({ report: { emails_sent_count: '2', opens_count: '1' }, canViewRecipients: true });
    (Array.from(el().querySelectorAll('button')).find(b => b.textContent!.includes('View recipients')) as HTMLButtonElement).click();
    let req = http.expectOne(r => r.url.endsWith('/mail/campaigns/7/recipients'));
    expect(req.request.params.get('activity')).toBe('sent');
    req.flush({ available: true, recipients: [{ email: 'ann@acme.io', name: 'Ann Lee', company: 'Acme', phone: '0400', location: 'Sydney', opens: 2, lastOpenedAt: new Date(2026, 10, 5, 9, 10).toISOString(), leadStatus: 'Contacted' }], hasMore: true });
    fixture.detectChanges();
    const pop = () => el().querySelector('.cm-pop') as HTMLElement;
    expect(pop().querySelector('h3')!.textContent).toContain('Sent');
    const cells = Array.from(pop().querySelectorAll('tbody tr:first-child td')).map(td => td.textContent!.trim());
    expect(cells.slice(0, 7)).toEqual(['1', 'Ann Lee', 'Acme', 'ann@acme.io', '0400', 'Sydney', '2 ▾'], 'the opens count is a button that shows each open');
    expect(cells[7]).withContext('a readable local time, with how long ago').toMatch(/^5 Nov 2026, 9:10\sAM\s*\S.* ago$/);
    expect(cells.slice(8, 11)).toEqual(['—', '—', 'Contacted'], 'Clicks, Last clicked, Lead status');
    // Long text stays on one line; the full text shows on hover.
    const clip = pop().querySelector('tbody tr:first-child td.cm-clip span') as HTMLElement;
    expect(clip.title).toBe('Ann Lee');
    expect(getComputedStyle(clip).textOverflow).toBe('ellipsis');
    // A click outside does not close the popup.
    (el().querySelector('.cm-backdrop') as HTMLElement).click();
    fixture.detectChanges();
    expect(pop()).withContext('still open').toBeTruthy();
    const heads = Array.from(pop().querySelectorAll('thead th')).map(th => th.textContent!.trim());
    expect(heads[heads.length - 1]).withContext('the last column').toBe('Follow up');
    // Follow up by email: Compose opens with the person and a follow-up subject (nothing is sent).
    let asked: any = null;
    TestBed.inject(ComposeRequestService).requests$.subscribe(x => asked = x);
    comp.campaignSubject = 'A quick idea for $[FNAME|you]$';
    (pop().querySelector('.cm-follow .cm-act') as HTMLButtonElement).click();
    expect(asked).toEqual({ email: 'ann@acme.io', name: 'Ann Lee', subject: 'Following up: A quick idea for', body: 'Hi Ann,\n\n' });
    expect(pop().querySelector('.cm-follow app-call-button')).withContext('the call button sits beside it').toBeTruthy();
    // History: every email (both ways) and call with this person; call text shown as a conversation.
    (Array.from(pop().querySelectorAll('.cm-follow .cm-act')).find(b => b.textContent!.includes('🕘')) as HTMLButtonElement).click();
    fixture.detectChanges();
    const hist = http.expectOne(r => r.url.endsWith('/mail/campaigns/7/recipient-history'));
    expect(hist.request.params.get('email')).toBe('ann@acme.io');
    expect(hist.request.params.get('phone')).toBe('0400');
    hist.flush({ emails: [{ id: 2, direction: 'received', subject: 'Re: A quick idea', status: 'received', at: '2026-11-05T10:00:00Z', preview: 'Sounds good' }, { id: 1, direction: 'sent', subject: 'A quick idea', status: 'sent', at: '2026-11-05T09:00:00Z', preview: 'Hi Ann' }],
      calls: [{ id: 9, startedAt: '2026-11-05T11:00:00Z', answered: true, durationSeconds: 75, callerName: 'Sam', campaignId: 7, transcribed: true, transcriptStatus: 'done', conversation: [{ speaker: 'agent', text: 'Hi Ann' }, { speaker: 'customer', text: 'Hello' }] },
        { id: 8, startedAt: '2026-11-04T11:00:00Z', answered: true, durationSeconds: 30, transcribed: false, conversation: [] }] });
    fixture.detectChanges();
    const hv = pop().querySelector('.cm-history') as HTMLElement;
    expect(pop().querySelector('.cm-tabs')).withContext('the list is hidden while history is open').toBeNull();
    expect(hv.textContent).toContain('↙ Received');
    expect(hv.textContent).toContain('Re: A quick idea');
    expect(hv.textContent).toContain('📞 1:15');
    expect(hv.textContent).toContain('Sam: Hi Ann');
    expect(hv.textContent).toContain('Ann Lee: Hello');
    expect(hv.textContent).toContain('Not transcribed');
    (Array.from(hv.querySelectorAll('button')).find(b => b.textContent!.includes('Back')) as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(pop().querySelector('.cm-tabs')).toBeTruthy();
    (Array.from(pop().querySelectorAll('.cm-pop-foot button')).find(b => b.textContent!.includes('Next')) as HTMLButtonElement).click();
    req = http.expectOne(r => r.url.endsWith('/mail/campaigns/7/recipients'));
    expect(req.request.params.get('page')).toBe('2');
    req.flush({ available: true, recipients: [], hasMore: false });
    fixture.detectChanges();
    expect(pop().textContent).toContain('No one in this group on this page');
    // Tabs switch the group; Delivered and Not sent have their own lists.
    (Array.from(pop().querySelectorAll('.cm-tabs button')).find(b => b.textContent!.includes('Delivered')) as HTMLButtonElement).click();
    http.expectOne(r => r.params.get('activity') === 'delivered' && r.params.get('page') === '1').flush({ available: true, recipients: [], hasMore: false });
    (Array.from(pop().querySelectorAll('.cm-tabs button')).find(b => b.textContent!.includes('Not sent')) as HTMLButtonElement).click();
    http.expectOne(r => r.params.get('activity') === 'failed').flush({ available: true, recipients: [], hasMore: false });
    fixture.detectChanges();
    comp.selectActivity('clicked');
    http.expectOne(r => r.params.get('activity') === 'clicked').flush({ error: 'x' }, { status: 403, statusText: 'x' });
    fixture.detectChanges();
    expect(pop().textContent).toContain('cannot see recipient activity');
    (pop().querySelector('.cm-x') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(el().querySelector('.cm-pop')).toBeNull();
  });

  it('recipients popup: a search box finds people by name, business, email or phone, from page 1', fakeAsync(() => {
    init({ report: { emails_sent_count: '2' }, canViewRecipients: true });
    (Array.from(el().querySelectorAll('button')).find(b => b.textContent!.includes('View recipients')) as HTMLButtonElement).click();
    http.expectOne(r => r.url.endsWith('/recipients') && !r.params.get('q')).flush({ available: true, recipients: [{ email: 'ann@acme.io', name: 'Ann' }, { email: 'bo@b.io', name: 'Bo' }], hasMore: false });
    fixture.detectChanges();
    const input = el().querySelector('.cm-search input') as HTMLInputElement;
    expect(input).toBeTruthy();
    input.value = 'acme';
    input.dispatchEvent(new Event('input'));
    tick(300);
    const req = http.expectOne(r => r.url.endsWith('/recipients') && r.params.get('q') === 'acme');
    expect(req.request.params.get('page')).toBe('1');
    req.flush({ available: true, recipients: [], hasMore: false });
    fixture.detectChanges();
    expect(el().querySelector('.cm-pop')!.textContent).toContain('No one in this group matches "acme".');
    (el().querySelector('.cm-search-clear') as HTMLButtonElement).click();
    http.expectOne(r => r.url.endsWith('/recipients') && !r.params.get('q')).flush({ available: true, recipients: [], hasMore: false });
  }));

  it('clicks: the count in the Clicks column opens each click (date, time, link) right under that person; Last clicked is shown; opens work the same way', () => {
    init({ report: { emails_sent_count: '2' }, canViewRecipients: true });
    (Array.from(el().querySelectorAll('button')).find(b => b.textContent!.includes('View recipients')) as HTMLButtonElement).click();
    http.expectOne(r => r.url.endsWith('/recipients')).flush({ available: true, hasMore: false, recipients: [
      { email: 'kim@kimco.io', name: 'Kim', opens: 1, clicks: 3, lastOpenedAt: '2026-11-30T07:27:00Z', lastClickedAt: '2026-12-02T15:30:00Z' },
      { email: 'bo@b.io', name: 'Bo', opens: 0, clicks: 0 }] });
    fixture.detectChanges();
    const counts = () => Array.from(el().querySelectorAll('.cm-count')) as HTMLButtonElement[];
    expect(counts().map(b => b.textContent!.trim().replace(/\s*[▾▴]$/, ''))).toEqual(['1', '3'], 'only non-zero counts can be opened');
    expect(el().querySelector('.cm-table thead')!.textContent).toContain('Last clicked');
    counts()[1].click();
    const req = http.expectOne(r => r.url.endsWith('/mail/campaigns/7/recipients/events'));
    expect([req.request.params.get('email'), req.request.params.get('type')]).toEqual(['kim@kimco.io', 'clicked']);
    req.flush({ type: 'clicked', events: [
      { at: '2026-12-02T15:30:00Z', url: 'https://shop.example.org/offer', link: 'shop.example.org/offer', app: 'Security scanner (likely automatic)', likelyAutomatic: true },
      { at: '2026-12-01T09:05:42Z', url: 'https://shop.example.org/offer', link: 'shop.example.org/offer', app: 'Outlook', likelyAutomatic: false },
      { at: '2026-11-30T07:27:10Z', url: 'https://shop.example.org/offer', link: 'shop.example.org/offer', app: null, likelyAutomatic: false }] });
    fixture.detectChanges();
    const rows = Array.from(el().querySelectorAll('.cm-table tbody tr'));
    expect(rows[1].classList).toContain('cm-events-row', 'directly under Kim, before Bo');
    const items = Array.from(rows[1].querySelectorAll('li'));
    expect(items.length).toBe(3);
    expect(rows[1].textContent).toContain('Clicks by Kim · 3');
    expect(items[1].textContent).toContain('shop.example.org/offer');
    expect(items[0].textContent).toContain('may be an automatic link check');
    expect(el().querySelector('.cm-table')).toBeTruthy('the list stays on screen');
    counts()[1].click();
    fixture.detectChanges();
    expect(el().querySelector('.cm-events-row')).toBeNull('clicking the count again closes it');
  });

  it('insights: devices, email apps, browsers, locations and lists, when reported; zero entries are left out', () => {
    init({ report: { emails_sent_count: '2', insights: { sentAt: '04 Nov 2026, 11:33 AM', sentTimeZone: 'IST', topic: 'Marketing',
      devices: [{ label: 'Computer · Others', value: 1 }], emailClients: [], browsers: [{ label: 'Chrome', value: 1 }],
      locations: [{ label: 'India', value: 1 }, { label: 'United States of America', value: 1 }],
      lists: [{ name: 'Marketech campaign 9 v7 abc', contacts: 1, bounces: 0, unsubscribes: 0, generated: true }, { name: 'test', contacts: 34, bounces: 1, unsubscribes: 0, generated: false }] } } });
    const text = el().querySelector('.cm-insights')!.textContent!;
    expect(text).toContain('04 Nov 2026, 11:33 AM IST');
    expect(text).toContain('Marketing');
    expect(text).toContain('Chrome');
    expect(text).toContain('United States of America');
    expect(text).toContain('No email app identified yet');
    expect(text).toContain('Selected contacts');
    expect(text).toContain('34 contact(s) · 1 bounced');
  });

  describe('charts and click to view', () => {
    const REPORT = { emails_sent_count: '200', delivered_count: '190', opens_count: '57', unique_clicks_count: '19', bounces_count: '10', hardbounce_count: '6', softbounce_count: '4', unsub_count: '3', spams_count: '0' };
    const row = (label: string) => Array.from(el().querySelectorAll('.cm-bar')).find(r => r.querySelector('.cm-bar-label')!.textContent === label) as HTMLElement;
    const width = (label: string) => (row(label).querySelector('.cm-track i') as HTMLElement).style.width;
    const recipients = () => http.expectOne(r => r.url.endsWith('/mail/campaigns/7/recipients'));

    it('draws reach and problems to scale with their counts; a missing figure has no bar', () => {
      init({ report: { ...REPORT, unique_clicks_count: undefined } });
      expect(el().querySelectorAll('.cm-card').length).toBe(2);
      expect(width('Sent')).toBe('100%');
      expect(width('Delivered')).toBe('95%');
      expect(row('Clicked')).toBeUndefined();
      expect(row('Hard bounced').textContent).toContain('6');
      expect(width("Soft bounced")).toBe("66.6667%");
      expect(row('Spam complaints').querySelector('.cm-track i')!.classList.contains('some')).toBeFalse();
    });

    it('large figures read the same in the tiles and the charts', () => {
      init({ report: { emails_sent_count: '7229' } });
      expect(sum('Sent').querySelector('b')!.textContent).toBe('7,229');
      expect(row('Sent').querySelector('.cm-bar-value')!.textContent).toBe('7,229');
    });

    it('with only a total for bounces it shows one Bounced bar', () => {
      init({ report: { emails_sent_count: '10', bounces_count: '2' } });
      expect(row('Bounced')).toBeTruthy();
      expect(row('Hard bounced')).toBeUndefined();
    });

    it('nothing reported means no chart', () => {
      init({ report: {} });
      expect(el().querySelector('.cm-charts')).toBeNull();
    });

    it('clicking a bar opens the people behind it, and keeps the button in place', () => {
      init({ report: REPORT, canViewRecipients: true });
      const bar = row('Opened');
      bar.click();
      const req = recipients();
      expect(req.request.params.get('activity')).toBe('opened');
      req.flush({ available: true, recipients: [{ email: 'ann@acme.io' }], hasMore: false });
      fixture.detectChanges();
      expect(row('Opened')).withContext('not re-created, so focus stays').toBe(bar);
      expect(bar.getAttribute('aria-pressed')).toBe('true');
      expect(el().querySelector('.cm-pop .cm-table')!.textContent).toContain('ann@acme.io');
      expect(comp.activity).toBe('opened');
    });

    it('figures open their list too; those with no list, or nothing reported, stay plain', () => {
      init({ report: { ...REPORT, unsub_count: undefined }, canViewRecipients: true });
      expect(tile('Open rate').tagName).toBe('DIV');
      expect(sum('Unsubscribed').tagName).withContext('Unavailable').toBe('DIV');
      expect(sum('Delivered').tagName).withContext('every reported figure opens its people').toBe('BUTTON');
      expect(sum('Unique opens').tagName).toBe('BUTTON');
      expect(row('Delivered').tagName).toBe('BUTTON');
      (tile('Bounced') as HTMLElement).click();
      const req = recipients();
      expect(req.request.params.get('activity')).toBe('hard_bounced');
      req.flush({ available: true, recipients: [], hasMore: false });
    });

    it('roles that cannot see addresses, and unsent campaigns, get the charts without links', () => {
      init({ report: REPORT, canViewRecipients: false });
      expect(el().querySelector('.cm-charts')).toBeTruthy();
      expect(el().querySelector('button.cm-bar, button.cm-tile, button.cm-sum')).toBeNull();
      expect(el().textContent).not.toContain('Click a bar');
      fixture.destroy();
      init({ report: REPORT, canViewRecipients: true, status: 'failed' });
      expect(el().querySelector('button.cm-bar')).toBeNull();
    });
  });

  it('summary row with the reported percentages; Refresh asks the page', () => {
    init({ report: { emails_sent_count: '2', delivered_count: '2', delivered_percent: '100.0', opens_count: '1', open_percent: '50.0', unopened: '1', unopened_percent: '50.0',
      unique_clicks_count: '0', unique_clicked_percent: '0.0', unsub_count: '0', unsubscribe_percent: '0.0', spams_count: '0', spam_percent: '0.0', forwards_count: '0', forward_percent: '0.0' } });
    expect(comp.summary.map(x => [x.label, x.value, x.sub])).toEqual([
      ['Sent', '2', 'accepted by SES'], ['Delivered', '2', '100%'], ['Bounced', '—', null], ['Complaints', '0', '0%'], ['Unsubscribed', '0', '0%'],
      ['Unique opens', '1', '50.0%'], ['Unique clicks', '0', '0.0%'], ['Click-through rate', '0.0%', 'unique clicks ÷ delivered']
    ]);
    let asked = 0;
    comp.refresh.subscribe(() => asked++);
    (Array.from(el().querySelectorAll('button')).find(b => b.textContent!.includes('Refresh')) as HTMLButtonElement).click();
    expect(asked).toBe(1);
  });

  it('while it is still sending: the row shows how many it goes to and 0 so far; no charts yet', () => {
    init({ report: { pending: true, recipients_count: 2, insights: { lists: [] } }, canViewRecipients: true });
    expect(el().querySelector('.cm-sending')!.textContent).toContain('Amazon SES is sending this campaign to 2 contact(s)');
    expect(comp.summary.map(x => [x.label, x.value])).toEqual([['Sending to', '2'], ['Delivered', '0'], ['Bounced', '0'], ['Complaints', '0'], ['Unsubscribed', '0'],
      ['Unique opens', '0'], ['Unique clicks', '0']]);
    expect(el().textContent).not.toContain('Campaign reach');
    expect(el().querySelector('.cm-grid')).toBeNull();
    expect(el().textContent).not.toContain('No figures yet');
  });

  it('num() and rate() never invent values', () => {
    expect(num(undefined)).toBeNull();
    expect(num('')).toBeNull();
    expect(num('abc')).toBeNull();
    expect(num('12')).toBe(12);
    expect(rate(5, 0)).toBeNull();
    expect(rate(null, 10)).toBeNull();
    expect(rate(1, 3)).toBe('33.3%');
  });

  it('shows unique and total opens and clicks separately', () => {
    init({ report: { emails_sent_count: 10, delivered_count: 8, opens_count: 3, open_events: 7, open_percent: 37.5, unique_clicks_count: 2, click_events: 5, unique_clicked_percent: 25 } });
    const open = comp.metrics.find(m => m.label === 'Open rate')!;
    const click = comp.metrics.find(m => m.label === 'Click-through rate')!;
    expect([open.value, open.hint]).toEqual(['37.5%', '3 unique · 7 total opens. Unique opens ÷ delivered; counted only when images load.']);
    expect([click.value, click.hint]).toEqual(['25%', '2 unique · 5 total clicks. Unique clickers ÷ delivered.']);
  });
});
