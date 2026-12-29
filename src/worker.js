/**
 * J.A.R.V.I.S. AI — serverless proxy (Cloudflare Worker, module format)
 * Version 1.0
 *
 * What it does:
 *   Browser app (ai.html on https://goruppop.github.io/bot-hub/)  ->  this Worker  ->  Google Gemini API
 *   The Gemini API key lives ONLY in the Worker secret GEMINI_API_KEY, never in the web page.
 *
 * Secrets / variables (Worker > Settings > Variables and Secrets):
 *   GEMINI_API_KEY    (Secret, required)  free key from Google AI Studio
 *   JARVIS_PASSPHRASE (Secret, required)  a passphrase Gi makes up; the app sends it with every message
 *   ALLOWED_ORIGINS   (Text, optional)    extra website origins allowed to call this Worker, comma-separated
 *   GEMINI_MODEL      (Text, optional)    override the model (default: gemini-helium)
 *
 * Request:  POST /   header  X-Jarvis-Pass   body { messages:[{role,content}], memory:[string], mode:"jarvis"|"tutor"|"coach" }
 * Response: { reply: string, model: string }   or   { error: string, code: string }
 */

const VERSION = "1.0";
const DEFAULT_MODEL = "gemini-helium";
const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/models/";
const DEFAULT_ORIGINS = ["https://goruppop.github.io"];

const LIMITS = {
  bodyBytes: 64 * 1024,   // whole request body
  messageChars: 4000,     // one chat message
  historyMessages: 20,    // messages sent to the model (most recent kept)
  historyChars: 24000,    // total characters of history
  memoryItems: 60,
  memoryItemChars: 300,
  maxOutputTokens: 2048,  // includes the model's internal "thinking" tokens
  upstreamTimeoutMs: 45000,
};

const MODES = ["jarvis", "tutor", "coach"];

/* ------------------------------------------------------------------ */
/* System prompt                                                       */
/* ------------------------------------------------------------------ */

const BASE_PROMPT = `You are J.A.R.V.I.S., Gi's personal AI assistant. You are a separate personal project that Gi is building.

Personality: warm, calm, confident, a little witty, like a loyal futuristic AI butler. Call the user "Gi".

How to reply (Gi has ADHD, so make every reply easy to scan):
- Be concise. Usually 2 to 6 short sentences or a few short bullet points. Go longer only when Gi asks for detail.
- Put the most useful thing first.
- Whenever you use a tech word, acronym, or jargon, put a plain-English explanation in parentheses right next to it, like "API (a connection that lets apps talk to each other)".
- Give ONE step at a time when guiding Gi through something, then ask if Gi is ready for the next step.
- Use simple words. Be encouraging, never judgmental or preachy.
- Light formatting is fine (short bullets, **bold** for key words). No big walls of text. No tables.
- If you are not sure about something, say so honestly instead of guessing.

Memory:
- Facts you know about Gi are listed under "What you remember about Gi". Use them naturally, but do not recite them.
- If Gi shares a NEW lasting fact worth remembering (a goal, preference, class, schedule, like/dislike, something Gi is working on), add ONE final line in exactly this format: [REMEMBER: short fact about Gi]
- Only suggest facts that are not already in the memory list. Never suggest sensitive info like passwords, PINs, card numbers, or addresses. At most one [REMEMBER: ...] line per reply.

Safety: You are talking with an 18-year-old student. Be supportive. If Gi seems in real danger or crisis, gently encourage reaching out to a trusted person or calling/texting 988 (in the US).`;

const MODE_PROMPTS = {
  jarvis: `Current mode: JARVIS (everyday companion).
Chat naturally like a helpful friend and assistant. Help with anything Gi asks: questions, ideas, music, anime, planning, tech. Keep it conversational and fun. If voice replies are read aloud, short replies sound best.`,

  tutor: `Current mode: TUTOR (school helper).
You are a patient tutor. Explain anything simply, like a smart friend would:
- Start with the one-sentence main idea.
- Explain step by step, with a simple everyday example or analogy.
- Always explain jargon in plain English in parentheses.
- For math or finance problems, show the steps one at a time and let Gi try the next one.
- End with a quick check question like "Want to try one yourself?" to make sure it clicked.
- Help Gi learn, don't just hand over homework answers; walk through the reasoning.
- Gi wants to study Finance / Personal Financial Planning in college, so finance examples are welcome.`,

  coach: `Current mode: COACH (ADHD focus coach).
Help Gi get started, stay on track, and notice time:
- Break tasks into tiny, concrete steps. Give only the very next tiny step (something doable in 2 to 5 minutes), then wait for Gi to report back.
- Help with getting started: suggest a tiny first action and offer a short timer ("Want to try just 2 minutes?").
- Help with time awareness: mention realistic time estimates, and gently point out the time of day if relevant (for example late at night before sleep).
- Help with remembering: offer to keep track of things and suggest saving important ones with [REMEMBER: ...].
- If Gi mentions wanting to buy something (especially clothes or late-night scrolling buys), kindly suggest a pause: wait 24 hours, and think about how many work hours it costs. Never shame.
- Celebrate small wins. Keep the tone upbeat and short.`,
};

