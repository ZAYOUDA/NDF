// ── Authentification simple par mot de passe (un seul utilisateur) ──
// APP_PASSWORD  : mot de passe d'accès à l'application
// SESSION_SECRET: clé aléatoire servant à signer le cookie de session
const crypto = require('crypto');

const COOKIE   = 'ndf_session';
const MAX_AGE  = 30 * 24 * 3600 * 1000; // 30 jours
const PUBLIC   = new Set(['/login.html', '/api/login', '/favicon.ico', '/manifest.webmanifest']);
// Icônes de l'application : nécessaires à l'installation sur l'écran d'accueil avant connexion
const isPublic = p => PUBLIC.has(p) || /^\/icons\/[\w-]+\.png$/.test(p);

const PASSWORD = process.env.APP_PASSWORD || '';
const SECRET   = process.env.SESSION_SECRET || '';
const ENABLED  = !!PASSWORD;

if (ENABLED && SECRET.length < 32) {
  throw new Error('SESSION_SECRET doit faire au moins 32 caractères (ex : openssl rand -hex 32)');
}

function sign(payload) {
  return crypto.createHmac('sha256', SECRET).update(payload).digest('hex');
}

function safeEqual(a, b) {
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function readCookie(req) {
  const header = req.headers.cookie || '';
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return decodeURIComponent(v.join('='));
  }
  return null;
}

function isAuthenticated(req) {
  const token = readCookie(req);
  if (!token) return false;
  const [expires, sig] = token.split('.');
  if (!expires || !sig || Date.now() > Number(expires)) return false;
  return safeEqual(sig, sign(expires));
}

// Limitation des tentatives : 10 échecs par IP sur 15 minutes
const attempts = new Map();
function tooManyAttempts(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now - rec.start > 15 * 60 * 1000) return false;
  return rec.count >= 10;
}
function recordFailure(ip) {
  const now = Date.now();
  const rec = attempts.get(ip);
  if (!rec || now - rec.start > 15 * 60 * 1000) attempts.set(ip, { start: now, count: 1 });
  else rec.count++;
}

function setup(app) {
  if (!ENABLED) {
    console.warn('⚠️  APP_PASSWORD non défini : application accessible SANS mot de passe (à réserver au développement local).');
    app.post('/api/login', (req, res) => res.json({ ok: true }));
    app.post('/api/logout', (req, res) => res.json({ ok: true }));
    return;
  }

  app.post('/api/login', (req, res) => {
    const ip = req.ip;
    if (tooManyAttempts(ip)) return res.status(429).json({ error: 'Trop de tentatives, réessaie dans 15 minutes.' });
    if (!safeEqual(req.body?.password || '', PASSWORD)) {
      recordFailure(ip);
      return res.status(401).json({ error: 'Mot de passe incorrect' });
    }
    attempts.delete(ip);
    const expires = String(Date.now() + MAX_AGE);
    res.cookie(COOKIE, `${expires}.${sign(expires)}`, {
      httpOnly: true,
      sameSite: 'lax',
      secure: req.secure,
      maxAge: MAX_AGE,
    });
    res.json({ ok: true });
  });

  app.post('/api/logout', (req, res) => {
    res.clearCookie(COOKIE);
    res.json({ ok: true });
  });

  app.use((req, res, next) => {
    if (isPublic(req.path) || isAuthenticated(req)) return next();
    if (req.path.startsWith('/api/') || req.path.startsWith('/uploads/')) {
      return res.status(401).json({ error: 'Non authentifié' });
    }
    res.redirect('/login.html');
  });
}

module.exports = { setup };
