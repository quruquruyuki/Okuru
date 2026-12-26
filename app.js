// Okuru — ブラウザからブラウザへ、ファイルを直接送る
// ・送る側：ログイン（ALLOWED_EMAIL のアカウントだけ）→ ファイルを選ぶ → QRコード／6けたのコードを見せる
// ・受け取る側：ログイン不要。コードを入れる（またはQRを読む）→ 受け取る
// ・つなぐための短い合図だけ Supabase Realtime（broadcast）を通し、ファイルの中身は WebRTC で端末どうしを直接流れる
// ・?test=1 のときは同じブラウザ内の BroadcastChannel で合図をやりとりする（動作確認用）

const TEST = new URLSearchParams(location.search).has("test");
const CFG = window.OK_CONFIG;
const FN = "okuru";
let sb = null;
if (!TEST) {
  const { createClient } = await import("https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm");
  sb = createClient(CFG.url, CFG.key, { auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true } });
}

const $ = id => document.getElementById(id);
const app = $("app");
const MAX_TOTAL = 2 * 1024 ** 3;          // 最大2GB（受け取る側はメモリにためるため）
const SLICE = 4 * 1024 * 1024;            // ファイルを読む単位
const HIGH = 8 * 1024 * 1024;             // 送信待ちがこれを超えたら少し待つ
const STUN = [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }];

/* ================= util ================= */
function toast(msg, ms = 2600) { const t = $("toast"); t.textContent = msg; t.classList.add("on"); clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove("on"), ms); }
function esc(s) { return String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }
function size(n) { if (n < 1024) return `${n} B`; const u = ["KB", "MB", "GB"]; let i = -1; do { n /= 1024; i++; } while (n >= 1024 && i < 2); return `${n.toFixed(n < 10 ? 1 : 0)} ${u[i]}`; }
function speed(bps) { return bps > 0 ? `${size(bps)}/秒` : ""; }
function eta(sec) { if (!isFinite(sec) || sec <= 0) return ""; if (sec < 60) return `残り約${Math.ceil(sec)}秒`; return `残り約${Math.ceil(sec / 60)}分`; }
const rid = () => Math.random().toString(36).slice(2, 10);
const newCode = () => String(Math.floor(100000 + Math.random() * 900000));
function icon(type, name) {
  if (/^image\//.test(type)) return "🖼️"; if (/^video\//.test(type)) return "🎬"; if (/^audio\//.test(type)) return "🎵";
  if (/pdf/.test(type) || /\.pdf$/i.test(name)) return "📕"; if (/zip|compressed/.test(type)) return "🗜️";
  if (/sheet|excel|csv/.test(type) || /\.(xlsx?|csv)$/i.test(name)) return "📊";
  if (/presentation|powerpoint/.test(type) || /\.pptx?$/i.test(name)) return "📙";
  if (/word|document/.test(type) || /\.docx?$/i.test(name)) return "📘";
  return "📄";
}
function deviceName() {
  const u = navigator.userAgent;
  const d = /iPad/.test(u) || (/Macintosh/.test(u) && navigator.maxTouchPoints > 1) ? "iPad" : /iPhone/.test(u) ? "iPhone" : /Android/.test(u) ? "Android" : /Mac/.test(u) ? "Mac" : /Windows/.test(u) ? "Windows" : "ブラウザ";
  const b = /Edg\//.test(u) ? "Edge" : /CriOS|Chrome\//.test(u) ? "Chrome" : /FxiOS|Firefox/.test(u) ? "Firefox" : /Safari/.test(u) ? "Safari" : "";
  return b ? `${d}（${b}）` : d;
}
let wakeLock = null;
async function keepAwake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) { wakeLock = await navigator.wakeLock.request("screen"); wakeLock.addEventListener("release", () => { wakeLock = null; }); }
    if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {}
}
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible" && busy()) keepAwake(true); });
const busy = () => (H && [...H.peers.values()].some(p => p.state === "sending" || p.state === "connecting")) || (R && (R.state === "receiving" || R.state === "connecting"));
window.addEventListener("beforeunload", e => { if (H || busy()) { e.preventDefault(); e.returnValue = ""; } });

/* ================= 合図（シグナリング） ================= */
async function openSignal(room, onMsg) {
  if (TEST) {
    const bc = new BroadcastChannel("okuru-" + room);
    bc.onmessage = e => onMsg(e.data);
    return { send: m => bc.postMessage(m), close: () => bc.close() };
  }
  const ch = sb.channel("okuru-" + room, { config: { broadcast: { self: false } } });
  ch.on("broadcast", { event: "m" }, ({ payload }) => onMsg(payload));
  await new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error("接続サーバーにつながりませんでした")), 15000);
    ch.subscribe(st => {
      if (st === "SUBSCRIBED") { clearTimeout(t); res(); }
      else if (st === "CHANNEL_ERROR" || st === "TIMED_OUT") { clearTimeout(t); rej(new Error("接続サーバーにつながりませんでした")); }
    });
  });
  return { send: m => ch.send({ type: "broadcast", event: "m", payload: m }), close: () => sb.removeChannel(ch) };
}

