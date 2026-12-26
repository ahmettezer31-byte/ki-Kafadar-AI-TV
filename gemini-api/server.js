import express from "express";
import cors from "cors";
import { TikTokLiveConnection, WebcastEvent, ControlEvent, RoomIdRouteConfig, IsLiveRouteConfig } from "tiktok-live-connector";

RoomIdRouteConfig.skipFetchRoomIdFromEulerRoute = true;
IsLiveRouteConfig.skipFetchRoomIdFromEulerRoute = true;

const app = express();
const PORT = process.env.PORT || 10000;
const APP_ORIGIN = process.env.APP_ORIGIN || "https://eda-ile-ece-ai-tv.onrender.com";
const TEXT_MODEL = "gemini-2.5-flash";
const TTS_MODEL = "gemini-2.5-flash-preview-tts";

app.use(cors({ origin: (origin, callback) => { const allowed = new Set([APP_ORIGIN, "https://radyo-arena.onrender.com", "https://eda-ile-ece-ai-tv.onrender.com"]); callback(null, !origin || allowed.has(origin)); }, methods: ["POST", "GET"], allowedHeaders: ["Content-Type"] }));
app.use(express.json({ limit: "100kb" }));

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
  liveState = state; liveError = error;
  pushLiveEvent("status", { state, username: liveUsername, error });
}

app.get("/healthz", (_req, res) => res.json({
  ok: true, service: "eda-ile-ece-ai-tv-api",
  features: ["dialogue", "natural-tts", "tiktok-live-comments"],
  tiktok: { state: liveState, username: liveUsername, error: liveError }
}));
app.get("/api/tiktok/status", (_req, res) => res.json({ state: liveState, username: liveUsername, error: liveError }));
app.get("/api/tiktok/events", (req, res) => {
  res.set({ "Content-Type":"text/event-stream", "Cache-Control":"no-cache, no-transform", "Connection":"keep-alive", "X-Accel-Buffering":"no" });
  res.flushHeaders?.();
  res.write(`data: ${JSON.stringify({ type:"status", state:liveState, username:liveUsername, error:liveError })}\n\n`);
  eventClients.add(res);
  const heartbeat = setInterval(() => { try { res.write(": keepalive\n\n"); } catch {} }, 20000);
  req.on("close", () => { clearInterval(heartbeat); eventClients.delete(res); });
});
app.post("/api/tiktok/connect", async (req, res) => {
  const raw = typeof req.body?.username === "string" ? req.body.username.trim() : "";
  const username = raw.replace(/^@/, "").replace(/^https?:\/\/(www\.)?tiktok\.com\/@?/i, "").split("/")[0].trim();
  if (!/^[a-zA-Z0-9._]{2,30}$/.test(username)) return res.status(400).json({ error:"TikTok kullanıcı adını @ olmadan veya profil bağlantısı olarak gir." });
  try {
    if (liveConnection) { try { await liveConnection.disconnect(); } catch {} liveConnection = null; }
    liveUsername = username; setLiveState("connecting");
    const connection = new TikTokLiveConnection(username); liveConnection = connection;
    connection.on(WebcastEvent.CHAT, data => {
      const comment = String(data?.content || "").trim(); if (!comment) return;
      const user = data?.user || {};
      pushLiveEvent("comment", { source:"tiktok-live", username:String(user.displayId || user.nickname || "TikTok izleyicisi"), comment });
    });
    connection.on(ControlEvent.ERROR, error => setLiveState("error", String(error?.message || error || "TikTok bağlantı hatası")));
    connection.on(ControlEvent.DISCONNECTED, () => { if (liveConnection === connection) setLiveState("disconnected"); });
    const state = await connection.connect();
    if (liveConnection !== connection) { try { await connection.disconnect(); } catch {} return res.status(409).json({ error:"Daha yeni bir bağlantı isteği geldi." }); }
    setLiveState("connected"); res.json({ ok:true, state:"connected", username, roomId:state?.roomId || null });
  } catch (error) { const message=String(error?.message || "TikTok LIVE bağlantısı kurulamadı."); setLiveState("error",message); res.status(502).json({ error:message }); }
});
app.post("/api/tiktok/disconnect", async (_req, res) => {
  const old=liveConnection; liveConnection=null; try { if(old) await old.disconnect(); } catch {}
  setLiveState("disconnected"); res.json({ ok:true, state:"disconnected" });
});
function toWav(pcm) {
  const header=Buffer.alloc(44); header.write("RIFF",0); header.writeUInt32LE(36+pcm.length,4); header.write("WAVE",8); header.write("fmt ",12);
  header.writeUInt32LE(16,16); header.writeUInt16LE(1,20); header.writeUInt16LE(1,22); header.writeUInt32LE(24000,24);
  header.writeUInt32LE(48000,28); header.writeUInt16LE(2,32); header.writeUInt16LE(16,34); header.write("data",36); header.writeUInt32LE(pcm.length,40); return Buffer.concat([header,pcm]);
}
async function geminiRequest(model, body, apiKey) {
  const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/"+model+":generateContent",{method:"POST",headers:{"Content-Type":"application/json","x-goog-api-key":apiKey},body:JSON.stringify(body)});
  const data=await response.json(); if(!response.ok){const error=new Error(data?.error?.message || "Gemini isteği başarısız.");error.status=response.status;throw error;} return data;
}

