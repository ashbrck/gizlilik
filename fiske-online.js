/* Fiske Futbolu çevrimiçi oda: iki telefon, davet koduyla (CalmOver'daki mini-online.js'ten uyarlandı;
   hesap yerine anonim giriş ve takma ad kullanılır).
   Veritabanı: fiskeOdalar/{KOD} → { game: "fiske", hostUid, hostName, guestUid, guestName, createdAt,
                                   state: { ...oyuna özel..., updatedAt }, presence: { host, guest } }
   Odayı kuran "host", koda katılan "guest" olur. Oyun durumu yalnızca işlemle (transaction) değişir; iki taraf aynı anda yazsa da çakışmaz.
   Sayfalar: MiniOnline.mount({ el, game, initialState, onData, onLeave }) ile oda panelini kurar, MiniOnline.update(fn) ile durumu değiştirir. */
import { onAuthStateChanged } from "./vendor/firebase/firebase-auth.js";
import "./firebase.js";

const fb = window.FiskeFirebase;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const t = s => s;
const rRef = (code, path = "") => fb.ref(fb.database, `fiskeOdalar/${code}${path ? "/" + path : ""}`);

// Sunucu saati: maç ve atış süreleri iki telefonda aynı saatle ölçülür
let serverOffset = 0;
fb.onValue(fb.ref(fb.database, ".info/serverTimeOffset"), s => { serverOffset = Number(s.val()) || 0; }, () => {});
const serverNow = () => Date.now() + serverOffset;

let user = null;
const ready = new Promise(resolve => onAuthStateChanged(fb.auth, u => { user = u; resolve(); }));
let room = null;            // { code, role, stop, hook }
let ui = null;              // mount() ayarları ve panel öğeleri

function makeCode() {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, v => CODE_ALPHABET[v % CODE_ALPHABET.length]).join("");
}
const NAME_KEY = "fiske_takma_ad";
// Rakibe görünen takma ad: odaya girmeden önce yazılır, telefonda saklanır
function myName() {
  const raw = ui && ui.nameInput ? ui.nameInput.value : (localStorage.getItem(NAME_KEY) || "");
  const name = String(raw).replace(/\s+/g, " ").trim().slice(0, 18);
  if (name.length < 2) throw new Error("Önce rakibinin göreceği bir takma ad yaz (en az 2 harf).");
  localStorage.setItem(NAME_KEY, name);
  return name;
}
let giris = null;          // aynı anda iki istek iki ayrı anonim hesap açmasın
async function requireUser() {
  await ready;
  if (user) return;
  giris = giris || fb.girisYap().finally(() => { giris = null; });
  user = await giris;
}
// Firebase'in İngilizce izin hatasını anlaşılır hale getirir
function friendly(error) {
  const text = String((error && error.message) || error || "");
  if (/permission.denied|PERMISSION_DENIED/i.test(text)) return "Sunucu izin vermedi. Biraz sonra tekrar dene.";
  return text;
}

async function create(game, initialState) {
  const name = myName();
  await requireUser();
  await leave();
  let code = makeCode();
  for (let i = 0; i < 4; i++) {
    const s = await fb.get(rRef(code)).catch(() => null);
    if (!s || !s.exists()) break;
    code = makeCode();
  }
  await fb.set(rRef(code), {
    game, hostUid: user.uid, hostName: name, createdAt: Date.now(),
    state: { ...initialState, updatedAt: Date.now() }
  });
  attach(code, "host");
  return code;
}

async function join(game, rawCode) {
  const name = myName();
  await requireUser();
  const code = String(rawCode || "").trim().toUpperCase();
  if (!/^[A-Z0-9]{6}$/.test(code)) throw new Error("Davet kodu 6 harf ya da rakamdan oluşur.");
  await leave();
  let data;
  try { data = (await fb.get(rRef(code))).val(); }
  catch (error) {
    // Dolu odayı yalnızca içindeki iki oyuncu okuyabilir
    if (/permission/i.test(String(error && error.message))) throw new Error("Bu oda dolu.");
    throw error;
  }
  if (!data) throw new Error("Bu kodla bir oda bulunamadı.");
  if (data.game !== game) throw new Error("Bu kod başka bir oyuna ait.");
  if (data.hostUid === user.uid) { attach(code, "host"); return code; }
  if (data.guestUid && data.guestUid !== user.uid) throw new Error("Bu oda dolu.");
  if (!data.guestUid) await fb.update(rRef(code), { guestUid: user.uid, guestName: name });
  attach(code, "guest");
  return code;
}

