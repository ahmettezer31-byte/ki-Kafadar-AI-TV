import express from "express";
import cors from "cors";
import { TikTokLiveConnection, WebcastEvent, ControlEvent, RoomIdRouteConfig, IsLiveRouteConfig } from "tiktok-live-connector";

// Ücretli Euler Stream Business fallback kullanma. Yalnızca TikTok kaynaklarını dene.
RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
IsLiveRouteConfig.skipFetchRoomIdFromEulerRoute = true;

const app = express();
const PORT = process.env.PORT || 10000;
const APP_ORIGIN = process.env.APP_ORIGIN || "https://iki-kafadar-ai-tv.onrender.com";
const TEXT_MODEL = "gemini-2.5-flash";
const TTS_MODEL = "gemini-2.5-flash-preview-tts";

app.use(cors({ origin: APP_ORIGIN, methods: ["POST", "GET"], allowedHeaders: ["Content-Type"] }));
app.use(express.json({ limit: "48kb" }));

let liveConnection = null;
let liveUsername = null;
let liveState = "disconnected";
let liveError = null;
const eventClients = new Set();

function pushLiveEvent(type, payload = {}) {
  const packet = JSON.stringify({ type, ...payload, at: Date.now() });
  for (const client of eventClients) {
    try { client.write(`data: ${packet}\n\n`); } catch {}
  }
}
function setLiveState(state, error = null) {
  liveState = state;
  liveError = error;
  pushLiveEvent("status", { state, username: liveUsername, error });
}

app.get("/healthz", (_req, res) => res.json({
  ok: true, service: "iki-kafadar-gemini-api",
  features: ["dialogue", "natural-tts", "tiktok-live-comments"],
  tiktok: { state: liveState, username: liveUsername, error: liveError }
}));

app.get("/api/tiktok/status", (_req, res) => res.json({
  state: liveState, username: liveUsername, error: liveError
}));

