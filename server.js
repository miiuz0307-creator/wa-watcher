// server.js — שרת רב-משתמשי (SaaS)
// כל לקוח מקבל קישור /u/<id> משלו, סורק QR משלו, ורואה רק את ההודעות שלו.
// למנהל יש /admin עם סקירה של כל הלקוחות.
//
// ⚠️ חוקי כל עוד כל לקוח מחבר את המספר של עצמו (הוא צד בשיחות). לא כלי לריגול.
// החיבור לא-רשמי (Baileys) נוגד את תנאי השימוש של WhatsApp — ייתכן חסימת מספר.

import express from 'express';
import { createServer } from 'http';
import { Server as SocketIO } from 'socket.io';
import { fileURLToPath } from 'url';
import path from 'path';
import fs from 'fs';
import pino from 'pino';
import qrcode from 'qrcode';
import { spawn } from 'child_process';
import ffmpegPath from 'ffmpeg-static';
import webpush from 'web-push';

import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestBaileysVersion,
  fetchLatestWaWebVersion,
  Browsers,
  getContentType,
} from 'baileys';

import { store } from './db.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR || (fs.existsSync('/app/data') ? '/app/data' : __dirname);
const MEDIA_DIR = path.join(DATA_DIR, 'media');
const AUTH_ROOT = path.join(DATA_DIR, 'auth');
if (!fs.existsSync(MEDIA_DIR)) fs.mkdirSync(MEDIA_DIR, { recursive: true });
if (!fs.existsSync(AUTH_ROOT)) fs.mkdirSync(AUTH_ROOT, { recursive: true });

const ADMIN_KEY = process.env.ADMIN_KEY || 'michael'; // מפתח כניסה לפאנל הניהול
const logger = pino({ level: 'warn' });

// ---------- התראות Push ----------
// מפתחות VAPID נשמרים על ה-volume כדי שלא ישתנו בין פריסות
let vapid = null;
try {
  const vapidPath = path.join(DATA_DIR, 'vapid.json');
  if (fs.existsSync(vapidPath)) vapid = JSON.parse(fs.readFileSync(vapidPath, 'utf8'));
  else { vapid = webpush.generateVAPIDKeys(); fs.writeFileSync(vapidPath, JSON.stringify(vapid)); }
  webpush.setVapidDetails('mailto:admin@wa-watcher.app', vapid.publicKey, vapid.privateKey);
} catch (e) { console.warn('VAPID init:', e.message); }

async function sendPush(userId, original) {
  if (!vapid) return;
  const jid = original.chat_jid || '';
  const isGroup = jid.endsWith('@g.us');
  const isStatus = jid === 'status@broadcast';
  const sender = original.sender_name || (original.sender_phone ? '+' + original.sender_phone : '');
  // מאיפה נמחק — מופיע בכותרת ההתראה
  let where;
  if (isStatus) where = '📸 סטטוס' + (sender ? ' · ' + sender : '');
  else if (isGroup) where = '👥 ' + (original.chat_name || 'קבוצה') + (sender ? ' · ' + sender : '');
  else where = '👤 ' + (sender || 'פרטי');
  const body = original.text ? original.text : 'נמחקה הודעת ' + (original.type || 'מדיה');
  const payload = JSON.stringify({ title: '🗑️ נמחק — ' + where, body, userId });
  const subs = store.getSubs(userId);
  console.log(`🔔 [${userId}] שולח התראה ל-${subs.length} מנויים`);
  let ok = 0, fail = 0;
  for (const sub of subs) {
    try { await webpush.sendNotification(sub, payload); ok++; }
    catch (e) {
      fail++;
      console.warn(`🔔 [${userId}] התראה נכשלה: ${e.statusCode || ''} ${e.body || e.message || ''}`);
      if (e.statusCode === 404 || e.statusCode === 410) store.removeSub(sub.endpoint);
    }
  }
  if (subs.length) console.log(`🔔 [${userId}] התראות: ${ok} נשלחו, ${fail} נכשלו`);
  return { subs: subs.length, ok, fail };
}

