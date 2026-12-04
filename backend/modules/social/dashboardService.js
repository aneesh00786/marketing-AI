const { all, get } = require('../../db/database');
const leadAccess = require('../../lib/leadAccess');
/** Every lead (system use); a person's dashboard passes their own visibility (lib/leadAccess.js). */
const ALL_LEADS = { sql: '1 = 1', params: [] };
const { toDbDateTime } = require('../../lib/time');
const analyticsService = require('./analyticsService');
const accountService = require('./accountService');
const settingsService = require('./settingsService');
const contentService = require('./contentService');

/**
 * AI Marketing Command Center data. Everything is derived from stored records:
 * provider metric snapshots (via analyticsService), content/campaign rows and leads.
 * Metrics the providers did not report stay null ("unavailable"), never 0.
 */
const ENGAGEMENT_KEYS = ['likes', 'comments', 'shares', 'saves'];
const SERIES_KEYS = ['reach', 'impressions', 'engagements', 'clicks'];

/** Milliseconds the time zone is ahead of UTC at an instant (Asia/Kolkata: +5:30). */
function tzOffsetMs(ts, timeZone) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ts)).forEach(x => { p[x.type] = x.value; });
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - Math.floor(ts / 1000) * 1000;
}

/** Midnight (in the time zone) of the day that is `daysBack` days before the day containing `now`. */
function localMidnight(now, timeZone, daysBack = 0) {
  const [y, m, d] = dayKey(now, timeZone).split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d - daysBack);
  return new Date(guess - tzOffsetMs(guess, timeZone));
}

/**
 * The reporting window. "Last N days" with a time zone means N calendar days in that zone, today included
 * (midnight N-1 days ago until now), compared with the N full days before. A custom from/to is used as given.
 * Without a time zone (other callers), N days is the rolling N × 24 hours, as before.
 */
function resolveRange({ range, from, to }, timeZone = null) {
  const end = to ? new Date(to) : new Date();
  let start;
  const n = parseInt(range, 10) || 30;
  if (!from && !to && timeZone && n >= 1 && n <= 366) {
    start = localMidnight(end, timeZone, n - 1);
    const prevStart = localMidnight(end, timeZone, 2 * n - 1);
    return { start, end, prevStart, prevEnd: start };
  }
  if (from) start = new Date(from);
  else start = new Date(end.getTime() - n * 86400000);
  if (Number.isNaN(start.getTime()) || Number.isNaN(end.getTime()) || start >= end) {
    const err = new Error('Invalid date range.');
    err.status = 400;
    throw err;
  }
  if (end.getTime() - start.getTime() > 366 * 86400000) {
    const err = new Error('Date range cannot exceed one year.');
    err.status = 400;
    throw err;
  }
  const length = end.getTime() - start.getTime();
  return { start, end, prevStart: new Date(start.getTime() - length), prevEnd: start };
}

function dayKey(date, timeZone) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' })
    .formatToParts(new Date(date)).forEach(x => { p[x.type] = x.value; });
  return `${p.year}-${p.month}-${p.day}`;
}

function sumAvailable(values) {
  const v = values.filter(x => x !== null && x !== undefined);
  return v.length ? v.reduce((a, b) => a + b, 0) : null;
}

/** Engagements for one post: sum of reported engagement metrics, null if none were reported. */
function postEngagements(post) {
  return sumAvailable(ENGAGEMENT_KEYS.map(k => post.metrics[k]?.value ?? null));
}

