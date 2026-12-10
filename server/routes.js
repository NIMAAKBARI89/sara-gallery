import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { db, UPLOADS_DIR } from './db.js';
import {
  getAdminAuthStatus,
  checkRateLimit,
  recordFailedAttempt,
  clearFailedAttempts,
  verifyAdminCredentials,
  setupFirstAdminAccount,
  createAdminSession,
  getSessionFromRequest,
  invalidateSessionFromRequest,
  setSessionCookie,
  clearSessionCookie,
  verifyCsrfProtection,
  requireAdmin,
} from './auth.js';

const VALID_CATEGORIES = new Set(['گردنبند', 'دستبند', 'گوشواره', 'سرکلیدی', 'آویز', 'سایر']);
const VALID_ORDER_STATUSES = new Set([
  'pending',
  'awaiting_payment',
  'paid',
  'processing',
  'shipped',
  'cancelled',
  'payment_failed',
]);
const VALID_MESSAGE_STATUSES = new Set(['new', 'read', 'replied']);

function normalizeDigits(str) {
  return String(str || '')
    .replace(/[۰-۹]/g, (d) => String('۰۱۲۳۴۵۶۷۸۹'.indexOf(d)))
    .replace(/[٠-٩]/g, (d) => String('٠١٢٣٤٥٦٧٨٩'.indexOf(d)));
}

function sanitizeImageUrl(val) {
  if (val === null || val === undefined || val === '') return null;
  const s = String(val).trim();
  if (!s || s.length > 1000) return null;
  if (s.startsWith('assets/') && !s.includes('..') && !s.includes('\\')) return s;
  if (s.startsWith('/uploads/') && !s.includes('..') && !s.includes('\\')) return s;
  try {
    const u = new URL(s);
    if (u.protocol === 'https:' || u.protocol === 'http:') return u.toString();
  } catch {
    return null;
  }
  return null;
}

function validateProductPayload(body) {
  if (!body || typeof body !== 'object') {
    return { error: 'اطلاعات محصول نامعتبر است.' };
  }
  const name = String(body.name || '').trim();
  if (name.length < 2 || name.length > 120) {
    return { error: 'نام محصول باید بین ۲ تا ۱۲۰ کاراکتر باشد.' };
  }
  const priceNum = Number(body.price);
  if (!Number.isFinite(priceNum) || priceNum < 0 || priceNum > 1000000000) {
    return { error: 'قیمت محصول معتبر نیست.' };
  }
  const price = Math.round(priceNum);

  const category = String(body.category || '').trim();
  if (!VALID_CATEGORIES.has(category)) {
    return { error: 'دسته‌بندی انتخاب‌شده معتبر نیست.' };
  }

  const stockRaw = body.stock === undefined || body.stock === null || body.stock === '' ? 10 : Number(body.stock);
  if (!Number.isFinite(stockRaw) || stockRaw < 0 || stockRaw > 100000) {
    return { error: 'موجودی محصول معتبر نیست.' };
  }
  const stock = Math.round(stockRaw);

  const description = String(body.description || '').trim().slice(0, 1000);
  const rawImg = body.image_url !== undefined ? body.image_url : body.image;
  const image_url = sanitizeImageUrl(rawImg);
  if (rawImg && !image_url) {
    return { error: 'آدرس تصویر معتبر نیست.' };
  }

  return { data: { name, price, category, stock, description, image_url } };
}

function getZarinpalConfig() {
  const merchantId = (process.env.ZARINPAL_MERCHANT_ID || '').trim();
  const sandbox = String(process.env.ZARINPAL_SANDBOX || '').trim().toLowerCase() === 'true';
  const configured = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(merchantId);
  const apiBase = sandbox ? 'https://sandbox.zarinpal.com' : 'https://api.zarinpal.com';
  const startPayBase = sandbox ? 'https://sandbox.zarinpal.com/pg/StartPay' : 'https://www.zarinpal.com/pg/StartPay';
  return { configured, merchantId, sandbox, apiBase, startPayBase };
}