// מוציא מספר טלפון (ספרות בלבד) מתוך JID. מעדיף את הכתובת הרגילה על פני lid.
function jidToPhone(jid, altJid) {
  const pick = (altJid && altJid.includes('@s.whatsapp.net')) ? altJid
             : (jid && jid.includes('@s.whatsapp.net')) ? jid
             : (altJid || jid || '');
  const d = String(pick).split('@')[0].split(':')[0].replace(/[^0-9]/g, '');
  return d || null;
}

// שם קבוצה עם מטמון (כדי לא לשאול את ווצאפ בכל הודעה)
async function groupSubject(sess, sock, jid) {
  sess.groupNames = sess.groupNames || {};
  if (sess.groupNames[jid]) return sess.groupNames[jid];
  try {
    const md = await sock.groupMetadata(jid);
    sess.groupNames[jid] = md?.subject || jid.split('@')[0];
  } catch { sess.groupNames[jid] = jid.split('@')[0]; }
  return sess.groupNames[jid];
}

// ---------- שרת web + socket ----------
const app = express();
const httpServer = createServer(app);
const io = new SocketIO(httpServer);

app.use(express.json());
app.use('/media', express.static(MEDIA_DIR));
// index:false כדי שנתיב "/" יגיע לדף הכניסה (landing) ולא ל-index.html אוטומטית
app.use(express.static(path.join(__dirname, 'public'), { index: false }));

// ---------- מנהל הסשנים (סשן לכל לקוח) ----------
const sessions = {}; // userId -> { sock, qr, status, reconnecting }

function cleanId(id = '') { return String(id).replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 40); }

const MEDIA_TYPES = ['image', 'video', 'audio', 'voice', 'sticker', 'document'];

// המרת הודעה קולית (OGG/Opus) ל-MP3 כדי שתתנגן בכל מכשיר, כולל אייפון/ספארי
function transcodeToMp3(inPath, outPath) {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error('no ffmpeg'));
    const p = spawn(ffmpegPath, ['-y', '-i', inPath, '-codec:a', 'libmp3lame', '-qscale:a', '4', outPath]);
    let err = '';
    p.stderr.on('data', d => { err += d; });
    p.on('close', code => code === 0 ? resolve() : reject(new Error('ffmpeg ' + code + ': ' + err.slice(-200))));
    p.on('error', reject);
  });
}

// עטיפות שפותחים כדי להגיע לתוכן האמיתי (חד-פעמי / נעלם / נערך)
const WRAPPERS = new Set(['viewOnceMessage', 'viewOnceMessageV2', 'viewOnceMessageV2Extension', 'ephemeralMessage', 'documentWithCaptionMessage', 'editedMessage']);
function unwrap(message, depth = 0) {
  if (!message || depth > 6) return message || {};
  const t = getContentType(message);
  if (WRAPPERS.has(t) && message[t]?.message) return unwrap(message[t].message, depth + 1);
  return message;
}

function extractContent(m) {
  const orig = m.message || {};
  const voWrapper = !!(orig.viewOnceMessage || orig.viewOnceMessageV2 || orig.viewOnceMessageV2Extension);
  const msg = unwrap(orig);
  const ct = getContentType(msg); // זיהוי אמין של סוג התוכן ע"י Baileys
  let type = 'unknown', text = '';
  switch (ct) {
    case 'conversation': type = 'text'; text = msg.conversation || ''; break;
    case 'extendedTextMessage': type = 'text'; text = msg.extendedTextMessage?.text || ''; break;
    case 'imageMessage': type = 'image'; text = msg.imageMessage?.caption || ''; break;
    case 'videoMessage': type = 'video'; text = msg.videoMessage?.caption || ''; break;
    case 'audioMessage': type = msg.audioMessage?.ptt ? 'voice' : 'audio'; break;
    case 'stickerMessage': type = 'sticker'; break;
    case 'documentMessage': type = 'document'; text = msg.documentMessage?.fileName || ''; break;
    case 'contactMessage': type = 'contact'; text = msg.contactMessage?.displayName || ''; break;
    case 'locationMessage': type = 'location'; text = `${msg.locationMessage?.degreesLatitude}, ${msg.locationMessage?.degreesLongitude}`; break;
  }
  const viewOnce = voWrapper || !!(msg.imageMessage?.viewOnce || msg.videoMessage?.viewOnce || msg.audioMessage?.viewOnce);
  if (type === 'unknown' && voWrapper) console.log(`❓ חד-פעמית לא מזוהה: ct=${ct} keys=${Object.keys(msg).join(',')}`);
  return { type, text, viewOnce };
}

