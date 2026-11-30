import { Component, ElementRef, EventEmitter, HostListener, Input, OnDestroy, OnInit, Output, ViewChild } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { HttpEventType } from '@angular/common/http';
import { forkJoin, of } from 'rxjs';
import { catchError } from 'rxjs/operators';
import { SocialApiService } from './social-api.service';
import { Generation, StudioApiService, requestKey } from './studio-api.service';

const POLL_MS = 4000;
const err = (e: any): string => e?.error?.error || e?.message || 'Something went wrong.';
type Step = 'create' | 'edit' | 'publish';
export interface Cue { start: number; end: number; text: string; position: 'top' | 'middle' | 'bottom'; style: 'caption' | 'title'; }
const round = (n: number) => Math.round(n * 10) / 10;

/**
 * Video Studio: generate a video with AI (or take one from the library), edit it on a timeline (trim, timed text,
 * voice-over, music, intro/outro cards, a replaced scene) into new versions, and publish or schedule it on the
 * connected accounts (or attach it to a campaign post). Editing runs on the server with FFmpeg; every save is a
 * new version and the original is kept.
 */
@Component({
  selector: 'app-video-studio',
  standalone: true,
  imports: [CommonModule, FormsModule],
  styleUrls: ['./social-shared.css', './studio.css', './video-studio.component.css'],
  template: `
  <section class="vs" [class.vs-embedded]="embedded">
    <header class="vs-head">
      <div>
        <h2>🎬 Video Studio</h2>
        <p class="muted small">Create a video with AI or from your library, edit it, then publish it. Every edit is saved as a new version; the original is kept.</p>
      </div>
      <div class="vs-head-side">
        <button *ngIf="embedded" type="button" class="btn btn-secondary btn-sm" (click)="closed.emit()">Close</button>
      </div>
    </header>

    <nav class="vs-steps" aria-label="Steps">
      <button type="button" [class.on]="step === 'create'" (click)="go('create')"><b>1</b> Create</button>
      <span aria-hidden="true">›</span>
      <button type="button" [class.on]="step === 'edit'" [disabled]="!video" (click)="go('edit')"><b>2</b> Edit</button>
      <span aria-hidden="true">›</span>
      <button type="button" [class.on]="step === 'publish'" [disabled]="!video" (click)="go('publish')"><b>3</b> Publish</button>
    </nav>

    <div class="banner warn" *ngIf="error" role="alert">{{ error }} <button type="button" class="link-btn" (click)="error = ''">Dismiss</button></div>

    <!-- ============================================================ 1. Create -->
    <div *ngIf="step === 'create'" class="vs-create">
      <div class="vs-tabs" role="tablist">
        <button type="button" role="tab" [class.on]="source === 'ai'" (click)="source = 'ai'">✨ Generate with AI</button>
        <button type="button" role="tab" [class.on]="source === 'presenter'" (click)="openPresenter()">🧑‍💼 Presenter video</button>
        <button type="button" role="tab" [class.on]="source === 'library'" (click)="source = 'library'; loadLibrary()">🗂️ From library or upload</button>
      </div>

      <!-- AI -->
      <form *ngIf="source === 'ai'" class="vs-card vs-form" (ngSubmit)="generate()">
        <div class="banner" *ngIf="caps && !caps.video?.available">🔑 {{ caps.video?.reason || 'AI video is not available.' }}</div>
        <label *ngIf="!campaignId">Campaign (its product is the video's subject)
          <select class="hud-input" name="cmp" [(ngModel)]="gen.campaignId" required>
            <option [ngValue]="null">Choose a campaign…</option>
            <option *ngFor="let c of campaigns" [ngValue]="c.id">{{ c.name }}</option>
          </select></label>
        <label>Title <input class="hud-input" name="title" [(ngModel)]="gen.title" maxlength="200" placeholder="e.g. Summer sale reel" required /></label>
        <label class="vs-wide">What happens in the video
          <textarea class="hud-textarea" name="prompt" rows="3" [(ngModel)]="gen.prompt" maxlength="2000" placeholder="e.g. The app on a phone, a delivery van moving through the city, happy shop owner" required></textarea></label>
        <div class="vs-row">
          <label>Format
            <select class="hud-input" name="aspect" [(ngModel)]="gen.aspect">
              <option *ngFor="let a of aspects" [value]="a.key" [disabled]="!aspectOk(a.key)">{{ a.label }}</option>
            </select></label>
          <label>Length
            <select class="hud-input" name="dur" [(ngModel)]="gen.durationSeconds">
              <option *ngFor="let d of durations" [ngValue]="d">{{ d }} seconds</option>
            </select></label>
          <label>Mood
            <select class="hud-input" name="mood" [(ngModel)]="gen.mood">
              <option *ngFor="let m of moods" [value]="m">{{ m === 'auto' ? 'Automatic' : (m | titlecase) }}</option>
            </select></label>
          <label>Camera
            <select class="hud-input" name="cam" [(ngModel)]="gen.camera">
              <option *ngFor="let c of cameras" [value]="c">{{ c === 'auto' ? 'Automatic' : c.replace('_', ' ') }}</option>
            </select></label>
        </div>
        <div class="vs-wide">
          <span class="small">Starting image <span class="muted">(optional: the video animates it; otherwise one is created)</span></span>
          <div class="vs-picks">
            <button type="button" class="vs-pick none" [class.on]="!gen.imageAssetId" (click)="gen.imageAssetId = null">Automatic</button>
            <button type="button" class="vs-pick" *ngFor="let i of images | slice:0:24" [class.on]="gen.imageAssetId === i.id" (click)="gen.imageAssetId = i.id" [title]="i.title"><img [src]="i.url" alt="" loading="lazy" /></button>
          </div>
        </div>
        <div class="vs-actions vs-wide">
          <button type="submit" class="btn btn-primary" [disabled]="busy || !canGenerate()">{{ busy ? 'Starting…' : '✨ Generate video' }}</button>
          <span class="muted small">Uses your video provider's credit. You will see the estimate first for longer videos.</span>
        </div>
      </form>

      <!-- Presenter video (HeyGen) -->
      <div *ngIf="source === 'presenter'" class="vs-card vs-pres">
        <div class="banner" *ngIf="caps && !caps.presenter?.available">🔑 {{ caps.presenter?.reason || 'Presenter videos are not available.' }}</div>
        <p class="muted small">A presenter speaks your script to camera, scene by scene, like short promotional videos. Choose the presenter and voice, write or edit the script, and add your logo, captions, music and an end card.</p>

        <div class="vs-row">
          <label *ngIf="!campaignId">Campaign
            <select class="hud-input" [(ngModel)]="pres.campaignId"><option [ngValue]="null">Choose…</option><option *ngFor="let c of campaigns" [ngValue]="c.id">{{ c.name }}</option></select></label>
          <label>Language
            <select class="hud-input" [(ngModel)]="pres.language"><option *ngFor="let l of languages" [value]="l">{{ l }}</option></select></label>
          <label>Length
            <select class="hud-input" [(ngModel)]="pres.seconds"><option [ngValue]="20">About 20 s</option><option [ngValue]="30">About 30 s</option><option [ngValue]="45">About 45 s</option><option [ngValue]="60">About 60 s</option></select></label>
          <label>Scenes
            <select class="hud-input" [(ngModel)]="pres.sceneCount"><option *ngFor="let n of [1,2,3,4,5,6]" [ngValue]="n">{{ n }}</option></select></label>
          <label>Format
            <select class="hud-input" [(ngModel)]="pres.aspect"><option value="9:16">9:16 · Reels, Shorts</option><option value="16:9">16:9 · YouTube</option><option value="1:1">1:1 · Feed</option></select></label>
        </div>

        <!-- Presenter and voice for all scenes -->
        <div class="vs-pres-default">
          <button type="button" class="vs-avatar-btn" (click)="pickAvatarFor = -1" [disabled]="!presOpts">
            <img *ngIf="avatarOf(pres.avatarId)?.image" [src]="avatarOf(pres.avatarId)!.image" alt="" />
            <span *ngIf="!avatarOf(pres.avatarId)?.image">🧑‍💼</span>
          </button>
          <div class="vs-pres-default-body">
            <b>{{ avatarOf(pres.avatarId)?.name || 'Choose a presenter' }}</b>
            <span class="muted small">Used for every scene unless you change a scene.</span>
            <div class="vs-cue-row">
              <button type="button" class="btn btn-secondary btn-sm" (click)="pickAvatarFor = -1" [disabled]="!presOpts">{{ pres.avatarId ? 'Change presenter' : 'Choose presenter' }}</button>
              <select class="hud-input small-select" [(ngModel)]="pres.voiceId" (ngModelChange)="applyVoiceToAll()" [disabled]="!presOpts" aria-label="Voice">
                <option [ngValue]="null">Choose a voice…</option>
                <option *ngFor="let v of voicesFor(pres.language)" [ngValue]="v.id">{{ v.name }} · {{ v.language }}{{ v.gender ? ' · ' + v.gender : '' }}</option>
              </select>
              <button type="button" class="link-btn small" *ngIf="voiceOf(pres.voiceId)?.preview" (click)="playVoice(pres.voiceId)">▶ Listen</button>
            </div>
          </div>
          <span class="muted small" *ngIf="presLoading">Loading presenters…</span>
        </div>

        <!-- Script -->
        <div class="vs-pres-script-head">
          <b>Script</b>
          <div class="vs-cue-row">
            <input class="hud-input" [(ngModel)]="pres.instruction" maxlength="500" placeholder="Optional: what to stress (e.g. free demo this week)" />
            <button type="button" class="btn btn-primary btn-sm" (click)="writeScript()" [disabled]="busy || !(campaignId || pres.campaignId)">{{ busy ? 'Writing…' : '✨ Write with Mark' }}</button>
            <button type="button" class="btn btn-secondary btn-sm" (click)="addScene()" [disabled]="pres.scenes.length >= 8">＋ Add scene</button>
          </div>
        </div>
        <p class="muted small" *ngIf="!pres.scenes.length">Let Mark write the script from your campaign's product, or add scenes and write your own.</p>
        <div class="vs-scene" *ngFor="let sc of pres.scenes; let i = index">
          <div class="vs-scene-side">
            <span class="vs-scene-n">{{ i + 1 }}</span>
            <button type="button" class="vs-avatar-btn sm" (click)="pickAvatarFor = i" [title]="'Presenter for scene ' + (i + 1)">
              <img *ngIf="avatarOf(sc.avatarId || pres.avatarId)?.image" [src]="avatarOf(sc.avatarId || pres.avatarId)!.image" alt="" /><span *ngIf="!avatarOf(sc.avatarId || pres.avatarId)?.image">🧑‍💼</span>
            </button>
          </div>
          <div class="vs-scene-body">
            <textarea class="hud-textarea" rows="2" [(ngModel)]="sc.text" maxlength="1500" placeholder="What the presenter says in this scene"></textarea>
            <div class="vs-cue-row">
              <small class="muted">{{ wordsOf(sc.text) }} words · about {{ secondsOf(sc.text) }} s</small>
              <select class="hud-input small-select" [(ngModel)]="sc.voiceId" aria-label="Voice for this scene">
                <option [ngValue]="null">Same voice</option>
                <option *ngFor="let v of voicesFor(pres.language)" [ngValue]="v.id">{{ v.name }}</option>
              </select>
              <span class="small">Background</span>
              <input type="color" [(ngModel)]="sc.backgroundColor" [disabled]="!!sc.backgroundAssetId" aria-label="Background colour" />
              <select class="hud-input small-select" [(ngModel)]="sc.backgroundAssetId" aria-label="Background image">
                <option [ngValue]="null">Colour</option>
                <option *ngFor="let im of images" [ngValue]="im.id">{{ im.title || 'Image ' + im.id }}</option>
              </select>
              <small class="muted" *ngIf="sc.visual">💡 {{ sc.visual }}</small>
              <button type="button" class="link-btn small" (click)="moveScene(i, -1)" [disabled]="i === 0" aria-label="Move up">↑</button>
              <button type="button" class="link-btn small" (click)="moveScene(i, 1)" [disabled]="i === pres.scenes.length - 1" aria-label="Move down">↓</button>
              <button type="button" class="link-btn small warn-text" (click)="pres.scenes.splice(i, 1)">Remove</button>
            </div>
          </div>
        </div>
        <small class="muted" *ngIf="pres.scenes.length">Total about {{ totalSeconds }} s</small>

        <!-- Finishing -->
        <div class="vs-pres-extras">
          <label class="small"><input type="checkbox" [(ngModel)]="pres.wordCaptions" /> <b>Word-by-word captions</b> <span class="muted">(yellow highlighted words)</span></label>
          <div>
            <span class="small"><b>Logo</b></span>
            <div class="vs-picks">
              <button type="button" class="vs-pick none" [class.on]="!pres.logoAssetId" (click)="pres.logoAssetId = null">None</button>
              <button type="button" class="vs-pick" *ngFor="let i of images | slice:0:24" [class.on]="pres.logoAssetId === i.id" (click)="pres.logoAssetId = i.id" [title]="i.title"><img [src]="i.url" alt="" loading="lazy" /></button>
            </div>
            <select *ngIf="pres.logoAssetId" class="hud-input small-select" [(ngModel)]="pres.logoPosition" aria-label="Logo position">
              <option value="top-right">Top right</option><option value="top-left">Top left</option><option value="bottom-right">Bottom right</option><option value="bottom-left">Bottom left</option>
            </select>
          </div>
          <div class="vs-cue-row">
            <label class="small">Music
              <select class="hud-input small-select" [(ngModel)]="pres.musicAssetId"><option [ngValue]="null">None</option><option *ngFor="let m of music" [ngValue]="m.id">{{ m.title || m.originalName }}</option></select></label>
            <label class="small" *ngIf="pres.musicAssetId">Volume <input type="range" min="0" max="0.6" step="0.05" [(ngModel)]="pres.musicVolume" /></label>
            <label class="small">End card
              <select class="hud-input small-select" [(ngModel)]="pres.endCardAssetId"><option [ngValue]="null">None</option><option *ngFor="let im of images" [ngValue]="im.id">{{ im.title || 'Image ' + im.id }}</option></select></label>
            <label class="small" *ngIf="pres.endCardAssetId">Seconds <input class="hud-input" type="number" min="1" max="8" [(ngModel)]="pres.endCardSeconds" style="width:64px" /></label>
          </div>
        </div>
        <p class="warn-text small" *ngIf="presProblem && pres.scenes.length">{{ presProblem }}</p>
        <div class="vs-actions">
          <button type="button" class="btn btn-primary" (click)="createPresenter()" [disabled]="busy || !!presProblem || !caps?.presenter?.available">{{ busy ? 'Starting…' : '🎬 Create presenter video' }}</button>
          <span class="muted small">Uses your HeyGen credit. Usually 2 to 10 minutes; you can leave this page.</span>
        </div>
      </div>

      <!-- Presenter picker -->
      <div class="vs-modal-backdrop" *ngIf="pickAvatarFor !== null" (click)="pickAvatarFor = null">
        <div class="vs-modal" role="dialog" aria-modal="true" aria-label="Choose a presenter" (click)="$event.stopPropagation()">
          <div class="vs-modal-head">
            <b>Choose a presenter{{ pickAvatarFor >= 0 ? ' for scene ' + (pickAvatarFor + 1) : '' }}</b>
            <input class="hud-input" [(ngModel)]="avatarQuery" placeholder="Search by name" />
            <select class="hud-input small-select" [(ngModel)]="avatarGender"><option value="">Everyone</option><option value="female">Women</option><option value="male">Men</option></select>
            <button type="button" class="btn btn-secondary btn-sm" (click)="pickAvatarFor = null">Close</button>
          </div>
          <p class="muted small">Your own presenters (made in HeyGen from your photo or a short recording) are listed first.</p>
          <div class="vs-avatar-grid">
            <button type="button" *ngIf="pickAvatarFor >= 0" class="vs-avatar-card" (click)="chooseAvatar(null)"><span class="vs-avatar-ph">↺</span><b>Same as the video</b></button>
            <button type="button" class="vs-avatar-card" *ngFor="let a of filteredAvatars" [class.on]="a.id === (pickAvatarFor >= 0 ? pres.scenes[pickAvatarFor]?.avatarId : pres.avatarId)" (click)="chooseAvatar(a)">
              <img *ngIf="a.image" [src]="a.image" alt="" loading="lazy" /><span *ngIf="!a.image" class="vs-avatar-ph">🧑‍💼</span>
              <b>{{ a.name }}</b><small class="muted">{{ a.type === 'talking_photo' ? 'Your photo' : (a.gender || '') }}</small>
            </button>
          </div>
        </div>
      </div>

      <!-- Library -->
      <div *ngIf="source === 'library'" class="vs-card">
        <div class="vs-lib-head">
          <span class="small muted">Choose a video to edit and publish.</span>
          <label class="btn btn-secondary btn-sm vs-upload">⬆ Upload video<input type="file" accept="video/mp4,video/quicktime,video/webm" (change)="upload($event)" hidden /></label>
        </div>
        <div class="vs-progress" *ngIf="uploadPct !== null"><i [style.width.%]="uploadPct"></i><span>Uploading {{ uploadPct }}%</span></div>
        <p class="muted" *ngIf="libraryLoaded && !rootVideos.length">No videos yet. Upload one or generate one with AI.</p>
        <div class="vs-lib">
          <button type="button" class="vs-lib-item" *ngFor="let v of rootVideos" (click)="useVideo(v)">
            <video [src]="v.url" preload="metadata" muted playsinline></video>
            <b>{{ v.title || v.originalName || 'Video' }}</b>
            <small class="muted">{{ v.durationSeconds ? (v.durationSeconds | number:'1.0-0') + ' s' : '' }} {{ v.width && v.height ? '· ' + v.width + '×' + v.height : '' }}{{ versionsOf(v).length > 1 ? ' · ' + versionsOf(v).length + ' versions' : '' }}</small>
          </button>
        </div>
      </div>

      <!-- A generation in progress -->
      <div class="vs-card vs-job" *ngIf="job">
        <div class="vs-job-head"><b>{{ job.kind === 'video_edit' ? 'Saving your edit' : job.kind === 'presenter' ? 'Creating your presenter video' : 'Creating your video' }}</b><span class="status-pill">{{ statusText(job) }}</span></div>
        <div class="vs-progress" *ngIf="job.status === 'queued' || job.status === 'processing'"><i [style.width.%]="jobPct(job)"></i><span>{{ job.kind === 'video' ? 'AI video usually takes 1 to 3 minutes. You can leave this page.' : job.kind === 'presenter' ? 'Presenter videos usually take 2 to 10 minutes. You can leave this page; it appears in the library when ready.' : 'Usually under a minute.' }}</span></div>
        <p class="warn-text small" *ngIf="job.status === 'failed'">{{ job.error }} <button type="button" class="link-btn" (click)="retry(job)">Try again</button></p>
      </div>
    </div>

    <!-- ============================================================ 2. Edit -->
    <div *ngIf="step === 'edit' && video" class="vs-edit">
      <div class="vs-stage">
        <div class="vs-player" [style.aspect-ratio]="ratio(video)">
          <video #player [src]="video.url" playsinline (timeupdate)="onTime()" (loadedmetadata)="onMeta()" (play)="playing = true" (pause)="playing = false" (click)="toggle()"></video>
          <div class="vs-overlay" *ngFor="let c of liveCues" [ngClass]="['pos-' + c.position, 'sty-' + c.style]">{{ c.text }}</div>
        </div>
        <div class="vs-controls">
          <button type="button" class="btn btn-secondary btn-sm" (click)="toggle()" [attr.aria-label]="playing ? 'Pause' : 'Play'">{{ playing ? '⏸' : '▶' }}</button>
          <span class="vs-time">{{ clock(now) }} / {{ clock(duration) }}</span>
          <span class="muted small">Trimmed: {{ clock(trimEnd - trimStart) }}</span>
          <label class="small vs-loop"><input type="checkbox" [(ngModel)]="loopTrim" /> Loop the trimmed part</label>
        </div>

        <!-- Timeline -->
        <div class="vs-timeline" #timeline (pointerdown)="seekFrom($event)" role="slider" [attr.aria-valuenow]="now" aria-valuemin="0" [attr.aria-valuemax]="duration" aria-label="Timeline" tabindex="0" (keydown)="timelineKey($event)">
          <div class="vs-tl-out" [style.width.%]="pct(trimStart)"></div>
          <div class="vs-tl-out right" [style.left.%]="pct(trimEnd)"></div>
          <div class="vs-tl-in" [style.left.%]="pct(trimStart)" [style.width.%]="pct(trimEnd) - pct(trimStart)"></div>
          <div class="vs-tl-cue" *ngFor="let c of cues; let i = index" [class.sel]="i === cueSel" [style.left.%]="pct(trimStart + c.start)" [style.width.%]="Math.max(0.8, pct(trimStart + c.end) - pct(trimStart + c.start))" (pointerdown)="selectCue(i, $event)" [title]="c.text"></div>
          <div class="vs-tl-replace" *ngIf="hasReplace" [style.left.%]="pct(trimStart + +edit.replaceStart)" [style.width.%]="pct(trimStart + +edit.replaceEnd) - pct(trimStart + +edit.replaceStart)" title="Replaced scene"></div>
          <div class="vs-tl-handle" [style.left.%]="pct(trimStart)" (pointerdown)="grab('start', $event)" aria-label="Trim start" title="Drag to trim the start"></div>
          <div class="vs-tl-handle" [style.left.%]="pct(trimEnd)" (pointerdown)="grab('end', $event)" aria-label="Trim end" title="Drag to trim the end"></div>
          <div class="vs-tl-head" [style.left.%]="pct(now)"></div>
        </div>
        <div class="vs-tl-axis"><span>0:00</span><span>{{ clock(duration / 2) }}</span><span>{{ clock(duration) }}</span></div>
        <div class="vs-trim-btns">
          <button type="button" class="btn btn-secondary btn-sm" (click)="setTrim('start', now)">⇤ Start here</button>
          <button type="button" class="btn btn-secondary btn-sm" (click)="setTrim('end', now)">End here ⇥</button>
          <button type="button" class="btn btn-secondary btn-sm" (click)="trimStart = 0; trimEnd = duration" [disabled]="!trimmed">Reset trim</button>
        </div>

        <!-- Versions -->
        <div class="vs-versions" *ngIf="versions.length > 1">
          <span class="small muted">Versions</span>
          <button type="button" *ngFor="let v of versions; let i = index" class="chip" [class.on]="v.id === video.id" (click)="switchVersion(v)">{{ i === 0 ? 'Original' : 'Edit ' + i }}<small class="muted"> {{ v.durationSeconds | number:'1.0-0' }}s</small></button>
        </div>
      </div>

      <aside class="vs-panel">
        <div class="banner warn" *ngIf="caps && !caps.videoEditing?.available">🛠 {{ caps.videoEditing?.reason }}</div>
        <div class="vs-tabs small-tabs" role="tablist">
          <button type="button" role="tab" *ngFor="let t of editTabs" [class.on]="editTab === t.key" (click)="editTab = t.key">{{ t.label }}</button>
        </div>

        <!-- Text -->
        <div *ngIf="editTab === 'text'" class="vs-pane">
          <button type="button" class="btn btn-primary btn-sm" (click)="addCue()">＋ Add text at {{ clock(Math.max(0, now - trimStart)) }}</button>
          <p class="muted small" *ngIf="!cues.length">Captions and titles appear on the video at the times you set. Times are on the trimmed video.</p>
          <div class="vs-cue" *ngFor="let c of cues; let i = index" [class.sel]="i === cueSel" (click)="cueSel = i">
            <input class="hud-input" [(ngModel)]="c.text" [name]="'ct' + i" maxlength="200" placeholder="Text" />
            <div class="vs-cue-row">
              <label class="small">From <input class="hud-input" type="number" step="0.1" min="0" [(ngModel)]="c.start" [name]="'cs' + i" /></label>
              <button type="button" class="link-btn small" (click)="c.start = round(Math.max(0, now - trimStart)); $event.stopPropagation()" title="Set to the playhead">⏱</button>
              <label class="small">to <input class="hud-input" type="number" step="0.1" min="0" [(ngModel)]="c.end" [name]="'ce' + i" /></label>
              <button type="button" class="link-btn small" (click)="c.end = round(Math.max(0, now - trimStart)); $event.stopPropagation()" title="Set to the playhead">⏱</button>
            </div>
            <div class="vs-cue-row">
              <select class="hud-input small-select" [(ngModel)]="c.position" [name]="'cp' + i"><option value="bottom">Bottom</option><option value="middle">Middle</option><option value="top">Top</option></select>
              <select class="hud-input small-select" [(ngModel)]="c.style" [name]="'cy' + i"><option value="caption">Caption</option><option value="title">Title (large)</option></select>
              <button type="button" class="link-btn small" (click)="seekTo(trimStart + c.start)">▶ Play from here</button>
              <button type="button" class="link-btn small warn-text" (click)="cues.splice(i, 1); cueSel = -1">Delete</button>
            </div>
          </div>
          <details class="vs-script">
            <summary class="small">Make captions from a script</summary>
            <textarea class="hud-textarea" rows="3" [(ngModel)]="script" placeholder="One sentence per caption"></textarea>
            <button type="button" class="btn btn-secondary btn-sm" (click)="captionsFromScript()" [disabled]="!script.trim()">Spread over the video</button>
          </details>
        </div>

        <!-- Sound -->
        <div *ngIf="editTab === 'sound'" class="vs-pane">
          <label>Voice-over (spoken by your ElevenLabs voice)
            <textarea class="hud-textarea" rows="3" [(ngModel)]="edit.voiceOver" maxlength="2000" [disabled]="!caps?.voice?.available" placeholder="What the narrator says"></textarea></label>
          <p class="muted small" *ngIf="caps && !caps.voice?.available">{{ caps.voice?.reason }}</p>
          <div class="vs-cue-row" *ngIf="edit.voiceOver">
            <label class="small"><input type="radio" name="vm" value="mix" [(ngModel)]="edit.voiceMode" /> Mix with the video's sound</label>
            <label class="small"><input type="radio" name="vm" value="replace" [(ngModel)]="edit.voiceMode" /> Replace the sound</label>
          </div>
          <button type="button" class="link-btn small" *ngIf="edit.voiceOver" (click)="script = edit.voiceOver; captionsFromScript()">Also add it as captions</button>
          <label>Background music
            <select class="hud-input" [(ngModel)]="edit.musicAssetId">
              <option [ngValue]="null">None</option>
              <option *ngFor="let m of music" [ngValue]="m.id">{{ m.title || m.originalName }}</option>
            </select></label>
          <label class="btn btn-secondary btn-sm vs-upload">⬆ Upload music (MP3)<input type="file" accept="audio/mpeg" (change)="uploadMusic($event)" hidden /></label>
          <label *ngIf="edit.musicAssetId" class="small">Music volume {{ (edit.musicVolume * 100) | number:'1.0-0' }}%
            <input type="range" min="0" max="1" step="0.05" [(ngModel)]="edit.musicVolume" /></label>
        </div>

        <!-- Cards -->
        <div *ngIf="editTab === 'cards'" class="vs-pane">
          <p class="muted small">An image shown before or after the video, such as your logo or an offer poster.</p>
          <ng-container *ngFor="let k of ['intro', 'outro']">
            <span class="small"><b>{{ k === 'intro' ? 'Intro' : 'Outro' }} card</b></span>
            <div class="vs-picks">
              <button type="button" class="vs-pick none" [class.on]="!edit[k + 'AssetId']" (click)="edit[k + 'AssetId'] = null">None</button>
              <button type="button" class="vs-pick" *ngFor="let i of images | slice:0:18" [class.on]="edit[k + 'AssetId'] === i.id" (click)="edit[k + 'AssetId'] = i.id" [title]="i.title"><img [src]="i.url" alt="" loading="lazy" /></button>
            </div>
            <label class="small" *ngIf="edit[k + 'AssetId']">Seconds <input class="hud-input" type="number" min="0.5" max="10" step="0.5" [(ngModel)]="edit[k + 'Seconds']" /></label>
          </ng-container>
        </div>

        <!-- Replace a scene -->
        <div *ngIf="editTab === 'scene'" class="vs-pane">
          <p class="muted small">Swap part of the video for another clip (stretched or cut to fit). The sound continues underneath.</p>
          <div class="vs-cue-row">
            <label class="small">From <input class="hud-input" type="number" min="0" step="0.1" [(ngModel)]="edit.replaceStart" /></label>
            <button type="button" class="link-btn small" (click)="edit.replaceStart = round(Math.max(0, now - trimStart))">⏱</button>
            <label class="small">to <input class="hud-input" type="number" min="0" step="0.1" [(ngModel)]="edit.replaceEnd" /></label>
            <button type="button" class="link-btn small" (click)="edit.replaceEnd = round(Math.max(0, now - trimStart))">⏱</button>
          </div>
          <label>Clip
            <select class="hud-input" [(ngModel)]="edit.replaceAssetId">
              <option [ngValue]="null">None</option>
              <option *ngFor="let v of otherVideos" [ngValue]="v.id">{{ v.title || v.originalName }}</option>
            </select></label>
        </div>

        <div class="vs-save">
          <p class="warn-text small" *ngIf="editProblem">{{ editProblem }}</p>
          <button type="button" class="btn btn-primary" (click)="saveEdit()" [disabled]="busy || !hasEdits || !!editProblem || !caps?.videoEditing?.available">{{ busy ? 'Saving…' : '💾 Save as new version' }}</button>
          <button type="button" class="btn btn-secondary" (click)="go('publish')">Next: publish ›</button>
        </div>
        <div class="vs-card vs-job" *ngIf="job && job.kind === 'video_edit'">
          <div class="vs-job-head"><b>Saving your edit</b><span class="status-pill">{{ statusText(job) }}</span></div>
          <div class="vs-progress" *ngIf="job.status === 'queued' || job.status === 'processing'"><i [style.width.%]="jobPct(job)"></i></div>
          <p class="warn-text small" *ngIf="job.status === 'failed'">{{ job.error }} <button type="button" class="link-btn" (click)="retry(job)">Try again</button></p>
        </div>
      </aside>
    </div>

    <!-- ============================================================ 3. Publish -->
    <div *ngIf="step === 'publish' && video" class="vs-publish">
      <div class="vs-pub-preview">
        <div class="vs-player" [style.aspect-ratio]="ratio(video)"><video [src]="video.url" controls playsinline></video></div>
        <small class="muted">{{ video.title }} · {{ video.durationSeconds | number:'1.0-0' }} s{{ video.edited ? ' · edited' : '' }}</small>
      </div>
      <div class="vs-card vs-form">
        <ng-container *ngIf="contentItemId">
          <div class="banner">This video is for a planned campaign post. Attach it to the post, then review, approve and schedule it in the campaign as usual.</div>
          <div class="vs-actions vs-wide">
            <button type="button" class="btn btn-primary" (click)="attachToPost()" [disabled]="busy">{{ busy ? 'Attaching…' : '📎 Use in the campaign post' }}</button>
            <span class="muted small">or publish it on its own below.</span>
          </div>
          <hr class="vs-wide" />
        </ng-container>
        <label class="vs-wide">Caption <textarea class="hud-textarea" rows="4" [(ngModel)]="pub.caption" maxlength="5000" placeholder="What the post says"></textarea></label>
        <label class="vs-wide">Hashtags <input class="hud-input" [(ngModel)]="pub.hashtags" placeholder="#sale #newlaunch" /></label>
        <label *ngIf="pickedPlatforms.includes('youtube')">YouTube title <input class="hud-input" [(ngModel)]="pub.title" maxlength="100" /></label>
        <label *ngIf="pickedPlatforms.includes('youtube')">YouTube visibility
          <select class="hud-input" [(ngModel)]="pub.privacy"><option value="public">Public</option><option value="unlisted">Unlisted</option><option value="private">Private</option></select></label>

        <div class="vs-wide">
          <span class="small"><b>Post to</b></span>
          <p class="muted small" *ngIf="!accounts.length">No accounts connected. Connect them in Connected Accounts.</p>
          <div class="vs-accts">
            <label class="vs-acct" *ngFor="let a of accounts" [class.off]="!canVideo(a)" [title]="canVideo(a) ? '' : videoReason(a)">
              <input type="checkbox" [disabled]="!canVideo(a)" [checked]="picked.includes(a.id)" (change)="togglePick(a.id)" />
              <span>{{ icon(a.platformKey) }} {{ a.displayName }}</span>
              <small class="muted">{{ canVideo(a) ? a.accountTypeLabel : videoReason(a) }}</small>
            </label>
          </div>
        </div>

        <div class="vs-wide vs-when">
          <label class="small" *ngIf="!requireApproval"><input type="radio" name="when" value="now" [(ngModel)]="pub.when" /> Publish now</label>
          <label class="small" *ngIf="!requireApproval"><input type="radio" name="when" value="schedule" [(ngModel)]="pub.when" /> Schedule</label>
          <input *ngIf="!requireApproval && pub.when === 'schedule'" class="hud-input" type="datetime-local" [(ngModel)]="pub.at" />
          <span class="small" *ngIf="requireApproval">✅ Your workspace needs approval before posts go out: this is sent for approval, then scheduled from the queue.</span>
        </div>
        <div class="vs-actions vs-wide">
          <button type="button" class="btn btn-primary" (click)="publish()" [disabled]="busy || !picked.length || (pub.when === 'schedule' && !pub.at && !requireApproval)">
            {{ busy ? 'Working…' : requireApproval ? '📨 Send for approval' : pub.when === 'now' ? '🚀 Publish now' : '🗓 Schedule' }}</button>
          <span class="muted small" *ngIf="picked.length">{{ picked.length }} account{{ picked.length === 1 ? '' : 's' }}</span>
        </div>
        <div class="vs-wide vs-results" *ngIf="results.length">
          <div *ngFor="let r of results" [class.warn-text]="!r.ok" [class.ok-text]="r.ok">{{ r.ok ? '✓' : '✗' }} {{ r.name }}: {{ r.message }}</div>
        </div>
      </div>
    </div>
  </section>`
})
export class VideoStudioComponent implements OnInit, OnDestroy {
  /** Inside a campaign: generations use it; with a planned post, the result can be attached to it. */
  @Input() campaignId: number | null = null;
  @Input() contentItemId: number | null = null;
  /** Open on this library video (Edit step). */
  @Input() assetId: number | null = null;
  @Input() prompt = '';
  @Input() title = '';
  /** Shown over another page (Close button). */
  @Input() embedded = false;
  @Output() toast = new EventEmitter<string>();
  @Output() closed = new EventEmitter<void>();
  /** The post's media was set (campaign flow). */
  @Output() attached = new EventEmitter<{ contentItemId: number; assetId: number }>();
  @ViewChild('player') player?: ElementRef<HTMLVideoElement>;
  @ViewChild('timeline') timeline?: ElementRef<HTMLElement>;

