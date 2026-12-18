// Owner-only assistant. Needs the secret ANTHROPIC_API_KEY in Supabase > Edge Functions > Secrets.
const cors = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info" };
const out = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { ...cors, "content-type": "application/json" } });
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const auth = req.headers.get("authorization") ?? "", apikey = req.headers.get("apikey") ?? "";
  const who = await fetch(Deno.env.get("SUPABASE_URL") + "/rest/v1/rpc/whoami", { method: "POST", headers: { authorization: auth, apikey, "content-type": "application/json" }, body: "{}" });
  if (!who.ok || !(await who.json())?.owner) return out({ code: "not_granted" }, 403);
  const key = Deno.env.get("ANTHROPIC_API_KEY");
  if (!key) return out({ code: "not_declared" }, 400);
  const { messages } = await req.json();
  if (!Array.isArray(messages) || JSON.stringify(messages).length > 60000) return out({ code: "invalid_request" }, 400);
  const turns: { role: string; content: string }[] = [];
  for (const m of messages) {
    const role = m.role === "assistant" ? "assistant" : "user", last = turns.at(-1);
    if (last?.role === role) last.content += "\n\n" + String(m.content); else turns.push({ role, content: String(m.content) });
  }
  const r = await fetch("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": key, "anthropic-version": "2023-06-01", "content-type": "application/json" }, body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 1500, messages: turns }) });
  if (!r.ok) return out({ code: r.status === 429 ? "rate_limited" : "upstream_error" }, 502);
  const j = await r.json();
  return out({ text: (j.content ?? []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("") });
});
