// *dataset
const fs = require("fs");
const path = require("path");
const http = require("http");
const { execFile } = require("child_process");
const { promisify } = require("util");
const { EdgeTTS } = require("node-edge-tts");
const { Telegraf } = require("telegraf");
const express = require("express");
const { WebSocketServer } = require("ws");
require("dotenv").config();

const execFileAsync = promisify(execFile);

const BOT_TOKEN = process.env.BOT_TOKEN;
const GROUP_ID_RAW = process.env.GROUP_ID ? String(process.env.GROUP_ID).trim() : "";
const TTS_VOICE = process.env.TTS_VOICE || "en-US-AriaNeural";
const PORT = Number(process.env.PORT || 3000);
const STREAM_TITLE = process.env.STREAM_TITLE || "Live TTS";
const MAX_CHARS = 300;
const TMP_DIR = path.join(__dirname, "tmp");
const KNOWN_CHATS_FILE = path.join(__dirname, "known-chats.json");
const PUBLIC_DIR = path.join(__dirname, "public");

if (!BOT_TOKEN) {
    console.error("Missing BOT_TOKEN in .env");
    process.exit(1);
}

fs.mkdirSync(TMP_DIR, { recursive: true });

const streamClients = new Set();

function broadcastJson(payload) {
    const data = JSON.stringify(payload);
    for (const ws of streamClients) {
        if (ws.readyState === 1) ws.send(data);
    }
}

function broadcastSpeech(payload) {
    broadcastJson(payload);
}

function broadcastListeners() {
    // Drop dead sockets so the count stays accurate
    for (const ws of streamClients) {
        if (ws.readyState !== 1) streamClients.delete(ws);
    }
    broadcastJson({ type: "listeners", count: streamClients.size });
}

function startWebServer() {
    const app = express();
    app.use(express.static(PUBLIC_DIR));

    const server = http.createServer(app);
    const wss = new WebSocketServer({ server });

    wss.on("connection", (ws) => {
        streamClients.add(ws);
        ws.send(JSON.stringify({ type: "hello", title: STREAM_TITLE, listeners: streamClients.size }));
        broadcastListeners();
        console.log(`[web] listener joined — ${streamClients.size} live`);

        ws.on("close", () => {
            streamClients.delete(ws);
            broadcastListeners();
            console.log(`[web] listener left — ${streamClients.size} live`);
        });
    });

    server.listen(PORT, () => {
        console.log(`Web live page: http://localhost:${PORT}`);
    });

    return server;
}

function loadKnownChats() {
    try {
        const raw = fs.readFileSync(KNOWN_CHATS_FILE, "utf8");
        const data = JSON.parse(raw);
        return data && typeof data === "object" ? data : {};
    } catch {
        return {};
    }
}

function saveKnownChats(chats) {
    fs.writeFileSync(KNOWN_CHATS_FILE, JSON.stringify(chats, null, 2));
}

function rememberChat(chat, { announce = false } = {}) {
    if (!chat?.id) return;
    if (chat.type !== "group" && chat.type !== "supergroup" && chat.type !== "channel") return;

    const chats = loadKnownChats();
    const id = String(chat.id);
    const entry = {
        id,
        title: chat.title || "(untitled)",
        type: chat.type,
        username: chat.username ? `@${chat.username}` : null,
        link: chat.username ? `https://t.me/${chat.username}` : null,
        updatedAt: new Date().toISOString(),
    };
    const isNew = !chats[id];
    chats[id] = { ...chats[id], ...entry };
    saveKnownChats(chats);

    if (announce || isNew) {
        const how = entry.username || entry.id;
        console.log(`[chat] ${entry.title} | type=${entry.type} | id=${entry.id} | use GROUP_ID=${how}`);
    }
}

