/** Load state of a list the shell hands to Mail Center (counts are shown only when 'ready'). */
export type DataState = 'loading' | 'ready' | 'error';

/** Sections of the Mail Center. Each maps to existing functionality; none adds new sending paths. */
export type MailSection = 'overview' | 'inbox' | 'sent' | 'drafts' | 'approvals' | 'product-emails' | 'campaigns' | 'deliverability' | 'templates' | 'campaign-settings' | 'logs' | 'settings';

/** Tab groups, shown with a divider between them: day-to-day mail, campaigns & content, records & setup. */
export type MailGroup = 'mail' | 'campaigns' | 'admin';

export const MAIL_SECTIONS: { key: MailSection; label: string; hint: string; group: MailGroup; icon: string }[] = [
  { key: 'overview', label: 'Overview', hint: 'Mail at a glance: status, counts and activity', group: 'mail', icon: 'dashboard' },
  { key: 'inbox', label: 'Inbox', hint: 'Email received by the company mailbox', group: 'mail', icon: 'inbox' },
  { key: 'sent', label: 'Sent Mail', hint: 'Email sent from this workspace, with delivery status', group: 'mail', icon: 'send' },
  { key: 'drafts', label: 'Drafts', hint: 'AI drafts: create, edit and review', group: 'mail', icon: 'drafts' },
  { key: 'approvals', label: 'Approvals', hint: 'Drafts waiting for approval, ready to send, or with unknown delivery', group: 'mail', icon: 'check' },
  { key: 'product-emails', label: 'Product Emails', hint: 'Personalised emails to a product\'s leads', group: 'campaigns', icon: 'products' },
  { key: 'campaigns', label: 'Campaigns', hint: 'Email campaigns and contact lists, sent with Amazon SES', group: 'campaigns', icon: 'campaigns' },
  { key: 'deliverability', label: 'Deliverability', hint: 'Delivery, bounce, complaint and unsubscribe rates of campaigns, and sender warm-up', group: 'campaigns', icon: 'shield' },
  { key: 'templates', label: 'Email Templates', hint: 'Reusable HTML email templates', group: 'campaigns', icon: 'template' },
  { key: 'campaign-settings', label: 'Settings', hint: 'Marketing email approval, tracking & privacy, and the Amazon SES connection that sends campaigns', group: 'campaigns', icon: 'settings' },
  { key: 'logs', label: 'Logs', hint: 'What was sent: sent campaigns and sent emails, by date', group: 'admin', icon: 'logs' },
  { key: 'settings', label: 'Settings', hint: 'The mailbox: sending and replies (IMAP)', group: 'admin', icon: 'settings' }
];

/**
 * Mail Center is shown as two menus: Mail Center (day-to-day mail, logs and settings) and Email Campaigns
 * (campaigns, product emails, deliverability and templates). A section's menu follows its group.
 */
export type MailMenu = 'mail' | 'campaigns';
export function menuOf(section: MailSection): MailMenu { return MAIL_SECTIONS.find(s => s.key === section)?.group === 'campaigns' ? 'campaigns' : 'mail'; }

/** Draft statuses that need someone with mail.send: approve, send, or confirm an unknown delivery. */
export const APPROVAL_STATUSES = ['Draft', 'Approved', 'Needs Review'];

/**
 * Sections shown to this person. Product Emails exists only while its feature flag is on; Settings only for
 * people who may manage mail settings (opts.settings; left out = shown); Inbox, Campaigns, Deliverability,
 * Email Templates and Logs only when the member has that tab (opts.tabs; null = all).
 */
export function visibleMailSections(opts: { productEmails: boolean; settings?: boolean; tabs?: Set<string> | null }): MailSection[] {
  return MAIL_SECTIONS.map(s => s.key)
    .filter(k => k !== 'product-emails' || opts.productEmails)
    .filter(k => (k !== 'settings' && k !== 'campaign-settings') || opts.settings !== false)
    .filter(k => { const tab = TAB_KEYS[k]; return !opts.tabs || !tab || opts.tabs.has(tab); });
}

/** Mail Center tabs that can be limited per member (Members → Permissions), by their access key. */
export const TAB_KEYS: Partial<Record<MailSection, string>> = { inbox: 'inbox', campaigns: 'campaigns', deliverability: 'deliverability', templates: 'templates', logs: 'logs' };

/**
 * Resolves a deep link (?view=…&section=…) to a Mail Center section, or null when it is not a mail link.
 * ?view=drafts is the former Mail Drafts page.
 */
export function mailSectionFromLink(view: string | null, section: string | null): MailSection | null {
  if (view === 'drafts') return 'drafts';
  if (view !== 'mail') return null;
  return MAIL_SECTIONS.some(s => s.key === section) ? section as MailSection : 'overview';
}