  readonly Math = Math;
  readonly round = round;
  step: Step = 'create';
  source: 'ai' | 'library' | 'presenter' = 'ai';
  caps: any = null;
  campaigns: any[] = [];
  images: any[] = [];
  videos: any[] = [];
  music: any[] = [];
  accounts: any[] = [];
  requireApproval = true;
  libraryLoaded = false;
  busy = false;
  error = '';
  uploadPct: number | null = null;
  job: Generation | null = null;
  private poll: any = null;

  readonly aspects = [{ key: '9:16', label: '9:16 · Reels, Stories, Shorts' }, { key: '16:9', label: '16:9 · YouTube, Facebook' }, { key: '1:1', label: '1:1 · Feed' }, { key: '4:3', label: '4:3' }, { key: '3:4', label: '3:4' }];
  readonly moods = ['auto', 'energetic', 'calm', 'luxury', 'playful', 'cinematic', 'corporate'];
  readonly cameras = ['auto', 'static', 'slow_zoom', 'pan', 'orbit', 'tracking', 'handheld'];
  gen: any = { campaignId: null, title: '', prompt: '', aspect: '9:16', durationSeconds: 5, mood: 'auto', camera: 'auto', imageAssetId: null };

  // Presenter video (HeyGen)
  readonly languages = ['English', 'Hinglish', 'Hindi', 'Tamil', 'Telugu', 'Malayalam', 'Kannada', 'Marathi', 'Bengali', 'Gujarati', 'Arabic', 'Spanish', 'French'];
  presOpts: { avatars: any[]; voices: any[] } | null = null;
  presLoading = false;
  pickAvatarFor: number | null = null;
  avatarQuery = '';
  avatarGender = '';
  private voiceAudio: HTMLAudioElement | null = null;
  pres: any = { campaignId: null, language: 'English', seconds: 30, sceneCount: 4, aspect: '9:16', avatarId: null, avatarType: 'avatar', voiceId: null, instruction: '',
    scenes: [] as any[], wordCaptions: true, logoAssetId: null, logoPosition: 'top-right', musicAssetId: null, musicVolume: 0.15, endCardAssetId: null, endCardSeconds: 3, title: '', caption: '', hashtags: '' };