function attach(code, role) {
  const pres = rRef(code, `presence/${role}`);
  fb.set(pres, true).catch(() => {});
  const hook = fb.onDisconnect(pres);
  hook.set(false).catch(() => {});
  const current = room = { code, role, stop: null, hook, bagli: null };     // ilk veri hemen gelebilir; oda önce kaydedilir
  chatSwitch();                                                 // sohbet lobiden oda sohbetine geçer
  // Bağlantı kopup gelince sunucu bizi "ayrıldı" yazmış olur: geri dönünce yeniden "burada" yaz
  current.bagli = fb.onValue(fb.ref(fb.database, ".info/connected"), s => {
    if (room !== current || s.val() !== true) return;
    hook.set(false).catch(() => {});
    fb.set(pres, true).catch(() => {});
  });
  current.stop = fb.onValue(rRef(code), snap => {
    if (room !== current) return;
    const data = snap.val();
    if (!data) { room = null; current.stop && current.stop(); showClosed(); return; }
    if (data.guestUid) araDur();                                // eşleşme tamam: bekleyenler listesinden çık
    renderRoom(data);
    if (ui && ui.onData) ui.onData(data, role);
  }, error => setMsg(friendly(error), true));
}

async function leave() {
  if (!room) return;
  const r = room;
  room = null;
  chatSwitch();
  if (r.stop) r.stop();
  if (r.bagli) r.bagli();
  try {
    const data = (await fb.get(rRef(r.code))).val();
    // Rakip hiç gelmediyse oda silinir; geldiyse yalnızca "ayrıldı" yazılır
    if (data && r.role === "host" && !data.guestUid) await fb.remove(rRef(r.code));
    else if (data) await fb.set(rRef(r.code, `presence/${r.role}`), false);
  } catch (e) {}
  if (r.hook) r.hook.cancel().catch(() => {});
}

/* ---------------- Oyun bul ----------------
   Bekleyenler: fiskeBekleyen/{oyun}/{uid} → { code, name, at }. Arayan önce listedeki birinin odasına katılmayı dener;
   kimse yoksa kendi odasını kurup listeye yazılır ve birkaç saniyede bir yeniden bakar. İki kişi aynı anda oda kurduysa
   uid'si büyük olan diğerinin odasına geçer. Kayıt 30 sn tazelenmezse ölü sayılır. */