async function startSession(userId) {
  userId = cleanId(userId);
  if (!userId) return;
  if (sessions[userId]?.sock) return sessions[userId]; // כבר רץ

  const authDir = path.join(AUTH_ROOT, userId);
  const { state, saveCreds } = await useMultiFileAuthState(authDir);
  const { version } = await (async () => { try { const w = await fetchLatestWaWebVersion({}); if (w?.isLatest) return w; } catch {} return fetchLatestBaileysVersion(); })() /* live WhatsApp Web version first – old versions get 405 */;

  const sess = sessions[userId] || (sessions[userId] = { sock: null, qr: null, status: 'מתחבר...', reconnecting: false });

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: Browsers.ubuntu('Chrome'),
    markOnlineOnConnect: false,
    connectTimeoutMs: 60000,
    keepAliveIntervalMs: 15000,
    defaultQueryTimeoutMs: undefined,
    qrTimeout: 60000,
    syncFullHistory: false,
  });
  sess.sock = sock;

  // חיבור עם קוד בן 8 תווים במקום QR (אם המשתמש ביקש והסשן עוד לא רשום)
  if (sess.pendingPhone && !sock.authState?.creds?.registered) {
    const phone = sess.pendingPhone;
    sess.pendingPhone = null;
    setTimeout(async () => {
      try {
        const code = await sock.requestPairingCode(phone);
        const pretty = (code && code.match(/.{1,4}/g)?.join('-')) || code;
        sess.status = 'קוד התחברות: ' + pretty;
        io.to(userId).emit('pairingCode', pretty);
        console.log(`🔑 [${userId}] קוד התחברות: ${pretty}`);
      } catch (e) {
        console.warn(`[${userId}] שגיאת קוד:`, e.message);
        io.to(userId).emit('pairError', e.message || 'שגיאה');
      }
    }, 3000);
  }

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      sess.qr = await qrcode.toDataURL(qr);
      sess.status = 'סרוק את ה-QR דרך וואטסאפ › מכשירים מקושרים';
      store.setStatus(userId, 'waiting_qr');
      io.to(userId).emit('qr', sess.qr);
      io.to(userId).emit('status', sess.status);
    }

    if (connection === 'open') {
      sess.qr = null;
      sess.failCount = 0; // חיבור הצליח — מאפסים מונה כשלונות
      sess.status = '✅ מחובר — מאזין להודעות';
      const phone = sock.user?.id?.split(':')[0] || null;
      if (phone) store.setPhone(userId, phone);
      store.setStatus(userId, 'connected');
      io.to(userId).emit('status', sess.status);
      io.to(userId).emit('connected');
      console.log(`✅ [${userId}] מחובר`);
    }

    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const reason = lastDisconnect?.error?.message || '';
      const loggedOut = code === DisconnectReason.loggedOut;
      sess.sock = null;
      sess.failCount = (sess.failCount || 0) + 1;
      console.log(`[${userId}] נותק. קוד: ${code} (${reason}) | ניסיונות: ${sess.failCount}`);

      if (loggedOut) {
        try { fs.rmSync(authDir, { recursive: true, force: true }); } catch {}
        sess.status = '🔌 נותק — צריך לחבר מחדש';
        store.setStatus(userId, 'disconnected');
        io.to(userId).emit('status', sess.status);
      } else if (sess.failCount >= 5) {
        // נכשל שוב ושוב בלי להתחבר — מפסיקים ללחוץ על וואטסאפ ומבקשים חיבור מחדש
        sess.status = '⚠️ החיבור לא יציב — לחץ "🔄 סרוק מחדש" כדי לחבר מחדש';
        store.setStatus(userId, 'disconnected');
        io.to(userId).emit('status', sess.status);
        console.log(`[${userId}] עוצר ניסיונות אוטומטיים — ממתין לחיבור מחדש ידני`);
      } else if (!sess.reconnecting) {
        sess.status = '🔌 מתחבר מחדש...';
        io.to(userId).emit('status', sess.status);
        sess.reconnecting = true;
        const delay = Math.min(30000, 4000 * sess.failCount); // השהיה גדלה בהדרגה
        setTimeout(() => { sess.reconnecting = false; startSession(userId).catch(console.error); }, delay);
      }
    }
  });

  sock.ev.on('messages.upsert', async ({ messages }) => {
    for (const m of messages) {
      if (!m.message) continue;
      const id = m.key.id;
      const chat_jid = m.key.remoteJid || '';
      const isStatus = chat_jid === 'status@broadcast';
      const isGroup = chat_jid.endsWith('@g.us');
      // סינון לפי הגדרות המשתמש: סטטוסים / קבוצות / פרטי
      const st = store.getSettings(userId);
      if (isStatus) { if (!st.capture_status) continue; }
      else if (isGroup) { if (!st.capture_groups) continue; }
      else { if (!st.capture_private) continue; }
      const from_me = m.key.fromMe ? 1 : 0;
      const sender_jid = m.key.participant || chat_jid;
      const sender_name = m.pushName || '';
      // מספר הטלפון של השולח (מעדיף את הכתובת הרגילה על lid)
      const sender_phone = isGroup
        ? jidToPhone(m.key.participant, m.key.participantAlt)
        : jidToPhone(chat_jid, m.key.remoteJidAlt);
      // שם להצגה: קבוצה → שם הקבוצה; פרטי → שם איש הקשר / מספר; סטטוס → "סטטוס"
      let chat_name;
      if (isStatus) chat_name = 'סטטוס';
      else if (isGroup) chat_name = await groupSubject(sess, sock, chat_jid);
      else chat_name = sender_name || sender_phone || '';
      const timestamp = Number(m.messageTimestamp) || Math.floor(Date.now() / 1000);
      const { type: msgType, text, viewOnce } = extractContent(m);
      // הודעה חד-פעמית והמתג כבוי → מדלגים
      if (viewOnce && !st.save_viewonce) continue;

      let media_path = null;
      // מהודעות פרטיות — מורידים כל סוגי המדיה.
      // מקבוצות — מורידים רק הקלטות קוליות/אודיו (קטנות); תמונות/סרטונים/קבצים מקבוצה
      // לא מורידים כי הם מילאו את האחסון.
      const isVoiceAudio = (msgType === 'voice' || msgType === 'audio');
      const shouldDownload = MEDIA_TYPES.includes(msgType) && (!isGroup || isVoiceAudio);
      if (shouldDownload) {
        try {
          // מורידים מההודעה ה"פתוחה" (ללא עטיפת view-once/ephemeral) כדי שגם מדיה חד-פעמית תרד
          const mForDl = { key: m.key, message: unwrap(m.message || {}) };
          const buffer = await downloadMediaMessage(mForDl, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
          const ext = { image: 'jpg', video: 'mp4', audio: 'ogg', voice: 'ogg', sticker: 'webp', document: 'bin' }[msgType] || 'bin';
          const base = `${userId}_${id}`;
          const rawName = `${base}.${ext}`;
          const rawPath = path.join(MEDIA_DIR, rawName);
          fs.writeFileSync(rawPath, buffer);
          // הודעה קולית/אודיו → המרה ל-MP3 שמתנגן בכל מכשיר (אייפון כולל)
          if (msgType === 'voice' || msgType === 'audio') {
            try {
              const mp3Name = `${base}.mp3`;
              await transcodeToMp3(rawPath, path.join(MEDIA_DIR, mp3Name));
              media_path = `/media/${mp3Name}`;
              try { fs.unlinkSync(rawPath); } catch {}
            } catch (e) { console.warn(`[${userId}] המרת אודיו נכשלה`, e.message); media_path = `/media/${rawName}`; }
          } else {
            media_path = `/media/${rawName}`;
          }
        } catch (e) { console.warn(`[${userId}] מדיה נכשלה`, e.message); }
      }

      const record = { id, user_id: userId, chat_jid, sender_jid, sender_name, from_me, type: msgType, text, media_path, timestamp, view_once: viewOnce ? 1 : 0, chat_name, sender_phone };
      store.saveMessage(record);
      io.to(userId).emit('message', record);
      if (viewOnce) console.log(`📸 [${userId}] נשמרה הודעה חד-פעמית (${msgType})`);
    }
  });

  sock.ev.on('messages.update', (updates) => {
    for (const u of updates) {
      const revoked = u.update?.message === null || u.update?.messageStubType === 1 || u.update?.message?.protocolMessage?.type === 0;
      if (revoked) {
        const id = u.key?.id;
        if (!id) continue;
        const original = store.markDeleted(userId, id);
        if (original) {
          console.log(`🗑️ [${userId}] מחיקה זוהתה:`, original.text || original.type);
          io.to(userId).emit('deleted', original);
          sendPush(userId, original).catch(() => {}); // התראה לנייד
        }
      }
    }
  });

  return sess;
}