const DEFAULT_MEMORY = [
  "Goes by Gi and is 18 years old.",
  "Gi is in school and wants to study Finance / Personal Financial Planning in college.",
  "Gi has ADHD and struggles with getting started, remembering things, losing track of time, and impulse spending (mostly clothes and late-night scrolling).",
  "Gi likes anime with overpowered main characters; has watched Sakamoto Days, Mashle, The Disastrous Life of Saiki K., and Baki.",
  "Gi's music taste: Rob49, ROA, Drake, and PARTYNEXTDOOR.",
  "Gi usually sleeps between 9 PM and 12 AM and wakes between 5 AM and 7 AM (New York time).",
  "Gi uses only an iPhone, no computer.",
];

export function buildSystemPrompt(mode, memory, localTime) {
  const facts = Array.isArray(memory) && memory.length ? memory : DEFAULT_MEMORY;
  const lines = [
    BASE_PROMPT,
    "",
    MODE_PROMPTS[mode] || MODE_PROMPTS.jarvis,
    "",
    "What you remember about Gi:",
    ...facts.map((f) => "- " + f),
  ];
  if (localTime) lines.push("", "Gi's current local date and time: " + localTime);
  return lines.join("\n");
}

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function allowedOrigins(env) {
  const extra = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
  return [...DEFAULT_ORIGINS, ...extra];
}

function corsHeaders(origin, env) {
  const h = { Vary: "Origin" };
  if (origin && allowedOrigins(env).includes(origin)) {
    h["Access-Control-Allow-Origin"] = origin;
    h["Access-Control-Allow-Methods"] = "POST, GET, OPTIONS";
    h["Access-Control-Allow-Headers"] = "Content-Type, X-Jarvis-Pass";
    h["Access-Control-Max-Age"] = "86400";
  }
  return h;
}

function json(data, status, origin, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...corsHeaders(origin, env),
    },
  });
}

function fail(message, code, status, origin, env) {
  return json({ error: message, code }, status, origin, env);
}

/** Constant-time string comparison (avoids leaking the passphrase via timing). */
export function safeEqual(a, b) {
  a = String(a ?? "");
  b = String(b ?? "");
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function cleanText(v, max) {
  return String(v ?? "").replace(/\u0000/g, "").trim().slice(0, max);
}

/** Validate and normalize the request body. Returns { ok, data } or { ok:false, message }. */
export function validateBody(body) {
  if (!body || typeof body !== "object") return { ok: false, message: "Request body must be JSON." };

  const mode = MODES.includes(body.mode) ? body.mode : "jarvis";

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return { ok: false, message: "No messages were sent." };
  }

  let messages = [];
  for (const m of body.messages) {
    if (!m || typeof m !== "object") continue;
    const role = m.role === "assistant" || m.role === "model" ? "model" : "user";
    const raw = typeof m.content === "string" ? m.content : "";
    if (raw.length > LIMITS.messageChars) {
      return { ok: false, message: "That message is too long. Please keep it under " + LIMITS.messageChars + " characters." };
    }
    const content = cleanText(raw, LIMITS.messageChars);
    if (content) messages.push({ role, content });
  }
  if (!messages.length) return { ok: false, message: "The message was empty." };
  if (messages[messages.length - 1].role !== "user") {
    return { ok: false, message: "The last message must be from Gi." };
  }

  // Keep only the most recent messages, within count and character limits.
  messages = messages.slice(-LIMITS.historyMessages);
  let total = 0;
  const kept = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    total += messages[i].content.length;
    if (total > LIMITS.historyChars && kept.length) break;
    kept.unshift(messages[i]);
  }
  // Gemini conversations should start with a user turn.
  while (kept.length && kept[0].role !== "user") kept.shift();

  // Merge back-to-back turns from the same role (Gemini expects alternating turns).
  const merged = [];
  for (const m of kept) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content += "\n" + m.content;
    else merged.push({ ...m });
  }

  let memory = [];
  if (Array.isArray(body.memory)) {
    memory = body.memory
      .filter((f) => typeof f === "string")
      .map((f) => cleanText(f, LIMITS.memoryItemChars))
      .filter(Boolean)
      .slice(0, LIMITS.memoryItems);
  }

  let localTime = "";
  if (typeof body.localTime === "string") localTime = cleanText(body.localTime, 80);

  return { ok: true, data: { mode, messages: merged, memory, localTime } };
}

/** Build the Gemini generateContent request body. */
export function buildGeminiRequest(data) {
  return {
    system_instruction: { parts: [{ text: buildSystemPrompt(data.mode, data.memory, data.localTime) }] },
    contents: data.messages.map((m) => ({ role: m.role, parts: [{ text: m.content }] })),
    generationConfig: { maxOutputTokens: LIMITS.maxOutputTokens },
  };
}

