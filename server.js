// ═══════════════════════════════════════════════════════════════════════════
// EDEN ACADÉMIE — Backend Node.js v2.0
// POST /api/diagnostic-report  ← Bilan 360° + Q&A Conseiller
// POST /api/portrait-report    ← Portrait Eaux·Os·Chair
// POST /api/send-alert         ← Alertes crise/vigilance (email)
// GET  /api/health             ← Vérification statut
//
// Variables d'environnement requises (.env) :
//   ANTHROPIC_API_KEY=sk-ant-...
//   ALERT_EMAIL=zadi.zozoro@gmail.com   ← Email pour recevoir les alertes
//   RESEND_API_KEY=re_...               ← Optionnel — si Resend configuré
//   ALLOWED_ORIGIN=https://votre-domaine.netlify.app
//   PORT=3001 (optionnel, défaut 3001)
//
// EMAIL ALERTES : Deux modes disponibles :
//   Mode 1 — Resend (recommandé) : RESEND_API_KEY dans .env
//   Mode 2 — Simulation console : si pas de clé Resend, log dans la console
//   Dans les deux cas, l'alerte est enregistrée avec timestamp
// ═══════════════════════════════════════════════════════════════════════════

require("dotenv").config();
const express = require("express");
const cors = require("cors");
const rateLimit = require("express-rate-limit");
const Anthropic = require("@anthropic-ai/sdk");
const https = require("https");

const app = express();
const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });

// ─── MIDDLEWARE ───────────────────────────────────────────────────────────

app.use(express.json({ limit: "50kb" }));

// CORS — autoriser uniquement votre domaine en production
app.use(cors({
  origin: process.env.ALLOWED_ORIGIN || "*",
  methods: ["POST", "OPTIONS"],
  allowedHeaders: ["Content-Type"],
}));

// Rate limiting global : 100 requêtes/heure par IP
const globalLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 100,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Trop de requêtes. Réessayez dans une heure." },
});
app.use(globalLimiter);

// Rate limiting strict pour les endpoints IA : 10 requêtes/heure par IP
const aiLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: "Limite de génération atteinte. Réessayez dans une heure." },
});

// ─── VALIDATION ───────────────────────────────────────────────────────────

function validatePrompt(prompt) {
  if (!prompt || typeof prompt !== "string") return false;
  if (prompt.length < 100) return false;
  if (prompt.length > 30000) return false;
  return true;
}

function sanitizePrompt(prompt) {
  // Supprimer les tentatives d'injection de rôle ou d'instruction
  return prompt
    .replace(/ignore (all |previous |the )?instructions?/gi, "")
    .replace(/system prompt/gi, "")
    .replace(/\[INST\]/gi, "")
    .replace(/<<SYS>>/gi, "")
    .trim();
}

// ─── ENDPOINT 1 — BILAN 360° ─────────────────────────────────────────────

app.post("/api/diagnostic-report", aiLimiter, async (req, res) => {
  const { prompt, systemPrompt, history } = req.body;

  if (!validatePrompt(prompt)) {
    return res.status(400).json({ error: "Requête invalide." });
  }

  const cleanPrompt = sanitizePrompt(prompt);
  const cleanSystem = systemPrompt ? sanitizePrompt(systemPrompt) : null;

  try {
    // Mode Q&A (avec historique) vs Mode génération de rapport
    const isQA = history && Array.isArray(history) && history.length > 0;

    const requestBody = {
      model: "claude-sonnet-4-6",
      max_tokens: isQA ? 1000 : 3000,
      messages: isQA
        ? [...history.slice(-10).map(m => ({ role: m.role, content: m.content })), { role: "user", content: cleanPrompt }]
        : [{ role: "user", content: cleanPrompt }],
    };

    if (cleanSystem) {
      requestBody.system = cleanSystem;
    }

    const response = await client.messages.create(requestBody);
    const text = response.content?.find(b => b.type === "text")?.text || "";

    return res.json({ text });

  } catch (err) {
    console.error("[diagnostic-report] Erreur Anthropic:", err.message);

    if (err.status === 429) {
      return res.status(429).json({ error: "Limite API atteinte. Réessayez dans quelques minutes." });
    }
    if (err.status === 401) {
      return res.status(500).json({ error: "Clé API invalide. Contactez l'administrateur." });
    }

    return res.status(500).json({ error: "Erreur de génération. Veuillez réessayer." });
  }
});

// ─── ENDPOINT 2 — PORTRAIT EAUX·OS·CHAIR ─────────────────────────────────

app.post("/api/portrait-report", aiLimiter, async (req, res) => {
  const { prompt } = req.body;

  if (!validatePrompt(prompt)) {
    return res.status(400).json({ error: "Requête invalide." });
  }

  const cleanPrompt = sanitizePrompt(prompt);

  try {
    const response = await client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 2500,
      messages: [{ role: "user", content: cleanPrompt }],
    });

    const text = response.content?.find(b => b.type === "text")?.text || "";
    return res.json({ text });

  } catch (err) {
    console.error("[portrait-report] Erreur Anthropic:", err.message);

    if (err.status === 429) {
      return res.status(429).json({ error: "Limite API atteinte. Réessayez dans quelques minutes." });
    }

    return res.status(500).json({ error: "Erreur de génération. Veuillez réessayer." });
  }
});

