import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import jwt from 'jsonwebtoken';
import { rateLimit } from 'express-rate-limit';
import { randomUUID } from 'node:crypto';
import openapi from './openapi.js';
import { q, one, all, initDb, seedAdmin, verifyPassword, hashPassword, notify } from './db.js';

if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET must be set in .env');
await initDb();
await seedAdmin();

const app = express();
const PORT = process.env.PORT || 4000;
const origins = (process.env.CORS_ORIGIN || '').split(',').map(s => s.trim()).filter(Boolean);

// Running behind a reverse proxy / Cloudflare tunnel: trust its X-Forwarded-For so rate limiting sees the real client IP
app.set('trust proxy', 1);
app.use(helmet({ contentSecurityPolicy: false }));
app.use(express.json({ limit: '50kb' }));

// ---- Swagger UI (try the API in the browser) ----
app.get('/api-docs.json', (_req, res) => res.json(openapi('/')));
app.get('/api-docs', (_req, res) => res.type('html').send(`<!doctype html><html><head><meta charset="utf-8"><title>JNS API · Swagger</title>
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head><body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: '/api-docs.json', dom_id: '#ui', persistAuthorization: true });</script></body></html>`));

// ---- realtime (Server-Sent Events) ----
const adminClients = new Set(), siteClients = new Set();
const send = (set, event, data) => { const m = `event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`; for (const r of set) r.write(m); };
const openStream = (set) => (req, res) => {
  res.set({ 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
  res.flushHeaders(); res.write('retry: 3000\n\n');
  set.add(res); req.on('close', () => set.delete(res));
};
setInterval(() => { for (const set of [adminClients, siteClients]) for (const r of set) r.write(': ping\n\n'); }, 25000).unref();
const wrap = fn => (req, res, next) => fn(req, res, next).catch(next);
const clean = (v, max = 2000) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const wordCount = s => (s.match(/\S+/g) || []).length;
const emailOk = s => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

app.get('/', wrap(async (_req, res) => {
  let database = 'connected';
  try { await q('SELECT 1'); } catch { database = 'unreachable'; }
  res.json({ status: 'ok', service: 'JNS Medical Centre API', database, time: new Date().toISOString() });
}));

/* ---------------- Public API (website, no login) ---------------- */
const pub = express.Router();
pub.use(cors({ origin: origins.length ? origins : true }));
pub.get('/reviews/stream', openStream(siteClients));   // website: live new reviews
pub.use(rateLimit({ windowMs: 15 * 60 * 1000, limit: 30 }));

// All reviews are shown on the website
pub.get('/reviews', wrap(async (req, res) => {
  const k = clean(req.query.q, 80);
  const rows = await all('SELECT id,name,rating,text,created_at FROM reviews WHERE ($1=\'\' OR name ILIKE $2 OR text ILIKE $2) ORDER BY id DESC', [k, `%${k}%`]);
  const avg = rows.length ? rows.reduce((a, r) => a + r.rating, 0) / rows.length : 0;
  res.json({ count: rows.length, average: Math.round(avg * 10) / 10, reviews: rows });
}));

pub.post('/reviews', wrap(async (req, res) => {
  const name = clean(req.body.name, 80), text = clean(req.body.text ?? req.body.review, 3000);
  const rating = Number(req.body.rating);
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return res.status(400).json({ error: 'Rating must be 1-5' });
  if (wordCount(text) < 30) return res.status(400).json({ error: 'Please write at least 30 words' });
  const r = await one('INSERT INTO reviews (name,rating,text) VALUES ($1,$2,$3) RETURNING id', [name, rating, text]);
  await notify('review', 'New review received', `${name} gave ${rating}★`, '#reviews');
  send(siteClients, 'review', { id: r.id, name, rating, text, created_at: new Date() });
  send(adminClients, 'new', { kind: 'review', title: 'New review received', body: `${name} gave ${rating}★` });
  res.status(201).json({ ok: true, id: r.id, message: 'Thank you for your review!' });
}));

// type: contact (popup) | home_care | appointment (full form with department)
pub.post('/enquiries', wrap(async (req, res) => {
  const b = req.body;
  const type = ['contact', 'home_care', 'appointment'].includes(b.type) ? b.type : 'contact';
  const name = clean(b.name ?? b.fullName, 100), email = clean(b.email, 150).toLowerCase();
  const phone = clean(b.phone, 30), message = clean(b.message, 3000);
  if (!name || !phone || !message) return res.status(400).json({ error: 'Name, phone and message are required' });
  if (email && !emailOk(email)) return res.status(400).json({ error: 'Invalid email' });
  if (type !== 'home_care' && !email) return res.status(400).json({ error: 'Email is required' });

  // store / update patient record (matched by phone)
  const p = await one(`INSERT INTO patients (name,email,phone) VALUES ($1,$2,$3)
    ON CONFLICT (phone) DO UPDATE SET email = COALESCE(NULLIF(patients.email,''), EXCLUDED.email) RETURNING id`, [name, email, phone]);
  const r = await one(`INSERT INTO enquiries (type,name,email,phone,department,enquiry_type,subject,message,patient_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [type, name, email, phone, clean(b.department, 100), clean(b.enquiryType ?? b.enquiry_type, 100), clean(b.subject, 200), message, p.id]);
  const label = { contact: 'Contact enquiry', home_care: 'Home care enquiry', appointment: 'Appointment form enquiry' }[type];
  const kind = clean(b.enquiryType ?? b.enquiry_type, 100);
  await notify('enquiry', `New ${label}${kind ? ' – ' + kind : ''}`, `${name} · ${phone}`, '#enquiries');
  send(adminClients, 'new', { kind: 'enquiry', title: `New ${label}${kind ? ' – ' + kind : ''}`, body: `${name} · ${phone}` });
  res.status(201).json({ ok: true, id: r.id });
}));
app.use('/api', pub);

/* ---------------- Admin auth ---------------- */
const sign = () => jwt.sign({ admin: true }, process.env.JWT_SECRET, { expiresIn: '24h', jwtid: randomUUID() });
const revoked = new Map();   // jti -> expiry (ms); tokens invalidated by logout
setInterval(() => { const n = Date.now(); for (const [k, v] of revoked) if (v < n) revoked.delete(k); }, 60 * 60 * 1000).unref();
const verifyToken = t => { const d = jwt.verify(t, process.env.JWT_SECRET); if (revoked.has(d.jti)) throw new Error('revoked'); return d; };
const auth = (req, res, next) => {
  try {
    req.admin = verifyToken((req.headers.authorization || '').replace('Bearer ', ''));
    next();
  } catch { res.status(401).json({ error: 'Unauthorized' }); }
};

const admin = express.Router();
admin.post('/login', rateLimit({ windowMs: 15 * 60 * 1000, limit: 10, message: { error: 'Too many attempts, try later' } }), wrap(async (req, res) => {
  const a = await one('SELECT * FROM admin WHERE id = 1');
  const email = clean(req.body.email, 150).toLowerCase();
  const ok = email === a.email && typeof req.body.password === 'string' && verifyPassword(req.body.password, a.password_hash);
  if (!ok) return res.status(401).json({ error: 'Invalid email or password' });
  res.json({ token: sign(), email: a.email });
}));

admin.get('/stream', (req, res, next) => {
  try { verifyToken(String(req.query.token || '')); } catch { return res.status(401).end(); }
  openStream(adminClients)(req, res, next);
});

admin.use(auth);
// any successful change made in the panel refreshes every open admin session
admin.use((req, res, next) => {
  if (req.method !== 'GET') res.on('finish', () => res.statusCode < 400 && send(adminClients, 'change', { path: req.path }));
  next();
});

// Global search across reviews, enquiries and patients
admin.get('/search', wrap(async (req, res) => {
  const k = clean(req.query.q, 80); if (!k) return res.json({ reviews: [], enquiries: [], patients: [] });
  const l = `%${k}%`;
  const [reviews, enquiries, patients] = await Promise.all([
    all('SELECT * FROM reviews WHERE name ILIKE $1 OR text ILIKE $1 ORDER BY id DESC LIMIT 50', [l]),
    all(`SELECT *, ${CAT} AS category FROM enquiries WHERE name ILIKE $1 OR phone ILIKE $1 OR email ILIKE $1 OR subject ILIKE $1 OR message ILIKE $1 OR department ILIKE $1 OR enquiry_type ILIKE $1 ORDER BY id DESC LIMIT 50`, [l]),
    all(`SELECT ${PATIENT_COLS} FROM patients p WHERE p.name ILIKE $1 OR p.phone ILIKE $1 OR p.email ILIKE $1 OR p.address ILIKE $1 OR p.notes ILIKE $1 OR ${PUID} ILIKE $1 ORDER BY p.id DESC LIMIT 50`, [l])]);
  res.json({ reviews, enquiries, patients });
}));

admin.post('/change-password', wrap(async (req, res) => {
  const { currentPassword, newPassword } = req.body;
  const a = await one('SELECT * FROM admin WHERE id = 1');
  if (!verifyPassword(String(currentPassword || ''), a.password_hash)) return res.status(400).json({ error: 'Current password is incorrect' });
  if (typeof newPassword !== 'string' || newPassword.length < 8) return res.status(400).json({ error: 'New password must be at least 8 characters' });
  await q('UPDATE admin SET password_hash = $1, updated_at = now() WHERE id = 1', [hashPassword(newPassword)]);
  await notify('security', 'Admin password changed', null, '#settings');
  res.json({ ok: true });
}));

// Category of an enquiry = the "Enquiry Type" chosen on the form; popup / home-care forms have none.
const CAT = `(CASE WHEN COALESCE(enquiry_type,'')<>'' THEN enquiry_type WHEN type='home_care' THEN 'Home care' WHEN type='other' THEN 'Other enquiry' ELSE 'Contact popup' END)`;

// Home care = saved as home_care, OR chosen on a form as department "Home Care" / enquiry type "Home visit arrangement" (older rows were stored as contact)
const HOME = `(type='home_care' OR lower(department)='home care' OR lower(enquiry_type)='home visit arrangement')`;
const getStats = () => one(`SELECT
    (SELECT COUNT(*) FROM reviews)::int "totalReviews",
    (SELECT COUNT(*) FROM enquiries)::int "formSubmissions",
    ((SELECT COUNT(*) FROM enquiries WHERE created_at >= date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1)
   + (SELECT COUNT(*) FROM reviews   WHERE created_at >= date_trunc('day', now() AT TIME ZONE $1) AT TIME ZONE $1))::int "receivedToday",
    (SELECT COUNT(*) FROM enquiries WHERE type NOT IN ('appointment','home_care') AND NOT ${HOME})::int "contactEnquiries",
    (SELECT COUNT(*) FROM enquiries WHERE ${HOME})::int "homeCareEnquiries",
    (SELECT COUNT(*) FROM enquiries WHERE lower(enquiry_type)='home visit arrangement')::int "homeVisitEnquiries",
    (SELECT COUNT(*) FROM enquiries WHERE type='appointment' AND NOT ${HOME})::int "appointmentEnquiries",
    (SELECT COUNT(*) FROM patients)::int "patients",
    (SELECT COUNT(*) FROM notifications WHERE NOT is_read)::int "unreadNotifications"`, [process.env.TZ_NAME || 'Asia/Kolkata']);
admin.get('/stats', wrap(async (_req, res) => res.json(await getStats())));

// Dashboard: cards + submission trend (last N days) + breakdown by enquiry type + recent activity
admin.get('/dashboard', wrap(async (req, res) => {
  const tz = process.env.TZ_NAME || 'Asia/Kolkata';
  const days = Math.min(Math.max(parseInt(req.query.days) || 7, 1), 90);
  const [stats, trend, breakdown, recent] = await Promise.all([
    getStats(),
    all(`SELECT to_char(d::date,'YYYY-MM-DD') date,
        (SELECT COUNT(*) FROM enquiries e WHERE (e.created_at AT TIME ZONE $1)::date = d::date)::int enquiries,
        (SELECT COUNT(*) FROM reviews r WHERE (r.created_at AT TIME ZONE $1)::date = d::date)::int reviews
      FROM generate_series((now() AT TIME ZONE $1)::date - ($2::int - 1), (now() AT TIME ZONE $1)::date, interval '1 day') d ORDER BY d`, [tz, days]),
    all(`SELECT ${CAT} AS category, COUNT(*)::int total FROM enquiries GROUP BY 1 ORDER BY 2 DESC`),
    all(`SELECT id, name, phone, email, type, ${CAT} AS category, status, created_at FROM enquiries ORDER BY id DESC LIMIT 10`)]);
  res.json({ stats, trend, breakdown, breakdownTotal: breakdown.reduce((a, b) => a + b.total, 0), recent });
}));

// session validation: 200 while the token is valid, 401 once expired / logged out
admin.get('/me', wrap(async (req, res) => {
  const a = await one('SELECT email FROM admin WHERE id = 1');
  res.json({ authenticated: true, email: a.email, expiresAt: new Date(req.admin.exp * 1000).toISOString() });
}));

admin.post('/logout', (req, res) => {
  if (req.admin?.jti) revoked.set(req.admin.jti, (req.admin.exp || 0) * 1000);
  res.json({ ok: true });
});

// Reviews
admin.get('/reviews', wrap(async (req, res) => {
  const w = [], p = [];
  if (req.query.rating) { p.push(+req.query.rating); w.push(`rating=$${p.length}`); }
  if (req.query.q) { p.push(`%${clean(req.query.q, 80)}%`); w.push(`(name ILIKE $${p.length} OR text ILIKE $${p.length})`); }
  res.json(await all(`SELECT * FROM reviews ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC`, p));
}));
admin.delete('/reviews/:id', wrap(async (req, res) => { await q('DELETE FROM reviews WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));

// Enquiries – counts per category (drives the separate lists), then filtered list
admin.get('/enquiries/categories', wrap(async (_req, res) => {
  res.json(await all(`SELECT ${CAT} AS category, COUNT(*)::int total, COUNT(*) FILTER (WHERE status='new')::int unread
    FROM enquiries GROUP BY 1 ORDER BY 1`));
}));
admin.get('/enquiries', wrap(async (req, res) => {
  const { category, type, status, department, from, to, search } = req.query;
  const w = [], p = [];
  const add = (sql, v) => { p.push(v); w.push(sql.replace('?', '$' + p.length)); };
  if (category) add(`lower(${CAT}) = lower(?)`, clean(category, 100));
  if (type) add('type = ?', type);
  if (status) add('status = ?', status);
  if (department) add('department = ?', department);
  if (from) add('created_at >= ?::date', from);
  if (to) add("created_at < (?::date + 1)", to);
  if (search) { p.push(`%${clean(search, 80)}%`); const n = '$' + p.length; w.push(`(name ILIKE ${n} OR phone ILIKE ${n} OR email ILIKE ${n} OR subject ILIKE ${n} OR message ILIKE ${n})`); }
  res.json(await all(`SELECT *, ${CAT} AS category FROM enquiries ${w.length ? 'WHERE ' + w.join(' AND ') : ''} ORDER BY id DESC`, p));
}));
admin.get('/enquiries/departments', wrap(async (_req, res) =>
  res.json((await all("SELECT DISTINCT department FROM enquiries WHERE COALESCE(department,'')<>'' ORDER BY 1")).map(r => r.department))));
// Admin "New record": manually add an enquiry (contact | appointment | home_care | other)
admin.post('/enquiries', wrap(async (req, res) => {
  const b = req.body;
  const type = ['contact', 'appointment', 'home_care', 'other'].includes(b.type ?? b.formType) ? (b.type ?? b.formType) : 'other';
  const name = clean(b.name, 100), email = clean(b.email, 150).toLowerCase();
  const phone = clean(b.phone, 30), message = clean(b.message, 3000);
  if (!name) return res.status(400).json({ error: 'Name is required' });
  if (!phone && !email) return res.status(400).json({ error: 'Phone or email is required' });
  if (email && !emailOk(email)) return res.status(400).json({ error: 'Invalid email' });
  let patientId = null;
  if (phone) patientId = (await one(`INSERT INTO patients (name,email,phone) VALUES ($1,$2,$3)
    ON CONFLICT (phone) DO UPDATE SET email = COALESCE(NULLIF(patients.email,''), EXCLUDED.email) RETURNING id`, [name, email, phone])).id;
  const r = await one(`INSERT INTO enquiries (type,name,email,phone,department,enquiry_type,subject,message,patient_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
    [type, name, email, phone, clean(b.department, 100), clean(b.enquiryType ?? b.enquiry_type, 100), clean(b.subject, 200), message, patientId]);
  res.status(201).json({ ok: true, id: r.id });
}));
admin.patch('/enquiries/:id', wrap(async (req, res) => {
  if (!['new', 'read', 'resolved'].includes(req.body.status)) return res.status(400).json({ error: 'Invalid status' });
  await q('UPDATE enquiries SET status=$1 WHERE id=$2', [req.body.status, req.params.id]);
  res.json({ ok: true });
}));
admin.post('/enquiries/mark-read', wrap(async (req, res) => {
  const cat = clean(req.body.category, 100);
  await q(`UPDATE enquiries SET status='read' WHERE status='new' AND ($1='' OR lower(${CAT})=lower($1))`, [cat]);
  res.json({ ok: true });
}));
admin.delete('/enquiries/:id', wrap(async (req, res) => { await q('DELETE FROM enquiries WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));

// Patients
// Patient ID / UHID (JNS-<year>-<0000 id>) and age are derived, never stored, so they are always consistent.
const TZ = 'Asia/Kolkata';
const PUID = `('JNS-' || to_char(p.created_at AT TIME ZONE '${TZ}', 'YYYY') || '-' || lpad(p.id::text, 4, '0'))`;
const PATIENT_COLS = `p.*, ${PUID} AS patient_uid,
  CASE WHEN p.dob IS NOT NULL THEN date_part('year', age(p.dob))::int END AS age,
  to_char(p.preferred_at AT TIME ZONE '${TZ}', 'YYYY-MM-DD"T"HH24:MI') AS preferred_local`;
const BLOOD_GROUPS = ['O+', 'A+', 'B+', 'AB+', 'O-', 'A-', 'B-', 'AB-'];
const RECORD_TYPES = ['appointment', 'contact', 'home_care', 'other'];
const RECORD_LABEL = { appointment: 'Appointment', contact: 'Contact', home_care: 'Home Care', other: 'Other enquiry' };
const oneOf = list => v => { const t = clean(v, 40); return t === '' || list.includes(t) ? t : undefined; };
const text = max => v => clean(v, max);
const isoDate = v => { const t = clean(v, 10); return t === '' ? null : /^\d{4}-\d{2}-\d{2}$/.test(t) && !isNaN(Date.parse(t)) && Date.parse(t) <= Date.now() ? t : undefined; };
const isoDateTime = v => { const t = clean(v, 25); return t === '' ? null : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(t) && !isNaN(Date.parse(t)) ? t.slice(0, 16).replace(' ', 'T') : undefined; };
// body key -> [column, cleaner, label]; a cleaner returns undefined for an invalid value
const PATIENT_FIELDS = {
  name: ['name', text(100), 'Full name'], phone: ['phone', text(30), 'Phone number'], email: ['email', text(150), 'Email'],
  address: ['address', text(300), 'Address'], notes: ['notes', text(3000), 'Notes'],
  dob: ['dob', isoDate, 'Date of birth'], gender: ['gender', oneOf(['Male', 'Female', 'Other']), 'Gender'],
  bloodGroup: ['blood_group', oneOf(BLOOD_GROUPS), 'Blood group'], recordType: ['record_type', oneOf(RECORD_TYPES), 'Record type'],
  department: ['department', text(100), 'Department'], doctor: ['doctor', text(100), 'Consulting doctor'],
  preferredAt: ['preferred_at', isoDateTime, 'Preferred date & time'], chiefComplaint: ['chief_complaint', text(3000), 'Chief complaint'],
  bloodPressure: ['blood_pressure', text(30), 'Blood pressure'], pulse: ['pulse', text(30), 'Pulse rate'],
  temperature: ['temperature', text(30), 'Temperature'], weight: ['weight', text(30), 'Weight'],
  allergies: ['allergies', text(500), 'Allergies'], medicalHistory: ['medical_history', text(3000), 'Medical history'],
  emergencyName: ['emergency_name', text(100), 'Emergency contact name'], emergencyPhone: ['emergency_phone', text(30), 'Emergency contact phone'],
  relationship: ['relationship', oneOf(['Parent / Guardian', 'Spouse', 'Sibling', 'Other']), 'Relationship'],
  paymentType: ['payment_type', oneOf(['Self-pay', 'Private insurance', 'Government scheme']), 'Payment type'],
  sendConfirmation: ['send_confirmation', v => v === true || v === 'true' || v === 'on', 'Send confirmation'],
};
const CREATE_REQUIRED = ['name', 'phone', 'dob', 'gender', 'recordType', 'department', 'doctor', 'preferredAt', 'chiefComplaint', 'emergencyName', 'emergencyPhone'];
// Reads only the keys present in the body (so partial updates keep other columns); returns { vals, error }
function readPatient(b, { create }) {
  const vals = {};
  for (const [key, [col, fn, label]] of Object.entries(PATIENT_FIELDS)) {
    if (!(key in b)) continue;
    const v = fn(b[key]);
    if (v === undefined) return { error: `Invalid ${label.toLowerCase()}` };
    vals[col] = v;
  }
  if (vals.email && !emailOk(vals.email)) return { error: 'Invalid email' };
  const missing = (create ? CREATE_REQUIRED : ['name', 'phone'].filter(k => k in b)).filter(k => { const v = vals[PATIENT_FIELDS[k][0]]; return v === undefined || v === null || v === ''; });
  if (missing.length) return { error: `${missing.map(k => PATIENT_FIELDS[k][2]).join(', ')} ${missing.length > 1 ? 'are' : 'is'} required` };
  return { vals };
}
const patientSql = (col, i) => col === 'preferred_at' ? `($${i}::timestamp AT TIME ZONE '${TZ}')` : `$${i}`;
const dupPhone = (e, res) => e.code === '23505' && !!res.status(409).json({ error: 'A patient with this phone already exists' });

admin.get('/patients', wrap(async (req, res) => {
  const s = `%${clean(req.query.q, 80)}%`;
  res.json(await all(`SELECT ${PATIENT_COLS}, (SELECT COUNT(*) FROM enquiries e WHERE e.patient_id=p.id)::int enquiries
    FROM patients p WHERE p.name ILIKE $1 OR p.phone ILIKE $1 OR p.email ILIKE $1 OR p.department ILIKE $1 OR p.doctor ILIKE $1
      OR ${PUID} ILIKE $1 ORDER BY p.id DESC`, [s]));
}));
admin.get('/patients/:id', wrap(async (req, res) => {
  const p = await one(`SELECT ${PATIENT_COLS} FROM patients p WHERE p.id=$1`, [req.params.id]);
  if (!p) return res.status(404).json({ error: 'Not found' });
  res.json({ ...p, enquiries: await all(`SELECT *, ${CAT} AS category FROM enquiries WHERE patient_id=$1 ORDER BY id DESC`, [p.id]) });
}));
// "Add New Patient Record": stores the full intake and a linked enquiry of the chosen record type, so it also shows in that list
admin.post('/patients', wrap(async (req, res) => {
  const { vals, error } = readPatient(req.body, { create: true });
  if (error) return res.status(400).json({ error });
  const cols = Object.keys(vals);
  try {
    const r = await one(`INSERT INTO patients (${cols.join(',')}) VALUES (${cols.map((c, i) => patientSql(c, i + 1)).join(',')}) RETURNING id`, cols.map(c => vals[c]));
    const type = vals.record_type || 'other';
    await q(`INSERT INTO enquiries (type,name,email,phone,department,enquiry_type,subject,message,patient_id,status)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'read')`,
      [type, vals.name, vals.email || '', vals.phone, vals.department || '', RECORD_LABEL[type], 'Patient record', vals.chief_complaint || '', r.id]);
    const p = await one(`SELECT ${PUID} AS patient_uid FROM patients p WHERE p.id=$1`, [r.id]);
    res.status(201).json({ ok: true, id: r.id, patient_uid: p.patient_uid });
  } catch (e) { if (dupPhone(e, res)) return; throw e; }
}));
admin.put('/patients/:id', wrap(async (req, res) => {
  const { vals, error } = readPatient(req.body, { create: false });
  if (error) return res.status(400).json({ error });
  const cols = Object.keys(vals);
  if (!cols.length) return res.status(400).json({ error: 'Nothing to update' });
  try {
    await q(`UPDATE patients SET ${cols.map((c, i) => `${c}=${patientSql(c, i + 1)}`).join(',')} WHERE id=$${cols.length + 1}`, [...cols.map(c => vals[c]), req.params.id]);
    res.json({ ok: true });
  } catch (e) { if (dupPhone(e, res)) return; throw e; }
}));
admin.delete('/patients/:id', wrap(async (req, res) => { await q('DELETE FROM patients WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));

// Notifications
admin.get('/notifications', wrap(async (_req, res) => res.json(await all('SELECT * FROM notifications ORDER BY id DESC LIMIT 100'))));
admin.post('/notifications/read-all', wrap(async (_req, res) => { await q('UPDATE notifications SET is_read=true'); res.json({ ok: true }); }));
admin.post('/notifications/:id/read', wrap(async (req, res) => { await q('UPDATE notifications SET is_read=true WHERE id=$1', [req.params.id]); res.json({ ok: true }); }));
admin.delete('/notifications', wrap(async (_req, res) => { await q('DELETE FROM notifications'); res.json({ ok: true }); }));

// admin panel may be hosted on another origin (e.g. Vercel): allow it, incl. the OPTIONS preflight
app.use('/admin-api', cors({ origin: origins.length ? origins : true, methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type', 'Authorization'], maxAge: 86400 }));
app.use('/admin-api', admin);
app.use('/admin-api', (_req, res) => res.status(404).json({ error: 'Not found' }));
app.use((err, _req, res, _next) => { console.error(err); res.status(500).json({ error: 'Server error' }); });

app.listen(PORT, () => console.log(`JNS backend on http://localhost:${PORT}  (API only)`));
