import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { SUPABASE_URL, SUPABASE_ANON_KEY } from '../docs/cloud-config.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT_DIR, 'data');
export const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_PATH = path.join(DATA_DIR, 'sara-gallery.db');

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

export const db = new DatabaseSync(DB_PATH);
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');

// Safe, idempotent schema initialization — never drops or overwrites existing tables.
db.exec(`
  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    price INTEGER NOT NULL CHECK (price >= 0),
    category TEXT NOT NULL,
    image_url TEXT,
    description TEXT NOT NULL DEFAULT '',
    stock INTEGER NOT NULL DEFAULT 10 CHECK (stock >= 0),
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS admin_credentials (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    email TEXT NOT NULL,
    password_hash TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS admin_sessions (
    token_hash TEXT PRIMARY KEY,
    email TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS customers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    full_name TEXT NOT NULL,
    phone TEXT NOT NULL,
    email TEXT NOT NULL DEFAULT '',
    address TEXT NOT NULL,
    postal_code TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_code TEXT NOT NULL UNIQUE,
    customer_id INTEGER NOT NULL REFERENCES customers(id),
    total_amount INTEGER NOT NULL CHECK (total_amount >= 0),
    status TEXT NOT NULL DEFAULT 'pending',
    payment_provider TEXT NOT NULL DEFAULT 'zarinpal',
    payment_authority TEXT NOT NULL DEFAULT '',
    payment_ref_id TEXT NOT NULL DEFAULT '',
    notes TEXT NOT NULL DEFAULT '',
    stock_reserved INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    product_id INTEGER NOT NULL,
    product_name TEXT NOT NULL,
    unit_price INTEGER NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    line_total INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS contact_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    contact TEXT NOT NULL,
    subject TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'new',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
`);

// Idempotent column migration for existing DBs if upgraded later
const productCols = db.prepare('PRAGMA table_info(products)').all().map((c) => c.name);
if (!productCols.includes('stock')) {
  db.exec('ALTER TABLE products ADD COLUMN stock INTEGER NOT NULL DEFAULT 10;');
}

const INITIAL_PRODUCTS = [
  { id: 1, name: 'گردنبند کریستال و منجوق', price: 137000, category: 'گردنبند', image_url: null, description: 'گردنبند دست‌ساز با کریستال و منجوق.', stock: 10 },
  { id: 2, name: 'سرکلیدی توت‌فرنگی کریستالی', price: 50000, category: 'سرکلیدی', image_url: 'assets/1000062804.jpg', description: 'سرکلیدی دست‌ساز با مهره‌های کریستالی قرمز.', stock: 10 },
  { id: 3, name: 'گوشواره شکوفه صورتی', price: 42000, category: 'گوشواره', image_url: 'assets/1000062805.jpg', description: 'گوشواره ظریف با شکوفه‌های مهره‌ای صورتی.', stock: 10 },
  { id: 4, name: 'دستبند شکوفه صورتی', price: 85000, category: 'دستبند', image_url: 'assets/1000062806.jpg', description: 'دستبند دست‌ساز با گل‌های صورتی و یاسی.', stock: 10 },
  { id: 5, name: 'دستبند رویای سبز', price: 99000, category: 'دستبند', image_url: 'assets/1000062807.jpg', description: 'دستبند بافت سبز و مهره‌های براق.', stock: 10 },
  { id: 6, name: 'چارم، آویز دوربین', price: 185000, category: 'آویز', image_url: 'assets/1000062808.jpg', description: 'آویز فانتزی دوربین با جزئیات ظریف.', stock: 10 },
  { id: 7, name: 'گردنبند ستاره', price: 75000, category: 'گردنبند', image_url: 'assets/1000062809.jpg', description: 'گردنبند ظریف با آویز ستاره‌ای دست‌ساز.', stock: 10 },
  { id: 8, name: 'گردنبند شکوفه صورتی', price: 147000, category: 'گردنبند', image_url: 'assets/1000062810.jpg', description: 'گردنبند زنجیری با شکوفه‌های صورتی و یاسی.', stock: 10 },
  { id: 9, name: 'گردنبند چوبی با آویز سبیل', price: 189000, category: 'گردنبند', image_url: 'assets/1000062811.jpg', description: 'گردنبند مهره چوبی با آویز سبیل.', stock: 10 },
  { id: 10, name: 'سرکلیدی انار', price: 150000, category: 'سرکلیدی', image_url: 'assets/1000062812.jpg', description: 'سرکلیدی انار با مهره‌های کریستالی قرمز.', stock: 10 },
];

export async function ensureInitialProducts() {
  const countRow = db.prepare('SELECT COUNT(*) AS cnt FROM products').get();
  if (countRow && countRow.cnt > 0) {
    return;
  }

  let rowsToSeed = INITIAL_PRODUCTS;

  // Preserve live Supabase products (including uploaded product images) on initial seed if reachable.
  const cloudReady = Boolean(
    SUPABASE_URL &&
    SUPABASE_ANON_KEY &&
    !SUPABASE_URL.includes('YOUR_') &&
    !SUPABASE_ANON_KEY.includes('YOUR_')
  );

  if (cloudReady) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4500);
      const res = await fetch(`${SUPABASE_URL}/rest/v1/products?select=*&order=id`, {
        headers: {
          apikey: SUPABASE_ANON_KEY,
        },
        signal: controller.signal,
      });
      clearTimeout(timer);
      if (res.ok) {
        const cloudData = await res.json();
        if (Array.isArray(cloudData) && cloudData.length > 0) {
          rowsToSeed = cloudData.map((p) => ({
            id: Number(p.id),
            name: String(p.name || ''),
            price: Math.max(0, Math.round(Number(p.price) || 0)),
            category: String(p.category || 'سایر'),
            image_url: p.image_url ? String(p.image_url) : null,
            description: String(p.description || ''),
            stock: Number.isFinite(Number(p.stock)) ? Math.max(0, Math.round(Number(p.stock))) : 10,
          }));
        }
      }
    } catch (err) {
      console.warn('Initial cloud product sync skipped:', err.message);
    }
  }

  const insertStmt = db.prepare(`
    INSERT OR IGNORE INTO products (id, name, price, category, image_url, description, stock)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `);

  db.exec('BEGIN IMMEDIATE');
  try {
    for (const p of rowsToSeed) {
      insertStmt.run(
        p.id,
        p.name,
        p.price,
        p.category,
        p.image_url,
        p.description,
        p.stock ?? 10
      );
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function cleanExpiredSessions() {
  db.prepare('DELETE FROM admin_sessions WHERE expires_at <= ?').run(Date.now());
}
