process.chdir(__dirname);
if (typeof globalThis.TextDecoder === 'function') {
  const NativeTextDecoder = globalThis.TextDecoder;
  let supportsFatal = true;
  try {
    new NativeTextDecoder('utf-8', { fatal: true });
  } catch (e) {
    supportsFatal = false;
  }
  if (!supportsFatal) {
    class PatchedTextDecoder extends NativeTextDecoder {
      constructor(label = 'utf-8', options) {
        if (options && 'fatal' in options) {
          const { fatal, ...rest } = options;
          super(label, rest);
        } else {
          super(label, options);
        }
      }
    }
    globalThis.TextDecoder = PatchedTextDecoder;
    try { require('util').TextDecoder = PatchedTextDecoder; } catch (e) {}
  }
}
if (!globalThis.crypto) {
  globalThis.crypto = require('crypto').webcrypto;
}
if (!globalThis.Blob) {
  globalThis.Blob = require('buffer').Blob;
}
if (!globalThis.File && globalThis.Blob) {
  globalThis.File = class File extends globalThis.Blob {
    constructor(parts, name, opts = {}) {
      super(parts, opts);
      this.name = name;
      this.lastModified = opts.lastModified || Date.now();
    }
  };
}
if (!Promise.withResolvers) {
  Promise.withResolvers = function () {
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  };
}
if (!Array.prototype.toSorted) {
  Array.prototype.toSorted = function (cmp) { return [...this].sort(cmp); };
}
if (!Array.prototype.toReversed) {
  Array.prototype.toReversed = function () { return [...this].reverse(); };
}
if (!Object.groupBy) {
  Object.groupBy = function (items, cb) {
    const out = Object.create(null);
    let i = 0;
    for (const item of items) {
      const key = cb(item, i++);
      (out[key] || (out[key] = [])).push(item);
    }
    return out;
  };
}
if (typeof AbortSignal !== 'undefined' && !AbortSignal.any) {
  AbortSignal.any = function (signals) {
    const ac = new AbortController();
    for (const s of signals) {
      if (s.aborted) { ac.abort(s.reason); return ac.signal; }
      s.addEventListener('abort', () => ac.abort(s.reason), { once: true });
    }
    return ac.signal;
  };
}

const fs = require('fs');
const path = require('path');
const BOOT_ERR_FILE = path.join(__dirname, 'boot_error.txt');
try { if (fs.existsSync(BOOT_ERR_FILE)) fs.unlinkSync(BOOT_ERR_FILE); } catch (e) {}

function recordBootError(tag, err) {
  const msg = `${tag}: ${err?.stack || err?.message || err}`;
  console.error(msg);
  try { emitLog(msg); } catch (e) {}
  try { fs.writeFileSync(BOOT_ERR_FILE, msg.slice(0, 600), 'utf8'); } catch (e) {}
}

process.on('uncaughtException', (e) => recordBootError('Err', e));
process.on('unhandledRejection', (e) => recordBootError('Rej', e));

require('dotenv').config();
const http = require('http');
const https = require('https');
const { execFile } = require('child_process');
const express = require('express');
const { Server } = require('socket.io');
const pino = require('pino');
const QRCode = require('qrcode');
const yts = require('yt-search');
let baileysMod = null;
async function getBaileys() {
  if (!baileysMod) {
    baileysMod = await import('baileys');
  }
  return baileysMod;
}

const PORT = process.env.PORT || 3000;
const CHARS_PATH = path.join(__dirname, 'characters.json');
const CONFIG_PATH = path.join(__dirname, 'config.json');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let config = { geminiKey: process.env.GEMINI_API_KEY || '' };
if (fs.existsSync(CONFIG_PATH)) {
  try {
    const saved = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    if (saved.geminiKey) config.geminiKey = saved.geminiKey;
  } catch (e) {}
}

let characters = JSON.parse(fs.readFileSync(CHARS_PATH, 'utf8'));
const chatStates = new Map();
const sentMsgCharacterMap = new Map();
const botSentMsgIds = new Set();
const botStartTime = Date.now();

let sock = null;
let waStatus = 'disconnected';
let currentQrDataUrl = null;
let connectedUser = null;
const logs = [];