  // Edit
  video: any = null;
  duration = 0;
  now = 0;
  playing = false;
  loopTrim = true;
  trimStart = 0;
  trimEnd = 0;
  cues: Cue[] = [];
  cueSel = -1;
  script = '';
  edit: any = this.blankEdit();
  editTab: 'text' | 'sound' | 'cards' | 'scene' = 'text';
  readonly editTabs = [{ key: 'text', label: '🔤 Text' }, { key: 'sound', label: '🎵 Sound' }, { key: 'cards', label: '🖼 Intro / outro' }, { key: 'scene', label: '✂️ Replace scene' }] as const;
  private dragging: 'start' | 'end' | 'seek' | null = null;

  // Publish
  pub = { caption: '', hashtags: '', title: '', privacy: 'public', when: 'now' as 'now' | 'schedule', at: '' };
  picked: number[] = [];
  results: { name: string; ok: boolean; message: string }[] = [];

  constructor(private studio: StudioApiService, private social: SocialApiService) {}

  ngOnInit(): void {
    this.gen.campaignId = this.campaignId;
    this.gen.title = this.title;
    this.gen.prompt = this.prompt;
    this.pub.title = this.title;
    forkJoin({
      caps: this.studio.capabilities().pipe(catchError(() => of(null))),
      campaigns: this.campaignId ? of(null) : this.social.campaigns().pipe(catchError(() => of(null))),
      images: this.social.media({ type: 'image', limit: 100 }).pipe(catchError(() => of(null))),
      accounts: this.social.accounts().pipe(catchError(() => of(null))),
      settings: this.social.settings().pipe(catchError(() => of(null)))
    }).subscribe(r => {
      this.caps = r.caps?.capabilities || null;
      if (this.caps?.video?.durations?.length && !this.caps.video.durations.includes(this.gen.durationSeconds)) this.gen.durationSeconds = this.caps.video.durations[0];
      this.campaigns = r.campaigns?.campaigns || [];
      this.images = r.images?.items || [];
      this.accounts = r.accounts?.accounts || [];
      this.requireApproval = r.settings?.settings?.requireApproval !== false;
      if (this.requireApproval) this.pub.when = 'schedule';
    });
    this.loadLibrary(() => { if (this.assetId) { const v = this.videos.find(x => x.id === this.assetId); if (v) this.useVideo(v); } });
    this.social.media({ type: 'audio', limit: 100 }).subscribe({ next: r => this.music = r.items || [], error: () => {} });
  }
  ngOnDestroy(): void { clearTimeout(this.poll); }