let arama = null;          // { game, initialState, timer, kayit, hook, sonYazi }
async function araDur() {
  const a = arama;
  if (!a) return;
  arama = null;
  clearTimeout(a.timer);
  if (a.hook) a.hook.cancel().catch(() => {});
  if (a.kayit) await fb.remove(a.kayit).catch(() => {});
}
async function esles(game, initialState) {
  const a0 = arama;
  if (a0) await araDur();
  const a = arama = { game, initialState, timer: null, kayit: null, hook: null, sonYazi: 0 };
  try { await requireUser(); if (arama === a) await araTur(a); }
  catch (e) { if (arama === a) await araDur(); throw e; }
}
async function araTur(a) {
  const liste = [];
  const snap = await fb.get(fb.query(fb.ref(fb.database, `fiskeBekleyen/${a.game}`), fb.orderByChild("at"), fb.limitToLast(20)));
  if (arama !== a) return;
  snap.forEach(c => { liste.push({ uid: c.key, ...c.val() }); });
  const mute = muted(), taze = serverNow() - 30000;
  for (const k of liste) {
    if (k.uid === user.uid || k.at < taze || mute.includes(k.uid) || !/^[A-Z0-9]{6}$/.test(k.code)) continue;
    if (room && k.uid > user.uid) continue;                     // ikimiz de bekliyoruz: o bana gelecek
    if (await odayaGir(a, k)) return;
    if (arama !== a) return;
  }
  if (!room) {
    const code = await create(a.game, { ...a.initialState() });
    if (arama !== a) { if (room && room.code === code) await leave(); return; }
    a.kayit = fb.ref(fb.database, `fiskeBekleyen/${a.game}/${user.uid}`);
    a.hook = fb.onDisconnect(a.kayit); a.hook.remove().catch(() => {});
    a.sonYazi = 0;
  }
  if (Date.now() - a.sonYazi > 9000) {
    await fb.set(a.kayit, { code: room.code, name: myName(), at: fb.serverTimestamp() });
    a.sonYazi = Date.now();
    if (arama !== a) { await fb.remove(a.kayit).catch(() => {}); return; }
  }
  const sonraki = () => { a.timer = setTimeout(() => { if (arama === a) araTur(a).catch(e => { setMsg(friendly(e), true); if (arama === a) sonraki(); }); }, 2200 + Math.random() * 1200); };
  sonraki();
}
async function odayaGir(a, k) {
  const r = rRef(k.code);
  const d = await fb.get(r).then(s => s.val()).catch(() => null);
  if (arama !== a || !d || d.game !== a.game || d.hostUid !== k.uid || d.guestUid || !(d.state && d.state.eslesme) || !(d.presence && d.presence.host === true)) return false;
  if (room) {                                                   // kendi boş odamı bırak
    if (a.hook) a.hook.cancel().catch(() => {});
    await fb.remove(a.kayit).catch(() => {});
    a.hook = null; a.kayit = null;
    await leave();
    if (arama !== a) return true;
  }
  try { await fb.update(r, { guestUid: user.uid, guestName: myName() }); } catch (e) { return false; }   // başkası önce girdi
  if (arama !== a) { fb.set(rRef(k.code, "presence/guest"), false).catch(() => {}); return true; }
  arama = null;
  attach(k.code, "guest");
  return true;
}

// Oyun durumunu işlemle değiştirir. fn(eski) yeni durumu döndürür; undefined dönerse değişiklik yapılmaz.
async function update(fn) {
  if (!room) return { committed: false };
  try {
    const result = await fb.runTransaction(rRef(room.code, "state"), cur => {
      if (cur === null) return cur;
      const next = fn(cur);
      if (next === undefined) return undefined;
      return { ...next, updatedAt: Date.now() };
    });
    return { committed: result.committed, state: result.snapshot && result.snapshot.val() };
  } catch (error) {
    setMsg(friendly(error), true);
    return { committed: false };
  }
}

/* ---------------- Sohbet ----------------
   Odaya girmeden: herkese açık lobi (fiskeSohbet/lobi). Odadayken: yalnız iki oyuncu (fiskeSohbet/oda/{KOD}).
   Mesaj: { uid, name, text (1-120), at: sunucu saati }. Hız sınırı kurallarda: fiskeSohbetSon/{uid} en az 2,5 sn arayla.
   Kötü mesajlar: oyuncu sessize alınır (bu telefonda) ya da bildirilir (fiskeSikayet). BlackBerry de aynı yollara yazar. */
