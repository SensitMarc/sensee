import { EmailMessage } from "cloudflare:email";   // only used when a MAIL (send_email) binding is set up

// Sensee messages: practitioner accounts + short-lived personal messages for clients.
// Every route, with who may call it. Send "Authorization: Bearer <token>" where a token is needed.
//
// Public (no token)
//   GET    /m/:id               -> { text, from, clinic, to, deck, breathe, react }   (from and clinic come from the practitioner's account, not from the sender)
//   POST   /m/:id/react         { r: "helpful"|"tried"|"help" } -> { ok, react }
//   GET    /cards               -> approved extra cards, per deck (cached 5 min)
//   POST   /u                   { e: "visit" } or { e: "breath" } or { e: "game" } or { e: "done", deck } -> 204   (anonymous usage counts, no identifiers)
//
// Practitioner (token = access code "pid.secret")
//   POST   /messages            { text, to?, deck, breathe? } -> { id, expires }   (50/day, text max 400 chars, kept 1 day)
//   GET    /messages            -> [{ id, to, deck, created, expires, react? }], newest first
//   DELETE /messages/:id
//   POST   /draft               { note, to? } -> { drafts: [3 strings], left }   (20/day, needs the Workers AI binding "AI")
//
// Admin (token = ADMIN_TOKEN)
//   POST   /admin/ask           { question } -> { answer, data: [facts used], left }   (30/day, answers only from the app's counts)
//   GET    /stats?days=7        -> [{ day, visits, done: {deck: n}, messages, reactions: {...}, drafts, ... }]   (daily totals only, UTC days)
//   Wrong tokens: 10 failures per IP per hour, then 429 too_many_attempts until the hour ends.
//   GET    /admin/practitioners
//   POST   /admin/practitioners          { name, clinic? } -> { pid, code }   (code shown once)
//   POST   /admin/practitioners/:pid     { active?: true|false, clinic?: string }
//   DELETE /admin/practitioners/:pid
//   GET    /admin/cards
//   POST   /admin/cards/suggest          { deck, kind?: "Cook" } -> suggested cards (30/day, needs AI)
//   POST   /admin/cards                  { deck, label, text, recipe?, handwritten? } -> approves one card
//   DELETE /admin/cards/:deck/:index
//   POST   /admin/tasks/parse            { text } -> { task, preview } or { unsupported, reason }   (small model reads the request, 40/day)
//   GET    /admin/tasks                  -> { tasks: [...], cron: last timer run (ms) or null, tz }
//   POST   /admin/tasks                  { task } -> saved task (checked again here, the model never saves anything itself)
//   POST   /admin/tasks/:id              { active } -> pause or resume
//   POST   /admin/tasks/:id/run          -> runs it now, returns the report
//   DELETE /admin/tasks/:id
//   GET    /admin/reports                -> last 50 reports, newest first;  DELETE /admin/reports clears them
//   Timer: add a Cron Trigger "*/15 * * * *" on the Worker; scheduled() runs tasks that are due.
//   (the admin token cannot send messages: POST /messages returns 403 practitioner_required)
//
// Errors: 400 invalid_card | bad_reaction, 401 unauthorized, 403 forbidden | practitioner_required, 404 not_found,
//         409 duplicate | deck_full, 429 daily_limit | too_many_attempts, 502 ai_failed, 503 ai_unavailable

const MAX_FAILS = 10;   // wrong tokens allowed per IP per hour
const ORIGINS = ["https://sensee.ca", "https://www.sensee.ca"];
const TTL_SECONDS = 60 * 60 * 24;           // messages expire after 1 day
const DAILY_LIMIT = 50;                      // messages per practitioner per day
const MAX_INDEX = 200;
const MAX_AGE_MS = TTL_SECONDS * 1000;
const REACTIONS = ["helpful", "tried", "help"];   // fixed set: no free text is ever accepted from clients
const AI_DAILY_LIMIT = 20;                   // drafts per practitioner per day
const AI_MODEL = "@cf/meta/llama-3.2-3b-instruct";   // small model on Cloudflare Workers AI
const AI_SYSTEM = [
  "You help a health or movement practitioner (kinesiologist, physiologist, chiropractor and similar) write a short, warm text message to one of their clients.",
  "Write exactly 3 different versions of the message, each 1 to 3 sentences and under 300 characters.",
  "Use plain, friendly language in the same language as the practitioner's note. Sound human, not corporate. No emojis unless the note uses them. No hashtags, no links.",
  "Only use facts that appear in the note. Never give medical advice, diagnose, name exercises or doses, promise results, or comment on injuries or pain beyond what the note says.",
  "Never start with a greeting such as Hi, Hello or Hey, and do not start with the client's name: the page already greets the client before the message. Start straight with the message itself. Do not sign off with a name.",
  "Output only the 3 versions, separated by a line containing only ---. No numbering, no quotes, no explanations.",
].join(" ");
// ---- extra cards: suggested by the small model, approved one by one by the admin, then served to the site
const CARD_LABELS = { mind: ["Focus", "Recall", "Pause", "Habit", "Notice"], movement: ["Move", "Mindset", "Habit", "Reflect"], nourish: ["Add", "Sip", "Savour", "Prep", "Feel", "Cook"], calm: ["Breathe", "Ground", "Soften", "Reset"], sleep: ["Unwind", "Dim", "Room", "Habit", "Notice"], connect: ["Reach", "Ask", "Listen", "Share", "Thank"] };
const CARD_EXAMPLES = {
  mind: ["Focus | Pick one thing and give it five minutes with nothing else open.", "Recall | Close your eyes and name three things you did yesterday.", "Pause | Take three slow breaths before your next task.", "Habit | Put your keys in the same place today and leave them there.", "Notice | Look around the room, then close your eyes and name five things you saw."],
  movement: ["Move | Take a two-minute walk, even if it is just around the room.", "Mindset | Progress is built from small, ordinary days. Today is one of them.", "Habit | Lay out your workout clothes tonight so tomorrow's start is easier.", "Reflect | What felt a little easier this week than last week?"],
  nourish: ["Add | Add one extra vegetable to your next meal, any kind, any way you like it.", "Sip | Pour a full glass of water and drink it slowly.", "Savour | Take your first three bites slowly and notice the taste and texture.", "Prep | Fill a water bottle tonight and leave it where you will see it in the morning.", "Feel | An hour after eating, notice your energy and mood. No judging, just noticing."],
  sleep: ["Unwind | Put your phone down 30 minutes before bed and do one slow, quiet thing instead.", "Dim | Turn off one bright light this evening.", "Room | Look around your bedroom. Is it dark, cool and quiet enough? Fix one thing.", "Habit | Go to bed and get up at the same times today.", "Notice | Notice how you feel an hour before bed. No judging."],
  connect: ["Reach | Send a short message to someone you have not spoken to in a while.", "Ask | Ask someone how they are, then wait for the real answer.", "Listen | In your next conversation, listen without planning what to say next.", "Share | Share a small moment from your day with someone who would enjoy it.", "Thank | Tell someone one specific thing they did that you appreciated."],
  calm: ["Breathe | Breathe in for four, out for six. Do it three times.", "Ground | Press your feet into the floor and notice the support under you.", "Soften | Take a sip of something warm and notice it all the way down.", "Reset | Look away from every screen for one minute."],
};
const CARDS_PER_DECK = 60, SUGGEST_DAILY_LIMIT = 30;
const CARD_BLOCK = /\b(diagnos\w*|cure[sd]?|heal\w*|treat\w*|injur\w*|pain\w*|medic\w*|doctor\w*|therap\w*|prescri\w*|dose\w*|symptom\w*|disease\w*|cancer|surgery|rehab\w*|guarantee\w*)\b|https?:|www\.|@/i;
// Food cards: only gentle, additive, mindful ideas. Nothing that counts, restricts, compares or labels foods.
const NOURISH_BLOCK = /\b(calor\w*|diet\w*|weigh\w*|fat|fats|lose|loss|slim\w*|detox\w*|cleans\w*|fast|fasting|purg\w*|skip\w*|binge\w*|junk|cheat\w*|guilt\w*|restrict\w*|macros?|keto|carbs?|sugar|sugary|clean eating|healthy|unhealthy|bad|good for you|avoid|cut out|eliminate|portion\w*|grams?|ounces?|supplement\w*|vitamin\w*|burn\w*|earn\w*|deserve\w*)\b/i;
const normCard = (t) => t.toLowerCase().replace(/[^a-z0-9 ]+/g, "").replace(/\s+/g, " ").trim();
const RECIPE_BLOCK = /\b(chicken|pork|beef|turkey|lamb|bacon|ham|sausages?|meat|fish|salmon|tuna|shrimp|seafood|raw|runny|undercooked|rare)\b/i;
const LINKS = /https?:|www\.|@/i;
const asList = (v, max, len) => (Array.isArray(v) ? v : []).map((x) => clean(x, len)).filter(Boolean).slice(0, max);
// A recipe is { time, items: [2..8], steps: [1..6] }. Returns the cleaned recipe or null.
function cleanRecipe(r) {
  if (!r || typeof r !== "object") return null;
  const time = clean(r.time, 24), items = asList(r.items, 8, 80), steps = asList(r.steps, 6, 160);
  if (!time || items.length < 2 || steps.length < 1) return null;
  return { time, items, steps };
}
// trusted = written by the admin by hand: structure and links are checked, wording is the admin's call.
function validCard(deck, label, text, recipe, trusted) {
  const labels = (CARD_LABELS[deck] || []).concat(trusted && deck === "mind" ? ["Fact"] : []);
  if (!labels.includes(label)) return false;
  if (text.length < 15 || text.length > 160) return false;
  if (label === "Cook" && !recipe) return false;
  if (recipe && label !== "Cook") return false;
  const all = [text].concat(recipe ? [recipe.time].concat(recipe.items, recipe.steps) : []);
  if (all.some((t) => LINKS.test(t))) return false;
  if (trusted) return true;
  if (all.some((t) => CARD_BLOCK.test(t))) return false;
  if (deck === "nourish" && all.some((t) => NOURISH_BLOCK.test(t))) return false;
  return !(recipe && all.some((t) => RECIPE_BLOCK.test(t)));
}
async function aiText(env, system, user, maxTokens, temperature) {
  const res = await env.AI.run(env.AI_MODEL || AI_MODEL, { messages: [{ role: "system", content: system }, { role: "user", content: user }], max_tokens: maxTokens, temperature });
  return String((res && (res.response || (res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content))) || "");
}
const DECKS = ["mind", "movement", "calm", "nourish", "sleep", "connect"];
const ID_CHARS = "abcdefghjkmnpqrstuvwxyz23456789";

