import { ComponentFixture, TestBed } from '@angular/core/testing';
import { provideHttpClient } from '@angular/common/http';
import { HttpTestingController, provideHttpClientTesting } from '@angular/common/http/testing';
import { VideoStudioComponent } from './video-studio.component';

const vid = (o: any = {}) => ({ id: 10, assetType: 'video', url: '/m/v10.mp4', title: 'Promo', durationSeconds: 10, width: 1080, height: 1920, parentAssetId: null, edited: false, ...o });
const acct = (o: any = {}) => ({ id: 1, platformKey: 'instagram', displayName: 'Shop IG', accountTypeLabel: 'Instagram Business', status: 'connected', capabilities: { publish_video: { status: 'available' } }, ...o });

describe('VideoStudioComponent', () => {
  let f: ComponentFixture<VideoStudioComponent>; let c: VideoStudioComponent; let http: HttpTestingController;
  const el = () => f.nativeElement as HTMLElement;
  const start = (inputs: any = {}, opts: { videos?: any[]; requireApproval?: boolean; accounts?: any[] } = {}) => {
    TestBed.configureTestingModule({ imports: [VideoStudioComponent], providers: [provideHttpClient(), provideHttpClientTesting()] });
    http = TestBed.inject(HttpTestingController);
    f = TestBed.createComponent(VideoStudioComponent); c = f.componentInstance;
    Object.assign(c, inputs);
    f.detectChanges();
    http.expectOne(r => r.url.endsWith('/studio/capabilities')).flush({ capabilities: { video: { available: true, durations: [5, 10], aspects: ['16:9', '9:16', '1:1'] }, videoEditing: { available: true }, voice: { available: true } } });
    if (!inputs.campaignId) http.expectOne(r => r.url.endsWith('/social/campaigns')).flush({ campaigns: [{ id: 3, name: 'Summer' }] });
    http.expectOne(r => r.url.endsWith('/social/media') && r.params.get('type') === 'image').flush({ items: [{ id: 50, url: '/m/i.png', title: 'Logo' }] });
    http.expectOne(r => r.url.endsWith('/social/accounts')).flush({ accounts: opts.accounts || [acct(), acct({ id: 2, platformKey: 'linkedin', displayName: 'Co', capabilities: { publish_video: { status: 'missing_permission' } } })] });
    http.expectOne(r => r.url.endsWith('/social/settings')).flush({ settings: { requireApproval: !!opts.requireApproval } });
    http.expectOne(r => r.url.endsWith('/social/media') && r.params.get('type') === 'video').flush({ items: opts.videos || [vid(), vid({ id: 11, parentAssetId: 10, edited: true, durationSeconds: 8 })] });
    http.expectOne(r => r.url.endsWith('/social/media') && r.params.get('type') === 'audio').flush({ items: [] });
    f.detectChanges();
  };
  afterEach(() => http.verify());

  it('generates a video for a campaign; asks before an expensive one; follows it and opens the result in the editor', () => {
    start();
    spyOn(window, 'confirm').and.returnValue(true);
    c.gen = { ...c.gen, campaignId: 3, title: 'Reel', prompt: 'A van in the city', aspect: '9:16', durationSeconds: 5 };
    c.generate();
    const first = http.expectOne(r => r.url.endsWith('/studio/ai/video'));
    expect([first.request.body.campaignId, first.request.body.kind, first.request.body.confirm]).toEqual([3, 'reel', undefined]);
    first.flush({ code: 'CONFIRMATION_REQUIRED', details: { estimate: { credits: 55 } } }, { status: 409, statusText: 'x' });
    const again = http.expectOne(r => r.url.endsWith('/studio/ai/video'));
    expect(again.request.body.confirm).toBeTrue();
    expect(again.request.body.requestKey).toBe(first.request.body.requestKey, 'same click, same key: never charged twice');
    again.flush({ generation: { id: 7, kind: 'video', status: 'completed', assets: [{ id: 12, type: 'video', url: '/m/v12.mp4' }] } });
    http.expectOne(r => r.url.endsWith('/social/media') && r.params.get('type') === 'video').flush({ items: [vid({ id: 12, title: 'Reel' })] });
    expect(c.step).toBe('edit');
    expect(c.video.id).toBe(12);
  });

  it('edits on the timeline: trim, timed text with position, music; saves a new version with exactly those changes', () => {
    start();
    c.useVideo(c.videos[0]);
    f.detectChanges();
    expect(c.versions.map(v => v.id)).toEqual([10, 11], 'the original and its edit');
    expect(c.hasEdits).toBeFalse();
    c.setTrim('start', 1.04); c.setTrim('end', 9);
    expect([c.trimStart, c.trimEnd]).toEqual([1, 9]);
    c.now = 2; c.addCue();
    c.cues[0].text = 'Big sale'; c.cues[0].position = 'top'; c.cues[0].style = 'title';
    c.now = 3; expect(c.liveCues.map(x => x.text)).toEqual(['Big sale'], 'shown over the preview at the playhead');
    c.cues[0].end = 0.5;
    expect(c.editProblem).toContain('end after its start');
    c.cues[0].end = 3;
    c.edit.musicAssetId = 60;
    c.saveEdit();
    const req = http.expectOne(r => r.url.endsWith('/studio/ai/video-edit'));
    const b = req.request.body;
    expect([b.assetId, b.start, b.end, b.musicAssetId, b.replace]).toEqual([10, 1, 9, 60, null]);
    expect(b.subtitles).toEqual([{ start: 1, end: 3, text: 'Big sale', position: 'top', style: 'title' }]);
    req.flush({ generation: { id: 8, kind: 'video_edit', status: 'queued', assets: [] } });
    expect(c.job?.status).toBe('queued');
  });

  it('publishes to the chosen accounts (only those that can post videos) now, or sends for approval when the workspace requires it', () => {
    start();
    c.useVideo(c.videos[0]);
    c.go('publish');
    f.detectChanges();
    expect(c.canVideo(c.accounts[1])).toBeFalse();
    expect(el().textContent).toContain('Reconnect to allow video posts');
    c.togglePick(1);
    c.pub.caption = 'New reel';
    c.publish();
    const compose = http.expectOne(r => r.url.endsWith('/content/compose'));
    expect(compose.request.body.base.mediaAssetIds).toEqual([10]);
    expect(compose.request.body.targets).toEqual([{ accountId: 1 }]);
    compose.flush({ items: [{ content: { id: 90, socialAccountId: 1 }, validation: { problems: [], warnings: [] } }] });
    http.expectOne(r => r.url.endsWith('/content/90/publish-now')).flush({ job: {} });
    expect(c.results).toEqual([{ name: '📸 Shop IG', ok: true, message: 'publishing now (see Published Posts)' }]);
  });

  it('with approval required: sends for approval; a platform problem keeps the post as a draft; in a campaign the video can be attached to the planned post', () => {
    start({ campaignId: 3, contentItemId: 44 }, { requireApproval: true });
    c.useVideo(c.videos[0]);
    c.go('publish');
    c.togglePick(1);
    c.publish();
    http.expectOne(r => r.url.endsWith('/content/compose')).flush({ items: [{ content: { id: 91, socialAccountId: 1 }, validation: { problems: [] } }] });
    http.expectOne(r => r.url.endsWith('/content/91/submit')).flush({ content: {} });
    expect(c.results[0].message).toBe('sent for approval');
    c.publish();
    http.expectOne(r => r.url.endsWith('/content/compose')).flush({ items: [{ content: { id: 92, socialAccountId: 1 }, validation: { problems: ['Instagram videos must be 3 to 90 seconds.'] } }] });
    expect(c.results[0].ok).toBeFalse();
    expect(c.results[0].message).toContain('saved as a draft');
    let attached: any = null;
    c.attached.subscribe(x => attached = x);
    c.attachToPost();
    const patch = http.expectOne(r => r.method === 'PATCH' && r.url.endsWith('/content/44'));
    expect(patch.request.body.mediaAssetIds).toEqual([10]);
    patch.flush({ content: {} });
    expect(attached).toEqual({ contentItemId: 44, assetId: 10 });
  });
});