// 送る側の通信経路（中継サーバーの設定があれば TURN も）。ログイン確認も兼ねる
async function getIce() {
  if (TEST) return [];
  const { data } = await sb.auth.getSession();
  let r;
  try {
    r = await fetch(`${CFG.url}/functions/v1/${FN}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${data.session?.access_token}`, apikey: CFG.key },
      body: JSON.stringify({ action: "ice" }),
    });
  } catch { return STUN; }
  if (r.status === 401 || r.status === 403) { let m = "このアカウントでは送れません"; try { m = (await r.json()).error || m; } catch {} throw new Error(m); }
  if (!r.ok) return STUN;
  try { const d = await r.json(); return Array.isArray(d.iceServers) && d.iceServers.length ? d.iceServers : STUN; } catch { return STUN; }
}

/* ================= 画面の切り替え ================= */
let user = null;
let view = "home";
const VIEWS = {};
function go(v) { view = v; VIEWS[v](); window.scrollTo(0, 0); }
function top(back = true) {
  return `<div class="top">
    <div class="logo"><img src="icons/icon-192.png?v=2" alt="" style="width:26px;height:26px;border-radius:7px">Okuru</div>
    <div>${back ? `<button class="link" data-act="home">トップ</button>` : ""}${!TEST && user && !back ? `<button class="link" data-act="logout">ログアウト</button>` : ""}</div>
  </div>`;
}
app.addEventListener("click", async e => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const a = b.dataset.act;
  if (a === "home") { if (H && !confirm("送るのをやめますか？")) return; if (R && R.state === "receiving" && !confirm("受け取りを中止しますか？")) return; endHost(); endRecv(); history.replaceState(null, "", location.pathname + location.search); go("home"); }
  if (a === "logout") { if (confirm("ログアウトしますか？")) await sb.auth.signOut(); }
  if (a === "toSend") { if (!user && !TEST) go("auth"); else go("send"); }
  if (a === "toRecv") go("recv");
});

/* ================= トップ ================= */
VIEWS.home = () => {
  app.innerHTML = `${top(false)}
  <h1>ファイルを、<br>ブラウザどうしで直接。</h1>
  <p class="desc">サーバーに置かずに、端末から端末へそのまま送ります。同じWi-Fiでも、別のネットワークどうしでも使えます。</p>
  <button class="big pri" data-act="toSend"><span>ファイルを送る<small>${user || TEST ? "選んでQRコードを見せるだけ" : "ログインが必要です"}</small></span><span>→</span></button>
  <button class="big sec" data-act="toRecv"><span>受け取る<small>コードを入れるか、QRコードを読みます（ログイン不要）</small></span><span>↗</span></button>
  <div class="feat">
    <div><b>中身はどこにも残らない</b><p>つなぐための短い合図だけサーバーを通り、ファイルは端末間を暗号化されて直接流れます。</p></div>
    <div><b>受け取る前に確認</b><p>相手が開くと送る側に通知。許可した端末にだけ送ります。必要ならPINもかけられます。</p></div>
    <div><b>大きなファイルも</b><p>写真・動画・PDFなどをまとめて最大2GBまで。</p></div>
  </div>`;
};

/* ================= ログイン ================= */
VIEWS.auth = () => {
  app.innerHTML = `${top()}
  <h1>ログイン</h1><p class="desc">送るにはログインしてください。受け取るだけならログインは要りません。</p>
  <form id="authForm" class="card">
    <input class="inp" id="email" type="email" placeholder="メールアドレス" autocomplete="email" required style="margin-bottom:10px">
    <input class="inp" id="password" type="password" placeholder="パスワード" autocomplete="current-password" required minlength="6">
    <p class="msg" id="authMsg"></p>
    <button class="btn full" id="authBtn">ログイン</button>
  </form>`;
  $("authForm").onsubmit = async e => {
    e.preventDefault();
    $("authBtn").disabled = true; $("authMsg").textContent = "";
    const { error } = await sb.auth.signInWithPassword({ email: $("email").value.trim(), password: $("password").value });
    $("authBtn").disabled = false;
    if (error) { $("authMsg").textContent = error.message.includes("Invalid login") ? "メールアドレスかパスワードが違います。" : "エラー：" + error.message; window.Motion?.shake($("authMsg").closest("form")||$("authMsg").parentElement); }
  };
};

