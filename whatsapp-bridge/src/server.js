import fs from 'node:fs/promises';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import express from 'express';
import cors from 'cors';
import rateLimit from 'express-rate-limit';
import admin from 'firebase-admin';
import makeWASocket, { Browsers, DisconnectReason, fetchLatestBaileysVersion, generateMessageIDV2, useMultiFileAuthState } from '@whiskeysockets/baileys';
import pino from 'pino';

const PORT = Number(process.env.PORT || 3000);
const MASTER_EMAIL = (process.env.MASTER_EMAIL || 'joaosoaresthi@gmail.com').toLowerCase();
const AUTH_DIR = path.resolve(process.env.AUTH_DIR || '/data/auth');
const origins = new Set((process.env.APP_ORIGINS || 'https://dona-vina.vercel.app').split(',').map((v) => v.trim()).filter(Boolean));
if (!process.env.FIREBASE_SERVICE_ACCOUNT) throw new Error('Configure FIREBASE_SERVICE_ACCOUNT.');
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT)) });
const db = admin.firestore();
const sessions = new Map();
const seen = new Set();
const logger = pino({ level: process.env.LOG_LEVEL || 'info' });
const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(cors({ origin(origin, cb) { if (!origin || origins.has(origin)) return cb(null, true); cb(new Error('Origem não autorizada.')); }, methods: ['GET','POST','DELETE','OPTIONS'], allowedHeaders: ['Authorization','Content-Type'], maxAge: 600 }));
app.use(express.json({ limit: '100kb' }));
app.use(rateLimit({ windowMs: 60_000, limit: 120, standardHeaders: true, legacyHeaders: false }));