function printKnownChats() {
    const chats = loadKnownChats();
    const list = Object.values(chats).sort((a, b) => String(a.title).localeCompare(String(b.title)));
    console.log("---- Known groups/channels ----");
    if (!list.length) {
        console.log("(none yet — add the bot to a chat, or send a message there, then restart)");
        console.log("Telegram does not let bots fetch a full membership list automatically.");
    } else {
        for (const c of list) {
            const publicRef = c.username || "(private — use numeric id)";
            console.log(`- ${c.title}`);
            console.log(`    id: ${c.id}`);
            console.log(`    type: ${c.type}`);
            console.log(`    public: ${publicRef}`);
            if (c.link) console.log(`    link: ${c.link}`);
        }
    }
    console.log("--------------------------------");
}

/** Accepts -100… id, @username, or https://t.me/username */
function normalizeChatRef(value) {
    if (!value) return "";
    const trimmed = value.trim();

    const linkMatch = trimmed.match(/^(?:https?:\/\/)?(?:t\.me|telegram\.me)\/([A-Za-z0-9_]+)/i);
    if (linkMatch) return `@${linkMatch[1]}`;

    if (trimmed.startsWith("@")) return trimmed;
    if (/^-?\d+$/.test(trimmed)) return trimmed;
    if (/^[A-Za-z0-9_]+$/.test(trimmed)) return `@${trimmed}`;

    return trimmed;
}

let targetChatId = null; // resolved numeric id string, or null = any
let targetLabel = GROUP_ID_RAW || "(any)";

let fileCounter = 0;
const playQueue = [];
let draining = false;

function speakerName(from, chat) {
    if (from?.first_name) return from.first_name;
    if (from?.username) return from.username;
    if (chat?.title) return chat.title;
    return "Someone";
}

function nameFromMessage(msg, fallbackChat) {
    if (!msg) return speakerName(null, fallbackChat);
    if (msg.author_signature) return msg.author_signature;
    if (msg.from) return speakerName(msg.from, null);
    if (msg.sender_chat?.title) return msg.sender_chat.title;
    return speakerName(null, fallbackChat);
}

function formatSpeech(from, chat, text, replyToMessage) {
    let body = String(text || "").replace(/\s+/g, " ").trim();
    if (body.length > MAX_CHARS) body = `${body.slice(0, MAX_CHARS)}...`;

    const who = speakerName(from, chat);
    if (replyToMessage) {
        const replyTo = nameFromMessage(replyToMessage, chat);
        return `${who} replied to ${replyTo}, ${body}`;
    }
    return `${who}, ${body}`;
}

/** photo / sticker / gif (animation) / image document */
function detectMedia(msg) {
    if (!msg) return null;
    if (msg.photo?.length) return { kind: "image", caption: msg.caption || "" };
    if (msg.animation) return { kind: "gif", caption: msg.caption || "" };
    if (msg.sticker) {
        return {
            kind: "sticker",
            caption: "",
            emoji: msg.sticker.emoji || "",
        };
    }
    if (msg.document?.mime_type && String(msg.document.mime_type).startsWith("image/")) {
        return { kind: "image", caption: msg.caption || "" };
    }
    return null;
}

function formatMediaSpeech(from, chat, media, replyToMessage) {
    const who = speakerName(from, chat);
    const label =
        media.kind === "image" ? "an image" : media.kind === "gif" ? "a gif" : "a sticker";

    let caption = String(media.caption || "").replace(/\s+/g, " ").trim();
    if (caption.length > MAX_CHARS) caption = `${caption.slice(0, MAX_CHARS)}...`;

    let action = `sent ${label}`;
    if (media.kind === "sticker" && media.emoji) {
        action = `sent a sticker ${media.emoji}`;
    }
    if (caption) {
        action = `${action}, ${caption}`;
    }

    if (replyToMessage) {
        const replyTo = nameFromMessage(replyToMessage, chat);
        return `${who} replied to ${replyTo}, ${action}`;
    }
    return `${who} ${action}`;
}

function matchesTarget(chatId) {
    if (!targetChatId) return true;
    return String(chatId) === targetChatId;
}

