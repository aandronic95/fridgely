// Traduce biblioteca publică de rețete în toate limbile aplicației.
// Fiecare rețetă e scrisă o dată, în limba bucătăriei ei; aici se creează copiile
// în celelalte limbi, cu același slug (aceeași poză), aceeași bucătărie și categorie.
//
// Rulează doar cât e pornit comutatorul admin_flags.translate_catalog (din SQL):
//   update admin_flags set enabled = true  where key = 'translate_catalog';
//   POST /functions/v1/translate-catalog  {"to":"ro","limit":24}  → {done, remaining}
//   update admin_flags set enabled = false where key = 'translate_catalog';
// Folosește aceleași chei AI ca funcția „ai” (Gemini întâi, apoi Claude).
import { createClient } from "npm:@supabase/supabase-js@2";

const GEMINI_KEY = Deno.env.get("GEMINI_API_KEY") ?? "";
const GEMINI_MODEL = Deno.env.get("GEMINI_MODEL") ?? "gemini-3.1-flash-lite";
const CLAUDE_KEY = Deno.env.get("ANTHROPIC_API_KEY") ?? "";
const CLAUDE_MODEL = Deno.env.get("AI_MODEL") ?? "claude-haiku-5-5";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

type Lang = "ro" | "en" | "it" | "es" | "de" | "fr";
const LANGS: Lang[] = ["ro", "en", "it", "es", "de", "fr"];
const LANG_NAME: Record<Lang, string> = {
  ro: "Romanian", en: "English", it: "Italian", es: "Spanish", de: "German", fr: "French",
};
// limba în care e scrisă originalul fiecărei bucătării
const NATIVE: Record<string, Lang> = { md: "ro", ro: "ro", intl: "en", it: "it", es: "es", de: "de", fr: "fr" };
// prețurile din bibliotecă sunt în moneda limbii (ca în funcția „ai”); curs aproximativ față de EUR
const PER_EUR: Record<Lang, number> = { ro: 5.0, en: 1.08, it: 1, es: 1, de: 1, fr: 1 };
// sufix când titlul tradus există deja în limba țintă (ex. „Shakshuka” din două bucătării)
const CUISINE_NAME: Record<Lang, Record<string, string>> = {
  ro: { md: "moldovenească", ro: "românească", intl: "internațională", it: "italiană", es: "spaniolă", de: "germană", fr: "franțuzească" },
  en: { md: "Moldovan", ro: "Romanian", intl: "international", it: "Italian", es: "Spanish", de: "German", fr: "French" },
  it: { md: "moldava", ro: "romena", intl: "internazionale", it: "italiana", es: "spagnola", de: "tedesca", fr: "francese" },
  es: { md: "moldava", ro: "rumana", intl: "internacional", it: "italiana", es: "española", de: "alemana", fr: "francesa" },
  de: { md: "moldauisch", ro: "rumänisch", intl: "international", it: "italienisch", es: "spanisch", de: "deutsch", fr: "französisch" },
  fr: { md: "moldave", ro: "roumaine", intl: "internationale", it: "italienne", es: "espagnole", de: "allemande", fr: "française" },
};

const tool = {
  name: "save_translations",
  description: "Save the translated recipes",
  input_schema: {
    type: "object",
    required: ["recipes"],
    properties: {
      recipes: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "title", "ingredients", "steps"],
          properties: {
            id: { type: "string" },
            title: { type: "string" },
            seo_description: { type: "string" },
            ingredients: {
              type: "array",
              items: { type: "object", required: ["name"], properties: { name: { type: "string" }, unit: { type: ["string", "null"] } } },
            },
            steps: { type: "array", items: { type: "string" } },
          },
        },
      },
    },
  },
};

function toGeminiSchema(s: any): any {
  if (Array.isArray(s)) return s.map(toGeminiSchema);
  if (!s || typeof s !== "object") return s;
  const out: any = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === "type") {
      const types = Array.isArray(v) ? v : [v];
      out.type = String(types.find((t) => t !== "null") ?? "string").toUpperCase();
      if (types.includes("null")) out.nullable = true;
    } else if (k === "properties") {
      out.properties = Object.fromEntries(Object.entries(v as object).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    } else if (k === "items") out.items = toGeminiSchema(v);
    else if (["required", "enum", "description"].includes(k)) out[k] = v;
  }
  return out;
}