function emitLog(msg) {
  const line = `[${new Date().toTimeString().slice(0, 8)}] ${msg}`;
  logs.push(line);
  if (logs.length > 80) logs.shift();
  console.log(line);
  io.emit('bot-log', line);
}

function hasValidGeminiKey() {
  return Boolean(config.geminiKey && config.geminiKey !== 'your_gemini_api_key_here');
}

function callGeminiRest(promptText) {
  return new Promise((resolve, reject) => {
    const payload = JSON.stringify({
      contents: [{ parts: [{ text: promptText }] }]
    });
    const req = https.request(
      {
        hostname: 'generativelanguage.googleapis.com',
        path: `/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${encodeURIComponent(config.geminiKey)}`,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload)
        },
        timeout: 25000
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => {
          try {
            const parsed = JSON.parse(data);
            const text = parsed?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) resolve(text.trim());
            else reject(new Error(parsed?.error?.message || 'Empty Gemini response'));
          } catch (e) {
            reject(e);
          }
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(); reject(new Error('Gemini request timed out')); });
    req.write(payload);
    req.end();
  });
}

function saveCharacters() {
  fs.writeFileSync(CHARS_PATH, JSON.stringify(characters, null, 2), 'utf8');
  io.emit('characters-updated', characters);
}

function getState(jid) {
  if (!chatStates.has(jid)) {
    chatStates.set(jid, {
      dmCharId: characters[0]?.id || 'gojo',
      groupChars: [],
      chatbotOn: false,
      histories: {}
    });
  }
  return chatStates.get(jid);
}

function findCharacter(query) {
  if (!query) return null;
  const q = query.trim().toLowerCase();
  return characters.find((c) => c.id.toLowerCase() === q || c.name.toLowerCase().includes(q));
}

async function generateCharacterReply(char, jid, senderName, userText) {
  if (!hasValidGeminiKey()) {
    return `(Gemini API key not set yet — paste your free Gemini API key in box 2 above!)`;
  }

  const state = getState(jid);
  if (!state.histories[char.id]) state.histories[char.id] = [];
  const history = state.histories[char.id];

  const recentContext = history
    .slice(-10)
    .map((m) => `${m.role === 'user' ? m.sender : char.name}: ${m.text}`)
    .join('\n');

  const prompt = [
    `System Persona: ${char.systemPrompt}`,
    `Context: You are chatting on WhatsApp. Keep your reply natural, in-character, and concise (1-4 sentences). Never break character.`,
    recentContext ? `Recent conversation:\n${recentContext}` : '',
    `${senderName}: ${userText}`,
    `${char.name}:`
  ]
    .filter(Boolean)
    .join('\n\n');

  try {
    const replyText = await callGeminiRest(prompt);
    history.push({ role: 'user', sender: senderName, text: userText });
    history.push({ role: 'model', sender: char.name, text: replyText });
    if (history.length > 20) history.splice(0, history.length - 20);
    return replyText;
  } catch (err) {
    emitLog(`Gemini error: ${err.message}`);
    return `(AI error: ${err.message.slice(0, 120)})`;
  }
}

function buildMainMenu(isGroup) {
  return [
    `╔══════════════════════╗`,
    `   *ANIWA AI WHATSAPP BOT*`,
    `╚══════════════════════╝`,
    ``,
    `*ANIME AI (Character.AI)*`,
    `• *.list* — All anime characters`,
    `• *.chatbot on [name]* — Auto-reply ON`,
    `• *.chatbot off* — Auto-reply OFF`,
    isGroup
      ? `• *.add <name>* — Add anime AI to group`
      : `• *.select <name>* — Switch DM character`,
    isGroup ? `• *.remove <name>* — Remove from group` : null,
    isGroup ? `• *@<name> <msg>* — Talk to a character` : `• Send any text to chat!`,
    `• *.create Name | Anime | Bio* — New character`,
    `• *.reset* — Clear AI memory`,
    ``,
    `*MUSIC & YOUTUBE*`,
    `• *.play <song name>* — Search YouTube / MP3`,
    ``,
    `*GROUP & ADMIN MENU*`,
    `• *.admins* — List & tag all group admins`,
    `• *.tagall [msg]* — Mention all members`,
    `• *.groupinfo* — Group stats & active bots`,
    `• *.kick @user* — Remove member (Admin)`,
    `• *.promote @user* — Make admin (Admin)`,
    `• *.demote @user* — Remove admin (Admin)`,
    `• *.ping* — Check bot speed & uptime`
  ]
    .filter(Boolean)
    .join('\n');
}