function getPublicBaseUrl(req) {
  const envUrl = (process.env.APP_BASE_URL || '').trim().replace(/\/+$/, '');
  if (envUrl) return envUrl;
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto = typeof protoHeader === 'string' && protoHeader.trim()
    ? protoHeader.split(',')[0].trim()
    : req.protocol || 'http';
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'localhost:3000';
  return `${proto}://${host}`;
}

function restoreOrderStock(orderId) {
  const order = db.prepare('SELECT id, stock_reserved FROM orders WHERE id = ?').get(orderId);
  if (!order || order.stock_reserved !== 1) return;
  const items = db.prepare('SELECT product_id, quantity FROM order_items WHERE order_id = ?').all(orderId);
  const incStmt = db.prepare('UPDATE products SET stock = stock + ?, updated_at = datetime(\'now\') WHERE id = ?');
  for (const item of items) {
    incStmt.run(item.quantity, item.product_id);
  }
  db.prepare('UPDATE orders SET stock_reserved = 0, updated_at = datetime(\'now\') WHERE id = ?').run(orderId);
}

export function createApiRouter() {
  const router = express.Router();

  router.get('/health', (_req, res) => {
    const zp = getZarinpalConfig();
    res.json({ ok: true, zarinpalConfigured: zp.configured });
  });

  // --- Admin Auth ---
  router.get('/admin/session', (req, res) => {
    const status = getAdminAuthStatus();
    const session = getSessionFromRequest(req);
    res.json({
      authenticated: Boolean(session),
      email: session ? session.email : null,
      needsSetup: status.needsSetup,
      authMode: status.mode,
    });
  });

  router.post('/admin/setup', (req, res) => {
    if (!verifyCsrfProtection(req)) {
      return res.status(403).json({ error: 'درخواست نامعتبر (بررسی امنیتی Origin).' });
    }
    const rl = checkRateLimit(req);
    if (!rl.allowed) {
      return res.status(429).json({ error: `تعداد تلاش‌ها زیاد است. لطفاً ${rl.retryAfterSec} ثانیه دیگر تلاش کن.` });
    }
    const { email, password } = req.body || {};
    const setup = setupFirstAdminAccount(email, password);
    if (!setup.ok) {
      recordFailedAttempt(req);
      return res.status(setup.status).json({ error: setup.error });
    }
    clearFailedAttempts(req);
    const session = createAdminSession(setup.email);
    setSessionCookie(req, res, session.token);
    res.status(201).json({ ok: true, authenticated: true, email: setup.email, token: session.token });
  });

  router.post('/admin/login', (req, res) => {
    if (!verifyCsrfProtection(req)) {
      return res.status(403).json({ error: 'درخواست نامعتبر (بررسی امنیتی Origin).' });
    }
    const rl = checkRateLimit(req);
    if (!rl.allowed) {
      return res.status(429).json({ error: `تعداد تلاش‌های ناموفق زیاد است. لطفاً ${rl.retryAfterSec} ثانیه صبر کن.` });
    }
    const status = getAdminAuthStatus();
    if (status.needsSetup) {
      return res.status(409).json({
        error: 'هنوز حساب مدیر تنظیم نشده است. ابتدا حساب مدیر اول را بساز.',
        needsSetup: true,
      });
    }
    const { email, password } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'ایمیل و رمز عبور را وارد کن.' });
    }
    const verifiedEmail = verifyAdminCredentials(email, password);
    if (!verifiedEmail) {
      recordFailedAttempt(req);
      return res.status(401).json({ error: 'ایمیل یا رمز عبور نادرست است.' });
    }
    clearFailedAttempts(req);
    const session = createAdminSession(verifiedEmail);
    setSessionCookie(req, res, session.token);
    res.json({ ok: true, authenticated: true, email: verifiedEmail, token: session.token });
  });

  router.post('/admin/logout', (req, res) => {
    if (!verifyCsrfProtection(req)) {
      return res.status(403).json({ error: 'درخواست نامعتبر.' });
    }
    invalidateSessionFromRequest(req);
    clearSessionCookie(req, res);
    res.json({ ok: true, authenticated: false });
  });

  // --- Public Products ---
  router.get('/products', (_req, res) => {
    const rows = db
      .prepare('SELECT id, name, price, category, image_url, description, stock, created_at, updated_at FROM products ORDER BY id ASC')
      .all();
    res.json({ products: rows });
  });

  router.get('/products/:id', (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'شناسه محصول نامعتبر است.' });
    }
    const row = db
      .prepare('SELECT id, name, price, category, image_url, description, stock, created_at, updated_at FROM products WHERE id = ?')
      .get(id);
    if (!row) {
      return res.status(404).json({ error: 'محصول پیدا نشد.' });
    }
    res.json({ product: row });
  });

  // --- Admin Products & Image Upload ---
  router.post('/upload', requireAdmin, (req, res) => {
    const { dataUrl } = req.body || {};
    if (typeof dataUrl !== 'string') {
      return res.status(400).json({ error: 'فایل تصویر ارسال نشده است.' });
    }
    const match = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
    if (!match) {
      return res.status(400).json({ error: 'فرمت تصویر مجاز نیست (فقط JPG، PNG یا WebP).' });
    }
    const mime = match[1];
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length === 0 || buffer.length > 10 * 1024 * 1024) {
      return res.status(400).json({ error: 'حجم تصویر باید کمتر از ۱۰ مگابایت باشد.' });
    }

    // Verify actual magic bytes
    let ext = null;
    if (mime === 'image/jpeg' && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
      ext = 'jpg';
    } else if (
      mime === 'image/png' &&
      buffer[0] === 0x89 &&
      buffer[1] === 0x50 &&
      buffer[2] === 0x4e &&
      buffer[3] === 0x47
    ) {
      ext = 'png';
    } else if (
      mime === 'image/webp' &&
      buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buffer.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      ext = 'webp';
    }

    if (!ext) {
      return res.status(400).json({ error: 'محتوای فایل با فرمت تصویر مطابقت ندارد.' });
    }

    const fileName = `${Date.now()}-${crypto.randomUUID()}.${ext}`;
    const targetPath = path.resolve(UPLOADS_DIR, fileName);
    if (!targetPath.startsWith(UPLOADS_DIR + path.sep)) {
      return res.status(400).json({ error: 'مسیر ذخیره فایل نامعتبر است.' });
    }

    fs.writeFileSync(targetPath, buffer);
    res.status(201).json({ imageUrl: `/uploads/${fileName}` });
  });

  router.post('/products', requireAdmin, (req, res) => {
    const parsed = validateProductPayload(req.body);
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error });
    }
    const { name, price, category, stock, description, image_url } = parsed.data;
    const info = db
      .prepare(
        `INSERT INTO products (name, price, category, image_url, description, stock)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(name, price, category, image_url, description, stock);

    const created = db
      .prepare('SELECT id, name, price, category, image_url, description, stock, created_at, updated_at FROM products WHERE id = ?')
      .get(info.lastInsertRowid);
    res.status(201).json({ product: created });
  });

  router.put('/products/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'شناسه محصول نامعتبر است.' });
    }
    const existing = db.prepare('SELECT * FROM products WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ error: 'محصول پیدا نشد.' });
    }
    const parsed = validateProductPayload(req.body);
    if (parsed.error) {
      return res.status(400).json({ error: parsed.error });
    }
    const { name, price, category, stock, description, image_url } = parsed.data;
    const nextImageUrl = req.body.image_url === undefined && req.body.image === undefined ? existing.image_url : image_url;

    db.prepare(
      `UPDATE products
       SET name = ?, price = ?, category = ?, image_url = ?, description = ?, stock = ?, updated_at = datetime('now')
       WHERE id = ?`
    ).run(name, price, category, nextImageUrl, description, stock, id);

    const updated = db
      .prepare('SELECT id, name, price, category, image_url, description, stock, created_at, updated_at FROM products WHERE id = ?')
      .get(id);
    res.json({ product: updated });
  });

  router.delete('/products/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'شناسه محصول نامعتبر است.' });
    }
    const info = db.prepare('DELETE FROM products WHERE id = ?').run(id);
    if (info.changes === 0) {
      return res.status(404).json({ error: 'محصول پیدا نشد.' });
    }
    res.json({ ok: true });
  });

  // --- Orders & Checkout ---
  router.post('/orders', (req, res) => {
    const body = req.body || {};
    const fullName = String(body.fullName || '').trim();
    const phone = normalizeDigits(body.phone || '').replace(/[\s-]/g, '');
    const email = String(body.email || '').trim();
    const address = String(body.address || '').trim();
    const postalCode = normalizeDigits(body.postalCode || '').replace(/[\s-]/g, '');
    const notes = String(body.notes || '').trim().slice(0, 400);
    const itemsInput = Array.isArray(body.items) ? body.items : [];

    if (fullName.length < 2 || fullName.length > 120) {
      return res.status(400).json({ error: 'نام و نام خانوادگی را کامل وارد کن.' });
    }
    if (!/^(?:\+98|0)?9\d{9}$|^\d{10,15}$/.test(phone)) {
      return res.status(400).json({ error: 'شماره تماس معتبر نیست (مثلاً 09123456789).' });
    }
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ error: 'فرمت ایمیل معتبر نیست.' });
    }
    if (address.length < 6 || address.length > 400) {
      return res.status(400).json({ error: 'لطفاً آدرس دقیق ارسال را وارد کن.' });
    }
    if (postalCode && !/^\d{10}$/.test(postalCode)) {
      return res.status(400).json({ error: 'کد پستی باید ۱۰ رقم باشد.' });
    }
    if (itemsInput.length === 0 || itemsInput.length > 50) {
      return res.status(400).json({ error: 'سبد خرید خالی است.' });
    }

    // Deduplicate product quantities
    const qtyByProduct = new Map();
    for (const rawItem of itemsInput) {
      const pid = Number(rawItem?.productId);
      const q = Number(rawItem?.quantity);
      if (!Number.isInteger(pid) || pid <= 0 || !Number.isInteger(q) || q <= 0 || q > 50) {
        return res.status(400).json({ error: 'اقلام سبد خرید معتبر نیستند.' });
      }
      qtyByProduct.set(pid, (qtyByProduct.get(pid) || 0) + q);
    }

    let createdOrder = null;
    try {
      db.exec('BEGIN IMMEDIATE');
      const selectProduct = db.prepare('SELECT id, name, price, stock FROM products WHERE id = ?');
      const decrementStock = db.prepare(
        'UPDATE products SET stock = stock - ?, updated_at = datetime(\'now\') WHERE id = ? AND stock >= ?'
      );

      let totalAmount = 0;
      const lineItems = [];

      for (const [productId, quantity] of qtyByProduct.entries()) {
        const product = selectProduct.get(productId);
        if (!product) {
          db.exec('ROLLBACK');
          return res.status(404).json({ error: `محصول با شناسه ${productId} در فروشگاه موجود نیست.` });
        }
        if (product.stock < quantity) {
          db.exec('ROLLBACK');
          return res.status(409).json({
            error:
              product.stock === 0
                ? `متأسفانه موجودی «${product.name}» به اتمام رسیده است.`
                : `موجودی «${product.name}» کافی نیست (موجودی فعلی: ${product.stock}).`,
          });
        }
        const upd = decrementStock.run(quantity, productId, quantity);
        if (upd.changes === 0) {
          db.exec('ROLLBACK');
          return res.status(409).json({ error: `موجودی «${product.name}» تغییر کرده است. لطفاً دوباره تلاش کن.` });
        }
        const lineTotal = product.price * quantity;
        totalAmount += lineTotal;
        lineItems.push({
          product_id: product.id,
          product_name: product.name,
          unit_price: product.price,
          quantity,
          line_total: lineTotal,
        });
      }

      const custRes = db
        .prepare('INSERT INTO customers (full_name, phone, email, address, postal_code) VALUES (?, ?, ?, ?, ?)')
        .run(fullName, phone, email, address, postalCode);
      const customerId = custRes.lastInsertRowid;

      const dateTag = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const orderCode = `SG-${dateTag}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

      const orderRes = db
        .prepare(
          `INSERT INTO orders (order_code, customer_id, total_amount, status, payment_provider, notes, stock_reserved)
           VALUES (?, ?, ?, 'awaiting_payment', 'zarinpal', ?, 1)`
        )
        .run(orderCode, customerId, totalAmount, notes);
      const orderId = orderRes.lastInsertRowid;

      const itemStmt = db.prepare(
        `INSERT INTO order_items (order_id, product_id, product_name, unit_price, quantity, line_total)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const li of lineItems) {
        itemStmt.run(orderId, li.product_id, li.product_name, li.unit_price, li.quantity, li.line_total);
      }

      db.exec('COMMIT');

      createdOrder = {
        id: Number(orderId),
        orderCode,
        totalAmount,
        status: 'awaiting_payment',
        items: lineItems,
      };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      console.error('Order creation error:', err);
      return res.status(500).json({ error: 'خطا در ثبت سفارش. لطفاً دوباره تلاش کن.' });
    }

    const zp = getZarinpalConfig();
    res.status(201).json({
      order: createdOrder,
      zarinpalConfigured: zp.configured,
    });
  });

  router.get('/orders/:orderCode', (req, res) => {
    const code = String(req.params.orderCode || '').trim();
    if (!/^SG-\d{8}-[A-F0-9]{6}$/i.test(code)) {
      return res.status(400).json({ error: 'کد سفارش نامعتبر است.' });
    }
    const order = db
      .prepare('SELECT id, order_code, total_amount, status, payment_ref_id, created_at FROM orders WHERE order_code = ?')
      .get(code);
    if (!order) {
      return res.status(404).json({ error: 'سفارش پیدا نشد.' });
    }
    const items = db
      .prepare('SELECT product_id, product_name, unit_price, quantity, line_total FROM order_items WHERE order_id = ?')
      .all(order.id);
    res.json({
      order: {
        orderCode: order.order_code,
        totalAmount: order.total_amount,
        status: order.status,
        paymentRefId: order.payment_ref_id || null,
        createdAt: order.created_at,
        items,
      },
    });
  });

  // --- Zarinpal Payment Gateway ---
  router.post('/payment/zarinpal/request', async (req, res) => {
    const orderCode = String(req.body?.orderCode || '').trim();
    if (!/^SG-\d{8}-[A-F0-9]{6}$/i.test(orderCode)) {
      return res.status(400).json({ error: 'کد سفارش معتبر نیست.' });
    }
    const order = db
      .prepare(
        `SELECT o.*, c.phone, c.email
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         WHERE o.order_code = ?`
      )
      .get(orderCode);

    if (!order) {
      return res.status(404).json({ error: 'سفارش پیدا نشد.' });
    }
    if (order.status === 'paid') {
      return res.status(409).json({ error: 'این سفارش قبلاً پرداخت شده است.' });
    }
    if (order.status === 'cancelled') {
      return res.status(409).json({ error: 'این سفارش لغو شده است.' });
    }
    if (order.total_amount <= 0) {
      return res.status(400).json({ error: 'مبلغ سفارش برای پرداخت معتبر نیست.' });
    }

    const zp = getZarinpalConfig();
    if (!zp.configured) {
      return res.status(503).json({
        code: 'ZARINPAL_NOT_CONFIGURED',
        error:
          'درگاه پرداخت زرین‌پال پیکربندی نشده است (متغیر ZARINPAL_MERCHANT_ID روی سرور تنظیم نشده است). سفارش شما با کد پیگیری ثبت شده و در انتظار پرداخت است.',
      });
    }

    const baseUrl = getPublicBaseUrl(req);
    const callbackUrl = `${baseUrl}/api/payment/zarinpal/callback?orderCode=${encodeURIComponent(order.order_code)}`;

    try {
      const payload = {
        merchant_id: zp.merchantId,
        amount: order.total_amount,
        currency: 'IRT',
        callback_url: callbackUrl,
        description: `خرید از گالری سارا - سفارش ${order.order_code}`,
        metadata: {
          order_id: order.order_code,
          mobile: order.phone || undefined,
          email: order.email || undefined,
        },
      };

      const zpRes = await fetch(`${zp.apiBase}/pg/v4/payment/request.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(payload),
      });
      const zpJson = await zpRes.json().catch(() => null);

      if (!zpRes.ok || !zpJson?.data || zpJson.data.code !== 100 || !zpJson.data.authority) {
        const msg = zpJson?.errors?.message || 'خطا در اتصال به درگاه زرین‌پال.';
        return res.status(502).json({ error: `درگاه پرداخت پاسخ نداد: ${msg}` });
      }

      const authority = String(zpJson.data.authority);
      db.prepare(
        `UPDATE orders
         SET payment_authority = ?, status = 'awaiting_payment', updated_at = datetime('now')
         WHERE id = ?`
      ).run(authority, order.id);

      res.json({
        authority,
        paymentUrl: `${zp.startPayBase}/${encodeURIComponent(authority)}`,
      });
    } catch (err) {
      console.error('Zarinpal request error:', err);
      res.status(502).json({ error: 'خطا در برقراری ارتباط با زرین‌پال.' });
    }
  });

  router.get('/payment/zarinpal/callback', async (req, res) => {
    const orderCode = String(req.query.orderCode || '').trim();
    const authority = String(req.query.Authority || '').trim();
    const status = String(req.query.Status || '').trim();

    if (!/^SG-\d{8}-[A-F0-9]{6}$/i.test(orderCode)) {
      return res.redirect('/?payment=invalid');
    }

    const order = db.prepare('SELECT * FROM orders WHERE order_code = ?').get(orderCode);
    if (!order) {
      return res.redirect('/?payment=not_found');
    }

    // Idempotent handling for repeated callbacks
    if (order.status === 'paid') {
      return res.redirect(
        `/?payment=success&order=${encodeURIComponent(order.order_code)}&ref=${encodeURIComponent(order.payment_ref_id)}`
      );
    }

    if (!authority || order.payment_authority !== authority) {
      return res.redirect(`/?payment=failed&order=${encodeURIComponent(order.order_code)}`);
    }

    if (status !== 'OK') {
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare('UPDATE orders SET status = \'cancelled\', updated_at = datetime(\'now\') WHERE id = ? AND status != \'paid\'').run(
          order.id
        );
        restoreOrderStock(order.id);
        db.exec('COMMIT');
      } catch {
        try { db.exec('ROLLBACK'); } catch {}
      }
      return res.redirect(`/?payment=cancelled&order=${encodeURIComponent(order.order_code)}`);
    }

    const zp = getZarinpalConfig();
    if (!zp.configured) {
      return res.redirect(`/?payment=failed&order=${encodeURIComponent(order.order_code)}`);
    }

    try {
      const verifyRes = await fetch(`${zp.apiBase}/pg/v4/payment/verify.json`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          merchant_id: zp.merchantId,
          amount: order.total_amount,
          authority,
        }),
      });
      const verifyJson = await verifyRes.json().catch(() => null);
      const code = verifyJson?.data?.code;

      if (verifyRes.ok && (code === 100 || code === 101)) {
        const refId = String(verifyJson.data.ref_id || '');
        db.prepare(
          `UPDATE orders
           SET status = 'paid', payment_ref_id = ?, updated_at = datetime('now')
           WHERE id = ?`
        ).run(refId, order.id);

        return res.redirect(
          `/?payment=success&order=${encodeURIComponent(order.order_code)}&ref=${encodeURIComponent(refId)}`
        );
      }

      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(
          'UPDATE orders SET status = \'payment_failed\', updated_at = datetime(\'now\') WHERE id = ? AND status != \'paid\''
        ).run(order.id);
        restoreOrderStock(order.id);
        db.exec('COMMIT');
      } catch {
        try { db.exec('ROLLBACK'); } catch {}
      }
      return res.redirect(`/?payment=failed&order=${encodeURIComponent(order.order_code)}`);
    } catch (err) {
      console.error('Zarinpal verify error:', err);
      return res.redirect(`/?payment=failed&order=${encodeURIComponent(order.order_code)}`);
    }
  });

  // --- Contact Form ---
  router.post('/contact', (req, res) => {
    const body = req.body || {};
    const name = String(body.name || '').trim();
    const contact = String(body.contact || '').trim();
    const subject = String(body.subject || '').trim().slice(0, 150);
    const message = String(body.message || '').trim();

    if (name.length < 2 || name.length > 120) {
      return res.status(400).json({ error: 'لطفاً نام خود را وارد کن (حداقل ۲ کاراکتر).' });
    }
    if (contact.length < 5 || contact.length > 150) {
      return res.status(400).json({ error: 'لطفاً ایمیل یا شماره تماس معتبر وارد کن.' });
    }
    if (message.length < 5 || message.length > 2000) {
      return res.status(400).json({ error: 'متن پیام باید حداقل ۵ کاراکتر باشد.' });
    }

    const info = db
      .prepare('INSERT INTO contact_messages (name, contact, subject, message) VALUES (?, ?, ?, ?)')
      .run(name, contact, subject, message);

    res.status(201).json({ ok: true, id: Number(info.lastInsertRowid) });
  });

  // --- Admin Orders & Messages ---
  router.get('/admin/orders', requireAdmin, (_req, res) => {
    const orders = db
      .prepare(
        `SELECT o.id, o.order_code, o.total_amount, o.status, o.payment_provider, o.payment_ref_id, o.notes, o.created_at, o.updated_at,
                c.full_name, c.phone, c.email, c.address, c.postal_code
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         ORDER BY o.id DESC`
      )
      .all();

    const itemStmt = db.prepare(
      'SELECT product_id, product_name, unit_price, quantity, line_total FROM order_items WHERE order_id = ?'
    );
    const enriched = orders.map((o) => ({
      ...o,
      items: itemStmt.all(o.id),
    }));
    res.json({ orders: enriched });
  });

  router.patch('/admin/orders/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'شناسه سفارش نامعتبر است.' });
    }
    const status = String(req.body?.status || '').trim();
    if (!VALID_ORDER_STATUSES.has(status)) {
      return res.status(400).json({ error: 'وضعیت سفارش نامعتبر است.' });
    }
    const existing = db.prepare('SELECT id, status FROM orders WHERE id = ?').get(id);
    if (!existing) {
      return res.status(404).json({ error: 'سفارش پیدا نشد.' });
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      db.prepare('UPDATE orders SET status = ?, updated_at = datetime(\'now\') WHERE id = ?').run(status, id);
      if (status === 'cancelled' || status === 'payment_failed') {
        restoreOrderStock(id);
      }
      db.exec('COMMIT');
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch {}
      return res.status(500).json({ error: 'خطا در به‌روزرسانی سفارش.' });
    }

    res.json({ ok: true, id, status });
  });

  router.get('/admin/messages', requireAdmin, (_req, res) => {
    const messages = db
      .prepare('SELECT id, name, contact, subject, message, status, created_at FROM contact_messages ORDER BY id DESC')
      .all();
    res.json({ messages });
  });

  router.patch('/admin/messages/:id', requireAdmin, (req, res) => {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'شناسه پیام نامعتبر است.' });
    }
    const status = String(req.body?.status || '').trim();
    if (!VALID_MESSAGE_STATUSES.has(status)) {
      return res.status(400).json({ error: 'وضعیت پیام نامعتبر است.' });
    }
    const info = db.prepare('UPDATE contact_messages SET status = ? WHERE id = ?').run(status, id);
    if (info.changes === 0) {
      return res.status(404).json({ error: 'پیام پیدا نشد.' });
    }
    res.json({ ok: true, id, status });
  });

  return router;
}
