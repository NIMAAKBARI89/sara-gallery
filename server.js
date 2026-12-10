import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureInitialProducts, UPLOADS_DIR } from './server/db.js';
import { createApiRouter } from './server/routes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const staticDir = path.join(__dirname, 'docs');

app.set('trust proxy', 1);
app.disable('x-powered-by');

const allowedOrigins = new Set(
  (process.env.FRONTEND_ORIGIN || 'https://nimaakbari89.github.io')
    .split(',').map((value) => value.trim()).filter(Boolean)
);
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,PATCH,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization,X-Requested-With');
  }
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  next();
});

app.use(express.json({ limit: '15mb' }));

app.use('/api', createApiRouter());

app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'مسیر API پیدا نشد.' });
});

app.use('/uploads', express.static(UPLOADS_DIR, { maxAge: '7d' }));
app.use(express.static(staticDir));

app.use((req, res, next) => {
  if (req.method === 'GET' && !path.extname(req.path)) {
    return res.sendFile(path.join(staticDir, 'index.html'));
  }
  next();
});

app.use((err, _req, res, _next) => {
  if (err && err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'ساختار JSON ارسال‌شده معتبر نیست.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'حجم درخواست بیش از حد مجاز است.' });
  }
  console.error('Unhandled server error:', err);
  res.status(500).json({ error: 'خطای داخلی سرور رخ داد.' });
});

await ensureInitialProducts();

const port = Number(process.env.PORT) || 3000;
app.listen(port, '0.0.0.0', () => {
  console.log(`Sara Gallery server listening on http://0.0.0.0:${port}`);
});
