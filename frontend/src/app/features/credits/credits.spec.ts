import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { AiUsageComponent } from './ai-usage.component';
import { PlatformUsageComponent } from './platform-usage.component';

const prov = (o: any = {}) => ({ provider: 'openai', name: 'OpenAI', groups: ['text', 'image'], usedFor: 'AI writing and images', keysUrl: 'https://k', billingUrl: 'https://b',
  settingFields: [{ key: 'model', label: 'Writing model', placeholder: 'gpt-4o-mini' }], connected: false, maskedKey: null, settings: {}, status: 'not_connected', statusMessage: null, checkedAt: null, ...o });
const providersResponse = (list: any[]) => ({ providers: list, textProviders: ['openai', 'groq'], imageProviders: ['openai', 'fal'], textProvider: null, imageProvider: null });
const daily = Array.from({ length: 30 }, (_, i) => ({ date: `2026-11-${String(i + 1).padStart(2, '0')}`, ai_text: i, ai_media: 0, voice_agent: 0, lead_discovery: 0, calls: 0, email: 0 }));
const services = [{ service: 'ai_text', label: 'AI writing', units: 'requests', why: 'Writing', providers: [], used: 435, byProvider: [{ service: 'ai_text', provider: 'OpenAI (gpt-4o)', quantity: 435 }] },
  { service: 'voice_agent', label: 'Mark voice agent', units: 'minutes', why: 'Live', providers: [], used: 12, byProvider: [] }];

describe('AiUsageComponent', () => {
  let f: ComponentFixture<AiUsageComponent>; let c: AiUsageComponent; let http: HttpTestingController;
  const el = () => f.nativeElement as HTMLElement;
  const button = (t: string) => Array.from(el().querySelectorAll('button')).find(b => b.textContent!.trim().startsWith(t)) as HTMLButtonElement | undefined;
  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [AiUsageComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
    f = TestBed.createComponent(AiUsageComponent); c = f.componentInstance;
    f.detectChanges();
  });
  afterEach(() => http.verify());

  it('warns when no AI writing account is connected; connecting sends the key once and never shows it again', () => {
    http.expectOne(r => r.url.endsWith('/workspace/ai-providers')).flush(providersResponse([prov(), prov({ provider: 'elevenlabs', name: 'ElevenLabs', groups: ['voice'], settingFields: [{ key: 'agentId', label: 'Agent ID', placeholder: 'agent_' }] })]));
    f.detectChanges();
    expect(el().textContent).toContain('No AI writing account connected');
    expect(el().textContent).toContain('Buy credit');
    button('Connect')!.click();
    f.detectChanges();
    c.draftKey = ' sk-test-ABCD ';
    c.draftSettings = { model: 'gpt-4o' };
    c.save(c.providers[0] as any);
    const put = http.expectOne(r => r.method === 'PUT' && r.url.endsWith('/workspace/ai-providers/openai'));
    expect(put.request.body).toEqual({ apiKey: 'sk-test-ABCD', settings: { model: 'gpt-4o' } });
    put.flush({ result: { status: 'connected', message: 'Connected.' }, ...providersResponse([prov({ connected: true, maskedKey: '••••ABCD', status: 'connected', settings: { model: 'gpt-4o' } })]) });
    http.expectOne(r => r.url.endsWith('/workspace/ai-providers') && r.params.get('balances') === '1').flush(providersResponse([prov({ connected: true, maskedKey: '••••ABCD', status: 'connected', settings: { model: 'gpt-4o' } })]));
    f.detectChanges();
    expect(c.draftKey).toBe('');
    expect(el().textContent).toContain('••••ABCD');
    expect(el().textContent).not.toContain('sk-test');
    expect(el().textContent).not.toContain('No AI writing account connected');
  });

  it('a refused key shows the provider\'s reason; usage shows each service this month and a 30-day chart', () => {
    http.expectOne(r => r.url.endsWith('/workspace/ai-providers')).flush(providersResponse([prov()]));
    c.edit(c.providers[0] as any);
    c.draftKey = 'sk-bad-1234';
    c.save(c.providers[0] as any);
    http.expectOne(r => r.method === 'PUT').flush({ error: 'OpenAI refused this key: Incorrect API key' }, { status: 400, statusText: 'Bad' });
    expect(c.formError).toContain('refused this key');
    c.showUsage();
    http.expectOne(r => r.url.endsWith('/workspace/usage')).flush({ month: '2026-11', services, daily });
    f.detectChanges();
    expect(el().textContent).toContain('Mark voice agent');
    expect(el().textContent).toContain('OpenAI (gpt-4o)');
    expect(el().querySelectorAll('.cr-bar').length).toBe(30);
    expect(el().querySelector('.cr-chart')!.getAttribute('aria-label')).toContain('435 requests');
  });
});

describe('PlatformUsageComponent', () => {
  let f: ComponentFixture<PlatformUsageComponent>; let c: PlatformUsageComponent; let http: HttpTestingController;
  const el = () => f.nativeElement as HTMLElement;
  beforeEach(() => {
    TestBed.configureTestingModule({ imports: [PlatformUsageComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
    f = TestBed.createComponent(PlatformUsageComponent); c = f.componentInstance;
    f.detectChanges();
    http.expectOne(r => r.url.endsWith('/platform/usage')).flush({ month: '2026-11', services: [{ service: 'ai_text', label: 'AI writing', units: 'requests' }],
      usage: [{ service: 'ai_text', label: 'AI writing', units: 'requests', provider: 'OpenAI (gpt-4o)', quantity: 120, workspaces: 3 }],
      workspaces: [{ id: 7, name: 'Acme', usage: { ai_text: 90 }, providers: [{ provider: 'openai', name: 'OpenAI', status: 'connected' }] }] });
    http.expectOne(r => r.url.endsWith('/platform/usage/providers')).flush({ providers: [{ key: 'telnyx', name: 'Telnyx', usedFor: 'Calls', status: 'ok', amount: 42.5, currency: 'USD', dashboard: 'https://t' }], checkedAt: new Date().toISOString() });
    f.detectChanges();
  });
  afterEach(() => http.verify());

  it('shows the platform accounts, usage by provider and each workspace\'s connected accounts; opens a workspace', () => {
    const text = el().textContent!;
    expect(text.replace(/\s+/g, '')).toContain('42.50USD');
    expect(text).toContain('Acme');
    expect(text).toContain('OpenAI');
    c.open(7);
    http.expectOne(r => r.url.endsWith('/platform/workspaces/7/usage')).flush({ workspace: { id: 7, name: 'Acme' }, providers: [{ provider: 'openai', name: 'OpenAI', usedFor: 'AI', status: 'connected', checkedAt: null }], services, daily });
    f.detectChanges();
    expect(el().querySelector('.pu-drawer')!.textContent).toContain('Connected accounts');
    expect(el().querySelectorAll('.pu-drawer .cr-bar').length).toBe(30);
  });
});