/** KPI block for one period, built from the analytics summary and leads. */
async function periodKpis(workspaceId, start, end, vis = ALL_LEADS) {
  const summary = await analyticsService.getSummary(workspaceId, { from: start.toISOString(), to: end.toISOString() });
  const posts = summary.posts;
  const reach = summary.totals.reach;
  const impressions = summary.totals.impressions;
  const clicks = summary.totals.clicks;

  // Engagement rate only over posts that report both engagements and reach.
  const rated = posts.filter(p => postEngagements(p) !== null && p.metrics.reach.value);
  const engagementRate = rated.length
    ? rated.reduce((a, p) => a + postEngagements(p), 0) / rated.reduce((a, p) => a + p.metrics.reach.value, 0)
    : null;

  const leads = await get(`SELECT COUNT(*) AS c FROM leads l WHERE l.workspace_id = ? AND ${vis.sql} AND l.created_at >= ? AND l.created_at < ?`, [workspaceId, ...vis.params, toDbDateTime(start), toDbDateTime(end)]);
  const socialLeads = await get(
    `SELECT COUNT(*) AS c FROM leads l WHERE l.workspace_id = ? AND ${vis.sql} AND l.created_at >= ? AND l.created_at < ? AND l.product_interest LIKE 'Social (%'`,
    [workspaceId, ...vis.params, toDbDateTime(start), toDbDateTime(end)]
  );
  return {
    summary,
    kpis: {
      publishedPosts: summary.publishedCount,
      reach: { value: reach.value, coverage: { available: reach.availableFor, total: posts.length } },
      impressions: { value: impressions.value, coverage: { available: impressions.availableFor, total: posts.length } },
      clicks: { value: clicks.value, coverage: { available: clicks.availableFor, total: posts.length } },
      engagements: { value: sumAvailable(posts.map(postEngagements)), coverage: { available: posts.filter(p => postEngagements(p) !== null).length, total: posts.length } },
      engagementRate: { value: engagementRate === null ? null : Number((engagementRate * 100).toFixed(2)), basedOnPosts: rated.length },
      leads: { value: Number(leads?.c || 0), fromSocial: Number(socialLeads?.c || 0) }
    }
  };
}

/** Change vs previous period, only when the previous period has real data for that metric. */
function compare(current, previous, hasPreviousData) {
  if (!hasPreviousData || current === null || previous === null || previous === undefined) return null;
  if (previous === 0) return current === 0 ? { delta: 0, pct: 0 } : { delta: current, pct: null };
  return { delta: Number((current - previous).toFixed(2)), pct: Number((((current - previous) / previous) * 100).toFixed(1)) };
}

/** Whether this person may see email campaigns (Mail Center → Campaigns): the same rules as that tab. */
function canSeeEmailCampaigns(ctx) {
  const auth = ctx?.auth;
  if (!auth) return true;
  if (auth.capabilities && !auth.capabilities.has('mail.view')) return false;
  if (auth.modules && !auth.modules.has('mail')) return false;
  if (auth.mailTabs && !auth.mailTabs.has('campaigns')) return false;
  return true;
}

const pctOf = (a, b) => (b ? Math.round((a / b) * 1000) / 10 : null);
const STAGE = { draft: 'draft', approved: 'draft', needs_review: 'draft', submitting: 'sending', sending: 'sending', submitted: 'sent', sent: 'sent', completed: 'sent', failed: 'failed', stopped: 'failed' };

/** AI Campaigns (email outreach): the same rules as that section (module AI Campaigns + mail.view). */
function canSeeAiCampaigns(ctx) {
  const auth = ctx?.auth;
  if (!auth) return true;
  if (auth.capabilities && !auth.capabilities.has('mail.view')) return false;
  return !auth.modules || auth.modules.has('campaigns');
}
/** Product Emails (Mail Center): Mail Center access with mail.view. */
function canSeeProductEmails(ctx) {
  const auth = ctx?.auth;
  if (!auth) return true;
  if (auth.capabilities && !auth.capabilities.has('mail.view')) return false;
  return !auth.modules || auth.modules.has('mail');
}

const dbIso = v => (v instanceof Date ? v.toISOString() : (v ? new Date(String(v).replace(' ', 'T') + 'Z').toISOString() : null));
const TRACK = `SUM(t.delivered_at IS NOT NULL) AS delivered, SUM(t.first_open_at IS NOT NULL) AS opened, SUM(t.first_click_at IS NOT NULL) AS clicked,
  SUM(t.delivery_status = 'bounced') AS bounced, SUM(t.id IS NOT NULL) AS tracked`;

/**
 * Every kind of email campaign for the Command Center, for the period: Mail Center campaigns (sent in the period),
 * AI Campaigns (email outreach: emails sent in the period) and Product Emails (batches with emails sent in the
 * period), with their results, totals, and how many are drafts, running or failed. Amazon SES campaigns are counted
 * live from their recipients and tracking; others use their stored report or their email tracking. Open and click
 * rates are of delivered emails (or of sent ones where delivery is not reported).
 */
