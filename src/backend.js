// Puts the app on its own accounts: signs people in, then offers the app the same small store it uses elsewhere.
import { createClient } from '@supabase/supabase-js';
import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';
import { LocalNotifications } from '@capacitor/local-notifications';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { Share } from '@capacitor/share';
const cfg = window.MAJLIS_CFG || {}, ready = /^https?:\/\//.test(cfg.url || '') && !!cfg.key;
const sb = ready ? createClient(cfg.url, cfg.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: false } }) : null;
const codeOf = e => ({ code: e?.code === '54000' ? 'resource_exhausted' : e?.code === '42501' || e?.code === 'P0002' ? 'invalid_argument' : e?.code === '23514' ? 'invalid_argument' : 'unavailable', message: e?.message });
const rpc = async (n, a) => { const { data, error } = await sb.rpc(n, a); if (error) throw codeOf(error); return data; };
let me, go; const opened = new Promise(r => go = r);

/* store */
const L = new Set(); let since = new Date(Date.now() - 6e4).toISOString(), live = false;
const snap = (p, v, pend) => ({ id: p.split('/').pop(), exists: v != null, data: () => v ?? undefined, metadata: { fromCache: false, hasPendingWrites: !!pend } });
const take = (p, v, pend) => { for (const l of L) l.take(p, v, pend); };
const parent = p => p.slice(0, p.lastIndexOf('/'));
const reload = () => { for (const l of L) l.load(); };
const deep = (a, b) => { const o = { ...a }; for (const k in b) o[k] = b[k] && typeof b[k] === 'object' && !Array.isArray(b[k]) ? deep(o[k] && typeof o[k] === 'object' ? o[k] : {}, b[k]) : b[k]; return o; };
const send = async (p, v, f) => { let old; for (const l of L) if (l.m.has(p)) old = l.m.get(p).v; const next = typeof v === 'function' ? v(old) : v; if (next !== undefined) take(p, next, true); try { await f(); if (next !== undefined) take(p, next, false); } catch (e) { take(p, old ?? null, false); throw e; } };
function listen(get, match, emit, err) {
  const l = { m: new Map(), seen: false,
    fire() { if (l.q) return; l.q = true; queueMicrotask(() => { l.q = false; if (L.has(l) && l.seen) emit(l.m); }); },
    take(p, v, pend) { if (!match(p)) return; const o = l.m.get(p); if (v == null) { if (!o) return; l.m.delete(p); } else { if (o && o.pend === !!pend && JSON.stringify(o.v) === JSON.stringify(v)) return; l.m.set(p, { v, pend: !!pend }); } l.fire(); },
    async load() { try { const r = await get(), keep = [...l.m].filter(([, x]) => x.pend); l.m = new Map(r.map(x => [x.path, { v: x.data, pend: false }])); for (const [p, x] of keep) l.m.set(p, x); l.seen = true; l.fire(); } catch (e) { clearTimeout(l.t); l.t = setTimeout(() => L.has(l) && l.load(), 4000); } } };
  L.add(l); l.load(); return () => L.delete(l);
}
const doc = p => ({ id: p.split('/').pop(), path: p,
  get: async () => snap(p, await rpc('doc_get', { p })),
  set: d => send(p, d, () => rpc('doc_set', { p, d })),
  update: d => send(p, o => o === undefined ? undefined : deep(o, d), () => rpc('doc_merge', { p, d })),
  delete: () => send(p, null, () => rpc('doc_del', { p })),
  onSnapshot: n => listen(async () => { const d = await rpc('doc_get', { p }); return d ? [{ path: p, data: d }] : []; }, x => x === p, m => { const x = m.get(p); n(snap(p, x?.v, x?.pend)); }) });