app.get("/api/tiktok/events", (req, res) => {
  res.set({
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache, no-transform",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no"
  });
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type: "status", state: liveState, username: liveUsername, error: liveError })}\n\n`);
  eventClients.add(res);
  const heartbeat = setInterval(() => { try { res.write(": keepalive\n\n"); } catch {} }, 20000);
  req.on("close", () => { clearInterval(heartbeat); eventClients.delete(res); });
});

app.post("/api/tiktok/connect", async (req, res) => {
  const raw = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const username = raw.replace(/^@/, "").replace(/^https?:\/\/(www\.)?tiktok\.com\/@?/i, "").replace(/\/.*$/, "").trim();
  if (!/^[a-zA-Z0-9._]{2,30}$/.test(username)) {
    return res.status(400).json({ error: "TikTok kullanıcı adını @ olmadan veya profil bağlantısı olarak gir." });
  }
  try {
    if (liveConnection) {
      try { await liveConnection.disconnect(); } catch {}
      liveConnection = null;
    }
    liveUsername = username;
    setLiveState("connecting");
    const connection = new TikTokLiveConnection(username);
    liveConnection = connection;
    connection.on(WebcastEvent.CHAT, data => {
      const comment = String(data?.content || "").trim();
      if (!comment) return;
      const user = data?.user || {};
      pushLiveEvent("comment", {
        source: "tiktok-live",
        username: String(user.displayId || user.nickname || "TikTok izleyicisi"),
        comment
      });
    });
    connection.on(ControlEvent.ERROR, error => {
      const message = String(error?.message || error || "TikTok bağlantı hatası");
      setLiveState("error", message);
    });
    connection.on(ControlEvent.DISCONNECTED, () => {
      if (liveConnection === connection) setLiveState("disconnected");
    });
    const state = await connection.connect();
    if (liveConnection !== connection) {
      try { await connection.disconnect(); } catch {}
      return res.status(409).json({ error: "Daha yeni bir bağlantı isteği geldi." });
    }
    setLiveState("connected");
    res.json({ ok: true, state: "connected", username, roomId: state?.roomId || null });
  } catch (error) {
    const message = String(error?.message || "TikTok LIVE bağlantısı kurulamadı.");
    setLiveState("error", message);
    res.status(502).json({ error: message });
  }
});

app.post("/api/tiktok/disconnect", async (_req, res) => {
  const old = liveConnection;
  liveConnection = null;
  try { if (old) await old.disconnect(); } catch {}
  setLiveState("disconnected");
  res.json({ ok: true, state: "disconnected" });
});

function toWav(pcm) {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0); header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8); header.write("fmt ", 12);
  header.writeUInt32LE(16, 16); header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22); header.writeUInt32LE(24000, 24);
  header.writeUInt32LE(48000, 28); header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34); header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

async function geminiRequest(model, body, apiKey) {
  const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify(body)
  });
  const data = await response.json();
  if (!response.ok) {
    const error = new Error(data?.error?.message || "Gemini isteği başarısız.");
    error.status = response.status;
    throw error;
  }
  return data;
}

app.post("/api/generate", async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "Gemini API anahtarı sunucuda ayarlanmamış." });
  const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.slice(0, 2500) : "";
  const speaker = req.body?.speaker === "Ece" ? "Ece" : "Derya";
  const otherSpeaker = speaker === "Derya" ? "Ece" : "Derya";
  const history = Array.isArray(req.body?.history)
    ? req.body.history.filter(x => typeof x === "string").slice(-24).map(x => x.slice(0, 500)).join("\n")
    : "";
  if (!prompt) return res.status(400).json({ error: "prompt gerekli." });
  const instruction = [
    "Sen Türkiye Türkçesinde doğal konuşan, deneyimli bir canlı yayın sunucususun.",
    "Şu anda konuşan kişi: " + speaker + ". Diğer sunucu: " + otherSpeaker + ".",
    "Sadece " + speaker + " konuşsun. En fazla 2 kısa, konuşma dilinde cümle üret.",
    "İnsan sohbeti gibi konuş; her tur yeni bir ayrıntı getir, tekrar etme.",
    "Standart Türkiye Türkçesi kullan; Ege şivesi kullanma. Derya sakin ve kendinden emin, Ece enerjik ve nüktedan.",
    "Önceki diyalog (tekrar etme):\n" + history,
    "Yeni konuşma bağlamı: " + prompt,
    "Yalnızca söylenecek cümleyi döndür."
  ].join("\n\n");
  try {
    const data = await geminiRequest(TEXT_MODEL, {
      contents: [{ parts: [{ text: instruction }] }],
      generationConfig: { temperature: 1.05, topP: 0.92, maxOutputTokens: 150 }
    }, apiKey);
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
    if (!text) return res.status(502).json({ error: "Gemini boş yanıt verdi." });
    res.json({ text });
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || "Gemini konuşma servisine ulaşılamadı." });
  }
});

app.post("/api/speak", async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "Gemini API anahtarı sunucuda ayarlanmamış." });
  const text = typeof req.body?.text === "string" ? req.body.text.trim().slice(0, 1200) : "";
  const voice = req.body?.voice === "Aoede" ? "Aoede" : "Kore";
  const speaker = req.body?.speaker === "Ece" ? "Ece" : "Derya";
  if (!text) return res.status(400).json({ error: "Seslendirilecek metin gerekli." });
  try {
    const data = await geminiRequest(TTS_MODEL, {
      contents: [{ parts: [{ text: "Read the following Turkish text verbatim. Speak in natural, warm, expressive standard Istanbul Turkish, like a real professional female live presenter. Use conversational rhythm, subtle emotion, clear pronunciation and natural pauses. Do not translate, paraphrase, add words or announce the speaker.\n\n" + text }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { languageCode: "tr-TR", voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } }
      }
    }, apiKey);
    const part = data?.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data);
    if (!part?.inlineData?.data) return res.status(502).json({ error: "Gemini ses üretmedi. TTS modeli veya API erişimini kontrol edin." });
    const audio = Buffer.from(part.inlineData.data, "base64");
    const wav = part.inlineData.mimeType?.includes("wav") || audio.subarray(0, 4).toString() === "RIFF" ? audio : toWav(audio);
    res.set({ "Content-Type": "audio/wav", "Content-Length": String(wav.length), "Cache-Control": "no-store", "X-Voice": voice, "X-Speaker": speaker });
    res.send(wav);
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || "Gemini ses servisine ulaşılamadı." });
  }
});

app.listen(PORT, "0.0.0.0", () => console.log("Gemini API listening on " + PORT));