const worker = {
  async fetch(request, env, ctx) {
    const origin = request.headers.get("Origin") || "";
    const cors = {
      "Access-Control-Allow-Origin": ORIGINS.includes(origin) ? origin : ORIGINS[0],
      "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Authorization, Content-Type",
      "Access-Control-Max-Age": "86400",
      "Vary": "Origin",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    const bearer = (request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
    const failKey = "fail:" + (request.headers.get("CF-Connecting-IP") || "?") + ":" + new Date().toISOString().slice(0, 13);
    const out = (data, status = 200, extra = {}) => {
      // a wrong token counts against the caller's address (see MAX_FAILS)
      if (status === 401 && bearer) {
        const p = (async () => { const n = parseInt((await env.SENSEE.get(failKey)) || "0", 10) || 0; await env.SENSEE.put(failKey, String(n + 1), { expirationTtl: 3600 }); })().catch(() => {});
        if (ctx && ctx.waitUntil) ctx.waitUntil(p);
      }
      return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...cors, ...extra } });
    };

    const track = (f) => { const p = bump(env, f); if (ctx && ctx.waitUntil) ctx.waitUntil(p); return p; };
    try {
      const url = new URL(request.url);
      const parts = url.pathname.split("/").filter(Boolean);
      if (bearer && (parseInt((await env.SENSEE.get(failKey)) || "0", 10) || 0) >= MAX_FAILS) return out({ error: "too_many_attempts" }, 429);

      // ---- public: read one message
      if (request.method === "GET" && parts[0] === "m" && parts[1]) {
        const key = "m:" + parts[1].toLowerCase();
        const m = await getJson(env, key);
        if (!m) return out({ error: "not_found" }, 404);
        if (Date.now() - m.created > MAX_AGE_MS) { await env.SENSEE.delete(key); return out({ error: "not_found" }, 404); }
        return out({ text: m.text, from: m.from, clinic: m.clinic || "", to: m.to, deck: m.deck, breathe: !!m.breathe, react: m.react || [] });
      }

      // ---- public: approved extra cards, merged into the decks by the site
      if (request.method === "GET" && parts[0] === "cards" && !parts[1]) {
        return out((await getJson(env, "cards")) || {}, 200, { "Cache-Control": "public, max-age=300" });
      }

      // ---- public: anonymous usage ping from the site (fixed events only, nothing that identifies anyone)
      if (request.method === "POST" && parts[0] === "u" && !parts[1]) {
        const body = await readJson(request);
        if (body.e === "visit") track({ visits: 1 });
        else if (body.e === "breath") track({ breaths: 1 });
        else if (body.e === "game") track(USAGE_DECKS.includes(body.deck) ? { games: 1, gameDeck: { [body.deck]: 1 } } : { games: 1 });
        else if (body.e === "done" && USAGE_DECKS.includes(body.deck)) track({ done: { [body.deck]: 1 } });
        else return out({ error: "bad_event" }, 400);
        return new Response(null, { status: 204, headers: cors });
      }

      // ---- admin: daily totals (counts only)
      if (request.method === "GET" && parts[0] === "stats" && !parts[1]) {
        if (!(await isAdmin(bearer, env))) return out({ error: "unauthorized" }, 401);
        const n = Math.min(31, Math.max(1, parseInt(url.searchParams.get("days") || "7", 10) || 7));
        const days = [];
        for (let i = 0; i < n; i++) { const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10); days.push({ day: d, ...((await getJson(env, "u:" + d)) || {}) }); }
        return out(days);
      }

      // ---- public: client taps a one-tap reaction (no account, no free text)
      if (request.method === "POST" && parts[0] === "m" && parts[1] && parts[2] === "react") {
        const id = parts[1].toLowerCase(), key = "m:" + id;
        const body = await readJson(request);
        if (!REACTIONS.includes(body.r)) return out({ error: "bad_reaction" }, 400);
        const m = await getJson(env, key);
        if (!m || Date.now() - m.created > MAX_AGE_MS) return out({ error: "not_found" }, 404);
        const have = m.react || [];
        if (!have.includes(body.r)) {
          track(body.r === "help" ? { reactions: { help: 1 }, helpByPid: { [m.pid]: 1 } } : { reactions: { [body.r]: 1 } });
          if (body.r === "help") {   // kept 14 days for the "need help" alert task: practitioner, client first name, deck, time
            const al = (await getJson(env, "alerts")) || [];
            al.unshift({ at: Date.now(), pid: m.pid, from: m.from, to: m.to || "", deck: m.deck });
            await env.SENSEE.put("alerts", JSON.stringify(al.slice(0, 100)), { expirationTtl: 14 * 86400 });
          }
          m.react = have.concat(body.r);
          const left = Math.max(60, Math.ceil((m.created + MAX_AGE_MS - Date.now()) / 1000));   // keep the original expiry
          await env.SENSEE.put(key, JSON.stringify(m), { expirationTtl: left });
          const idx = liveIndex((await getJson(env, "idx:" + m.pid)) || []);
          const row = idx.find((r) => r.id === id);
          if (row) { row.react = m.react; await env.SENSEE.put("idx:" + m.pid, JSON.stringify(idx), { expirationTtl: left }); }
        }
        return out({ ok: true, react: m.react || have });
      }

      // ---- practitioner: draft help from a small language model (Cloudflare Workers AI)
      if (request.method === "POST" && parts[0] === "draft" && !parts[1]) {
        const who = await practitioner(bearer, env);
        if (!who) return out({ error: "unauthorized" }, 401);
        if (!env.AI) return out({ error: "ai_unavailable" }, 503);
        const body = await readJson(request);
        const note = clean(body.note, 300), to = clean(body.to, 40);
        if (note.length < 3) return out({ error: "note_required" }, 400);
        const key = "ai:" + who.pid + ":" + today();
        const used = parseInt((await env.SENSEE.get(key)) || "0", 10);
        if (used >= AI_DAILY_LIMIT) return out({ error: "daily_limit" }, 429);
        await env.SENSEE.put(key, String(used + 1), { expirationTtl: 172800 });
        let raw = "";
        try {
          const res = await env.AI.run(env.AI_MODEL || AI_MODEL, {
            messages: [
              { role: "system", content: AI_SYSTEM },
              { role: "user", content: (to ? "Client's first name: " + to + "\n" : "") + "Practitioner's note: " + note },
            ],
            max_tokens: 400,
            temperature: 0.7,
          });
          raw = String((res && (res.response || (res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content))) || "");
        } catch (e) {
          console.error("draft model error:", e && e.message);
          return out({ error: "ai_failed", detail: clean(e && e.message, 160) }, 502);
        }
        // The model is only a drafting helper: keep plain text, drop links, cap length, never trust its format.
        const drafts = raw.split(/\n\s*-{3,}\s*\n|\n{2,}/).map((t) => clean(t.replace(/^\s*(?:\d+[.)]|[-*])\s*/, "").replace(/^["\u201c]+|["\u201d]+$/g, ""), 300))
          .map((t) => stripGreeting(t, to)).filter((t) => t.length >= 8 && !/https?:|www\./i.test(t)).slice(0, 3);
        if (!drafts.length) { console.error("draft: unusable model output"); return out({ error: "ai_failed", detail: "unusable output" }, 502); }
        track({ drafts: 1 });
        return out({ drafts, left: AI_DAILY_LIMIT - used - 1 });
      }

      // ---- admin
      if (parts[0] === "admin") {
        if (!(await isAdmin(bearer, env))) return out({ error: "unauthorized" }, 401);
        if (parts[1] === "cards") {
          const pool = (await getJson(env, "cards")) || {};
          if (request.method === "GET" && !parts[2]) return out(pool);
          if (request.method === "POST" && parts[2] === "suggest") {
            if (!env.AI) return out({ error: "ai_unavailable" }, 503);
            const body = await readJson(request);
            const deck = body.deck;
            if (!CARD_LABELS[deck]) return out({ error: "bad_deck" }, 400);
            const key = "ai:cards:" + today();
            const used = parseInt((await env.SENSEE.get(key)) || "0", 10);
            if (used >= SUGGEST_DAILY_LIMIT) return out({ error: "daily_limit" }, 429);
            await env.SENSEE.put(key, String(used + 1), { expirationTtl: 172800 });
            const wantRecipes = deck === "nourish" && body.kind === "Cook";
            const labels = CARD_LABELS[deck].filter((l) => l !== "Cook");
            if (wantRecipes) {
              const rsys = [
                "You write simple recipe cards for Sensee, a gentle app that gives people one small thing to try.",
                "Write exactly 3 recipes. Use this exact format for each, with a line containing only --- between recipes:",
                "IDEA | one friendly sentence under 110 characters that names the dish and the time, for example: Yogurt, berries and oats in a bowl. Two minutes.",
                "TIME | like 5 min",
                "INGREDIENTS | 3 to 6 common ingredients separated by semicolons",
                "STEPS | 2 to 4 short steps separated by semicolons.",
                "Rules: no meat, poultry, fish or seafood. No raw or runny eggs. Under 15 minutes, no special equipment, at most one pan or the microwave.",
                "Keep it simple and enjoyable. Never mention calories, diets, weight, nutrients, health claims, portions or calling foods good or bad. Do not use semicolons inside an ingredient or a step. Output only the 3 recipes.",
                "Example:\nIDEA | Banana toast with peanut butter. Three minutes.\nTIME | 3 min\nINGREDIENTS | Bread; Peanut butter; A banana; A pinch of cinnamon\nSTEPS | Toast the bread; Spread on the peanut butter; Slice the banana on top",
              ].join(" ");
              let rraw = "";
              try { rraw = await aiText(env, rsys, "Write 3 new simple recipes.", 900, 0.9); }
              catch (e) { console.error("recipes model error:", e && e.message); return out({ error: "ai_failed", detail: clean(e && e.message, 160) }, 502); }
              const taken = new Set((pool[deck] || []).map((c) => normCard(c[1])));
              const recipes = [];
              for (const block of rraw.split(/\n\s*-{3,}\s*\n/)) {
                const f = {};
                for (const line of block.split("\n")) { const m = /^\s*\**\s*(IDEA|TIME|INGREDIENTS|STEPS)\s*\**\s*[|:]\s*(.+?)\s*$/i.exec(line); if (m) f[m[1].toUpperCase()] = m[2]; }
                if (!f.IDEA || !f.TIME || !f.INGREDIENTS || !f.STEPS) continue;
                const recipe = cleanRecipe({ time: f.TIME, items: f.INGREDIENTS.split(/\s*;\s*/), steps: f.STEPS.split(/\s*;\s*/) });
                const text = clean(f.IDEA, 160);
                if (!recipe || !validCard(deck, "Cook", text, recipe, false) || taken.has(normCard(text))) continue;
                taken.add(normCard(text)); recipes.push(["Cook", text, recipe]);
              }
              if (!recipes.length) return out({ error: "ai_failed", detail: "no usable recipes" }, 502);
              return out({ deck, cards: recipes.slice(0, 3) });
            }
            const system = [
              "You write short cards for Sensee, a gentle app that gives people one small thing to try in under a minute.",
              "Write exactly 8 new cards. Each card is one line in the form: Label | text",
              "Label must be one of: " + labels.join(", ") + ". Mix the labels.",
              "Text is one or two plain sentences, 15 to 140 characters, friendly and concrete, something a person can do right now with no equipment.",
              "Never give medical advice, mention injuries, pain, conditions or treatment, make promises about results, or include links, names or statistics.",
              (deck === "mind" ? "These are small focus, memory and curiosity cards. Frame everything as a friendly habit. Never test, measure or score memory, never mention dementia, Alzheimer's, brain training claims, brain health, or the ageing brain, and never promise sharper thinking. " : "") +
              (deck === "connect" ? "These are small connection cards. Frame everything as an invitation the person can take or leave. Never pressure, never name or assume particular people or relationships, never suggest confronting anyone, and never mention loneliness, isolation, depression, therapy or dating. " : "") +
              (deck === "sleep" ? "These are evening and bedtime cards. Frame everything as winding down, noticing and setting up a calm space. Never mention insomnia, sleep disorders, medication, supplements, naps as a fix, hours of sleep targets or promises of better sleep. " : "") +
              (deck === "nourish" ? "These are food and drink cards. Frame everything as adding, enjoying, noticing and preparing. Never count, measure, weigh, restrict, compare or label foods as good or bad, never mention calories, diets, weight, fasting, portions or supplements, and never suggest skipping or cutting anything. " : "") +
              "Do not repeat the examples. Output only the 8 lines. No numbering, no extra words.",
              "Examples of the style:\n" + CARD_EXAMPLES[deck].join("\n"),
            ].join(" ");
            let raw = "";
            try { raw = await aiText(env, system, "Write 8 new cards for the " + deck + " deck.", 700, 0.9); }
            catch (e) { console.error("cards model error:", e && e.message); return out({ error: "ai_failed", detail: clean(e && e.message, 160) }, 502); }
            const seen = new Set((pool[deck] || []).map((c) => normCard(c[1])).concat(CARD_EXAMPLES[deck].map((e) => normCard(e.split("|")[1] || ""))));
            const found = [];
            for (const line of raw.split("\n")) {
              const m = /^\s*(?:\d+[.)]\s*|[-*]\s*)?\**\s*([A-Za-z]+)\s*\**\s*[|:]\s*(.+?)\s*$/.exec(line);
              if (!m) continue;
              const label = labels.find((l) => l.toLowerCase() === m[1].toLowerCase());
              const text = clean(m[2].replace(/^["\u201c]+|["\u201d]+$/g, ""), 160);
              if (!label || !validCard(deck, label, text) || seen.has(normCard(text))) continue;
              seen.add(normCard(text)); found.push([label, text]);
            }
            if (!found.length) return out({ error: "ai_failed", detail: "no usable cards" }, 502);
            track({ suggestions: 1 });
            return out({ deck, cards: found.slice(0, 8) });
          }
          if (request.method === "POST" && !parts[2]) {
            const body = await readJson(request);
            const deck = body.deck, label = clean(body.label, 20), text = clean(body.text, 160);
            const recipe = body.recipe ? cleanRecipe(body.recipe) : null;
            if (body.recipe && !recipe) return out({ error: "invalid_card" }, 400);
            if (!validCard(deck, label, text, recipe, body.handwritten === true)) return out({ error: "invalid_card" }, 400);
            const list = pool[deck] || [];
            if (list.some((c) => normCard(c[1]) === normCard(text))) return out({ error: "duplicate" }, 409);
            if (list.length >= CARDS_PER_DECK) return out({ error: "deck_full" }, 409);
            pool[deck] = list.concat([recipe ? [label, text, recipe] : [label, text]]);
            await env.SENSEE.put("cards", JSON.stringify(pool));
            track({ approved: 1 });
            return out(pool);
          }
          if (request.method === "DELETE" && parts[2] && parts[3] !== undefined) {
            const list = pool[parts[2]], i = parseInt(parts[3], 10);
            if (!Array.isArray(list) || !(i >= 0 && i < list.length)) return out({ error: "not_found" }, 404);
            list.splice(i, 1);
            await env.SENSEE.put("cards", JSON.stringify(pool));
            return out(pool);
          }
          return out({ error: "not_found" }, 404);
        }
        if (parts[1] === "ask" && request.method === "POST" && !parts[2]) {
          if (!env.AI) return out({ error: "ai_unavailable" }, 503);
          const body = await readJson(request), q = clean(body.question, 300);
          if (q.length < 4) return out({ error: "text_required" }, 400);
          const key = "ai:ask:" + today(), used = parseInt((await env.SENSEE.get(key)) || "0", 10);
          if (used >= ASK_DAILY_LIMIT) return out({ error: "daily_limit" }, 429);
          await env.SENSEE.put(key, String(used + 1), { expirationTtl: 172800 });
          const { lines } = await askData(env, env.TASK_TZ || TASK_TZ);
          let answer = "";
          try {
            answer = (await aiText(env, ASK_SYSTEM, "DATA\n" + lines.join("\n") + "\n\nQUESTION\n" + q, 300, 0.2)).trim();
          } catch (e) { console.error("ask model error:", e && e.message); return out({ error: "ai_failed" }, 502); }
          if (!answer) return out({ error: "ai_failed" }, 502);
          return out({ answer, data: lines, left: ASK_DAILY_LIMIT - used - 1 });
        }
        if (parts[1] === "tasks") {
          const tz = env.TASK_TZ || TASK_TZ;
          let tasks = (await getJson(env, "tasks")) || [];
          const save = () => env.SENSEE.put("tasks", JSON.stringify(tasks));
          const view = (t) => ({ ...t, when: describeTask(t), nextText: t.next ? localText(t.next, tz) : "", lastText: t.last ? localText(t.last, tz) : "" });
          if (request.method === "POST" && parts[2] === "parse") {
            if (!env.AI) return out({ error: "ai_unavailable" }, 503);
            const body = await readJson(request), text = clean(body.text, 300);
            if (text.length < 4) return out({ error: "text_required" }, 400);
            const key = "ai:tasks:" + today(), used = parseInt((await env.SENSEE.get(key)) || "0", 10);
            if (used >= TASK_AI_LIMIT) return out({ error: "daily_limit" }, 429);
            await env.SENSEE.put(key, String(used + 1), { expirationTtl: 172800 });
            // The small model reads the request; a simple rule reader backs it up when the model's answer is unusable.
            let j = null;
            try {
              const res = await env.AI.run(env.AI_MODEL || AI_MODEL, { messages: [{ role: "system", content: taskSystem(tz) }, { role: "user", content: text }], max_tokens: 250, temperature: 0.1 });
              const r0 = res && res.response;
              j = r0 && typeof r0 === "object" ? r0 : looseJson(String(r0 || (res && res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content) || ""));
            } catch (e) { console.error("task parse model error:", e && e.message); }
            const rules = ruleTask(text, tz);
            let t = j && TASK_KINDS.includes(j.kind) ? normTask(j) : null;
            if (!t && rules) t = normTask(rules);
            if (!t) {
              if (j && j.kind === "unsupported") return out({ unsupported: true, reason: clean(j.reason, 160) || "I can schedule usage reports and reminders for now." });
              return out({ unsupported: true, reason: "I couldn't tell what to schedule. Try something like \"usage report every morning at 8\" or \"remind me Friday at 4pm to approve cards\"." });
            }
            if (/\be-?mail\b/i.test(text)) t.email = true;
            t.request = text;
            return out({ task: t, preview: describeTask(t) });
          }
          if (request.method === "GET" && !parts[2]) return out({ tasks: tasks.map(view), cron: Number(await env.SENSEE.get("cron:last")) || null, tz, email: !!(env.MAIL && env.MAIL_FROM) });
          if (request.method === "POST" && !parts[2]) {
            const body = await readJson(request), t = normTask(body.task || {});
            if (!t) return out({ error: "invalid_task" }, 400);
            if (tasks.length >= 20) return out({ error: "too_many_tasks" }, 409);
            Object.assign(t, { id: randomId(8), created: Date.now(), active: true, seen: Date.now(), request: clean(body.task && body.task.request, 300) });
            t.next = nextRun(t, Date.now(), tz);
            if (!t.next) return out({ error: "date_in_past" }, 400);
            tasks.push(t); await save();
            return out(view(t));
          }
          const t = tasks.find((x) => x.id === parts[2]);
          if (!t) return out({ error: "not_found" }, 404);
          if (request.method === "POST" && parts[3] === "run") { const rep = await runTask(env, t, tz, true); t.last = Date.now(); await save(); return out(rep); }
          if (request.method === "POST" && !parts[3]) {
            const body = await readJson(request);
            if ("email" in body) t.email = body.email === true;
            if ("active" in body) { t.active = body.active !== false; t.next = t.active ? nextRun(t, Date.now(), tz) : null; if (t.active && !t.next) t.active = false; }
            await save(); return out(view(t));
          }
          if (request.method === "DELETE" && !parts[3]) { tasks = tasks.filter((x) => x !== t); await save(); return out({ ok: true }); }
          return out({ error: "not_found" }, 404);
        }
        if (parts[1] === "reports" && !parts[2]) {
          if (request.method === "GET") return out((await getJson(env, "reports")) || []);
          if (request.method === "DELETE") { await env.SENSEE.delete("reports"); return out({ ok: true }); }
          return out({ error: "not_found" }, 404);
        }
        if (parts[1] !== "practitioners") return out({ error: "not_found" }, 404);
        if (request.method === "GET" && !parts[2]) {
          const list = await env.SENSEE.list({ prefix: "p:" });
          const rows = [];
          for (const k of list.keys) { const p = await getJson(env, k.name); if (p) rows.push({ pid: k.name.slice(2), name: p.name, clinic: p.clinic || "", active: p.active, created: p.created }); }
          return out(rows);
        }
        if (request.method === "POST" && !parts[2]) {
          const body = await readJson(request);
          const name = clean(body.name, 60), clinic = clean(body.clinic, 60);
          if (!name) return out({ error: "name_required" }, 400);
          const pid = randomId(8), secret = randomId(24);
          await env.SENSEE.put("p:" + pid, JSON.stringify({ name, clinic, hash: await hashSecret(pid, secret), active: true, created: today() }));
          return out({ pid, name, code: pid + "." + secret });
        }
        if (parts[2]) {
          const p = await getJson(env, "p:" + parts[2]);
          if (!p) return out({ error: "not_found" }, 404);
          if (request.method === "POST") { const body = await readJson(request); if ("active" in body) p.active = body.active !== false; if ("clinic" in body) p.clinic = clean(body.clinic, 60); await env.SENSEE.put("p:" + parts[2], JSON.stringify(p)); return out({ ok: true, active: p.active, clinic: p.clinic || "" }); }
          if (request.method === "DELETE") { await env.SENSEE.delete("p:" + parts[2]); return out({ ok: true }); }
        }
        return out({ error: "not_found" }, 404);
      }

      // ---- practitioner
      if (parts[0] === "messages") {
        const who = await practitioner(bearer, env);
        const isAdm = !who && (await isAdmin(bearer, env));
        if (!who && !isAdm) return out({ error: "unauthorized" }, 401);

        if (request.method === "POST" && !parts[1]) {
          if (!who) return out({ error: "practitioner_required" }, 403);
          const body = await readJson(request);
          const text = clean(body.text, 400), to = clean(body.to, 40), deck = DECKS.includes(body.deck === "everyday" ? "mind" : body.deck) ? (body.deck === "everyday" ? "mind" : body.deck) : "mind";
          if (!text) return out({ error: "text_required" }, 400);
          const key = "rate:" + who.pid + ":" + today();
          const used = parseInt((await env.SENSEE.get(key)) || "0", 10);
          if (used >= DAILY_LIMIT) return out({ error: "daily_limit" }, 429);
          await env.SENSEE.put(key, String(used + 1), { expirationTtl: 172800 });
          const id = randomId(8);
          const created = Date.now();
          await env.SENSEE.put("m:" + id, JSON.stringify({ pid: who.pid, from: who.name, clinic: who.clinic, to, text, deck, created, breathe: body.breathe === true }), { expirationTtl: TTL_SECONDS });
          const idx = liveIndex((await getJson(env, "idx:" + who.pid)) || []);
          idx.push({ id, to, deck, created, expires: created + MAX_AGE_MS });
          // The index key expires on its own too, so client first names never outlive the newest message.
          await env.SENSEE.put("idx:" + who.pid, JSON.stringify(idx.slice(-MAX_INDEX)), { expirationTtl: TTL_SECONDS });
          track({ messages: 1, byPid: { [who.pid]: 1 } });
          return out({ id, expires: created + TTL_SECONDS * 1000 });
        }
        if (request.method === "GET" && !parts[1]) {
          if (!who) return out([]);
          const all = (await getJson(env, "idx:" + who.pid)) || [];
          const idx = liveIndex(all);
          if (idx.length !== all.length) await saveIndex(env, who.pid, idx);
          return out(idx.slice().reverse());
        }
        if (request.method === "DELETE" && parts[1]) {
          const id = parts[1].toLowerCase();
          const m = await getJson(env, "m:" + id);
          if (!m) return out({ error: "not_found" }, 404);
          if (!isAdm && m.pid !== who.pid) return out({ error: "forbidden" }, 403);
          await env.SENSEE.delete("m:" + id);
          const idx = liveIndex((await getJson(env, "idx:" + m.pid)) || []).filter((r) => r.id !== id);
          await saveIndex(env, m.pid, idx);
          return out({ ok: true });
        }
      }
      return out({ error: "not_found" }, 404);
    } catch (e) {
      console.error("server error:", e && e.message);
      return out({ error: "server_error" }, 500);
    }
  },

  // Cron Trigger (set "*/15 * * * *" on the Worker): run any tasks that are due.
  async scheduled(event, env, ctx) { ctx.waitUntil(runDueTasks(env)); },
};
export default worker;