const collection = (c, q = {}) => {
  const get = () => rpc('doc_list', { c, lim: q.limit || 1000, srt: q.by || null, before: q.before ?? null });
  return { where: (f, o, v) => collection(c, { ...q, before: v }), orderBy: f => collection(c, { ...q, by: f }), limit: n => collection(c, { ...q, limit: n }),
    get: async () => ({ docs: (await get()).map(x => snap(x.path, x.data)), metadata: { fromCache: false } }),
    onSnapshot: n => listen(get, p => parent(p) === c, m => n({ docs: [...m].map(([p, x]) => snap(p, x.v, x.pend)), metadata: { fromCache: false } })) };
};
const pull = async () => { try { for (const r of await rpc('doc_since', { ts: since })) { since = r.updated; if (r.path === 'access/' + me.id) reload(); take(r.path, r.data); } } catch { } };
function stream() {
  sb.channel('docs').on('postgres_changes', { event: '*', schema: 'public', table: 'docs' }, e => {
    if (e.eventType === 'DELETE') return take(e.old.path, null);
    if (e.new.path === 'access/' + me.id || e.new.path === 'config/app') reload();
    if (e.new.data) take(e.new.path, e.new.data); else pull(); // very large rows arrive without their body
  }).subscribe(s => { const was = live; live = s === 'SUBSCRIBED'; if (live && !was) reload(); });
  setInterval(() => { if (!live && !document.hidden) pull(); }, 3000);
  setInterval(() => { if (!document.hidden) reload(); }, 90000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) reload(); });
}
function presenceRoom() {
  const c = sb.channel('majlis', { config: { private: true, presence: { key: me.id } } }); let st = {}, fn = () => { }, on = false;
  c.on('presence', { event: 'sync' }, () => fn({ peers: Object.entries(c.presenceState()).map(([by, x]) => ({ by, presence: x.at(-1) || {} })) })).subscribe(s => { on = s === 'SUBSCRIBED'; if (on) c.track(st); });
  return { presence: async p => { st = { ...st, ...p }; if (on) c.track(st); }, onPeers: f => { fn = f; } };
}
const ask = async (input, o = {}) => {
  const messages = typeof input === 'string' ? [{ role: 'user', content: input }] : input;
  const { data, error } = await sb.functions.invoke('ai', { body: { messages }, signal: o.signal });
  if (o.signal?.aborted) throw { code: 'cancelled' };
  if (error) { let b; try { b = await error.context.json(); } catch { } throw { code: b?.code || 'upstream_error' }; }
  o.onText?.({ text: data.text }); return { text: data.text };
};
ask.json = async (i, o) => { const { text } = await ask(i, o); return JSON.parse(text.slice(text.indexOf('['), text.lastIndexOf(']') + 1)); };
let room;
const ns = { db: () => ({ doc, collection }), user: () => ({ id: async () => me.id, isOwner: async () => me.owner }), room: () => room ??= presenceRoom(), sample: () => me.owner ? ask : null };
window.claude = { use: async n => { await opened; return ns[n]?.() ?? null; } };