// ─── ENDPOINT 3 — ALERTE CRISE/VIGILANCE ─────────────────────────────────
// Rate limiting strict pour les alertes : 20/heure par IP (évite le spam)
const alertLimiter = rateLimit({
  windowMs: 60 * 60 * 1000,
  max: 20,
  message: { error: "Trop d'alertes envoyées." },
});

// Log des alertes (toujours, même sans email)
const alertLog = [];

app.post("/api/send-alert", alertLimiter, async (req, res) => {
  const { to, subject, body, level } = req.body;

  if (!subject || !body) {
    return res.status(400).json({ error: "Données d'alerte incomplètes." });
  }

  const timestamp = new Date().toISOString();
  const alertEntry = { timestamp, subject, level, preview: body.slice(0, 200) };
  alertLog.push(alertEntry);

  // ── Log console toujours (visible dans les logs Render) ──
  console.log("\n" + "═".repeat(60));
  console.log(`🚨 ALERTE EDEN — ${new Date(timestamp).toLocaleString("fr-FR")}`);
  console.log(`Sujet : ${subject}`);
  console.log(`Niveau : ${level}`);
  console.log(`Corps : ${body.slice(0, 300)}...`);
  console.log("═".repeat(60) + "\n");

  // ── Envoi email via Resend (si clé disponible) ──
  if (process.env.RESEND_API_KEY) {
    try {
      const emailPayload = JSON.stringify({
        from: "alertes@academie-eden.com",
        to: [to || process.env.ALERT_EMAIL || "zadi.zozoro@gmail.com"],
        subject: subject,
        text: body,
        html: `<pre style="font-family:Arial,sans-serif;font-size:13px;line-height:1.8;white-space:pre-wrap;">${body.replace(/\n/g, "<br>")}</pre>`,
      });

      await new Promise((resolve, reject) => {
        const options = {
          hostname: "api.resend.com",
          path: "/emails",
          method: "POST",
          headers: {
            "Authorization": `Bearer ${process.env.RESEND_API_KEY}`,
            "Content-Type": "application/json",
            "Content-Length": Buffer.byteLength(emailPayload),
          },
        };
        const req = https.request(options, (r) => {
          let data = "";
          r.on("data", chunk => data += chunk);
          r.on("end", () => {
            if (r.statusCode < 300) resolve(JSON.parse(data));
            else reject(new Error(`Resend error ${r.statusCode}: ${data}`));
          });
        });
        req.on("error", reject);
        req.write(emailPayload);
        req.end();
      });

      console.log(`✅ Email alerte envoyé à ${to || process.env.ALERT_EMAIL}`);
      return res.json({ sent: true, method: "resend", timestamp });

    } catch (emailErr) {
      console.error("Erreur envoi email Resend:", emailErr.message);
      // Ne pas faire échouer la requête si l'email échoue
      return res.json({ sent: false, logged: true, error: emailErr.message, timestamp });
    }
  }

  // ── Mode dégradé — sans Resend, alerte loggée seulement ──
  // Pour activer les emails : ajouter RESEND_API_KEY dans .env
  // Gratuit jusqu'à 3 000 emails/mois sur resend.com
  return res.json({
    sent: false,
    logged: true,
    message: "Alerte enregistrée. Pour activer l'envoi email : configurer RESEND_API_KEY dans .env (gratuit sur resend.com).",
    timestamp,
  });
});

// ─── ENDPOINT 4 — LOG DES ALERTES (admin) ────────────────────────────────
app.get("/api/alerts", (req, res) => {
  // Simple protection par paramètre secret
  if (req.query.secret !== (process.env.ALERT_SECRET || "eden-admin-2025")) {
    return res.status(401).json({ error: "Non autorisé." });
  }
  res.json({ count: alertLog.length, alerts: alertLog.slice(-50) });
});

// ─── HEALTH CHECK ─────────────────────────────────────────────────────────

app.get("/api/health", (req, res) => {
  res.json({ status: "ok", timestamp: new Date().toISOString() });
});

// ─── 404 ──────────────────────────────────────────────────────────────────

app.use((req, res) => {
  res.status(404).json({ error: "Endpoint non trouvé." });
});

// ─── START ────────────────────────────────────────────────────────────────

const PORT = process.env.PORT || 3001;
app.listen(PORT, () => {
  console.log(`✦ Eden Backend démarré sur le port ${PORT}`);
  console.log(`  POST /api/diagnostic-report — Bilan 360°`);
  console.log(`  POST /api/portrait-report   — Portrait Eaux·Os·Chair`);
  console.log(`  GET  /api/health            — Vérification du statut`);
});

module.exports = app;