  go(s: Step): void { if (s !== 'create' && !this.video) return; this.step = s; if (s !== 'edit') this.player?.nativeElement.pause(); }

  // ------------------------------------------------------------ create
  get durations(): number[] { return this.caps?.video?.durations || [5, 10]; }
  aspectOk(a: string): boolean { return !this.caps?.video?.aspects || this.caps.video.aspects.includes(a); }
  canGenerate(): boolean { return !!this.caps?.video?.available && !!(this.campaignId || this.gen.campaignId) && !!this.gen.title.trim() && this.gen.prompt.trim().length >= 3; }

  generate(confirm = false, key = requestKey()): void {
    if (!this.canGenerate()) return;
    const body = { requestKey: key, title: this.gen.title.trim(), prompt: this.gen.prompt.trim(), kind: this.gen.aspect === '9:16' ? 'reel' : 'promo', durationSeconds: this.gen.durationSeconds,
      aspect: this.gen.aspect, mood: this.gen.mood, camera: this.gen.camera, imageAssetId: this.gen.imageAssetId, campaignId: this.campaignId || this.gen.campaignId,
      ...(this.contentItemId ? { contentItemId: this.contentItemId } : {}), ...(confirm ? { confirm: true } : {}) };
    this.busy = true; this.error = '';
    this.studio.generate('video', body).subscribe({
      next: r => { this.busy = false; this.follow(r.generation); },
      error: e => {
        this.busy = false;
        if (e?.error?.code === 'CONFIRMATION_REQUIRED') {
          const est = e.error.details?.estimate;
          if (confirm || !window.confirm(`This video uses about ${est?.credits ?? '?'} credits on your video provider${est?.costUsd ? ` (about $${est.costUsd})` : ''}. Create it?`)) return;
          this.generate(true, key);
          return;
        }
        this.error = err(e);
      }
    });
  }

