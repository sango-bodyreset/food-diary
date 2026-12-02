// Food Diary Web版：Claudeを呼び出すサーバー側のプログラム（Supabase Edge Function）
// アプリから届いた質問を、Claude API に送って答えを返します。
// APIの鍵はここ（サーバー）にだけ置くので、アプリの利用者からは見えません。
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const apiKey = Deno.env.get("ANTHROPIC_API_KEY");
  const model = Deno.env.get("CLAUDE_MODEL") || "claude-sonnet-5-5";
  const dailyLimit = Number(Deno.env.get("DAILY_LIMIT") || "60");
  if (!apiKey) return json({ error: "no_api_key" }, 500);

  // ログインしている受講生か確認
  const admin = createClient(url, service);
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: { user } } = await admin.auth.getUser(token);
  if (!user) return json({ error: "unauthorized" }, 401);

  // 1人1日の回数の上限（日本時間で数える）
  const day = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 10);
  const { data: u } = await admin.from("fd_usage").select("count").eq("user_id", user.id).eq("day", day).maybeSingle();
  const used = u?.count ?? 0;
  if (used >= dailyLimit) return json({ error: "daily_limit" }, 429);
  await admin.from("fd_usage").upsert({ user_id: user.id, day, count: used + 1 });

  // アプリから届いた中身
  let body: { messages?: { role: string; content: string }[]; images?: { media_type: string; data: string }[] };
  try { body = await req.json(); } catch { return json({ error: "bad_json" }, 400); }
  const msgs = (body.messages || []).filter((m) => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string");
  if (!msgs.length || msgs[msgs.length - 1].role !== "user") return json({ error: "bad_messages" }, 400);
  const images = (body.images || []).slice(0, 5);

  // 最後の質問に写真をつける
  const messages = msgs.map((m, i) => {
    if (i === msgs.length - 1 && images.length) {
      return {
        role: "user",
        content: [
          ...images.map((im) => ({ type: "image", source: { type: "base64", media_type: im.media_type, data: im.data } })),
          { type: "text", text: m.content },
        ],
      };
    }
    return { role: m.role, content: m.content };
  });

  // 返事の前に「考える」時間をとらない設定（速く・安く・返事が途中で切れないように）
  // deno-lint-ignore no-explicit-any
  const thinking: any = /sonnet-5-5/.test(model) ? { type: "between_tools" } : /haiku-5-5/.test(model) ? { type: "disabled" } : undefined;
  const call = (withThinking: boolean) => fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": apiKey, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify(withThinking && thinking ? { model, max_tokens: 6000, messages, thinking } : { model, max_tokens: 6000, messages }),
  });
  let r = await call(true);
  if (r.status === 400 && thinking) {
    const t = await r.clone().text();
    if (/thinking/i.test(t)) r = await call(false); // この設定が使えないモデルのときは、設定なしでやり直す
  }
  if (r.status === 429 || r.status === 529) return json({ error: "busy" }, 429);
  if (!r.ok) return json({ error: "claude_error", status: r.status, detail: (await r.text()).slice(0, 500) }, 502);
  const out = await r.json();
  const text = (out.content || []).filter((c: { type: string }) => c.type === "text").map((c: { text: string }) => c.text).join("");
  return json({ text, stop: out.stop_reason || "" });
});
