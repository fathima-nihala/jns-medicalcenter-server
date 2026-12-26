import pg from 'pg';
import crypto from 'node:crypto';

// DATE columns (patients.dob) are returned as plain 'YYYY-MM-DD' strings, not JS Dates shifted by the server time zone
pg.types.setTypeParser(1082, v => v);
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  max: 5,
});
export const q = (text, params) => pool.query(text, params);
export const one = async (text, params) => (await pool.query(text, params)).rows[0];
export const all = async (text, params) => (await pool.query(text, params)).rows;

export async function initDb() {
  await q(`
CREATE TABLE IF NOT EXISTS admin (
  id INT PRIMARY KEY CHECK (id = 1),
  email TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS reviews (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  rating INT NOT NULL,
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS patients (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL, email TEXT, phone TEXT UNIQUE,
  address TEXT, notes TEXT,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS enquiries (
  id SERIAL PRIMARY KEY,
  type TEXT NOT NULL,                       -- contact | home_care | appointment
  name TEXT NOT NULL,
  email TEXT, phone TEXT,
  department TEXT, enquiry_type TEXT, subject TEXT,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'new',       -- new | read | resolved
  patient_id INT REFERENCES patients(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE TABLE IF NOT EXISTS notifications (
  id SERIAL PRIMARY KEY,
  kind TEXT NOT NULL, title TEXT NOT NULL, body TEXT,
  link TEXT, is_read BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT now()
);
CREATE INDEX IF NOT EXISTS enquiries_created_idx ON enquiries (created_at DESC);
`);
  // Patient intake record (admin "Add New Patient Record"): extra columns, safe to run on every start
  await q(`
ALTER TABLE patients
  ADD COLUMN IF NOT EXISTS dob DATE,
  ADD COLUMN IF NOT EXISTS gender TEXT,
  ADD COLUMN IF NOT EXISTS blood_group TEXT,
  ADD COLUMN IF NOT EXISTS record_type TEXT,
  ADD COLUMN IF NOT EXISTS department TEXT,
  ADD COLUMN IF NOT EXISTS doctor TEXT,
  ADD COLUMN IF NOT EXISTS preferred_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS chief_complaint TEXT,
  ADD COLUMN IF NOT EXISTS blood_pressure TEXT,
  ADD COLUMN IF NOT EXISTS pulse TEXT,
  ADD COLUMN IF NOT EXISTS temperature TEXT,
  ADD COLUMN IF NOT EXISTS weight TEXT,
  ADD COLUMN IF NOT EXISTS allergies TEXT,
  ADD COLUMN IF NOT EXISTS medical_history TEXT,
  ADD COLUMN IF NOT EXISTS emergency_name TEXT,
  ADD COLUMN IF NOT EXISTS emergency_phone TEXT,
  ADD COLUMN IF NOT EXISTS relationship TEXT,
  ADD COLUMN IF NOT EXISTS payment_type TEXT,
  ADD COLUMN IF NOT EXISTS send_confirmation BOOLEAN NOT NULL DEFAULT false;
`);
  // Supabase exposes public tables through its REST API; the backend uses the DB directly, so lock that down.
  for (const t of ['admin', 'reviews', 'patients', 'enquiries', 'notifications'])
    await q(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
}

export function hashPassword(pw) {
  const salt = crypto.randomBytes(16).toString('hex');
  return `${salt}:${crypto.scryptSync(pw, salt, 64).toString('hex')}`;
}
export function verifyPassword(pw, stored) {
  const [salt, hash] = stored.split(':');
  const a = Buffer.from(hash, 'hex');
  const b = crypto.scryptSync(pw, salt, 64);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/** Admin email always comes from .env; password from .env only when the account is first created. */
export async function seedAdmin() {
  const email = process.env.ADMIN_EMAIL?.trim().toLowerCase();
  const pw = process.env.ADMIN_PASSWORD;
  if (!email || !pw) throw new Error('ADMIN_EMAIL and ADMIN_PASSWORD must be set in .env');
  const row = await one('SELECT id FROM admin WHERE id = 1');
  if (!row) await q('INSERT INTO admin (id,email,password_hash) VALUES (1,$1,$2)', [email, hashPassword(pw)]);
  else await q('UPDATE admin SET email = $1 WHERE id = 1', [email]);
}

export const notify = (kind, title, body, link) =>
  q('INSERT INTO notifications (kind,title,body,link) VALUES ($1,$2,$3,$4)', [kind, title, body, link]);