const liveIndex = (list) => list.filter((r) => r.expires > Date.now() && Date.now() - r.created <= MAX_AGE_MS);   // also hides entries saved under an older, longer expiry
async function saveIndex(env, pid, idx) {
  if (!idx.length) await env.SENSEE.delete("idx:" + pid);
  else await env.SENSEE.put("idx:" + pid, JSON.stringify(idx), { expirationTtl: TTL_SECONDS });
}
async function getJson(env, key) { const raw = await env.SENSEE.get(key); try { return raw ? JSON.parse(raw) : null; } catch { return null; } }
async function readJson(request) { try { return await request.json(); } catch { return {}; } }
// The page already says "Hi <name>." above the message, so drafts must not open with their own greeting.
const stripGreeting = (t, name) => {
  const nameRe = name ? new RegExp("^\\s*" + name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\b[\\s,.!:;\u2014-]*", "i") : null;
  const helloRe = /^\s*(?:hi|hello|hey|dear|good (?:morning|afternoon|evening))\b[^.!?,:;\n\u2014-]{0,30}[,.!:;\u2014-]+\s*/i;
  let s = t;
  for (let n = 0; n < 3; n++) { const before = s; s = s.replace(helloRe, ""); if (nameRe) s = s.replace(nameRe, ""); if (s === before) break; }
  return s.length >= 8 ? s.charAt(0).toUpperCase() + s.slice(1) : t;
};
const clean = (v, n) => String(v == null ? "" : v).replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, n);
const today = () => new Date().toISOString().slice(0, 10);
// Daily usage totals, one KV key per UTC day ("u:YYYY-MM-DD"), kept 400 days. Counts only. KV writes are not atomic,
// so two pings in the same instant can occasionally count as one: fine for a trend report.
const USAGE_DECKS = ["mind", "movement", "calm", "nourish", "sleep", "connect"];
async function bump(env, f) {
  try {
    const key = "u:" + today(), u = (await getJson(env, key)) || {};
    for (const [k, v] of Object.entries(f)) {
      if (v && typeof v === "object") { u[k] = u[k] || {}; for (const [a, b] of Object.entries(v)) u[k][a] = (u[k][a] || 0) + b; }
      else u[k] = (u[k] || 0) + v;
    }
    await env.SENSEE.put(key, JSON.stringify(u), { expirationTtl: 400 * 86400 });
  } catch (e) { console.error("usage bump failed:", e && e.message); }
}
function randomId(n) {
  const bytes = new Uint8Array(n); crypto.getRandomValues(bytes);
  let s = ""; for (const b of bytes) s += ID_CHARS[b % ID_CHARS.length]; return s;
}
async function sha(s) { return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))); }
const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, "0")).join("");
async function hashSecret(pid, secret) { return hex(await sha(pid + ":" + secret)); }
function sameBytes(a, b) { if (a.length !== b.length) return false; let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0; }
async function isAdmin(token, env) {
  if (!env.ADMIN_TOKEN || !token) return false;
  return sameBytes(await sha(token), await sha(env.ADMIN_TOKEN));
}
async function practitioner(token, env) {
  const dot = token.indexOf(".");
  if (dot < 1) return null;
  const pid = token.slice(0, dot), secret = token.slice(dot + 1);
  const p = await getJson(env, "p:" + pid);
  if (!p || !p.active) return null;
  const given = await sha(pid + ":" + secret);
  const want = new Uint8Array((p.hash.match(/../g) || []).map((h) => parseInt(h, 16)));
  return sameBytes(given, want) ? { pid, name: p.name, clinic: p.clinic || "" } : null;
}