async function emailCampaignSummary(workspaceId, start, end, { mail = true, ai = true, product = true } = {}) {
  const S = toDbDateTime(start); const E = toDbDateTime(end);
  const campaigns = [];
  const byStage = { draft: 0, sending: 0, sent: 0, failed: 0 };
  const num = v => Number(v) || 0;

  if (mail) {
    const rows = await all('SELECT * FROM mail_campaigns WHERE workspace_id = ? AND submitted_at >= ? AND submitted_at < ? ORDER BY submitted_at DESC LIMIT 50', [workspaceId, S, E]).catch(() => []);
    const statusRows = await all('SELECT status, COUNT(*) AS n FROM mail_campaigns WHERE workspace_id = ? GROUP BY status', [workspaceId]).catch(() => []);
    for (const r of statusRows) byStage[STAGE[r.status] || 'draft'] += num(r.n);
    const ses = require('../mail/ses/sesCampaigns');
    for (const row of rows) {
      let rep = null;
      if (row.provider === 'ses') rep = await ses.report(row).catch(() => null);
      if (!rep) { try { rep = row.report_json ? JSON.parse(row.report_json) : null; } catch { rep = null; } }
      const n = k => num(rep?.[k]);
      campaigns.push({ kind: 'mail', id: row.id, name: row.name, subject: row.subject || null, status: row.status, sentAt: dbIso(row.submitted_at),
        recipients: n('recipients_count'), sent: n('emails_sent_count'), delivered: n('delivered_count'), opened: n('opens_count'), clicked: n('unique_clicks_count'),
        bounced: n('bounces_count'), unsubscribed: n('unsub_count'), replied: null, hasReport: !!rep, tracked: !!rep });
    }
  }

  if (ai) {
    const rows = await all(`SELECT c.id, c.name, c.status, MAX(s.sent_at) AS last_sent, COUNT(s.id) AS sent, ${TRACK}
      FROM outreach_sends s JOIN outreach_campaigns c ON c.id = s.campaign_id
      LEFT JOIN mail_message_tracking t ON t.workspace_id = s.workspace_id AND t.email_id = s.email_id AND s.email_id IS NOT NULL
      WHERE s.workspace_id = ? AND s.status = 'sent' AND s.sent_at >= ? AND s.sent_at < ?
      GROUP BY c.id, c.name, c.status ORDER BY last_sent DESC LIMIT 50`, [workspaceId, S, E]).catch(() => []);
    const ids = rows.map(r => r.id);
    const people = ids.length ? await all(`SELECT campaign_id, COUNT(*) AS recipients, SUM(status = 'replied') AS replied, SUM(status = 'bounced') AS bounced, SUM(status = 'unsubscribed') AS unsub
      FROM outreach_recipients WHERE workspace_id = ? AND campaign_id IN (${ids.map(() => '?').join(',')}) GROUP BY campaign_id`, [workspaceId, ...ids]).catch(() => []) : [];
    const by = Object.fromEntries(people.map(p => [p.campaign_id, p]));
    for (const r of rows) {
      const p = by[r.id] || {};
      campaigns.push({ kind: 'ai', id: r.id, name: r.name, subject: null, status: r.status, sentAt: dbIso(r.last_sent),
        recipients: num(p.recipients), sent: num(r.sent), delivered: num(r.delivered), opened: num(r.opened), clicked: num(r.clicked),
        bounced: Math.max(num(r.bounced), num(p.bounced)), unsubscribed: num(p.unsub), replied: num(p.replied), hasReport: true, tracked: num(r.tracked) > 0 });
    }
    const statusRows = await all('SELECT status, COUNT(*) AS n FROM outreach_campaigns WHERE workspace_id = ? GROUP BY status', [workspaceId]).catch(() => []);
    const AI_STAGE = { draft: 'draft', needs_review: 'draft', approved: 'draft', active: 'sending', running: 'sending', paused: 'sending', completed: 'sent', stopped: 'failed', failed: 'failed' };
    for (const r of statusRows) byStage[AI_STAGE[r.status] || 'draft'] += num(r.n);
  }

  if (product) {
    const rows = await all(`SELECT b.id, COALESCE(b.subject, b.product_name, 'Product emails') AS name, b.product_name, b.status, MAX(d.sent_at) AS last_sent, COUNT(d.id) AS sent, ${TRACK}
      FROM email_drafts d JOIN mail_draft_batches b ON b.id = d.batch_id
      LEFT JOIN mail_message_tracking t ON t.workspace_id = d.workspace_id AND t.draft_id = d.id
      WHERE d.workspace_id = ? AND d.status = 'Sent' AND d.sent_at >= ? AND d.sent_at < ?
      GROUP BY b.id, b.subject, b.product_name, b.status ORDER BY last_sent DESC LIMIT 50`, [workspaceId, S, E]).catch(() => []);
    for (const r of rows) {
      campaigns.push({ kind: 'product', id: r.id, name: r.product_name ? `${r.product_name}: ${r.name}` : r.name, subject: null, status: r.status, sentAt: dbIso(r.last_sent),
        recipients: num(r.sent), sent: num(r.sent), delivered: num(r.delivered), opened: num(r.opened), clicked: num(r.clicked), bounced: num(r.bounced), unsubscribed: 0, replied: null, hasReport: true, tracked: num(r.tracked) > 0 });
    }
  }

  // Opens and clicks only where they were tracked (an email sent without tracking is "not tracked", never 0%).
  const t = { recipients: 0, sent: 0, delivered: 0, opened: 0, clicked: 0, bounced: 0, unsubscribed: 0, replied: 0 };
  let trackedBase = 0;
  for (const c of campaigns) {
    if (!c.tracked) { c.opened = null; c.clicked = null; c.delivered = c.delivered || null; }
    c.openRate = c.tracked ? pctOf(c.opened, c.delivered || c.sent) : null;
    c.clickRate = c.tracked ? pctOf(c.clicked, c.delivered || c.sent) : null;
    if (c.tracked) trackedBase += c.delivered || c.sent;
    for (const k of Object.keys(t)) t[k] += c[k] || 0;
  }
  campaigns.sort((a, b) => String(b.sentAt || '').localeCompare(String(a.sentAt || '')));
  return {
    totals: { campaignsSent: campaigns.length, ...t, deliveryRate: t.delivered ? pctOf(t.delivered, t.sent) : null, openRate: trackedBase ? pctOf(t.opened, trackedBase) : null, clickRate: trackedBase ? pctOf(t.clicked, trackedBase) : null,
      bounceRate: pctOf(t.bounced, t.sent), unsubscribeRate: pctOf(t.unsubscribed, t.sent), replyRate: pctOf(t.replied, t.sent) },
    byStage,
    byKind: { mail: campaigns.filter(c => c.kind === 'mail').length, ai: campaigns.filter(c => c.kind === 'ai').length, product: campaigns.filter(c => c.kind === 'product').length },
    kinds: { mail, ai, product },
    campaigns: campaigns.slice(0, 12)
  };
}