  private follow(g: Generation): void {
    this.job = g;
    clearTimeout(this.poll);
    if (g.status === 'completed') return this.jobDone(g);
    if (g.status === 'failed') return;
    this.poll = setTimeout(() => this.studio.generation(g.id).subscribe({ next: r => this.follow(r.generation), error: () => this.follow(g) }), POLL_MS);
  }

  private jobDone(g: Generation): void {
    const asset = [...(g.assets || [])].reverse().find(a => a.type === 'video');
    this.toast.emit(g.kind === 'video_edit' ? 'New version saved.' : g.kind === 'presenter' ? 'Your presenter video is ready.' : 'Your video is ready.');
    this.loadLibrary(() => {
      const v = asset && this.videos.find(x => x.id === asset.id);
      if (v) { this.job = null; this.useVideo(v, g.kind === 'video_edit'); }
    });
  }

  retry(g: Generation): void { this.studio.retry(g.id).subscribe({ next: r => this.follow(r.generation), error: e => this.error = err(e) }); }
  statusText(g: Generation): string { return ({ queued: 'Waiting', processing: 'Working', completed: 'Done', failed: 'Failed' } as any)[g.status] || g.status; }
  jobPct(g: Generation): number { const p = Number(g.output?.progress); return Number.isFinite(p) && p > 0 ? Math.round(p * 100) : g.status === 'queued' ? 8 : 35; }