// ---------------------------------------------------------------- tasks: requests read by the small model, run on a timer
const TASK_TZ = "America/Halifax";           // admin's local time for schedules (override with a TASK_TZ variable)
const TASK_KINDS = ["usage_report", "reminder", "supply_check", "card_ideas", "help_alert", "practitioner_activity"];
const KIND_NAMES = { usage_report: "Usage report", reminder: "Reminder", supply_check: "Card supply check", card_ideas: "Card ideas", help_alert: "Need-help alert", practitioner_activity: "Practitioner activity" };
const TASK_AI_LIMIT = 40;
const WEEKDAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const DECK_TITLES = { mind: "Mind", movement: "Movement", calm: "Calm", nourish: "Nourish", sleep: "Sleep", connect: "Connect" };
function taskSystem(tz) {
  const now = Date.now(), p = tzParts(now, tz);
  const date = p.y + "-" + String(p.m).padStart(2, "0") + "-" + String(p.d).padStart(2, "0");
  return [
    "You turn an admin's request into one scheduled task for the Sensee wellness app. Reply with a single JSON object and nothing else.",
    'Fields: "kind": one of "usage_report" (summary of app usage: visits, cards done per deck, messages, reactions), "reminder" (a short note shown to the admin at a set time), "supply_check" (warn when a card deck is running out of fresh daily cards), "card_ideas" (draft new cards for a deck to approve), "help_alert" (list clients who tapped need help on a practitioner message), "practitioner_activity" (which practitioners sent messages and who has been quiet), or "unsupported" (anything else).',
    '"title": a short name under 50 characters. "freq": "hourly", "daily", "weekly" or "once". "time": 24-hour "HH:MM" in the admin\'s local time; use "08:00" if no time is given. "deck": for card_ideas, one of mind, movement, calm, nourish, sleep, connect, or "lowest" if not named. "email": true if the admin asks to be emailed.',
    '"weekday": a lowercase day name, only when freq is "weekly". "date": "YYYY-MM-DD", only when freq is "once"; work out dates like "tomorrow" or "next Friday" from today.',
    '"days": for usage_report, how many past days to cover, 1 to 30 (1 for daily, 7 for weekly if not said). "note": for reminder, the reminder text, under 200 characters. "reason": for unsupported, one short sentence.',
    "Today is " + WEEKDAYS[p.wd] + " " + date + " in the admin's time zone.",
    'Example: "weekly usage summary every Monday at 9am" -> {"kind":"usage_report","title":"Weekly usage summary","freq":"weekly","weekday":"monday","time":"09:00","days":7}',
  ].join(" ");
}
function normTask(j) {
  if (!j || !TASK_KINDS.includes(j.kind)) return null;
  const freq = ["hourly", "daily", "weekly", "once"].includes(j.freq) ? j.freq : "daily";
  const tm = /^\s*([01]?\d|2[0-3]):([0-5]\d)\s*$/.exec(String(j.time || "08:00"));
  if (!tm) return null;
  const t = { kind: j.kind, freq, time: tm[1].padStart(2, "0") + ":" + tm[2] };
  t.title = clean(j.title, 50) || KIND_NAMES[j.kind];
  if (freq === "weekly") { const w = typeof j.weekday === "number" ? j.weekday : WEEKDAYS.indexOf(String(j.weekday || "monday").toLowerCase().slice(0, 9)); t.weekday = w >= 0 && w <= 6 ? w : 1; }
  if (freq === "once") { if (!/^\d{4}-\d{2}-\d{2}$/.test(String(j.date || ""))) return null; t.date = j.date; }
  if (j.kind === "usage_report") { const d = parseInt(j.days, 10); t.days = d >= 1 && d <= 30 ? d : freq === "weekly" ? 7 : 1; }
  if (j.kind === "reminder") { t.note = clean(j.note, 200) || t.title; if (/https?:|www\./i.test(t.note)) return null; }
  if (j.kind === "card_ideas") t.deck = USAGE_DECKS.includes(j.deck) ? j.deck : "lowest";
  if (j.kind === "practitioner_activity") { const d = parseInt(j.days, 10); t.days = d >= 1 && d <= 30 ? d : 7; }
  if (j.email === true) t.email = true;
  if (!clean(j.title, 50)) t.title = KIND_NAMES[j.kind] + (t.deck && t.deck !== "lowest" ? ": " + DECK_TITLES[t.deck] : "");
  return t;
}
function describeTask(t) {
  const when = t.freq === "hourly" ? "Every hour at :" + t.time.slice(3) : t.freq === "daily" ? "Every day at " + t.time : t.freq === "weekly" ? "Every " + WEEKDAYS[t.weekday].replace(/^./, (c) => c.toUpperCase()) + " at " + t.time : "Once on " + t.date + " at " + t.time;
  return KIND_NAMES[t.kind] + ". " + when + (t.kind === "usage_report" || t.kind === "practitioner_activity" ? ", covering the last " + (t.days === 1 ? "day" : t.days + " days") : "") +
    (t.kind === "card_ideas" ? ", for " + (t.deck === "lowest" ? "the deck lowest on cards" : DECK_TITLES[t.deck]) : "") + (t.email ? ", also emailed" : "");
}
function tzParts(ms, tz) {
  const f = new Intl.DateTimeFormat("en-US", { timeZone: tz, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", weekday: "short", hourCycle: "h23" });
  const p = {}; for (const x of f.formatToParts(new Date(ms))) p[x.type] = x.value;
  return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute, wd: ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(p.weekday) };
}
function localToUtc(y, m, d, h, mi, tz) {
  const want = Date.UTC(y, m - 1, d, h, mi); let t = want;
  for (let i = 0; i < 3; i++) { const p = tzParts(t, tz); t += want - Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi); }
  return t;
}
const localText = (ms, tz) => new Date(ms).toLocaleString("en-CA", { timeZone: tz, weekday: "short", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function nextRun(t, after, tz) {
  const [h, mi] = t.time.split(":").map(Number);
  if (t.freq === "once") { const [y, m, d] = t.date.split("-").map(Number); const at = localToUtc(y, m, d, h, mi, tz); return at > after ? at : null; }
  const p = tzParts(after, tz);
  if (t.freq === "hourly") { let at = localToUtc(p.y, p.m, p.d, p.h, mi, tz); while (at <= after) at += 3600000; return at; }
  for (let k = 0; k < 9; k++) {
    const day = new Date(Date.UTC(p.y, p.m - 1, p.d + k));
    if (t.freq === "weekly" && day.getUTCDay() !== t.weekday) continue;
    const at = localToUtc(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), h, mi, tz);
    if (at > after) return at;
  }
  return null;
}
async function usageTotals(env, days) {
  const read = async (i) => { const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10); return { day: d, ...((await getJson(env, "u:" + d)) || {}) }; };
  const cur = [], prev = [];
  for (let i = 1; i <= days; i++) cur.push(await read(i));
  for (let i = days + 1; i <= days * 2; i++) prev.push(await read(i));
  const sum = (list) => {
    const s = { visits: 0, breaths: 0, games: 0, gameDeck: {}, done: 0, byDeck: {}, messages: 0, helpful: 0, tried: 0, help: 0, drafts: 0, suggestions: 0, approved: 0 };
    for (const u of list) {
      for (const k of ["visits", "breaths", "games", "messages", "drafts", "suggestions", "approved"]) s[k] += u[k] || 0;
      for (const [k, v] of Object.entries(u.done || {})) { s.byDeck[k] = (s.byDeck[k] || 0) + v; s.done += v; }
      for (const [k, v] of Object.entries(u.gameDeck || {})) s.gameDeck[k] = (s.gameDeck[k] || 0) + v;
      const r = u.reactions || {}; s.helpful += r.helpful || 0; s.tried += r.tried || 0; s.help += r.help || 0;
    }
    return s;
  };
  return { from: cur[cur.length - 1].day, to: cur[0].day, cur: sum(cur), prev: sum(prev) };
}
function usageLines(r) {
  const c = r.cur, p = r.prev, ch = (a, b) => (b ? (a >= b ? "+" : "") + Math.round(((a - b) / b) * 100) + "%" : a ? "new" : "same");
  const decks = USAGE_DECKS.map((d) => [DECK_TITLES[d], c.byDeck[d] || 0]).sort((a, b) => b[1] - a[1]);
  return [
    "Visits: " + c.visits + " (" + ch(c.visits, p.visits) + ")",
    "Cards done: " + c.done + " (" + ch(c.done, p.done) + ")" + (c.done ? ". Most: " + decks[0][0] + " " + decks[0][1] + ", least: " + decks[5][0] + " " + decks[5][1] : ""),
    "By deck: " + decks.map((d) => d[0] + " " + d[1]).join(", "),
    "Breathing sessions: " + c.breaths + " (" + ch(c.breaths, p.breaths) + ")",
    "Games started: " + c.games + " (" + ch(c.games, p.games) + ")" + (c.games ? ". By deck: " + USAGE_DECKS.filter((d) => c.gameDeck[d]).map((d) => DECK_TITLES[d] + " " + c.gameDeck[d]).join(", ") : ""),
    "Practitioner messages: " + c.messages + " (" + ch(c.messages, p.messages) + ")",
    "Client reactions: " + c.helpful + " helpful, " + c.tried + " tried it, " + c.help + " need help",
    "AI drafts " + c.drafts + ", card suggestions " + c.suggestions + ", cards approved " + c.approved,
  ];
}
async function runTask(env, t, tz, manual) {
  const rep = { id: randomId(8), task: t.id, title: t.title, created: Date.now(), when: localText(Date.now(), tz), kind: t.kind, summary: "", lines: [] };
  let quiet = false;   // scheduled checks with nothing to say don't file a report
  if (t.kind === "reminder") rep.summary = t.note;
  else if (t.kind === "supply_check") {
    const s = await supply(env, tz), low = s.filter((d) => d.left < SUPPLY_WARN);
    rep.lines = s.map((d) => d.name + ": " + (d.left === 0 ? "repeating now" : d.left + " fresh day" + (d.left === 1 ? "" : "s") + " left") + (d.left < SUPPLY_WARN ? (d.left < 7 ? " (urgent)" : " (low)") : ""));
    rep.summary = low.length ? low.map((d) => d.name).join(", ") + (low.length === 1 ? " needs" : " need") + " new cards soon. Approve more so clients keep getting something new." : "Every deck has at least " + SUPPLY_WARN + " days of fresh cards.";
    quiet = !low.length;
  } else if (t.kind === "card_ideas") {
    const s = await supply(env, tz), deck = t.deck && t.deck !== "lowest" ? t.deck : s.slice().sort((a, b) => a.left - b.left)[0].id;
    const res = await worker.fetch(new Request("https://internal/admin/cards/suggest", { method: "POST", headers: { Authorization: "Bearer " + env.ADMIN_TOKEN, "Content-Type": "application/json" }, body: JSON.stringify({ deck }) }), env, { waitUntil() {} });
    const data = await res.json().catch(() => ({}));
    const left = (s.find((d) => d.id === deck) || {}).left;
    if (!res.ok || !Array.isArray(data.cards)) rep.summary = "Couldn't draft cards for " + DECK_TITLES[deck] + " this time (" + (data.error || "error") + ").";
    else { rep.cards = { deck, list: data.cards }; rep.summary = data.cards.length + " new card ideas for " + DECK_TITLES[deck] + (left != null ? ", which has " + left + " fresh days left" : "") + ". Keep the good ones."; rep.lines = data.cards.map((c) => c[0] + ": " + c[1]); }
  } else if (t.kind === "help_alert") {
    const since = t.seen || t.created || 0, al = ((await getJson(env, "alerts")) || []).filter((a) => a.at > since);
    t.seen = Date.now();
    rep.lines = al.map((a) => localText(a.at, tz) + ": " + (a.to ? a.to + ", " : "a client of ") + a.from + " (" + (DECK_TITLES[a.deck] || a.deck) + " message)");
    rep.summary = al.length ? al.length + " \u201cneed help\u201d tap" + (al.length === 1 ? "" : "s") + " since the last check. Let the practitioner know so they can follow up." : "No \u201cneed help\u201d taps since the last check.";
    quiet = !al.length;
  } else if (t.kind === "practitioner_activity") {
    const days = t.days || 7, msgs = {}, helps = {};
    for (let i = 0; i < days; i++) { const u = (await getJson(env, "u:" + new Date(Date.now() - i * 86400000).toISOString().slice(0, 10))) || {};
      for (const [k, v] of Object.entries(u.byPid || {})) msgs[k] = (msgs[k] || 0) + v; for (const [k, v] of Object.entries(u.helpByPid || {})) helps[k] = (helps[k] || 0) + v; }
    const list = await env.SENSEE.list({ prefix: "p:" }), rows = [];
    for (const k of list.keys) { const p = await getJson(env, k.name), id = k.name.slice(2); if (p && p.active) rows.push({ name: p.name + (p.clinic ? " (" + p.clinic + ")" : ""), n: msgs[id] || 0, h: helps[id] || 0 }); }
    rows.sort((a, b) => b.n - a.n);
    const quietOnes = rows.filter((r) => !r.n);
    rep.period = "last " + days + " day" + (days === 1 ? "" : "s");
    rep.lines = rows.map((r) => r.name + ": " + r.n + " message" + (r.n === 1 ? "" : "s") + (r.h ? ", " + r.h + " need-help tap" + (r.h === 1 ? "" : "s") : ""));
    rep.summary = !rows.length ? "No active practitioners yet." : rows.length - quietOnes.length + " of " + rows.length + " practitioners sent messages in the " + rep.period + "." + (quietOnes.length ? " Quiet: " + quietOnes.map((r) => r.name).join(", ") + "." : "");
  } else {
    const r = await usageTotals(env, t.days || 1);
    rep.period = r.from === r.to ? r.from : r.from + " to " + r.to;
    rep.lines = usageLines(r);
    rep.summary = "Period " + rep.period + " (UTC days), compared with the " + (t.days === 1 ? "day" : t.days + " days") + " before: " + r.cur.visits + " visits and " + r.cur.done + " cards done.";
    if (env.AI) {
      try {
        const res = await env.AI.run(env.AI_MODEL || AI_MODEL, {
          messages: [
            { role: "system", content: "You write a two-sentence plain-language summary of a small wellness app's usage numbers for its owner. Use only the numbers given. Mention the biggest change. No advice, no lists, no links, no emojis." },
            { role: "user", content: "Period " + rep.period + ", compared with the same length of time just before.\n" + rep.lines.join("\n") },
          ], max_tokens: 140, temperature: 0.3,
        });
        const s = clean(String((res && (res.response || (res.choices && res.choices[0] && res.choices[0].message && res.choices[0].message.content))) || ""), 320);
        if (s.length > 20 && !/https?:|www\./i.test(s)) rep.summary = s;
      } catch (e) { console.error("report summary failed:", e && e.message); }
    }
  }
  if (quiet && !manual) return null;
  if (t.email) rep.emailed = await emailReport(env, rep);
  const list = (await getJson(env, "reports")) || [];
  list.unshift(rep);
  await env.SENSEE.put("reports", JSON.stringify(list.slice(0, 50)), { expirationTtl: 90 * 86400 });
  return rep;
}
async function runDueTasks(env) {
  const tz = env.TASK_TZ || TASK_TZ, now = Date.now();
  const tasks = (await getJson(env, "tasks")) || [];
  let changed = false;
  for (const t of tasks) {
    if (!t.active || !t.next || t.next > now) continue;
    try { await runTask(env, t, tz); t.lastOk = true; } catch (e) { t.lastOk = false; console.error("task failed:", t.id, e && e.message); }
    t.last = now; t.next = t.freq === "once" ? null : nextRun(t, now, tz); if (!t.next) t.active = false; changed = true;
  }
  if (changed) await env.SENSEE.put("tasks", JSON.stringify(tasks));
  if (new Date(now).getUTCMinutes() < 15 || changed) await env.SENSEE.put("cron:last", String(now));   // heartbeat about once an hour
}