/**
 * The whole business at a glance (top of the Command Center): leads and follow-ups, email, social, CRM support and
 * the calendar, each only for people who may open that section. Every number links to its section.
 */
async function overallSummary(ctx, workspaceId, { start, end, vis, kpis, email }) {
  const auth = ctx?.auth || null;
  const can = (module, cap) => (!auth?.modules || auth.modules.has(module)) && (!cap || !auth?.capabilities || auth.capabilities.has(cap));
  const me = Number(auth?.userId) || 0;
  const isAdmin = !auth?.capabilities || auth.capabilities.has('members.manage');
  const S = toDbDateTime(start); const E = toDbDateTime(end);
  const n = r => Number(r?.n) || 0;
  const out = {};
  if (can('leads', 'leads.view')) {
    const [fresh, open, won, lost] = await Promise.all([
      get(`SELECT COUNT(*) AS n FROM leads l WHERE l.workspace_id = ? AND ${vis.sql} AND l.created_at >= ? AND l.created_at < ?`, [workspaceId, ...vis.params, S, E]),
      get(`SELECT COUNT(*) AS n FROM leads l WHERE l.workspace_id = ? AND ${vis.sql} AND COALESCE(l.status, 'New') NOT IN ('Won', 'Lost')`, [workspaceId, ...vis.params]),
      get(`SELECT COUNT(*) AS n FROM leads l WHERE l.workspace_id = ? AND ${vis.sql} AND l.status = 'Won' AND COALESCE(l.updated_at, l.created_at) >= ? AND COALESCE(l.updated_at, l.created_at) < ?`, [workspaceId, ...vis.params, S, E]),
      get(`SELECT COUNT(*) AS n FROM leads l WHERE l.workspace_id = ? AND ${vis.sql} AND l.status = 'Lost' AND COALESCE(l.updated_at, l.created_at) >= ? AND COALESCE(l.updated_at, l.created_at) < ?`, [workspaceId, ...vis.params, S, E])
    ]);
    out.leads = { newInPeriod: n(fresh), open: n(open), won: n(won), lost: n(lost) };
    const due = await get(`SELECT SUM(f.due_at < UTC_TIMESTAMP()) AS overdue, SUM(f.due_at >= UTC_TIMESTAMP() AND f.due_at < UTC_TIMESTAMP() + INTERVAL 1 DAY) AS today
      FROM lead_followups f WHERE f.workspace_id = ? AND f.status = 'pending' ${isAdmin ? '' : 'AND f.assigned_user_id = ?'}`, isAdmin ? [workspaceId] : [workspaceId, me]).catch(() => null);
    out.followups = { overdue: Number(due?.overdue) || 0, next24h: Number(due?.today) || 0, mine: !isAdmin };
  }
  if (email) out.email = { campaignsSent: email.totals.campaignsSent, emailsSent: email.totals.sent, openRate: email.totals.openRate, clickRate: email.totals.clickRate, replied: email.totals.replied, drafts: email.byStage.draft };
  if (can('social')) out.social = { postsPublished: kpis.publishedPosts?.value ?? 0, reach: kpis.reach?.value ?? null, activeCampaigns: kpis.activeCampaigns?.value ?? 0 };
  if (can('appointments')) {
    const ev = await get(`SELECT COUNT(*) AS n FROM scheduler_events WHERE workspace_id = ? AND status = 'scheduled' AND start_at >= UTC_TIMESTAMP() AND start_at < UTC_TIMESTAMP() + INTERVAL 7 DAY
      ${isAdmin ? '' : 'AND (created_by = ? OR assigned_user_id = ?)'}`, isAdmin ? [workspaceId] : [workspaceId, me, me]).catch(() => null);
    out.scheduler = { next7Days: n(ev), mine: !isAdmin };
  }
  // CRM support is shared across workspaces, for people with a CRM grant only.
  const crm = me ? await require('../crm/crmAccess').accessFor(me).catch(() => null) : null;
  if (crm) {
    const t = await get(`SELECT SUM(status NOT IN ('Resolved', 'Closed')) AS open, SUM(status NOT IN ('Resolved', 'Closed') AND priority = 'High') AS high FROM crm_support_tickets`).catch(() => null);
    const c = await get('SELECT COUNT(*) AS n FROM crm_companies').catch(() => null);
    out.crm = { openTickets: Number(t?.open) || 0, highPriority: Number(t?.high) || 0, customers: n(c) };
  }
  return out;
}