  loadLibrary(then?: () => void): void {
    this.social.media({ type: 'video', limit: 200 }).subscribe({
      next: r => { this.videos = r.items || []; this.libraryLoaded = true; then?.(); },
      error: e => { this.libraryLoaded = true; this.error = err(e); }
    });
  }

  /** Videos that are not edits of another (each with its versions). */
  get rootVideos(): any[] { return this.videos.filter(v => !v.parentAssetId || !this.videos.some(x => x.id === v.parentAssetId)); }
  private rootOf(v: any): any { let r = v; const seen = new Set<number>(); while (r?.parentAssetId && !seen.has(r.id)) { seen.add(r.id); const p = this.videos.find(x => x.id === r.parentAssetId); if (!p) break; r = p; } return r; }
  versionsOf(v: any): any[] {
    const root = this.rootOf(v);
    const out = [root];
    for (let i = 0; i < out.length; i++) out.push(...this.videos.filter(x => x.parentAssetId === out[i].id && !out.includes(x)));
    return out.sort((a, b) => a.id - b.id);
  }
  get versions(): any[] { return this.video ? this.versionsOf(this.video) : []; }
  get otherVideos(): any[] { return this.videos.filter(v => v.id !== this.video?.id); }

  upload(ev: Event): void {
    const file = (ev.target as HTMLInputElement).files?.[0];
    (ev.target as HTMLInputElement).value = '';
    if (!file) return;
    this.uploadPct = 0; this.error = '';
    this.social.uploadMedia(file, file.name).subscribe({
      next: e => {
        if (e.type === HttpEventType.UploadProgress && e.total) this.uploadPct = Math.round((e.loaded / e.total) * 100);
        if (e.type === HttpEventType.Response) {
          this.uploadPct = null;
          const id = (e.body as any)?.asset?.id;
          this.loadLibrary(() => { const v = this.videos.find(x => x.id === id); if (v) this.useVideo(v); });
        }
      },
      error: e => { this.uploadPct = null; this.error = err(e); }
    });
  }

  uploadMusic(ev: Event): void {
    const file = (ev.target as HTMLInputElement).files?.[0];
    (ev.target as HTMLInputElement).value = '';
    if (!file) return;
    this.studio.uploadMusic(file, file.name).subscribe({ next: r => { this.music = [r.asset, ...this.music]; this.edit.musicAssetId = r.asset.id; this.toast.emit('Music added.'); }, error: e => this.error = err(e) });
  }