// איפוס סשן: מנתק, מוחק את ההתחברות השמורה, ומתחיל מחדש כדי להציג QR חדש לסריקה
async function resetSession(rawId) {
  const userId = cleanId(rawId);
  if (!userId) return;
  const sess = sessions[userId];
  try { await sess?.sock?.logout?.(); } catch {}
  try { sess?.sock?.end?.(new Error('reset')); } catch {}
  delete sessions[userId];
  try { fs.rmSync(path.join(AUTH_ROOT, userId), { recursive: true, force: true }); } catch {}
  store.setStatus(userId, 'waiting_qr');
  io.to(userId).emit('status', 'מתחבר מחדש — יופיע QR לסריקה...');
  await startSession(userId); // ייצר QR חדש
}

// ---------- Socket.IO: כל לקוח מצטרף ל"חדר" משלו ----------
io.on('connection', (socket) => {
  socket.on('join', async (payload) => {
    const rawId = typeof payload === 'object' && payload ? payload.id : payload;
    const name = typeof payload === 'object' && payload ? payload.name : null;
    const userId = cleanId(rawId);
    if (!userId) return;
    socket.join(userId);
    store.upsertUser(userId, name || null);
    socket.emit('name', store.getUser(userId)?.name || userId);
    // היסטוריה + QR נוכחי
    socket.emit('history', store.recent(userId, 100));
    socket.emit('deletedList', store.deletedOnly(userId, 1000)); // נטען בנפרד כדי שישרוד רענון
    socket.emit('viewOnceList', store.viewOnceOnly(userId, 1000));
    socket.emit('settings', store.getSettings(userId));
    const sess = sessions[userId];
    if (sess?.qr) socket.emit('qr', sess.qr);
    if (sess?.status) socket.emit('status', sess.status);
    if (!sess?.sock) startSession(userId).catch(console.error); // הפעלת סשן אם לא רץ
  });
});