async function ask(system: string, text: string): Promise<any> {
  if (GEMINI_KEY) {
    try {
      const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": GEMINI_KEY, "content-type": "application/json" },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: system }] },
          contents: [{ role: "user", parts: [{ text }] }],
          tools: [{ functionDeclarations: [{ name: tool.name, description: tool.description, parameters: toGeminiSchema(tool.input_schema) }] }],
          toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [tool.name] } },
          generationConfig: { maxOutputTokens: 8000, temperature: 0.2 },
        }),
      });
      if (!res.ok) throw new Error(`Gemini ${res.status}`);
      const data = await res.json();
      const call = data.candidates?.[0]?.content?.parts?.find((p: any) => p.functionCall)?.functionCall;
      if (call?.args) return call.args;
      throw new Error("Gemini fără date");
    } catch (e) {
      if (!CLAUDE_KEY) throw e;
    }
  }
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": CLAUDE_KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({
      model: CLAUDE_MODEL, max_tokens: 8000, system, tools: [tool],
      tool_choice: { type: "tool", name: tool.name },
      messages: [{ role: "user", content: [{ type: "text", text }] }],
    }),
  });
  if (!res.ok) throw new Error(`Claude ${res.status}`);
  const data = await res.json();
  const block = data.content?.find((b: any) => b.type === "tool_use");
  if (!block) throw new Error("Claude fără date");
  return block.input;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const db = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!);
  const body = await req.json().catch(() => ({}));

  // Mod „draft” (din adminul site-ului): traduce o rețetă și întoarce textele, fără să scrie nimic.
  // Doar pentru utilizatorii din tabela admins.
  if (body.mode === "draft") {
    const token = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
    const { data: u } = await db.auth.getUser(token);
    const uid = u?.user?.id;
    const { data: adm } = uid ? await db.from("admins").select("user_id").eq("user_id", uid).maybeSingle() : { data: null };
    if (!adm) return json({ error: "forbidden" }, 403);
    const from = body.from as Lang;
    const targets = ((body.to ?? LANGS) as Lang[]).filter((l) => LANGS.includes(l) && l !== from);
    const r = body.recipe ?? {};
    if (!LANGS.includes(from) || !r.title) return json({ error: "recipe" }, 400);
    const payload = {
      recipes: [{
        id: "r", title: r.title, seo_description: r.seo_description ?? "",
        ingredients: (r.ingredients ?? []).map((g: any) => ({ name: g.name, unit: g.unit ?? null })),
        steps: (r.steps ?? []).map((s: any) => (typeof s === "string" ? s : s.text)),
      }],
    };
    const out: Record<string, unknown> = {};
    await Promise.all(targets.map(async (to) => {
      const sys = `You translate a recipe into ${LANG_NAME[to]} for a cooking app and its website. ` +
        `Translate the title so a home cook who speaks only ${LANG_NAME[to]} understands it; world-famous dish names stay as they are, ` +
        `other regional names get a short ${LANG_NAME[to]} name followed by the original in parentheses. ` +
        `Translate seo_description as a natural meta description of at most 155 characters. ` +
        `Translate ingredient names and unit words, keep g, kg, ml, l. Keep the same number and order of ingredients and steps.`;
      try {
        const res = await ask(sys, `Source language: ${LANG_NAME[from]}.\n` + JSON.stringify(payload));
        const t = res?.recipes?.[0];
        if (t && t.ingredients?.length === payload.recipes[0].ingredients.length && t.steps?.length === payload.recipes[0].steps.length) {
          out[to] = { title: t.title, seo_description: t.seo_description ?? "", ingredients: t.ingredients, steps: t.steps };
        } else out[to] = { error: "nepotrivit" };
      } catch (e) { out[to] = { error: (e as Error).message }; }
    }));
    return json({ translations: out });
  }

  const { data: flag } = await db.from("admin_flags").select("enabled").eq("key", "translate_catalog").maybeSingle();
  if (!flag?.enabled) return json({ error: "closed" }, 403);

  const to = body.to as Lang;
  if (!LANGS.includes(to)) return json({ error: "to" }, 400);
  const limit = Math.min(Math.max(Number(body.limit) || 24, 1), 48);
  const batchSize = Math.min(Math.max(Number(body.batch) || 4, 1), 10);

  // ce există deja în limba țintă
  const have = new Set<string>();
  const titles = new Set<string>();
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("recipes").select("slug, title")
      .is("household_id", null).eq("lang", to).range(from, from + 999);
    if (error) return json({ error: error.message }, 500);
    data!.forEach((r) => { if (r.slug) have.add(r.slug); titles.add(r.title.toLowerCase()); });
    if (data!.length < 1000) break;
  }

  // originalele (fiecare în limba bucătăriei ei) care nu au încă traducere — întâi doar cheile, ca să nu consumăm CPU
  const keys: { slug: string; lang: Lang; cuisine: string }[] = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await db.from("recipes").select("slug, lang, cuisine")
      .is("household_id", null).not("slug", "is", null).not("cuisine", "is", null)
      .neq("lang", to).order("slug").range(from, from + 999);
    if (error) return json({ error: error.message }, 500);
    data!.forEach((r: any) => { if (NATIVE[r.cuisine] === r.lang && !have.has(r.slug)) keys.push(r); });
    if (data!.length < 1000) break;
  }
  const pick = keys.slice(0, limit);
  const work: any[] = [];
  for (const L of new Set(pick.map((k) => k.lang))) {
    const slugs = pick.filter((k) => k.lang === L).map((k) => k.slug);
    const { data, error } = await db.from("recipes")
      .select("slug, lang, cuisine, category, title, minutes, servings, cost_per_serving, ingredients, steps, image_url")
      .is("household_id", null).eq("lang", L).in("slug", slugs);
    if (error) return json({ error: error.message }, 500);
    work.push(...data!);
  }
  const todo = keys;

  const system =
    `You translate recipes into ${LANG_NAME[to]} for a cooking app. Use natural, everyday culinary ${LANG_NAME[to]}. ` +
    `Translate the title so a home cook who speaks only ${LANG_NAME[to]} understands what the dish is. ` +
    `Only world-famous names that are used as-is in ${LANG_NAME[to]} stay unchanged (e.g. Tiramisu, Paella, Pizza, Lasagna, Shakshuka, Hummus). ` +
    `For other regional dish names, write a short ${LANG_NAME[to]} name followed by the original name in parentheses, ` +
    `e.g. "Arme Ritter" → "French toast (Arme Ritter)" in English. ` +
    `Translate ingredient names and unit words (e.g. "pièce", "c. à soupe", "buc", "EL"), but keep metric symbols g, kg, ml, l unchanged. ` +
    `Keep every ingredient and every step, in the same order and the same count. Do not add notes. Return the same id for each recipe.`;

  const errors: string[] = [];
  let done = 0;
  const batches: any[][] = [];
  for (let i = 0; i < work.length; i += batchSize) batches.push(work.slice(i, i + batchSize));

  async function runBatch(batch: any[]) {
    const payload = batch.map((r) => ({
      id: r.slug,
      title: r.title,
      ingredients: (r.ingredients ?? []).map((g: any) => ({ name: g.name, unit: g.unit ?? null })),
      steps: (r.steps ?? []).map((s: any) => s.text),
    }));
    let out: any;
    try {
      out = await ask(system, `Source language: ${LANG_NAME[batch[0].lang as Lang]}.\n` + JSON.stringify({ recipes: payload }));
    } catch (e) {
      errors.push((e as Error).message);
      return;
    }
    for (const r of batch) {
      const t = (out?.recipes ?? []).find((x: any) => x.id === r.slug);
      const ing = r.ingredients ?? [], st = r.steps ?? [];
      if (!t || !t.title || t.ingredients?.length !== ing.length || t.steps?.length !== st.length) {
        errors.push(`nepotrivit: ${r.slug}`);
        continue;
      }
      let title = String(t.title).trim().slice(0, 120);
      if (titles.has(title.toLowerCase())) title = `${title} (${CUISINE_NAME[to][r.cuisine] ?? r.cuisine})`;
      const cost = r.cost_per_serving == null ? null
        : Math.round((Number(r.cost_per_serving) / PER_EUR[r.lang as Lang]) * PER_EUR[to] * 100) / 100;
      const row = {
        household_id: null, lang: to, slug: r.slug, cuisine: r.cuisine, category: r.category, origin: "public",
        title, minutes: r.minutes, servings: r.servings, cost_per_serving: cost, image_url: r.image_url,
        ingredients: ing.map((g: any, k: number) => ({
          name: String(t.ingredients[k].name || g.name), quantity: g.quantity ?? null,
          unit: g.unit == null ? null : (t.ingredients[k].unit ?? g.unit),
        })),
        steps: st.map((s: any, k: number) => ({ text: String(t.steps[k] || s.text), timer_seconds: s.timer_seconds ?? null })),
      };
      const { error } = await db.from("recipes").insert(row);
      if (error) errors.push(`${r.slug}: ${error.code ?? ""} ${error.message}`.slice(0, 160));
      else { done++; titles.add(title.toLowerCase()); }
    }
  }

  // toate loturile în paralel (max 8), ca să rămânem sub limita de timp a funcției
  await Promise.all(batches.map(runBatch));

  return json({ to, done, remaining: todo.length - done, errors: errors.slice(0, 8) });
});