  // ------------------------------------------------------------ presenter video
  openPresenter(): void {
    this.source = 'presenter';
    this.pres.campaignId = this.pres.campaignId || this.campaignId;
    if (this.presOpts || this.presLoading || !this.caps?.presenter?.available) return;
    this.presLoading = true;
    this.studio.presenterOptions().subscribe({
      next: r => {
        this.presLoading = false;
        this.presOpts = { avatars: r.avatars || [], voices: r.voices || [] };
        if (!this.pres.logoAssetId && r.logoAssetId) this.pres.logoAssetId = r.logoAssetId;
      },
      error: e => { this.presLoading = false; this.error = err(e); }
    });
  }
  avatarOf(id: string | null): any { return id ? this.presOpts?.avatars.find(a => a.id === id) || null : null; }
  voiceOf(id: string | null): any { return id ? this.presOpts?.voices.find(v => v.id === id) || null : null; }
  /** Voices for a language (Hinglish uses Hindi and English voices); all voices when none match. */
  voicesFor(language: string): any[] {
    const all = this.presOpts?.voices || [];
    const want = /hinglish/i.test(language) ? ['hindi', 'english'] : [language.toLowerCase()];
    const match = all.filter(v => want.some(w => String(v.language || '').toLowerCase().includes(w)));
    return (match.length ? match : all).slice(0, 300);
  }
  get filteredAvatars(): any[] {
    const q = this.avatarQuery.trim().toLowerCase();
    return (this.presOpts?.avatars || []).filter(a => (!q || String(a.name).toLowerCase().includes(q)) && (!this.avatarGender || a.type === 'talking_photo' || String(a.gender || '').toLowerCase() === this.avatarGender)).slice(0, 240);
  }
  chooseAvatar(a: any | null): void {
    if (this.pickAvatarFor === -1 || this.pickAvatarFor === null) { if (a) { this.pres.avatarId = a.id; this.pres.avatarType = a.type; } }
    else { const sc = this.pres.scenes[this.pickAvatarFor]; if (sc) { sc.avatarId = a?.id || null; sc.avatarType = a?.type || null; } }
    this.pickAvatarFor = null;
  }
  applyVoiceToAll(): void { /* scenes without their own voice use the video's voice */ }
  playVoice(id: string | null): void {
    const url = this.voiceOf(id)?.preview;
    if (!url) return;
    try { this.voiceAudio?.pause(); this.voiceAudio = new Audio(url); this.voiceAudio.play().catch(() => {}); } catch { /* no audio */ }
  }
  wordsOf(t: string): number { return String(t || '').split(/\s+/).filter(Boolean).length; }
  secondsOf(t: string): number { return Math.max(1, Math.round(this.wordsOf(t) / 2.5)); }
  get totalSeconds(): number { return this.pres.scenes.reduce((n: number, s: any) => n + this.secondsOf(s.text), 0); }
  addScene(): void { this.pres.scenes.push({ text: '', visual: '', avatarId: null, avatarType: null, voiceId: null, backgroundColor: '#f4f6fb', backgroundAssetId: null }); }
  moveScene(i: number, d: number): void { const s = this.pres.scenes; const j = i + d; if (j < 0 || j >= s.length) return; [s[i], s[j]] = [s[j], s[i]]; }
  get presProblem(): string {
    const p = this.pres;
    if (!(this.campaignId || p.campaignId)) return 'Choose a campaign.';
    if (!p.scenes.length) return 'Add at least one scene.';
    if (!p.avatarId && p.scenes.some((s: any) => !s.avatarId)) return 'Choose a presenter.';
    if (!p.voiceId && p.scenes.some((s: any) => !s.voiceId)) return 'Choose a voice.';
    if (p.scenes.some((s: any) => !String(s.text || '').trim())) return 'Every scene needs words for the presenter.';
    return '';
  }
  writeScript(): void {
    const campaignId = this.campaignId || this.pres.campaignId;
    if (!campaignId) return;
    if (this.pres.scenes.some((s: any) => s.text.trim()) && !window.confirm('Replace the current script with a new one from Mark?')) return;
    this.busy = true; this.error = '';
    this.studio.presenterScript({ campaignId, language: this.pres.language, scenes: this.pres.sceneCount, seconds: this.pres.seconds, instruction: this.pres.instruction || undefined }).subscribe({
      next: r => {
        this.busy = false;
        const sc = r.script;
        this.pres.title = sc.title || this.pres.title;
        this.pres.caption = sc.caption || '';
        this.pres.hashtags = (sc.hashtags || []).join(' ');
        this.pres.scenes = (sc.scenes || []).map((x: any) => ({ text: x.text, visual: x.visual || '', avatarId: null, avatarType: null, voiceId: null, backgroundColor: '#f4f6fb', backgroundAssetId: null }));
      },
      error: e => { this.busy = false; this.error = err(e); }
    });
  }
  createPresenter(confirm = false, key = requestKey()): void {
    if (this.presProblem) return;
    const p = this.pres;
    const body: any = {
      requestKey: key, title: (p.title || this.title || 'Presenter video').slice(0, 200), campaignId: this.campaignId || p.campaignId, aspect: p.aspect,
      ...(this.contentItemId ? { contentItemId: this.contentItemId } : {}),
      scenes: p.scenes.map((s: any) => ({ text: s.text.trim(), avatarId: s.avatarId || p.avatarId, avatarType: (s.avatarId ? s.avatarType : p.avatarType) || 'avatar', voiceId: s.voiceId || p.voiceId,
        backgroundAssetId: s.backgroundAssetId || null, backgroundColor: s.backgroundAssetId ? null : (s.backgroundColor || '#f4f6fb') })),
      wordCaptions: !!p.wordCaptions, logoAssetId: p.logoAssetId, logoPosition: p.logoPosition, musicAssetId: p.musicAssetId, musicVolume: Number(p.musicVolume),
      endCardAssetId: p.endCardAssetId, endCardSeconds: Number(p.endCardSeconds), ...(confirm ? { confirm: true } : {})
    };
    this.busy = true; this.error = '';
    this.studio.generate('presenter', body).subscribe({
      next: r => {
        this.busy = false;
        if (p.caption && !this.pub.caption) this.pub.caption = p.caption;
        if (p.hashtags && !this.pub.hashtags) this.pub.hashtags = p.hashtags;
        this.follow(r.generation);
      },
      error: e => {
        this.busy = false;
        if (e?.error?.code === 'CONFIRMATION_REQUIRED') {
          const est = e.error.details?.estimate;
          if (confirm || !window.confirm(`This presenter video is about ${est?.seconds ?? this.totalSeconds} seconds and uses your HeyGen credit${est?.costUsd ? ` (about $${est.costUsd})` : ''}. Create it?`)) return;
          this.createPresenter(true, key);
          return;
        }
        this.error = err(e);
      }
    });
  }

  // ------------------------------------------------------------ edit
  useVideo(v: any, keepEdits = false): void {
    this.video = v;
    this.duration = Number(v.durationSeconds) || 0;
    this.trimStart = 0; this.trimEnd = this.duration; this.now = 0;
    if (!keepEdits) { this.cues = []; this.edit = this.blankEdit(); this.cueSel = -1; }
    else { this.cues = []; this.edit = this.blankEdit(); }
    if (!this.pub.title) this.pub.title = v.title || '';
    this.step = 'edit';
  }
  switchVersion(v: any): void { this.useVideo(v); }

  blankEdit(): any { return { voiceOver: '', voiceMode: 'mix', musicAssetId: null, musicVolume: 0.3, introAssetId: null, introSeconds: 2, outroAssetId: null, outroSeconds: 2, replaceStart: null, replaceEnd: null, replaceAssetId: null }; }
  ratio(v: any): string { return v?.width && v?.height ? `${v.width} / ${v.height}` : '9 / 16'; }
  get trimmed(): boolean { return this.trimStart > 0.05 || (this.duration > 0 && this.trimEnd < this.duration - 0.05); }
  get hasReplace(): boolean { return !!this.edit.replaceAssetId && this.edit.replaceStart !== null && this.edit.replaceEnd !== null; }
  get hasEdits(): boolean {
    const e = this.edit;
    return this.trimmed || this.cues.some(c => c.text.trim()) || !!e.voiceOver.trim() || !!e.musicAssetId || !!e.introAssetId || !!e.outroAssetId || this.hasReplace;
  }
  get editProblem(): string {
    const len = this.trimEnd - this.trimStart;
    if (len < 0.5) return 'The trimmed video must be at least half a second.';
    const bad = this.cues.find(c => c.text.trim() && (!(c.end > c.start) || c.start < 0 || c.start > len + 0.05));
    if (bad) return `The text "${bad.text.slice(0, 30)}" needs an end after its start, within the video (0 to ${len.toFixed(1)} s).`;
    if (this.hasReplace && !(+this.edit.replaceEnd > +this.edit.replaceStart)) return 'The replaced scene must end after it starts.';
    return '';
  }

  onMeta(): void {
    const d = this.player?.nativeElement.duration;
    if (d && Number.isFinite(d)) { if (!this.duration || Math.abs(this.duration - d) > 0.2) { this.duration = d; if (!this.trimEnd || this.trimEnd > d) this.trimEnd = d; } }
  }
  onTime(): void {
    const el = this.player?.nativeElement;
    if (!el) return;
    this.now = el.currentTime;
    if (this.loopTrim && this.playing && this.trimmed && (el.currentTime >= this.trimEnd || el.currentTime < this.trimStart - 0.1)) el.currentTime = this.trimStart;
  }
  toggle(): void {
    const el = this.player?.nativeElement;
    if (!el) return;
    if (el.paused) { if (el.currentTime < this.trimStart || el.currentTime >= this.trimEnd - 0.05) el.currentTime = this.trimStart; el.play().catch(() => {}); } else el.pause();
  }
  seekTo(t: number): void { const el = this.player?.nativeElement; if (el) { el.currentTime = Math.max(0, Math.min(this.duration, t)); this.now = el.currentTime; } }
  pct(t: number): number { return this.duration ? Math.max(0, Math.min(100, (t / this.duration) * 100)) : 0; }
  clock(t: number): string { const s = Math.max(0, t || 0); return `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}.${Math.floor((s % 1) * 10)}`; }

