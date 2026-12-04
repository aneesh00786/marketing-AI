import { mailSectionFromLink, visibleMailSections } from './mail-nav';

describe('Mail Center navigation links', () => {
  it('the former Mail Drafts link opens the Drafts section', () => {
    expect(mailSectionFromLink('drafts', null)).toBe('drafts');
  });

  it('?view=mail opens the requested section, the overview by default', () => {
    expect(mailSectionFromLink('mail', null)).toBe('overview');
    expect(mailSectionFromLink('mail', 'approvals')).toBe('approvals');
    expect(mailSectionFromLink('mail', 'templates')).toBe('templates');
    expect(mailSectionFromLink('mail', 'settings')).toBe('settings');
    expect(mailSectionFromLink('mail', 'inbox')).toBe('inbox');
    expect(mailSectionFromLink('mail', 'sent')).toBe('sent');
    expect(mailSectionFromLink('mail', 'campaigns')).toBe('campaigns');
    expect(mailSectionFromLink('mail', 'nonsense')).toBe('overview');
  });

  it('other links are not mail links', () => {
    expect(mailSectionFromLink('social', 'campaigns')).toBeNull();
    expect(mailSectionFromLink(null, null)).toBeNull();
  });

  it('Product Emails is listed only while its feature is enabled', () => {
    expect(visibleMailSections({ productEmails: false })).toEqual(['overview', 'inbox', 'sent', 'drafts', 'approvals', 'campaigns', 'deliverability', 'templates', 'campaign-settings', 'logs', 'settings']);
    expect(visibleMailSections({ productEmails: true })).toContain('product-emails');
  });

  it('Inbox, Campaigns, Deliverability, Email Templates and Logs only when the member has that tab', () => {
    const keys = visibleMailSections({ productEmails: false, tabs: new Set(['campaigns', 'logs']) });
    expect(keys).toEqual(['overview', 'sent', 'drafts', 'approvals', 'campaigns', 'campaign-settings', 'logs', 'settings']);
    expect(visibleMailSections({ productEmails: false, tabs: null })).toContain('inbox');
  });

  it('Settings is left out for people who may not manage mail settings', () => {
    expect(visibleMailSections({ productEmails: false, settings: false })).not.toContain('settings');
    expect(visibleMailSections({ productEmails: false, settings: true })).toContain('settings');
  });
});
