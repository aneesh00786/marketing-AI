import { Component, EventEmitter, HostListener, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { CrmApiService, errorText, statusTone } from './crm-api.service';
import { CrmActivitiesComponent } from './crm-activities.component';
import { CrmContactInputComponent } from './crm-contact-input.component';
import { IconComponent } from '../../shared/icon.component';
import { CallButtonComponent } from '../../shared/calling/call-button.component';

const SEARCH_DELAY_MS = 300;

/**
 * Customer support tickets: each issue is logged under the customer it is for (and, optionally, the contact who
 * reported it), assigned, and worked to Resolved. Staff enter and work them; nothing is sent to the customer.
 */
@Component({
  selector: 'app-crm-support',
  standalone: true,
  imports: [CallButtonComponent, CommonModule, FormsModule, IconComponent, CrmActivitiesComponent, CrmContactInputComponent],
  templateUrl: './crm-support.component.html',
  styleUrls: ['../command/command-center.component.css', '../mail/mail-ui.css', './crm-ui.css']
})
export class CrmSupportComponent implements OnInit, OnDestroy {
  @Input() canSupport = false;
  /** Managers: delete a ticket with its history. */
  @Input() canDelete = false;
  @Input() set openId(id: number | null) { if (id) this.open(id); }
  @Input() set reset(_: number) { this.detail = null; }
  /** Start a new ticket from a customer's page ({ customer }) or a contact's page ({ contact }). */
  @Input() set prefill(p: any) { if (p) this.openForm(p.contact || null, p.customer || null); }
  @Output() openContact = new EventEmitter<number>();
  @Output() openCompany = new EventEmitter<number>();
  @Output() toast = new EventEmitter<string>();

  readonly tone = statusTone;
  tickets: any[] = [];
  statuses = ['Open', 'In Progress', 'Resolved', 'Closed'];
  priorities = ['Low', 'Medium', 'High'];
  team: any[] = [];
  companies: any[] = [];
  total = 0;
  page = 1;
  readonly pageSize = 50;
  get hasMore(): boolean { return this.page * this.pageSize < this.total; }
  q = '';
  status = '';
  priority = '';
  assignedTo = '';
  loading = false;
  error = '';
  detail: any = null;
  /** Bumped after a change, so the history under the ticket reloads. */
  historyKey = 0;
  form: any = null;
  formError = '';
  contactUnmatched = false;
  busy = false;
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private api: CrmApiService) {}

  ngOnInit(): void {
    this.load();
    this.api.team().subscribe({ next: r => this.team = r.team, error: () => {} });
  }

  ngOnDestroy(): void { if (this.timer) clearTimeout(this.timer); }

  @HostListener('document:keydown.escape') onEscape(): void { this.form = null; }

  onSearch(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.load(1), SEARCH_DELAY_MS);
  }

  load(page = this.page): void {
    const mine = ++this.seq;
    this.page = page;
    this.loading = true;
    this.error = '';
    this.api.tickets({ q: this.q.trim(), status: this.status, priority: this.priority, assignedTo: this.assignedTo, page, limit: this.pageSize }).subscribe({
      next: r => { if (mine !== this.seq) return; this.loading = false; this.tickets = r.tickets; this.statuses = r.statuses; this.priorities = r.priorities; this.total = r.total ?? r.tickets.length; },
      error: e => { if (mine !== this.seq) return; this.loading = false; this.tickets = []; this.error = errorText(e); }
    });
  }

  open(id: number): void {
    this.api.ticket(id).subscribe({ next: r => this.detail = r.ticket, error: e => this.toast.emit(errorText(e)) });
  }

  back(): void { this.detail = null; this.load(); }

  remove(): void {
    const t = this.detail;
    if (!t || !confirm(`Delete ticket #${t.id} "${t.subject}" with its notes and history? This cannot be undone.`)) return;
    this.busy = true;
    this.api.deleteTicket(t.id).subscribe({
      next: () => { this.busy = false; this.toast.emit(`Ticket #${t.id} was deleted.`); this.back(); },
      error: e => { this.busy = false; this.toast.emit(errorText(e)); }
    });
  }

  /** Status, priority or assignee from the ticket page. A refusal shows why and keeps the old value. */
  update(change: any): void {
    const previous = this.detail;
    this.detail = { ...previous, ...change };
    this.api.saveTicket(previous.id, change).subscribe({
      next: r => { this.detail = r.ticket; this.historyKey++; },
      error: e => { this.detail = { ...previous }; this.toast.emit(errorText(e)); }
    });
  }

  openForm(contact: any = null, customer: { id: number; name: string } | null = null): void {
    this.formError = '';
    this.contactUnmatched = false;
    this.form = { subject: '', description: '', contactId: contact?.id ?? null, contactName: contact?.fullName ?? null,
      companyId: customer?.id ?? contact?.companyId ?? null, priority: 'Medium', assignedTo: null };
    this.loadCustomers();
  }

  /** Customers for the pickers (new ticket, and an old ticket that has none yet). */
  loadCustomers(): void {
    if (this.companies.length) return;
    this.api.companies().subscribe({ next: r => this.companies = r.companies, error: () => {} });
  }

  save(): void {
    const { contactName, ...body } = this.form;
    if (!body.subject.trim()) { this.formError = 'Enter a subject.'; return; }
    if (!body.description.trim()) { this.formError = 'Describe the issue.'; return; }
    if (this.contactUnmatched) { this.formError = 'Choose a contact from the list, or leave it empty.'; return; }
    // Every ticket is for a customer: the one chosen, or the contact's (the server checks they match).
    if (body.companyId === null && !body.contactId) { this.formError = 'Choose the customer this issue is for.'; return; }
    if (body.companyId === null) delete body.companyId;
    this.busy = true;
    this.formError = '';
    this.api.saveTicket(null, body).subscribe({
      next: r => { this.busy = false; this.form = null; this.toast.emit('Ticket created.'); this.detail = r.ticket; this.load(); },
      error: e => { this.busy = false; this.formError = errorText(e); }
    });
  }
}