  /** Cues showing at the playhead (preview over the video; times are on the trimmed video). */
  get liveCues(): Cue[] { const t = this.now - this.trimStart; return this.cues.filter(c => c.text.trim() && t >= c.start && t < c.end); }

  private timeAt(ev: PointerEvent): number {
    const r = this.timeline!.nativeElement.getBoundingClientRect();
    return round(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width)) * this.duration);
  }
  seekFrom(ev: PointerEvent): void { if (this.dragging) return; this.dragging = 'seek'; this.seekTo(this.timeAt(ev)); }
  grab(which: 'start' | 'end', ev: PointerEvent): void { ev.stopPropagation(); ev.preventDefault(); this.dragging = which; }
  selectCue(i: number, ev: PointerEvent): void { ev.stopPropagation(); this.cueSel = i; this.editTab = 'text'; this.seekTo(this.trimStart + this.cues[i].start); }
  @HostListener('document:pointermove', ['$event']) onMove(ev: PointerEvent): void {
    if (!this.dragging || !this.timeline) return;
    const t = this.timeAt(ev);
    if (this.dragging === 'seek') this.seekTo(t); else this.setTrim(this.dragging, t);
  }
  @HostListener('document:pointerup') onUp(): void { this.dragging = null; }
  timelineKey(ev: KeyboardEvent): void {
    if (ev.key === 'ArrowRight') { this.seekTo(this.now + 0.5); ev.preventDefault(); }
    if (ev.key === 'ArrowLeft') { this.seekTo(this.now - 0.5); ev.preventDefault(); }
    if (ev.key === ' ') { this.toggle(); ev.preventDefault(); }
  }
  setTrim(which: 'start' | 'end', t: number): void {
    if (which === 'start') this.trimStart = round(Math.max(0, Math.min(t, this.trimEnd - 0.5)));
    else this.trimEnd = round(Math.min(this.duration, Math.max(t, this.trimStart + 0.5)));
  }

  addCue(): void {
    const len = this.trimEnd - this.trimStart;
    const start = round(Math.max(0, Math.min(len - 0.5, this.now - this.trimStart)));
    this.cues.push({ start, end: round(Math.min(len, start + 2)), text: '', position: 'bottom', style: 'caption' });
    this.cues.sort((a, b) => a.start - b.start);
    this.cueSel = this.cues.findIndex(c => c.start === start && !c.text);
  }
  captionsFromScript(): void {
    const parts = this.script.split(/(?<=[.!?])\s+|\n+/).map(s => s.trim()).filter(Boolean).slice(0, 60);
    const len = this.trimEnd - this.trimStart;
    if (!parts.length || len <= 0) return;
    const step = len / parts.length;
    this.cues = parts.map((text, i) => ({ start: round(i * step), end: round((i + 1) * step), text: text.slice(0, 200), position: 'bottom', style: 'caption' }));
    this.editTab = 'text';
  }

  saveEdit(): void {
    if (!this.hasEdits || this.editProblem || !this.video) return;
    const e = this.edit;
    const body: any = {
      requestKey: requestKey(), assetId: this.video.id, confirm: true,
      start: this.trimStart > 0.05 ? this.trimStart : null, end: this.trimEnd < this.duration - 0.05 ? this.trimEnd : null,
      subtitles: this.cues.filter(c => c.text.trim()).map(c => ({ start: c.start, end: c.end, text: c.text.trim(), position: c.position, style: c.style })),
      voiceOver: e.voiceOver.trim(), voiceMode: e.voiceMode,
      introAssetId: e.introAssetId, introSeconds: Number(e.introSeconds), outroAssetId: e.outroAssetId, outroSeconds: Number(e.outroSeconds),
      musicAssetId: e.musicAssetId, musicVolume: Number(e.musicVolume),
      replace: this.hasReplace ? { start: Number(e.replaceStart), end: Number(e.replaceEnd), assetId: e.replaceAssetId } : null
    };
    this.busy = true; this.error = '';
    this.player?.nativeElement.pause();
    this.studio.generate('video-edit', body).subscribe({
      next: r => { this.busy = false; this.follow(r.generation); },
      error: x => { this.busy = false; this.error = err(x); }
    });
  }

  // ------------------------------------------------------------ publish
  icon(p: string): string { return ({ facebook: '📘', instagram: '📸', linkedin: '💼', youtube: '▶️' } as any)[p] || '🔗'; }
  canVideo(a: any): boolean { return a.status !== 'disconnected' && a.capabilities?.publish_video?.status === 'available'; }
  videoReason(a: any): string {
    const c = a.capabilities?.publish_video;
    if (!c) return 'Cannot post videos';
    return c.status === 'missing_permission' ? 'Reconnect to allow video posts' : c.status === 'not_implemented' ? (c.note || 'Video posts are not supported yet') : 'Cannot post videos';
  }
  togglePick(id: number): void { this.picked = this.picked.includes(id) ? this.picked.filter(x => x !== id) : [...this.picked, id]; }
  get pickedPlatforms(): string[] { return this.accounts.filter(a => this.picked.includes(a.id)).map(a => a.platformKey); }

  attachToPost(): void {
    if (!this.contentItemId || !this.video) return;
    this.busy = true;
    this.social.updateContent(this.contentItemId, { mediaAssetIds: [this.video.id], changeNote: 'Video from Video Studio' }).subscribe({
      next: () => { this.busy = false; this.toast.emit('Video attached to the campaign post.'); this.attached.emit({ contentItemId: this.contentItemId!, assetId: this.video.id }); },
      error: e => { this.busy = false; this.error = err(e); }
    });
  }

  publish(): void {
    if (!this.video || !this.picked.length) return;
    const youtube = this.pickedPlatforms.includes('youtube') ? { youtube: { privacyStatus: this.pub.privacy, madeForKids: false } } : null;
    const base: any = { title: (this.pub.title || this.video.title || 'Video').slice(0, 255), caption: this.pub.caption, hashtags: this.pub.hashtags, mediaAssetIds: [this.video.id], ...(youtube ? { platformOptions: youtube } : {}) };
    this.busy = true; this.error = ''; this.results = [];
    this.social.compose({ campaignId: this.campaignId || null, base, targets: this.picked.map(accountId => ({ accountId })) }).subscribe({
      next: r => {
        const items = r.items || [];
        // Posts a platform would refuse (too long, wrong video size...) stay as drafts; nothing is sent.
        const invalid = items.filter((i: any) => i.validation?.problems?.length);
        if (invalid.length) {
          this.busy = false;
          this.results = invalid.map((i: any) => ({ name: this.accountName(i.content.socialAccountId), ok: false, message: `${i.validation.problems.join(' ')} (saved as a draft in All Posts)` }));
          return;
        }
        const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
        const calls = items.map((i: any) => {
          const id = i.content.id;
          const req = this.requireApproval ? this.social.submitContent(id, null)
            : this.pub.when === 'now' ? this.social.publishNow(id, i.content.socialAccountId || undefined)
              : this.social.scheduleContent(id, { accountId: i.content.socialAccountId || undefined, localDateTime: this.pub.at.slice(0, 16), timezone: tz });
          return req.pipe(catchError(e => of({ __error: err(e) })));
        });
        forkJoin<any[]>(calls.length ? calls : [of(null)]).subscribe((res: any[]) => {
          this.busy = false;
          this.results = items.map((i: any, n: number) => {
            const out: any = res[n];
            return { name: this.accountName(i.content.socialAccountId), ok: !out?.__error,
              message: out?.__error || (this.requireApproval ? 'sent for approval' : this.pub.when === 'now' ? 'publishing now (see Published Posts)' : 'scheduled') };
          });
          if (this.results.every(x => x.ok)) this.toast.emit(this.requireApproval ? 'Sent for approval.' : this.pub.when === 'now' ? 'Publishing started.' : 'Scheduled.');
        });
      },
      error: e => { this.busy = false; this.error = err(e); }
    });
  }
  private accountName(id: number): string { const a = this.accounts.find(x => x.id === id); return a ? `${this.icon(a.platformKey)} ${a.displayName}` : `Account ${id}`; }
}
