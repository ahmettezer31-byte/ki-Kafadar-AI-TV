import express from "express";
import cors from "cors";

const app = express();
const PORT = process.env.PORT || 10000;
const APP_ORIGIN = process.env.APP_ORIGIN || "https://iki-kafadar-ai-tv.onrender.com";
const MODEL = "gemini-2.5-flash";

app.use(cors({ origin: APP_ORIGIN, methods: ["POST", "GET"], allowedHeaders: ["Content-Type"] }));
app.use(express.json({ limit: "32kb" }));

app.get("/healthz", (_req, res) => res.json({ ok: true, service: "iki-kafadar-gemini-api" }));

app.post("/api/generate", async (req, res) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return res.status(503).json({ error: "Gemini API anahtarı sunucuda henüz ayarlanmamış." });
  const prompt = typeof req.body?.prompt === "string" ? req.body.prompt.slice(0, 3000) : "";
  const history = Array.isArray(req.body?.history) ? req.body.history.filter(x => typeof x === "string").slice(-12).join("\n") : "";
  if (!prompt) return res.status(400).json({ error: "prompt gerekli." });

  const instruction = [
    "Türkiye Türkçesi kullan. İki kadın sunucu Derya ve Ece için doğal, canlı yayın diyaloğu üret.",
    "Ege şivesi kullanma. En fazla iki kısa cümle üret.",
    "Önceki cümleleri, esprileri, girişleri veya aynı fikri farklı kelimelerle tekrarlama.",
    "Her turda konuşmayı ilerleten yeni bir ayrıntı, soru, örnek veya konu getir.",
    "Önceki konuşmalar:\n" + history,
    "İstenen durum: " + prompt
  ].join("\n\n");

  try {
    const response = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + MODEL + ":generateContent", {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify({ contents: [{ parts: [{ text: instruction }] }], generationConfig: { temperature: 0.95, maxOutputTokens: 120 } })
    });
    const data = await response.json();
    if (!response.ok) return res.status(response.status).json({ error: data?.error?.message || "Gemini isteği başarısız." });
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p.text || "").join("").trim();
    if (!text) return res.status(502).json({ error: "Gemini boş yanıt verdi." });
    res.json({ text });
  } catch {
    res.status(502).json({ error: "Gemini servisine ulaşılamadı." });
  }
});

app.listen(PORT, "0.0.0.0", () => console.log("Gemini API listening on " + PORT));