async function getDashboard(workspaceId, query = {}, ctx = null) {
  // Lead numbers count only the leads this person may see.
  const vis = ctx ? leadAccess.visibleSql(ctx, 'l') : ALL_LEADS;
  const settings = await settingsService.getSettings(workspaceId);
  const tz = settings.timezone || 'UTC';
  const { start, end, prevStart, prevEnd } = resolveRange(query, tz);

  const [current, previous] = await Promise.all([periodKpis(workspaceId, start, end, vis), periodKpis(workspaceId, prevStart, prevEnd, vis)]);
  const posts = current.summary.posts;
  const prevHasPosts = previous.summary.publishedCount > 0;
  const prevLeadsExist = !!(await get(`SELECT l.id FROM leads l WHERE l.workspace_id = ? AND ${vis.sql} AND l.created_at < ? LIMIT 1`, [workspaceId, ...vis.params, toDbDateTime(prevEnd)]));

  // Campaign counts are not time-bound: they describe the current portfolio.
  const campaignRows = await all(
    `SELECT id, name, objective, status, generation_status, platforms_json, channels, start_date, end_date, source, created_at
     FROM campaigns WHERE workspace_id = ? ORDER BY id DESC LIMIT 200`,
    [workspaceId]
  );
  const activeCampaigns = campaignRows.filter(c => ['Active', 'Running', 'Scheduled'].includes(c.status));

  const c = current.kpis;
  const p = previous.kpis;
  const kpis = {
    totalCampaigns: { value: campaignRows.length, change: null },
    activeCampaigns: { value: activeCampaigns.length, change: null },
    publishedPosts: { value: c.publishedPosts, change: compare(c.publishedPosts, p.publishedPosts, prevHasPosts) },
    reach: { ...c.reach, change: compare(c.reach.value, p.reach.value, prevHasPosts) },
    impressions: { ...c.impressions, change: compare(c.impressions.value, p.impressions.value, prevHasPosts) },
    engagementRate: { ...c.engagementRate, change: compare(c.engagementRate.value, p.engagementRate.value, prevHasPosts) },
    clicks: { ...c.clicks, change: compare(c.clicks.value, p.clicks.value, prevHasPosts) },
    leads: { ...c.leads, change: compare(c.leads.value, p.leads.value, prevLeadsExist) }
  };

  // Daily series: metrics of posts by publish day (latest collected values) + leads created per day.
  const days = [];
  for (let d = new Date(start); d < end; d = new Date(d.getTime() + 86400000)) days.push(dayKey(d, tz));
  const uniqueDays = [...new Set([...days, dayKey(new Date(end.getTime() - 1), tz)])];
  const byDay = Object.fromEntries(uniqueDays.map(k => [k, { date: k, posts: 0, reach: [], impressions: [], engagements: [], clicks: [] }]));
  for (const post of posts) {
    const k = dayKey(post.publishedAt, tz);
    if (!byDay[k]) continue;
    byDay[k].posts += 1;
    byDay[k].reach.push(post.metrics.reach.value);
    byDay[k].impressions.push(post.metrics.impressions.value);
    byDay[k].engagements.push(postEngagements(post));
    byDay[k].clicks.push(post.metrics.clicks.value);
  }
  const leadRows = await all(`SELECT l.created_at FROM leads l WHERE l.workspace_id = ? AND ${vis.sql} AND l.created_at >= ? AND l.created_at < ?`, [workspaceId, ...vis.params, toDbDateTime(start), toDbDateTime(end)]);
  const leadsByDay = {};
  for (const r of leadRows) {
    const k = dayKey(r.created_at, tz);
    leadsByDay[k] = (leadsByDay[k] || 0) + 1;
  }
  const series = uniqueDays.map(k => {
    const d = byDay[k];
    const point = { date: k, posts: d.posts, leads: leadsByDay[k] || 0 };
    // No posts that day => no value (gap), not zero.
    for (const m of SERIES_KEYS) point[m] = d.posts ? sumAvailable(d[m]) : null;
    return point;
  });

  // Campaign comparison + table.
  const contentStats = await all(
    `SELECT campaign_id, status, COUNT(*) AS c, MIN(CASE WHEN status = 'scheduled' THEN scheduled_at END) AS next_scheduled
     FROM content_items WHERE workspace_id = ? AND campaign_id IS NOT NULL GROUP BY campaign_id, status`,
    [workspaceId]
  );
  const statsByCampaign = {};
  for (const r of contentStats) {
    const s = (statsByCampaign[r.campaign_id] = statsByCampaign[r.campaign_id] || { counts: {}, nextScheduled: null });
    s.counts[r.status] = Number(r.c);
    if (r.next_scheduled && (!s.nextScheduled || new Date(r.next_scheduled) < new Date(s.nextScheduled))) s.nextScheduled = r.next_scheduled;
  }
  const metricsByCampaign = current.summary.byCampaign;
  const campaigns = campaignRows.map(row => {
    let platforms = [];
    try { platforms = JSON.parse(row.platforms_json || '[]'); } catch (e) { platforms = []; }
    if (!platforms.length && row.channels) platforms = String(row.channels).split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
    const m = metricsByCampaign[row.id];
    const campaignPosts = posts.filter(x => x.campaignId === row.id);
    return {
      id: row.id,
      name: row.name,
      objective: row.objective,
      status: row.status,
      generationStatus: row.generation_status,
      source: row.source,
      platforms,
      startDate: row.start_date,
      endDate: row.end_date,
      nextScheduled: statsByCampaign[row.id]?.nextScheduled || null,
      contentCounts: statsByCampaign[row.id]?.counts || {},
      publishedInRange: m?.posts || 0,
      metrics: {
        reach: m ? m.metrics.reach.value : null,
        clicks: m ? m.metrics.clicks.value : null,
        engagements: sumAvailable(campaignPosts.map(postEngagements))
      }
    };
  });

  // Platform performance: only connected accounts' platforms.
  const accounts = await accountService.listAccounts(workspaceId);
  const connectedPlatforms = [...new Set(accounts.filter(a => a.status === 'connected').map(a => a.platformKey).filter(Boolean))];
  const platforms = ['facebook', 'instagram', 'linkedin', 'youtube'].map(key => {
    const connected = connectedPlatforms.includes(key);
    const accts = accounts.filter(a => a.platformKey === key);
    const pp = posts.filter(x => x.platformKey === key);
    const followers = current.summary.followers.filter(f => f.platformKey === key);
    return {
      key,
      connected,
      accounts: accts.map(a => ({ id: a.id, name: a.displayName, status: a.status })),
      posts: pp.length,
      reach: sumAvailable(pp.map(x => x.metrics.reach.value)),
      engagements: sumAvailable(pp.map(postEngagements)),
      clicks: sumAvailable(pp.map(x => x.metrics.clicks.value)),
      followers: sumAvailable(followers.map(f => f.latest))
    };
  });

  // Post status donut (all content in the workspace) + campaign status counts.
  const statusRows = await all('SELECT status, COUNT(*) AS c FROM content_items WHERE workspace_id = ? GROUP BY status', [workspaceId]);
  const postStatus = Object.fromEntries(statusRows.map(r => [r.status, Number(r.c)]));
  const campaignStatus = {};
  for (const row of campaignRows) campaignStatus[row.status || 'Draft'] = (campaignStatus[row.status || 'Draft'] || 0) + 1;

  // Upcoming activities and items needing attention.
  const scheduled = await all(
    `SELECT c.*, a.display_name AS account_name FROM content_items c
     LEFT JOIN social_accounts a ON a.workspace_id = c.workspace_id AND a.id = c.social_account_id
     WHERE c.workspace_id = ? AND c.status = 'scheduled' ORDER BY c.scheduled_at ASC LIMIT 8`,
    [workspaceId]
  );
  const pendingApprovals = await all("SELECT * FROM content_items WHERE workspace_id = ? AND status = 'review' ORDER BY COALESCE(updated_at, created_at) DESC LIMIT 8", [workspaceId]);
  const failedJobs = await all(
    `SELECT j.id, j.status, j.last_error, j.updated_at, j.content_item_id, c.title, c.platform_key, a.display_name AS account_name
     FROM publishing_jobs j
     JOIN content_items c ON c.workspace_id = j.workspace_id AND c.id = j.content_item_id
     JOIN social_accounts a ON a.workspace_id = j.workspace_id AND a.id = j.social_account_id
     WHERE j.workspace_id = ? AND j.status IN ('failed', 'needs_review') ORDER BY j.updated_at DESC LIMIT 8`,
    [workspaceId]
  );
  const attention = [
    ...accounts.filter(a => a.status !== 'connected').map(a => ({ type: 'account', id: a.id, title: `${a.displayName} is ${a.status}`, detail: a.statusDetail || 'Reconnect this account.' })),
    ...campaignRows.filter(r => r.generation_status === 'failed').map(r => ({ type: 'campaign', id: r.id, title: `Generation failed: ${r.name}`, detail: 'Open the campaign to retry.' }))
  ];

  // Demo/test data is flagged so it is never mistaken for real performance.
  const metricSources = new Set();
  for (const post of posts) for (const m of Object.values(post.metrics)) if (m.source) metricSources.add(m.source);
  const demoSources = [...metricSources].filter(s => !/_api$/.test(s));
  const demoAccounts = accounts.filter(a => /\b(demo|test)\b/i.test(a.displayName || ''));

  const emailKinds = { mail: canSeeEmailCampaigns(ctx), ai: canSeeAiCampaigns(ctx), product: canSeeProductEmails(ctx) };
  const emailSummary = emailKinds.mail || emailKinds.ai || emailKinds.product ? await emailCampaignSummary(workspaceId, start, end, emailKinds) : null;
  return {
    range: { from: start.toISOString(), to: end.toISOString(), previousFrom: prevStart.toISOString(), previousTo: prevEnd.toISOString(), timezone: tz },
    kpis,
    series,
    campaigns,
    platforms,
    postStatus,
    campaignStatus,
    activities: {
      scheduled: scheduled.map(r => ({ ...contentService.present(r), accountName: r.account_name })),
      pendingApprovals: pendingApprovals.map(contentService.present),
      failedJobs,
      attention
    },
    // Email campaigns (Mail Center): only for people who may open Mail Center → Campaigns.
    emailCampaigns: emailSummary,
    overview: await overallSummary(ctx, workspaceId, { start, end, vis, kpis, email: emailSummary }),
    followers: current.summary.followers,
    topPosts: current.summary.topPosts.slice(0, 5),
    dataQuality: {
      containsDemoData: demoSources.length > 0 || demoAccounts.length > 0,
      demoSources,
      demoAccounts: demoAccounts.map(a => a.displayName),
      connectedAccounts: accounts.filter(a => a.status === 'connected').length,
      postsWithoutMetrics: posts.filter(x => Object.values(x.metrics).every(m => m.availability === 'not_collected')).length
    },
    insights: buildInsights({ kpis, platforms, campaigns, posts, postStatus, failedJobs, accounts, prevHasPosts })
  };
}