async function downloadYouTubeMp3Buffer(queryOrUrl) {
  const isUrl = /^https?:\/\//i.test(queryOrUrl.trim());
  let url = queryOrUrl.trim();
  let title = 'YouTube Audio';
  let duration = '';

  if (!isUrl) {
    const search = await yts(queryOrUrl);
    if (!search.videos || !search.videos.length) {
      throw new Error('No YouTube results found for that query.');
    }
    url = search.videos[0].url;
    title = search.videos[0].title || title;
    duration = search.videos[0].timestamp || '';
  }

  const outFile = path.join(__dirname, `tmp_${Date.now()}.mp3`);
  await new Promise((resolve, reject) => {
    execFile(
      'yt-dlp',
      ['-x', '--audio-format', 'mp3', '--no-playlist', '-o', outFile, url],
      { timeout: 60000 },
      (err, _stdout, stderr) => {
        if (err) reject(new Error(stderr || err.message));
        else resolve();
      }
    );
  });

  const buffer = fs.readFileSync(outFile);
  fs.unlinkSync(outFile);
  return { buffer, title, duration };
}

const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');

function clearAuthDir() {
  try {
    if (fs.existsSync(AUTH_DIR)) {
      fs.rmSync(AUTH_DIR, { recursive: true, force: true });
    }
  } catch (e) {}
}

let pairingTimeout = null;