const MUTE_KEY = "fiske_sessiz";
let chat = null;            // { path, stop }
let lastSend = 0;
const muted = () => { try { return JSON.parse(localStorage.getItem(MUTE_KEY) || "[]"); } catch (e) { return []; } };
function chatPath() { return room ? `fiskeSohbet/oda/${room.code}` : "fiskeSohbet/lobi"; }
async function chatSwitch() {
  if (!ui || !ui.chat) return;
  const path = chatPath();
  if (chat && chat.path === path) return;
  if (chat && chat.stop) chat.stop();
  chat = { path, stop: null };
  const cur = chat;
  ui.chat.title.textContent = room ? "💬 Rakiple sohbet" : "💬 Lobi sohbeti (herkese açık)";
  ui.chat.list.innerHTML = "";
  try { await requireUser(); } catch (e) { chatNote(friendly(e), true); return; }
  if (chat !== cur) return;
  if (!room && Math.random() < .15) pruneLobby();
  cur.stop = fb.onValue(fb.query(fb.ref(fb.database, path), fb.orderByChild("at"), fb.limitToLast(30)), snap => {
    if (chat !== cur) return;
    const items = [];
    snap.forEach(c => { items.push({ id: c.key, ...c.val() }); });
    renderChat(items);
  }, error => { if (chat === cur) chatNote(friendly(error), true); });
}
// 1 günden eski lobi mesajlarını siler (kurallar yalnız eskileri silmeye izin verir)
async function pruneLobby() {
  try {
    const q = fb.query(fb.ref(fb.database, "fiskeSohbet/lobi"), fb.orderByChild("at"), fb.endAt(serverNow() - 86400000 - 60000), fb.limitToFirst(40));
    const snap = await fb.get(q), del = {};
    snap.forEach(c => { del[`fiskeSohbet/lobi/${c.key}`] = null; });
    if (Object.keys(del).length) await fb.update(fb.ref(fb.database), del);
  } catch (e) {}
}
function chatNote(text, error = false) {
  if (!ui || !ui.chat) return;
  ui.chat.note.textContent = text;
  ui.chat.note.classList.toggle("error", error);
}
function renderChat(items) {
  const list = ui.chat.list, mute = muted(), me = user && user.uid;
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 30;
  list.innerHTML = "";
  items.filter(m => !mute.includes(m.uid)).forEach(m => {
    const row = el("div", { class: "mo-chat-row" + (m.uid === me ? " me" : "") });
    const time = m.at ? new Date(m.at).toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" }) : "";
    row.append(el("b", {}, String(m.name || "?")), el("span", {}, String(m.text || "")), el("i", {}, time));
    if (m.uid !== me) {
      const muteBtn = el("button", { type: "button", title: "Sessize al", "aria-label": "Bu oyuncuyu sessize al" }, "🔇");
      const repBtn = el("button", { type: "button", title: "Bildir", "aria-label": "Bu mesajı bildir" }, "⚑");
      muteBtn.addEventListener("click", () => {
        if (!confirm(`${m.name} sessize alınsın mı? Mesajları bu telefonda bir daha görünmez.`)) return;
        localStorage.setItem(MUTE_KEY, JSON.stringify(muted().concat([m.uid]).slice(-200)));
        renderChat(items);
      });
      repBtn.addEventListener("click", async () => {
        if (!confirm(`Bu mesaj uygunsuz diye bildirilsin mi?\n"${m.text}"`)) return;
        try {
          await requireUser();
          await fb.set(fb.push(fb.ref(fb.database, "fiskeSikayet")), {
            by: user.uid, target: String(m.uid || "").slice(0, 64), name: String(m.name || "").slice(0, 24),
            text: String(m.text || "").slice(0, 200), where: room ? "oda" : "lobi", at: fb.serverTimestamp()
          });
          chatNote("Bildirildi. Teşekkürler; istersen bu oyuncuyu sessize de alabilirsin.");
        } catch (e) { chatNote(friendly(e), true); }
      });
      row.append(muteBtn, repBtn);
    }
    list.appendChild(row);
  });
  // Maç sırasında rakipten gelen yeni mesaj sahada kısa bir şerit olarak da görünür
  const last = items.filter(m => !mute.includes(m.uid)).pop();
  if (room && last && last.uid !== me && last.id !== chat.lastSeen && chat.lastSeen !== undefined)
    window.dispatchEvent(new CustomEvent("fiske-chat", { detail: { name: last.name, text: last.text } }));
  if (last) chat.lastSeen = last.id; else if (chat.lastSeen === undefined) chat.lastSeen = null;
  if (!items.length) list.appendChild(el("p", { class: "mo-chat-empty" }, room ? "Henüz mesaj yok. Rakibine bir merhaba yaz." : "Lobide henüz mesaj yok."));
  if (atBottom || items.length) list.scrollTop = list.scrollHeight;
}
async function sendChat() {
  const input = ui.chat.input;
  const text = input.value.replace(/\s+/g, " ").trim().slice(0, 120);
  if (!text) return;
  if (Date.now() - lastSend < 2500) { chatNote("Biraz yavaş: iki mesaj arası en az 2,5 saniye.", true); return; }
  const name = myName();
  await requireUser();
  const path = chatPath();
  const key = fb.push(fb.ref(fb.database, path)).key;
  lastSend = Date.now();
  try {
    await fb.update(fb.ref(fb.database), {
      [`${path}/${key}`]: { uid: user.uid, name, text, at: fb.serverTimestamp() },
      [`fiskeSohbetSon/${user.uid}`]: fb.serverTimestamp()
    });
    input.value = ""; chatNote("");
  } catch (error) {
    chatNote(/permission/i.test(String(error && error.message)) ? "Mesaj gönderilemedi (çok hızlı yazıyor olabilirsin)." : friendly(error), true);
  }
}