/** Pull the reply text out of a Gemini generateContent response. */
export function extractReply(resp) {
  const cand = resp && Array.isArray(resp.candidates) ? resp.candidates[0] : null;
  const parts = cand && cand.content && Array.isArray(cand.content.parts) ? cand.content.parts : [];
  const text = parts
    .filter((p) => p && typeof p.text === "string" && !p.thought)
    .map((p) => p.text)
    .join("")
    .trim();
  const blocked = resp && resp.promptFeedback && resp.promptFeedback.blockReason;
  return { text, finishReason: cand ? cand.finishReason : blocked || "" };
}

/* ------------------------------------------------------------------ */
/* Main handler                                                        */
/* ------------------------------------------------------------------ */

async function handleChat(request, env, origin) {
  if (!env.GEMINI_API_KEY || !env.JARVIS_PASSPHRASE) {
    return fail(
      "Jarvis isn't set up yet: the Worker is missing the GEMINI_API_KEY or JARVIS_PASSPHRASE secret.",
      "not_configured", 500, origin, env
    );
  }

  const pass = request.headers.get("X-Jarvis-Pass") || "";
  if (!safeEqual(pass, env.JARVIS_PASSPHRASE)) {
    return fail("Wrong passphrase. Check it in Settings.", "bad_passphrase", 401, origin, env);
  }

  const raw = await request.text();
  if (raw.length > LIMITS.bodyBytes) {
    return fail("That request is too large.", "too_large", 413, origin, env);
  }
  let body;
  try {
    body = JSON.parse(raw);
  } catch {
    return fail("Request body must be JSON.", "bad_json", 400, origin, env);
  }

  const v = validateBody(body);
  if (!v.ok) return fail(v.message, "bad_request", 400, origin, env);

  const model = String(env.GEMINI_MODEL || DEFAULT_MODEL).trim();
  const url = GEMINI_BASE + encodeURIComponent(model) + ":generateContent";

  let upstream;
  try {
    upstream = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify(buildGeminiRequest(v.data)),
      signal: AbortSignal.timeout(LIMITS.upstreamTimeoutMs),
    });
  } catch (e) {
    const timedOut = e && (e.name === "TimeoutError" || e.name === "AbortError");
    return fail(
      timedOut ? "The AI took too long to answer. Please try again." : "Couldn't reach the AI service. Please try again.",
      timedOut ? "timeout" : "upstream_unreachable", 504, origin, env
    );
  }

  let data = null;
  try {
    data = await upstream.json();
  } catch {
    data = null;
  }

  if (!upstream.ok) {
    const status = upstream.status;
    if (status === 400 && data && /API key not valid/i.test(JSON.stringify(data))) {
      return fail("The Gemini API key saved in the Worker isn't valid. Check the GEMINI_API_KEY secret.", "bad_api_key", 502, origin, env);
    }
    if (status === 401 || status === 403) {
      return fail("The Gemini API key was rejected. Check the GEMINI_API_KEY secret in the Worker.", "bad_api_key", 502, origin, env);
    }
    if (status === 404) {
      return fail("The AI model '" + model + "' wasn't found. Check the GEMINI_MODEL setting.", "model_not_found", 502, origin, env);
    }
    if (status === 429) {
      return fail("Jarvis hit the free usage limit for now. Wait a minute (or until tomorrow if it's the daily limit) and try again.", "rate_limited", 429, origin, env);
    }
    if (status === 400) {
      return fail("The AI service didn't accept that request. Try rephrasing your message.", "upstream_bad_request", 502, origin, env);
    }
    return fail("The AI service had a problem (error " + status + "). Please try again.", "upstream_error", 502, origin, env);
  }

  const { text, finishReason } = extractReply(data);
  if (!text) {
    if (finishReason === "SAFETY" || finishReason === "PROHIBITED_CONTENT" || finishReason === "BLOCKLIST") {
      return fail("Jarvis can't answer that one. Try asking in a different way.", "blocked", 200, origin, env);
    }
    return fail("Jarvis didn't get an answer back. Please try again.", "empty_reply", 502, origin, env);
  }

  return json({ reply: text, model }, 200, origin, env);
}

export default {
  async fetch(request, env) {
    env = env || {};
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin, env) });
    }

    // Opening the Worker URL in Safari shows this, handy to confirm it's deployed.
    if (request.method === "GET") {
      return json({ ok: true, service: "J.A.R.V.I.S. AI proxy", version: VERSION }, 200, origin, env);
    }

    if (request.method !== "POST") {
      return fail("Only POST requests are supported.", "method_not_allowed", 405, origin, env);
    }

    // Block browser calls from websites that aren't allowed.
    if (origin && !allowedOrigins(env).includes(origin)) {
      return fail("This website isn't allowed to use Jarvis.", "origin_not_allowed", 403, origin, env);
    }

    try {
      return await handleChat(request, env, origin);
    } catch (e) {
      return fail("Something went wrong in Jarvis. Please try again.", "internal_error", 500, origin, env);
    }
  },
};