/* sign-in */
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => '&#' + c.charCodeAt() + ';');
const box = document.createElement('div'); box.id = 'auth';
const pass = (id, l, ac) => `<label for="${id}">${l}</label><div class="pw"><input id="${id}" type="password" autocomplete="${ac}" required maxlength="72" dir="ltr"><button type="button" class="ib" data-eye="${id}" aria-label="إظهار أو إخفاء كلمة السر">👁</button></div>`;
const mail = '<label for="ae">البريد الإلكتروني</label><input type="email" id="ae" autocomplete="username" inputmode="email" dir="ltr" required>';
const code = '<label for="ac">الرمز من المشرف</label><input type="text" id="ac" dir="ltr" autocomplete="off" autocapitalize="characters" maxlength="14" required>';
const rules = '<ul class="rules" aria-live="polite"><li data-r="len">10 أحرف أو أكثر</li><li data-r="mix">حروف وأرقام</li><li data-r="same">الكلمتان متطابقتان</li></ul>';
const V = {
  in: `<h1>أهلاً بالبيت</h1><form data-f="in">${mail}${pass('ap', 'كلمة السر', 'current-password')}<p class="err" role="alert"></p><button class="btn">دخول</button></form><div class="two"><button class="btn alt" data-go="up">عندي دعوة</button><button class="btn alt" data-go="fix">نسيت كلمة السر</button></div>`,
  up: `<h1>تفضّل، إلك كرسي</h1><form data-f="up">${mail}${code}${pass('ap', 'كلمة سر جديدة', 'new-password')}${pass('ap2', 'أعدها', 'new-password')}${rules}<p class="err" role="alert"></p><button class="btn">إنشاء الحساب</button></form><button class="btn alt" data-go="in">رجوع للدخول</button>`,
  fix: `<h1>كلمة سر جديدة</h1><p class="dim">اطلب من المشرف رمز استرجاع، واكتبه هون.</p><form data-f="fix">${mail}${code}${pass('ap', 'كلمة السر الجديدة', 'new-password')}${pass('ap2', 'أعدها', 'new-password')}${rules}<p class="err" role="alert"></p><button class="btn">حفظ</button></form><button class="btn alt" data-go="in">رجوع للدخول</button>`,
  otp: `<h1>خطوة أخيرة</h1><p class="dim">اكتب الرمز من تطبيق المصادقة على هاتفك.</p><form data-f="otp"><label for="ao">الرمز</label><input type="text" id="ao" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" dir="ltr" required><p class="err" role="alert"></p><button class="btn">تأكيد</button></form><button class="btn alt" data-out>خروج</button>`,
  off: '<h1>البيت لسا ما انربط</h1><p class="dim">لازم المشرف يكتب عنوان قاعدة البيانات ومفتاحها العام بملف config.js.</p>',
  wait: '<h1>المجلس</h1><p class="dim">عم نفتح الباب…</p>' };
const show = v => { box.innerHTML = `<div id="asc" aria-hidden="true">${window.majlisScene?.(new Date().getHours()) || ''}</div><div class="hello">${V[v]}</div>`; if (!box.isConnected) document.body.append(box); if (v !== 'wait') box.querySelector('input')?.focus({ preventScroll: true }); };
const val = i => box.querySelector('#' + i)?.value ?? '', good = () => { const a = val('ap'); return { len: a.length >= 10, mix: /\d/.test(a) && /\D/.test(a), same: a && a === val('ap2') }; };
let fails = 0, until = 0;
async function enter() {
  show('wait'); const { data } = await sb.auth.mfa.getAuthenticatorAssuranceLevel();
  if (data?.nextLevel === 'aal2' && data.currentLevel !== 'aal2') return show('otp');
  try { me = await rpc('whoami'); } catch { show('wait'); box.querySelector('.dim').textContent = 'ما في اتصال. بنعيد المحاولة…'; return setTimeout(enter, 4000); }
  if (!me?.member) { await sb.auth.signOut({ scope: 'local' }); return show('in'); }
  box.remove(); stream(); go();
}
const F = {
  async in() { const { error } = await sb.auth.signInWithPassword({ email: val('ae').trim(), password: val('ap') }); if (error) { fails++; if (fails >= 5) until = Date.now() + Math.min(2 ** (fails - 5), 16) * 3e4; throw error.status === 429 ? 'محاولات كثيرة. انتظر شوي وجرّب.' : error.status ? 'البريد أو كلمة السر غير صحيحة.' : 'ما في اتصال بالخادم.'; } await enter(); },
  async up() { const { data, error } = await sb.rpc('redeem_invite', { e: val('ae').trim(), c: val('ac'), pw: val('ap') }); if (error) throw 'ما في اتصال بالخادم.'; if (!data) throw 'ما قدرنا ننشئ الحساب. تأكد من البريد والرمز. بعد 5 محاولات غلط لازم رمز جديد.'; await F.in(); },
  async fix() { const { data, error } = await sb.rpc('reset_password', { e: val('ae'), c: val('ac'), pw: val('ap') }); if (error || !data) throw 'الرمز غير صحيح أو انتهى. بعد 5 محاولات لازم رمز جديد.'; await F.in(); },
  async otp() { const { data } = await sb.auth.mfa.listFactors(), f = data?.totp?.[0]; const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: f.id, code: val('ao') }); if (error) throw 'الرمز غير صحيح.'; await enter(); } };