/* ---------------- Oda paneli ---------------- */
const CSS = `
  #onlineBox { min-width: 0; }
  .mo { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; }
  .mo[hidden] { display: none !important; }
  .mo-row { display: flex; gap: 8px; }
  .mo input { flex: 1; min-width: 0; padding: 11px 12px; border: 1px solid #86c79e; border-radius: 12px; font: inherit; font-size: 1rem;
    font-weight: 800; letter-spacing: .14em; text-transform: uppercase; background: #fff; color: #10261a; }
  .mo input.mo-name { letter-spacing: 0; text-transform: none; }
  .mo-code { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px; border: 1px dashed #4fa36f;
    border-radius: 12px; background: #f1faf4; }
  .mo-code span { color: #4b6355; font-size: .8rem; font-weight: 800; }
  .mo-code b { font-size: 1.35rem; letter-spacing: .16em; color: #14532d; }
  .mo-msg { margin: 0; min-height: 1.2em; color: #4b6355; font-size: .82rem; font-weight: 700; line-height: 1.45; }
  .mo-msg.error { color: #b91c1c; }
  .mo-opp { display: flex; align-items: center; gap: 6px; color: #14532d; font-size: .85rem; font-weight: 800; }
  .mo-dot { width: 9px; height: 9px; border-radius: 50%; background: #9ca3af; }
  .mo-dot.on { background: #15803d; box-shadow: 0 0 0 3px rgba(21, 128, 61, .2); }
  html.night .mo input { background: #0a1222; color: #e8f0fc; border-color: #4a6fa8; }
  html.night .mo-code { background: #0f2a2a; border-color: #2f7a4c; }
  html.night .mo-code b, html.night .mo-opp { color: #bbf7d0; }
  html.night .mo-code span, html.night .mo-msg { color: #9fb4d4; }
  .mo-chat { display: grid; grid-template-columns: minmax(0, 1fr); gap: 6px; padding-top: 6px; border-top: 1px solid #dcefe2; }
  .mo-chat h3 { margin: 0; font-size: .85rem; color: #14532d; }
  .mo-chat-list { max-height: 170px; overflow-y: auto; display: grid; gap: 4px; padding: 6px; border-radius: 12px; background: #f1faf4; }
  .mo-chat-row { display: flex; align-items: baseline; gap: 6px; font-size: .84rem; line-height: 1.35; }
  .mo-chat-row b { color: #166534; flex: 0 0 auto; max-width: 34%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .mo-chat-row.me b { color: #b45309; }
  .mo-chat-row span { flex: 1; min-width: 0; overflow-wrap: anywhere; color: #10261a; }
  .mo-chat-row i { flex: 0 0 auto; color: #6b8a76; font-size: .7rem; font-style: normal; }
  .mo-chat-row button { flex: 0 0 auto; border: 0; background: none; padding: 0 2px; font-size: .8rem; cursor: pointer; opacity: .6; }
  .mo-chat-empty { margin: 0; color: #6b8a76; font-size: .8rem; }
  .mo .mo-chat input { letter-spacing: 0; text-transform: none; font-weight: 600; }
  html.night .mo-chat { border-color: #2c4673; }
  html.night .mo-chat h3, html.night .mo-chat-row b { color: #bbf7d0; }
  html.night .mo-chat-list { background: #0a1222; }
  html.night .mo-chat-row span { color: #e8f0fc; }
`;
function el(tag, attrs = {}, text = "") {
  const e = document.createElement(tag);
  Object.entries(attrs).forEach(([k, v]) => e.setAttribute(k, v));
  if (text) e.textContent = text;
  return e;
}
function setMsg(text, error = false) {
  if (!ui) return;
  ui.msg.textContent = text;
  ui.msg.classList.toggle("error", error);
}
function showLobby() {
  ui.lobby.hidden = false; ui.roomBox.hidden = true;
}
function showClosed() {
  if (!ui) return;
  showLobby();
  chatSwitch();
  setMsg("Oda kapatıldı.", true);
  if (ui.onLeave) ui.onLeave();
}
function renderRoom(data) {
  if (!ui || !room) return;
  ui.lobby.hidden = true; ui.roomBox.hidden = false;
  ui.codeText.textContent = room.code;
  ui.codeLine.style.display = data.state && data.state.eslesme ? "none" : "";   // "Oyun bul" maçında kod paylaşılmaz
  const oppRole = room.role === "host" ? "guest" : "host";
  const oppName = room.role === "host" ? data.guestName : data.hostName;
  const present = data.presence && data.presence[oppRole] === true;
  ui.oppDot.classList.toggle("on", !!(oppName && present));
  if (!oppName) { ui.oppText.textContent = t("Rakip bekleniyor…"); setMsg("Kodu rakibine gönder. O katılınca oyun başlar."); }
  else if (!present) { ui.oppText.textContent = `${oppName} · ${t("bağlantıda değil")}`; setMsg("Rakip oyundan çıktı ya da bağlantısı koptu. Dönerse kaldığınız yerden devam edersiniz."); }
  else { ui.oppText.textContent = `${oppName} · ${t("bağlı")}`; setMsg(""); }
}
async function busy(button, fn) {
  button.disabled = true;
  try { await fn(); } catch (error) { setMsg(friendly(error), true); } finally { button.disabled = false; }
}

