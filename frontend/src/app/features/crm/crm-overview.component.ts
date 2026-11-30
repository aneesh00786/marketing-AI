import { Component, EventEmitter, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { CrmApiService, CrmSection, errorText } from './crm-api.service';

/** Real figures only; with no data it shows an empty state, never sample numbers. */
@Component({
  selector: 'app-crm-overview',
  standalone: true,
  imports: [CommonModule],
  template: `
    <div class="crm-stack">
      <p class="mx-callout error" *ngIf="error" role="alert">{{ error }} <button type="button" class="link-btn" (click)="load()">Try again</button></p>
      <p class="muted small" *ngIf="!data && !error">Loading…</p>
      <ng-container *ngIf="data">
        <div class="crm-stats">
          <button type="button" class="crm-stat" (click)="openSection.emit('support')"><span>Open tickets</span><b>{{ data.openTickets | number }}</b></button>
          <button type="button" class="crm-stat" (click)="openSection.emit('support')"><span>High priority</span><b>{{ data.highPriorityTickets | number }}</b></button>
          <button type="button" class="crm-stat" (click)="openSection.emit('support')"><span>Not assigned</span><b>{{ data.unassignedTickets | number }}</b></button>
          <button type="button" class="crm-stat" (click)="openSection.emit('companies')"><span>Customers</span><b>{{ data.totalCustomers | number }}</b></button>
          <button type="button" class="crm-stat" (click)="openSection.emit('contacts')"><span>Contacts</span><b>{{ data.totalContacts | number }}</b></button>
        </div>
        <p class="mx-callout warn" *ngIf="data.ticketsWithoutCustomer" role="status">{{ data.ticketsWithoutCustomer }} open ticket{{ data.ticketsWithoutCustomer === 1 ? ' has' : 's have' }} no customer yet (made before tickets needed one). Open {{ data.ticketsWithoutCustomer === 1 ? 'it' : 'them' }} and choose the customer.</p>
        <section class="mx-panel">
          <h3 class="mx-subhead">My follow-up tasks</h3>
          <p class="mx-empty" *ngIf="!data.myTasks?.length">No open follow-up tasks. Add one on a ticket, customer or contact; the bell reminds you when it is due.</p>
          <ul class="crm-list" *ngIf="data.myTasks?.length">
            <li *ngFor="let a of data.myTasks">
              <div>
                <span class="mx-tag" [ngClass]="taskTone(a.dueDate)">{{ a.dueDate ? (isOverdue(a.dueDate) ? 'Overdue · ' : 'Due ') + dayLabel(a.dueDate) : 'No date' }}</span>
                <button *ngIf="a.subject" type="button" class="crm-row-link" (click)="openRecord.emit(a)">{{ a.subject }}</button>
                <span class="crm-sub">{{ a.body | slice:0:140 }}{{ a.body.length > 140 ? '…' : '' }}</span>
              </div>
            </li>
          </ul>
        </section>
        <section class="mx-panel">
          <h3 class="mx-subhead">Recent activities</h3>
          <p class="mx-empty" *ngIf="!data.recentActivities.length">No activity yet. Notes, follow-up tasks and ticket updates appear here.</p>
          <ul class="crm-list" *ngIf="data.recentActivities.length">
            <li *ngFor="let a of data.recentActivities">
              <div>
                <span class="mx-tag" [class.info]="a.type === 'task'">{{ a.type === 'task' ? 'Follow-up task' : a.type === 'change' ? 'Update' : 'Note' }}</span>
                <button *ngIf="a.subject" type="button" class="crm-row-link" (click)="openRecord.emit(a)">{{ a.subject }}</button>
                <span class="crm-sub">{{ a.body | slice:0:140 }}{{ a.body.length > 140 ? '…' : '' }}</span>
              </div>
              <span class="muted small crm-when">{{ a.createdAt | date:'MMM d, h:mm a' }}<br />{{ a.createdBy || 'Former team member' }}</span>
            </li>
          </ul>
        </section>
      </ng-container>
    </div>
  `,
  styleUrls: ['../command/command-center.component.css', '../mail/mail-ui.css', './crm-ui.css'],
  styles: ['.crm-when { flex: none; text-align: right; } .crm-list .mx-tag { margin-right: 6px; }']
})
export class CrmOverviewComponent implements OnInit {
  @Output() openSection = new EventEmitter<CrmSection>();
  /** An activity, whose contactId, companyId or ticketId says what to open. */
  @Output() openRecord = new EventEmitter<any>();

  data: any = null;
  error = '';

  constructor(private api: CrmApiService) {}

  ngOnInit(): void { this.load(); }

  /** Due dates are calendar days: compared with today where the viewer is. */
  private today(): string { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; }
  isOverdue(day: string): boolean { return day < this.today(); }
  /** "Nov 15" from "2026-11-15", without a time zone shift. */
  dayLabel(day: string): string { return new Date(`${day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }); }
  taskTone(day: string | null): string { return !day ? '' : this.isOverdue(day) ? 'bad' : day === this.today() ? 'warn' : 'info'; }

  load(): void {
    this.error = '';
    this.api.overview().subscribe({ next: r => this.data = r, error: e => this.error = errorText(e) });
  }
}