// ---------- API ----------
app.get('/api/:userId/messages', (req, res) => res.json(store.recent(cleanId(req.params.userId), 100)));
app.get('/api/:userId/deleted', (req, res) => res.json(store.deletedOnly(cleanId(req.params.userId))));
// הגדרות מקור (פרטי / קבוצות)
// שינוי שם תצוגה לחשבון
// איפוס / סריקה מחדש
app.post('/api/:userId/reset', async (req, res) => {
  const id = cleanId(req.params.userId);
  try { await resetSession(id); res.json({ ok: true }); }
  catch (e) { res.status(500).json({ error: e.message }); }
});
// התראות Push
app.get('/api/vapid-public', (req, res) => res.json({ key: vapid?.publicKey || null }));
app.post('/api/:userId/subscribe', (req, res) => {
  const id = cleanId(req.params.userId);
  const sub = req.body?.subscription;
  if (!sub?.endpoint) return res.status(400).json({ error: 'missing subscription' });
  store.addSub(id, sub);
  res.json({ ok: true });
});
// בדיקת התראה — שולח התראת דמה למנויים של החשבון הזה
app.post('/api/:userId/test-push', async (req, res) => {
  const id = cleanId(req.params.userId);
  const r = await sendPush(id, { text: 'זו התראת בדיקה ✅ ההתראות עובדות!', type: 'text', chat_jid: '' });
  res.json(r || { subs: 0, ok: 0, fail: 0 });
});
// חיבור עם קוד טלפון (במקום QR)
app.post('/api/:userId/pair', async (req, res) => {
  const id = cleanId(req.params.userId);
  let phone = String(req.body.phone || '').replace(/\D/g, '');
  if (phone.startsWith('0')) phone = '972' + phone.slice(1); // 05... → 9725...
  if (phone.length < 10) return res.status(400).json({ error: 'מספר לא תקין' });
  try {
    // מאתחלים סשן נקי ומסמנים שרוצים קוד
    const old = sessions[id];
    try { old?.sock?.end?.(new Error('pair')); } catch {}
    delete sessions[id];
    try { fs.rmSync(path.join(AUTH_ROOT, id), { recursive: true, force: true }); } catch {}
    sessions[id] = { sock: null, qr: null, status: 'מבקש קוד...', reconnecting: false, pendingPhone: phone };
    store.upsertUser(id);
    store.setStatus(id, 'waiting_qr');
    await startSession(id);
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});
app.post('/api/:userId/name', (req, res) => {
  const id = cleanId(req.params.userId);
  store.upsertUser(id, (req.body.name || '').trim() || null);
  const name = store.getUser(id)?.name || id;
  io.to(id).emit('name', name);
  res.json({ name });
});
app.get('/api/:userId/settings', (req, res) => res.json(store.getSettings(cleanId(req.params.userId))));
app.post('/api/:userId/settings', (req, res) => {
  const id = cleanId(req.params.userId);
  store.upsertUser(id);
  store.setSettings(id, { capture_private: req.body.capture_private, capture_groups: req.body.capture_groups, capture_status: req.body.capture_status, save_viewonce: req.body.save_viewonce });
  const s = store.getSettings(id);
  io.to(id).emit('settings', s);
  res.json(s);
});

// פאנל ניהול — רשימת כל הלקוחות
app.get('/api/admin/users', (req, res) => {
  if (req.query.key !== ADMIN_KEY) return res.status(401).json({ error: 'unauthorized' });
  const users = store.allUsers().map(u => ({ ...u, live_status: sessions[u.id]?.status || '—' }));
  res.json(users);
});

// ---------- נתיבי דפים ----------
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'public', 'landing.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(__dirname, 'public', 'admin.html')));
app.get('/u/:userId', (req, res) => res.sendFile(path.join(__dirname, 'public', 'index.html')));

// ---------- הגירה מגרסה חד-משתמשת: creds ישירות ב-auth/ → auth/michael/ ----------
function migrateLegacyAuth() {
  try {
    const legacyCreds = path.join(AUTH_ROOT, 'creds.json');
    if (fs.existsSync(legacyCreds)) {
      const dest = path.join(AUTH_ROOT, 'michael');
      if (!fs.existsSync(dest)) fs.mkdirSync(dest, { recursive: true });
      for (const f of fs.readdirSync(AUTH_ROOT)) {
        const src = path.join(AUTH_ROOT, f);
        if (fs.statSync(src).isFile()) fs.renameSync(src, path.join(dest, f));
      }
      store.upsertUser('michael', 'Michael');
      console.log('♻️ הועבר הסשן הקיים ל-user: michael');
    }
  } catch (e) { console.warn('migrateLegacyAuth:', e.message); }
}

// ---------- חידוש אוטומטי של סשנים מחוברים בעליית השרת ----------
function resumeSessions() {
  try {
    for (const dir of fs.readdirSync(AUTH_ROOT)) {
      const full = path.join(AUTH_ROOT, dir);
      if (!fs.statSync(full).isDirectory()) continue;
      const credsPath = path.join(AUTH_ROOT, dir, 'creds.json');
      if (fs.existsSync(credsPath)) {
        console.log(`♻️ מחדש סשן: ${dir}`);
        store.upsertUser(dir);
        startSession(dir).catch(console.error);
      }
    }
  } catch (e) { console.warn('resumeSessions:', e.message); }
}

// ---------- שחרור מקום בעלייה: מוחק קבצי מדיה (האחסון התמלא מהם) ----------
// רץ לפני כל כתיבה ל-DB, כדי לשבור לולאת קריסה של "disk is full".
// ניקוי קבצים יתומים בלבד — קבצי מדיה שאין להם הודעה ב-DB (שאריות).
// חשוב: לא מוחק מדיה ששייכת להודעה שמורה (מדבקות/תמונות/הקלטות של מחיקות נשמרות!)
function freeDiskOnBoot() {
  try {
    const referenced = new Set(store.allMediaPaths().map(p => p.replace('/media/', '')));
    let removed = 0, bytes = 0;
    for (const f of fs.readdirSync(MEDIA_DIR)) {
      if (referenced.has(f)) continue; // בשימוש — משאירים
      const fp = path.join(MEDIA_DIR, f);
      try { const st = fs.statSync(fp); fs.unlinkSync(fp); removed++; bytes += st.size; } catch {}
    }
    if (removed) console.log(`🧹 נוקו ${removed} קבצי מדיה יתומים (${(bytes / 1048576).toFixed(0)}MB) — המדיה השמורה נשמרה`);
  } catch (e) { console.warn('freeDiskOnBoot:', e.message); }
}

// ---------- ניקוי יומי: מוחק הודעות כלליות ישנות, שומר רק את הנמחקות ----------
// משאירים חלון של 24 שעות כדי שעדיין נוכל לזהות מחיקה של הודעה טרייה.
function dailyCleanup() {
  const cutoff = Math.floor(Date.now() / 1000) - 24 * 3600;
  const { count, media } = store.purgeOldGeneral(cutoff);
  for (const mp of media) {
    if (!mp) continue;
    try { fs.unlinkSync(path.join(MEDIA_DIR, mp.replace('/media/', ''))); } catch {}
  }
  if (count) console.log(`🧹 נוקו ${count} הודעות כלליות ישנות (הנמחקות נשמרו)`);
}

// ---------- הפעלה ----------
const PORT = process.env.PORT || 3000;
httpServer.listen(PORT, () => {
  console.log(`\n🌐 השרת רץ על פורט ${PORT}`);
  console.log(`   פאנל ניהול: /admin   (מפתח: ${ADMIN_KEY})\n`);
  freeDiskOnBoot();   // קודם משחררים מקום כדי שה-DB יוכל לכתוב
  dailyCleanup();     // מנקים הודעות כלליות ישנות מה-DB
  migrateLegacyAuth();
  resumeSessions();
  setInterval(dailyCleanup, 3600 * 1000); // כל שעה
});
