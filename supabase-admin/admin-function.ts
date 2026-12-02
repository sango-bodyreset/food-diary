// Food Diary 管理ページ用の窓口（Supabase Edge Function）
// らむさん（ADMIN_EMAIL に登録したメールアドレス）だけが、みんなの記録を「見る」ことができます。
// 書き換え・削除の機能はありません。
import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...cors, "Content-Type": "application/json" } });

const jst = (ms = Date.now()) => new Date(ms + 9 * 3600e3).toISOString().slice(0, 10);
const addDays = (d: string, n: number) => jst(Date.parse(d + "T00:00:00Z") - 9 * 3600e3 + n * 86400e3);
// deno-lint-ignore no-explicit-any
const hasMeals = (d: any) => !!d && !!d.meals && Object.values(d.meals).some((a) => Array.isArray(a) && a.length > 0);

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const url = Deno.env.get("SUPABASE_URL")!;
  const service = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!;
  const allow = (Deno.env.get("ADMIN_EMAIL") || "").toLowerCase().split(",").map((s) => s.trim()).filter(Boolean);
  if (!allow.length) return json({ error: "no_admin_email" }, 500);

  // ログインしている人が、らむさん本人か確認
  const admin = createClient(url, service);
  const token = (req.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  const { data: { user } } = await admin.auth.getUser(token);
  if (!user) return json({ error: "unauthorized" }, 401);
  if (!allow.includes((user.email || "").toLowerCase())) return json({ error: "forbidden" }, 403);

  // deno-lint-ignore no-explicit-any
  let body: any = {};
  try { body = await req.json(); } catch { /* 空でもよい */ }
  const today = jst();
  const month = today.slice(0, 7);

  if (body.action === "export" && body.id) {
    const { data: row } = await admin.from("fd_state").select("data").eq("user_id", body.id).maybeSingle();
    return json({ data: row?.data || null });
  }

  if (body.action === "user" && body.id) {
    const { data: row } = await admin.from("fd_state").select("user_id,email,nickname,updated_at,data").eq("user_id", body.id).maybeSingle();
    const { data: use } = await admin.from("fd_usage").select("day,count").eq("user_id", body.id).gte("day", addDays(today, -30));
    const s = row?.data || {};
    const from = addDays(today, -30);
    // deno-lint-ignore no-explicit-any
    const days: Record<string, any> = {};
    Object.keys(s.days || {}).filter((k) => k >= from && k <= today).forEach((k) => {
      const d = s.days[k];
      days[k] = { meals: d.meals || {}, advice: d.advice || "", weight: d.weight ?? null };
    });
    return json({
      today, email: row?.email || "", nickname: row?.nickname || "", updated_at: row?.updated_at || null,
      tgt: s.tgt || null, days, chat: (s.chat || []).slice(-30), savedMenus: (s.savedMenus || []).slice(-30),
      reports: s.reports || {}, usage: use || [],
    });
  }

  // 一覧
  const users: { id: string; email?: string; created_at?: string }[] = [];
  for (let page = 1; page < 20; page++) {
    const { data, error } = await admin.auth.admin.listUsers({ page, perPage: 200 });
    if (error || !data?.users?.length) break;
    data.users.forEach((u) => users.push({ id: u.id, email: u.email, created_at: u.created_at }));
    if (data.users.length < 200) break;
  }
  const { data: rows } = await admin.from("fd_state").select("user_id,email,nickname,updated_at,data");
  const { data: use } = await admin.from("fd_usage").select("user_id,day,count").gte("day", month + "-01");
  // deno-lint-ignore no-explicit-any
  const byId: Record<string, any> = {};
  (rows || []).forEach((r) => (byId[r.user_id] = r));
  const from7 = addDays(today, -6);
  const list = users.map((u) => {
    const r = byId[u.id];
    const ds = r?.data?.days || {};
    const rec = Object.keys(ds).filter((k) => k <= today && hasMeals(ds[k])).sort();
    const mine = (use || []).filter((x) => x.user_id === u.id);
    return {
      id: u.id,
      email: r?.email || u.email || "",
      nickname: r?.nickname || r?.data?.profile?.nick || "",
      created_at: u.created_at,
      last: rec.length ? rec[rec.length - 1] : null,
      days7: rec.filter((k) => k >= from7).length,
      today: mine.filter((x) => x.day === today).reduce((a, x) => a + x.count, 0),
      month: mine.reduce((a, x) => a + x.count, 0),
      recToday: rec.includes(today),
    };
  });
  return json({ today, list });
});