app.post("/api/quiz/questions", async (req,res) => {
  const apiKey=process.env.GEMINI_API_KEY;
  if(!apiKey)return res.status(503).json({error:"Gemini API anahtarı sunucuda ayarlanmamış."});
  const previous=Array.isArray(req.body?.previousQuestions)?req.body.previousQuestions.slice(-120).map(x=>String(x||"").replace(/[<>]/g,"").replace(/\s+/g," ").trim().slice(0,280)).filter(Boolean):[];
  const schema='{"questions":[{"question":"...","options":{"A":"...","B":"...","C":"...","D":"..."},"answer":"A","explanation":"..."}]}';
  const prompt="Eda ile Ece'nin Türkiye Türkçesinde sunduğu genel kültür canlı bilgi yarışması için TAM 10 yeni soru üret. Türkiye tarihi, dünya tarihi, coğrafya, bilim, doğa, sanat, edebiyat, spor, kültür ve gündelik genel kültür konularını dengeli dağıt. Sorular kısa, her yaştan izleyiciye uygun, açık ve tek tartışmasız doğru cevaba sahip olsun. Güncel ve hızla değişen bilgi sorma. Önceki sorularla aynı bilgiyi farklı kelimelerle de sorma. Her soru için A/B/C/D seçenekleri oluştur, yalnızca bir seçenek doğru olsun. Cevap harfi answer alanında bulunsun. Açıklama kısa ve doğrulanabilir olsun. Sadece geçerli JSON döndür, Markdown veya ek metin yazma. Şema: "+schema+"\nTEKRAR ETMEN YASAK OLAN ÖNCEKİ SORULAR:\n"+JSON.stringify(previous);
  try{
    const data=await geminiRequest(TEXT_MODEL,{contents:[{parts:[{text:prompt}]}],generationConfig:{temperature:0.72,topP:0.9,maxOutputTokens:3500,responseMimeType:"application/json"}},apiKey);
    const raw=(data?.candidates?.[0]?.content?.parts||[]).map(p=>p.text||"").join("\n").replace(/^\x60\x60\x60(?:json)?\s*/i,"").replace(/\s*\x60\x60\x60$/i,"").trim();
    const parsed=JSON.parse(raw),items=Array.isArray(parsed.questions)?parsed.questions:[];
    const norm=s=>String(s||"").toLocaleLowerCase("tr-TR").normalize("NFKD").replace(/[\u0300-\u036f]/g,"").replace(/[^a-z0-9ğüşöçıİĞÜŞÖÇ]+/gi," ").trim();
    const seen=new Set(previous.map(norm)),questions=[];
    for(const item of items){
      const question=String(item.question||"").replace(/\s+/g," ").trim().slice(0,300),options=item.options||{},answer=String(item.answer||"").trim().toUpperCase(),key=norm(question);
      if(!question||seen.has(key)||!["A","B","C","D"].includes(answer)||!["A","B","C","D"].every(k=>typeof options[k]==="string"&&options[k].trim()))continue;
      seen.add(key);questions.push({question,options:Object.fromEntries(["A","B","C","D"].map(k=>[k,String(options[k]).trim().slice(0,180)])),answer,explanation:String(item.explanation||"").trim().slice(0,300)});
      if(questions.length===10)break;
    }
    if(questions.length!==10)return res.status(502).json({error:"Gemini 10 benzersiz ve geçerli soru üretemedi. Yeniden dene."});
    res.set("Cache-Control","no-store");res.json({questions});
  }catch(error){res.status(error.status||502).json({error:error.message||"Quiz soru üretimi başarısız."});}
});

