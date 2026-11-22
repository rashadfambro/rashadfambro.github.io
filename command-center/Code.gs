/**
 * Rashad Fambro Consulting — Command Center (Google Apps Script web app)
 * -----------------------------------------------------------------------
 * A private dashboard for running the business: today's alerts, pipeline, clients and licenses,
 * finances, requests to the agent team, and an activity log.
 *
 * Security
 *   • Deploy as a web app with Execute as: Me and Who has access: Only myself. Google sign-in is the
 *     front door; every server call also checks that the signed-in user is the owner.
 *   • It reads the lead-engine Sheet by ID. License actions go to the lead engine's admin endpoint
 *     with a shared token, so the usual client emails are sent by the same code as always.
 *   • Settings live in Script properties, never in this file: LEADS_SHEET_ID, LEAD_ENGINE_URL, ADMIN_TOKEN.
 *   • Every action is written to the Log tab. Page output is escaped in the browser.
 *
 * Setup: see command-center/README.md.
 */

const CC = {
  OWNER_EMAIL: 'rashadfambro@gmail.com',
  TIMEZONE: 'America/Los_Angeles',
  // Plan prices for the monthly-revenue estimate. Keep in step with the website CONFIG.
  PLAN_PRICES: { std: { Essentials: 50, Growth: 90, Pro: 150 }, prop: { Essentials: 90, Growth: 150, Pro: 250 } },
  PROPERTY_TOOLS: ['property', 'resort', 'housekeeping', 'package'],
  ALERT_QUERY: 'is:unread in:inbox -category:promotions -category:social -category:forums newer_than:3d',
  // The inbox panel shows business mail only: these senders, anyone in your Leads/Prospects/Licenses/Orders tabs,
  // and the business's own alert subjects. Everything else in the mailbox is left out.
  BUSINESS_SENDERS: ['calendly.com', 'squareup.com', 'messaging.squareup.com', 'paypal.com', 'formsubmit.co', 'upwork.com', 'contra.com', 'clutch.co'],
  BUSINESS_SUBJECT: /^\s*\[(lead|trial|order|alert|test|daily brief|payment)|free workflow audit|trial request|order request|new website lead|proposal request|new event:|canceled event:|invitation from an invitee/i,
  STAGES: ['New', 'Not contacted', 'Draft ready', 'Contacted', 'Replied', 'Booked', 'Trial', 'Proposal sent', 'Ordered', 'Won', 'Lost', 'Do not contact', 'Spam'],
  RANK: { 'New': 0, 'Not contacted': 0, 'Draft ready': 0, 'Contacted': 1, 'Replied': 2, 'Booked': 3, 'Trial': 4, 'Proposal sent': 5, 'Ordered': 5.5, 'Won': 6 },
  AGENTS: ['chief-of-staff', 'pipeline-coordinator', 'lead-researcher', 'outreach-writer', 'scheduler', 'billing-coordinator',
    'client-success', 'project-manager', 'product-manager', 'mvp-builder', 'qa-engineer', 'release-manager', 'social-media-manager']
};
const REQUEST_HEADERS = ['Time', 'Request ID', 'Agent', 'Priority', 'Client / topic', 'Request', 'Status', 'Response', 'Link', 'Updated'];
const FINANCE_HEADERS = ['Date', 'Type', 'Category', 'Description', 'Amount', 'Client', 'Method', 'Reference', 'Product', 'Repeats'];
const PROSPECT_HEADERS = ['Added', 'Business', 'Contact', 'Email', 'Phone', 'City', 'Industry', 'Tools to pitch', 'Source', 'Status', 'Last activity', 'Next step', 'Notes'];
// Which tab and columns each kind of contact uses (columns are found by header name, so column order can change).
const KINDS = {
  lead: { tab: 'Leads', name: 'Name', activity: 'Last contact', fields: ['Name', 'Business', 'Email', 'Phone', 'Industry', 'Status'] },
  prospect: { tab: 'Prospects', name: 'Contact', activity: 'Last activity', fields: ['Contact', 'Business', 'Email', 'Phone', 'City', 'Industry', 'Tools to pitch', 'Status', 'Next step'] }
};
// Test data: the lead engine keeps staging traffic in "TEST ..." tabs. env 'test' points every read and action there.
let ENV_ = 'live';
function setEnv_(env) { ENV_ = env === 'test' ? 'test' : 'live'; }
function tname_(name) { return ENV_ === 'test' ? 'TEST ' + name : name; }

/* ======================= web app ======================= */

function doGet() {
  if (!isOwner_()) {
    const seen = Session.getActiveUser().getEmail() || 'no signed-in Google account was shared with this app';
    return HtmlService.createHtmlOutput('<div style="font:16px system-ui;max-width:560px;margin:40px auto;line-height:1.5">' +
      '<h2>Command Center: Not Authorized</h2><p>This page only opens for the owner account. Google reported: <b>' +
      String(seen).replace(/[<>&"]/g, '') + '</b>.</p><p>Fixes: open the link in a browser window signed in to only your business Google account ' +
      '(or a private window), and check the deployment is set to <b>Execute as: Me</b> and <b>Who has access: Only myself</b>.</p></div>')
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
  }
  return HtmlService.createTemplateFromFile('Index').evaluate()
    .setTitle('Command Center · Rashad Fambro Consulting')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function isOwner_() {
  const me = (Session.getActiveUser().getEmail() || '').toLowerCase();
  return me === CC.OWNER_EMAIL.toLowerCase();
}
function guard_() { if (!isOwner_()) throw new Error('Not authorized'); }
function prop_(k) { return PropertiesService.getScriptProperties().getProperty(k) || ''; }
function book_() {
  const id = prop_('LEADS_SHEET_ID');
  if (!id) throw new Error('Set LEADS_SHEET_ID in Project Settings → Script properties');
  return SpreadsheetApp.openById(id);
}
function tab_(name, headers) {
  name = tname_(name);
  const ss = book_(); let sh = ss.getSheetByName(name);
  if (!sh && headers) { sh = ss.insertSheet(name); sh.appendRow(headers); sh.setFrozenRows(1); sh.getRange(1, 1, 1, headers.length).setFontWeight('bold'); }
  return sh;
}
/** Rows of a tab as objects. tail = only the last N rows (fast for long tabs like Log). _row is the real sheet row. */
function values_(name, tail) {
  const sh = tab_(name); if (!sh) return [];
  const last = sh.getLastRow(), cols = sh.getLastColumn ? sh.getLastColumn() : 0;
  if (last < 2 || !cols) return [];
  const h = sh.getRange(1, 1, 1, cols).getValues()[0];
  const first = tail ? Math.max(2, last - tail + 1) : 2;
  const v = sh.getRange(first, 1, last - first + 1, cols).getValues();
  return v.map((r, i) => { const o = { _row: first + i }; h.forEach((k, j) => o[k] = r[j] instanceof Date ? r[j].toISOString() : r[j]); return o; })
    .filter(o => h.some(k => k && o[k] !== ''));
}
function log_(action, target, result) {
  tab_('Log', ['Time', 'Source', 'Action', 'Target', 'Result']).appendRow([new Date(), 'command-center', action, String(target).slice(0, 200), String(result).slice(0, 500)]);
}

/* ======================= data for the dashboard ======================= */

/** Everything the dashboard shows, in one call. */
function getDashboard(env) {
  guard_();
  setEnv_(env);
  const data = {
    leads: values_('Leads'), prospects: values_('Prospects'), licenses: values_('Licenses'), orders: values_('Orders'),
    finance: values_('Finance', 2000), requests: values_('Requests', 150), log: values_('Log', 60).reverse()
  };
  const summary = summarize_(data, new Date().toISOString(), CC);
  return {
    summary: summary,
    leads: data.leads.slice(-2000).reverse(), prospects: data.prospects.slice(-2000).reverse(),
    licenses: data.licenses, orders: data.orders.slice(-1000).reverse(), finance: data.finance.slice(-2000).reverse(),
    requests: data.requests.slice(-100).reverse(), log: data.log,
    agents: CC.AGENTS, generated: new Date().toISOString(), env: ENV_, stages: CC.STAGES,
    theme: PropertiesService.getUserProperties().getProperty('theme') || 'dark', settings: getSettings_()
  };
}

/** The slower parts (Gmail and Calendar), loaded after the dashboard is already on screen. */
function getExtras(env, days, fresh) {
  guard_(); setEnv_(env);
  // Gmail allows a limited number of reads a day, so results are kept for 10 minutes (any send/save/discard clears them).
  const key = extrasKey_(days), cache = CacheService.getUserCache();
  if (!fresh) { const hit = cache.get(key); if (hit) { try { return JSON.parse(hit); } catch (e) {} } }
  const data = { leads: values_('Leads'), prospects: values_('Prospects'), licenses: values_('Licenses'), orders: values_('Orders', 300) };
  const c = contacts_(data);
  const out = { calendar: calendar_(), inbox: inbox_(c, days), drafts: drafts_(c), from: fromAddresses_(), at: new Date().toISOString() };
  if (GMAIL_ERROR_) out.gmailError = GMAIL_ERROR_;
  const json = JSON.stringify(out); if (json.length < 95000 && !out.gmailError) cache.put(key, json, 600);
  return out;
}
function extrasKey_(days) { return 'extras:' + ENV_ + ':' + ([1, 3, 7, 14].indexOf(Number(days)) >= 0 ? Number(days) : 3); }
function bustExtras_() { try { const k = []; ['live', 'test'].forEach(e => [1, 3, 7, 14].forEach(d => k.push('extras:' + e + ':' + d))); CacheService.getUserCache().removeAll(k); } catch (e) {} }

/* ======================= settings ======================= */
const SETTING_DEFAULTS = { theme: 'dark', env: 'live', startTab: 'today', refreshMin: 5, inboxDays: 3, bccMe: false, signature: 'Rashad Fambro\nIT Software Consultant, Rashad Fambro Consulting' };
function getSettings_() {
  let s = {}; try { s = JSON.parse(PropertiesService.getUserProperties().getProperty('settings') || '{}'); } catch (e) {}
  return Object.assign({}, SETTING_DEFAULTS, s);
}
/** Save Command Center settings (kept per user in Google, so they follow you to any device). */
function saveSettings(s) {
  guard_();
  s = s || {};
  const out = getSettings_();
  if (['dark', 'light', 'midnight', 'contrast'].indexOf(s.theme) >= 0) out.theme = s.theme;
  if (['live', 'test'].indexOf(s.env) >= 0) out.env = s.env;
  if (['today', 'pipeline', 'emails', 'clients', 'finance', 'agents', 'log'].indexOf(s.startTab) >= 0) out.startTab = s.startTab;
  if ([0, 5, 15, 30].indexOf(Number(s.refreshMin)) >= 0) out.refreshMin = Number(s.refreshMin);
  if ([1, 3, 7, 14].indexOf(Number(s.inboxDays)) >= 0) out.inboxDays = Number(s.inboxDays);
  if (typeof s.bccMe === 'boolean') out.bccMe = s.bccMe;
  if (typeof s.signature === 'string') out.signature = clip_(s.signature, 400);
  PropertiesService.getUserProperties().setProperty('settings', JSON.stringify(out));
  PropertiesService.getUserProperties().setProperty('theme', out.theme);
  log_('settings:save', '', Object.keys(s).join(', '));
  return out;
}

/** Pure function (no Google services), so it can be unit-tested. */
function summarize_(d, nowIso, cfg) {
  const now = new Date(nowIso), day = 86400000;
  const days = (iso) => iso ? Math.round((new Date(iso) - now) / day) : null;
  const sameMonth = (iso) => { const x = new Date(iso); return x.getFullYear() === now.getFullYear() && x.getMonth() === now.getMonth(); };
  const sameYear = (iso) => new Date(iso).getFullYear() === now.getFullYear();
  const money = (v) => Number(String(v).replace(/[^\d.-]/g, '')) || 0;
  const alerts = [];
  const pipeline = {};
  d.leads.forEach(l => { const s = l.Status || 'New'; pipeline[s] = (pipeline[s] || 0) + 1; });
  const newLeads = d.leads.filter(l => (l.Status || 'New') === 'New');
  newLeads.forEach(l => alerts.push({ level: Number(l.Score) >= 60 ? 'high' : 'info', kind: 'Lead', text: (l.Business || l.Name || l.Email) + ' (score ' + (l.Score || 0) + ', ' + (l.Form || 'website') + ')', ref: l.Email }));
  d.licenses.forEach(x => {
    const left = days(x['Ends / paid through']);
    if (x.Status === 'Trial' && left !== null && left >= 0 && left <= 3) alerts.push({ level: 'warn', kind: 'Trial ending', text: x.Business + ': ' + left + ' day(s) left', ref: x.Key });
    if (x.Status === 'Past due') alerts.push({ level: 'high', kind: 'Past due', text: x.Business + ' (' + x.Tools + ')', ref: x.Key });
    if (x.Status === 'Active' && left !== null && left >= 0 && left <= 5) alerts.push({ level: 'info', kind: 'Renewal', text: x.Business + ' renews in ' + left + ' day(s)', ref: x.Key });
  });
  d.orders.filter(o => o.Status === 'Awaiting payment').forEach(o => alerts.push({ level: 'warn', kind: 'Unpaid order', text: (o.Business || o.Name) + ': $' + money(o['Amount due']) + ' ' + (o.Item || ''), ref: o['Order ID'] }));
  d.requests.filter(r => r.Status === 'Done' && days(r.Updated) !== null && days(r.Updated) >= -2).forEach(r => alerts.push({ level: 'info', kind: 'Agent reply', text: r.Agent + ': ' + String(r.Request).slice(0, 80), ref: r['Request ID'] }));

  const price = (tools, plan) => {
    const tier = /Pro/.test(plan) ? 'Pro' : /Growth/.test(plan) ? 'Growth' : 'Essentials';
    return String(tools || '').split(',').filter(Boolean).reduce((s, t) => s + cfg.PLAN_PRICES[cfg.PROPERTY_TOOLS.indexOf(t.trim()) >= 0 ? 'prop' : 'std'][tier], 0);
  };
  const active = d.licenses.filter(x => ['Active', 'Past due'].indexOf(x.Status) >= 0);
  const mrr = active.reduce((s, x) => s + price(x.Tools, x.Plan), 0);
  const paidOrders = d.orders.filter(o => o.Status === 'Paid');
  const income = d.finance.filter(f => /income/i.test(f.Type)), expense = d.finance.filter(f => /expense/i.test(f.Type));
  const revMonth = paidOrders.filter(o => sameMonth(o.Received)).reduce((s, o) => s + money(o['Amount due']), 0) + income.filter(f => sameMonth(f.Date)).reduce((s, f) => s + money(f.Amount), 0);
  const revYear = paidOrders.filter(o => sameYear(o.Received)).reduce((s, o) => s + money(o['Amount due']), 0) + income.filter(f => sameYear(f.Date)).reduce((s, f) => s + money(f.Amount), 0);
  const costMonth = expense.filter(f => sameMonth(f.Date)).reduce((s, f) => s + Math.abs(money(f.Amount)), 0);
  const costYear = expense.filter(f => sameYear(f.Date)).reduce((s, f) => s + Math.abs(money(f.Amount)), 0);
  const won = d.leads.filter(l => l.Status === 'Won').length, total = d.leads.length;
  const order = { high: 0, warn: 1, info: 2 };
  alerts.sort((a, b) => order[a.level] - order[b.level]);
  return {
    alerts: alerts, pipeline: pipeline,
    counts: { leads: total, newLeads: newLeads.length, prospects: d.prospects.length, trials: d.licenses.filter(x => x.Status === 'Trial').length,
      activeClients: active.length, founding: d.licenses.filter(x => /founding/i.test(x.Plan) && ['Active', 'Past due', 'Paused'].indexOf(x.Status) >= 0).length,
      openRequests: d.requests.filter(r => r.Status !== 'Done').length },
    finance: { mrrEstimate: mrr, revenueMonth: revMonth, revenueYear: revYear, costsMonth: costMonth, costsYear: costYear, profitYear: revYear - costYear },
    conversion: total ? Math.round(100 * won / total) : 0
  };
}

function calendar_() {
  try {
    const start = new Date(), end = new Date(Date.now() + 7 * 86400000);
    return CalendarApp.getDefaultCalendar().getEvents(start, end).slice(0, 25).map(e => ({ title: e.getTitle(), start: e.getStartTime().toISOString(), end: e.getEndTime().toISOString(), where: e.getLocation() }));
  } catch (e) { return []; }
}
/** Every email address in the business's own records (leads, prospects, clients, orders). */
function contacts_(d) {
  const set = {};
  [].concat(d.leads, d.prospects, d.licenses, d.orders).forEach(r => { const e = String(r.Email || '').trim().toLowerCase(); if (e) set[e] = true; });
  return set;
}
/** Pure function: is this message about the business? (unit-tested) */
function isBusinessMail_(from, subject, contacts, cfg) {
  const addr = String((String(from).match(/<([^>]+)>/) || [])[1] || from).trim().toLowerCase();
  const domain = addr.split('@')[1] || '';
  const fromSender = cfg.BUSINESS_SENDERS.some(s => domain === s || domain.slice(-(s.length + 1)) === '.' + s);
  // Square and PayPal also send marketing and personal statements: from them, only real payment messages count.
  if (fromSender && /(^|\.)(squareup|paypal)\.com$/.test(domain) && !/received|sent you|payment|paid|invoice|refund|dispute|deposit|payout/i.test(String(subject))) return !!contacts[addr];
  return fromSender || !!contacts[addr] || cfg.BUSINESS_SUBJECT.test(String(subject));
}
/** Unread business email from the last 3 days. Personal mail never appears. */
function inbox_(contacts, days) {
  try {
    const d = [1, 3, 7, 14].indexOf(Number(days)) >= 0 ? Number(days) : 3;
    const out = [], threads = GmailApp.search(CC.ALERT_QUERY.replace('newer_than:3d', 'newer_than:' + d + 'd'), 0, 40);
    const msgs = GmailApp.getMessagesForThreads ? GmailApp.getMessagesForThreads(threads) : threads.map(t => t.getMessages());   // one batch call, not one per thread
    threads.forEach((t, i) => {
      const m = msgs[i][msgs[i].length - 1];
      if (!isBusinessMail_(m.getFrom(), m.getSubject(), contacts || {}, CC)) return;
      out.push({ from: m.getFrom(), subject: m.getSubject(), date: m.getDate().toISOString(), business: true, link: 'https://mail.google.com/mail/u/0/#inbox/' + t.getId() });
    });
    return out.slice(0, 25);
  } catch (e) { gmailTrouble_(e); return []; }
}

/* ======================= actions ======================= */

/** Saves the chosen color theme for this Google account. */
function setTheme(theme) {
  guard_();
  if (['dark', 'light', 'midnight', 'contrast'].indexOf(theme) < 0) throw new Error('Unknown theme');
  saveSettings({ theme: theme });
  return theme;
}


/** License actions go through the lead engine so the usual emails go out. action: record_payment | pause | cancel | resend | mark_founding */
function licenseAction(action, key, env) {
  guard_(); setEnv_(env);
  if (['record_payment', 'pause', 'cancel', 'resend', 'mark_founding'].indexOf(action) < 0) throw new Error('Unknown action');
  if (!/^RFL?-\d{8}-[0-9A-Z]{6}$/.test(String(key))) throw new Error('Bad license key');
  const url = prop_('LEAD_ENGINE_URL'), token = prop_('ADMIN_TOKEN');
  if (!url || token.length < 24) throw new Error('Set LEAD_ENGINE_URL and ADMIN_TOKEN (24+ characters) in Script properties');
  const res = UrlFetchApp.fetch(url, { method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
    payload: JSON.stringify({ type: 'admin', env: ENV_ === 'test' ? 'staging' : 'production', token: token, action: action, key: key }) });
  let out; try { out = JSON.parse(res.getContentText()); } catch (e) { out = { ok: false, error: 'bad response ' + res.getResponseCode() }; }
  log_('license:' + action, key, out.ok ? 'ok' : out.error);
  if (!out.ok) throw new Error(out.error || 'Lead engine refused the action');
  return out;
}

/** Change a lead's status by hand (moves automatically too; see syncPipeline in the lead engine). */
function setLeadStatus(row, status) {
  guard_();
  if (CC.STAGES.indexOf(status) < 0) throw new Error('Unknown status');
  const sh = tab_('Leads'); row = Number(row);
  if (!(row >= 2 && row <= sh.getLastRow())) throw new Error('Bad row');
  const before = sh.getRange(row, 3).getValue();
  sh.getRange(row, 3).setValue(status);
  log_('lead:status', sh.getRange(row, 8).getValue(), before + ' → ' + status);
  return true;
}

/* ======================= prospects & pipeline ======================= */

function headerMap_(sh) { const h = sh.getRange(1, 1, 1, sh.getLastColumn ? sh.getLastColumn() : 30).getValues()[0]; const m = {}; h.forEach((k, i) => { if (k) m[k] = i + 1; }); return m; }
function cleanEmail_(v) { v = String(v || '').trim(); if (v && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) throw new Error('That email address does not look right'); return v; }
function clip_(v, n) { return String(v == null ? '' : v).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '').slice(0, n || 200); }
function plain_(s) {
  return String(s == null ? '' : s).replace(/[\u2018\u2019]/g, "'").replace(/[\u201c\u201d]/g, '"').replace(/[\u2013\u2014]/g, '-').replace(/\u2026/g, '...')
    .replace(/\u00a0/g, ' ').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/[^\x09\x0A\x0D\x20-\x7E]/g, '');
}
/** Finds the record: by row, confirmed by email, so a re-sorted sheet can never update the wrong person. */
function locate_(kind, ref) {
  const k = KINDS[kind]; if (!k) throw new Error('Unknown record type');
  const sh = tab_(k.tab, kind === 'prospect' ? PROSPECT_HEADERS : null); if (!sh) throw new Error('No ' + k.tab + ' tab yet');
  const h = headerMap_(sh), last = sh.getLastRow(), row = Number(ref && ref.row);
  const norm = (v) => String(v == null ? '' : v).trim().toLowerCase().replace(/\s+/g, ' ');
  const email = norm(ref && ref.email), biz = norm(ref && ref.business);
  if (!email && !biz) throw new Error('Missing record details. Refresh and try again.');
  const emailAt = (r) => norm(sh.getRange(r, h.Email).getValue());
  const nameAt = (r) => norm(sh.getRange(r, h.Business).getValue());
  // Same row still holds the same person (email when both have one, otherwise business name)
  const matches = (r) => (email && emailAt(r) === email) || (biz && nameAt(r) === biz && (!email || !emailAt(r)));
  if (row >= 2 && row <= last && matches(row)) return { sh: sh, h: h, row: row, k: k };
  // The sheet was sorted or rows were added: find the same person elsewhere
  const hits = [];
  for (let r = 2; r <= last; r++) if (matches(r)) hits.push(r);
  if (hits.length === 1) return { sh: sh, h: h, row: hits[0], k: k };
  if (hits.length > 1) throw new Error('More than one record matches ' + (ref.business || ref.email) + '. Add an email or a unique name, then try again.');
  throw new Error('That record moved or was deleted. Refresh and try again.');
}
function note2_(x, text) {
  const c = x.sh.getRange(x.row, x.h.Notes); const stamp = Utilities.formatDate(new Date(), CC.TIMEZONE, 'yyyy-MM-dd');
  c.setValue((c.getValue() ? c.getValue() + ' · ' : '') + stamp + ' ' + clip_(String(text).replace(/ · /g, ' - ').replace(/\r?\n/g, ' / '), 4000));
  if (x.h[x.k.activity]) x.sh.getRange(x.row, x.h[x.k.activity]).setValue(new Date());
}

/** Edit a lead or prospect: names, contact details, stage, next step. */
function saveContact(kind, ref, fields, env) {
  guard_(); setEnv_(env);
  const x = locate_(kind, ref), changed = [];
  Object.keys(fields || {}).forEach(f => {
    if (x.k.fields.indexOf(f) < 0 || !x.h[f]) return;
    let v = f === 'Email' ? cleanEmail_(fields[f]) : clip_(fields[f], f === 'Next step' ? 300 : 120);
    if (f === 'Status' && CC.STAGES.indexOf(v) < 0) throw new Error('Unknown status');
    const before = x.sh.getRange(x.row, x.h[f]).getValue();
    if (String(before) !== String(v)) { x.sh.getRange(x.row, x.h[f]).setValue(v); changed.push(f === 'Status' ? 'Status ' + (before || 'New') + ' -> ' + v : f); }
  });
  if (changed.length) { note2_(x, 'edited: ' + changed.join(', ')); log_(kind + ':edit', x.sh.getRange(x.row, x.h.Business).getValue(), changed.join('; ')); }
  return { ok: true, changed: changed };
}

/** Add a dated note to a lead or prospect. */
function addNote(kind, ref, text, env) {
  guard_(); setEnv_(env);
  text = String(text || '').trim(); if (!text) throw new Error('Write a note first');
  const x = locate_(kind, ref); note2_(x, text);
  log_(kind + ':note', x.sh.getRange(x.row, x.h.Business).getValue(), clip_(text, 120));
  return true;
}

/** Add a prospect by hand (walk-in, referral, event). */
function addProspect(fields, env) {
  guard_(); setEnv_(env);
  const f = fields || {};
  const business = clip_(f.Business, 120).trim(); if (!business) throw new Error('Business name is required');
  const email = cleanEmail_(f.Email);
  const sh = tab_('Prospects', PROSPECT_HEADERS), h = headerMap_(sh), row = new Array(Object.keys(h).length).fill('');
  const put = (k, v) => { if (h[k]) row[h[k] - 1] = v; };
  put('Added', new Date()); put('Business', business); put('Contact', clip_(f.Contact, 120)); put('Email', email); put('Phone', clip_(f.Phone, 40));
  put('City', clip_(f.City, 80)); put('Industry', clip_(f.Industry, 80)); put('Tools to pitch', clip_(f['Tools to pitch'], 120));
  put('Source', clip_(f.Source || 'Command Center', 60)); put('Status', 'New'); put('Next step', clip_(f['Next step'], 300));
  put('Notes', f.Notes ? Utilities.formatDate(new Date(), CC.TIMEZONE, 'yyyy-MM-dd') + ' ' + clip_(f.Notes, 500) : '');
  sh.appendRow(row);
  log_('prospect:add', business, email || 'no email');
  return { ok: true, row: sh.getLastRow() };
}

/** Email a lead or prospect from your own Gmail: mode 'send' sends now, 'draft' saves it to Gmail Drafts.
 *  In test data, mail goes to you instead, marked [TEST to ...]. Moves New -> Contacted and logs it. */
function emailContact(kind, ref, subject, body, mode, env, opts) {
  guard_(); setEnv_(env); bustExtras_();
  opts = opts || {};
  const list_ = (v) => String(v || '').split(/[,;\s]+/).filter(Boolean).map(cleanEmail_).join(',');
  const cc = list_(opts.cc), bcc = list_(opts.bcc);
  subject = plain_(subject).replace(/\s+/g, ' ').trim(); body = plain_(body).trim();
  if (!subject || !body) throw new Error('Write a subject and a message');
  const x = locate_(kind, ref);
  let to = cleanEmail_(x.sh.getRange(x.row, x.h.Email).getValue()); if (!to) throw new Error('Add an email address first');
  const status = String(x.sh.getRange(x.row, x.h.Status).getValue() || 'New');
  if (status === 'Do not contact') throw new Error('This contact asked not to be emailed');
  const o = { name: 'Rashad Fambro' };
  if (ENV_ === 'test') { subject = '[TEST to ' + to + (cc ? ' cc ' + cc : '') + (bcc ? ' bcc ' + bcc : '') + '] ' + subject; to = CC.OWNER_EMAIL; }
  else { if (cc) o.cc = cc; if (bcc) o.bcc = bcc; }
  if (mode === 'send') GmailApp.sendEmail(to, subject, body, o);
  else GmailApp.createDraft(to, subject, body, o);
  if ((CC.RANK[status] || 0) < 1 && mode === 'send') x.sh.getRange(x.row, x.h.Status).setValue('Contacted');
  note2_(x, (mode === 'send' ? 'emailed: ' : 'draft saved: ') + subject + (cc ? ' (cc ' + cc + ')' : '') + (bcc ? ' (bcc ' + bcc + ')' : ''));
  log_(kind + ':' + (mode === 'send' ? 'email' : 'draft'), x.sh.getRange(x.row, x.h.Business).getValue(), subject);
  return { ok: true, mode: mode === 'send' ? 'send' : 'draft' };
}

/** Start a 14-day trial for a lead or prospect: the lead engine creates the trial and emails the link (fixed template). */
function startTrial(kind, ref, tools, env) {
  guard_(); setEnv_(env);
  const x = locate_(kind, ref), g = (k) => x.h[k] ? x.sh.getRange(x.row, x.h[k]).getValue() : '';
  const email = cleanEmail_(g('Email')); if (!email) throw new Error('Add an email address first');
  tools = clip_(tools || g('Tools to pitch'), 120).trim(); if (!tools) throw new Error('Choose the tool(s) for the trial');
  const url = prop_('LEAD_ENGINE_URL'); if (!url) throw new Error('Set LEAD_ENGINE_URL in Script properties');
  const res = UrlFetchApp.fetch(url, { method: 'post', contentType: 'text/plain;charset=utf-8', muteHttpExceptions: true,
    payload: JSON.stringify({ type: 'lead', form: 'trial', env: ENV_ === 'test' ? 'staging' : 'production', Name: String(g(x.k.name) || ''), Business: String(g('Business')), Email: email,
      Phone: String(g('Phone') || ''), Package: tools, Workflow: 'Trial started from the Command Center', source: 'command-center', page: 'command-center' }) });
  let out; try { out = JSON.parse(res.getContentText()); } catch (e) { out = { ok: false, error: 'bad response ' + res.getResponseCode() }; }
  if (!out.ok) { log_(kind + ':trial', g('Business'), 'failed: ' + (out.error || '')); throw new Error(out.error || 'The lead engine refused the trial'); }
  if ((CC.RANK[String(g('Status') || 'New')] || 0) < 4) x.sh.getRange(x.row, x.h.Status).setValue('Trial');
  note2_(x, 'trial started: ' + tools);
  log_(kind + ':trial', g('Business'), tools);
  return { ok: true };
}

/** A request for the agent team. A scheduled Claude task reads New requests, does the work and writes the response back. */
function addRequest(agent, priority, topic, text) {
  guard_();
  text = String(text || '').trim();
  if (!text) throw new Error('Write a request first');
  if (CC.AGENTS.indexOf(agent) < 0) agent = 'chief-of-staff';
  if (['High', 'Normal', 'Low'].indexOf(priority) < 0) priority = 'Normal';
  const id = 'Q' + Utilities.formatDate(new Date(), 'UTC', 'yyMMddHHmmss');
  tab_('Requests', REQUEST_HEADERS).appendRow([new Date(), id, agent, priority, String(topic || '').slice(0, 120), text.slice(0, 4000), 'New', '', '', new Date()]);
  log_('request:new', id, agent + ' · ' + priority);
  return id;
}

/** Record income or an expense (software, ads, travel, contractor) for the profit view. */
function addFinance(entry) {
  guard_();
  const type = entry && entry.type === 'Expense' ? 'Expense' : 'Income';
  const amount = Math.abs(Number(entry.amount));
  if (!(amount > 0 && amount < 1e7)) throw new Error('Enter an amount');
  const date = entry.date ? new Date(entry.date + 'T12:00:00') : new Date();
  const repeats = ['Monthly', 'Yearly'].indexOf(entry.repeats) >= 0 ? entry.repeats : '';
  const sh = tab_('Finance', FINANCE_HEADERS), h = headerMap_(sh), row = new Array(Math.max(FINANCE_HEADERS.length, Object.keys(h).length)).fill('');
  const put = (k, v) => { const c = h[k] || (FINANCE_HEADERS.indexOf(k) + 1); if (!h[k]) sh.getRange(1, c).setValue(k); row[c - 1] = v; };
  put('Date', date); put('Type', type); put('Category', clip_(entry.category, 60)); put('Description', clip_(entry.description, 200)); put('Amount', type === 'Expense' ? -amount : amount);
  put('Client', clip_(entry.client, 80)); put('Method', clip_(entry.method, 30)); put('Reference', clip_(entry.reference, 80)); put('Product', clip_(entry.product, 60)); put('Repeats', repeats);
  sh.appendRow(row);
  log_('finance:' + type.toLowerCase(), entry.description || '', amount);
  return true;
}

/** Remove a finance entry entered by mistake (checked by description and amount so the wrong row can't be removed). */
function deleteFinance(row, description, amount) {
  guard_();
  const sh = tab_('Finance', FINANCE_HEADERS), h = headerMap_(sh);
  row = Number(row);
  if (!(row >= 2 && row <= sh.getLastRow())) throw new Error('That entry was not found. Refresh and try again.');
  const d = String(sh.getRange(row, h.Description).getValue()), a = Number(sh.getRange(row, h.Amount).getValue());
  if (d !== String(description || '') || Math.abs(a - Number(amount)) > 0.001) throw new Error('That entry changed. Refresh and try again.');
  sh.deleteRow(row);
  log_('finance:delete', d, a);
  return true;
}

/* ======================= drafts & cold emails ======================= */

/** Gmail drafts addressed to your leads, prospects or clients (cold emails and follow-ups). Personal drafts stay out. */
function drafts_(contacts) {
  const mine = myDrafts_();
  try {
    // Two Gmail calls in all (draft list + draft messages), not several per draft: Gmail limits reads per day.
    const idByMsg = {}; GmailApp.getDrafts().slice(0, 150).forEach(d => { idByMsg[d.getMessageId()] = d.getId(); });
    return GmailApp.getDraftMessages().slice(0, 150).map(m => { try {
      const id = idByMsg[m.getId()]; if (!id) return null;
      const to = String(m.getTo() || '');
      const addrs = to.split(',').map(a => String((a.match(/<([^>]+)>/) || [])[1] || a).trim().toLowerCase()).filter(Boolean);
      if (!addrs.some(a => contacts[a]) && !mine[id]) return null;
      return { id: id, to: to, emails: addrs, from: String(m.getFrom() || ''), cc: m.getCc(), bcc: m.getBcc(), subject: m.getSubject(), body: String(m.getPlainBody() || '').slice(0, 4000), date: m.getDate().toISOString() };
    } catch (e) { return null; } }).filter(Boolean);   // one odd draft can't hide the rest
  } catch (e) { gmailTrouble_(e); return []; }
}

/** Drafts written in the Command Center are listed even when they go to someone who isn't a lead or prospect yet. */
/** Remember Gmail trouble (such as the daily read limit) once an hour in the Log, and show it in the Emails tab. */
function gmailTrouble_(e) {
  const msg = String(e && e.message || e); GMAIL_ERROR_ = /too many times/i.test(msg) ? 'Gmail\'s daily limit for reading mail was reached. Drafts and email will show again tomorrow; sending still works.' : msg;
  try { const c = CacheService.getUserCache(); if (!c.get('gmailErr')) { c.put('gmailErr', '1', 3600); log_('gmail:error', '', msg); } } catch (x) {}
}
let GMAIL_ERROR_ = '';
function myDrafts_() { try { return JSON.parse(PropertiesService.getUserProperties().getProperty('ccDrafts') || '{}') || {}; } catch (e) { return {}; } }
function rememberDraft_(id) { const m = myDrafts_(); m[id] = Date.now(); const keep = Object.keys(m).sort((a, b) => m[b] - m[a]).slice(0, 200), out = {}; keep.forEach(k => { out[k] = m[k]; }); PropertiesService.getUserProperties().setProperty('ccDrafts', JSON.stringify(out)); }

/** Addresses you can send from: your Google account plus any "Send mail as" addresses set up in Gmail. */
function fromAddresses_() {
  const me = String(Session.getActiveUser().getEmail() || CC.OWNER_EMAIL).toLowerCase();
  let aliases = []; try { aliases = GmailApp.getAliases() || []; } catch (e) {}
  return [me].concat(aliases.map(a => String(a).toLowerCase())).filter((a, i, all) => a && all.indexOf(a) === i);
}
function pickFrom_(from) { from = String(from || '').trim().toLowerCase(); if (!from) return ''; const ok = fromAddresses_(); if (ok.indexOf(from) < 0) throw new Error('You can only send from ' + ok.join(' or ')); return from === ok[0] ? '' : from; }
function emailList_(v, need) { const l = String(v || '').split(/[,;\s]+/).filter(Boolean).map(cleanEmail_); if (need && !l.length) throw new Error('Add who the email is to'); if (l.length > 20) throw new Error('Twenty addresses at most'); return l.join(','); }

/** Mark every lead or prospect at these addresses as Contacted and add a note. */
function noteSent_(addrs, text) {
  ['prospect', 'lead'].forEach(kind => addrs.forEach(a => { try { const x = locate_(kind, { email: a }); const st = String(x.sh.getRange(x.row, x.h.Status).getValue() || 'New'); if ((CC.RANK[st] || 0) < 1) x.sh.getRange(x.row, x.h.Status).setValue('Contacted'); note2_(x, text); } catch (e) {} }));
}

/** A new email to anyone (prospect or not): mode 'send' sends now, 'draft' saves it to Gmail Drafts and lists it in the Emails tab.
 *  In test data, mail goes to you instead, marked [TEST to ...]. */
function composeEmail(msg, mode, env) {
  guard_(); setEnv_(env); msg = msg || {}; bustExtras_();
  let to = emailList_(msg.to, true); const cc = emailList_(msg.cc), bcc = emailList_(msg.bcc), from = pickFrom_(msg.from);
  let subject = plain_(msg.subject).replace(/\s+/g, ' ').trim(); const body = plain_(msg.body).trim();
  if (!subject || !body) throw new Error('Write a subject and a message');
  const addrs = to.split(',');
  const o = { name: 'Rashad Fambro' }; if (from) o.from = from;
  if (ENV_ === 'test') { subject = '[TEST to ' + to + (cc ? ' cc ' + cc : '') + (bcc ? ' bcc ' + bcc : '') + '] ' + subject; to = CC.OWNER_EMAIL; }
  else { if (cc) o.cc = cc; if (bcc) o.bcc = bcc; }
  if (mode === 'send') { GmailApp.sendEmail(to, subject, body, o); if (ENV_ !== 'test') noteSent_(addrs, 'emailed: ' + subject); log_('email:send', to, subject); return { ok: true, mode: 'send' }; }
  const d = GmailApp.createDraft(to, subject, body, o); if (d && d.getId) rememberDraft_(d.getId());
  log_('email:draft', to, subject);
  return { ok: true, mode: 'draft', id: d && d.getId ? d.getId() : '' };
}

/** Save changes to a draft without sending it (to, from, cc, bcc, subject, message). */
function saveDraft(id, edits, env) {
  guard_(); setEnv_(env); bustExtras_();
  if (ENV_ === 'test') throw new Error('Drafts are real Gmail drafts. Switch Data to Live in Settings to change them.');
  const d = GmailApp.getDraft(String(id || '')); if (!d) throw new Error('That draft no longer exists. Refresh and try again.');
  updateDraft_(d, edits || {}); rememberDraft_(d.getId());
  log_('draft:save', d.getMessage().getTo(), d.getMessage().getSubject());
  return { ok: true };
}
function updateDraft_(d, e) {
  const m = d.getMessage();
  const to = e.to != null ? emailList_(e.to, true) : m.getTo();
  const o = { cc: emailList_(e.cc != null ? e.cc : m.getCc()), bcc: emailList_(e.bcc != null ? e.bcc : m.getBcc()) };
  const from = pickFrom_(e.from); if (from) o.from = from;
  const subject = plain_(e.subject != null ? e.subject : m.getSubject()).replace(/\s+/g, ' ').trim(), body = plain_(e.body != null ? e.body : m.getPlainBody());
  if (!subject || !String(body).trim()) throw new Error('Write a subject and a message');
  d.update(to, subject, body, o);
  return to;
}

/** Send one draft. With edits, the subject/body/cc/bcc are updated first. Marks the matching prospect Contacted and notes it. */
function sendDraft(id, edits, env) {
  guard_(); setEnv_(env); bustExtras_();
  if (ENV_ === 'test') throw new Error('Drafts are real Gmail drafts. Switch Data to Live in Settings to send them.');
  const d = GmailApp.getDraft(String(id || '')); if (!d) throw new Error('That draft no longer exists. Refresh and try again.');
  let to = d.getMessage().getTo();
  if (edits) to = updateDraft_(d, edits);
  const sent = d.send();
  const subject = sent.getSubject();
  // note it on every matching lead or prospect
  const addrs = String(to).split(',').map(a => String((a.match(/<([^>]+)>/) || [])[1] || a).trim().toLowerCase());
  noteSent_(addrs, 'emailed (draft sent): ' + subject);
  log_('draft:send', to, subject);
  return { ok: true };
}

/** Delete a draft you don't want to send. */
function discardDraft(id) {
  guard_(); bustExtras_();
  const d = GmailApp.getDraft(String(id || '')); if (!d) return true;
  const m = d.getMessage(); log_('draft:discard', m.getTo(), m.getSubject());
  d.deleteDraft();
  return true;
}

/* ======================= lead search ======================= */

/** Ask the lead-researcher agent for a new search. The scheduled check picks it up and adds the results to the Prospects tab. */
function requestLeadSearch(q) {
  guard_();
  q = q || {};
  const industry = clip_(q.industry, 80).trim(), place = clip_(q.place, 120).trim(), count = Math.min(50, Math.max(5, Number(q.count) || 20));
  if (!industry && !place) throw new Error('Choose an industry or a location');
  const text = 'LEAD SEARCH | industry: ' + (industry || 'any') + ' | location: ' + (place || 'anywhere in the US') + ' | count: ' + count +
    (q.signal ? ' | buying signal: ' + clip_(q.signal, 200) : '') + (q.notes ? ' | notes: ' + clip_(q.notes, 400) : '') +
    ' | Add each prospect to the Prospects tab (Source "Lead search ' + Utilities.formatDate(new Date(), CC.TIMEZONE, 'yyyy-MM-dd') + '") with a specific Next step, skip duplicates, and draft cold emails for the ones with an email address.';
  return addRequest('lead-researcher', q.priority === 'High' ? 'High' : 'Normal', 'Lead search: ' + (industry || 'any') + ' / ' + (place || 'US'), text);
}

/* ======================= daily brief & setup ======================= */

/** Emails a short morning brief (installed by setupCommandCenter). */
function dailyBrief() {
  const d = getDashboardForBrief_();
  const s = d.summary, f = s.finance;
  const lines = ['Good morning. Here is today:', '',
    'Alerts (' + s.alerts.length + '):'].concat(s.alerts.slice(0, 15).map(a => '  - ' + a.kind + ': ' + a.text))
    .concat(['', 'Meetings next 7 days: ' + d.calendar.length].concat(d.calendar.slice(0, 8).map(e => '  - ' + Utilities.formatDate(new Date(e.start), CC.TIMEZONE, 'EEE MMM d, h:mm a') + '  ' + e.title)))
    .concat(['', 'Pipeline: ' + Object.keys(s.pipeline).map(k => k + ' ' + s.pipeline[k]).join(', '),
      'Clients: ' + s.counts.activeClients + ' active, ' + s.counts.trials + ' in trial, Est. monthly revenue $' + f.mrrEstimate,
      'Revenue this month $' + f.revenueMonth + ', Year to date $' + f.revenueYear + ', Costs YTD $' + f.costsYear,
      'Open agent requests: ' + s.counts.openRequests, '', 'Open the Command Center: ' + ScriptApp.getService().getUrl()]);
  GmailApp.sendEmail(CC.OWNER_EMAIL, '[Daily brief] ' + s.alerts.length + ' alert(s), ' + d.calendar.length + ' meeting(s) this week', lines.join('\n'), { name: 'Command Center' });
}
function getDashboardForBrief_() {
  const data = { leads: values_('Leads'), prospects: values_('Prospects'), licenses: values_('Licenses'), orders: values_('Orders'), finance: values_('Finance'), requests: values_('Requests') };
  return { summary: summarize_(data, new Date().toISOString(), CC), calendar: calendar_() };
}

/** Run once: creates the Requests and Finance tabs and the 7 AM daily brief. */
function setupCommandCenter() {
  tab_('Requests', REQUEST_HEADERS); tab_('Finance', FINANCE_HEADERS); tab_('Log', ['Time', 'Source', 'Action', 'Target', 'Result']);
  ScriptApp.getProjectTriggers().filter(t => t.getHandlerFunction() === 'dailyBrief').forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('dailyBrief').timeBased().everyDays(1).atHour(7).inTimezone(CC.TIMEZONE).create();
  log_('setup', 'command-center', 'ok');
  console.log('Done. Now Deploy → New deployment → Web app (Execute as: Me, Who has access: Only myself).');
}
