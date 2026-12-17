// Okuru（ブラウザどうしのファイル転送）用 Edge Function
// ・ice：送る側が使う通信経路（STUN／TURN）を返す。ログイン確認も兼ねる
//   ファイルの中身はここを通らない（端末どうしが WebRTC で直接やりとりする）
//
// 使う Secrets:
//   ALLOWED_EMAIL          … 送る側として使えるログイン用メールアドレス（ほかのアプリと共用・設定済み）
//   CF_TURN_KEY_ID         … （任意）Cloudflare の TURN キーID
//   CF_TURN_API_TOKEN      … （任意）上のキーの API トークン
//   ↑2つを入れると、STUNだけではつながらない回線（携帯回線どうし・会社のネットワークなど）でも
//     Cloudflare の中継サーバー経由で届くようになる。入れなければ STUN だけで動く

import { createClient } from "npm:@supabase/supabase-js@2";

const norm = (k: string) => k.toUpperCase().replace(/[^A-Z0-9]/g, "");
function env(name: string, ...aliases: string[]): string {
  const wanted = new Set([name, ...aliases].map(norm));
  for (const [k, v] of Object.entries(Deno.env.toObject())) {
    if (wanted.has(norm(k))) return v.trim().replace(/^["']|["']$/g, "").trim();
  }
  return "";
}
const ALLOWED_EMAIL = env("ALLOWED_EMAIL").toLowerCase();
const TURN_KEY_ID = env("CF_TURN_KEY_ID", "CLOUDFLARE_TURN_KEY_ID", "TURN_KEY_ID");
const TURN_TOKEN = env("CF_TURN_API_TOKEN", "CLOUDFLARE_TURN_API_TOKEN", "TURN_API_TOKEN", "CF_TURN_TOKEN");
const admin = createClient(Deno.env.get("SUPABASE_URL") ?? "", Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "", { auth: { persistSession: false } });

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, "Content-Type": "application/json; charset=utf-8" } });
class HttpError extends Error { constructor(public status: number, message: string) { super(message); } }

async function whoami(req: Request): Promise<string> {
  if (!ALLOWED_EMAIL) throw new HttpError(500, "ALLOWED_EMAIL が設定されていません");
  const jwt = (req.headers.get("Authorization") ?? "").replace(/^Bearer\s+/i, "");
  if (!jwt) throw new HttpError(401, "ログインしてください");
  const { data, error } = await admin.auth.getUser(jwt);
  if (error || !data?.user) throw new HttpError(401, "ログインの期限が切れました。もう一度ログインしてください");
  if ((data.user.email ?? "").toLowerCase() !== ALLOWED_EMAIL) throw new HttpError(403, "このアカウントでは送れません");
  return data.user.id;
}

const STUN = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];

// deno-lint-ignore no-explicit-any
function dropPort53(list: any[]) {
  // ブラウザは53番ポートの TURN を使えない（警告が出る）ので外す
  return list.map((s) => {
    const urls = (Array.isArray(s.urls) ? s.urls : [s.urls]).filter((u: string) => !/:53(\?|$)/.test(u));
    return { ...s, urls };
  }).filter((s) => s.urls.length);
}

async function ice() {
  if (!TURN_KEY_ID || !TURN_TOKEN) return { iceServers: STUN, turn: false };
  try {
    const r = await fetch(`https://rtc.live.cloudflare.com/v1/turn/keys/${TURN_KEY_ID}/credentials/generate-ice-servers`, {
      method: "POST",
      headers: { Authorization: `Bearer ${TURN_TOKEN}`, "Content-Type": "application/json" },
      body: JSON.stringify({ ttl: 6 * 3600 }),
    });
    if (!r.ok) { console.error("turn", r.status, (await r.text()).slice(0, 300)); return { iceServers: STUN, turn: false }; }
    const d = await r.json();
    const list = Array.isArray(d.iceServers) ? d.iceServers : d.iceServers ? [d.iceServers] : [];
    return { iceServers: [...STUN, ...dropPort53(list)], turn: list.length > 0 };
  } catch (e) {
    console.error("turn", e);
    return { iceServers: STUN, turn: false };
  }
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "POST only" }, 405);
  try {
    // deno-lint-ignore no-explicit-any
    const body: any = await req.json().catch(() => ({}));
    // 設定確認用：TURNのキーが入っていて使えるかを「はい／いいえ」だけ返す（キーや資格情報は返さない）
    if (body.action === "check") {
      const r = await ice();
      return json({ keys: !!(TURN_KEY_ID && TURN_TOKEN), turn: r.turn });
    }
    await whoami(req);
    switch (body.action) {
      case "ice": return json(await ice());
      default: return json({ error: "unknown action" }, 400);
    }
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    console.error(e);
    return json({ error: e instanceof Error ? e.message : String(e) }, status);
  }
});