function fmt(n) {
  return Number(n).toLocaleString('en-US');
}

/**
 * Rule-based insights computed from the data above (no AI call, no invented numbers).
 * Each insight names the dashboard section that holds its supporting data.
 */
function buildInsights({ kpis, platforms, campaigns, posts, postStatus, failedJobs, accounts, prevHasPosts }) {
  const out = [];
  if (!accounts.some(a => a.status === 'connected')) {
    out.push({ tone: 'info', title: 'Connect a social account', text: 'No account is connected, so there are no platform metrics yet. Connect Facebook, Instagram, LinkedIn or YouTube to start measuring.', link: { route: 'social', section: 'accounts' } });
  }
  if (failedJobs.length) {
    out.push({ tone: 'danger', title: `${failedJobs.length} publication${failedJobs.length > 1 ? 's need' : ' needs'} attention`, text: 'Some posts failed or have an unknown outcome. Check the platform, then retry from the Publishing Queue.', link: { route: 'social', section: 'queue', status: 'failed' } });
  }
  if (postStatus.review) {
    out.push({ tone: 'warning', title: `${postStatus.review} post${postStatus.review > 1 ? 's' : ''} waiting for approval`, text: 'Approved content can be scheduled; unapproved drafts cannot be published.', link: { route: 'social', section: 'library', status: 'review' } });
  }
  const measured = platforms.filter(p => p.posts > 0 && p.engagements !== null);
  if (measured.length >= 2) {
    const ranked = measured.map(p => ({ ...p, avg: p.engagements / p.posts })).sort((a, b) => b.avg - a.avg);
    out.push({ tone: 'success', title: `${cap(ranked[0].key)} has the highest engagement per post`, text: `${cap(ranked[0].key)} averages ${fmt(ranked[0].avg.toFixed(1))} engagements per post vs ${fmt(ranked[ranked.length - 1].avg.toFixed(1))} on ${cap(ranked[ranked.length - 1].key)} in this period.`, link: { anchor: 'platforms' } });
  }
  const top = posts.filter(p => postEngagements(p) !== null).sort((a, b) => postEngagements(b) - postEngagements(a))[0];
  if (top) {
    out.push({ tone: 'success', title: 'Top performing post', text: `"${top.title || 'Untitled'}" on ${cap(top.platformKey)} has ${fmt(postEngagements(top))} engagements${top.metrics.reach.value !== null ? ` from a reach of ${fmt(top.metrics.reach.value)}` : ''}.`, link: { route: 'social', section: 'analytics' } });
  }
  const unavailable = ['reach', 'impressions', 'clicks'].filter(k => kpis[k].coverage.total > 0 && kpis[k].coverage.available === 0);
  if (unavailable.length) {
    out.push({ tone: 'info', title: `${unavailable.map(cap).join(', ')} not reported`, text: 'The connected platforms did not return these metrics for your posts. This usually means a missing insights permission or a metric the platform no longer provides.', link: { route: 'social', section: 'accounts' } });
  }
  if (kpis.publishedPosts.value === 0 && accounts.some(a => a.status === 'connected')) {
    out.push({ tone: 'info', title: 'Nothing published in this period', text: 'There are no provider-confirmed posts in the selected range. Schedule approved content to start collecting performance data.', link: { route: 'social', section: 'calendar' } });
  }
  if (kpis.reach.change && kpis.reach.change.pct !== null && prevHasPosts) {
    const up = kpis.reach.change.pct >= 0;
    out.push({ tone: up ? 'success' : 'warning', title: `Reach ${up ? 'up' : 'down'} ${Math.abs(kpis.reach.change.pct)}%`, text: 'Compared with the previous period of the same length, based on posts with reported reach.', link: { anchor: 'performance' } });
  }
  const idle = campaigns.filter(c => c.status === 'Active' && !c.nextScheduled && !(c.contentCounts.published > 0));
  if (idle.length) {
    out.push({ tone: 'warning', title: `${idle.length} active campaign${idle.length > 1 ? 's have' : ' has'} nothing scheduled`, text: `${idle.slice(0, 2).map(c => `"${c.name}"`).join(', ')}${idle.length > 2 ? '…' : ''} — schedule approved posts to keep them running.`, link: { anchor: 'campaigns' } });
  }
  return out.slice(0, 6);
}

const PLATFORM_NAMES = { facebook: 'Facebook', instagram: 'Instagram', linkedin: 'LinkedIn', youtube: 'YouTube', x: 'X' };

function cap(s) {
  const key = String(s || '');
  return PLATFORM_NAMES[key] || key.charAt(0).toUpperCase() + key.slice(1);
}

module.exports = {
  emailCampaignSummary,
  overallSummary, getDashboard, resolveRange, buildInsights, compare, localMidnightForTest: localMidnight };