function mount(opts) {
  if (!document.getElementById("mo-style")) {
    const s = el("style", { id: "mo-style" }); s.textContent = CSS; document.head.appendChild(s);
  }
  const box = el("div", { class: "mo" });
  const lobby = el("div", { class: "mo" });
  const nameInput = el("input", { class: "mo-name", maxlength: "18", placeholder: "Takma adın", autocomplete: "nickname", "aria-label": "Takma ad" });
  nameInput.value = localStorage.getItem(NAME_KEY) || "";
  const createBtn = el("button", { type: "button", class: "btn" }, "🏠 Oda kur ve kodu paylaş");
  const row = el("div", { class: "mo-row" });
  const input = el("input", { maxlength: "6", placeholder: "Davet kodu", autocomplete: "off", autocapitalize: "characters", "aria-label": "Davet kodu" });
  const joinBtn = el("button", { type: "button", class: "btn secondary", style: "flex:0 0 auto" }, "Katıl");
  row.append(input, joinBtn);
  lobby.append(nameInput, createBtn, row);

  const roomBox = el("div", { class: "mo" }); roomBox.hidden = true;
  const codeLine = el("div", { class: "mo-code" });
  const codeLeft = el("div");
  codeLeft.append(el("span", {}, "Oda kodu"), el("br"));
  const codeText = el("b");
  codeLeft.appendChild(codeText);
  const shareBtn = el("button", { type: "button", class: "btn secondary", style: "flex:0 0 auto" }, "Paylaş");
  codeLine.append(codeLeft, shareBtn);
  const opp = el("div", { class: "mo-opp" });
  const oppDot = el("span", { class: "mo-dot" }), oppText = el("span");
  opp.append(oppDot, oppText);
  const leaveBtn = el("button", { type: "button", class: "btn secondary" }, "Odadan çık");
  roomBox.append(codeLine, opp, leaveBtn);

  const msg = el("p", { class: "mo-msg", "aria-live": "polite" });
  // Sohbet: lobide herkese açık, odada yalnız rakiple
  const chatEl = el("div", { class: "mo-chat" });
  const chatTitle = el("h3", {}, "💬 Lobi sohbeti");
  const chatList = el("div", { class: "mo-chat-list", "aria-live": "polite" });
  const chatRow = el("div", { class: "mo-row" });
  const chatInput = el("input", { maxlength: "120", placeholder: "Mesaj yaz…", autocomplete: "off", "aria-label": "Sohbet mesajı" });
  const chatBtn = el("button", { type: "button", class: "btn", style: "flex:0 0 auto" }, "Gönder");
  chatRow.append(chatInput, chatBtn);
  const chatNoteEl = el("p", { class: "mo-msg" }, "");
  const chatRules = el("p", { class: "mo-msg" }, "Lobi herkese açıktır; kişisel bilgi paylaşma. Kaba mesajı ⚑ ile bildir, 🔇 ile sessize al.");
  chatEl.append(chatTitle, chatList, chatRow, chatNoteEl, chatRules);
  box.append(lobby, roomBox, msg, chatEl);
  opts.el.innerHTML = "";
  opts.el.appendChild(box);
  ui = { ...opts, nameInput, lobby, roomBox, codeLine, codeText, oppDot, oppText, msg,
    chat: { title: chatTitle, list: chatList, input: chatInput, note: chatNoteEl } };
  const doSend = () => busy(chatBtn, async () => { try { await sendChat(); } catch (e) { chatNote(friendly(e), true); } });
  chatBtn.addEventListener("click", doSend);
  chatInput.addEventListener("keydown", e => { if (e.key === "Enter") doSend(); });
  chatSwitch();

  createBtn.addEventListener("click", () => busy(createBtn, async () => {
    setMsg("Oda kuruluyor…");
    await create(opts.game, opts.initialState());
  }));
  const doJoin = () => busy(joinBtn, async () => {
    setMsg("Odaya bağlanılıyor…");
    await join(opts.game, input.value);
  });
  joinBtn.addEventListener("click", doJoin);
  input.addEventListener("keydown", e => { if (e.key === "Enter") doJoin(); });
  input.addEventListener("input", () => { input.value = input.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 6); });
  shareBtn.addEventListener("click", async () => {
    if (!room) return;
    
    const text = `Fiske Futbolu'nda benimle oyna! Oda kodu: ${room.code}`;
    try {
      const cap = window.Capacitor;
      if (cap && cap.Plugins && cap.Plugins.Share) await cap.Plugins.Share.share({ text });
      else if (navigator.share) await navigator.share({ text });
      else { await navigator.clipboard.writeText(room.code); setMsg("Kod kopyalandı."); }
    } catch (e) {
      try { await navigator.clipboard.writeText(room.code); setMsg("Kod kopyalandı."); } catch (x) {}
    }
  });
  leaveBtn.addEventListener("click", () => busy(leaveBtn, async () => {
    await leave();
    showLobby(); setMsg("");
    if (opts.onLeave) opts.onLeave();
  }));
  
}

window.addEventListener("pagehide", () => { araDur(); if (room) leave(); });

window.MiniOnline = {
  mount, update, serverNow, esles, hata: friendly,
  setName(ad) { localStorage.setItem(NAME_KEY, ad); if (ui && ui.nameInput) ui.nameInput.value = ad; },
  leave: async () => { await araDur(); await leave(); if (ui) { showLobby(); setMsg(""); } },
  get room() { return room; }
};
window.dispatchEvent(new Event("mini-online-ready"));