function generateSpeech(text, outFile) {
    const tts = new EdgeTTS({
        voice: TTS_VOICE,
        lang: "en-US",
        outputFormat: "audio-24khz-48kbitrate-mono-mp3",
        rate: "+10%",
    });
    return tts.ttsPromise(text, outFile);
}

async function playMp3(filePath) {
    const abs = path.resolve(filePath).replace(/'/g, "''");
    const script = `
    Add-Type -AssemblyName presentationCore
    $player = New-Object System.Windows.Media.MediaPlayer
    $player.Open([Uri]::new('${abs}'))
    $player.Volume = 1
    $player.Play()
    $deadline = (Get-Date).AddSeconds(10)
    while (-not $player.NaturalDuration.HasTimeSpan) {
      if ((Get-Date) -gt $deadline) { throw 'Timed out waiting for audio duration' }
      Start-Sleep -Milliseconds 50
    }
    Start-Sleep -Seconds ($player.NaturalDuration.TimeSpan.TotalSeconds + 0.4)
    $player.Stop()
    $player.Close()
  `;
    await execFileAsync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script], {
        windowsHide: true,
    });
}

function enqueueSpeech(speechText) {
    fileCounter += 1;
    const id = fileCounter;
    const file = path.join(TMP_DIR, `msg-${id}.mp3`);

    console.log(`[queue] #${id} generating: ${speechText}`);

    const ready = generateSpeech(speechText, file).then(() => {
        console.log(`[ready] #${id}`);
        return file;
    });

    playQueue.push({ id, file, speechText, ready });
    drainPlayQueue();
}

async function drainPlayQueue() {
    if (draining) return;
    draining = true;

    while (playQueue.length > 0) {
        const job = playQueue.shift();
        try {
            await job.ready;
            console.log(`[play] #${job.id}: ${job.speechText}`);

            const audio = fs.readFileSync(job.file).toString("base64");
            broadcastSpeech({ type: "speech", id: job.id, text: job.speechText, audio });

            // If a browser is connected, it plays the audio. Otherwise play on this laptop.
            if (streamClients.size === 0) {
                await playMp3(job.file);
            }
        } catch (err) {
            console.error(`[error] #${job.id}:`, err.message || err);
        } finally {
            fs.promises.unlink(job.file).catch(() => { });
        }
    }

    draining = false;
}

function handleIncomingMessage(ctx, msg, from) {
    const chat = ctx.chat;
    if (!chat || !msg) return;

    const isGroup = chat.type === "group" || chat.type === "supergroup";
    const isChannel = chat.type === "channel";
    if (!isGroup && !isChannel) return;

    rememberChat(chat);
    if (from?.is_bot) return;

    const chatId = String(chat.id);
    if (!matchesTarget(chatId)) return;

    const media = detectMedia(msg);
    if (media) {
        enqueueSpeech(formatMediaSpeech(from, chat, media, msg.reply_to_message));
        return;
    }

    const text = msg.text;
    if (text && text.trim() && !text.startsWith("/")) {
        enqueueSpeech(formatSpeech(from, chat, text, msg.reply_to_message));
    }
}

const bot = new Telegraf(BOT_TOKEN);

bot.command("id", async (ctx) => {
    const chat = ctx.chat;
    if (!chat) return;
    rememberChat(chat);
    const lines = [
        `title: ${chat.title || chat.first_name || "(private)"}`,
        `type: ${chat.type}`,
        `id: ${chat.id}`,
        chat.username ? `username: @${chat.username}` : "username: (none — use the numeric id in GROUP_ID)",
    ];
    await ctx.reply(lines.join("\n"));
});

bot.command("chats", async (ctx) => {
    const chats = Object.values(loadKnownChats()).sort((a, b) =>
        String(a.title).localeCompare(String(b.title))
    );
    if (!chats.length) {
        await ctx.reply("No known chats yet. Add me to a group/channel and send a message, or use /id there.");
        return;
    }
    const lines = chats.map(
        (c) => `• ${c.title}\nid: ${c.id}\n${c.username || "(private — use id)"}`
    );
    await ctx.reply(lines.join("\n\n"));
});

