import { Component, EventEmitter, HostListener, Input, OnDestroy, OnInit, Output } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { CrmApiService, errorText, statusTone } from './crm-api.service';
import { CrmActivitiesComponent } from './crm-activities.component';
import { CrmPhoneInputComponent } from './crm-phone-input.component';
import { IconComponent } from '../../shared/icon.component';
import { CallButtonComponent } from '../../shared/calling/call-button.component';

const SEARCH_DELAY_MS = 300;

/** Our customers (stored as CRM companies): who they are, the people there, and their support tickets. */
@Component({
  selector: 'app-crm-companies',
  standalone: true,
  imports: [CallButtonComponent, CommonModule, FormsModule, IconComponent, CrmActivitiesComponent, CrmPhoneInputComponent],
  templateUrl: './crm-companies.component.html',
  styleUrls: ['../command/command-center.component.css', '../mail/mail-ui.css', './crm-ui.css']
})
export class CrmCompaniesComponent implements OnInit, OnDestroy {
  @Input() canManage = false;
  @Input() canSupport = false;
  /** Managers: delete a customer (only once it has no tickets). */
  @Input() canDelete = false;
  @Input() set openId(id: number | null) { if (id) this.open(id); }
  @Input() set reset(_: number) { this.detail = null; }
  @Output() openContact = new EventEmitter<number>();
  /** Log a new issue for this customer. */
  @Output() newTicket = new EventEmitter<{ id: number; name: string }>();
  @Output() openTicket = new EventEmitter<number>();
  @Output() toast = new EventEmitter<string>();

  readonly tone = statusTone;
  companies: any[] = [];
  total = 0;
  page = 1;
  readonly pageSize = 50;
  get hasMore(): boolean { return this.page * this.pageSize < this.total; }
  q = '';
  loading = false;
  error = '';
  detail: any = null;
  form: any = null;
  formError = '';
  busy = false;
  private seq = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private api: CrmApiService) {}

  ngOnInit(): void { this.load(); }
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
    this.api.companies({ q: this.q.trim(), page, limit: this.pageSize }).subscribe({
      next: r => { if (mine !== this.seq) return; this.loading = false; this.companies = r.companies; this.total = r.total ?? r.companies.length; },
      error: e => { if (mine !== this.seq) return; this.loading = false; this.companies = []; this.error = errorText(e); }
    });
  }

  open(id: number): void {
    this.api.company(id).subscribe({ next: r => this.detail = r, error: e => this.toast.emit(errorText(e)) });
  }

  back(): void { this.detail = null; this.load(); }

  /** A customer with tickets cannot be deleted: the server says so, and nothing changes. */
  remove(): void {
    const c = this.detail?.company;
    if (!c || !confirm(`Delete the customer ${c.name}? Its notes and tasks are deleted; its contacts stay, without a customer. This cannot be undone.`)) return;
    this.busy = true;
    this.api.deleteCompany(c.id).subscribe({
      next: () => { this.busy = false; this.toast.emit(`${c.name} was deleted.`); this.back(); },
      error: e => { this.busy = false; this.toast.emit(errorText(e)); }
    });
  }

  openForm(c: any = null): void {
    this.formError = '';
    this.form = c
      ? { id: c.id, name: c.name, website: c.website || '', industry: c.industry || '', email: c.email || '', phone: c.phone || '', notes: c.notes || '' }
      : { id: null, name: '', website: '', industry: '', email: '', phone: '', notes: '' };
  }

  save(): void {
    const { id, ...body } = this.form;
    if (!body.name.trim()) { this.formError = 'Enter the customer name.'; return; }
    this.busy = true;
    this.formError = '';
    this.api.saveCompany(id, body).subscribe({
      next: r => {
        this.busy = false;
        this.form = null;
        this.toast.emit(id ? 'Customer saved.' : 'Customer added.');
        if (this.detail) this.detail = r; else this.load();
      },
      error: e => { this.busy = false; this.formError = errorText(e); }
    });
  }
}