// Reads the first {...} in a model answer, forgiving common slips (smart or single quotes, bare keys, trailing commas).
function looseJson(raw) {
  const m = /\{[\s\S]*\}/.exec(String(raw || "")); if (!m) return null;
  let s = m[0];
  try { return JSON.parse(s); } catch {}
  s = s.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
  if (!/"/.test(s)) s = s.replace(/'/g, '"');
  s = s.replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":').replace(/,\s*([}\]])/g, "$1");
  try { return JSON.parse(s); } catch { return null; }
}
// Backup reader for plain requests: "usage report every morning at 8", "weekly summary Mondays 9am", "remind me tomorrow at 4pm to approve cards".
function ruleTask(text, tz) {
  const s = " " + String(text).toLowerCase().replace(/\s+/g, " ") + " ";
  const kind = /\bremind/.test(s) ? "reminder" : /(need.?help|help tap|help alert|alert)/.test(s) ? "help_alert" : /(supply|running low|running out|stock|repeat)/.test(s) ? "supply_check"
    : /(card idea|new card|suggest|draft|write .*cards?|ideas)/.test(s) ? "card_ideas" : /(practitioner|who sent|inactive|quiet)/.test(s) ? "practitioner_activity"
    : /(report|summar|usage|stats|statistic|numbers|digest|activity|how many)/.test(s) ? "usage_report" : null;
  if (!kind) return null;
  const t = { kind };
  let tm = /\bat (\d{1,2})(?::(\d{2}))? ?(am|pm|a\.m\.|p\.m\.)?\b/.exec(s) || /\b(\d{1,2})(?::(\d{2}))? ?(am|pm|a\.m\.|p\.m\.)\b/.exec(s) || /\b(\d{1,2}):(\d{2})\b/.exec(s);
  if (tm) { let h = +tm[1] % 24; const ap = (tm[3] || "").replace(/\./g, ""); if (ap === "pm" && h < 12) h += 12; if (ap === "am" && h === 12) h = 0; t.time = String(h).padStart(2, "0") + ":" + (tm[2] || "00"); }
  else t.time = /noon|midday/.test(s) ? "12:00" : /evening/.test(s) ? "18:00" : /night/.test(s) ? "20:00" : /afternoon/.test(s) ? "14:00" : "08:00";
  const wd = WEEKDAYS.findIndex((d) => new RegExp("\\b" + d + "s?\\b").test(s));
  const p = tzParts(Date.now(), tz), ymd = (k) => { const d = new Date(Date.UTC(p.y, p.m - 1, p.d + k)); return d.toISOString().slice(0, 10); };
  const dk = USAGE_DECKS.find((d) => new RegExp("\\b" + d + "\\b").test(s)); if (kind === "card_ideas") t.deck = dk || "lowest";
  if (/hourly|every hour|each hour/.test(s)) t.freq = "hourly";
  else if (/every day|daily|each day|every (morning|evening|night|afternoon)|each (morning|evening)/.test(s)) t.freq = "daily";
  else if (/weekly|every week|each week/.test(s) || (wd >= 0 && /(every|each) /.test(s)) || (wd >= 0 && new RegExp(WEEKDAYS[wd] + "s\\b").test(s))) { t.freq = "weekly"; t.weekday = wd >= 0 ? wd : 1; }
  else if (/\btomorrow\b/.test(s)) { t.freq = "once"; t.date = ymd(1); }
  else if (/\b(today|tonight)\b/.test(s)) { t.freq = "once"; t.date = ymd(0); }
  else if (wd >= 0) {
    if (kind === "usage_report") { t.freq = "weekly"; t.weekday = wd; }
    else { t.freq = "once"; let k = (wd - p.wd + 7) % 7; if (k === 0) k = 7; t.date = ymd(k); }
  } else t.freq = kind === "reminder" ? "once" : "daily";
  if (t.freq === "once" && !t.date) t.date = ymd(0);
  if (kind === "usage_report" || kind === "practitioner_activity") {
    const d = /(\d{1,2}) ?days?\b/.exec(s);
    t.days = d ? +d[1] : /month/.test(s) ? 30 : t.freq === "weekly" || /week/.test(s) ? 7 : 1;
    if (kind === "practitioner_activity" && !d && !/month/.test(s)) t.days = 7;
    t.title = kind === "practitioner_activity" ? "Practitioner activity" : (t.freq === "weekly" ? "Weekly" : t.freq === "daily" ? "Daily" : "One-time") + " usage report";
  } else if (kind !== "reminder") {
    t.title = KIND_NAMES[kind] + (t.deck && t.deck !== "lowest" ? ": " + DECK_TITLES[t.deck] : "");
  } else {
    const tx = String(text).replace(/\s+/g, " "), n = /remind(?: me)?\b.*?\bto (.+)/i.exec(tx) || /remind(?: me)? (.+)/i.exec(tx);
    let note = (n ? n[1] : String(text)).replace(/\b(every|each|on|at|this|next|tomorrow|today|tonight)\b[^,.]*?(\d{1,2}(:\d{2})? ?(am|pm|a\.m\.|p\.m\.)?|day|week|morning|evening|night|afternoon|monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?\b/gi, "").replace(/\s+/g, " ").replace(/^[\s,.-]+|[\s,.-]+$/g, "");
    t.note = (note || String(text)).slice(0, 200); t.note = t.note.charAt(0).toUpperCase() + t.note.slice(1);
    t.title = ("Reminder: " + t.note).slice(0, 50);
  }
  return t;
}

// ---------------------------------------------------------------- card supply, the same rule as cards.js (SENSEE_DAILY.daysLeft)
// Built-in plain cards per deck in cards.js. Update these numbers if cards are added to or removed from cards.js.
const BASE_CARDS = { mind: 37, movement: 27, calm: 16, nourish: 28, sleep: 30, connect: 42 };
const FEED_EPOCH = Math.floor(Date.UTC(2026, 10, 23) / 864e5);   // first day of the daily feed, as in cards.js
const SUPPLY_WARN = 14;
async function supply(env, tz) {
  const pool = (await getJson(env, "cards")) || {}, p = tzParts(Date.now(), tz), day = Math.floor(Date.UTC(p.y, p.m - 1, p.d) / 864e5);
  return USAGE_DECKS.map((id) => {
    const extras = (pool[id] || []).filter((c) => Array.isArray(c) && !(c[2] && typeof c[2] === "object")).length;
    return { id, name: DECK_TITLES[id], left: Math.max(0, (BASE_CARDS[id] || 0) + extras - 1 - (day - FEED_EPOCH)) };
  });
}
// ---------------------------------------------------------------- ask your data: a compact fact sheet the small model answers from
const ASK_DAILY_LIMIT = 30;
const ASK_SYSTEM = [
  "You answer questions from the owner of a wellness app called Sensee. You are given DATA (counts from the app) and a QUESTION.",
  "Use only the DATA. Quote the real numbers. If the DATA does not cover the question, say so in one sentence and name what is missing.",
  "Do not invent numbers, causes or user details. If you suggest why something might be happening, say it is a guess.",
  "Keep it to 2 to 4 short sentences in plain, friendly language. No headings, no lists, no emojis.",
].join(" ");
async function askData(env, tz) {
  const lines = [], days = 14;
  const rows = [];
  for (let i = 1; i <= days; i++) { const d = new Date(Date.now() - i * 86400000).toISOString().slice(0, 10); rows.push({ day: d, ...((await getJson(env, "u:" + d)) || {}) }); }
  lines.push("Days are UTC, newest first. Counts are anonymous.");
  for (const u of rows) {
    const r = u.reactions || {}, dn = Object.entries(u.done || {}).map(([k, v]) => (DECK_TITLES[k] || k) + " " + v).join(", ");
    lines.push(u.day + ": visits " + (u.visits || 0) + "; cards done " + (dn || "none") + "; breathing sessions " + (u.breaths || 0) + "; games started " + (u.games || 0) + "; messages " + (u.messages || 0) + "; reactions helpful " + (r.helpful || 0) + ", tried " + (r.tried || 0) + ", need help " + (r.help || 0) + "; AI drafts " + (u.drafts || 0));
  }
  const w1 = await usageTotals(env, 7), w2 = await usageTotals(env, 14);
  lines.push("Last 7 days: " + usageLines(w1).join(" | "));
  lines.push("Last 14 days: " + usageLines(w2).join(" | "));
  try { lines.push("Fresh daily cards left per deck: " + (await supply(env, tz)).map((x) => x.name + " " + x.left).join(", ")); } catch (e) {}
  try {
    const msgs = {}, list = await env.SENSEE.list({ prefix: "p:" }), act = [];
    for (const u of rows) for (const [k, v] of Object.entries(u.byPid || {})) msgs[k] = (msgs[k] || 0) + v;
    for (const k of list.keys) { const pr = await getJson(env, k.name); if (pr && pr.active) act.push(pr.name + " " + (msgs[k.name.slice(2)] || 0)); }
    lines.push("Practitioner messages in the last 14 days: " + (act.join(", ") || "no active practitioners"));
  } catch (e) {}
  return { lines };
}
// ---------------------------------------------------------------- email (optional): needs a send_email binding named MAIL and a MAIL_FROM variable
async function emailReport(env, rep) {
  if (!env.MAIL || !env.MAIL_FROM) return false;
  try {
    const to = env.MAIL_TO || "sensitlabs@gmail.com", from = env.MAIL_FROM, domain = from.split("@")[1] || "sensee.ca";
    const b64 = (s) => { const b = new TextEncoder().encode(s); let bin = ""; for (const x of b) bin += String.fromCharCode(x); return btoa(bin); };
    const body = [rep.summary, "", ...rep.lines, "", "Sent " + rep.when + " by your Sensee task “" + rep.title + "”. Manage tasks on the Sensee admin page."].join("\r\n");
    const raw = ["From: Sensee <" + from + ">", "To: " + to, "Subject: =?UTF-8?B?" + b64("Sensee: " + rep.title) + "?=", "Date: " + new Date().toUTCString(),
      "Message-ID: <" + rep.id + "." + Date.now() + "@" + domain + ">", "MIME-Version: 1.0", "Content-Type: text/plain; charset=utf-8", "Content-Transfer-Encoding: base64", "",
      b64(body).replace(/.{76}/g, "$&\r\n")].join("\r\n");
    await env.MAIL.send(new EmailMessage(from, to, raw));
    return true;
  } catch (e) { console.error("email failed:", e && e.message); return false; }
}