async function startWhatsApp(pairingPhone = null, resetAuth = false) {
  if (pairingTimeout) {
    clearTimeout(pairingTimeout);
    pairingTimeout = null;
  }
  if (sock) {
    try { sock.end(undefined); } catch (e) {}
    sock = null;
  }

  let cleanPhone = pairingPhone ? String(pairingPhone).replace(/\D/g, '') : null;
  if (cleanPhone && cleanPhone.startsWith('00')) {
    cleanPhone = cleanPhone.slice(2);
  }
  if (pairingPhone && (!cleanPhone || cleanPhone.length < 10 || cleanPhone.startsWith('0'))) {
    const errMsg = 'Enter full number with country code, digits only (e.g. 2250575051717).';
    emitLog(`Pairing error: ${errMsg}`);
    io.emit('pairing-error', errMsg);
    return;
  }

  let mySock, state, saveCreds;
  try {
    if (resetAuth) {
      clearAuthDir();
    }

    waStatus = 'connecting';
    currentQrDataUrl = null;
    io.emit('wa-status', { status: waStatus, user: null, qr: null });
    emitLog(cleanPhone ? `Starting WhatsApp pairing for +${cleanPhone}...` : 'Starting WhatsApp Multi-Device connection...');

    const baileys = await getBaileys();
    const makeWASocket = baileys.default?.default || baileys.default || baileys.makeWASocket;
    const { useMultiFileAuthState, DisconnectReason, Browsers } = baileys;

    ({ state, saveCreds } = await useMultiFileAuthState(AUTH_DIR));
    emitLog('Opening WhatsApp WebSocket...');

    sock = makeWASocket({
      logger: pino({ level: 'silent' }),
      auth: state,
      browser: Browsers.ubuntu('Chrome'),
      connectTimeoutMs: 20000,
      keepAliveIntervalMs: 15000,
      markOnlineOnConnect: false
    });

    mySock = sock;
    const rawSend = mySock.sendMessage.bind(mySock);
    mySock.sendMessage = async (targetJid, content, options) => {
      const sent = await rawSend(targetJid, content, options);
      if (sent?.key?.id) {
        botSentMsgIds.add(sent.key.id);
        if (botSentMsgIds.size > 500) {
          const first = botSentMsgIds.values().next().value;
          botSentMsgIds.delete(first);
        }
      }
      return sent;
    };
    let pairingRequested = false;

    if (cleanPhone) {
      pairingTimeout = setTimeout(() => {
        if (!pairingRequested && sock === mySock) {
          const msg = 'Timed out waiting for WhatsApp socket. Check internet and tap Get Code again.';
          emitLog(msg);
          io.emit('pairing-error', msg);
        }
      }, 22000);
    }

    sock.ev.on('creds.update', saveCreds);

    sock.ev.on('connection.update', async (update) => {
      if (sock !== mySock) return;
      const { connection, lastDisconnect, qr } = update;

      if (qr) {
        if (pairingTimeout) {
          clearTimeout(pairingTimeout);
          pairingTimeout = null;
        }
        if (cleanPhone && !state.creds.registered && !pairingRequested) {
          pairingRequested = true;
          try {
            emitLog(`Requesting pairing code for +${cleanPhone}...`);
            const code = await mySock.requestPairingCode(cleanPhone);
            const formatted = code?.length === 8 ? `${code.slice(0, 4)}-${code.slice(4)}` : code;
            emitLog(`Pairing code ready for +${cleanPhone}: ${formatted}`);
            io.emit('pairing-code', formatted);
          } catch (err) {
            emitLog(`Pairing code error: ${err.message}`);
            io.emit('pairing-error', err.message);
          }
        } else if (!cleanPhone) {
          waStatus = 'qr';
          currentQrDataUrl = await QRCode.toDataURL(qr);
          io.emit('wa-status', { status: waStatus, user: null, qr: currentQrDataUrl });
          emitLog('QR Code ready.');
        }
      }

      if (connection === 'close') {
        if (pairingTimeout) {
          clearTimeout(pairingTimeout);
          pairingTimeout = null;
        }
        const code = lastDisconnect?.error?.output?.statusCode;
        const errText = lastDisconnect?.error?.message || '';
        const isFatalAuth = code === DisconnectReason.loggedOut || code === 401 || code === 405;
        if (isFatalAuth) {
          clearAuthDir();
        }
        const shouldReconnect = !isFatalAuth;
        waStatus = 'disconnected';
        connectedUser = null;
        io.emit('wa-status', { status: waStatus, user: null, qr: null });
        emitLog(`Connection closed (${code || 'unknown'}${errText ? ': ' + errText : ''}). Reconnect: ${shouldReconnect}`);
        if (shouldReconnect) {
          setTimeout(() => {
            if (sock === mySock || sock === null) {
              startWhatsApp(state.creds.registered ? null : cleanPhone, false).catch((e) => {
                emitLog(`Reconnect error: ${e.message}`);
              });
            }
          }, 2500);
        }
      } else if (connection === 'open') {
        if (pairingTimeout) {
          clearTimeout(pairingTimeout);
          pairingTimeout = null;
        }
        waStatus = 'connected';
        currentQrDataUrl = null;
        cleanPhone = null;
        connectedUser = mySock.user;
        io.emit('wa-status', { status: waStatus, user: connectedUser, qr: null });
        emitLog(`Connected to WhatsApp as ${connectedUser?.id?.split(':')[0] || 'Bot'}!`);
      }
    });
  } catch (err) {
    emitLog(`WhatsApp init error: ${err.message}`);
    io.emit('pairing-error', err.message);
    return;
  }

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    const msg = messages[0];
    if (!msg?.message) return;

    const ts = Number(msg.messageTimestamp?.low || msg.messageTimestamp || 0);
    const age = Date.now() / 1000 - ts;
    if (type !== 'notify' && !(msg.key.fromMe && age < 60)) return;

    const m =
      msg.message?.deviceSentMessage?.message ||
      msg.message?.ephemeralMessage?.message ||
      msg.message;
    const body =
      m?.conversation ||
      m?.extendedTextMessage?.text ||
      m?.imageMessage?.caption ||
      '';
    const text = body.trim();
    if (!text) return;

    if (msg.key.id && botSentMsgIds.has(msg.key.id)) return;

    const jid = msg.key.remoteJid;
    const isGroup = jid.endsWith('@g.us');
    const senderJid = msg.key.participant || jid;
    const senderName = msg.pushName || 'User';
    const chatState = getState(jid);

    const myPhone = mySock.user?.id?.split(':')[0]?.split('@')[0];
    const myLid = mySock.user?.lid?.split(':')[0]?.split('@')[0];
    const isSelfChat = !isGroup && (
      (myPhone && jid.startsWith(myPhone + '@')) ||
      (myLid && jid.startsWith(myLid + '@'))
    );
    const isCmdOrMention = /^[./!@]/.test(text);
    if (msg.key.fromMe && !isCmdOrMention && !isSelfChat && !chatState.chatbotOn) return;
    const quotedId = m?.extendedTextMessage?.contextInfo?.stanzaId;

    const sendAsChar = async (char, content) => {
      const formatted = `*${char.name}* (${char.anime}):\n${content}`;
      const sent = await mySock.sendMessage(jid, { text: formatted }, { quoted: msg });
      if (sent?.key?.id) sentMsgCharacterMap.set(sent.key.id, char.id);
    };

    if (text.startsWith('.') || text.startsWith('/') || text.startsWith('!')) {
      const [rawCmd, ...rest] = text.slice(1).split(/\s+/);
      const cmd = rawCmd.toLowerCase();
      const arg = rest.join(' ').trim();

      emitLog(`Command "${cmd}" from ${senderName}`);

      if (cmd === 'menu' || cmd === 'help' || cmd === 'start') {
        await mySock.sendMessage(jid, { text: buildMainMenu(isGroup) }, { quoted: msg });
        return;
      }

      if (cmd === 'ping' || cmd === 'alive') {
        const upSec = Math.floor((Date.now() - botStartTime) / 1000);
        await mySock.sendMessage(
          jid,
          { text: `*AniWa AI Bot is Online!*\nUptime: ${upSec}s\nCharacters: ${characters.length}` },
          { quoted: msg }
        );
        return;
      }

      if (cmd === 'list' || cmd === 'characters' || cmd === 'roster') {
        const lines = characters.map((c) => {
          const active = isGroup
            ? chatState.groupChars.includes(c.id) ? ' [In Group]' : ''
            : chatState.dmCharId === c.id ? ' [Active]' : '';
          return `• *${c.name}* (\`${c.id}\`) — ${c.anime}${active}`;
        });
        await mySock.sendMessage(jid, { text: `*Anime AI Characters:*\n\n${lines.join('\n')}` }, { quoted: msg });
        return;
      }

      if (cmd === 'chatbot') {
        const parts = arg.toLowerCase().split(/\s+/);
        if (parts[0] === 'off') {
          chatState.chatbotOn = false;
          await mySock.sendMessage(jid, { text: `Chatbot mode is now *OFF*.` }, { quoted: msg });
          return;
        }
        chatState.chatbotOn = true;
        const c =
          findCharacter(parts[1] || '') ||
          findCharacter(chatState.groupChars[0] || chatState.dmCharId) ||
          characters[0];
        if (isGroup && !chatState.groupChars.includes(c.id)) chatState.groupChars.push(c.id);
        else if (!isGroup) chatState.dmCharId = c.id;
        await sendAsChar(c, `Chatbot mode is *ON*! ${c.greeting}`);
        return;
      }

      if (cmd === 'add' || cmd === 'summon') {
        const char = findCharacter(arg);
        if (!char) {
          await mySock.sendMessage(jid, { text: `Character not found. Type *.list* to see all characters.` }, { quoted: msg });
          return;
        }
        if (isGroup && !chatState.groupChars.includes(char.id)) chatState.groupChars.push(char.id);
        else if (!isGroup) chatState.dmCharId = char.id;
        await sendAsChar(char, char.greeting);
        return;
      }

      if (cmd === 'remove' && isGroup) {
        const char = findCharacter(arg);
        if (!char) return;
        chatState.groupChars = chatState.groupChars.filter((id) => id !== char.id);
        await mySock.sendMessage(jid, { text: `Removed *${char.name}* from this group.` }, { quoted: msg });
        return;
      }

      if (cmd === 'select' || cmd === 'dm' || cmd === 'switch') {
        const char = findCharacter(arg);
        if (!char) {
          await mySock.sendMessage(jid, { text: `Character not found. Type *.list* to see all characters.` }, { quoted: msg });
          return;
        }
        if (isGroup) {
          if (!chatState.groupChars.includes(char.id)) chatState.groupChars.push(char.id);
        } else {
          chatState.dmCharId = char.id;
        }
        await sendAsChar(char, char.greeting);
        return;
      }

      if (cmd === 'create') {
        const parts = arg.split('|').map((s) => s.trim());
        if (parts.length < 3) {
          await mySock.sendMessage(jid, { text: `Format: *.create Name | Anime | Personality*` }, { quoted: msg });
          return;
        }
        const [name, anime, personality] = parts;
        const id = name.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 14) || `char${Date.now()}`;
        const newChar = {
          id,
          name,
          anime,
          role: 'Custom Character',
          greeting: `*${name} from ${anime} has entered the chat!*`,
          systemPrompt: `You are ${name} from ${anime}. ${personality} Stay 100% in character and keep WhatsApp replies concise.`
        };
        characters.push(newChar);
        saveCharacters();
        if (isGroup) chatState.groupChars.push(id);
        else chatState.dmCharId = id;
        await sendAsChar(newChar, newChar.greeting);
        return;
      }

      if (cmd === 'reset') {
        chatState.histories = {};
        await mySock.sendMessage(jid, { text: `AI conversation memory cleared.` }, { quoted: msg });
        return;
      }

      if (cmd === 'play' || cmd === 'ytmp3' || cmd === 'song') {
        if (!arg) {
          await mySock.sendMessage(jid, { text: `Usage: *.play <song name>*` }, { quoted: msg });
          return;
        }
        try {
          const { buffer, title } = await downloadYouTubeMp3Buffer(arg);
          await mySock.sendMessage(
            jid,
            { audio: buffer, mimetype: 'audio/mpeg', fileName: `${title.replace(/[^a-z0-9 ]/gi, '')}.mp3`, ptt: false },
            { quoted: msg }
          );
        } catch (err) {
          const search = await yts(arg).catch(() => null);
          const v = search?.videos?.[0];
          const fallback = v
            ? `*${v.title}* (${v.timestamp})\n${v.url}\n_(Direct MP3 download requires yt-dlp on a cloud/PC host.)_`
            : `Could not fetch "${arg}": ${err.message}`;
          await mySock.sendMessage(jid, { text: fallback }, { quoted: msg });
        }
        return;
      }

      if (isGroup && (cmd === 'admins' || cmd === 'listadmins')) {
        const meta = await mySock.groupMetadata(jid);
        const admins = meta.participants.filter((p) => p.admin);
        const mentions = admins.map((a) => a.id);
        const listText = admins.map((a, i) => `${i + 1}. @${a.id.split('@')[0]} (${a.admin})`).join('\n');
        await mySock.sendMessage(jid, { text: `*Group Admins — ${meta.subject}*\n\n${listText}`, mentions }, { quoted: msg });
        return;
      }

      if (isGroup && cmd === 'tagall') {
        const meta = await mySock.groupMetadata(jid);
        const mentions = meta.participants.map((p) => p.id);
        const header = arg ? `*${arg}*\n\n` : `*Attention Everyone:*\n\n`;
        const tags = mentions.map((id) => `@${id.split('@')[0]}`).join(' ');
        await mySock.sendMessage(jid, { text: header + tags, mentions }, { quoted: msg });
        return;
      }

      if (isGroup && cmd === 'groupinfo') {
        const meta = await mySock.groupMetadata(jid);
        const adminsCount = meta.participants.filter((p) => p.admin).length;
        const activeBots = chatState.groupChars.length ? chatState.groupChars.join(', ') : 'None yet (.add gojo)';
        await mySock.sendMessage(
          jid,
          { text: `*Group Info*\n• Name: ${meta.subject}\n• Members: ${meta.participants.length}\n• Admins: ${adminsCount}\n• Chatbot Mode: ${chatState.chatbotOn ? 'ON' : 'OFF'}\n• Active Anime AIs: ${activeBots}` },
          { quoted: msg }
        );
        return;
      }

      if (isGroup && (cmd === 'kick' || cmd === 'promote' || cmd === 'demote')) {
        const meta = await mySock.groupMetadata(jid);
        const senderIsAdmin = meta.participants.some((p) => p.id === senderJid && p.admin);
        if (!senderIsAdmin) {
          await mySock.sendMessage(jid, { text: `Only group admins can use *.${cmd}*.` }, { quoted: msg });
          return;
        }
        const mentioned = m?.extendedTextMessage?.contextInfo?.mentionedJid || [];
        if (!mentioned.length) {
          await mySock.sendMessage(jid, { text: `Tag a user: *.${cmd} @user*` }, { quoted: msg });
          return;
        }
        const actionMap = { kick: 'remove', promote: 'promote', demote: 'demote' };
        try {
          await mySock.groupParticipantsUpdate(jid, mentioned, actionMap[cmd]);
          await mySock.sendMessage(jid, { text: `Action *${cmd}* completed.`, mentions: mentioned }, { quoted: msg });
        } catch (err) {
          await mySock.sendMessage(jid, { text: `Failed (make sure bot is group admin): ${err.message}` }, { quoted: msg });
        }
        return;
      }

      const directChar = findCharacter(cmd);
      if (directChar && arg) {
        if (isGroup && !chatState.groupChars.includes(directChar.id)) chatState.groupChars.push(directChar.id);
        const reply = await generateCharacterReply(directChar, jid, senderName, arg);
        await sendAsChar(directChar, reply);
        return;
      }
    }

    if (isGroup) {
      let targetChar = null;
      let cleanText = text;
      const mentionMatch = text.match(/^@([a-zA-Z0-9_]+)\s+([\s\S]+)/);
      if (mentionMatch) {
        const found = findCharacter(mentionMatch[1]);
        if (found) {
          targetChar = found;
          cleanText = mentionMatch[2].trim();
          if (!chatState.groupChars.includes(found.id)) chatState.groupChars.push(found.id);
        }
      }
      if (!targetChar && quotedId && sentMsgCharacterMap.has(quotedId)) {
        const charId = sentMsgCharacterMap.get(quotedId);
        targetChar = characters.find((c) => c.id === charId) || null;
      }
      if (!targetChar && chatState.chatbotOn) {
        const id = chatState.groupChars[Math.floor(Math.random() * chatState.groupChars.length)] || characters[0]?.id;
        targetChar = characters.find((c) => c.id === id) || null;
      }
      if (targetChar) {
        const reply = await generateCharacterReply(targetChar, jid, senderName, cleanText);
        await sendAsChar(targetChar, reply);
      }
      return;
    }

    const dmChar = characters.find((c) => c.id === chatState.dmCharId) || characters[0];
    if (dmChar) {
      const reply = await generateCharacterReply(dmChar, jid, senderName, text);
      await sendAsChar(dmChar, reply);
    }
  });
}

