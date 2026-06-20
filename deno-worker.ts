const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
};

const subs = new Map();

const KOFI_TOKEN = Deno.env.get("KOFI_TOKEN") || "";
const ADMIN_TOKEN = Deno.env.get("ADMIN_TOKEN") || "";
const GROQ_API_KEY = Deno.env.get("GROQ_API_KEY") || "";

const GROQ_MODEL = "llama-3.3-70b-versatile";

function jsonResponse(obj: unknown, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { ...CORS_HEADERS, "Content-Type": "application/json" },
  });
}

async function callGroq(body: Record<string, unknown>): Promise<Response> {
  if (!GROQ_API_KEY) {
    return jsonResponse({ error: { message: "API key not configured on server." } }, 500);
  }

  const systemPrompt = (body.system as string) || "";
  const messages = (body.messages as Array<{ role: string; content: unknown }>) || [];

  // Build Groq messages array (OpenAI-compatible format)
  const groqMessages: Array<{ role: string; content: unknown }> = [];

  if (systemPrompt) {
    groqMessages.push({ role: "system", content: systemPrompt });
  }

  for (const msg of messages) {
    // Handle array content (image + text) — Groq vision supported
    if (Array.isArray(msg.content)) {
      const parts = msg.content.map((part: Record<string, unknown>) => {
        if (part.type === "text") {
          return { type: "text", text: part.text };
        } else if (part.type === "image") {
          const src = part.source as Record<string, string>;
          return {
            type: "image_url",
            image_url: {
              url: `data:${src.media_type};base64,${src.data}`,
            },
          };
        }
        return { type: "text", text: "" };
      });
      groqMessages.push({ role: msg.role === "assistant" ? "assistant" : "user", content: parts });
    } else {
      groqMessages.push({ role: msg.role === "assistant" ? "assistant" : "user", content: msg.content });
    }
  }

  const groqBody = {
    model: GROQ_MODEL,
    max_tokens: (body.max_tokens as number) || 1000,
    messages: groqMessages,
  };

  const upstream = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${GROQ_API_KEY}`,
    },
    body: JSON.stringify(groqBody),
  });

  const data = await upstream.json() as Record<string, unknown>;

  // Convert OpenAI-style response to Anthropic-style for frontend compatibility
  if (data.choices) {
    const choices = data.choices as Array<Record<string, unknown>>;
    const text = (choices[0]?.message as Record<string, unknown>)?.content as string || "";
    return jsonResponse({ content: [{ type: "text", text }] });
  }

  return jsonResponse(data, upstream.status);
}

Deno.serve(async (request: Request) => {
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { headers: CORS_HEADERS });
  }

  // ── POST /kofi-webhook ──────────────────────────────────────────
  if (url.pathname === "/kofi-webhook" && request.method === "POST") {
    let data: Record<string, string>;
    try {
      const form = await request.formData();
      const dataStr = form.get("data") as string;
      data = JSON.parse(dataStr);
    } catch {
      return new Response("Bad request", { status: 400, headers: CORS_HEADERS });
    }

    if (KOFI_TOKEN && data.verification_token !== KOFI_TOKEN) {
      return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
    }

    const email = (data.email || "").toLowerCase().trim();
    if (!email) return new Response("No email", { status: 400, headers: CORS_HEADERS });

    const tierName = (data.tier_name || "").toLowerCase();
    const amount = parseFloat(data.amount || "0");
    let plan = "premium";
    if (tierName.includes("basic")) plan = "basic";
    else if (tierName.includes("premium")) plan = "premium";
    else if (amount > 0 && amount < 9.99) plan = "basic";

    subs.set(email, {
      subscribed: true,
      plan,
      amount,
      type: data.type || "",
      kofi_transaction_id: data.kofi_transaction_id || "",
      updated: Date.now(),
    });

    return new Response("ok", { headers: CORS_HEADERS });
  }

  // ── POST /verify ────────────────────────────────────────────────
  if (url.pathname === "/verify" && request.method === "POST") {
    let body: { email?: string };
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ subscribed: false });
    }

    const email = (body.email || "").toLowerCase().trim();
    if (!email) return jsonResponse({ subscribed: false });

    const record = subs.get(email);
    if (!record) return jsonResponse({ subscribed: false });

    return jsonResponse(record);
  }

  // ── POST /admin/set ─────────────────────────────────────────────
  if (url.pathname === "/admin/set" && request.method === "POST") {
    let body: { token?: string; email?: string; subscribed?: boolean; plan?: string };
    try {
      body = await request.json();
    } catch {
      return new Response("Bad request", { status: 400, headers: CORS_HEADERS });
    }

    if (!ADMIN_TOKEN || body.token !== ADMIN_TOKEN) {
      return new Response("Unauthorized", { status: 401, headers: CORS_HEADERS });
    }

    const email = (body.email || "").toLowerCase().trim();
    if (!email) return new Response("No email", { status: 400, headers: CORS_HEADERS });

    const record = {
      subscribed: !!body.subscribed,
      plan: body.plan || "premium",
      type: "manual",
      updated: Date.now(),
    };
    subs.set(email, record);
    return jsonResponse({ ok: true, record });
  }

  // ── POST /ai ────────────────────────────────────────────────────
  if (url.pathname === "/ai" && request.method === "POST") {
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return jsonResponse({ error: { message: "Invalid JSON body." } }, 400);
    }
    return await callGroq(body);
  }

  return new Response("Not found", { status: 404, headers: CORS_HEADERS });
});