app.post("/api/generate", async (req,res) => {
  const apiKey=process.env.GEMINI_API_KEY; if(!apiKey)return res.status(503).json({error:"Gemini API anahtarı sunucuda ayarlanmamış."});
  const prompt=typeof req.body?.prompt==="string"?req.body.prompt.slice(0,2500):"";
  const speaker=req.body?.speaker==="Ece"?"Ece":"Eda"; const otherSpeaker=speaker==="Eda"?"Ece":"Eda";
  const history=Array.isArray(req.body?.history)?req.body.history.filter(x=>typeof x==="string").slice(-24).map(x=>x.slice(0,500)).join("\n"):"";
  if(!prompt)return res.status(400).json({error:"prompt gerekli."});
  const instruction=[
    "Sen Türkiye Türkçesinde doğal konuşan, deneyimli bir canlı TV sunucususun.",
    "Şu anda konuşan kişi: "+speaker+". Diğer sunucu: "+otherSpeaker+".",
    "Sadece "+speaker+" konuşsun. En fazla iki kısa, konuşma dilinde cümle üret.",
    "İnsan sohbeti gibi konuş; her tur yeni bir ayrıntı getir, önceki sözleri ve kalıpları tekrar etme.",
    "Standart Türkiye Türkçesi kullan; bölgesel şive taklidi yapma. Eda ana sunucu, Ece enerjik ve nüktedan yardımcı sunucudur.",
    "Önceki diyalog (tekrar etme):\n"+history,
    "Yeni konuşma bağlamı: "+prompt,
    "Yalnızca söylenecek cümleyi döndür."
  ].join("\n\n");
  try {
    const data=await geminiRequest(TEXT_MODEL,{contents:[{parts:[{text:instruction}]}],generationConfig:{temperature:1.05,topP:0.92,maxOutputTokens:150}},apiKey);
    const text=data?.candidates?.[0]?.content?.parts?.map(p=>p.text||"").join("").trim();
    if(!text)return res.status(502).json({error:"Gemini boş yanıt verdi."}); res.json({text});
  } catch(error){res.status(error.status||502).json({error:error.message||"Gemini konuşma servisine ulaşılamadı."});}
});
app.post("/api/speak", async (req,res) => {
  const apiKey=process.env.GEMINI_API_KEY; if(!apiKey)return res.status(503).json({error:"Gemini API anahtarı sunucuda ayarlanmamış."});
  const text=typeof req.body?.text==="string"?req.body.text.trim().slice(0,1200):"";
  const speaker=req.body?.speaker==="Ece"?"Ece":"Eda"; const voice=speaker==="Ece"?"Aoede":"Kore";
  if(!text)return res.status(400).json({error:"Seslendirilecek metin gerekli."});
  try {
    const data=await geminiRequest(TTS_MODEL,{contents:[{parts:[{text:"Read the following Turkish text verbatim. Speak in natural, warm, expressive standard Istanbul Turkish, like a professional female live TV presenter. Use conversational rhythm, subtle emotion, clear pronunciation and natural pauses. Do not translate, paraphrase, add words or announce the speaker.\n\n"+text}]}],generationConfig:{responseModalities:["AUDIO"],speechConfig:{languageCode:"tr-TR",voiceConfig:{prebuiltVoiceConfig:{voiceName:voice}}}}},apiKey);
    const part=data?.candidates?.[0]?.content?.parts?.find(p=>p.inlineData?.data);
    if(!part?.inlineData?.data)return res.status(502).json({error:"Gemini ses üretmedi. TTS model erişimini kontrol edin."});
    const audio=Buffer.from(part.inlineData.data,"base64"); const wav=part.inlineData.mimeType?.includes("wav")||audio.subarray(0,4).toString()==="RIFF"?audio:toWav(audio);
    res.set({"Content-Type":"audio/wav","Content-Length":String(wav.length),"Cache-Control":"no-store","X-Voice":voice,"X-Speaker":speaker});res.send(wav);
  } catch(error){res.status(error.status||502).json({error:error.message||"Gemini ses servisine ulaşılamadı."});}
});
app.listen(PORT,"0.0.0.0",()=>console.log("Eda ile Ece AI TV API listening on "+PORT));