app.get('/api/state', (req, res) => {
  res.json({
    status: waStatus,
    user: connectedUser,
    qr: currentQrDataUrl,
    hasGeminiKey: hasValidGeminiKey(),
    characters,
    logs
  });
});

app.post('/api/config', (req, res) => {
  const { geminiKey } = req.body || {};
  config.geminiKey = (geminiKey || '').trim();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  emitLog(config.geminiKey ? 'Gemini API Key updated!' : 'Gemini API Key cleared.');
  res.json({ ok: true, hasGeminiKey: hasValidGeminiKey() });
});

app.post('/api/characters', (req, res) => {
  const { name, anime, role, greeting, systemPrompt } = req.body || {};
  if (!name || !anime) return res.status(400).json({ error: 'Name and anime are required.' });
  const id = name.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 14) || `char${Date.now()}`;
  const newChar = {
    id,
    name,
    anime,
    role: role || 'Custom AI Character',
    greeting: greeting || `*${name} has joined the chat!*`,
    systemPrompt: systemPrompt || `You are ${name} from ${anime}. Stay 100% in character.`
  };
  characters.unshift(newChar);
  saveCharacters();
  emitLog(`Created character: ${name}`);
  res.json({ ok: true, character: newChar });
});

io.on('connection', (socket) => {
  socket.emit('wa-status', { status: waStatus, user: connectedUser, qr: currentQrDataUrl });
  socket.on('connect-qr', () => {
    if (waStatus !== 'connected') {
      startWhatsApp(null, true).catch((e) => emitLog(`QR error: ${e.message}`));
    }
  });
  socket.on('connect-pairing', (phone) => {
    if (waStatus !== 'connected') {
      startWhatsApp(phone, true).catch((e) => {
        emitLog(`Pairing error: ${e.message}`);
        io.emit('pairing-error', e.message);
      });
    }
  });
});

server.on('error', (e) => recordBootError('ServerErr', e));
server.listen(PORT, '127.0.0.1', () => {
  emitLog(`AniWa Full App running at http://127.0.0.1:${PORT}`);
  startWhatsApp().catch((e) => emitLog(`Startup error: ${e.message}`));
});
