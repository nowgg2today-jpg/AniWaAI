process.chdir(__dirname);
process.on('uncaughtException', (e) => console.error('[Err]', e.message));
process.on('unhandledRejection', (e) => console.error('[Rej]', e?.message || e));

require('dotenv').config();
const fs = require('fs');
const path = require('path');
const http = require('http');
const { execFile } = require('child_process');
const express = require('express');
const { Server } = require('socket.io');
const pino = require('pino');
const QRCode = require('qrcode');
const yts = require('yt-search');
const { GoogleGenAI } = require('@google/genai');
const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys');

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

function getAiClient() {
  if (!config.geminiKey || config.geminiKey === 'your_gemini_api_key_here') return null;
  return new GoogleGenAI({ apiKey: config.geminiKey });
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
  const ai = getAiClient();
  if (!ai) {
    return `(Gemini API key not set yet — open the AniWa Web Dashboard to add your free Gemini API key!)`;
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

  const response = await ai.models.generateContent({
    model: 'gemini-2.5-flash',
    contents: prompt
  });

  const replyText = (response.text || '...').trim();
  history.push({ role: 'user', sender: senderName, text: userText });
  history.push({ role: 'model', sender: char.name, text: replyText });
  if (history.length > 20) history.splice(0, history.length - 20);
  return replyText;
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
    `*MUSIC & YOUTUBE MP3*`,
    `• *.play <song name>* — Search & send MP3`,
    `• *.ytmp3 <url or song>* — Download YouTube MP3`,
    `• *.song <song name>* — Alias for .play`,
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

async function startWhatsApp(pairingPhone = null) {
  if (sock) {
    try {
      sock.end(undefined);
    } catch (e) {}
    sock = null;
  }

  waStatus = 'connecting';
  currentQrDataUrl = null;
  io.emit('wa-status', { status: waStatus, user: null, qr: null });
  emitLog('Starting WhatsApp Multi-Device connection...');

  const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'auth_info_baileys'));
  const { version } = await fetchLatestBaileysVersion();

  sock = makeWASocket({
    version,
    logger: pino({ level: 'silent' }),
    auth: state,
    printQRInTerminal: false,
    keepAliveIntervalMs: 15000
  });

  const mySock = sock;
  sock.ev.on('creds.update', saveCreds);

  if (pairingPhone && !state.creds.registered) {
    setTimeout(async () => {
      try {
        const cleanPhone = pairingPhone.replace(/\D/g, '');
        const code = await mySock.requestPairingCode(cleanPhone);
        emitLog(`Pairing code generated for ${cleanPhone}: ${code}`);
        io.emit('pairing-code', code);
      } catch (err) {
        emitLog(`Pairing code error: ${err.message}`);
        io.emit('pairing-error', err.message);
      }
    }, 2000);
  }

  sock.ev.on('connection.update', async (update) => {
    if (sock !== mySock) return;
    const { connection, lastDisconnect, qr } = update;
    if (qr && !pairingPhone) {
      waStatus = 'qr';
      currentQrDataUrl = await QRCode.toDataURL(qr);
      io.emit('wa-status', { status: waStatus, user: null, qr: currentQrDataUrl });
      emitLog('QR Code ready — scan it in the Web Dashboard or WhatsApp Linked Devices.');
    }
    if (connection === 'close') {
      const code = lastDisconnect?.error?.output?.statusCode;
      const shouldReconnect = code !== DisconnectReason.loggedOut;
      waStatus = 'disconnected';
      connectedUser = null;
      io.emit('wa-status', { status: waStatus, user: null, qr: null });
      emitLog(`Connection closed (code ${code}). Reconnect: ${shouldReconnect}`);
      if (shouldReconnect) startWhatsApp();
    } else if (connection === 'open') {
      waStatus = 'connected';
      currentQrDataUrl = null;
      connectedUser = mySock.user;
      io.emit('wa-status', { status: waStatus, user: connectedUser, qr: null });
      emitLog(`Connected to WhatsApp as ${connectedUser?.id?.split(':')[0] || 'Bot'}!`);
    }
  });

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

    const isCmdOrMention = /^[./!@]/.test(text);
    if (msg.key.fromMe && !isCmdOrMention) return;

    const jid = msg.key.remoteJid;
    const isGroup = jid.endsWith('@g.us');
    const senderJid = msg.key.participant || jid;
    const senderName = msg.pushName || 'User';

    const chatState = getState(jid);
    const quotedId = m?.extendedTextMessage?.contextInfo?.stanzaId;

    const sendAsChar = async (char, content) => {
      const formatted = `*${char.name}* (${char.anime}):\n${content}`;
      const sent = await mySock.sendMessage(jid, { text: formatted }, { quoted: msg });
      if (sent?.key?.id) sentMsgCharacterMap.set(sent.key.id, char.id);
    };

    // Commands with ".", "/", or "!"
    if (text.startsWith('.') || text.startsWith('/') || text.startsWith('!')) {
      const [rawCmd, ...rest] = text.slice(1).split(/\s+/);
      const cmd = rawCmd.toLowerCase();
      const arg = rest.join(' ').trim();

      emitLog(`Command "${cmd}" from ${senderName} in ${isGroup ? 'Group' : 'DM'}`);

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
            ? chatState.groupChars.includes(c.id)
              ? ' [In Group]'
              : ''
            : chatState.dmCharId === c.id
            ? ' [Active]'
            : '';
          return `• *${c.name}* (\`${c.id}\`) — ${c.anime}${active}`;
        });
        await mySock.sendMessage(
          jid,
          { text: `*Anime AI Characters:*\n\n${lines.join('\n')}` },
          { quoted: msg }
        );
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
          await mySock.sendMessage(jid, { text: `Usage: *.play <song name or YouTube URL>*` }, { quoted: msg });
          return;
        }
        await mySock.sendMessage(jid, { text: `Searching & preparing MP3 for *"${arg}"*...` }, { quoted: msg });
        try {
          const { buffer, title, duration } = await downloadYouTubeMp3Buffer(arg);
          await mySock.sendMessage(
            jid,
            {
              audio: buffer,
              mimetype: 'audio/mpeg',
              fileName: `${title.replace(/[^a-z0-9 ]/gi, '')}.mp3`,
              ptt: false
            },
            { quoted: msg }
          );
          emitLog(`Sent MP3: ${title} (${duration})`);
        } catch (err) {
          emitLog(`YouTube MP3 error: ${err.message}`);
          await mySock.sendMessage(
            jid,
            { text: `Could not download MP3 right now: ${err.message}` },
            { quoted: msg }
          );
        }
        return;
      }

      if (isGroup && (cmd === 'admins' || cmd === 'listadmins')) {
        const meta = await mySock.groupMetadata(jid);
        const admins = meta.participants.filter((p) => p.admin);
        const mentions = admins.map((a) => a.id);
        const listText = admins.map((a, i) => `${i + 1}. @${a.id.split('@')[0]} (${a.admin})`).join('\n');
        await mySock.sendMessage(
          jid,
          { text: `*Group Admins — ${meta.subject}*\n\n${listText}`, mentions },
          { quoted: msg }
        );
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
          {
            text: `*Group Info*\n• Name: ${meta.subject}\n• Members: ${meta.participants.length}\n• Admins: ${adminsCount}\n• Chatbot Mode: ${chatState.chatbotOn ? 'ON' : 'OFF'}\n• Active Anime AIs: ${activeBots}`
          },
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

    // Group routing: @mention, reply to character, or .chatbot on auto-reply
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
      if (!targetChar && chatState.chatbotOn && !msg.key.fromMe) {
        const id =
          chatState.groupChars[Math.floor(Math.random() * chatState.groupChars.length)] ||
          characters[0]?.id;
        targetChar = characters.find((c) => c.id === id) || null;
      }
      if (targetChar) {
        const reply = await generateCharacterReply(targetChar, jid, senderName, cleanText);
        await sendAsChar(targetChar, reply);
      }
      return;
    }

    // 1-on-1 DM routing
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
    hasGeminiKey: Boolean(getAiClient()),
    characters,
    logs
  });
});

app.post('/api/config', (req, res) => {
  const { geminiKey } = req.body || {};
  config.geminiKey = (geminiKey || '').trim();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), 'utf8');
  emitLog(config.geminiKey ? 'Gemini API Key updated!' : 'Gemini API Key cleared.');
  res.json({ ok: true, hasGeminiKey: Boolean(getAiClient()) });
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
    if (waStatus !== 'connected') startWhatsApp(null);
  });
  socket.on('connect-pairing', (phone) => startWhatsApp(phone));
});

server.listen(PORT, () => {
  emitLog(`AniWa Full App running at http://localhost:${PORT}`);
  startWhatsApp().catch((e) => emitLog(`Startup error: ${e.message}`));
});