function slugOf(value) { const slug = String(value || '').toLowerCase(); if (!/^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/.test(slug)) { const e = new Error('Slug inválido.'); e.status = 400; throw e; } return slug; }
// shortcut: pauses live in memory and reset on Railway restart; persist per chat if pauses must survive redeploys.
function accountOf(value) { return value === 'secondary' ? 'secondary' : 'primary'; }
function sessionKey(slug, account) { return `${slug}:${accountOf(account)}`; }
function sessionFolder(slug, account) { return accountOf(account) === 'secondary' ? path.join(AUTH_DIR, '_secondary', slug) : path.join(AUTH_DIR, slug); }
function sessionFor(slug, account = 'primary') { const key = sessionKey(slug, account); if (!sessions.has(key)) sessions.set(key, { state: 'disconnected', qr: null, phone: null, error: null, socket: null, starting: null, timer: null, generation: 0, automatedMessageIds: new Set(), pendingMessages: new Map(), pausedChats: new Set() }); return sessions.get(key); }
function stateOf(slug, account = 'primary') { const s = sessionFor(slug, account); return { store: slug, account: accountOf(account), state: s.state, qr: s.qr, phone: s.phone, error: s.error }; }
async function authorize(req, res, next) {
  try {
    const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
    if (!token) return res.status(401).json({ error: 'Faça login para continuar.' });
    const user = await admin.auth().verifyIdToken(token); const slug = slugOf(req.params.slug);
    const snap = await db.collection('stores').doc(slug).get();
    if (!snap.exists) return res.status(404).json({ error: 'Loja não encontrada.' });
    const email = String(user.email || '').toLowerCase();
    if (email !== MASTER_EMAIL && (!email || email !== String(snap.get('ownerEmail') || '').toLowerCase())) return res.status(403).json({ error: 'Sem acesso a esta loja.' });
    req.slug = slug; req.authUser = user; req.store = snap.data(); next();
  } catch (e) { res.status(e.status || 401).json({ error: e.status ? e.message : 'Sessão inválida ou expirada.' }); }
}
function phoneDigits(value) { let d = String(value || '').replace(/\D/g, ''); if (d.length === 10 || d.length === 11) d = '55' + d; return d.startsWith('55') && d.length >= 12 && d.length <= 13 ? d : null; }
function brazilianCandidates(digits) {
  if (digits.startsWith('55') && digits.length === 13 && digits[4] === '9') {
    return [digits, digits.slice(0, 4) + digits.slice(5)];
  }
  if (digits.startsWith('55') && digits.length === 12) {
    return [digits, digits.slice(0, 4) + '9' + digits.slice(4)];
  }
  return [digits];
}
function customerIdentity(jid) {
  const match = /^(\d+)(?::\d+)?@(s\.whatsapp\.net|c\.us|hosted|lid|hosted\.lid)$/.exec(String(jid || ''));
  if (!match) return null;
  const [, user, domain] = match;
  if (domain.endsWith('lid')) return 'lid:' + user;
  // The ninth digit in Brazilian mobile numbers can be absent in a WhatsApp JID.
  const phone = user.replace(/^(55\d{2})9([6-9]\d{7})$/, '$1$2');
  return 'pn:' + phone;
}
function customerLineRefs(slug, jids) {
  const identities = new Set(jids.map(customerIdentity).filter(Boolean));
  return [...identities].map(identity => {
    const id = createHash('sha256').update(slug + ':' + identity).digest('hex');
    return db.collection('whatsappCustomerLines').doc(id);
  });
}
function earliestCustomerLine(records) {
  return records.map(record => record.data()).filter(entry => entry && ['primary', 'secondary'].includes(entry.account))
    .sort((a, b) => a.firstSeenAt - b.firstSeenAt)[0];
}
async function rememberCustomerLine(slug, account, key, firstSeenAt) {
  const jid = key.remoteJid;
  const identity = customerIdentity(jid);
  if (!identity) return;
  const jids = [jid, key.remoteJidAlt];
  if (identity.startsWith('lid:') && !customerIdentity(key.remoteJidAlt)?.startsWith('pn:')) {
    const mapping = sessionFor(slug, account).socket?.signalRepository?.lidMapping;
    try { jids.push(await mapping?.getPNForLID(jid)); }
    catch (err) { logger.warn({ err, slug, account }, 'Não foi possível resolver o número do contato'); }
  }
  const refs = customerLineRefs(slug, jids);
  await db.runTransaction(async tx => {
    const records = await tx.getAll(...refs);
    const existing = earliestCustomerLine(records);
    const first = existing && existing.firstSeenAt <= firstSeenAt ? existing : { account, firstSeenAt };
    records.forEach((record, index) => {
      const data = record.data();
      if (data?.account !== first.account || data?.firstSeenAt !== first.firstSeenAt) tx.set(refs[index], first);
    });
  });
}
async function customerAccount(slug, phone, fallback) {
  const jids = [phone + '@s.whatsapp.net'];
  for (const account of ['primary', 'secondary']) {
    const keys = sessionFor(slug, account).authKeys;
    if (!keys) continue;
    const mappings = await keys.get('lid-mapping', brazilianCandidates(phone));
    for (const lid of Object.values(mappings)) if (/^\d+$/.test(String(lid))) jids.push(lid + '@lid');
  }
  let line = earliestCustomerLine(await db.getAll(...customerLineRefs(slug, jids)));
  if (!line && jids.length === 1) {
    const session = ['primary', 'secondary'].map(account => sessionFor(slug, account)).find(s => s.state === 'connected' && s.socket);
    const lid = await session?.socket.signalRepository?.lidMapping?.getLIDForPN(jids[0]);
    if (customerIdentity(lid)?.startsWith('lid:')) {
      line = earliestCustomerLine(await db.getAll(...customerLineRefs(slug, [lid])));
    }
  }
  return line?.account || accountOf(fallback);
}
function isBotTrigger(text) {
  const t = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  return /^(1|1️⃣|2|2️⃣|3|3️⃣|4|4️⃣)$/.test(t) ||
    /\b(cardapio|menu|produtos|fazer pedido|pedir|pedido|pix|pagamento|pagar|horario|funcionamento|endereco|localizacao|onde fica|atendente|equipe|pessoa|humano|falar com alguem|oi|ola|bom dia|boa tarde|boa noite|ajuda|inicio|comecar)\b/.test(t);
}
function markAutomated(s, id) { s.automatedMessageIds.add(id); const timer = setTimeout(() => s.automatedMessageIds.delete(id), 60_000); timer.unref(); }
function failPending(s, error) {
  for (const pending of new Set(s.pendingMessages.values())) pending.finish(error);
}
function watchSendFailure(s, messageId, slug) {
  let settled = false, timer, cleanupTimer;
  const ids = new Set([messageId]);
  let pending;
  const promise = new Promise((resolve) => {
    const cleanup = () => {
      for (const id of ids) if (s.pendingMessages.get(id) === pending) s.pendingMessages.delete(id);
    };
    const finish = (error) => {
      clearTimeout(timer);
      clearTimeout(cleanupTimer);
      cleanup();
      if (!settled) { settled = true; resolve(error || null); }
    };
    pending = { slug, finish };
    s.pendingMessages.set(messageId, pending);
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
      // Keep listening briefly for a late rejection without treating missing receipts as a send failure.
      cleanupTimer = setTimeout(cleanup, 57_000);
      cleanupTimer.unref();
    }, 3000);
    timer.unref();
  });
  return {
    promise,
    addId(id) { if (id && !ids.has(id)) { ids.add(id); s.pendingMessages.set(id, pending); } },
    cancel() { pending.finish(null); }
  };
}
async function resolveRecipientJid(s, jid) {
  if (!jid.endsWith('@s.whatsapp.net')) return jid;
  const rawDigits = jid.split('@')[0];
  let resolvedJid = jid;

  try {
    const candidates = brazilianCandidates(rawDigits);
    const results = await s.socket.onWhatsApp(...candidates);
    const match = Array.isArray(results) ? results.find((r) => r?.exists && r?.jid) : null;
    if (!match) {
      const e = new Error('O número informado não possui conta ativa no WhatsApp.');
      e.status = 400;
      throw e;
    }
    resolvedJid = match.jid;
    if (typeof match.lid === 'string' && /@(lid|hosted\.lid)$/.test(match.lid)) {
      return match.lid;
    }
  } catch (err) {
    if (err.status === 400) throw err;
    logger.warn({ err, jid }, 'Falha ao consultar onWhatsApp; tentando resolução direta');
  }

  try {
    const lid = await s.socket?.signalRepository?.lidMapping?.getLIDForPN(resolvedJid);
    if (typeof lid === 'string' && /@(lid|hosted\.lid)$/.test(lid)) return lid;
  } catch (err) {
    logger.warn({ err, resolvedJid }, 'Não foi possível mapear PN para LID; usando JID telefónico');
  }

  return resolvedJid;
}
async function sendAutomated(slug, account, jid, text) {
  return send(slug, jid, text, account);
}
function botReply(text, store = {}, slug = '') {
  const w = store.whatsapp || {};
  if (w.botEnabled === false) return null;
  const t = String(text || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const menuUrl = `https://dona-vina.vercel.app/?loja=${encodeURIComponent(slug)}`;
  const name = store.name || 'nossa loja';
  const menu = () => {
    const products = (store.products || []).filter((p) => p && p.available !== false).slice(0, 12);
    const lines = products.map((p) => `• ${p.name} — ${Number(p.price || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })}`);
    return `🍽️ Cardápio de ${name}\n\n${lines.length ? lines.join('\n') + '\n\n' : ''}Veja todos os itens e faça seu pedido pelo link:\n${menuUrl}`;
  };
  const greeting = () => `${w.botWelcome || `Olá! 😊 Bem-vindo(a) à ${name}.`}\n\nComo posso ajudar? Responda com uma opção:\n1️⃣ Ver cardápio / fazer pedido\n2️⃣ Horário e endereço\n3️⃣ Pagamento / Pix\n4️⃣ Falar com a equipe`;
  if (/^(1|1️⃣)$/.test(t) || /\b(cardapio|menu|produtos|fazer pedido|pedir|pedido)\b/.test(t)) return menu();
  if (/^(2|2️⃣)$/.test(t) || /\b(horario|funcionamento|endereco|localizacao|onde fica)\b/.test(t)) {
    const hours = w.botHours || store.hours || 'Consulte o horário diretamente com a equipe.';
    const addressValue = w.botAddress || store.address;
    const address = addressValue ? `\n📍 Endereço: ${addressValue}` : '';
    return `🕒 Funcionamento: ${hours}${address}`;
  }
  if (/^(3|3️⃣)$/.test(t) || /\b(pix|pagamento|pagar)\b/.test(t)) {
    if (store.pixKey) return (w.botPix || '💳 Pix: {pix}\n\nEnvie o comprovante por aqui!').replace(/\{pix\}|12\.345\.678\/0001-99/g, store.pixKey);
    return (w.botPix || 'A chave Pix ainda não foi cadastrada. Responda 4 para falar com a equipe.').replace(/[^\n]*\{pix\}[^\n]*/g, 'A chave Pix ainda não foi cadastrada. Responda 4 para falar com a equipe.');
  }
  if (/^(4|4️⃣)$/.test(t) || /\b(atendente|equipe|pessoa|humano|falar com alguem)\b/.test(t)) {
    return w.botHandoff || `👋 Certo! A equipe de ${name} pode continuar esta conversa por aqui. Escreva sua dúvida ou o que deseja pedir.`;
  }
  if (/\b(oi|ola|bom dia|boa tarde|boa noite|ajuda|inicio|comecar)\b/.test(t) || !t) return greeting();
  return w.botFallback || 'Não entendi essa opção. 😊\n\nResponda 1 para ver o cardápio, 2 para horário/endereço, 3 para Pix ou 4 para falar com a equipe.';
}
async function incoming(slug, account, msg) {
  const id = msg.key?.id, jid = msg.key?.remoteJid;
  const seenId = `${slug}:${account}:${id}`;
  if (!id || !jid || msg.key.fromMe || jid === 'status@broadcast' || jid.endsWith('@g.us') || seen.has(seenId)) return;
  seen.add(seenId); if (seen.size > 2000) seen.delete(seen.values().next().value);
  const m = msg.message || {}; const text = m.conversation || m.extendedTextMessage?.text || m.imageMessage?.caption || m.videoMessage?.caption || '';
  if (msg.message && !m.protocolMessage && !m.reactionMessage) {
    const receivedAt = Date.now();
    const sentAt = Number(msg.messageTimestamp) * 1000;
    await rememberCustomerLine(slug, account, msg.key, sentAt > 0 && sentAt <= receivedAt ? sentAt : receivedAt)
      .catch(err => logger.error({ err, slug, account }, 'Falha ao registrar a linha do cliente'));
  }
  if (!text.trim()) return;
  try {
    const s = sessionFor(slug, account);
    if (s.pausedChats.has(jid)) { if (!isBotTrigger(text)) return; s.pausedChats.delete(jid); }
    const snap = await db.collection('stores').doc(slug).get(); const store = snap.data() || {}; const reply = botReply(text, store, slug); if (reply) await sendAutomated(slug, account, jid, reply);
  }
  catch (e) { logger.error({ err: e, slug }, 'Falha ao responder'); }
}
async function start(slug, account = 'primary') {
  account = accountOf(account);
  const s = sessionFor(slug, account);
  if (s.disconnecting) { const error = new Error('A linha está sendo desconectada. Tente novamente em instantes.'); error.status = 409; throw error; }
  if (s.starting) return s.starting;
  if (s.socket) return s;
  clearTimeout(s.timer);
  s.starting = (async () => {
    const folder = sessionFolder(slug, account); await fs.mkdir(folder, { recursive: true });
    const { state, saveCreds } = await useMultiFileAuthState(folder); const generation = ++s.generation;
    s.authKeys = state.keys;
    const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
    s.state = 'connecting'; s.qr = null; s.error = null;
    const sock = makeWASocket({ ...(version ? { version } : {}), auth: state, logger, printQRInTerminal: false, browser: Browsers.macOS('Desktop'), markOnlineOnConnect: false, syncFullHistory: false }); s.socket = sock;
    sock.ev.on('creds.update', () => {
      if (s.generation !== generation) return;
      s.savingCreds = Promise.resolve(s.savingCreds).then(saveCreds).catch(err => logger.error({ err, slug, account }, 'Falha ao salvar sessão'));
    });
    sock.ev.on('messages.update', (updates) => {
      for (const { key, update } of updates) {
        const pending = key?.id && s.pendingMessages.get(key.id);
        if (!pending) continue;
        if (Number(update?.status) !== 0) continue;
        const code = update.messageStubParameters?.find((value) => /^\d+$/.test(String(value)));
        logger.warn({ slug: pending.slug, messageId: key.id, code: code || 'unknown' }, 'WhatsApp rejected an outgoing message');
        pending.finish(new Error(code === '463'
          ? 'O WhatsApp recusou o envio (código 463). Confira se o destinatário está acessível pela sessão e tente novamente.'
          : `O WhatsApp recusou a mensagem${code ? ` (código ${code})` : ''}.`));
      }
    });
    sock.ev.on('messages.upsert', ({ messages, type }) => {
      if (type !== 'notify' || s.generation !== generation) return;
      for (const m of messages) {
        const jid = m.key?.remoteJid;
        if (m.key?.fromMe) {
          if (s.automatedMessageIds.delete(m.key.id)) continue;
          if (jid && jid !== 'status@broadcast' && !jid.endsWith('@g.us')) s.pausedChats.add(jid);
          continue;
        }
        void incoming(slug, account, m);
      }
    });
    sock.ev.on('connection.update', (u) => {
      if (s.generation !== generation) return;
      if (u.qr) { s.qr = u.qr; s.state = 'qr'; }
      if (u.connection === 'open') {
        const phone = sock.user?.id?.split(/[:@]/, 1)[0] || null;
        const other = sessionFor(slug, account === 'primary' ? 'secondary' : 'primary');
        if (phone && other.state === 'connected' && other.phone === phone) {
          void disconnectLine(slug, account, 'Este número já está conectado na outra linha. Leia o QR Code com um WhatsApp diferente.')
            .catch(err => logger.error({ err, slug, account }, 'Falha ao limpar conexão duplicada'));
          return;
        }
        s.state = 'connected'; s.qr = null; s.error = null; s.phone = phone;
        logger.info({ slug, account }, 'WhatsApp conectado');
      }
      if (u.connection === 'close') {
        const code = u.lastDisconnect?.error?.output?.statusCode;
        const loggedOut = code === DisconnectReason.loggedOut;
        const replaced = code === DisconnectReason.connectionReplaced;
        failPending(s, new Error('A conexão do WhatsApp foi encerrada.'));
        s.state = loggedOut ? 'logged_out' : replaced ? 'error' : 'disconnected';
        s.socket = null; s.qr = null; s.phone = null;
        s.error = loggedOut ? 'Sessão encerrada. Gere outro QR Code.' : replaced ? 'Esta sessão foi substituída. Desconecte a linha e gere outro QR Code.' : 'Conexão caiu; tentando reconectar.';
        if (!loggedOut && !replaced) {
          clearTimeout(s.timer);
          s.timer = setTimeout(() => void start(slug, account).catch(err => logger.warn({ err, slug, account }, 'Falha ao reconectar linha')), 3000);
        }
      }
    });
    return s;
  })().catch((e) => { s.state = 'error'; s.error = e.message; throw e; }).finally(() => { s.starting = null; });
  return s.starting;
}
async function disconnectLine(slug, account, reason = null) {
  const s = sessionFor(slug, account);
  if (s.disconnecting) return s.disconnecting;
  clearTimeout(s.timer);
  s.disconnecting = (async () => {
    await s.starting?.catch(() => {});
    clearTimeout(s.timer);
    ++s.generation;
    const sock = s.socket;
    Object.assign(s, { state:'disconnecting', socket:null, qr:null, phone:null, error:null });
    failPending(s, new Error('A linha do WhatsApp foi desconectada.'));
    let timer;
    try {
      if (sock) await Promise.race([sock.logout(), new Promise(resolve => { timer = setTimeout(resolve, 5000); })]);
    } catch (err) {
      logger.warn({ err, slug, account }, 'Não foi possível encerrar a sessão remota');
    } finally {
      clearTimeout(timer);
      sock?.end(undefined);
    }
    await s.savingCreds;
    // The slug is validated by authorize and account is one of the two known slots.
    await fs.rm(sessionFolder(slug, account), { recursive:true, force:true });
    s.authKeys = null;
    s.pausedChats.clear();
    s.automatedMessageIds.clear();
    s.state = reason ? 'error' : 'disconnected';
    s.error = reason;
  })().catch(err => {
    s.state = 'error';
    s.error = 'Não foi possível limpar a sessão. Tente desconectar a linha novamente.';
    throw err;
  }).finally(() => { s.disconnecting = null; });
  return s.disconnecting;
}
async function send(slug, jid, text, account = 'primary') {
  account = accountOf(account);
  const s = sessionFor(slug, account);
  if (s.state !== 'connected' || !s.socket) {
    const error = new Error('A Linha ' + (account === 'secondary' ? '2' : '1') + ' do WhatsApp está desconectada. Reconecte essa linha para enviar o aviso.');
    error.status = 503;
    throw error;
  }
  const messageId = generateMessageIDV2(s.socket.user?.id);
  markAutomated(s, messageId);
  const failureWatch = watchSendFailure(s, messageId, slug);
  let sentId;
  try {
    const target = await resolveRecipientJid(s, jid);
    logger.info({ slug, jid, target }, 'Enviando mensagem ativa via Baileys');
    const sent = await s.socket.sendMessage(target, { text }, { messageId });
    if (!sent?.key?.id) throw new Error('O WhatsApp não retornou a confirmação de aceite do envio.');
    sentId = sent.key.id;
    failureWatch.addId(sentId);
    markAutomated(s, sent.key.id);
    const sendError = await failureWatch.promise;
    if (sendError) throw sendError;
    logger.info({ slug, target, sentId }, 'Mensagem ativa aceite pelo WhatsApp');
    return { accepted: true, deliveryConfirmed: null, deliveryStatus: null };
  } catch (e) {
    logger.error({ err: e, slug, jid }, 'Erro ao enviar mensagem ativa');
    failureWatch.cancel();
    s.automatedMessageIds.delete(messageId);
    if (sentId) s.automatedMessageIds.delete(sentId);
    throw e;
  }
}
function brl(v) { return Number(v || 0).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' }); }
function orderText(tpl, order, store) {
  const items = (order.items || []).map((i) => String(i.qty || 1) + 'x ' + (i.name || 'Item')).join('\n');
  const v = { cliente: order.customerName || 'cliente', pedido: order.id || '', itens: items, total: brl(order.total), endereco: order.address || 'Retirada no balcão', tempo: store.eta || '', loja: store.name || 'nossa loja' };
  return String(tpl || 'Olá {cliente}! Recebemos seu pedido {pedido}. Total: {total}.').replace(/\{(cliente|pedido|itens|total|endereco|tempo|loja)\}/g, (_, k) => v[k]);
}

let reviewFollowupsRunning = false;
async function processReviewFollowups() {
  if (reviewFollowupsRunning) return;
  reviewFollowupsRunning = true;
  const now = Date.now();
  try {
    const staleClaims = await db.collectionGroup('orders').where('reviewFollowupState', '==', 'sending').limit(100).get();
    for (const item of staleClaims.docs) {
      const claimedAt = Number(item.get('reviewFollowupClaimedAt') || 0);
      if (claimedAt && now - claimedAt > 10 * 60_000) {
        await item.ref.update({ reviewFollowupState: 'pending', reviewFollowupClaimedAt: null });
      }
    }

    const dueOrders = await db.collectionGroup('orders').where('reviewFollowupDueAt', '<=', now).limit(100).get();
    for (const item of dueOrders.docs) {
      const order = item.data();
      if (order.reviewFollowupState !== 'pending' || Number(order.reviewFollowupRetryAt || 0) > now) continue;
      const storeRef = item.ref.parent.parent;
      const slug = storeRef?.id;
      if (!slug) continue;
      const phone = phoneDigits(order.customerPhone);
      if (!phone) {
        await item.ref.update({ reviewFollowupState: 'failed', reviewFollowupDueAt: null, reviewFollowupError: 'Pedido sem WhatsApp válido.' });
        logger.warn({ slug, orderId: order.id }, 'Avaliação pós-entrega não enviada: telefone inválido');
        continue;
      }
      const storeSnap = await storeRef.get();
      const store = storeSnap.data() || {};
      const account = await customerAccount(slug, phone, store.whatsapp?.defaultAccount).catch(err => {
        logger.error({ err, slug, orderId:order.id }, 'Falha ao determinar linha da avaliação');
        return null;
      });
      if (!account) continue;
      const session = sessionFor(slug, account);
      if (session.state !== 'connected' || !session.socket) continue;

      let claimed = false;
      await db.runTransaction(async (tx) => {
        const fresh = await tx.get(item.ref);
        if (!fresh.exists || fresh.get('reviewFollowupState') !== 'pending' || Number(fresh.get('reviewFollowupDueAt') || 0) > now || Number(fresh.get('reviewFollowupRetryAt') || 0) > now) return;
        tx.update(item.ref, { reviewFollowupState: 'sending', reviewFollowupClaimedAt: now, reviewFollowupError: '' });
        claimed = true;
      });
      if (!claimed) continue;

      try {
        const template = store.whatsapp?.tplReview || 'Olá {cliente}! 😊 Já faz cerca de uma hora que seu pedido {pedido} saiu para entrega. Como foi sua experiência com a {loja}? Se puder, responda com uma nota de 1 a 5. Obrigado!';
        await send(slug, phone + '@s.whatsapp.net', orderText(template, order, store), account);
        await item.ref.update({ reviewFollowupState: 'sent', reviewFollowupDueAt: null, reviewFollowupSentAt: Date.now(), reviewFollowupClaimedAt: null, reviewFollowupRetryAt: null, reviewFollowupError: '' });
        logger.info({ slug, orderId: order.id }, 'Mensagem de avaliação pós-entrega enviada');
      } catch (err) {
        await item.ref.update({ reviewFollowupState: 'pending', reviewFollowupClaimedAt: null, reviewFollowupRetryAt: Date.now() + 5 * 60_000, reviewFollowupError: String(err.message || err).slice(0, 180) }).catch(() => {});
        logger.error({ err, slug, orderId: order.id }, 'Falha no envio da avaliação pós-entrega');
      }
    }
  } catch (err) {
    logger.error({ err }, 'Falha ao verificar avaliações pós-entrega pendentes');
  } finally {
    reviewFollowupsRunning = false;
  }
}

const courierSecret = process.env.COURIER_TOKEN_SECRET || process.env.FIREBASE_SERVICE_ACCOUNT;
const courierStore = slug => db.collection('stores').doc(slug);
const courierRecord = (slug, id) => courierStore(slug).collection('courierRegistry').doc(id);
const liveCourierPositions = new Map();
const courierPositionKey = (slug, id) => slug + ':' + id;
const courierPositionRetentionMs = 20 * 60_000;
setInterval(() => {
  for (const [key, point] of liveCourierPositions) if (Date.now() - point.updatedAt >= courierPositionRetentionMs) liveCourierPositions.delete(key);
}, 60_000).unref();
const tokenDigest = value => createHash('sha256').update(value).digest('hex');
function courierToken(slug, kind, id) {
  const value = id + '.' + randomBytes(32).toString('hex');
  const signature = createHmac('sha256', courierSecret).update(slug + ':' + kind + ':' + value).digest('hex');
  return value + '.' + signature;
}
function verifyCourierToken(slug, kind, token) {
  const parts = /^([a-zA-Z0-9-]{1,80})\.([0-9a-f]{64})\.([0-9a-f]{64})$/.exec(String(token || ''));
  if (!parts) return null;
  const expected = createHmac('sha256', courierSecret).update(slug + ':' + kind + ':' + parts[1] + '.' + parts[2]).digest();
  return timingSafeEqual(expected, Buffer.from(parts[3], 'hex')) ? parts[1] : null;
}
function courierError(status, message) {
  return Object.assign(new Error(message), { status });
}
function courierHandler(handler) {
  return async (req, res) => {
    res.set('Cache-Control', 'no-store');
    try { await handler(req, res); } catch (err) {
      if (!err.status) logger.error({ err, route:req.route?.path }, 'Falha na página de corridas');
      res.status(err.status || 500).json({ error:err.status ? err.message : 'Erro no serviço de corridas. Tente novamente.' });
    }
  };
}
function registeredRider(store, id) {
  return (Array.isArray(store?.motoboys) ? store.motoboys : []).find(item => item.id === id);
}

app.post('/api/stores/:slug/couriers/invite', authorize, courierHandler(async (req, res) => {
  const token = courierToken(req.slug, 'invite', 'invite');
  await courierRecord(req.slug, 'invite-' + tokenDigest(token)).create({ expiresAt:Date.now() + 24 * 60 * 60_000 });
  res.json({ token });
}));

app.post('/api/stores/:slug/couriers/register', courierHandler(async (req, res) => {
  const slug = slugOf(req.params.slug);
  const { invite } = req.body || {};
  if (!verifyCourierToken(slug, 'invite', invite)) throw courierError(403, 'Convite inválido. Solicite um novo à loja.');
  const name = String(req.body?.name || '').trim();
  const phone = phoneDigits(req.body?.phone);
  if (!name || name.length > 80 || !phone) throw courierError(400, 'Informe nome e WhatsApp com DDD.');
  const invitation = courierRecord(slug, 'invite-' + tokenDigest(invite));
  const storeRef = courierStore(slug);
  const newRiderId = 'rider-' + randomBytes(12).toString('hex');
  const result = await db.runTransaction(async tx => {
    const [inviteSnap, storeSnap] = await tx.getAll(invitation, storeRef);
    const store = storeSnap.data();
    if (!inviteSnap.exists || inviteSnap.get('expiresAt') <= Date.now() || !store) {
      throw courierError(403, 'Convite vencido ou usado. Solicite outro à loja.');
    }
    const riders = Array.isArray(store.motoboys) ? store.motoboys : [];
    const existing = riders.find(rider => phoneDigits(rider.phone) === phone);
    const rider = { id:existing?.id || newRiderId, name, phone };
    const registry = courierRecord(slug, rider.id);
    if (existing && (await tx.get(registry)).get('expiresAt') > Date.now()) {
      throw courierError(409, 'Este WhatsApp já tem acesso. Peça ao gestor para revogar o acesso antes de cadastrar outro aparelho.');
    }
    const token = courierToken(slug, 'session', rider.id);
    tx.update(storeRef, { motoboys:[...riders.filter(item => item.id !== rider.id), rider] });
    tx.set(registry, { sessionHash:tokenDigest(token), expiresAt:Date.now() + 90 * 24 * 60 * 60_000 });
    tx.delete(invitation);
    return { token };
  });
  res.json(result);
}));

async function courierAccess(req) {
  const slug = slugOf(req.params.slug);
  const token = req.headers.authorization?.match(/^Bearer\s+(.+)$/i)?.[1];
  const id = verifyCourierToken(slug, 'session', token);
  if (!id) throw courierError(401, 'Abra um convite válido da loja para entrar.');
  const sessionRef = courierRecord(slug, id);
  const storeRef = courierStore(slug);
  function validate(session, store) {
    const rider = registeredRider(store, id);
    if (!rider || session?.sessionHash !== tokenDigest(token) || session.expiresAt <= Date.now()) {
      throw courierError(401, 'Acesso encerrado. Peça outro convite à loja.');
    }
    return rider;
  }
  return { slug, id, sessionRef, storeRef, validate };
}

app.get('/api/stores/:slug/couriers/runs', courierHandler(async (req, res) => {
  const { id, sessionRef, storeRef, validate } = await courierAccess(req);
  const [session, snap] = await db.getAll(sessionRef, storeRef);
  const store = snap.data();
  const rider = validate(session.data(), store);
  const orders = await storeRef.collection('orders').where('motoboyId', '==', id).get();
  const runs = orders.docs.map(doc => ({ ...doc.data(), key:doc.id }))
    .filter(order => order.type === 'delivery' && (
      ['pronto', 'entrega'].includes(order.status) ||
      (order.status === 'concluido' && Date.now() - Number(order.courierCompletedAt || 0) <= 24 * 60 * 60_000)
    ))
    .sort((a, b) => Number(b.createdTimestamp || 0) - Number(a.createdTimestamp || 0))
    .map(order => ({
      key:order.key, id:order.id, status:order.status, customerName:order.customerName,
      customerPhone:order.status === 'entrega' ? order.customerPhone : '', address:order.address,
      ...(order.status === 'entrega' ? { deliveryPoint:order.deliveryPoint } : {}),
      payment:order.payment, total:order.total, changeFor:order.changeFor,
      items:(Array.isArray(order.items) ? order.items : []).filter(Boolean).map(({name, qty, optionsText, notes}) => ({name, qty, optionsText, notes}))
    }));
  res.json({ name:rider.name, storeName:store.name, storePoint:store.deliveryMapPin, storeAddress:store.address, runs });
}));

app.post('/api/stores/:slug/couriers/location', courierHandler(async (req, res) => {
  const { slug, id, sessionRef, storeRef, validate } = await courierAccess(req);
  const { lat, lng, accuracy, stop } = req.body || {};
  if (stop !== true && (![lat, lng, accuracy].every(Number.isFinite) || Math.abs(lat) > 90 || Math.abs(lng) > 180 ||
      (!lat && !lng) || accuracy <= 0 || accuracy > 1000)) throw courierError(400, 'Localização sem precisão suficiente.');
  const [session, store] = await db.getAll(sessionRef, storeRef);
  validate(session.data(), store.data());
  const key = courierPositionKey(slug, id);
  if (stop === true) liveCourierPositions.delete(key);
  else if (Date.now() - Number(liveCourierPositions.get(key)?.updatedAt || 0) >= 8000) {
    liveCourierPositions.set(key, { lat, lng, accuracy, updatedAt:Date.now() });
  }
  res.json({ ok:true });
}));

app.get('/api/stores/:slug/couriers/positions', authorize, courierHandler(async (req, res) => {
  const riders = Array.isArray(req.store.motoboys) ? req.store.motoboys : [];
  const positions = riders.map(rider => {
    const point = liveCourierPositions.get(courierPositionKey(req.slug, rider.id));
    const age = point ? Date.now() - point.updatedAt : Infinity;
    return { id:rider.id, name:rider.name, point:age < courierPositionRetentionMs ? point : null, live:age < 60_000 };
  });
  res.json({ positions });
}));

app.post('/api/stores/:slug/couriers/:riderId/revoke', authorize, courierHandler(async (req, res) => {
  const id = req.params.riderId;
  if (!/^[a-zA-Z0-9-]{1,80}$/.test(id) || !registeredRider(req.store, id)) throw courierError(404, 'Motoboy não encontrado.');
  await courierRecord(req.slug, id).delete();
  liveCourierPositions.delete(courierPositionKey(req.slug, id));
  res.json({ ok:true });
}));

app.post('/api/stores/:slug/couriers/runs/:orderId/:action', courierHandler(async (req, res) => {
  const { slug, id, sessionRef, storeRef, validate } = await courierAccess(req);
  const { orderId, action } = req.params;
  if (!/^[A-Za-z0-9_-]{1,150}$/.test(orderId) || !['depart', 'complete'].includes(action)) throw courierError(400, 'Ação inválida.');
  const orderRef = storeRef.collection('orders').doc(orderId);
  const departing = action === 'depart';
  const status = departing ? 'entrega' : 'concluido';
  const transition = await db.runTransaction(async tx => {
    const [session, storeSnap, orderSnap] = await tx.getAll(sessionRef, storeRef, orderRef);
    const store = storeSnap.data();
    validate(session.data(), store);
    const order = orderSnap.data();
    if (!order || order.type !== 'delivery' || order.motoboyId !== id) throw courierError(404, 'Corrida não encontrada.');
    if (order.status === status) return null;
    if (order.status !== (departing ? 'pronto' : 'entrega')) throw courierError(409, 'A corrida mudou de status. Atualize a lista.');
    const phone = phoneDigits(order.customerPhone);
    const tracking = { whatsappStatusNotification:status, whatsappStatusNotificationState:phone ? 'sending' : 'not_configured', whatsappStatusNotificationError:'' };
    const review = departing && !order.reviewFollowupState ? {
      reviewFollowupState:'pending', reviewFollowupDueAt:Date.now() + 60 * 60_000, reviewFollowupRetryAt:0, reviewFollowupError:''
    } : {};
    tx.update(orderRef, { status, ...tracking, ...review, ...(departing ? { courierDepartedAt:Date.now() } : { courierCompletedAt:Date.now() }) });
    return { store, order, phone };
  });
  if (!transition) return res.json({ status, notification:'unchanged' });
  const { store, order, phone } = transition;
  if (!phone) return res.json({ status, notification:'not_configured' });
  let notification = 'accepted', error = '';
  try {
    const line = await customerAccount(slug, phone, store.whatsapp?.defaultAccount);
    const template = departing
      ? store.whatsapp?.tplEntrega || 'Olá {cliente}! Seu pedido {pedido} saiu para entrega. 🛵'
      : store.whatsapp?.tplConcluido || 'Olá {cliente}! Seu pedido {pedido} foi concluído. 😊';
    const result = await send(slug, phone + '@s.whatsapp.net', orderText(template, order, store), line);
    if (result.deliveryConfirmed === true) notification = 'sent';
  } catch (err) {
    notification = 'failed';
    error = String(err.message || err).slice(0, 180);
    logger.warn({ err, slug, orderId }, 'Falha no aviso da corrida');
  }
  await db.runTransaction(async tx => {
    const fresh = await tx.get(orderRef);
    if (fresh.get('whatsappStatusNotification') === status && fresh.get('whatsappStatusNotificationState') === 'sending') {
      tx.update(orderRef, { whatsappStatusNotificationState:notification, whatsappStatusNotificationError:error });
    }
  });
  res.json({ status, notification });
}));

app.get('/health', (_req, res) => res.json({ ok: true }));
app.get('/api/stores/:slug/whatsapp/status', authorize, (req, res) => res.json(stateOf(req.slug, req.query.account)));
app.post('/api/stores/:slug/whatsapp/connect', authorize, async (req, res) => {
  const account = accountOf(req.query.account);
  try {
    const s = sessionFor(req.slug, account);
    if (s.state === 'logged_out') await disconnectLine(req.slug, account);
    await start(req.slug, account);
    res.json(stateOf(req.slug, account));
  } catch (err) {
    res.status(err.status || 500).json({ ...stateOf(req.slug, account), error:err.message });
  }
});
app.post('/api/stores/:slug/whatsapp/disconnect', authorize, async (req, res) => {
  const account = req.query.account;
  if (account !== 'primary' && account !== 'secondary') return res.status(400).json({ error:'Selecione a linha a desconectar.' });
  try {
    await disconnectLine(req.slug, account);
    res.json(stateOf(req.slug, account));
  } catch (err) {
    logger.error({ err, slug:req.slug, account }, 'Falha ao desconectar linha');
    res.status(500).json(stateOf(req.slug, account));
  }
});
async function sendFromPanel(req, res, customerNotice) {
  const phone = phoneDigits(req.body?.phone), text = String(req.body?.text || '').trim();
  if (!phone || !text || text.length > 4000) return res.status(400).json({ error: 'WhatsApp inválido ou mensagem acima de 4.000 caracteres.' });
  try {
    const account = customerNotice
      ? await customerAccount(req.slug, phone, req.store.whatsapp?.defaultAccount)
      : accountOf(req.body?.account);
    const result = await send(req.slug, phone + '@s.whatsapp.net', text, account);
    res.json({ ok: true, account, ...result });
  } catch (e) {
    logger.error({ err: e, slug: req.slug, phone }, 'Falha na rota /whatsapp/send');
    res.status(e.status || 502).json({ error: e.message });
  }
}
app.post('/api/stores/:slug/whatsapp/send', authorize, (req, res) => sendFromPanel(req, res, false));
app.post('/api/stores/:slug/whatsapp/customer-notice', authorize, (req, res) => sendFromPanel(req, res, true));
app.delete('/api/stores/:slug/orders/:orderId', authorize, async (req, res) => {
  const orderId = String(req.params.orderId || '');
  if (!/^[A-Za-z0-9_-]{1,150}$/.test(orderId)) return res.status(400).json({ error: 'Identificador de pedido inválido.' });
  try {
    const ref = db.collection('stores').doc(req.slug).collection('orders').doc(orderId);
    const snapshot = await ref.get();
    if (!snapshot.exists) return res.status(404).json({ error: 'Pedido não encontrado.' });
    await ref.delete();
    logger.info({ slug: req.slug, orderId, email: req.authUser.email }, 'Pedido apagado pelo usuário autorizado da loja');
    res.json({ ok: true, orderId });
  } catch (e) {
    logger.error({ err: e, slug: req.slug, orderId }, 'Falha ao apagar pedido');
    res.status(500).json({ error: 'Não foi possível apagar este pedido.' });
  }
});
// Checkout público: só envia para pedido existente e registra uma confirmação por pedido.
app.post('/api/stores/:slug/orders/:orderId/confirmation', async (req, res) => {
  let slug; try { slug = slugOf(req.params.slug); } catch (e) { return res.status(400).json({ error: e.message }); }
  const id = String(req.params.orderId || ''); if (!/^[A-Za-z0-9_-]{1,150}$/.test(id)) return res.status(400).json({ error: 'Pedido inválido.' });
  const ref = db.collection('stores').doc(slug).collection('orders').doc(id); let order; let duplicate = false;
  try { await db.runTransaction(async (tx) => { const snap = await tx.get(ref); if (!snap.exists) { const e = new Error('Pedido não encontrado.'); e.status = 404; throw e; } order = snap.data(); if (['sending','accepted','sent','sent_unconfirmed'].includes(order.whatsappConfirmationStatus)) { duplicate = true; return; } tx.update(ref, { whatsappConfirmationStatus: 'sending' }); }); }
  catch (e) { return res.status(e.status || 500).json({ error: e.message }); }
  if (duplicate) return res.json({ ok: true, duplicate: true });
  try {
    const store = (await db.collection('stores').doc(slug).get()).data(); const phone = phoneDigits(order.customerPhone); if (!phone) throw new Error('Pedido sem WhatsApp válido.');
    const account = await customerAccount(slug, phone, store.whatsapp?.defaultAccount);
    const result = await send(slug, phone + '@s.whatsapp.net', orderText(store.whatsapp?.tplConfirmacao, order, store), account);
    await ref.update({
      whatsappConfirmationStatus: 'accepted',
      whatsappConfirmationDeliveryConfirmed: result.deliveryConfirmed ?? null,
      whatsappConfirmationDeliveryStatus: result.deliveryStatus ?? null,
      whatsappConfirmationSentAt: admin.firestore.FieldValue.serverTimestamp()
    });
    res.json({ ok: true, ...result });
  } catch (e) {
    logger.error({ err: e, slug, orderId: id }, 'Falha na confirmação do pedido');
    await ref.update({ whatsappConfirmationStatus: 'failed', whatsappConfirmationError: String(e.message).slice(0,180) }).catch(() => {});
    res.status(e.status || 502).json({ error: e.message });
  }
});

const server = app.listen(PORT, '0.0.0.0', async () => {
  await fs.mkdir(AUTH_DIR, { recursive: true }); logger.info({ port: PORT }, 'WhatsApp bridge online');
  const entries = await fs.readdir(AUTH_DIR, { withFileTypes: true }).catch(() => []);
  for (const e of entries) if (e.isDirectory()) {
    if (e.name === '_secondary') {
      const stores = await fs.readdir(path.join(AUTH_DIR, '_secondary'), { withFileTypes: true }).catch(() => []);
      for (const storeDir of stores) if (storeDir.isDirectory() && /^[a-z0-9-]{1,60}$/.test(storeDir.name)) void start(storeDir.name, 'secondary').catch((err) => logger.error({ err, slug: storeDir.name, account: 'secondary' }, 'Falha ao restaurar segunda sessão'));
      continue;
    }
    if (!/^[a-z0-9-]{1,60}$/.test(e.name)) continue;
    void start(e.name, 'primary').catch((err) => logger.error({ err, slug: e.name, account: 'primary' }, 'Falha ao restaurar sessão'));
  }
  const reviewTimer = setInterval(() => void processReviewFollowups(), 30_000);
  reviewTimer.unref();
});
function shutdown() { server.close(); for (const s of sessions.values()) { clearTimeout(s.timer); s.socket?.end(undefined); } setTimeout(() => process.exit(0), 1000).unref(); }
process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