bot.on("my_chat_member", (ctx) => {
    const chat = ctx.chat;
    const status = ctx.myChatMember?.new_chat_member?.status;
    if (!chat) return;
    if (status === "member" || status === "administrator" || status === "restricted") {
        rememberChat(chat, { announce: true });
    }
});

// Log every group/channel update so we can tell if Telegram is delivering messages
bot.on("message", (ctx, next) => {
    const chat = ctx.chat;
    if (!chat) return next();
    if (chat.type !== "group" && chat.type !== "supergroup" && chat.type !== "channel") return next();

    rememberChat(chat);
    const msg = ctx.message;
    const media = detectMedia(msg);
    const text = msg?.text || msg?.caption || "";
    const kind = media ? media.kind : "text";
    console.log(
        `[recv] chat=${chat.id} type=${chat.type} kind=${kind} from=${ctx.from?.username || ctx.from?.first_name || "?"} text=${JSON.stringify(String(text).slice(0, 80))}`
    );

    if (targetChatId && String(chat.id) !== targetChatId) {
        console.log(`[skip] not target group (want ${targetChatId})`);
    }

    return next();
});

bot.on("message", (ctx) => {
    if (ctx.message?.text?.startsWith("/")) return;
    handleIncomingMessage(ctx, ctx.message, ctx.from);
});

bot.on("channel_post", (ctx) => {
    const post = ctx.channelPost;
    if (post?.text?.startsWith("/")) return;
    const from = post?.author_signature ? { first_name: post.author_signature } : null;
    handleIncomingMessage(ctx, post, from);
});

bot.catch((err) => {
    console.error("Bot error:", err.message || err);
});

async function resolveTargetChat() {
    const ref = normalizeChatRef(GROUP_ID_RAW);
    if (!ref) {
        targetChatId = null;
        targetLabel = "(any)";
        return;
    }

    if (/^-?\d+$/.test(ref)) {
        targetChatId = ref;
        targetLabel = ref;
        return;
    }

    const chat = await bot.telegram.getChat(ref);
    targetChatId = String(chat.id);
    targetLabel = `${chat.title || ref} (${targetChatId}) via ${ref}`;
}

async function main() {
    console.log("Starting…");
    startWebServer();

    try {
        await resolveTargetChat();
    } catch (err) {
        console.error(
            `Could not resolve GROUP_ID "${GROUP_ID_RAW}". Add the bot to that chat/channel first.\n`,
            err.message || err
        );
        process.exit(1);
    }

    console.log(`Voice: ${TTS_VOICE}`);
    console.log(`Target: ${targetLabel}`);
    console.log(`Page title: ${STREAM_TITLE}`);
    printKnownChats();
    console.log("Connecting to Telegram (can take a few seconds)…");

    try {
        await bot.telegram.deleteWebhook({ drop_pending_updates: true });
    } catch (_) {
        // ignore — fine if there was no webhook
    }

    await bot.launch({
        allowedUpdates: ["message", "channel_post", "my_chat_member"],
        dropPendingUpdates: true,
    });

    console.log("Bot running. Listening for group/channel text...");
    console.log("Tip: in a private group, send /id to get the numeric GROUP_ID.");
    console.log("For channels: add the bot as an admin so it receives posts.");
    console.log("IMPORTANT for groups:");
    console.log("  BotFather -> /mybots -> your bot -> Bot Settings -> Group Privacy -> Turn off");
    console.log("  Then remove + re-add the bot to the group (or wait a bit) and restart npm start.");
    console.log("If you send a group message and see NO [recv] line here, privacy is still ON.");
}

main().catch((err) => {
    console.error("Failed to start bot:", err.message || err);
    process.exit(1);
});

process.once("SIGINT", () => bot.stop("SIGINT"));
process.once("SIGTERM", () => bot.stop("SIGTERM"));