/* ================= 送る ================= */
let picked = [];          // 選んだファイル
let opt = { pin: false, pinVal: "", auto: false };
let H = null;             // 送信中のルーム { room, sig, ice, files, peers: Map }

VIEWS.send = () => {
  if (H) return renderRoom();
  const total = picked.reduce((a, f) => a + f.size, 0);
  app.innerHTML = `${top()}
  <h1>ファイルを送る</h1>
  <div class="drop" id="drop"><b>ファイルを選ぶ</b>タップして選ぶか、ここにドラッグ</div>
  ${picked.length ? `<div class="card"><div class="row"><b>${picked.length}個のファイル</b><span class="small">合計 ${size(total)}</span></div>
    <ul class="files">${picked.map((f, i) => `<li><div class="ic" data-thumb="${i}">${icon(f.type, f.name)}</div><div class="nm"><div>${esc(f.name)}</div><span>${size(f.size)}</span></div><button class="x" data-rm="${i}" aria-label="外す">×</button></li>`).join("")}</ul></div>` : ""}
  <div class="card">
    <div class="row"><label for="optPin">PINをかける</label><label class="sw"><input type="checkbox" id="optPin" ${opt.pin ? "checked" : ""}><span></span></label></div>
    <div id="pinBox" class="${opt.pin ? "" : "hidden"}"><input class="inp" id="pinVal" inputmode="numeric" maxlength="8" placeholder="4〜8けたの数字" value="${esc(opt.pinVal)}"><p class="small">受け取る人にこのPINを口頭などで伝えてください。</p></div>
    <div class="row"><label for="optAuto">確認なしで送る</label><label class="sw"><input type="checkbox" id="optAuto" ${opt.auto ? "checked" : ""}><span></span></label></div>
    <p class="small" style="margin:0">オフのときは、相手が「受け取る」を押すたびにこの画面で許可します。</p>
  </div>
  <p class="msg" id="sendMsg">${total > MAX_TOTAL ? "合計が2GBを超えています。ファイルを減らしてください。" : ""}</p>
  <button class="btn full" id="startBtn" ${!picked.length || total > MAX_TOTAL ? "disabled" : ""}>送る準備をする</button>`;

  picked.forEach((f, i) => {
    if (!/^image\//.test(f.type) || f.size > 30e6) return;
    const u = URL.createObjectURL(f); const el = app.querySelector(`[data-thumb="${i}"]`);
    if (el) el.innerHTML = `<img src="${u}" alt="">`;
  });
  const drop = $("drop");
  drop.onclick = () => $("picker").click();
  drop.ondragover = e => { e.preventDefault(); drop.classList.add("on"); };
  drop.ondragleave = () => drop.classList.remove("on");
  drop.ondrop = e => { e.preventDefault(); drop.classList.remove("on"); addFiles(e.dataTransfer.files); };
  app.querySelectorAll("[data-rm]").forEach(b => b.onclick = () => { picked.splice(+b.dataset.rm, 1); VIEWS.send(); });
  $("optPin").onchange = e => { opt.pin = e.target.checked; $("pinBox").classList.toggle("hidden", !opt.pin); if (opt.pin) $("pinVal").focus(); };
  $("pinVal").oninput = e => { e.target.value = e.target.value.replace(/\D/g, ""); opt.pinVal = e.target.value; };
  $("optAuto").onchange = e => { opt.auto = e.target.checked; };
  $("startBtn").onclick = startHost;
};
$("picker").onchange = e => { addFiles(e.target.files); e.target.value = ""; };
function addFiles(list) {
  for (const f of list) if (!picked.some(p => p.name === f.name && p.size === f.size && p.lastModified === f.lastModified)) picked.push(f);
  if (view === "send" && !H) VIEWS.send();
}

async function startHost() {
  if (opt.pin && !/^\d{4,8}$/.test(opt.pinVal)) { $("sendMsg").textContent = "PINは4〜8けたの数字にしてください。"; return; }
  const btn = $("startBtn"); btn.disabled = true; btn.textContent = "準備中…";
  try {
    const ice = await getIce();
    let room, sig;
    for (let k = 0; k < 4; k++) {        // 同じコードがほかで使われていないか確かめる
      room = TEST ? (new URLSearchParams(location.search).get("room") || newCode()) : newCode();
      const hostId = rid(); let taken = false;
      sig = await openSignal(room, m => { if (m.t === "here" && m.to === hostId) taken = true; else H && onHostMsg(m); });
      sig.send({ t: "who", from: hostId });
      await new Promise(r => setTimeout(r, TEST ? 150 : 700));
      if (!taken) break;
      sig.close(); sig = null;
    }
    if (!sig) throw new Error("コードを作れませんでした。もう一度お試しください");
    H = { room, sig, ice, files: picked.slice(), peers: new Map(), pin: opt.pin ? opt.pinVal : "", auto: opt.auto, name: deviceName() };
    renderRoom();
  } catch (e) {
    btn.disabled = false; btn.textContent = "送る準備をする";
    $("sendMsg").textContent = e.message;
  }
}
function endHost() {
  if (!H) return;
  try { H.sig.send({ t: "bye", from: "host" }); } catch {}
  for (const p of H.peers.values()) closePeer(p);
  try { H.sig.close(); } catch {}
  H = null; keepAwake(false);
}
const recvUrl = () => `${location.origin}${location.pathname}${TEST ? location.search : ""}#r=${H.room}`;

function renderRoom() {
  const total = H.files.reduce((a, f) => a + f.size, 0);
  app.innerHTML = `${top()}
  <h1>受け取る人に見せる</h1>
  <p class="desc">相手のカメラでQRコードを読むか、Okuruの「受け取る」でコードを入れてもらいます。</p>
  <div class="card center">
    <div class="qr" id="qr"></div>
    <div class="code">${H.room.slice(0, 3)} ${H.room.slice(3)}</div>
    <p class="small" style="margin:0 0 10px">${H.files.length}個・${size(total)}${H.pin ? "・PINあり" : ""}${H.auto ? "・確認なし" : ""}</p>
    <div class="btns" style="margin-top:0"><button class="btn ghost" id="copyLink">リンクをコピー</button>${navigator.share ? `<button class="btn ghost" id="shareLink">リンクを共有</button>` : ""}</div>
  </div>
  <h2>受け取る端末</h2>
  <div id="peers"></div>
  <p class="small">送り終わるまでこの画面を開いたままにしてください。ほかの端末にも続けて送れます。</p>
  <button class="btn full bad" data-act="home" style="margin-top:8px">終了する</button>`;
  try {
    const q = qrcode(0, "M"); q.addData(recvUrl()); q.make();
    $("qr").innerHTML = q.createSvgTag({ cellSize: 6, margin: 2, scalable: true });
  } catch { $("qr").innerHTML = ""; }
  $("copyLink").onclick = async () => { try { await navigator.clipboard.writeText(recvUrl()); toast("リンクをコピーしました"); } catch { prompt("このリンクをコピーしてください", recvUrl()); } };
  if ($("shareLink")) $("shareLink").onclick = () => navigator.share({ title: "Okuru", text: `ファイルを送ります（コード ${H.room}）`, url: recvUrl() }).catch(() => {});
  renderPeers();
}
function renderPeers() {
  const box = $("peers"); if (!box || !H) return;
  const ps = [...H.peers.values()].filter(p => p.state !== "viewing" || Date.now() - p.seen < 60000);
  if (!ps.length) { box.innerHTML = `<div class="peer small center">まだ誰も開いていません</div>`; return; }
  const label = { viewing: ["開いています", ""], ask: ["受け取りを希望", ""], connecting: ["接続中…", ""], sending: ["送信中", ""], done: ["送信完了", "ok"], failed: ["失敗", "bad"], denied: ["断りました", "bad"], cancelled: ["相手が中止", "bad"] };
  box.innerHTML = ps.map(p => {
    const [l, c] = label[p.state] || [p.state, ""];
    const pct = p.total ? Math.min(100, p.sent / p.total * 100) : 0;
    return `<div class="peer"><div class="h"><b>${esc(p.name)}</b><span class="pill ${c}">${l}</span></div>
      ${p.state === "ask" ? `<div class="btns"><button class="btn bad" data-deny="${p.id}">断る</button><button class="btn ok" data-allow="${p.id}">許可して送る</button></div>` : ""}
      ${["sending", "done", "connecting"].includes(p.state) ? `<div class="bar ${p.state === "done" ? "ok" : ""}"><i id="pb-${p.id}" style="width:${p.state === "done" ? 100 : pct}%"></i></div><div class="small" id="pt-${p.id}">${p.state === "done" ? `${size(p.total)} を送りました` : progressText(p)}</div>` : ""}
      ${p.err ? `<p class="msg">${esc(p.err)}</p>` : ""}
    </div>`;
  }).join("");
  box.querySelectorAll("[data-allow]").forEach(b => b.onclick = () => allow(b.dataset.allow));
  box.querySelectorAll("[data-deny]").forEach(b => b.onclick = () => { const p = H.peers.get(b.dataset.deny); if (!p) return; p.state = "denied"; H.sig.send({ t: "reject", to: p.id, from: "host", reason: "送る側が断りました" }); renderPeers(); });
}
function progressText(p) {
  if (p.state === "connecting") return "相手の端末とつないでいます…";
  const el = (performance.now() - p.start) / 1000, bps = el > 0.5 ? p.sent / el : 0;
  return `${size(p.sent)} / ${size(p.total)}　${speed(bps)}　${eta((p.total - p.sent) / bps)}`;
}
function tickPeer(p) {
  if (p._raf) return;
  p._raf = setTimeout(() => {
    p._raf = null;
    const b = $("pb-" + p.id), t = $("pt-" + p.id);
    if (b) b.style.width = `${Math.min(100, p.sent / p.total * 100)}%`;
    if (t && p.state === "sending") t.textContent = progressText(p);
  }, 200);
}

function onHostMsg(m) {
  if (!H || !m || m.from === "host") return;
  if (m.t === "who") { H.sig.send({ t: "here", to: m.from, from: "host" }); return; }
  if (m.to && m.to !== "host") return;
  let p = H.peers.get(m.from);
  if (m.t === "hello") {
    if (!p) { p = { id: m.from, name: String(m.name || "端末").slice(0, 40), state: "viewing", sent: 0, total: 0, tries: 0, cands: [] }; H.peers.set(p.id, p); }
    p.seen = Date.now();
    H.sig.send({ t: "info", to: p.id, from: "host", sender: H.name, pin: !!H.pin, files: H.files.map(f => ({ name: f.name, size: f.size, type: f.type })) });
    renderPeers(); return;
  }
  if (!p) return;
  if (m.t === "request") {
    if (!["viewing", "failed", "cancelled", "ask"].includes(p.state)) return;
    if (H.pin) {
      if (p.tries >= 5) { H.sig.send({ t: "reject", to: p.id, from: "host", reason: "PINを5回まちがえたため受け取れません" }); return; }
      if (String(m.pin || "") !== H.pin) { p.tries++; H.sig.send({ t: "badpin", to: p.id, from: "host" }); return; }
    }
    p.err = "";
    if (H.auto) allow(p.id);
    else { p.state = "ask"; renderPeers(); notify(`${p.name} が受け取りを希望しています`); }
    return;
  }
  if (m.t === "answer" && p.pc) {
    p.pc.setRemoteDescription(m.sdp).then(() => { for (const c of p.cands.splice(0)) p.pc.addIceCandidate(c).catch(() => {}); }).catch(err => failPeer(p, "接続できませんでした：" + err.message));
    return;
  }
  if (m.t === "cand" && p.pc) {
    if (p.pc.remoteDescription) p.pc.addIceCandidate(m.c).catch(() => {}); else p.cands.push(m.c);
    return;
  }
  if (m.t === "cancel") { if (p.state !== "done") { closePeer(p); p.state = "cancelled"; renderPeers(); } }
}
function notify(msg) { toast(msg, 4000); try { navigator.vibrate?.(200); } catch {} }

async function allow(id) {
  const p = H?.peers.get(id); if (!p) return;
  closePeer(p);
  p.state = "connecting"; p.total = H.files.reduce((a, f) => a + f.size, 0); p.sent = 0; p.cands = [];
  renderPeers(); keepAwake(true);
  const pc = new RTCPeerConnection({ iceServers: H.ice });
  const dc = pc.createDataChannel("f", { ordered: true });
  dc.binaryType = "arraybuffer";
  p.pc = pc; p.dc = dc;
  pc.onicecandidate = e => { if (e.candidate) H?.sig.send({ t: "cand", to: p.id, from: "host", c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" && p.state !== "done") failPeer(p, "相手の端末とつながりませんでした。別のネットワーク同士だと、通信環境によってはつながらないことがあります。"); };
  p.timer = setTimeout(() => { if (p.state === "connecting") failPeer(p, "時間内につながりませんでした。もう一度「受け取る」を押してもらってください。"); }, 30000);
  dc.onopen = () => { clearTimeout(p.timer); sendFiles(p).catch(err => { if (p.state === "sending") failPeer(p, "送信が途中で止まりました：" + err.message); }); };
  dc.onmessage = e => { if (typeof e.data === "string" && JSON.parse(e.data).k === "fin") { p.state = "done"; p.sent = p.total; renderPeers(); toast(`${p.name} に送りました`); setTimeout(() => closePeer(p), 1500); if (!busy()) keepAwake(false); } };
  dc.onclose = () => { if (p.state === "sending") failPeer(p, "相手との接続が切れました"); };
  const offer = await pc.createOffer();
  await pc.setLocalDescription(offer);
  H.sig.send({ t: "offer", to: p.id, from: "host", sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp }, ice: H.ice });
}
function failPeer(p, msg) { closePeer(p); p.state = "failed"; p.err = msg; renderPeers(); if (!busy()) keepAwake(false); }
function closePeer(p) { clearTimeout(p.timer); try { p.dc?.close(); } catch {} try { p.pc?.close(); } catch {} p.dc = p.pc = null; }

function waitLow(dc) {
  return new Promise((res, rej) => {
    const done = () => { clearInterval(iv); dc.removeEventListener("bufferedamountlow", done); dc.readyState === "open" ? res() : rej(new Error("接続が切れました")); };
    const iv = setInterval(() => { if (dc.readyState !== "open" || dc.bufferedAmount <= dc.bufferedAmountLowThreshold) done(); }, 250);
    dc.addEventListener("bufferedamountlow", done);
  });
}
async function sendFiles(p) {
  const dc = p.dc, pc = p.pc;
  p.state = "sending"; p.start = performance.now(); renderPeers();
  const chunk = Math.max(16384, Math.min(65536, pc.sctp?.maxMessageSize || 65536));
  dc.bufferedAmountLowThreshold = 1024 * 1024;
  for (let i = 0; i < H.files.length; i++) {
    const f = H.files[i];
    dc.send(JSON.stringify({ k: "file", i, name: f.name, size: f.size, type: f.type }));
    for (let off = 0; off < f.size; off += SLICE) {
      const buf = await f.slice(off, off + SLICE).arrayBuffer();
      for (let o = 0; o < buf.byteLength; o += chunk) {
        if (dc.readyState !== "open") throw new Error("接続が切れました");
        if (dc.bufferedAmount > HIGH) await waitLow(dc);
        const part = buf.slice(o, o + chunk);
        dc.send(part); p.sent += part.byteLength; tickPeer(p);
      }
    }
    dc.send(JSON.stringify({ k: "end", i }));
  }
  dc.send(JSON.stringify({ k: "done" }));
}

/* ================= 受け取る ================= */
let R = null;   // { id, room, sig, state, info, pc, dc, files:[], cur, got, total, start, err }

VIEWS.recv = () => {
  if (R) return renderRecv();
  app.innerHTML = `${top()}
  <h1>受け取る</h1>
  <p class="desc">送る人の画面に出ている6けたのコードを入れてください。QRコードなら、iPhoneのカメラで読むだけでこの画面が開きます。</p>
  <form id="codeForm" class="card">
    <input class="inp code-inp" id="codeInp" inputmode="numeric" autocomplete="one-time-code" maxlength="7" placeholder="000000">
    <p class="msg" id="codeMsg"></p>
    <button class="btn full" id="codeBtn">つなぐ</button>
  </form>`;
  $("codeInp").oninput = e => { const v = e.target.value.replace(/\D/g, "").slice(0, 6); e.target.value = v; if (v.length === 6) join(v); };
  $("codeForm").onsubmit = e => { e.preventDefault(); const v = $("codeInp").value; if (v.length === 6) join(v); else $("codeMsg").textContent = "6けたのコードを入れてください"; };
  setTimeout(() => $("codeInp")?.focus(), 50);
};

async function join(room) {
  endRecv();
  R = { id: rid(), room, state: "finding", files: [], cands: [] };
  renderRecv();
  try {
    R.sig = await openSignal(room, onRecvMsg);
  } catch (e) { R.state = "error"; R.err = e.message; renderRecv(); return; }
  const me = R; let n = 0;
  const hello = () => { if (R !== me || me.state !== "finding") return; me.sig.send({ t: "hello", from: me.id, to: "host", name: deviceName() }); if (++n >= 6) { me.state = "error"; me.err = "このコードの送信が見つかりませんでした。コードを確かめるか、送る人に画面を開いたままにしてもらってください。"; renderRecv(); } else setTimeout(hello, 2000); };
  hello();
}
function endRecv() {
  if (!R) return;
  if (R.state !== "done" && R.state !== "error") try { R.sig?.send({ t: "cancel", from: R.id, to: "host" }); } catch {}
  try { R.dc?.close(); } catch {} try { R.pc?.close(); } catch {} try { R.sig?.close(); } catch {}
  for (const f of R.files) if (f.url) URL.revokeObjectURL(f.url);
  R = null; keepAwake(false);
}

function renderRecv() {
  const r = R; if (!r) return VIEWS.recv();
  let body = "";
  if (r.state === "finding") body = `<div class="card center"><div class="spin"></div>コード ${r.room} の送信を探しています…</div>`;
  else if (r.state === "error") body = `<div class="card"><p class="msg" style="margin:0">${esc(r.err)}</p><div class="btns"><button class="btn ghost" id="retry">コードを入れなおす</button></div></div>`;
  else if (r.state === "offered" || r.state === "waiting") {
    const t = r.info.files.reduce((a, f) => a + f.size, 0);
    body = `<div class="card"><div class="row"><b>${esc(r.info.sender)} から</b><span class="small">${r.info.files.length}個・${size(t)}</span></div>
      <ul class="files">${r.info.files.map(f => `<li><div class="ic">${icon(f.type, f.name)}</div><div class="nm"><div>${esc(f.name)}</div><span>${size(f.size)}</span></div></li>`).join("")}</ul></div>
      ${r.state === "offered" ? `
        ${r.info.pin ? `<input class="inp" id="pinInp" inputmode="numeric" maxlength="8" placeholder="PINを入力" style="margin-top:4px">` : ""}
        <p class="msg" id="recvMsg">${esc(r.err || "")}</p>
        ${t > 1.5 * 1024 ** 3 && /iPhone|iPad/.test(navigator.userAgent) ? `<p class="small">大きいので、iPhone・iPadではメモリ不足で止まることがあります。</p>` : ""}
        <div class="btns"><button class="btn ghost" data-act="home">断る</button><button class="btn" id="takeBtn">受け取る</button></div>`
      : `<div class="card center"><div class="spin"></div>送る人が許可するのを待っています…</div>`}`;
  }
  else if (r.state === "connecting" || r.state === "receiving") {
    const pct = r.total ? r.got / r.total * 100 : 0;
    body = `<div class="card"><div class="row"><b>${r.state === "connecting" ? "つないでいます…" : "受け取り中"}</b><span class="small">${esc(r.info.sender)} から</span></div>
      <div class="bar"><i id="rb" style="width:${pct}%"></i></div><div class="small" id="rt">${recvText()}</div>
      <p class="small">終わるまでこの画面を開いたままにしてください。</p></div>`;
  }
  else if (r.state === "done") {
    body = `<div class="card"><div class="row"><b>受け取りました</b><span class="pill ok">${r.files.length}個</span></div>
      <ul class="files">${r.files.map((f, i) => `<li><div class="ic">${/^image\//.test(f.type) ? `<img src="${f.url}" alt="">` : icon(f.type, f.name)}</div><div class="nm"><div>${esc(f.name)}</div><span>${size(f.size)}</span></div>
        <div class="act">${canShare(f) ? `<button data-share="${i}">共有</button>` : ""}<button data-save="${i}">保存</button></div></li>`).join("")}</ul>
      ${r.files.length > 1 ? `<div class="btns">${canShareAll() ? `<button class="btn ghost" id="shareAll">まとめて共有</button>` : ""}<button class="btn" id="saveAll">すべて保存</button></div>` : ""}
      <p class="small">写真・動画を「写真」アプリに入れるときは「共有」→「画像を保存」を使ってください。</p></div>
      <button class="btn full ghost" data-act="home">おわる</button>`;
  }
  app.innerHTML = `${top()}<h1>受け取る</h1>${body}`;
  if ($("retry")) $("retry").onclick = () => { endRecv(); VIEWS.recv(); };
  if ($("takeBtn")) $("takeBtn").onclick = () => {
    const pin = $("pinInp")?.value.trim() || "";
    if (r.info.pin && !pin) { $("recvMsg").textContent = "PINを入れてください"; return; }
    r.err = ""; r.state = "waiting"; renderRecv();
    r.sig.send({ t: "request", from: r.id, to: "host", pin });
  };
  app.querySelectorAll("[data-save]").forEach(b => b.onclick = () => save(r.files[+b.dataset.save]));
  app.querySelectorAll("[data-share]").forEach(b => b.onclick = () => share([r.files[+b.dataset.share]]));
  if ($("saveAll")) $("saveAll").onclick = async () => { for (const f of r.files) { save(f); await new Promise(s => setTimeout(s, 600)); } };
  if ($("shareAll")) $("shareAll").onclick = () => share(r.files);
}
function recvText() {
  const r = R; if (!r || r.state === "connecting") return "相手の端末とつないでいます…";
  const el = (performance.now() - r.start) / 1000, bps = el > 0.5 ? r.got / el : 0;
  return `${size(r.got)} / ${size(r.total)}　${speed(bps)}　${eta((r.total - r.got) / bps)}`;
}
const asFile = f => new File([f.blob], f.name, { type: f.type || "application/octet-stream" });
const canShare = f => { try { return !!navigator.canShare && navigator.canShare({ files: [asFile(f)] }); } catch { return false; } };
const canShareAll = () => { try { return !!navigator.canShare && navigator.canShare({ files: R.files.map(asFile) }); } catch { return false; } };
function save(f) { const a = document.createElement("a"); a.href = f.url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove(); }
async function share(list) { try { await navigator.share({ files: list.map(asFile) }); } catch (e) { if (e.name !== "AbortError") toast("共有できませんでした"); } }

function onRecvMsg(m) {
  const r = R; if (!r || !m || m.from === r.id) return;
  if (m.t === "bye" && r.state !== "done") { if (r.state === "receiving" || r.state === "connecting" || r.state === "offered" || r.state === "waiting") { r.state = "error"; r.err = "送る人が終了しました"; try { r.pc?.close(); } catch {} renderRecv(); keepAwake(false); } return; }
  if (m.to !== r.id) return;
  if (m.t === "info" && r.state === "finding") { r.info = m; r.state = "offered"; renderRecv(); return; }
  if (m.t === "badpin") { r.state = "offered"; r.err = "PINが違います"; renderRecv(); return; }
  if (m.t === "reject") { r.state = "error"; r.err = m.reason || "受け取れませんでした"; renderRecv(); return; }
  if (m.t === "offer") { answer(m).catch(err => { r.state = "error"; r.err = "接続できませんでした：" + err.message; renderRecv(); }); return; }
  if (m.t === "cand" && r.pc) { if (r.pc.remoteDescription) r.pc.addIceCandidate(m.c).catch(() => {}); else r.cands.push(m.c); }
}
async function answer(m) {
  const r = R;
  try { r.pc?.close(); } catch {}
  r.state = "connecting"; r.total = r.info.files.reduce((a, f) => a + f.size, 0); r.got = 0; r.files = []; r.cur = null;
  renderRecv(); keepAwake(true);
  const pc = new RTCPeerConnection({ iceServers: Array.isArray(m.ice) ? m.ice : STUN });
  r.pc = pc;
  pc.onicecandidate = e => { if (e.candidate) r.sig.send({ t: "cand", to: "host", from: r.id, c: e.candidate.toJSON() }); };
  pc.onconnectionstatechange = () => { if (pc.connectionState === "failed" && R === r && r.state !== "done") { r.state = "error"; r.err = "相手の端末とつながりませんでした。同じWi-Fiにつなぐと届きやすくなります。"; renderRecv(); keepAwake(false); } };
  pc.ondatachannel = e => {
    const dc = e.channel; dc.binaryType = "arraybuffer"; r.dc = dc;
    dc.onopen = () => { r.state = "receiving"; r.start = performance.now(); renderRecv(); };
    dc.onmessage = ev => onData(r, ev.data);
    dc.onclose = () => { if (R === r && r.state === "receiving") { r.state = "error"; r.err = "接続が途中で切れました"; renderRecv(); keepAwake(false); } };
  };
  await pc.setRemoteDescription(m.sdp);
  for (const c of r.cands.splice(0)) pc.addIceCandidate(c).catch(() => {});
  const ans = await pc.createAnswer();
  await pc.setLocalDescription(ans);
  r.sig.send({ t: "answer", to: "host", from: r.id, sdp: { type: pc.localDescription.type, sdp: pc.localDescription.sdp } });
}
function onData(r, d) {
  if (typeof d === "string") {
    const m = JSON.parse(d);
    if (m.k === "file") r.cur = { name: m.name, size: m.size, type: m.type, parts: [], got: 0 };
    else if (m.k === "end" && r.cur) {
      const blob = new Blob(r.cur.parts, { type: r.cur.type || "application/octet-stream" });
      r.files.push({ name: r.cur.name, size: blob.size, type: r.cur.type, blob, url: URL.createObjectURL(blob) });
      r.cur = null;
    } else if (m.k === "done") {
      r.dc.send(JSON.stringify({ k: "fin" }));
      r.state = "done"; renderRecv(); keepAwake(false);
      try { r.sig.close(); } catch {}
      setTimeout(() => { try { r.pc?.close(); } catch {} }, 2000);
    }
    return;
  }
  if (!r.cur) return;
  r.cur.parts.push(d); r.cur.got += d.byteLength; r.got += d.byteLength;
  if (!r._t) r._t = setTimeout(() => { r._t = null; const b = $("rb"), t = $("rt"); if (b) b.style.width = `${Math.min(100, r.got / r.total * 100)}%`; if (t) t.textContent = recvText(); }, 200);
}

/* ================= 起動 ================= */
function route() {
  const m = location.hash.match(/r=(\d{6})/);
  if (m) { go("recv"); join(m[1]); return true; }
  return false;
}
window.addEventListener("hashchange", () => { if (!H) route(); });
if (TEST) { user = { id: "test" }; if (!route()) go("home"); }
else {
  const { data } = await sb.auth.getSession();
  user = data.session?.user || null;
  if (!route()) go("home");
  sb.auth.onAuthStateChange((_ev, session) => {
    const u = session?.user || null;
    if (u?.id === user?.id) return;
    user = u;
    if (view === "auth" && user) go("send");
    else if (view === "home") go("home");
    else if (view === "send" && !user) { endHost(); go("home"); }
  });
}