box.addEventListener('submit', async e => { e.preventDefault(); const f = e.target, k = f.dataset.f, er = f.querySelector('.err'), b = f.querySelector('.btn'); er.textContent = '';
  if (k === 'in' && Date.now() < until) return er.textContent = `انتظر ${Math.ceil((until - Date.now()) / 1000)} ثانية وجرّب.`;
  if ((k === 'up' || k === 'fix') && !Object.values(good()).every(Boolean)) return er.textContent = 'كمّل شروط كلمة السر.';
  b.disabled = true; try { await F[k](); } catch (x) { er.textContent = typeof x === 'string' ? x : 'صار خطأ. جرّب مرة ثانية.'; } b.disabled = false; });
box.addEventListener('input', () => { const g = good(); for (const li of box.querySelectorAll('[data-r]')) li.classList.toggle('ok', !!g[li.dataset.r]); });
box.addEventListener('click', e => { const t = e.target.closest('button'); if (!t) return; if (t.dataset.go) show(t.dataset.go); if (t.dataset.eye) { const i = box.querySelector('#' + t.dataset.eye); i.type = i.type === 'password' ? 'text' : 'password'; } if ('out' in t.dataset) out(); });
const out = async () => { await sb.auth.signOut({ scope: 'local' }).catch(() => { }); location.reload(); };
window.MAJLIS = { out, invite: e => sb.rpc('make_invite', { e }).then(({ data, error }) => { if (error) throw error.message; return data; }), reset: u => rpc('make_reset', { u }), remove: u => rpc('remove_person', { u }),
  async mfa() { const { data } = await sb.auth.mfa.listFactors(); return data?.totp?.length > 0; },
  async enroll() { const l = await sb.auth.mfa.listFactors(); for (const f of l.data?.all || []) if (f.status !== 'verified') await sb.auth.mfa.unenroll({ factorId: f.id }); const { data, error } = await sb.auth.mfa.enroll({ factorType: 'totp', friendlyName: 'majlis' }); if (error) throw error; return { id: data.id, secret: data.totp.secret, uri: data.totp.uri }; },
  async verify(id, c) { const { error } = await sb.auth.mfa.challengeAndVerify({ factorId: id, code: c }); if (error) throw error; },
  async unenroll() { const { data } = await sb.auth.mfa.listFactors(); for (const f of data?.totp || []) await sb.auth.mfa.unenroll({ factorId: f.id }); await sb.auth.refreshSession(); } };
window.addEventListener('load', async () => { if (!ready) return show('off'); show('wait'); const { data } = await sb.auth.getSession(); data.session ? enter() : show('in'); });
if (Capacitor.isNativePlatform()) App.addListener('backButton', () => { if (!window.majlisBack?.()) App.minimizeApp(); });
else if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => { });

const native = Capacitor.isNativePlatform();
Object.assign(window.MAJLIS, {
  async notifyAsk() { if (native) return (await LocalNotifications.requestPermissions()).display === 'granted'; if (!('Notification' in window)) return false; return (await Notification.requestPermission()) === 'granted'; },
  async notify(title, body) { try { if (native) return await LocalNotifications.schedule({ notifications: [{ id: Math.floor(Math.random() * 2e9), title, body }] }); if (Notification.permission !== 'granted') return; const r = await navigator.serviceWorker?.getRegistration(); r ? r.showNotification(title, { body, icon: 'icon-192.png', tag: 'majlis' }) : new Notification(title, { body, icon: 'icon-192.png' }); } catch { } },
  async save(name, data) { if (native) { const r = await Filesystem.writeFile({ path: name, data: data.split(',')[1], directory: Directory.Cache }); return Share.share({ title: name, url: r.uri }); } const a = document.createElement('a'); a.href = data; a.download = name; document.body.append(a); a.click(); a.remove(); } });
