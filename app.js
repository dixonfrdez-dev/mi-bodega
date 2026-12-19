// Mi Bodega — caja, inventario, fiado y cierre de caja. PWA con Firebase (Auth + Firestore)
import { firebaseConfig } from "./firebase-config.js";
import * as P from "./plan.js";
import * as C from "./calc.js";
import { openShare } from "./share.js";

const OWNER_EMAIL = "dixonfrdez@gmail.com"; // dueño / admin principal
const ROOT = "bodegaUsers";
const PAGO_DOC = "pagoBodega";
const APP_NAME = "Mi Bodega";
const SDK = "https://www.gstatic.com/firebasejs/10.14.1";
const XLSX_URL = "https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js";
const COLS = ["products", "sales", "customers", "abonos", "purchases", "suppliers", "gastos", "cierres", "consumos", "capital"];
// 💰 capital: pocos documentos, se escucha todo el historial (no va en GROW ni se pliega en la base).
// Colecciones que crecen todos los días: en vivo solo se escucha lo reciente (desde el inicio del mes/semana).
// Lo viejo se carga una sola vez cuando hace falta (reporte «Todo», respaldo, días viejos, historial de un cliente).
const GROW = ["sales", "abonos", "purchases", "gastos", "cierres", "consumos"];

const $app = document.getElementById("app");
const $modal = document.getElementById("modal-root");
const $toast = document.getElementById("toast");

// ---------- utilidades ----------
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const { r2, parseNum, METHODS, METHOD_KEYS, METHOD_KEYS_SIN_CASHEA, curOf } = C;
const fmt = (n, d = 2) => (Number(n) || 0).toLocaleString("es-VE", { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = (n) => (n < 0 ? "−$" : "$") + fmt(Math.abs(n));
const bs = (n) => (n < 0 ? "−Bs " : "Bs ") + fmt(Math.abs(n));
const inCur = (n, cur) => (cur === "VES" ? bs(n) : usd(n));
const qtyFmt = (n) => (Number(n) || 0).toLocaleString("es-VE", { maximumFractionDigits: 3 });
const unitSh = (u) => (u === "kg" ? "kg" : u === "paquete" ? "paq." : "");
const val = (id) => document.getElementById(id)?.value ?? "";
const TZ = C.TZ;
const whenFmt = (ms) => new Intl.DateTimeFormat("es-VE", { timeZone: TZ, day: "2-digit", month: "short", hour: "numeric", minute: "2-digit" }).format(new Date(ms));
const timeFmt = (ms) => new Intl.DateTimeFormat("es-VE", { timeZone: TZ, hour: "numeric", minute: "2-digit" }).format(new Date(ms));
const dayF = (k) => { const [y, m, d] = k.split("-").map(Number); return new Intl.DateTimeFormat("es-VE", { timeZone: "UTC", weekday: "short", day: "2-digit", month: "short", year: "numeric" }).format(new Date(Date.UTC(y, m - 1, d, 12))); };
const dayOnly = (ms) => new Intl.DateTimeFormat("es-VE", { timeZone: TZ, day: "2-digit", month: "short", year: "numeric" }).format(new Date(ms));
const tsToMs = (v) => (v && typeof v.toMillis === "function" ? v.toMillis() : typeof v === "number" ? v : null);

function toast(msg) {
  $toast.textContent = msg;
  $toast.classList.add("show");
  clearTimeout(toast._t);
  toast._t = setTimeout(() => $toast.classList.remove("show"), 2600);
}

// ---------- estado ----------
const S = {
  fb: null, user: null, profile: null, isAdmin: false,
  data: Object.fromEntries(COLS.map((c) => [c, []])),
  tasa: 0, rateSource: "bcv_usd", rateDate: null, manualTasa: 0, rateErr: false, rateLoading: false,
  negocio: "", mensajeCobro: "", fondo: { usd: 0, bs: 0 },
  period: "hoy", tab: "caja", q: "", prodQ: "", prodCat: "", unsub: [], adminUsers: [], adminUnsub: null, deferredPrompt: null,
  cart: (() => { try { return JSON.parse(localStorage.getItem("mb-cart") || "[]"); } catch { return []; } })(),
  pago: P.cleanPago(null), pagoPrice: null,
  cutoff: 0, base: null, old: {}, oldFrom: {}, oldLoading: false, custHist: {},
};
const saveCart = () => { try { localStorage.setItem("mb-cart", JSON.stringify(S.cart)); } catch {} };
const money = (n) => `${usd(n)}${S.tasa > 0 ? ` · ${bs(n * S.tasa)}` : ""}`;
const bsOnly = (n) => (S.tasa > 0 ? bs(n * S.tasa) : "Pon la tasa para ver Bs");
const negocio = () => S.negocio || APP_NAME;
const prodById = (id) => S.data.products.find((p) => p.id === id);
// ---------- historial: lo reciente en vivo + lo viejo a pedido ----------
const baseReady = () => !!(S.base && S.base.asOf >= S.cutoff);
const hist = (col) => C.mergeHist(S.old[col], S.data[col], S.cutoff);
const debtsNow = () => C.debts(S.data.customers, S.data.sales, S.data.abonos, baseReady() ? S.base : null);
const covered = (from, cols) => cols.every((c) => (S.oldFrom[c] ?? S.cutoff) <= from);
const oldP = {}, oldFail = {};
/** Carga a pedido lo anterior a la ventana en vivo, desde «from» (0 = todo), una sola vez por tramo. */
function loadOld(from, cols = GROW) {
  from = Math.max(0, from || 0);
  if (from >= S.cutoff || covered(from, cols)) return Promise.resolve();
  const key = from + ":" + cols.join(",");
  if (oldP[key]) return oldP[key];
  if (Date.now() - (oldFail[key] || 0) < 60000) return Promise.reject(new Error("reintenta luego")); // sin internet: no insistir en cada pantalla
  const { F } = S.fb, uid = S.user.uid; S.oldLoading = true; scheduleRender();
  oldP[key] = Promise.all(cols.filter((c) => (S.oldFrom[c] ?? S.cutoff) > from).map((c) => {
    const to = S.oldFrom[c] ?? S.cutoff;
    return F.getDocs(F.query(userCol(c), ...(from > 0 ? [F.where("at", ">=", from)] : []), F.where("at", "<", to))).then((qs) => {
      if (S.user?.uid !== uid) return;
      const have = new Set((S.old[c] || []).map((x) => x.id));
      S.old[c] = [...(S.old[c] || []), ...qs.docs.map((d) => ({ id: d.id, ...d.data() })).filter((x) => !have.has(x.id))];
      S.oldFrom[c] = Math.min(S.oldFrom[c] ?? S.cutoff, from);
    });
  }))
    .catch((e) => { console.error(e); oldFail[key] = Date.now(); toast("No se pudo cargar el historial (¿sin internet?)"); throw e; })
    .finally(() => { delete oldP[key]; S.oldLoading = Object.keys(oldP).length > 0; scheduleRender(); });
  return oldP[key];
}
const loadFull = () => loadOld(0, GROW);
const dropOld = (col, id) => { if (S.old[col]) S.old[col] = S.old[col].filter((x) => x.id !== id); };
/** Totales de fiado/abonos anteriores a la ventana en vivo, guardados en settings.base. */
let baseBusy = false;
async function ensureBase() {
  if (baseBusy || baseReady() || !S.user || !canUse()) return;
  baseBusy = true;
  const { F } = S.fb, from = S.base ? Number(S.base.asOf) || 0 : 0, to = S.cutoff, uid = S.user.uid;
  try {
    const get = F.getDocsFromServer || F.getDocs; // del servidor: el caché del teléfono ya no tiene lo viejo completo
    const q = (c) => F.query(userCol(c), ...(from > 0 ? [F.where("at", ">=", from)] : []), F.where("at", "<", to));
    const [qs, qa] = await Promise.all([get(q("sales")), get(q("abonos"))]);
    if (S.user?.uid !== uid) return;
    const nb = C.addToBase(S.base, qs.docs.map((d) => ({ id: d.id, ...d.data() })), qa.docs.map((d) => ({ id: d.id, ...d.data() })), to);
    S.base = nb; scheduleRender();
    if (!readOnly()) F.setDoc(settingsRef(), { base: nb }, { mergeFields: ["base"] }).catch(() => {});
  } catch (e) { console.warn("base fiado", e); }
  finally { baseBusy = false; }
}
const userCol = (col) => S.fb.F.collection(S.fb.db, ROOT, S.user.uid, col);
const userDoc = (col, id) => S.fb.F.doc(S.fb.db, ROOT, S.user.uid, col, id);
const settingsRef = () => S.fb.F.doc(S.fb.db, ROOT, S.user.uid, "settings", "main");
/** Escribe sin esperar al servidor (funciona sin internet; Firestore sube cuando vuelve la señal). */
function fire(promise, okMsg) { promise.catch((e) => toast("No se pudo guardar: " + (e.code || e.message))); if (okMsg) toast(okMsg); }

// ---------- estilos ----------
const ESTILOS = {
  bodega: { icon: "🏪", label: "Bodega", group: "Clásico", theme: "#15803d", sw: ["#16a34a", "#f97316"] },
  mujer: { icon: "🌸", label: "Rosa", group: "Mujer", theme: "#ec4899", sw: ["#f472b6", "#db2777"] },
  lila: { icon: "💜", label: "Lila", group: "Mujer", theme: "#7c5a9e", sw: ["#c4b5fd", "#b8860b"] },
  hombre: { icon: "🎩", label: "Marino", group: "Hombre", theme: "#1e293b", sw: ["#1e3a5f", "#c9a54c"] },
  ejecutivo: { icon: "🖤", label: "Ejecutivo", group: "Hombre", theme: "#18181b", sw: ["#27272a", "#10b981"] },
};
const okEstilo = (e) => (Object.prototype.hasOwnProperty.call(ESTILOS, e) ? e : "bodega");
let estilo = (() => { try { return okEstilo(localStorage.getItem("mb-estilo")); } catch { return "bodega"; } })();
function applyEstilo(e) {
  estilo = okEstilo(e);
  const root = document.documentElement;
  if (root && root.dataset) { if (estilo !== "bodega") root.dataset.estilo = estilo; else delete root.dataset.estilo; }
  const m = document.querySelector ? document.querySelector('meta[name="theme-color"]') : null; if (m) m.content = ESTILOS[estilo].theme;
  try { localStorage.setItem("mb-estilo", estilo); } catch {}
  if (document.querySelectorAll) document.querySelectorAll("[data-estilo-toggle]").forEach((b) => { b.textContent = `${ESTILOS[estilo].icon} ▾`; });
}
applyEstilo(estilo);
const estiloBtn = (cls = "btn sec small estilo-btn") => `<button class="${cls}" data-estilo-toggle title="Cambiar estilo" aria-label="Cambiar estilo, ahora: ${ESTILOS[estilo].label}">${ESTILOS[estilo].icon} ▾</button>`;
const estiloFloat = () => estiloBtn("btn sec small estilo-btn estilo-float");
function sheetEstilo() {
  const row = (k) => { const e = ESTILOS[k]; return `<button class="estilo-opt${k === estilo ? " on" : ""}" data-estilo-pick="${k}"><span class="sw" style="background:linear-gradient(135deg, ${e.sw[0]} 0 55%, ${e.sw[1]} 55% 100%)"></span><span class="nm">${e.icon} ${e.label}</span><span class="ck">${k === estilo ? "✓" : ""}</span></button>`; };
  openSheet("Elige tu estilo", `<p class="note">Se guarda para ti. Puedes cambiarlo cuando quieras.</p>
    <div class="estilo-grp">Clásico</div>${row("bodega")}
    <div class="estilo-grp">Mujer</div>${row("mujer")}${row("lila")}
    <div class="estilo-grp">Hombre</div>${row("hombre")}${row("ejecutivo")}`);
}
function pickEstilo(next) {
  next = okEstilo(next);
  applyEstilo(next); closeSheet(); toast(`Estilo ${ESTILOS[next].label} ${ESTILOS[next].icon}`);
  if (S.fb && S.user && canUse() && !readOnly()) S.fb.F.setDoc(settingsRef(), { estilo: next }, { merge: true }).catch(() => {});
}

// ---------- ✏️ mensaje de cobro editable (plantilla en settings.mensajeCobro) ----------
export const saludoPorHora = C.saludoPorHora;
export const MENSAJE_COBRO_DEFAULT = C.MENSAJE_COBRO_DEFAULT;
export const cleanMensajeCobro = C.cleanMensajeCobro;

// ---------- tasa automática (ve.dolarapi.com) ----------
export const RATE_SOURCES = {
  bcv_usd: { label: "Dólar BCV", short: "Dólar BCV", url: "https://ve.dolarapi.com/v1/dolares", fuente: "oficial" },
  bcv_eur: { label: "Euro BCV", short: "Euro BCV", url: "https://ve.dolarapi.com/v1/euros", fuente: "oficial" },
  paralelo: { label: "USDT / paralelo", short: "USDT / paralelo", url: "https://ve.dolarapi.com/v1/dolares", fuente: "paralelo" },
  manual: { label: "Manual", short: "Tasa manual" },
};
export function pickRate(json, sourceKey) {
  const src = RATE_SOURCES[sourceKey];
  if (!src || !src.url || !Array.isArray(json)) return null;
  const it = json.find((x) => x && x.fuente === src.fuente);
  const v = Number(it?.promedio);
  if (!(v > 0)) return null;
  return { tasa: Math.round(v * 10000) / 10000, fecha: it.fechaActualizacion || null };
}
export async function fetchRate(sourceKey, fetchImpl = fetch) {
  const src = RATE_SOURCES[sourceKey];
  if (!src || !src.url) return null;
  const res = await fetchImpl(src.url + "?t=" + Date.now(), { cache: "no-store" });
  if (!res.ok) throw new Error("HTTP " + res.status);
  const r = pickRate(await res.json(), sourceKey);
  if (!r) throw new Error("sin datos");
  return r;
}
const dateShort = (iso) => { if (!iso) return ""; const d = new Date(iso); if (isNaN(d)) return ""; return new Intl.DateTimeFormat("es-VE", { timeZone: TZ, day: "2-digit", month: "short" }).format(d).replace(/\.$/, ""); };
let rateBusy = false, rateTimer = null;
async function refreshRate({ manualClick = false } = {}) {
  if (!S.user || !S.fb || !canUse() || S.rateSource === "manual" || rateBusy) return;
  rateBusy = true; S.rateLoading = true; if (manualClick) render();
  const key = S.rateSource;
  try {
    const r = await fetchRate(key);
    if (S.rateSource !== key) return;
    S.rateErr = false;
    const changed = Math.abs(r.tasa - S.tasa) > 0.00005 || r.fecha !== S.rateDate;
    S.tasa = r.tasa; S.rateDate = r.fecha;
    if (changed && !readOnly()) S.fb.F.setDoc(settingsRef(), { tasa: r.tasa, rateSource: key, rateDate: r.fecha, rateFetchedAt: Date.now() }, { merge: true }).catch(() => {});
    if (manualClick) toast("Tasa actualizada: " + bs(r.tasa));
  } catch {
    S.rateErr = true;
    if (manualClick) toast("Sin conexión, usando la última tasa");
  } finally { rateBusy = false; S.rateLoading = false; scheduleRender(); }
}
function startRateTimer() { clearInterval(rateTimer); rateTimer = setInterval(() => refreshRate(), 30 * 60 * 1000); }
if (typeof document.addEventListener === "function") document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") refreshRate(); });
window.addEventListener("online", () => refreshRate());
function rateLine() {
  const src = RATE_SOURCES[S.rateSource] || RATE_SOURCES.manual;
  if (!(S.tasa > 0)) return `${src.short}: <b>sin poner</b>`;
  let t = `${esc(src.short)} · <b>${bs(S.tasa)}</b>`;
  if (S.rateSource !== "manual") {
    if (S.rateLoading) t += " · actualizando…";
    else if (S.rateErr) t += " · sin conexión, última tasa";
    else if (S.rateDate) t += ` · ${dateShort(S.rateDate)}`;
  }
  return t;
}

// ---------- instalar app ----------
window.addEventListener("beforeinstallprompt", (e) => { e.preventDefault(); S.deferredPrompt = e; });
window.addEventListener("appinstalled", () => { S.deferredPrompt = null; toast("¡App instalada! 🏪"); render(); });
const isStandalone = () => window.matchMedia("(display-mode: standalone)").matches || navigator.standalone === true;
const isIOS = () => /iphone|ipad|ipod/i.test(navigator.userAgent);
async function doInstall() {
  if (S.deferredPrompt) { S.deferredPrompt.prompt(); await S.deferredPrompt.userChoice.catch(() => null); S.deferredPrompt = null; render(); }
  else if (isIOS()) alert("En iPhone: toca el botón Compartir (cuadrito con flecha) y luego «Agregar a pantalla de inicio».");
  else alert("Abre el menú de Chrome (⋮) y toca «Instalar app» o «Agregar a pantalla principal».");
}
const installBtn = (cls = "btn sec install") => (isStandalone() ? "" : `<button class="${cls}" data-act="install">📲 Instalar app</button>`);
if ("serviceWorker" in navigator && location.protocol !== "file:") {
  window.addEventListener("load", () => navigator.serviceWorker.register("./sw.js").catch(() => {}));
}

// ---------- 📊 uso de la app (cálculo APROXIMADO de lecturas/escrituras de Firestore) ----------
// El navegador no puede leer el uso real de Firebase: cada app cuenta lo suyo y lo guarda 1 vez cada ~5 min
// en <raíz>/{uid}/usage/{AAAA-MM-DD} con increment(). Si las reglas aún no lo permiten, se calla y sigue.
const U_TZ = "America/Caracas";
export const uDay = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: U_TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
const uShift = (key, n) => { const d = new Date(key + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n); return d.toISOString().slice(0, 10); };
export const USAGE_LIMITS = { r: 50000, w: 20000 };
/** Envuelve el módulo de Firestore: cuenta documentos que llegan del servidor y operaciones de escritura. */
export function makeUsage(F, { app, root, uid, db, now = () => Date.now(), every = 300000 }) {
  const c = { r: 0, w: 0, m: 0, opens: 0 }, seen = new WeakSet();
  let off = false, busy = false, lastFlush = now(), timer = null;
  const pathCol = (ref) => { const p = String(ref?.path || "").split("/"); return p[0] === root ? p[2] || "" : ""; };
  const isMove = (ref) => { const k = pathCol(ref); return !!k && k !== "settings" && k !== "usage"; };
  const W = { ...F };
  const countSnap = (s, listener) => {
    if (!s || (s.metadata && s.metadata.fromCache)) return;
    if (Array.isArray(s.docs)) {
      const all = s.docs.length, ch = typeof s.docChanges === "function" ? s.docChanges().length : all;
      // primera respuesta del servidor de una escucha: el servidor cobra todos los documentos (mínimo 1)
      if (listener && !seen.has(listener)) { seen.add(listener); c.r += Math.max(1, all); }
      else c.r += listener ? ch : Math.max(1, all);
    } else c.r += 1;
  };
  W.onSnapshot = (ref, ...a) => {
    const i = a.findIndex((x) => typeof x === "function");
    if (i < 0) return F.onSnapshot(ref, ...a);
    const key = {}, next = a[i];
    a[i] = (s) => { try { countSnap(s, key); } catch {} return next(s); };
    return F.onSnapshot(ref, ...a);
  };
  for (const k of ["getDocs", "getDocsFromServer", "getDoc", "getDocFromServer"]) if (F[k]) W[k] = (...a) => F[k](...a).then((s) => { try { countSnap(s, null); } catch {} return s; });
  for (const k of ["setDoc", "updateDoc", "deleteDoc", "addDoc"]) if (F[k]) W[k] = (ref, ...a) => { c.w += 1; if (isMove(ref)) c.m += 1; return F[k](ref, ...a); };
  if (F.writeBatch) W.writeBatch = (...a) => {
    const b = F.writeBatch(...a); let n = 0, mv = false;
    const wrap = (k) => { const f = b[k].bind(b); b[k] = (ref, ...x) => { n += 1; if (isMove(ref)) mv = true; f(ref, ...x); return b; }; };
    ["set", "update", "delete"].forEach(wrap);
    const commit = b.commit.bind(b); b.commit = () => { c.w += n; if (mv) c.m += 1; return commit(); };
    return b;
  };
  const pending = () => c.r + c.w + c.opens > 0;
  function flush() {
    if (off || busy || !uid() || !pending()) return Promise.resolve(false);
    const take = { ...c }; c.r = c.w = c.m = c.opens = 0; busy = true; lastFlush = now();
    const t = now(), ref = F.doc(db(), root, uid(), "usage", uDay(t));
    // la propia escritura del contador cuenta +1 (y nada más)
    return F.setDoc(ref, { r: F.increment(take.r), w: F.increment(take.w + 1), m: F.increment(take.m), opens: F.increment(take.opens), last: t, app, date: uDay(t) }, { merge: true })
      .then(() => true)
      .catch((e) => { if (e && e.code === "permission-denied") off = true; else { c.r += take.r; c.w += take.w; c.m += take.m; c.opens += take.opens; } return false; })
      .finally(() => { busy = false; });
  }
  function start() {
    if (timer || typeof setInterval !== "function") return;
    timer = setInterval(() => { if (now() - lastFlush >= every) flush(); }, 60000); timer?.unref?.();
    if (typeof document !== "undefined") document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flush(); });
  }
  function open() { c.opens += 1; lastFlush = now() - every + 30000; start(); } // la apertura se guarda a los ~30 s
  return { F: W, flush, open, counts: c, reset: () => { off = false; c.r = c.w = c.m = c.opens = 0; } };
}
/** Resumen por usuario a partir de sus documentos de uso (los del admin no ven los datos de los demás). */
export function usageSummary(users, byUid, now = Date.now()) {
  const today = uDay(now), d7 = uShift(today, -6), d30 = uShift(today, -29);
  const wd = new Date(today + "T12:00:00Z").getUTCDay(), monday = uShift(today, -((wd + 6) % 7));
  const rows = users.map((u) => {
    const docs = (byUid[u.id] || []).filter((d) => d.date >= d30);
    const act = (from) => docs.filter((d) => d.date >= from && (Number(d.opens) > 0 || Number(d.r) > 0 || Number(d.w) > 0)).length;
    const sum = (from, f, to = "9999") => docs.filter((d) => d.date >= from && d.date <= to).reduce((a, d) => a + (Number(d[f]) || 0), 0);
    const last = Math.max(0, ...docs.map((d) => Number(d.last) || 0));
    return { id: u.id, name: u.name || "", email: u.email || "", last, act7: act(d7), act30: act(d30), opens7: sum(d7, "opens"), moves: sum(monday, "m"),
      rHoy: sum(today, "r", today), wHoy: sum(today, "w", today), r7: sum(d7, "r"), w7: sum(d7, "w") };
  }).sort((a, b) => b.last - a.last);
  return { rows, today, d30 };
}
export function usageBar(used, limit) {
  const pct = limit > 0 ? (used / limit) * 100 : 0;
  return { used, limit, pct: Math.round(pct * 10) / 10, left: Math.max(0, limit - used), cls: pct >= 80 ? "red" : pct >= 50 ? "warn" : "ok" };
}
/** Carga (solo al abrir, no en vivo): por usuario, sus días de los últimos 30 (una consulta simple, sin índice compuesto);
 *  de la otra app del mismo proyecto, solo el documento de hoy de cada usuario. */
export async function loadUsage(F, db, { root, users, otherRoot = null, now = Date.now() }) {
  const today = uDay(now), d30 = uShift(today, -29), byUid = {};
  await Promise.all(users.map((u) => F.getDocs(F.query(F.collection(db, root, u.id, "usage"), F.where("date", ">=", d30)))
    .then((qs) => { byUid[u.id] = qs.docs.map((d) => ({ id: d.id, ...d.data() })); }).catch(() => { byUid[u.id] = []; })));
  let other = null;
  if (otherRoot) {
    other = { r: 0, w: 0, users: 0, ok: true };
    try {
      const qs = await F.getDocs(F.collection(db, otherRoot));
      await Promise.all(qs.docs.map((d) => F.getDoc(F.doc(db, otherRoot, d.id, "usage", today)).then((s) => {
        const x = s.exists() ? s.data() : null; if (x) { other.r += Number(x.r) || 0; other.w += Number(x.w) || 0; other.users += 1; }
      }).catch(() => {})));
    } catch { other.ok = false; }
  }
  return { byUid, other, at: now };
}
export function usageCardHtml(st, { appLabel, otherLabel = null, esc = (s) => String(s), when = (ms) => new Date(ms).toLocaleString("es-VE") }) {
  const n = (x) => Math.round(Number(x) || 0).toLocaleString("es-VE");
  const head = `<div class="card" id="uso-card"><h2>📊 Uso de la app</h2>`;
  const note = `<p class="note">Es un cálculo aproximado. La cifra exacta está en la consola de Firebase → Firestore → Uso. Se reinicia ~4:00 a. m. hora de Venezuela.</p>`;
  if (!st || st.loading) return `${head}<p class="note">Cuánto usa cada persona la app y cuánto queda del cupo gratis de Firebase de hoy.</p>
    <button class="btn sec" data-act="uso-load" ${st && st.loading ? "disabled" : ""}>${st && st.loading ? "⏳ Cargando…" : "📊 Ver uso de la app"}</button>${note}</div>`;
  const S2 = usageSummary(st.users, st.data.byUid, st.data.at);
  const mineR = S2.rows.reduce((a, r) => a + r.rHoy, 0), mineW = S2.rows.reduce((a, r) => a + r.wHoy, 0);
  const o = st.data.other, R = usageBar(mineR + (o ? o.r : 0), USAGE_LIMITS.r), Wb = usageBar(mineW + (o ? o.w : 0), USAGE_LIMITS.w);
  const bar = (t, b) => `<div class="uso-bar"><div class="s"><b>${t}</b>: ${n(b.used)} de ${n(b.limit)} (${String(b.pct).replace(".", ",")} %) · Queda gratis: <b>${n(b.left)}</b></div>
    <div style="height:10px;border-radius:99px;background:var(--surface-2);border:1px solid var(--border);overflow:hidden"><div style="height:100%;width:${Math.min(100, b.pct)}%;background:${b.cls === "red" ? "#dc2626" : b.cls === "warn" ? "#f59e0b" : "#16a34a"}"></div></div></div>`;
  return `${head}<h3 style="margin:6px 0">Hoy en este proyecto</h3>
    ${otherLabel ? `<p class="note">${esc(otherLabel)} comparten esta cuota${o && !o.ok ? " (no se pudo leer la otra app)" : ""}. ${esc(appLabel)}: ${n(mineR)} lecturas / ${n(mineW)} escrituras${o ? ` · la otra: ${n(o.r)} / ${n(o.w)}` : ""}.</p>` : ""}
    ${bar("Lecturas estimadas", R)}${bar("Escrituras estimadas", Wb)}
    <div class="list" style="margin-top:10px">${S2.rows.map((r) => `<div class="row uso-user" style="display:block"><div class="t">${esc(r.name || r.email || "(sin nombre)")}</div>
      <div class="s">Última vez: ${r.last ? esc(when(r.last)) : "sin datos todavía"} · Días activo: ${r.act7}/7 · ${r.act30}/30 · Aperturas (7 días): ${n(r.opens7)}</div>
      <div class="s">Movimientos anotados esta semana: ${n(r.moves)} · Hoy: ${n(r.rHoy)} lecturas / ${n(r.wHoy)} escrituras · 7 días: ${n(r.r7)} / ${n(r.w7)}</div></div>`).join("") || `<div class="empty">Sin usuarios.</div>`}</div>
    <div class="gap"></div><div style="display:flex;gap:8px"><button class="btn sec" style="flex:1" data-act="uso-load">🔄 Actualizar</button><button class="btn sec" style="flex:1" data-act="uso-close">✖️ Cerrar</button></div>${note}</div>`;
}
let USAGE = null;
let usoState = null;
function loadUsoAdmin() {
  if (!S.fb || usoState?.loading) return;
  const users = [...S.adminUsers];
  usoState = { loading: true }; scheduleRender();
  loadUsage(S.fb.F, S.fb.db, { root: ROOT, users, otherRoot: null })
    .then((data) => { usoState = { users, data }; })
    .catch((e) => { console.warn("uso", e); usoState = null; toast("No se pudo leer el uso"); })
    .finally(scheduleRender);
}
const usoCard = () => usageCardHtml(usoState, { appLabel: "Mi Bodega", otherLabel: null, esc, when: whenFmt });

// ---------- arranque ----------
const configured = firebaseConfig && firebaseConfig.apiKey && !/PEGA_AQUI/.test(firebaseConfig.apiKey) && firebaseConfig.projectId;
async function boot() {
  if (!configured) { $app.innerHTML = `<div class="auth"><div class="card"><h2>⚙️ Falta conectar Firebase</h2><p class="note">Pega los datos de tu app web en <b>firebase-config.js</b>.</p></div></div>`; return; }
  try {
    // (en las pruebas se inyecta un Firebase falso; en el teléfono siempre se usa el SDK real)
    const [appMod, authMod, fsMod] = globalThis.__MB_FAKE_SDK || await Promise.all([import(`${SDK}/firebase-app.js`), import(`${SDK}/firebase-auth.js`), import(`${SDK}/firebase-firestore.js`)]);
    const app = appMod.initializeApp(firebaseConfig);
    const auth = authMod.getAuth(app);
    auth.languageCode = "es";
    let db;
    try { db = fsMod.initializeFirestore(app, { localCache: fsMod.persistentLocalCache({ tabManager: fsMod.persistentMultipleTabManager() }) }); }
    catch { db = fsMod.getFirestore(app); }
    USAGE = makeUsage(fsMod, { app: "bodega", root: ROOT, uid: () => S.user?.uid, db: () => S.fb.db });
    S.fb = { auth, db, A: authMod, F: USAGE.F };
    authMod.onAuthStateChanged(auth, onUser);
  } catch (e) {
    console.error(e);
    $app.innerHTML = `<div class="auth">${estiloFloat()}<div class="card center-msg"><div class="em">📶</div><h2>No se pudo cargar</h2><p class="note">Revisa tu conexión a internet y vuelve a abrir la app.</p><button class="btn" onclick="location.reload()">Reintentar</button></div></div>`;
  }
}
function stopListeners() {
  S.unsub.forEach((u) => { try { u(); } catch {} }); S.unsub = [];
  stopAdmin();
}
async function onUser(user) {
  stopListeners(); stopData();
  if (S.user && S.user.uid !== user?.uid) { S.tab = "caja"; S.cart = []; saveCart(); } // cambió la cuenta
  S.user = user; S.profile = null; S.isAdmin = false;
  S.data = Object.fromEntries(COLS.map((c) => [c, []]));
  if (!user) return renderAuth();
  const { db, F } = S.fb;
  const email = (user.email || "").toLowerCase();
  const owner = email === OWNER_EMAIL;
  const ref = F.doc(db, ROOT, user.uid);
  try {
    let snap = await F.getDoc(ref);
    if (!snap.exists()) {
      const name = S.pendingName || user.displayName || email.split("@")[0];
      await F.setDoc(ref, { email, name, status: owner ? "aprobado" : "pendiente", createdAt: F.serverTimestamp(), lastLoginAt: F.serverTimestamp() });
      snap = await F.getDoc(ref);
    } else F.updateDoc(ref, { lastLoginAt: F.serverTimestamp() }).catch(() => {});
    S.profile = snap.data();
  } catch (e) {
    console.error(e);
    $app.innerHTML = `<div class="auth">${estiloFloat()}<div class="card center-msg"><div class="em">⚠️</div><h2>No se pudo leer tu cuenta</h2><p class="note">${esc(e.code || e.message)}<br>Si eres el dueño, revisa que las reglas de Firestore incluyan «bodegaUsers».</p><button class="btn sec" data-act="logout">Salir</button></div></div>`;
    return;
  }
  if (owner) S.isAdmin = true;
  else { try { const a = await F.getDoc(F.doc(db, "config", "admins")); S.isAdmin = a.exists(); } catch { S.isAdmin = false; } }
  S.unsub.push(F.onSnapshot(F.doc(db, "config", PAGO_DOC), (s) => { S.pago = P.cleanPago(s.data()); S.pagoPrice = Number(s.data()?.price) > 0 ? Number(s.data().price) : null; scheduleRender(); }, () => {}));
  S.unsub.push(F.onSnapshot(ref, (s) => {
    const before = S.profile?.status;
    S.profile = s.data() || S.profile;
    if (before !== S.profile?.status) { startDataIfAllowed(); render(); } else scheduleRender();
  }, () => {}));
  startDataIfAllowed();
  render();
}
let dataUnsub = [];
function stopData() { dataUnsub.forEach((u) => { try { u(); } catch {} }); dataUnsub = []; clearInterval(rateTimer); }
const isOwnerUser = () => (S.user?.email || "").toLowerCase() === OWNER_EMAIL;
function canUse() { return S.profile?.status === "aprobado" || isOwnerUser(); }
let rateInit = false;
function startDataIfAllowed() {
  stopData();
  if (!canUse()) return;
  const { db, F } = S.fb, uid = S.user.uid;
  if (USAGE && !S.usoOpened) { S.usoOpened = true; USAGE.open(); }
  S.cutoff = C.windowStart(Date.now()); S.old = {}; S.oldFrom = {}; S.custHist = {}; S.base = null;
  for (const col of COLS) {
    const ref = GROW.includes(col) ? F.query(F.collection(db, ROOT, uid, col), F.where("at", ">=", S.cutoff)) : F.collection(db, ROOT, uid, col);
    dataUnsub.push(F.onSnapshot(ref, (qs) => {
      S.data[col] = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
      scheduleRender();
    }, (e) => { console.error(col, e); toast("Sin permiso para leer datos: " + (e.code || "")); }));
  }
  rateInit = false;
  dataUnsub.push(F.onSnapshot(settingsRef(), (s) => {
    const d = s.data() || {};
    const prevSrc = S.rateSource;
    S.tasa = Number(d.tasa) || 0;
    S.rateSource = RATE_SOURCES[d.rateSource] ? d.rateSource : "bcv_usd";
    S.rateDate = d.rateDate || null;
    S.manualTasa = Number(d.manualTasa) || 0;
    S.negocio = String(d.negocio || "");
    S.mensajeCobro = C.cleanMensajeCobro(d.mensajeCobro);
    S.fondo = { usd: Number(d.fondo?.usd) || 0, bs: Number(d.fondo?.bs) || 0 };
    if (d.base && typeof d.base === "object" && Number.isFinite(Number(d.base.asOf)) && (!S.base || Number(d.base.asOf) >= S.base.asOf)) S.base = { asOf: Number(d.base.asOf), c: d.base.c || {} };
    ensureBase();
    if (Object.prototype.hasOwnProperty.call(ESTILOS, d.estilo) && d.estilo !== estilo) applyEstilo(d.estilo);
    if (S.rateSource !== "manual" && (!rateInit || prevSrc !== S.rateSource)) refreshRate();
    rateInit = true;
    scheduleRender();
  }, () => {}));
  startRateTimer();
}
let rt = null;
function scheduleRender() { clearTimeout(rt); rt = setTimeout(render, 40); }

// ---------- entrar / registrarse ----------
let authMode = "login";
function renderAuth(msg = "", ok = "") {
  $app.innerHTML = `<div class="auth">${estiloFloat()}
    <div class="logo"><img src="icons/icon-192.png" alt=""><h1>Mi Bodega</h1><p>Caja, inventario, fiado y cierre del día 🏪</p></div>
    <div class="card">
      <div class="switch"><button data-mode="login" class="${authMode === "login" ? "on" : ""}">Entrar</button><button data-mode="signup" class="${authMode === "signup" ? "on" : ""}">Crear cuenta</button></div>
      ${authMode === "signup" ? `<label class="f" for="a-name">Tu nombre</label><input id="a-name" class="in" autocomplete="name" placeholder="Ej: José">` : ""}
      <label class="f" for="a-email">Correo</label><input id="a-email" class="in" type="email" autocomplete="email" inputmode="email" placeholder="tucorreo@gmail.com">
      <label class="f" for="a-pass">Clave</label><input id="a-pass" class="in" type="password" autocomplete="${authMode === "signup" ? "new-password" : "current-password"}" placeholder="Mínimo 6 caracteres">
      <div class="err" id="a-err">${esc(msg)}</div>${ok ? `<div class="okmsg">${esc(ok)}</div>` : ""}
      <div class="gap"></div>
      <button class="btn" id="a-go">${authMode === "signup" ? "Crear mi cuenta" : "Entrar"}</button>
      ${authMode === "login" ? `<div style="text-align:center;margin-top:8px"><button class="link" id="a-reset">¿Olvidaste tu clave?</button></div>` : `<p class="note" style="margin-top:10px">Al crear tu cuenta, el administrador debe aprobarte antes de que puedas usar la app.</p>`}
    </div>
    ${installBtn()}
    <button class="btn sec share-open" data-share>📤 Compartir la app</button>
  </div>`;
  $app.querySelectorAll("[data-mode]").forEach((b) => (b.onclick = () => { authMode = b.dataset.mode; renderAuth(); }));
  const { auth, A } = S.fb;
  const errText = (e) => ({
    "auth/invalid-email": "Ese correo no es válido.", "auth/missing-password": "Escribe tu clave.",
    "auth/weak-password": "La clave debe tener al menos 6 caracteres.", "auth/email-already-in-use": "Ese correo ya tiene cuenta. Toca «Entrar».",
    "auth/invalid-credential": "Correo o clave incorrectos.", "auth/wrong-password": "Correo o clave incorrectos.",
    "auth/user-not-found": "No hay cuenta con ese correo.", "auth/too-many-requests": "Demasiados intentos. Espera un rato.",
    "auth/network-request-failed": "Sin conexión a internet.",
  }[e.code] || "Error: " + (e.code || e.message));
  document.getElementById("a-go").onclick = async () => {
    const email = val("a-email").trim().toLowerCase(), pass = val("a-pass");
    const btn = document.getElementById("a-go"); btn.disabled = true;
    try {
      if (authMode === "signup") {
        const name = val("a-name").trim();
        if (!name) throw { code: "x", message: "Escribe tu nombre." };
        S.pendingName = name;
        const cred = await A.createUserWithEmailAndPassword(auth, email, pass);
        try { await A.updateProfile(cred.user, { displayName: name }); } catch {}
      } else await A.signInWithEmailAndPassword(auth, email, pass);
    } catch (e) { btn.disabled = false; document.getElementById("a-err").textContent = e.code === "x" ? e.message : errText(e); }
  };
  const reset = document.getElementById("a-reset");
  if (reset) reset.onclick = async () => {
    const email = val("a-email").trim();
    if (!email) { document.getElementById("a-err").textContent = "Escribe tu correo arriba y toca otra vez «¿Olvidaste tu clave?»."; return; }
    try { await A.sendPasswordResetEmail(auth, email); renderAuth("", "Te enviamos un correo para cambiar la clave (revisa también Spam)."); }
    catch (e) { document.getElementById("a-err").textContent = errText(e); }
  };
}

// ---------- suscripción (prueba / pagado) ----------
const plan = () => P.planState(S.profile, Date.now(), isOwnerUser());
const readOnly = () => canUse() && !plan().active;
const myPrice = () => P.priceFor(S.profile, S.pago?.price ?? 2);
const priceTxt = () => `$${fmt(myPrice(), 2)}/mes`;
function payInfoHtml() {
  const pg = S.pago || P.cleanPago(null);
  const msg = `Hola, ya pagué la suscripción de ${APP_NAME} (${priceTxt()}). Mi correo en la app: ${S.user?.email || ""}. Te mando el comprobante.`;
  const wa = P.waLink(pg.whatsapp, msg);
  return `<div class="pay-price">${esc(priceTxt())}</div>
    ${pg.methods.trim() ? `<div class="pay-methods">${esc(pg.methods)}</div>` : `<p class="note">Pídele los datos de pago al administrador.</p>`}
    ${wa ? `<a class="btn" href="${esc(wa)}" target="_blank" rel="noopener">✅ Ya pagué — mandar comprobante por WhatsApp</a>` : ""}
    <p class="note">Cuando el administrador confirme tu pago, la app se activa sola.</p>`;
}
function planBar() {
  const p = plan();
  if (p.kind === "owner" || p.kind === "free" || !canUse()) return "";
  if (p.kind === "expired") return `<div class="card plan-exp"><div class="em">⏰</div>
    <h2>${p.wasPaid ? "Tu suscripción venció" : "Tu prueba terminó"}</h2>
    <p class="note">Tus datos siguen guardados: puedes verlos y bajar tu respaldo. Para seguir vendiendo y anotando, paga la suscripción:</p>
    ${payInfoHtml()}<button class="btn sec" data-act="export-json">⬇️ Bajar respaldo</button></div>`;
  if (p.kind === "trial") return `<button class="plan-bar" data-act="pago">🎁 Te queda${p.daysLeft === 1 ? "" : "n"} <b>${p.daysLeft} día${p.daysLeft === 1 ? "" : "s"}</b> de prueba gratis · Ver precio</button>`;
  if (p.kind === "paid" && p.daysLeft <= 3) return `<button class="plan-bar" data-act="pago">⏳ Tu suscripción vence en <b>${p.daysLeft} día${p.daysLeft === 1 ? "" : "s"}</b> · Renovar</button>`;
  return "";
}
function sheetPago() {
  const p = plan();
  const head = p.kind === "trial" ? `<p class="note">Prueba gratis hasta el <b>${esc(dayOnly(p.until))}</b>. Después cuesta:</p>`
    : p.kind === "paid" ? `<p class="note">Pagado hasta el <b>${esc(dayOnly(p.until))}</b>. Para renovar:</p>`
    : `<p class="note">${p.wasPaid ? "Tu suscripción venció" : "Tu prueba terminó"}. Puedes ver tus datos, pero para anotar necesitas pagar:</p>`;
  openSheet("💳 Suscripción", head + payInfoHtml() + `<button class="btn sec" data-close>Cerrar</button>`);
}
function planPill(x) {
  if ((x.email || "").toLowerCase() === OWNER_EMAIL) return `<span class="tag g">Dueño · gratis</span>`;
  if ((x.status || "pendiente") !== "aprobado") return "";
  const p = P.planState(x, Date.now(), false);
  if (p.kind === "free") return `<span class="tag g">💝 Gratis siempre</span>`;
  if (p.kind === "paid") return `<span class="tag g">Pagado hasta ${esc(dayOnly(p.until))}</span>${pricePill(x)}`;
  if (p.kind === "trial") return `<span class="tag p">Prueba hasta ${esc(dayOnly(p.until))}</span>${pricePill(x)}`;
  return `<span class="tag r">Vencido${p.until ? " " + esc(dayOnly(p.until)) : ""}</span>${pricePill(x)}`;
}
function pricePill(x) {
  if ((x.email || "").toLowerCase() === OWNER_EMAIL || (x.status || "pendiente") !== "aprobado" || x.free === true) return "";
  const esp = P.cleanPrecio(x.precio);
  return esp != null ? ` <span class="tag p">💲 Precio: $${fmt(esp, 2)}/mes (especial)</span>` : ` <span class="price-gen">Precio general $${fmt(S.pago?.price ?? 2, 2)}/mes</span>`;
}
function planBtns(x) {
  if ((x.email || "").toLowerCase() === OWNER_EMAIL || (x.status || "pendiente") !== "aprobado") return "";
  const id = esc(x.id);
  return `<button class="btn green-b small" data-act="plan" data-id="${id}" data-m="1">+1 mes</button><button class="btn green-b small" data-act="plan" data-id="${id}" data-m="3">+3 meses</button><button class="btn sec small" data-act="plan-menos" data-id="${id}">−1 mes</button><button class="btn sec small" data-act="plan-fecha" data-id="${id}">📅 Fecha exacta</button><button class="btn red-b small" data-act="plan" data-id="${id}" data-m="0">Quitar</button><button class="btn sec small" data-act="plan" data-id="${id}" data-m="-1">${x.free === true ? "Quitar gratis" : "💝 Gratis siempre"}</button>${x.free === true ? "" : `<button class="btn sec small" data-act="precio" data-id="${id}">💲 Precio especial</button>`}`;
}
function cobroCard() {
  const pg = S.pago || P.cleanPago(null);
  return `<div class="card"><h2>💳 Ajustes de cobro</h2>
    ${numField("pg-price", "Precio por mes (USD)", "2", S.pagoPrice != null ? String(pg.price).replace(".", ",") : "")}
    <label class="f" for="pg-methods">Cómo te pagan (lo ve quien tiene que pagar)</label>
    <textarea id="pg-methods" class="in" rows="4" placeholder="Escribe aquí tus datos de pago">${esc(pg.methods)}</textarea>
    <label class="f" for="pg-wa">Tu WhatsApp para recibir comprobantes</label>
    <input id="pg-wa" class="in" type="tel" inputmode="tel" placeholder="Ej: 0414-0000000" value="${esc(pg.whatsapp)}">
    <div class="err" id="pg-err"></div>
    <button class="btn" data-act="save-pago">Guardar ajustes de cobro</button>
    <p class="note">Usuarios nuevos: ${P.TRIAL_DAYS} días gratis desde que los apruebas. Tú (dueño) nunca pagas.${S.pagoPrice == null ? " Todavía no has puesto precio: mientras tanto se muestra $2/mes." : ""}</p></div>`;
}
async function savePago() {
  const err = document.getElementById("pg-err");
  const price = parseNum(val("pg-price"));
  if (!(price > 0)) { err.textContent = "Pon un precio válido."; return; }
  try {
    await S.fb.F.setDoc(S.fb.F.doc(S.fb.db, "config", PAGO_DOC), { price, methods: val("pg-methods").trim(), whatsapp: val("pg-wa").trim(), updatedAt: S.fb.F.serverTimestamp() });
    toast("Ajustes de cobro guardados ✅");
  } catch (e) { err.textContent = "No se pudo guardar: " + (e.code || e.message); }
}
function sheetPrecio(id) {
  const x = S.adminUsers.find((u) => u.id === id); if (!x) return;
  const esp = P.cleanPrecio(x.precio), gen = S.pago?.price ?? 2;
  openSheet("💲 Precio especial", `<p class="note">Para <b>${esc(x.name || x.email || "")}</b>. Precio general: <b>$${fmt(gen, 2)}/mes</b>${esp != null ? ` · ahora paga <b>$${fmt(esp, 2)}/mes</b> (especial)` : ""}.</p>
    ${numField("pp-val", "Precio por mes para este usuario (USD)", "Ej: 1,50", esp != null ? String(esp).replace(".", ",") : "")}
    <p class="note" id="pp-hint">Ese precio lo verá solo esta persona (en su prueba, al pagar y al compartir). Los demás siguen con el general.</p>
    <div class="err" id="pp-err"></div><button class="btn" id="pp-save">Guardar</button>
    ${esp != null ? `<button class="btn sec" id="pp-del">Quitar (usar precio general)</button>` : ""}`);
  const hint = document.getElementById("pp-hint"), base = hint.textContent;
  document.getElementById("pp-val").addEventListener("input", () => {
    hint.innerHTML = parseNum(val("pp-val")) === 0 ? "Con $0 mejor usa <b>💝 Gratis siempre</b>: así nunca le vence ni le sale pantalla de pago." : esc(base);
  });
  const ref = S.fb.F.doc(S.fb.db, ROOT, id);
  document.getElementById("pp-save").onclick = async () => {
    const v = P.cleanPrecio(parseNum(val("pp-val")));
    if (v == null) { document.getElementById("pp-err").textContent = "Pon un precio válido (ej: 1,50)."; return; }
    try { await S.fb.F.updateDoc(ref, { precio: v, planChangedAt: S.fb.F.serverTimestamp() }); closeSheet(); toast(`Precio especial $${fmt(v, 2)}/mes ✅`); }
    catch (e) { document.getElementById("pp-err").textContent = "No se pudo guardar: " + (e.code || e.message); }
  };
  const del = document.getElementById("pp-del");
  if (del) del.onclick = async () => {
    try { await S.fb.F.updateDoc(ref, { precio: S.fb.F.deleteField(), planChangedAt: S.fb.F.serverTimestamp() }); closeSheet(); toast("Ahora usa el precio general ✅"); }
    catch (e) { document.getElementById("pp-err").textContent = "No se pudo: " + (e.code || e.message); }
  };
}
async function changePlan(id, months) {
  const x = S.adminUsers.find((u) => u.id === id); if (!x) return;
  const { F } = S.fb, now = Date.now(), ref = F.doc(S.fb.db, ROOT, id);
  if (months === -1) {
    const on = x.free !== true;
    if (!on && !confirm(`¿Quitarle el acceso gratis a ${x.name || x.email}? Pasará a prueba/pagado normal.`)) return;
    try { await F.updateDoc(ref, { free: on, planChangedAt: F.serverTimestamp() }); toast(on ? "💝 Gratis para siempre ✅" : "Gratis quitado"); }
    catch (e) { toast("No se pudo: " + (e.code || e.message)); }
    return;
  }
  let upd;
  if (months > 0) {
    const cur = P.planState(x, now, false);
    upd = { paidUntil: F.Timestamp.fromMillis(P.extendPaid(cur.kind === "paid" ? cur.until : now, months, now)) };
  } else {
    if (!confirm(`¿Quitarle el acceso pagado/prueba a ${x.name || x.email}? Podrá ver sus datos pero no anotar.`)) return;
    upd = { paidUntil: F.Timestamp.fromMillis(now), trialEnds: F.Timestamp.fromMillis(now) };
  }
  try { await F.updateDoc(ref, { ...upd, planChangedAt: F.serverTimestamp() }); toast(months > 0 ? `+${months} mes${months > 1 ? "es" : ""} ✅` : "Acceso quitado"); }
  catch (e) { toast("No se pudo: " + (e.code || e.message)); }
}

// −1 mes: corregir si se puso un mes de más (baja 30 días de paidUntil).
async function menosMes(id) {
  const x = S.adminUsers.find((u) => u.id === id); if (!x) return;
  const cur = P.tsMs(x.paidUntil);
  if (!cur) { toast("No tiene mes pagado que bajar (está en prueba o gratis)"); return; }
  const nuevo = P.subtractMonth(cur), now = Date.now();
  const quien = x.name || x.email || "";
  const msg = nuevo <= now
    ? `¿Bajarle un mes a ${quien}? Quedaría vencido el ${dayOnly(nuevo)} y no podría anotar. ¿Seguro?`
    : `¿Bajarle un mes a ${quien}? Vencería el ${dayOnly(nuevo)} (antes ${dayOnly(cur)}).`;
  if (!confirm(msg)) return;
  const { F } = S.fb;
  try { await F.updateDoc(F.doc(S.fb.db, ROOT, id), { paidUntil: F.Timestamp.fromMillis(nuevo), planChangedAt: F.serverTimestamp() }); toast(`−1 mes ✅ Vence el ${dayOnly(nuevo)}${x.free === true ? " (sigue 💝 Gratis siempre)" : ""}`); }
  catch (e) { toast("No se pudo: " + (e.code || e.message)); }
}
// 📅 Fecha exacta: poner el vencimiento en la fecha que pagó, fin del día en Caracas.
function sheetFechaExacta(id) {
  const x = S.adminUsers.find((u) => u.id === id); if (!x) return;
  const cur = P.tsMs(x.paidUntil), st = P.planState(x, Date.now(), false);
  const actual = x.free === true ? "💝 Gratis siempre (esta fecha no le afecta mientras siga gratis)"
    : st.kind === "paid" ? `Pagado hasta el <b>${esc(dayOnly(st.until))}</b>`
    : st.kind === "trial" ? `En prueba gratis hasta el <b>${esc(dayOnly(st.until))}</b>`
    : "Vencido";
  openSheet("📅 Fecha exacta de vencimiento", `<p class="note">Para <b>${esc(x.name || x.email || "")}</b>. Ahora: ${actual}.</p>
    <label class="f" for="pf-fecha">Vence el día</label><input id="pf-fecha" class="in" type="date" value="${P.dateInputValue(cur && cur > Date.now() ? cur : Date.now() + 30 * P.DAY)}">
    <p class="note">Queda pagado hasta el final de ese día (hora de Venezuela). Sirve si pagó por una fecha o unos meses exactos.</p>
    <div class="err" id="pf-err"></div>
    <button class="btn" id="pf-save">Guardar fecha</button>
    <button class="btn sec" data-close>Cancelar</button>`);
  document.getElementById("pf-save").onclick = async () => {
    const err = document.getElementById("pf-err");
    const ms = P.exactDateEndMs(val("pf-fecha"));
    if (ms == null) { err.textContent = "Escoge una fecha válida."; return; }
    if (ms <= Date.now() && !confirm(`Esa fecha ya pasó: quedaría vencido el ${dayOnly(ms)}. ¿Seguro?`)) return;
    const { F } = S.fb;
    try { await F.updateDoc(F.doc(S.fb.db, ROOT, id), { paidUntil: F.Timestamp.fromMillis(ms), planChangedAt: F.serverTimestamp() }); closeSheet(); toast(`📅 Pagado hasta el ${dayOnly(ms)} ✅${x.free === true ? " (sigue 💝 Gratis siempre)" : ""}`); }
    catch (e) { err.textContent = "No se pudo guardar: " + (e.code || e.message); }
  };
}
async function changeStatus(id, st) {
  if (st === "bloqueado" && !confirm("¿Bloquear a esta persona? No podrá usar la app hasta que la vuelvas a aprobar.")) return;
  const F = S.fb.F, tgt = S.adminUsers.find((u) => u.id === id) || {};
  const upd = { status: st, statusChangedAt: F.serverTimestamp() };
  if (st === "aprobado" && tgt.trialEnds == null && tgt.paidUntil == null && (tgt.email || "").toLowerCase() !== OWNER_EMAIL) { upd.trialEnds = F.Timestamp.fromMillis(P.newTrialEnd()); upd.approvedAt = F.serverTimestamp(); }
  try { await F.updateDoc(F.doc(S.fb.db, ROOT, id), upd); toast(st === "aprobado" ? "Aprobado ✅" : "Bloqueado 🚫"); }
  catch (e) { toast("No se pudo cambiar: " + (e.code || "")); }
}
function viewAdmin() {
  const u = [...S.adminUsers].sort((a, b) => (tsToMs(b.createdAt) || 0) - (tsToMs(a.createdAt) || 0));
  const pend = u.filter((x) => x.status === "pendiente").length;
  const d = (v) => { const ms = tsToMs(v); return ms ? whenFmt(ms) : "—"; };
  return `<div class="card hero"><div class="label">Panel de administrador</div><div class="big">${u.length} usuario${u.length === 1 ? "" : "s"}</div><div class="sub">${pend} esperando aprobación</div></div>
  ${usoCard()}
  ${cobroCard()}
  <div class="card"><h2>👑 Quién entra a tu app</h2>
  ${u.length ? `<div class="list">${u.map((x) => {
    const me = x.id === S.user.uid, st = x.status || "pendiente", id = esc(x.id);
    let btns = "";
    if (!me) {
      if (st === "pendiente") btns = `<button class="btn green-b small" data-act="st" data-id="${id}" data-st="aprobado">Aprobar</button><button class="btn red-b small" data-act="st" data-id="${id}" data-st="bloqueado">Bloquear</button>`;
      else if (st === "aprobado") btns = `<button class="btn red-b small" data-act="st" data-id="${id}" data-st="bloqueado">Bloquear</button>`;
      else btns = `<button class="btn green-b small" data-act="st" data-id="${id}" data-st="aprobado">Volver a aprobar</button>`;
    } else if (st !== "aprobado") btns = `<button class="btn green-b small" data-act="st" data-id="${id}" data-st="aprobado">Aprobarme</button>`;
    return `<div class="row admin-user"><div style="display:flex;justify-content:space-between;gap:8px;align-items:center">
      <div class="l"><div class="t">${esc(x.name || "(sin nombre)")} ${me ? '<span class="tag p">TÚ</span>' : ""}</div><div class="s" style="word-break:break-all">${esc(x.email || "")}</div></div>
      <span class="status-pill st-${esc(st)}">${esc(st)}</span></div>
      <div class="s">Registrado: ${d(x.createdAt)} · Último ingreso: ${d(x.lastLoginAt)}</div>
      ${planPill(x) ? `<div class="s">${planPill(x)}</div>` : ""}
      ${btns || planBtns(x) ? `<div class="btns">${btns}${planBtns(x)}</div>` : ""}</div>`;
  }).join("")}</div>` : `<div class="empty">Cargando usuarios…</div>`}
  <p class="note" style="margin-top:10px">Cada bodega ve solo sus propios datos. Si bloqueas a alguien, no podrá abrir sus datos hasta que lo vuelvas a aprobar.</p></div>`;
}
function startAdmin() {
  if (S.adminUnsub) return;
  const { db, F } = S.fb;
  S.adminUnsub = F.onSnapshot(F.collection(db, ROOT), (qs) => {
    S.adminUsers = qs.docs.map((d) => ({ id: d.id, ...d.data() }));
    if (S.tab === "admin") scheduleRender();
  }, (e) => { console.error(e); toast("No se pudo leer la lista de usuarios: " + (e.code || "")); });
}
function stopAdmin() { if (S.adminUnsub) { try { S.adminUnsub(); } catch {} S.adminUnsub = null; } }

function renderWaiting() {
  const blocked = S.profile?.status === "bloqueado";
  const waAviso = blocked ? "" : P.avisoAprobacionLink(S.pago?.whatsapp, APP_NAME, S.user.email);
  $app.innerHTML = `<div class="auth">${estiloFloat()}<div class="logo"><img src="icons/icon-192.png" alt=""><h1>Mi Bodega</h1></div>
    <div class="card center-msg"><div class="em">${blocked ? "🚫" : "⏳"}</div>
      <h2>${blocked ? "Tu acceso está bloqueado" : "Esperando aprobación"}</h2>
      <p class="note">${blocked ? "El administrador te quitó el acceso. Habla con él si crees que es un error." : `Hola ${esc(S.profile?.name || "")}, tu cuenta (<b>${esc(S.user.email)}</b>) ya está creada. Cuando el administrador te apruebe, esta pantalla se abrirá sola.`}</p>
      ${S.isAdmin ? `<button class="btn" data-act="tab" data-tab="admin">Abrir panel de admin</button><div class="gap"></div>` : ""}
      ${waAviso ? `<a class="btn" href="${esc(waAviso)}" target="_blank" rel="noopener">💬 Avisar por WhatsApp para que me aprueben</a><div class="gap"></div>` : ""}
      <button class="btn sec" data-act="logout">Salir</button>
    </div>${installBtn()}<button class="btn sec share-open" data-share>📤 Compartir la app</button></div>`;
}

// ---------- pantalla principal ----------
const TABS = () => [["caja", "🧾", "Caja"], ["productos", "📦", "Productos"], ["fiado", "📒", "Fiado"], ["reportes", "📊", "Reportes"], ["mas", "☰", "Más"], ...(S.isAdmin ? [["admin", "👑", "Admin"]] : [])];
function render() {
  if (!S.fb) return;
  if (!S.user) return renderAuth();
  if (!S.profile) return;
  if (!canUse() && !(S.isAdmin && S.tab === "admin")) { stopAdmin(); return renderWaiting(); }
  // conservar el campo donde se está escribiendo
  const ae = document.activeElement, keep = ae && ae.id && $app.contains(ae) ? { id: ae.id, v: ae.value, s: ae.selectionStart, e: ae.selectionEnd } : null;
  const views = { caja: viewCaja, productos: viewProductos, fiado: viewFiado, reportes: viewReportes, mas: viewMas, admin: () => (S.isAdmin ? viewAdmin() : viewCaja()) };
  const body = (views[S.tab] || viewCaja)();
  $app.innerHTML = `<div class="wrap">
    <div class="topbar"><div class="brand"><img src="icons/icon-192.png" alt=""><span class="bn">${esc(negocio())}</span></div>
      <div class="tb-r"><button class="btn sec small share-top" data-share aria-label="Compartir la app">📤<span class="share-lbl"> Compartir</span></button>${estiloBtn()}<button class="btn sec small" data-act="logout">Salir</button></div></div>
    ${S.tab !== "admin" ? planBar() : ""}
    ${body}
  </div>
  <nav class="tabs">${TABS().map(([k, ic, l]) => `<button class="tab ${S.tab === k ? "on" : ""}" data-act="tab" data-tab="${k}"><span class="ic">${ic}</span>${l}</button>`).join("")}</nav>`;
  if (keep) { const el = document.getElementById(keep.id); if (el) { el.value = keep.v; el.focus(); try { el.setSelectionRange(keep.s, keep.e); } catch {} } }
  if (S.tab === "admin" && S.isAdmin) startAdmin(); else stopAdmin();
}
function heroRate() {
  return `<div class="hero-row"><span class="rate-line">${rateLine()}</span><span class="rate-btns">${S.rateSource !== "manual" ? `<button class="btn-ghost-w" data-act="rate-refresh" ${S.rateLoading ? "disabled" : ""}>↻</button>` : ""}<button class="btn-ghost-w" data-act="tasa">${S.tasa > 0 ? "Cambiar tasa" : "Poner tasa"}</button></span></div>`;
}

// ---------- CAJA ----------
function cartRefresh() {
  // precios con la tasa de ahora (los de Bs fijo cambian en $)
  S.cart = S.cart.map((l) => { const p = prodById(l.productId); return p ? { ...C.cartLine(p, l.qty, S.tasa) } : l; });
}
function searchResults() {
  const q = S.q.trim();
  const list = C.searchProducts(S.data.products, q).sort((a, b) => (a.name || "").localeCompare(b.name || "")).slice(0, q ? 30 : 12);
  if (!S.data.products.length) return `<div class="empty">Todavía no tienes productos. <button class="link" data-act="tab" data-tab="productos">Agrega tus productos</button> para vender con la caja.</div>`;
  if (!list.length) return `<div class="empty">No encontré «${esc(q)}». <button class="link" data-act="producto-nuevo" data-name="${esc(q)}">+ Crear producto</button></div>`;
  return `<div class="pgrid">${list.map((p) => { const u = C.unitPrice(p, S.tasa); const low = Number(p.stock) <= 0;
    return `<button class="pitem${low ? " out" : ""}" data-act="add" data-id="${esc(p.id)}"><span class="pn">${esc(p.name)}</span><span class="pp">${usd(u.usd)}${unitSh(p.unit) ? "/" + unitSh(p.unit) : ""}</span><span class="pb">${u.bs > 0 ? bs(u.bs) : ""}</span><span class="ps">${low ? "Agotado" : "Quedan " + qtyFmt(p.stock)}</span></button>`; }).join("")}</div>`;
}
function viewCaja() {
  cartRefresh();
  const t = C.cartTotals(S.cart, S.tasa);
  return `${cobrosAviso()}<div class="card hero">
    <div class="label">Total a cobrar</div>
    <div class="big">${usd(t.usd)}</div><div class="sub">${S.tasa > 0 ? bs(t.bs) : "Pon la tasa para ver Bs"}</div>
    ${heroRate()}
  </div>
  <div class="card">
    <div class="searchrow"><input id="c-q" class="in" type="search" placeholder="🔎 Buscar producto o código" value="${esc(S.q)}" autocomplete="off"><button class="btn sec small scanbtn" data-act="scan-caja" aria-label="Escanear código de barras">📷</button></div>
    <div id="c-res">${searchResults()}</div>
    <button class="link" data-act="suelto">+ Otro monto (producto suelto)</button>
  </div>
  <div class="card"><div class="cart-h"><h2>🛒 Carrito${S.cart.length ? ` · ${S.cart.length}` : ""}</h2>${S.cart.length ? `<button class="link" data-act="vaciar">Vaciar</button>` : ""}</div>
    ${S.cart.length ? `<div class="list">${S.cart.map((l) => `<div class="row cline"><div class="l"><div class="t">${esc(l.name)}</div><div class="s">${usd(l.usd)}${l.unit === "kg" ? "/kg" : ""}${l.bs > 0 ? " · " + bs(l.bs) : ""}</div></div>
      <div class="qty"><button class="qb" data-act="menos" data-id="${esc(l.productId)}" aria-label="Menos">−</button><button class="qv" data-act="cant" data-id="${esc(l.productId)}">${qtyFmt(l.qty)}${l.unit === "kg" ? " kg" : ""}</button><button class="qb" data-act="mas1" data-id="${esc(l.productId)}" aria-label="Más">+</button></div>
      <div class="r"><div class="a">${usd(l.qty * l.usd)}</div><div class="s">${S.tasa > 0 ? bs(l.fixedBs ? l.qty * l.bs : l.qty * l.usd * S.tasa) : ""}</div></div></div>`).join("")}</div>
      <div class="gap"></div><button class="btn big-btn" data-act="cobrar">💰 Cobrar ${usd(t.usd)}${S.tasa > 0 ? " · " + bs(t.bs) : ""}</button>`
    : `<div class="empty">Toca un producto para agregarlo.</div>`}
  </div>
  <div class="card"><h3>Ventas de hoy</h3>${salesList(S.data.sales.filter((s) => C.inPeriod(s.at, "hoy")), 5)}</div>`;
}
function salesList(sales, limit = 0, withDel = false) {
  const arr = [...sales].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, limit || undefined);
  if (!arr.length) return `<div class="empty">Aún no hay ventas.</div>`;
  return `<div class="list">${arr.map((s) => {
    const met = (s.payments || []).map((p) => METHODS[p.method]?.label || p.method).join(" + ");
    return `<div class="row ${s.fiadoUsd > 0 ? "fiado" : "sale"} tap" data-act="venta-ver" data-id="${esc(s.id)}"><div class="l"><div class="t">${esc((s.items || []).map((i) => i.name).slice(0, 3).join(", "))}${(s.items || []).length > 3 ? "…" : ""}</div>
      <div class="s">${timeFmt(s.at)} · ${esc(met || "")}${s.fiadoUsd > 0 ? `${met ? " + " : ""}Fiado a ${esc(s.customerName || "")}` : ""}${C.casheaPendiente(s) > 0 ? ` · 🛍️ Cashea por cobrar ${usd(C.casheaPendiente(s))}` : ""}</div></div>
      <div class="r"><div class="a">${usd(s.totalUsd)}</div><div class="s green">+${usd(s.profitUsd || 0)}</div></div></div>`;
  }).join("")}</div>`;
}

// ---------- 🍽️ consumo / merma (historial) ----------
const motivoLbl = (m) => C.MOTIVOS_CONSUMO[m] || "🍽️ Consumo";
function consumoRows(list, limit = 0) {
  const arr = [...list].sort((a, b) => (b.at || 0) - (a.at || 0)).slice(0, limit || undefined);
  if (!arr.length) return `<div class="empty">Sin consumo/merma anotado en este período.</div>`;
  return `<div class="list">${arr.map((m) => `<div class="row fiado"><div class="l"><div class="t">${motivoLbl(m.motivo)} · ${esc(m.productName || "Producto")}</div>
    <div class="s">${whenFmt(m.at)} · ${qtyFmt(m.qty)}${unitSh(m.unit) ? " " + unitSh(m.unit) : ""}${m.nota ? " · " + esc(m.nota) : ""} <button class="del" data-act="borrar-consumo" data-id="${esc(m.id)}">borrar</button></div></div>
    <div class="r"><div class="a red">−${usd(C.consumoCosto(m))}</div><div class="s">solo costo</div></div></div>`).join("")}</div>`;
}
/** En Productos: lo reciente (ventana en vivo). El historial completo por período está en Reportes. */
function consumoCard() {
  const list = hist("consumos");
  if (!list.length) return "";
  return `<div class="card" id="consumo-card"><h3>🍽️ Consumo / merma reciente</h3>${consumoRows(list, 10)}
    ${list.length > 10 ? `<p class="note">Y ${list.length - 10} más recientes. Todo el historial, por período, está en Reportes.</p>` : `<p class="note">Borrar uno devuelve la mercancía al inventario y la ganancia vuelve a como estaba.</p>`}</div>`;
}

// ---------- PRODUCTOS ----------
function viewProductos() {
  const cats = C.categories(S.data.products);
  let list = C.searchProducts(S.data.products, S.prodQ);
  if (S.prodCat) list = list.filter((p) => (p.category || "") === S.prodCat);
  list.sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  const low = C.lowStock(S.data.products);
  const iv = C.inventoryValue(S.data.products, S.tasa);
  return `<div class="card hero"><div class="label">Mercancía en inventario (al costo)</div><div class="big">${usd(iv.cost)}</div>
    <div class="sub">${S.tasa > 0 ? bs(iv.cost * S.tasa) + " · " : ""}A precio de venta: ${usd(iv.sale)}</div></div>
  <div class="actions three">
    <button class="act" data-act="producto-nuevo"><span class="ic">➕</span>Producto</button>
    <button class="act sell" data-act="compra"><span class="ic">🚚</span>Reposición</button>
    <button class="act alt" data-act="subir"><span class="ic">📈</span>Subir precios</button>
  </div>
  <button class="btn sec" data-act="pedido" id="pedido-btn" style="margin-bottom:12px">🛒 Lista de compras al proveedor</button>
  <button class="btn sec" data-act="consumo" id="consumo-btn" style="margin-bottom:12px">🍽️ Consumo / merma</button>
  ${consumoCard()}
  ${low.length ? `<div class="card warn"><h3>⚠️ Por agotarse (${low.length})</h3><div class="list">${low.map((p) => `<div class="row tap" data-act="producto" data-id="${esc(p.id)}"><div class="l"><div class="t">${esc(p.name)}</div><div class="s">Mínimo ${qtyFmt(p.minStock)}</div></div><div class="r"><div class="a red">${qtyFmt(p.stock)} ${unitSh(p.unit)}</div></div></div>`).join("")}</div><div class="gap"></div><button class="btn" data-act="pedido">🛒 Armar pedido al proveedor</button></div>` : ""}
  <div class="card">
    <input id="p-q" class="in" type="search" placeholder="🔎 Buscar producto" value="${esc(S.prodQ)}" autocomplete="off">
    ${cats.length ? `<div class="chips2"><button class="chip2 ${!S.prodCat ? "on" : ""}" data-act="cat" data-c="">Todas</button>${cats.map((c) => `<button class="chip2 ${S.prodCat === c ? "on" : ""}" data-act="cat" data-c="${esc(c)}">${esc(c)}</button>`).join("")}</div>` : ""}
    ${list.length ? `<div class="list" style="margin-top:10px">${list.map((p) => { const u = C.unitPrice(p, S.tasa), m = C.margin(p.cost, u.usd);
      return `<div class="row tap" data-act="producto" data-id="${esc(p.id)}"><div class="l"><div class="t">${esc(p.name)}</div>
        <div class="s">${esc(p.category || "Sin categoría")} · costo ${usd(p.cost || 0)}${m != null ? ` · <span class="${m >= 0 ? "green" : "red"}">margen ${fmt(m, 0)} %</span>` : ""}</div></div>
        <div class="r"><div class="a">${usd(u.usd)}${unitSh(p.unit) ? "/" + unitSh(p.unit) : ""}</div><div class="s">${u.bs > 0 ? bs(u.bs) + (u.fixedBs ? " fijo" : "") : ""}</div><div class="s ${Number(p.stock) <= Number(p.minStock || 0) ? "red" : ""}">${qtyFmt(p.stock)} ${unitSh(p.unit)} en stock</div></div></div>`; }).join("")}</div>`
      : `<div class="empty">${S.data.products.length ? "Nada con ese filtro." : "Agrega tu primer producto con «➕ Producto»."}</div>`}
    ${(() => { const oc = S.data.products.filter((p) => p.oculto); return oc.length ? `<h3>🙈 Productos ocultos (${oc.length})</h3><div class="list">${oc.map((p) => `<div class="row"><div class="l"><div class="t">${esc(p.name)}</div><div class="s">Oculto: no sale en caja ni compras, su historial sigue en tus cuentas</div></div><button class="btn sec small" data-act="producto-restaurar" data-id="${esc(p.id)}">Restaurar</button></div>`).join("")}</div>` : ""; })()}
  </div>`;
}

// ---------- FIADO ----------
function viewFiado() {
  const hid = new Set(S.data.customers.filter((c) => c.hidden).map((c) => c.id));
  const d = Object.values(debtsNow()).filter((x) => !(hid.has(x.id) && x.balance <= 0.004)).sort((a, b) => b.balance - a.balance || a.name.localeCompare(b.name));
  const total = d.reduce((a, x) => a + Math.max(0, x.balance), 0);
  return `<div class="card hero"><div class="label">Te deben en total</div><div class="big">${usd(total)}</div><div class="sub">${S.tasa > 0 ? bs(total * S.tasa) + " a la tasa de hoy" : ""}</div>${baseReady() ? "" : `<div class="sub">⏳ Sumando fiados de meses anteriores… (necesita internet)</div>`}</div>
  ${cobrosCard()}
  <div class="card"><div class="cart-h"><h2>📒 Clientes</h2><button class="btn small" data-act="cliente-nuevo">+ Cliente</button></div>
  <button class="btn small sec" data-act="mensaje-cobro" style="margin-bottom:10px">✏️ Mensaje de cobro ${S.mensajeCobro ? "✅" : "(predeterminado)"}</button>
  ${d.length ? `<div class="list">${d.map((x) => `<div class="row tap ${x.balance > 0.004 ? "fiado" : "sale"}" data-act="cliente" data-id="${esc(x.id)}">
    <div class="l"><div class="t">${esc(x.name)}</div><div class="s">Fiado ${usd(x.fiado)} · abonó ${usd(x.paid)}</div></div>
    <div class="r">${x.balance > 0.004 ? `<div class="a red">Debe ${usd(x.balance)}</div><div class="s">${S.tasa > 0 ? bs(x.balance * S.tasa) : ""}</div>${promesaTag(x)}` : `<span class="tag g">Al día</span>`}</div></div>`).join("")}</div>`
    : `<div class="empty">Nadie te debe. Cuando cobres con «Fiado» en la caja, aparecerá aquí.</div>`}</div>`;
}

function cobrosCard() {
  const L = cobrosList(debtsNow());
  if (!L.atrasados.length && !L.hoy.length && !L.proximos.length) return "";
  const row = (d) => `<div class="row ${d.info.cls === "atrasado" ? "fiado" : ""}"><div class="l" data-act="cliente" data-id="${esc(d.id)}" style="cursor:pointer"><div class="t">${esc(d.name)}</div><div class="s ${d.info.cls === "atrasado" ? "red" : ""}">📅 ${esc(d.info.dia)} · ${esc(d.info.label)}</div></div>
    <div class="r"><div class="a red">${usd(d.balance)}</div>${S.tasa > 0 ? `<div class="s">${bs(d.balance * S.tasa)}</div>` : ""}</div><button class="btn small sec" data-act="cobro-wa" data-id="${esc(d.id)}" aria-label="Cobrar por WhatsApp">💬</button></div>`;
  const sec = (title, arr, cls = "") => arr.length ? `<h3 class="${cls}" style="margin:10px 0 6px">${title}</h3><div class="list">${arr.map(row).join("")}</div>` : "";
  return `<div class="card" id="cobros-card"><h2 style="margin:0">📅 Cobros</h2>
    ${sec(`⏰ Atrasados (${L.atrasados.length})`, L.atrasados, "red")}${sec(`Hoy te toca cobrar (${L.hoy.length})`, L.hoy)}${sec(`Próximos 7 días (${L.proximos.length})`, L.proximos)}
    ${L.luego.length ? `<p class="note">Más adelante: ${L.luego.length} cliente${L.luego.length === 1 ? "" : "s"}.</p>` : ""}</div>`;
}
function cobrosAviso() {
  const L = cobrosList(debtsNow()), n = L.atrasados.length + L.hoy.length;
  if (!n) return "";
  return `<button class="plan-bar" data-act="tab" data-tab="fiado" id="cobros-aviso">📅 ${L.hoy.length ? `Hoy te toca cobrar a <b>${L.hoy.length}</b>` : ""}${L.hoy.length && L.atrasados.length ? " · " : ""}${L.atrasados.length ? `<b>${L.atrasados.length}</b> atrasado${L.atrasados.length === 1 ? "" : "s"}` : ""} · Ver</button>`;
}

// ---------- REPORTES ----------
function gananciaProductoCard(src, gpNeed) {
  const { rows, totals: t } = C.gananciaPorProducto({ ...src, base: baseReady() ? S.base : null, cutoff: S.cutoff }, S.period);
  const signed = (n) => `${n >= 0 ? "+" : "−"}${usd(Math.abs(n))}`;
  const margen = (m) => (m == null ? "" : ` · margen ${fmt(m, 1)} %`);
  const row = (r, bold = false) => `<div class="row" ${bold ? `style="border-top:2px solid var(--border)"` : ""}><div class="l"><div class="t">${bold ? `<b>${esc(r.name)}</b>` : esc(r.name)}</div>
      <div class="s">${qtyFmt(r.unidades)}${unitSh(r.unit) ? " " + unitSh(r.unit) : ""} vendidos · vendido ${usd(r.vendido)}${margen(r.margen)}</div>
      ${r.consumidas > 0 ? `<div class="s">🍽️ ${qtyFmt(r.consumidas)}${unitSh(r.unit) ? " " + unitSh(r.unit) : ""} consumo/merma · costo −${usd(r.costoConsumo)}</div>` : ""}
      <div class="s">ganancia cobrada ${usd(r.gananciaCobrada)} · por cobrar ${usd(r.porCobrar)}</div></div>
      <div class="r"><div class="a ${r.ganancia >= 0 ? "green" : "red"}">${bold ? `<b>${signed(r.ganancia)}</b>` : signed(r.ganancia)}</div><div class="s">${S.tasa > 0 ? bs(r.ganancia * S.tasa) : ""}</div></div></div>`;
  return `<div class="card" id="gp-card"><h3>🏆 Ganancia por producto</h3>
    ${gpNeed ? `<p class="note">⏳ Sumando lo fiado de antes… (necesita internet)</p>` : ""}
    ${rows.length ? `<div class="list">${rows.map((r) => row(r)).join("")}${row({ ...t, name: "Total", unit: "unidad" }, true)}</div>`
      : `<div class="empty">Sin ventas ni consumo/merma en este período.</div>`}
    <p class="note">La ganancia vendida es lo que ganaste al vender; la cobrada es la parte que ya te pagaron. Lo fiado cuenta como cobrado cuando te abonan, empezando por lo más viejo. Lo de Cashea pendiente también cuenta como por cobrar hasta que lo marques recibido. El consumo/merma resta solo el costo de lo que salió sin venderse.</p></div>`;
}
function viewReportes() {
  const per = { hoy: "Hoy", semana: "Semana", mes: "Mes", todo: "Todo" };
  const from = C.periodStart(S.period), RC = ["sales", "abonos", "gastos", "consumos"];
  // 🏆 lo cobrado se reparte desde lo fiado más viejo usando la base guardada
  // (settings.base), sin cargar todo el historial. Solo falta si la base aún no llega.
  const gpNeed = !baseReady() && !covered(0, ["sales", "abonos"]);
  const need = from < S.cutoff && !covered(from, RC);
  if (need) loadOld(from, RC).catch(() => {});
  const src = { products: S.data.products, sales: hist("sales"), abonos: hist("abonos"), gastos: hist("gastos"), consumos: hist("consumos") };
  const R = C.report(src, S.period);
  const K = C.cierre({ sales: src.sales, abonos: src.abonos, gastos: src.gastos, consumos: src.consumos }, S.period);
  return `<div class="card hero">
    <div class="chips">${Object.entries(per).map(([k, l]) => `<button class="chip ${S.period === k ? "on" : ""}" data-act="period" data-p="${k}">${l}</button>`).join("")}</div>
    <div class="label">Ganancia neta · ${per[S.period]}</div>${need ? `<div class="sub">${S.oldLoading ? "⏳ Cargando ventas anteriores…" : "Sin internet: faltan días anteriores."}</div>` : ""}
    <div class="big">${usd(R.gananciaNeta)}</div><div class="sub">${S.tasa > 0 ? bs(R.gananciaNeta * S.tasa) : ""}</div>
  </div>
  <button class="btn big-btn" data-act="cierre">🧮 Cierre de caja de hoy</button><div class="gap"></div>
  ${capitalCard()}
  <div class="stats">
    <div class="stat"><div class="k">Vendido (${R.n} ventas)</div><div class="v green">${usd(R.ventaUsd)}</div><div class="v2">${bsOnly(R.ventaUsd)}</div></div>
    <div class="stat"><div class="k">Costo de lo vendido</div><div class="v">${usd(R.costoUsd)}</div><div class="v2">${bsOnly(R.costoUsd)}</div></div>
    <div class="stat"><div class="k">Ganancia bruta</div><div class="v green">${usd(R.gananciaBruta)}</div><div class="v2">${bsOnly(R.gananciaBruta)}</div></div>
    <div class="stat"><div class="k">Gastos</div><div class="v red">${usd(R.gastosUsd)}</div><div class="v2">${bsOnly(R.gastosUsd)}</div></div>
    ${R.consumoUsd > 0 ? `<div class="stat"><div class="k">🍽️ Consumo / merma (costo)</div><div class="v red">${usd(R.consumoUsd)}</div><div class="v2">${bsOnly(R.consumoUsd)}</div></div>` : ""}
    <div class="stat"><div class="k">Fiado dado</div><div class="v red">${usd(K.fiadoUsd)}</div><div class="v2">${bsOnly(K.fiadoUsd)}</div></div>
    <div class="stat"><div class="k">Abonos cobrados</div><div class="v green">${usd(K.abonosUsd)}</div><div class="v2">${bsOnly(K.abonosUsd)}</div></div>
    ${K.casheaPendienteUsd > 0 ? `<div class="stat"><div class="k">🛍️ Por cobrar a Cashea</div><div class="v red">${usd(K.casheaPendienteUsd)}</div><div class="v2">${bsOnly(K.casheaPendienteUsd)}</div></div>` : ""}
  </div>
  <div class="card"><h3>💳 Cobrado por método</h3>${methodRows(K.byMethod)}</div>
  ${gananciaProductoCard(src, gpNeed)}
  <div class="card" id="consumo-hist"><div class="cart-h"><h3>🍽️ Consumo / merma · ${per[S.period]}</h3><button class="btn small sec" data-act="consumo">+ Anotar</button></div>
    <p class="note">Lo que salió sin venderse. Solo se pierde el costo: no suma venta, no sale de la caja y no crea deuda. Borrar uno devuelve la mercancía al inventario.</p>
    ${consumoRows(src.consumos.filter((m) => C.inPeriod(m.at, S.period)), 40)}</div>
  <div class="card"><h3>💤 Sin movimiento en este período</h3>${R.sinMov.length ? `<div class="list">${R.sinMov.slice(0, 15).map((x) => `<div class="row"><div class="l"><div class="t">${esc(x.name)}</div><div class="s">${qtyFmt(x.stock)} en stock</div></div><div class="r"><div class="a">${usd(x.valor)}</div><div class="s">parado</div></div></div>`).join("")}</div>${R.sinMov.length > 15 ? `<p class="note">y ${R.sinMov.length - 15} más.</p>` : ""}` : `<div class="empty">Todo se movió 👏</div>`}</div>
  <div class="card"><h3>🧾 Ventas</h3><p class="note">Toca una venta para verla o anularla.</p>${salesList(src.sales.filter((s) => C.inPeriod(s.at, S.period)), 40)}</div>`;
}
function methodRows(byMethod) {
  const rows = Object.entries(byMethod).filter(([, m]) => Math.abs(m.amount) > 0.004);
  if (!rows.length) return `<div class="empty">Nada cobrado todavía.</div>`;
  return `<div class="list">${rows.map(([k, m]) => `<div class="row"><div class="l"><div class="t">${METHODS[k]?.icon || ""} ${esc(METHODS[k]?.label || k)}</div><div class="s">${m.n} pago${m.n === 1 ? "" : "s"}</div></div><div class="r"><div class="a">${inCur(m.amount, curOf(k))}</div>${curOf(k) === "VES" ? `<div class="s">≈ ${usd(m.usd)}</div>` : ""}</div></div>`).join("")}</div>`;
}

// ---------- MÁS ----------
function viewMas() {
  const ms = C.periodStart("mes");
  if (ms < S.cutoff && !covered(ms, ["gastos", "purchases"])) loadOld(ms, ["gastos", "purchases"]).catch(() => {});
  const gHoy = hist("gastos").filter((g) => C.inPeriod(g.at, "mes")).sort((a, b) => b.at - a.at);
  const comp = [...hist("purchases")].sort((a, b) => b.at - a.at).slice(0, 5);
  const p = plan();
  return `<div class="card"><h2>🏪 Tu negocio</h2>
    <label class="f" for="m-neg">Nombre (sale en los resúmenes y cobros)</label>
    <div class="searchrow"><input id="m-neg" class="in" placeholder="Ej: Bodega La Esquina" value="${esc(S.negocio)}"><button class="btn small" data-act="save-neg">Guardar</button></div>
    <div class="kv"><span>Tasa</span><b>${rateLine()}</b></div><button class="btn sec" data-act="tasa">Cambiar tasa</button>
  </div>
  <div class="card"><div class="cart-h"><h2>🚚 Compras / reposición</h2><button class="btn small" data-act="compra">+ Compra</button></div>
    ${comp.length ? `<div class="list">${comp.map((c) => `<div class="row buy"><div class="l"><div class="t">${esc(c.supplierName || "Compra")}</div><div class="s">${whenFmt(c.at)} · ${(c.items || []).length} producto${(c.items || []).length === 1 ? "" : "s"}</div></div><div class="r"><div class="a">−${usd(c.totalUsd)}</div></div></div>`).join("")}</div>` : `<div class="empty">Cuando te llegue mercancía, anótala aquí: suma al inventario y actualiza el costo.</div>`}
    <button class="link" data-act="proveedores">🚚 Proveedores (${S.data.suppliers.length})</button></div>
  <div class="card"><div class="cart-h"><h2>💸 Gastos del mes</h2><button class="btn small" data-act="gasto">+ Gasto</button></div>
    ${gHoy.length ? `<div class="list">${gHoy.slice(0, 10).map((g) => `<div class="row fiado"><div class="l"><div class="t">${esc(g.concept)}</div><div class="s">${whenFmt(g.at)} · ${esc(METHODS[g.method]?.label || g.method)} <button class="del" data-act="borrar-gasto" data-id="${esc(g.id)}">borrar</button></div></div><div class="r"><div class="a red">−${inCur(g.amount, g.cur)}</div>${g.cur === "VES" ? `<div class="s">≈ ${usd(g.usd)}</div>` : ""}</div></div>`).join("")}</div>
      <div class="kv"><span>Total del mes</span><b class="red">${usd(gHoy.reduce((a, g) => a + (g.usd || 0), 0))}</b></div>` : `<div class="empty">Luz, alquiler, bolsas, gas… se restan de la ganancia.</div>`}</div>
  <div class="card"><h2>💾 Respaldo</h2><p class="note">Baja una copia de todo. El JSON se puede volver a cargar aquí.</p>
    <div class="two"><button class="btn sec" data-act="export-xlsx">⬇️ Excel</button><button class="btn sec" data-act="export-json">⬇️ JSON</button></div>
    <div class="gap"></div><button class="btn sec" data-act="import-json">⬆️ Cargar respaldo JSON</button></div>
  <div class="card"><h2>📤 Compartir la app</h2><p class="note">Pásale el enlace o el QR a otra bodega. Tú la apruebas desde el panel 👑.</p><button class="btn" data-share>📤 Compartir la app</button></div>
  ${p.kind !== "owner" ? `<div class="card"><h2>💳 Suscripción</h2><p class="note">${p.kind === "free" ? "Tienes acceso gratis 💝" : p.kind === "trial" ? `Prueba gratis hasta el ${esc(dayOnly(p.until))}` : p.kind === "paid" ? `Pagado hasta el ${esc(dayOnly(p.until))}` : "Vencida"}</p>${p.kind !== "free" ? `<button class="btn sec" data-act="pago">Ver precio y cómo pagar</button>` : ""}</div>` : ""}
  ${installBtn()}`;
}

// ---------- hojas (sheets) ----------
function numField(id, label, placeholder = "", value = "") {
  return `<label class="f" for="${id}">${label}</label><div class="numwrap"><input id="${id}" class="in" type="text" inputmode="decimal" autocomplete="off" placeholder="${esc(placeholder)}" value="${esc(value)}"><button type="button" class="comma" data-comma="${id}" aria-label="Poner coma">,</button></div>`;
}
const numStr = (n) => (Number(n) || n === 0 ? String(n).replace(".", ",") : "");
function openSheet(title, inner) {
  $modal.innerHTML = `<div class="overlay" id="ov"><div class="sheet" role="dialog" aria-modal="true"><button class="x" data-close aria-label="Cerrar">✕</button><h2>${title}</h2>${inner}</div></div>`;
  const ov = document.getElementById("ov");
  ov.addEventListener("click", (e) => { if (e.target === ov || e.target.closest("[data-close]")) closeSheet(); });
}
function closeSheet() { stopScan(); $modal.innerHTML = ""; }
const on = (id, fn) => { const el = document.getElementById(id); if (el) el.onclick = fn; return el; };
const onInput = (root, fn) => { if (root) root.addEventListener("input", fn); };
// ----- 📦 calculadora por bulto/gavera + % de ganancia -----
const PCT_CHIPS = [10, 20, 25, 30, 50];
const pctGuardado = () => { try { const n = Number(localStorage.getItem("mb-pct-ganancia")); return n > 0 ? n : 20; } catch { return 20; } };
const guardarPct = (n) => { try { if (Number(n) > 0) localStorage.setItem("mb-pct-ganancia", String(Number(n))); } catch {} };
function bultoHtml(p) {
  const pct = pctGuardado();
  return `<div id="${p}-box">
    <div class="seg"><button type="button" class="p on" data-bmon="bs">Bolívares (Bs)</button><button type="button" class="p" data-bmon="usd">$ Dólares</button></div>
    <div class="two"><div>${numField(p + "-total", "¿Cuánto pagaste en total?", "Ej: 1.000")}</div><div>${numField(p + "-bultos", "¿Cuántos bultos/gaveras?", "Ej: 1", "1")}</div></div>
    ${numField(p + "-por", "¿Cuántas unidades trae cada uno?", "Ej: 24 frescos")}
    <label class="f">¿Cuánto % quieres ganarle? <span style="font-weight:400">(sobre lo que te costó)</span></label>
    <div class="chips2">${PCT_CHIPS.map((n) => `<button type="button" class="chip2 ${n === pct ? "on" : ""}" data-bpct="${n}">${n} %</button>`).join("")}</div>
    <div class="two"><div>${numField(p + "-pct", "Otro %", "Ej: 20", String(pct).replace(".", ","))}</div><div>${numField(p + "-precio", "…o precio de venta c/u", "Ej: 50")}</div></div>
    <p class="note">Ej: una gavera de 24 frescos en Bs 1.000 → cada fresco te sale en Bs 41,67. Con 20 % lo vendes en Bs 50 y ganas Bs 200 en la gavera.</p>
    <div class="preview" id="${p}-prev"></div>
  </div>`;
}
function wireBulto(p) {
  let moneda = "bs";
  const box = document.getElementById(p + "-box");
  const read = () => {
    const td = moneda === "bs";
    const pct = parseNum(val(p + "-pct")), precio = parseNum(val(p + "-precio"), { thousandsDot: td });
    return { moneda, total: parseNum(val(p + "-total"), { thousandsDot: td }), bultos: parseNum(val(p + "-bultos")),
      porBulto: parseNum(val(p + "-por")), pct: Number.isFinite(pct) && pct > -100 ? pct : null,
      precioVenta: precio > 0 ? precio : null, tasa: S.tasa };
  };
  const get = () => { const input = read(), r = C.bultoCalc(input); return r ? { ...r, input } : null; };
  const money = (n, m) => (m === "bs" ? bs(n) : usd(n));
  const prev = () => {
    const el = document.getElementById(p + "-prev"); if (!el) return;
    const r = get();
    if (!r) { el.innerHTML = "Escribe cuánto pagaste en total, cuántos bultos/gaveras son, cuántas unidades trae cada uno y el % (o el precio de venta)."; return; }
    const m = r.moneda;
    const both = (u, b) => [u != null ? `<b>${usd(u)}</b>` : "", b != null ? `<b>${bs(b)}</b>` : ""].filter(Boolean).join(" · ");
    const gU = r.precioUnidadUsd != null && r.costoUnidadUsd != null ? r.precioUnidadUsd - r.costoUnidadUsd : null;
    const gB = r.precioUnidadBs != null && r.costoUnidadBs != null ? r.precioUnidadBs - r.costoUnidadBs : null;
    const pctTxt = r.input.precioVenta ? ` (${fmt(r.pctEfectivo, 1)} % sobre el costo)`
      : Math.abs(r.pctEfectivo - r.input.pct) > 0.05 ? ` (con el redondeo te queda ${fmt(r.pctEfectivo, 1)} %)` : "";
    el.innerHTML = `Son <b>${qtyFmt(r.totalUnidades)} unidades</b>.<br>
      Costo por unidad: ${both(r.costoUnidadUsd, r.costoUnidadBs)}<br>
      💵 Véndela en: ${both(r.precioUnidadUsd, r.precioUnidadBs)} por unidad<br>
      Ganas <b class="${r.gananciaTotal >= 0 ? "green" : "red"}">${both(gU, gB)} por unidad · ${both(r.gananciaTotalUsd, r.gananciaTotalBs)} en total</b>${pctTxt}.<br>
      Venta total: ${both(r.totalVentaUsd, r.totalVentaBs)}${!(S.tasa > 0) ? `<br><span class="red">⚠️ Pon la tasa del día para verlo en ${m === "bs" ? "$ y poder guardarlo" : "bolívares"}.</span>` : ""}`;
  };
  box.querySelectorAll("[data-bmon]").forEach((b) => (b.onclick = () => { moneda = b.dataset.bmon; box.querySelectorAll("[data-bmon]").forEach((x) => x.classList.toggle("on", x === b)); prev(); }));
  box.querySelectorAll("[data-bpct]").forEach((b) => (b.onclick = () => {
    document.getElementById(p + "-pct").value = b.dataset.bpct; document.getElementById(p + "-precio").value = "";
    box.querySelectorAll("[data-bpct]").forEach((x) => x.classList.toggle("on", x === b)); prev();
  }));
  document.getElementById(p + "-pct").addEventListener("input", () => { if (val(p + "-pct").trim()) document.getElementById(p + "-precio").value = ""; });
  document.getElementById(p + "-precio").addEventListener("input", () => { if (val(p + "-precio").trim()) { document.getElementById(p + "-pct").value = ""; box.querySelectorAll("[data-bpct]").forEach((x) => x.classList.remove("on")); } });
  box.addEventListener("input", prev); prev();
  return { get, prev, moneda: () => moneda };
}
const methodOpts = (sel = "efectivo_usd", keys = METHOD_KEYS_SIN_CASHEA) => keys.map((k) => `<option value="${k}" ${k === sel ? "selected" : ""}>${METHODS[k].icon} ${METHODS[k].label} (${METHODS[k].cur === "VES" ? "Bs" : "$"})</option>`).join("");

// ----- tasa -----
function sheetTasa() {
  const opts = ["bcv_usd", "bcv_eur", "paralelo", "manual"];
  openSheet("💱 Tasa del día", `<p class="note">Con esta tasa se calculan los precios en Bs. La automática se actualiza sola cada 30 minutos.</p>
    <div class="src-opts">${opts.map((k) => `<label class="src-opt"><input type="radio" name="t-src" value="${k}" ${S.rateSource === k ? "checked" : ""}> ${RATE_SOURCES[k].label}</label>`).join("")}</div>
    <div id="t-man">${numField("t-val", "Tasa manual (Bs por $)", "Ej: 400,50", numStr(S.manualTasa || S.tasa || ""))}</div>
    <div class="err" id="t-err"></div><button class="btn" id="t-save">Guardar</button>`);
  const sync = () => { document.getElementById("t-man").style.display = document.querySelector('input[name="t-src"]:checked')?.value === "manual" ? "" : "none"; };
  document.querySelectorAll('input[name="t-src"]').forEach((r) => (r.onchange = sync)); sync();
  on("t-save", () => {
    const src = document.querySelector('input[name="t-src"]:checked')?.value || "bcv_usd";
    const upd = { rateSource: src };
    if (src === "manual") { const t = parseNum(val("t-val")); if (!(t > 0)) { document.getElementById("t-err").textContent = "Pon una tasa válida."; return; } upd.tasa = t; upd.manualTasa = t; S.tasa = t; }
    S.rateSource = src;
    fire(S.fb.F.setDoc(settingsRef(), upd, { merge: true }), "Tasa guardada ✅"); closeSheet();
    if (src !== "manual") refreshRate({ manualClick: true }); else render();
  });
}

// ----- productos -----
function sheetProducto(id = null, preset = {}) {
  const p = id ? prodById(id) : { name: preset.name || "", barcode: preset.barcode || "", unit: "unidad", stock: 0, minStock: 0 };
  if (!p) return;
  const cats = C.categories(S.data.products);
  openSheet(id ? "✏️ Producto" : "➕ Producto nuevo", `
    <label class="f" for="p-name">Nombre</label><input id="p-name" class="in" placeholder="Ej: Harina PAN 1 kg" value="${esc(p.name)}">
    <label class="f" for="p-cat">Categoría</label><input id="p-cat" class="in" list="p-cats" placeholder="Ej: Víveres, Charcutería, Bebidas" value="${esc(p.category || "")}"><datalist id="p-cats">${cats.map((c) => `<option value="${esc(c)}">`).join("")}</datalist>
    <label class="f" for="p-bar">Código de barras (opcional)</label><div class="searchrow"><input id="p-bar" class="in" inputmode="numeric" value="${esc(p.barcode || "")}"><button class="btn sec small" id="p-scan" aria-label="Escanear">📷</button></div><div id="p-scanbox"></div>
    <label class="f" for="p-unit">Se vende por</label><select id="p-unit" class="in">${Object.keys(C.UNITS).map((u) => `<option value="${u}" ${p.unit === u ? "selected" : ""}>${u === "unidad" ? "Unidad" : u === "kg" ? "Kilo (kg, con decimales)" : "Paquete"}</option>`).join("")}</select>
    ${numField("p-cost", "Costo en $ (lo que te cuesta)", "Ej: 0,80", numStr(p.cost ?? ""))}
    <label class="chk"><input type="checkbox" id="p-fijo" ${p.bsFijo ? "checked" : ""}> Precio en Bs fijo (no cambia con la tasa)</label>
    <div id="p-usdbox">${numField("p-price", "Precio de venta en $", "Ej: 1,20", numStr(p.price ?? ""))}</div>
    <div id="p-bsbox">${numField("p-pbs", "Precio de venta en Bs (fijo)", "Ej: 300", numStr(p.priceBs ?? ""))}</div>
    <div class="preview" id="p-prev"></div>
    <button type="button" class="btn sec" id="p-bulto-btn">📦 Calcular por bulto/gavera</button>
    <div id="p-bulto" class="hidden">${bultoHtml("pb")}
      <div class="two"><button type="button" class="btn" id="pb-use">Usar estos números</button><button type="button" class="btn sec" id="pb-close">Cerrar calculadora</button></div>
    </div>
    <div class="two">${numField("p-stock", "Hay en stock", "0", numStr(p.stock ?? 0))}${numField("p-min", "Avisar si baja de", "Ej: 5", numStr(p.minStock || ""))}</div>
    <div class="err" id="p-err"></div>
    <button class="btn" id="p-save">Guardar</button>
    ${id ? `<button class="btn red-b" id="p-del">🗑️ Borrar producto</button>` : ""}`);
  const sync = () => {
    const fijo = document.getElementById("p-fijo").checked;
    document.getElementById("p-usdbox").style.display = fijo ? "none" : "";
    document.getElementById("p-bsbox").style.display = fijo ? "" : "none";
    const tmp = { cost: parseNum(val("p-cost")), price: parseNum(val("p-price")), priceBs: parseNum(val("p-pbs"), { thousandsDot: true }), bsFijo: fijo };
    const u = C.unitPrice(tmp, S.tasa), m = C.margin(tmp.cost, u.usd);
    document.getElementById("p-prev").innerHTML = u.usd > 0 ? `Se vende a <b>${usd(u.usd)}</b>${S.tasa > 0 ? ` · <b>${bs(u.bs)}</b>` : ""}${m != null && tmp.cost > 0 ? ` · margen <b class="${m >= 0 ? "green" : "red"}">${fmt(m, 1)} %</b> (ganas ${usd(u.usd - tmp.cost)})` : ""}` : (fijo && !(S.tasa > 0) ? "Pon la tasa para ver el precio en $." : "Escribe el precio.");
  };
  document.getElementById("p-fijo").onchange = sync; onInput(document.getElementById("ov"), sync); sync();
  const pb = wireBulto("pb");
  on("p-bulto-btn", () => { document.getElementById("p-bulto").classList.toggle("hidden"); pb.prev(); });
  on("pb-close", () => document.getElementById("p-bulto").classList.add("hidden"));
  on("pb-use", () => {
    const err = document.getElementById("p-err"), r = pb.get();
    if (!r) { err.textContent = "Completa la calculadora: total, bultos, unidades por bulto y el % (o el precio)."; return; }
    if (r.moneda === "bs" && !(S.tasa > 0)) { err.textContent = "Pon la tasa del día primero: el costo se guarda en $."; return; }
    err.textContent = "";
    document.getElementById("p-cost").value = numStr(C.r4(r.costoUnidadUsd));
    document.getElementById("p-price").value = numStr(C.r2(r.precioUnidadUsd));
    if (r.precioUnidadBs != null) document.getElementById("p-pbs").value = numStr(Math.round(r.precioUnidadBs));
    document.getElementById("p-fijo").checked = r.moneda === "bs";
    guardarPct(r.input.pct);
    document.getElementById("p-bulto").classList.add("hidden"); sync();
    toast("Números puestos ✅ Revisa y guarda el producto");
  });
  on("p-scan", () => scanInto(document.getElementById("p-scanbox"), (code) => { document.getElementById("p-bar").value = code; toast("Código leído ✅"); }));
  on("p-save", () => {
    const err = document.getElementById("p-err");
    const name = val("p-name").trim(); if (!name) { err.textContent = "Escribe el nombre."; return; }
    const fijo = document.getElementById("p-fijo").checked;
    const d = { name, category: val("p-cat").trim(), barcode: val("p-bar").trim(), unit: val("p-unit"), cost: parseNum(val("p-cost")) || 0, bsFijo: fijo,
      price: parseNum(val("p-price")) || 0, priceBs: parseNum(val("p-pbs"), { thousandsDot: true }) || 0, stock: parseNum(val("p-stock")) || 0, minStock: parseNum(val("p-min")) || 0, updatedAt: Date.now() };
    if (fijo ? !(d.priceBs > 0) : !(d.price > 0)) { err.textContent = "Pon el precio de venta."; return; }
    if (d.barcode && S.data.products.some((x) => x.id !== id && String(x.barcode || "") === d.barcode)) { err.textContent = "Ese código ya lo tiene otro producto."; return; }
    const { F } = S.fb;
    if (id) fire(F.updateDoc(userDoc("products", id), d), "Producto guardado ✅");
    else fire(F.setDoc(F.doc(userCol("products")), { ...d, createdAt: Date.now() }), "Producto agregado ✅");
    closeSheet();
  });
  on("p-del", () => {
    const conMov = (S.data.sales || []).some((x) => (x.items || []).some((i) => i.productId === id))
      || (S.data.purchases || []).some((x) => (x.items || []).some((i) => i.productId === id))
      || (S.data.consumos || []).some((x) => x.productId === id)
      || Math.abs(Number(p.stock) || 0) > 1e-9;
    if (conMov) {
      if (!confirm(`«${p.name}» tiene movimientos o mercancía, así que no se borra de raíz: se oculta para no dañar tus cuentas. Dejará de salir en la caja, productos y compras, pero su historial y ganancia quedan. Lo puedes restaurar en Productos. ¿Ocultarlo?`)) return;
      fire(S.fb.F.updateDoc(userDoc("products", id), { oculto: true, updatedAt: Date.now() }), "🙈 Producto oculto. Tus cuentas no cambian");
    } else {
      if (!confirm(`¿Borrar «${p.name}»? No tiene movimientos, se borra completo.`)) return;
      fire(S.fb.F.deleteDoc(userDoc("products", id)), "🗑️ Producto borrado");
    }
    closeSheet();
  });
}
function sheetSubir() {
  const cats = C.categories(S.data.products);
  openSheet("📈 Subir precios", `<p class="note">Sube (o baja, con número negativo) el precio de venta de todos los productos o de una categoría. Los de Bs fijo se redondean a Bs enteros.</p>
    ${numField("s-pct", "Porcentaje (%)", "Ej: 10", "")}
    <label class="f" for="s-cat">¿A cuáles?</label><select id="s-cat" class="in"><option value="">Todos los productos</option>${cats.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("")}</select>
    <div class="preview" id="s-prev"></div><div class="err" id="s-err"></div><button class="btn" id="s-go">Aplicar</button>`);
  const calc = () => C.raisePrices(S.data.products, parseNum(val("s-pct")), val("s-cat") || null);
  const sync = () => {
    const pct = parseNum(val("s-pct")), ch = calc();
    const ex = ch[0] ? prodById(ch[0].id) : null;
    document.getElementById("s-prev").innerHTML = pct ? `${ch.length} producto${ch.length === 1 ? "" : "s"} cambian.${ex ? ` Ej: ${esc(ex.name)} ${ex.bsFijo ? bs(ex.priceBs) + " → " + bs(ch[0].upd.priceBs) : usd(ex.price) + " → " + usd(ch[0].upd.price)}` : ""}` : "Escribe el porcentaje.";
  };
  onInput(document.getElementById("ov"), sync); document.getElementById("s-cat").onchange = sync; sync();
  on("s-go", () => {
    const pct = parseNum(val("s-pct")); if (!pct || pct <= -100) { document.getElementById("s-err").textContent = "Pon un porcentaje válido."; return; }
    const ch = calc(); if (!ch.length) { document.getElementById("s-err").textContent = "No hay productos para cambiar."; return; }
    if (!confirm(`¿Cambiar ${ch.length} precios en ${pct > 0 ? "+" : ""}${fmt(pct, 1)} %?`)) return;
    const { F } = S.fb;
    for (let i = 0; i < ch.length; i += 400) { const b = F.writeBatch(S.fb.db); ch.slice(i, i + 400).forEach((c) => b.update(userDoc("products", c.id), { ...c.upd, updatedAt: Date.now() })); fire(b.commit()); }
    toast(`${ch.length} precios actualizados ✅`); closeSheet();
  });
}

// ----- caja -----
function addProduct(p, qty = null) {
  if (p.unit === "kg" && qty == null) return sheetCantidad(p.id, true);
  const u = C.unitPrice(p, S.tasa);
  if (!(u.usd > 0)) { toast(p.bsFijo ? "Pon la tasa del día para vender en Bs fijo" : "Ese producto no tiene precio"); return; }
  S.cart = C.addToCart(S.cart, p, qty ?? 1, S.tasa); saveCart();
  const inCart = S.cart.find((l) => l.productId === p.id)?.qty || 0;
  if (inCart > (Number(p.stock) || 0)) toast(`⚠️ Solo quedan ${qtyFmt(p.stock)} de ${p.name}`);
  render();
}
function sheetCantidad(pid, adding = false) {
  const p = prodById(pid), line = S.cart.find((l) => l.productId === pid);
  const kg = (p?.unit || line?.unit) === "kg";
  const name = p?.name || line?.name || "";
  const u = p ? C.unitPrice(p, S.tasa) : { usd: line.usd, bs: line.bs };
  openSheet(`${kg ? "⚖️" : "🔢"} ${esc(name)}`, `${numField("q-val", kg ? "Kilos" : "Cantidad", kg ? "Ej: 0,5" : "1", adding ? "" : numStr(line?.qty ?? 1))}
    ${kg ? `<div class="chips2">${[0.25, 0.5, 1, 2].map((k) => `<button class="chip2" data-kg="${k}">${numStr(k)} kg</button>`).join("")}</div>${numField("q-usd", "…o cuánto quiere en $", "Ej: 2", "")}${S.tasa > 0 ? numField("q-bs", "…o cuánto quiere en Bs", "Ej: 500", "") : ""}` : ""}
    <div class="preview" id="q-prev"></div><button class="btn" id="q-ok">${adding ? "Agregar" : "Listo"}</button>`);
  const qv = () => parseNum(val("q-val"));
  const sync = (e) => {
    if (kg && e?.target?.id === "q-usd" && u.usd > 0) document.getElementById("q-val").value = numStr(C.r4(parseNum(val("q-usd")) / u.usd));
    if (kg && e?.target?.id === "q-bs" && u.bs > 0) document.getElementById("q-val").value = numStr(C.r4(parseNum(val("q-bs"), { thousandsDot: true }) / u.bs));
    const q = qv(); document.getElementById("q-prev").innerHTML = q > 0 ? `${qtyFmt(q)}${kg ? " kg" : ""} × ${usd(u.usd)} = <b>${money(q * u.usd)}</b>` : "";
  };
  onInput(document.getElementById("ov"), sync);
  document.querySelectorAll("[data-kg]").forEach((b) => (b.onclick = () => { document.getElementById("q-val").value = numStr(Number(b.dataset.kg)); sync(); }));
  sync();
  setTimeout(() => document.getElementById("q-val")?.focus(), 50);
  on("q-ok", () => {
    const q = qv();
    if (adding) { if (!(q > 0)) return; closeSheet(); addProduct(p, q); return; }
    S.cart = C.setQty(S.cart, pid, q > 0 ? q : 0); saveCart(); closeSheet(); render();
  });
}
function sheetSuelto() {
  openSheet("➕ Producto suelto", `<p class="note">Para algo que no tienes en la lista. No descuenta inventario.</p>
    <label class="f" for="x-name">Qué es</label><input id="x-name" class="in" placeholder="Ej: Chucherías">
    <div class="seg" id="x-cur"><button data-c="USD" class="on">$</button><button data-c="VES">Bs</button></div>
    ${numField("x-amt", "Precio", "Ej: 1,50", "")}${numField("x-cost", "Costo en $ (opcional, para la ganancia)", "", "")}
    <div class="err" id="x-err"></div><button class="btn" id="x-ok">Agregar al carrito</button>`);
  let cur = "USD";
  document.querySelectorAll("#x-cur button").forEach((b) => (b.onclick = () => { cur = b.dataset.c; document.querySelectorAll("#x-cur button").forEach((x) => x.classList.toggle("on", x === b)); }));
  on("x-ok", () => {
    const amt = parseNum(val("x-amt"), { thousandsDot: cur === "VES" });
    if (!(amt > 0)) { document.getElementById("x-err").textContent = "Pon el precio."; return; }
    if (cur === "VES" && !(S.tasa > 0)) { document.getElementById("x-err").textContent = "Pon la tasa primero."; return; }
    const line = { productId: "suelto-" + Date.now(), name: val("x-name").trim() || "Producto suelto", unit: "unidad", qty: 1,
      usd: C.r4(cur === "USD" ? amt : amt / S.tasa), bs: cur === "VES" ? C.r2(amt) : 0, fixedBs: cur === "VES", cost: C.r4(parseNum(val("x-cost")) || 0) };
    S.cart = [...S.cart, line]; saveCart(); closeSheet(); render();
  });
}
function sheetCobrar() {
  cartRefresh();
  const t = C.cartTotals(S.cart, S.tasa);
  if (!S.cart.length) return;
  const custs = S.data.customers.filter((c) => !c.hidden).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  openSheet("💰 Cobrar", `<div class="pay-total"><div class="big">${usd(t.usd)}</div><div class="sub">${S.tasa > 0 ? bs(t.bs) : "Sin tasa: solo puedes cobrar en $"}</div></div>
    <p class="note">Escribe cuánto te da en cada forma de pago (puedes combinar). Toca un nombre para poner el resto ahí.</p>
    <div class="paygrid">${METHOD_KEYS.map((k) => `<div class="payrow"><button class="paylbl" data-fill="${k}">${METHODS[k].icon} ${METHODS[k].label}</button><div class="numwrap"><input id="pay-${k}" class="in" type="text" inputmode="decimal" autocomplete="off" placeholder="${METHODS[k].cur === "VES" ? "Bs" : "$"}" ${METHODS[k].cur === "VES" && !(S.tasa > 0) ? "disabled" : ""}><button type="button" class="comma" data-comma="pay-${k}" aria-label="Poner coma">,</button></div></div>`).join("")}</div>
    <div id="pay-cashea-box" style="display:none">${numField("pay-cashea-inicial", "Inicial que cobraste hoy ($)", "0", "")}<p class="note" id="pay-cashea-note"></p></div>
    <label class="chk"><input type="checkbox" id="pay-fiado"> 📒 Lo que falta queda <b>fiado</b></label>
    <div id="pay-fbox" style="display:none"><label class="f" for="pay-cli">¿A quién?</label><select id="pay-cli" class="in"><option value="">— Elige el cliente —</option>${custs.map((c) => `<option value="${esc(c.id)}">${esc(c.name)}</option>`).join("")}<option value="__new">+ Cliente nuevo…</option></select>
      <div id="pay-newbox" style="display:none"><input id="pay-newname" class="in" placeholder="Nombre del cliente"><input id="pay-newphone" class="in" type="tel" inputmode="tel" placeholder="Teléfono (opcional, para cobrarle por WhatsApp)"></div>
      ${promesaPicker("pay-prom", "📅 ¿Cuándo te paga? (opcional)")}</div>
    <div class="settle" id="pay-st"></div>
    <div id="pay-vbox" style="display:none"><label class="f">Vuelto en</label><div class="seg" id="pay-vc"><button data-c="efectivo_usd" class="on">💵 $</button><button data-c="efectivo_bs">💴 Bs</button><button data-c="pago_movil">📱 Pago Móvil</button></div></div>
    <div class="err" id="pay-err"></div><button class="btn big-btn" id="pay-ok">✅ Listo, vender</button>`);
  let vm = "efectivo_usd";
  const ov = document.getElementById("ov");
  const pays = () => METHOD_KEYS.map((k) => ({ method: k, amount: parseNum(val("pay-" + k), { thousandsDot: METHODS[k].cur === "VES" }), ...(k === "cashea" ? { inicial: parseNum(val("pay-cashea-inicial")) || 0 } : {}) })).filter((p) => p.amount > 0);
  const isFiado = () => document.getElementById("pay-fiado").checked;
  const sync = () => {
    const st = C.settle(t.usd, pays(), S.tasa, { fiado: isFiado() });
    const casAmt = parseNum(val("pay-cashea")) || 0, casIni = parseNum(val("pay-cashea-inicial")) || 0;
    document.getElementById("pay-cashea-box").style.display = casAmt > 0 ? "" : "none";
    if (casAmt > 0) document.getElementById("pay-cashea-note").innerHTML = casIni < 0 || casIni > casAmt + 0.005
      ? `<span class="red">⚠️ La inicial no puede pasar del monto de Cashea (${usd(casAmt)}).</span>`
      : `🛍️ Cashea: inicial hoy <b>${usd(Math.max(0, casIni))}</b> · por cobrar a Cashea <b>${usd(casAmt - Math.max(0, casIni))}</b>. La venta queda cerrada; lo pendiente no entra al efectivo.`;
    document.getElementById("pay-fbox").style.display = isFiado() ? "" : "none";
    document.getElementById("pay-newbox").style.display = val("pay-cli") === "__new" ? "" : "none";
    document.getElementById("pay-vbox").style.display = st.changeUsd > 0 ? "" : "none";
    const vIn = C.vueltoIn(st.changeUsd, curOf(vm), S.tasa);
    document.getElementById("pay-st").innerHTML = `<div class="kv"><span>Pagado</span><b>${money(st.paidUsd)}</b></div>
      ${st.restUsd > 0 ? `<div class="kv"><span>${isFiado() ? "Queda fiado" : "Falta"}</span><b class="red">${usd(st.restUsd)}${S.tasa > 0 ? " · " + bs(st.restBs) : ""}</b></div>` : ""}
      ${st.changeUsd > 0 ? `<div class="kv vuelto"><span>Vuelto</span><b class="green">${inCur(vIn, curOf(vm))}${curOf(vm) === "USD" && S.tasa > 0 ? ` (o ${bs(st.changeBs)})` : curOf(vm) === "VES" ? ` (o ${usd(st.changeUsd)})` : ""}</b></div>` : ""}
      ${st.restUsd <= 0 && st.changeUsd <= 0 && st.paidUsd > 0 ? `<div class="kv"><span>Exacto</span><b class="green">✓</b></div>` : ""}`;
    return st;
  };
  onInput(ov, sync); ov.addEventListener("change", sync);
  wirePromesa("pay-prom");
  ov.querySelectorAll("[data-fill]").forEach((b) => (b.onclick = () => {
    const k = b.dataset.fill, inp = document.getElementById("pay-" + k); if (inp.disabled) { toast("Pon la tasa para cobrar en Bs"); return; }
    inp.value = "";
    const st = C.settle(t.usd, pays(), S.tasa);
    if (st.restUsd <= 0) { sync(); return; }
    const v = METHODS[k].cur === "VES" ? C.r2(st.restUsd * S.tasa) : st.restUsd;
    inp.value = numStr(v); sync();
  }));
  ov.querySelectorAll("#pay-vc button").forEach((b) => (b.onclick = () => { vm = b.dataset.c; ov.querySelectorAll("#pay-vc button").forEach((x) => x.classList.toggle("on", x === b)); sync(); }));
  sync();
  on("pay-ok", () => {
    const err = document.getElementById("pay-err"), { F } = S.fb, b = F.writeBatch(S.fb.db);
    let customer = null;
    const st = sync();
    if (isFiado() && st.restUsd > 0) {
      const cid = val("pay-cli");
      if (cid === "__new") {
        const nm = val("pay-newname").trim(); if (!nm) { err.textContent = "Escribe el nombre del cliente."; return; }
        const ref = F.doc(userCol("customers")); customer = { id: ref.id, name: nm };
        const pm0 = promesaVal("pay-prom");
        b.set(ref, { name: nm, phone: val("pay-newphone").trim(), createdAt: Date.now(), ...(pm0 ? { promesa: pm0 } : {}) });
      } else if (cid) customer = S.data.customers.find((c) => c.id === cid) || null;
      if (!customer) { err.textContent = "Elige a quién le fías."; return; }
      const pm = promesaVal("pay-prom");
      if (pm && cid !== "__new") b.set(userDoc("customers", customer.id), { promesa: pm }, { merge: true });
    }
    let sale;
    try { sale = C.buildSale({ lines: S.cart, payments: pays(), tasa: S.tasa, fiado: isFiado(), customer, vueltoMethod: vm }); }
    catch (e) { err.textContent = e.message; return; }
    const probs = C.stockProblems(S.cart, S.data.products);
    if (probs.length && !confirm(`Según el inventario no alcanza:\n${probs.map((x) => `• ${x.name}: hay ${qtyFmt(x.stock)}, vendes ${qtyFmt(x.need)}`).join("\n")}\n\n¿Vender igual? (el stock quedará en negativo)`)) return;
    b.set(F.doc(userCol("sales")), sale);
    for (const [pid, q] of Object.entries(C.stockDelta(S.cart))) if (prodById(pid)) b.update(userDoc("products", pid), { stock: F.increment(-q) });
    fire(b.commit());
    S.cart = []; saveCart(); S.q = ""; closeSheet(); render();
    const casPend = C.casheaPendiente(sale);
    toast(sale.change ? `Venta lista ✅ Vuelto: ${inCur(sale.change.amount, sale.change.cur)}` : casPend > 0 ? `Venta lista ✅ 🛍️ Por cobrar a Cashea ${usd(casPend)}` : sale.fiadoUsd > 0 ? `Venta lista ✅ Fiado ${usd(sale.fiadoUsd)} a ${sale.customerName}` : "Venta lista ✅");
  });
}
function sheetVentaVer(id) {
  const s = S.data.sales.find((x) => x.id === id) || (S.old.sales || []).find((x) => x.id === id) || Object.values(S.custHist).flatMap((h) => h.sales).find((x) => x.id === id); if (!s) return;
  const cas = C.casheaDe(s);
  openSheet("🧾 Venta", `<div class="s">${whenFmt(s.at)}${s.tasa ? ` · tasa ${bs(s.tasa)}` : ""}</div>
    <div class="list">${(s.items || []).map((i) => `<div class="row"><div class="l"><div class="t">${esc(i.name)}</div><div class="s">${qtyFmt(i.qty)}${i.unit === "kg" ? " kg" : ""} × ${usd(i.usd)}</div></div><div class="r"><div class="a">${usd(i.qty * i.usd)}</div></div></div>`).join("")}</div>
    <div class="kv"><span>Total</span><b>${usd(s.totalUsd)}${s.totalBs ? " · " + bs(s.totalBs) : ""}</b></div>
    <div class="kv"><span>Ganancia</span><b class="green">${usd(s.profitUsd || 0)}</b></div>
    ${(s.payments || []).map((p) => `<div class="kv"><span>${METHODS[p.method]?.icon || ""} ${esc(METHODS[p.method]?.label || p.method)}</span><b>${inCur(p.amount, p.cur)}</b></div>`).join("")}
    ${s.fiadoUsd > 0 ? `<div class="kv"><span>📒 Fiado a ${esc(s.customerName || "")}</span><b class="red">${usd(s.fiadoUsd)}</b></div>` : ""}
    ${cas ? `<div class="kv"><span>🛍️ Cashea · inicial cobrada hoy</span><b>${usd(cas.inicial)}</b></div>
    ${cas.pendiente > 0 ? `<div class="kv"><span>🛍️ Por cobrar a Cashea</span><b class="red">${usd(cas.pendiente)}</b></div><div class="gap"></div><button class="btn sec" id="v-cashea">🛍️ Marcar Cashea recibido</button>`
      : cas.recibido > 0 ? `<div class="kv"><span>🛍️ Cashea</span><b class="green">Cashea recibido ✅</b></div>` : ""}` : ""}
    ${s.change ? `<div class="kv"><span>Vuelto (${esc(METHODS[s.change.method]?.label || "")})</span><b>${inCur(s.change.amount, s.change.cur)}</b></div>` : ""}
    <div class="gap"></div><button class="btn red-b" id="v-del">Anular venta (devuelve el inventario)</button>`);
  on("v-cashea", () => {
    if (readOnly()) return sheetPago();
    if (!confirm(`¿Ya te llegó lo de Cashea (${usd(cas.pendiente)})? Se marcará como recibido.`)) return;
    const payments = C.marcarCasheaRecibido(s);
    s.payments = payments;
    fire(S.fb.F.setDoc(userDoc("sales", id), { payments, casheaRecibidoAt: Date.now() }, { merge: true }), "Cashea recibido ✅");
    closeSheet();
  });
  on("v-del", () => {
    if (readOnly()) return sheetPago();
    if (!confirm("¿Anular esta venta? Se borra y los productos vuelven al inventario.")) return;
    const { F } = S.fb, b = F.writeBatch(S.fb.db);
    b.delete(userDoc("sales", id));
    for (const [pid, q] of Object.entries(C.stockDelta(s.items || []))) if (prodById(pid)) b.update(userDoc("products", pid), { stock: F.increment(q) });
    if (s.fiadoUsd > 0 && s.customerId && S.base && s.at < S.base.asOf) { // venta vieja: ya estaba sumada en la base
      b.set(settingsRef(), { base: { c: { [s.customerId]: { f: F.increment(-s.fiadoUsd) } } } }, { merge: true });
      const x = S.base.c[s.customerId]; if (x) x.f = C.r4((x.f || 0) - s.fiadoUsd);
    }
    dropOld("sales", id);
    for (const h of Object.values(S.custHist)) h.sales = h.sales.filter((x) => x.id !== id);
    fire(b.commit(), "Venta anulada"); closeSheet();
  });
}

// ----- fiado -----
function sheetClienteNuevo(cb = null) {
  openSheet("👤 Cliente nuevo", `<label class="f" for="cn-name">Nombre</label><input id="cn-name" class="in" placeholder="Ej: Sra. María">
    <label class="f" for="cn-phone">Teléfono (opcional)</label><input id="cn-phone" class="in" type="tel" inputmode="tel" placeholder="Ej: 0414-1234567">
    <div class="err" id="cn-err"></div><button class="btn" id="cn-ok">Guardar</button>`);
  on("cn-ok", () => {
    const name = val("cn-name").trim(); if (!name) { document.getElementById("cn-err").textContent = "Escribe el nombre."; return; }
    const ref = S.fb.F.doc(userCol("customers"));
    fire(S.fb.F.setDoc(ref, { name, phone: val("cn-phone").trim(), createdAt: Date.now() }), "Cliente guardado ✅");
    closeSheet(); if (cb) cb(ref.id);
  });
}
function sheetCliente(id) {
  const D = debtsNow()[id]; if (!D) return;
  const cust = S.data.customers.find((c) => c.id === id) || { id, name: D.name };
  const H = custHistAll(id);
  const hasOld = !!(S.base && S.base.c[id] && (S.base.c[id].f || S.base.c[id].p));
  const hist = [
    ...H.sales.filter((s) => s.fiadoUsd > 0).map((s) => ({ at: s.at, t: "fiado", usd: s.fiadoUsd, txt: (s.items || []).map((i) => i.name).slice(0, 3).join(", "), id: s.id })),
    ...H.abonos.map((a) => ({ at: a.at, t: "abono", usd: a.usd, txt: `${METHODS[a.method]?.label || a.method} ${inCur(a.amount, a.cur)}`, id: a.id })),
  ].sort((a, b) => b.at - a.at);
  const msg = C.cobroMessage({ negocio: negocio(), name: cust.name, balanceUsd: D.balance, tasa: S.tasa, tasaLabel: S.rateSource === "manual" ? "la tasa" : RATE_SOURCES[S.rateSource].short, plantilla: S.mensajeCobro });
  const wa = P.waLink(cust.phone, msg) || "https://wa.me/?text=" + encodeURIComponent(msg);
  openSheet(`📒 ${esc(cust.name)}`, `<div class="pay-total"><div class="label">${D.balance > 0.004 ? "Debe" : "Al día"}</div><div class="big ${D.balance > 0.004 ? "red" : "green"}">${usd(Math.max(0, D.balance))}</div><div class="sub">${S.tasa > 0 && D.balance > 0.004 ? bs(D.balance * S.tasa) + " a la tasa de hoy" : ""}</div></div>
    ${D.balance > 0.004 ? (() => { const i = promesaInfo(cust.promesa); return `<p class="note" id="cl-promline">${i ? `📅 Prometió pagar: <b class="${i.cls === "atrasado" ? "red" : ""}">${esc(i.dia)}</b> (${esc(i.label)})${cust.promesaNota ? " · " + esc(cust.promesaNota) : ""} <button class="link" id="cl-prom">Cambiar</button><button class="link" id="cl-promx">Quitar</button>` : `Sin fecha de pago <button class="link" id="cl-prom">📅 Poner fecha</button>`}</p>`; })() : ""}
    ${D.balance > 0.004 ? `<div class="two"><button class="btn" id="cl-ab">💵 Abonar</button><a class="btn sec" href="${esc(wa)}" target="_blank" rel="noopener">💬 Cobrar por WhatsApp</a></div>` : ""}
    <div class="gap"></div><button class="btn sec" id="cl-estado">🧾 Estado de cuenta</button>
    <p class="note">${cust.phone ? "Tel: " + esc(cust.phone) : "Sin teléfono: el cobro se abre en WhatsApp para que elijas el contacto."} <button class="link" id="cl-ed">Editar</button></p>
    <h3>Historial</h3>${hist.length ? `<div class="list">${hist.map((h) => `<div class="row ${h.t === "fiado" ? "fiado" : "sale"}"><div class="l"><div class="t">${h.t === "fiado" ? "Fiado" : "Abono"}</div><div class="s">${whenFmt(h.at)} · ${esc(h.txt)}${h.t === "abono" ? ` <button class="del" data-delab="${esc(h.id)}">borrar</button>` : ""}</div></div><div class="r"><div class="a ${h.t === "fiado" ? "red" : "green"}">${h.t === "fiado" ? "+" : "−"}${usd(h.usd)}</div></div></div>`).join("")}</div>` : `<div class="empty">Sin movimientos.</div>`}
    ${hasOld && !S.custHist[id] ? `<button class="btn sec" id="cl-old">📜 Ver movimientos de meses anteriores</button>` : ""}`);
  on("cl-ab", () => sheetAbono(id));
  on("cl-prom", () => { if (readOnly()) return sheetPago(); sheetPromesa(id); });
  on("cl-promx", () => { if (readOnly()) return sheetPago(); fire(S.fb.F.setDoc(userDoc("customers", id), { promesa: S.fb.F.deleteField(), promesaNota: S.fb.F.deleteField() }, { merge: true }), "Fecha quitada"); closeSheet(); });
  on("cl-estado", () => estadoBodega(id));
  on("cl-old", async () => { const b = document.getElementById("cl-old"); if (b) { b.disabled = true; b.textContent = "⏳ Cargando…"; } try { await loadCustHist(id); sheetCliente(id); } catch { toast("No se pudo cargar (¿sin internet?)"); if (b) { b.disabled = false; b.textContent = "📜 Ver movimientos de meses anteriores"; } } });
  on("cl-ed", () => {
    openSheet("✏️ Cliente", `<label class="f" for="ce-name">Nombre</label><input id="ce-name" class="in" value="${esc(cust.name)}"><label class="f" for="ce-phone">Teléfono</label><input id="ce-phone" class="in" type="tel" inputmode="tel" value="${esc(cust.phone || "")}"><button class="btn" id="ce-ok">Guardar</button><div class="gap"></div><button class="btn red-b" id="ce-del">🗑️ Borrar cliente</button>`);
    on("ce-del", () => {
      if (readOnly()) return sheetPago();
      if (D.balance > 0.004) { alert(`${cust.name} todavía debe ${usd(D.balance)}. Para borrarlo, primero regístrale el abono o anula sus ventas fiadas (Reportes → Ventas).`); return; }
      if (!confirm(`¿Borrar a ${cust.name} de tu lista de fiado? Las ventas y abonos ya hechos se quedan en tus reportes.`)) return;
      const tieneHist = hasOld || H.sales.some((s) => s.fiadoUsd > 0) || H.abonos.length > 0;
      fire(tieneHist ? S.fb.F.setDoc(userDoc("customers", id), { name: cust.name, phone: cust.phone || "", hidden: true }, { merge: true }) : S.fb.F.deleteDoc(userDoc("customers", id)), "Cliente borrado");
      closeSheet();
    });
    on("ce-ok", () => { if (readOnly()) return sheetPago(); const name = val("ce-name").trim() || cust.name; fire(S.fb.F.setDoc(userDoc("customers", id), { name, phone: val("ce-phone").trim() }, { merge: true }), "Guardado ✅"); closeSheet(); });
  });
  document.querySelectorAll("[data-delab]").forEach((b) => (b.onclick = () => {
    if (readOnly()) return sheetPago(); if (!confirm("¿Borrar este abono?")) return;
    const aid = b.dataset.delab, a = H.abonos.find((x) => x.id === aid);
    const { F } = S.fb, wb = F.writeBatch(S.fb.db);
    wb.delete(userDoc("abonos", aid));
    if (a && S.base && a.at < S.base.asOf) { // abono viejo: ya estaba sumado en la base
      wb.set(settingsRef(), { base: { c: { [id]: { p: F.increment(-(a.usd || 0)) } } } }, { merge: true });
      const x = S.base.c[id]; if (x) x.p = C.r4((x.p || 0) - (a.usd || 0));
    }
    dropOld("abonos", aid);
    if (S.custHist[id]) S.custHist[id].abonos = S.custHist[id].abonos.filter((x) => x.id !== aid);
    fire(wb.commit(), "Abono borrado"); closeSheet();
  }));
}
function sheetPromesa(id) {
  const c = S.data.customers.find((x) => x.id === id); if (!c) return;
  openSheet(`📅 ¿Cuándo te paga ${esc(c.name)}?`, `${promesaPicker("p-prom", "Fecha en que prometió pagar", c.promesa || null)}
    <label class="f" for="p-nota">Nota (opcional)</label><input id="p-nota" class="in" maxlength="60" placeholder="Ej: cuando cobre la quincena" value="${esc(c.promesaNota || "")}">
    <button class="btn" id="p-ok">Guardar</button>`);
  wirePromesa("p-prom");
  on("p-ok", () => {
    if (readOnly()) return sheetPago();
    const pm = promesaVal("p-prom"), nota = val("p-nota").trim().slice(0, 60), F = S.fb.F;
    fire(F.setDoc(userDoc("customers", id), pm ? { promesa: pm, promesaNota: nota ? nota : F.deleteField() } : { promesa: F.deleteField(), promesaNota: F.deleteField() }, { merge: true }), pm ? `📅 Te paga el ${diaCorto(pm)}` : "Fecha quitada");
    closeSheet();
  });
}
const MENSAJE_VARS = [["saludo", "Buenos días / tardes / noches según la hora"], ["nombre", "Nombre del cliente"], ["negocio", "Nombre de tu negocio"], ["monto", "Lo que debe en $"], ["monto_bs", "Lo que debe en Bs"], ["deuda", "Frase completa de la deuda"], ["cierre", "Frase final de gracias"]];
function sheetMensajeCobro(back) {
  openSheet("✏️ Mensaje de cobro", `<p class="note">Este texto queda guardado y se usa cada vez que cobras por WhatsApp. Escribe lo que quieras: si pones <b>{saludo}</b> saluda solo según la hora, o escribe tu propio «Buenos días» fijo.</p>
    <label class="f" for="mc-text">Tu mensaje predeterminado</label>
    <textarea id="mc-text" class="in" rows="7">${esc(S.mensajeCobro || C.MENSAJE_COBRO_DEFAULT)}</textarea>
    <p class="note" style="margin:8px 0 2px">Toca para insertar en el texto:</p>
    <div class="chips2">${MENSAJE_VARS.map(([k, d]) => `<button type="button" class="chip2" data-mc-var="${k}" title="${esc(d)}">{${k}}</button>`).join("")}</div>
    <p class="note">${MENSAJE_VARS.map(([k, d]) => `<b>{${k}}</b> ${esc(d)}`).join(" · ")}</p>
    <label class="f">Vista previa (cliente de ejemplo)</label>
    <div id="mc-preview" class="note" style="white-space:pre-wrap;border:1px solid var(--border);border-radius:10px;padding:10px"></div>
    <div class="err" id="f-err"></div>
    <button class="btn" id="mc-ok">Guardar mensaje</button><div class="gap"></div>
    <button class="btn sec" id="mc-reset">↩️ Restablecer el mensaje predeterminado</button>`);
  const ta = document.getElementById("mc-text"), prev = document.getElementById("mc-preview");
  const draw = () => { prev.textContent = C.cobroMessage({ negocio: negocio(), name: "Carmen", balanceUsd: 10, tasa: S.tasa > 0 ? S.tasa : 400, tasaLabel: S.rateSource === "manual" ? "la tasa" : RATE_SOURCES[S.rateSource].short, plantilla: ta.value }); };
  ta.addEventListener("input", draw); draw();
  document.querySelectorAll("[data-mc-var]").forEach((btn) => btn.onclick = () => {
    const ins = `{${btn.dataset.mcVar}}`, a = ta.selectionStart ?? ta.value.length, b = ta.selectionEnd ?? ta.value.length;
    ta.value = ta.value.slice(0, a) + ins + ta.value.slice(b); ta.focus();
    try { ta.setSelectionRange(a + ins.length, a + ins.length); } catch {}
    draw();
  });
  const save = async (texto, msg) => {
    try { await S.fb.F.setDoc(settingsRef(), { mensajeCobro: texto }, { merge: true }); S.mensajeCobro = texto; toast(msg); if (back) back(); else closeSheet(); }
    catch (e) { document.getElementById("f-err").textContent = e.code || e.message; }
  };
  document.getElementById("mc-ok").onclick = () => {
    const t = C.cleanMensajeCobro(ta.value);
    if (!t) return (document.getElementById("f-err").textContent = "Escribe el mensaje o toca «Restablecer».");
    save(t === C.MENSAJE_COBRO_DEFAULT ? "" : t, "Mensaje de cobro guardado ✅");
  };
  document.getElementById("mc-reset").onclick = () => { ta.value = C.MENSAJE_COBRO_DEFAULT; draw(); save("", "Mensaje predeterminado restablecido ↩️"); };
}
function cobroWa(id) {
  const D = debtsNow()[id]; if (!D) return;
  const cust = S.data.customers.find((c) => c.id === id) || { id, name: D.name };
  const msg = C.cobroMessage({ negocio: negocio(), name: cust.name, balanceUsd: D.balance, tasa: S.tasa, tasaLabel: S.rateSource === "manual" ? "la tasa" : RATE_SOURCES[S.rateSource].short, plantilla: S.mensajeCobro });
  window.open(P.waLink(cust.phone, msg) || "https://wa.me/?text=" + encodeURIComponent(msg), "_blank", "noopener");
}
export function bodegaMovs(H) {
  return [
    ...H.sales.filter((s) => s.fiadoUsd > 0).map((s) => ({ at: s.at, t: "fiado", usd: s.fiadoUsd, txt: (s.items || []).map((i) => `${qtyFmt(i.qty)}${i.unit === "kg" ? " kg" : ""} ${i.name}`).join(", ") || "Fiado" })),
    ...H.abonos.map((a) => ({ at: a.at, t: "abono", usd: a.usd, txt: `Abono · ${METHODS[a.method]?.label || a.method}` })),
  ];
}
function estadoBodega(id) {
  const D0 = debtsNow()[id]; if (!D0) return;
  const cust = S.data.customers.find((c) => c.id === id) || { id, name: D0.name };
  sheetEstadoCuenta({ id, app: APP_NAME, accent: "#15803d", negocio: negocio(), cliente: cust.name, phone: cust.phone, promesa: cust.promesa || null,
    load: () => (S.custHist[id] ? null : loadCustHist(id)), movs: () => bodegaMovs(custHistAll(id)), debe: () => debtsNow()[id]?.balance ?? D0.balance });
}
/** Movimientos de un cliente: lo reciente + lo viejo si ya se cargó. */
function custHistAll(id) {
  const old = S.custHist[id] || { sales: (S.old.sales || []).filter((s) => s.customerId === id), abonos: (S.old.abonos || []).filter((a) => a.customerId === id) };
  return { sales: C.mergeHist(old.sales, S.data.sales.filter((s) => s.customerId === id), S.cutoff), abonos: C.mergeHist(old.abonos, S.data.abonos.filter((a) => a.customerId === id), S.cutoff) };
}
async function loadCustHist(id) {
  const { F } = S.fb, q = (c) => F.getDocs(F.query(userCol(c), F.where("customerId", "==", id))); // un solo campo: no necesita índice
  const [qs, qa] = await Promise.all([q("sales"), q("abonos")]);
  const map = (qq) => qq.docs.map((d) => ({ id: d.id, ...d.data() })).filter((x) => !((x.at || 0) >= S.cutoff));
  S.custHist[id] = { sales: map(qs), abonos: map(qa) };
}
function sheetAbono(id) {
  const D = debtsNow()[id]; if (!D) return;
  const cust = S.data.customers.find((c) => c.id === id) || { id, name: D.name };
  openSheet(`💵 Abono de ${esc(cust.name)}`, `<p class="note">Debe <b>${usd(D.balance)}</b>${S.tasa > 0 ? ` (${bs(D.balance * S.tasa)})` : ""}.</p>
    <label class="f" for="ab-m">Cómo pagó</label><select id="ab-m" class="in">${methodOpts()}</select>
    ${numField("ab-amt", "Monto", "", "")}<button class="link" id="ab-all">Pagó todo</button>
    <div class="preview" id="ab-prev"></div>
    <div id="ab-promwrap" style="display:none">${promesaPicker("ab-prom", "📅 ¿Y el resto cuándo? (opcional)", cust.promesa || null)}</div>
    <div class="err" id="ab-err"></div><button class="btn" id="ab-ok">Guardar abono</button>`);
  const amt = () => parseNum(val("ab-amt"), { thousandsDot: curOf(val("ab-m")) === "VES" });
  const sync = () => { const u = C.payUsd({ method: val("ab-m"), amount: amt() }, S.tasa); document.getElementById("ab-prev").innerHTML = u > 0 ? `= ${usd(u)} · le queda ${usd(Math.max(0, D.balance - u))}` : ""; document.getElementById("ab-promwrap").style.display = u > 0 && D.balance - u > 0.004 ? "" : "none"; };
  wirePromesa("ab-prom");
  const ov = document.getElementById("ov"); onInput(ov, sync); ov.addEventListener("change", sync);
  on("ab-all", () => { const m = val("ab-m"); document.getElementById("ab-amt").value = numStr(curOf(m) === "VES" ? C.r2(D.balance * S.tasa) : D.balance); sync(); });
  on("ab-ok", () => {
    let a; try { a = C.buildAbono({ customer: cust, method: val("ab-m"), amount: amt(), tasa: S.tasa }); } catch (e) { document.getElementById("ab-err").textContent = e.message; return; }
    const { F } = S.fb, wb = F.writeBatch(S.fb.db);
    wb.set(F.doc(userCol("abonos")), a);
    // fecha prometida: pagó todo → se quita; abono parcial → la nueva fecha (o se quita si la dejó vacía)
    const full = D.balance - a.usd <= 0.004, pm = full ? null : promesaVal("ab-prom");
    if (S.data.customers.some((c) => c.id === id) && (pm || cust.promesa)) wb.set(userDoc("customers", id), pm ? { promesa: pm } : { promesa: F.deleteField(), promesaNota: F.deleteField() }, { merge: true });
    fire(wb.commit(), `Abono ${usd(a.usd)} guardado ✅`); closeSheet();
  });
}

// ----- compras / proveedores -----
function sheetCompra() {
  const lines = [];
  const sups = [...S.data.suppliers].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  const prods = S.data.products.filter((p) => !p.oculto).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  if (!prods.length) { toast("Primero agrega tus productos"); return; }
  openSheet("🚚 Compra / reposición", `<label class="f" for="co-sup">Proveedor (opcional)</label><select id="co-sup" class="in"><option value="">— Sin proveedor —</option>${sups.map((s) => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join("")}</select>
    <div class="card inner"><label class="f" for="co-p">Producto</label><select id="co-p" class="in">${prods.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (hay ${qtyFmt(p.stock)})</option>`).join("")}</select>
      <div class="two">${numField("co-q", "Cantidad que llegó", "Ej: 24", "")}${numField("co-c", "Costo c/u en $", "", "")}</div>
      ${S.tasa > 0 ? numField("co-cbs", "…o costo c/u en Bs", "", "") : ""}
      <button type="button" class="btn sec" id="co-bulto-btn">📦 Calcular por bulto/gavera</button>
      <div id="co-bulto" class="hidden">${bultoHtml("cb")}
        <div class="two"><button type="button" class="btn" id="cb-use">Usar estos números</button><button type="button" class="btn sec" id="cb-close">Cerrar calculadora</button></div>
      </div>
      <button class="btn sec" id="co-add">+ Agregar a la compra</button></div>
    <div id="co-list"></div><div class="err" id="co-err"></div><button class="btn" id="co-ok">Guardar compra</button>`);
  const fillCost = () => { const p = prodById(val("co-p")); document.getElementById("co-c").value = p && p.cost ? numStr(p.cost) : ""; const cb = document.getElementById("co-cbs"); if (cb) cb.value = ""; };
  document.getElementById("co-p").onchange = fillCost; fillCost();
  const cbs = document.getElementById("co-cbs"); if (cbs) cbs.addEventListener("input", () => { const v = parseNum(cbs.value, { thousandsDot: true }); document.getElementById("co-c").value = v > 0 ? numStr(C.r4(v / S.tasa)) : ""; });
  const cb = wireBulto("cb");
  on("co-bulto-btn", () => { document.getElementById("co-bulto").classList.toggle("hidden"); cb.prev(); });
  on("cb-close", () => document.getElementById("co-bulto").classList.add("hidden"));
  on("cb-use", () => {
    const err = document.getElementById("co-err"), r = cb.get();
    if (!r) { err.textContent = "Completa la calculadora: total, bultos, unidades por bulto y el % (o el precio)."; return; }
    if (r.moneda === "bs" && !(S.tasa > 0)) { err.textContent = "Pon la tasa del día primero: el costo se guarda en $."; return; }
    err.textContent = "";
    document.getElementById("co-q").value = numStr(r.totalUnidades);
    document.getElementById("co-c").value = numStr(C.r4(r.costoUnidadUsd));
    const cbsEl = document.getElementById("co-cbs"); if (cbsEl && r.costoUnidadBs != null) cbsEl.value = numStr(C.r2(r.costoUnidadBs));
    guardarPct(r.input.pct);
    document.getElementById("co-bulto").classList.add("hidden");
    toast(`Puesto: ${qtyFmt(r.totalUnidades)} unidades · vender a ${r.moneda === "bs" ? bs(r.precioUnidad) : usd(r.precioUnidad)} c/u`);
  });
  const draw = () => { const tot = lines.reduce((a, l) => a + l.qty * l.cost, 0);
    document.getElementById("co-list").innerHTML = lines.length ? `<div class="list">${lines.map((l, i) => `<div class="row"><div class="l"><div class="t">${esc(l.name)}</div><div class="s">${qtyFmt(l.qty)} × ${usd(l.cost)} <button class="del" data-rm="${i}">quitar</button></div></div><div class="r"><div class="a">${usd(l.qty * l.cost)}</div></div></div>`).join("")}</div><div class="kv"><span>Total</span><b>${money(tot)}</b></div>` : "";
    document.querySelectorAll("[data-rm]").forEach((b) => (b.onclick = () => { lines.splice(Number(b.dataset.rm), 1); draw(); }));
  };
  on("co-add", () => {
    const p = prodById(val("co-p")), q = parseNum(val("co-q")), c = parseNum(val("co-c"));
    if (!p || !(q > 0)) { document.getElementById("co-err").textContent = "Pon la cantidad."; return; }
    if (!(c >= 0)) { document.getElementById("co-err").textContent = "Pon el costo."; return; }
    document.getElementById("co-err").textContent = "";
    lines.push({ productId: p.id, name: p.name, qty: q, cost: C.r4(c) }); document.getElementById("co-q").value = ""; draw();
  });
  on("co-ok", () => {
    if (!lines.length) { document.getElementById("co-err").textContent = "Agrega al menos un producto."; return; }
    const { F } = S.fb, b = F.writeBatch(S.fb.db), sup = S.data.suppliers.find((s) => s.id === val("co-sup"));
    const total = C.r2(lines.reduce((a, l) => a + l.qty * l.cost, 0));
    b.set(F.doc(userCol("purchases")), { at: Date.now(), supplierId: sup?.id || null, supplierName: sup?.name || "", items: lines, totalUsd: total, tasa: S.tasa || null });
    const last = {}; for (const l of lines) last[l.productId] = { qty: (last[l.productId]?.qty || 0) + l.qty, cost: l.cost };
    for (const [pid, x] of Object.entries(last)) b.update(userDoc("products", pid), { stock: F.increment(x.qty), cost: x.cost, updatedAt: Date.now() });
    fire(b.commit(), `Compra guardada ✅ (${usd(total)})`); closeSheet();
  });
}
function sheetProveedores() {
  const sups = [...S.data.suppliers].sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  openSheet("🚚 Proveedores", `${sups.length ? `<div class="list">${sups.map((s) => `<div class="row"><div class="l"><div class="t">${esc(s.name)}</div><div class="s">${esc(s.phone || "")} <button class="del" data-delsup="${esc(s.id)}">borrar</button></div></div></div>`).join("")}</div>` : `<div class="empty">Sin proveedores todavía.</div>`}
    <label class="f" for="sp-name">Nuevo proveedor</label><input id="sp-name" class="in" placeholder="Ej: Distribuidora Polar"><input id="sp-phone" class="in" type="tel" inputmode="tel" placeholder="Teléfono (opcional)">
    <button class="btn" id="sp-ok">Agregar</button>`);
  on("sp-ok", () => { if (readOnly()) return sheetPago(); const name = val("sp-name").trim(); if (!name) return; fire(S.fb.F.setDoc(S.fb.F.doc(userCol("suppliers")), { name, phone: val("sp-phone").trim(), createdAt: Date.now() }), "Proveedor agregado ✅"); closeSheet(); });
  document.querySelectorAll("[data-delsup]").forEach((b) => (b.onclick = () => { if (readOnly()) return sheetPago(); if (!confirm("¿Borrar este proveedor?")) return; fire(S.fb.F.deleteDoc(userDoc("suppliers", b.dataset.delsup)), "Borrado"); closeSheet(); }));
}

// ----- gastos -----
const GASTOS_RAPIDOS = ["Luz", "Agua", "Alquiler", "Bolsas", "Gas", "Internet", "Sueldo", "Transporte", "Aseo"];
function sheetGasto() {
  openSheet("💸 Gasto", `<div class="chips2">${GASTOS_RAPIDOS.map((g) => `<button class="chip2" data-g="${g}">${g}</button>`).join("")}</div>
    <label class="f" for="g-c">En qué</label><input id="g-c" class="in" placeholder="Ej: Bolsas">
    <label class="f" for="g-m">Cómo lo pagaste</label><select id="g-m" class="in">${methodOpts()}</select>
    ${numField("g-a", "Monto", "", "")}<div class="preview" id="g-prev"></div>
    <p class="note">Si lo pagas con efectivo de la caja, se resta del efectivo esperado en el cierre.</p>
    <div class="err" id="g-err"></div><button class="btn" id="g-ok">Guardar gasto</button>`);
  document.querySelectorAll("[data-g]").forEach((b) => (b.onclick = () => { document.getElementById("g-c").value = b.dataset.g; }));
  const amt = () => parseNum(val("g-a"), { thousandsDot: curOf(val("g-m")) === "VES" });
  const sync = () => { const u = C.payUsd({ method: val("g-m"), amount: amt() }, S.tasa); document.getElementById("g-prev").innerHTML = u > 0 && curOf(val("g-m")) === "VES" ? `≈ ${usd(u)}` : ""; };
  const ov = document.getElementById("ov"); onInput(ov, sync); ov.addEventListener("change", sync);
  on("g-ok", () => {
    let g; try { g = C.buildGasto({ concept: val("g-c"), method: val("g-m"), amount: amt(), tasa: S.tasa }); } catch (e) { document.getElementById("g-err").textContent = e.message; return; }
    fire(S.fb.F.setDoc(S.fb.F.doc(userCol("gastos")), g), "Gasto guardado ✅"); closeSheet();
  });
}

// ----- 🍽️ consumo / merma -----
// Sale del inventario sin venderse: baja el stock y se pierde solo el costo guardado
// del producto. No crea venta, fiado ni movimiento de caja.
function sheetConsumo() {
  const items = S.data.products.filter((x) => !x.oculto && Number(x.stock) > 1e-9).sort((a, b) => (a.name || "").localeCompare(b.name || ""));
  if (!items.length) { toast("No tienes mercancía en inventario"); return; }
  openSheet("🍽️ Consumo / merma", `<p class="note">Para lo que salió del inventario sin venderse: se lo comieron, se dañó, se venció o lo regalaste. Se descuenta solo el <b>costo</b>, no el precio de venta, y no suma venta ni deuda ni sale de la caja.</p>
    <label class="f" for="cm-prod">Producto</label><select id="cm-prod" class="in">${items.map((x) => `<option value="${esc(x.id)}">${esc(x.name)} — quedan ${qtyFmt(x.stock)}${unitSh(x.unit) ? " " + unitSh(x.unit) : ""}</option>`).join("")}</select>
    <div id="cm-stock" class="note" style="margin-top:4px"></div>
    ${numField("cm-qty", "Cantidad", "Ej: 1", "1")}
    <label class="f">Motivo</label>
    <div class="chips2" id="cm-motivos">${Object.entries(C.MOTIVOS_CONSUMO).map(([k, l], i) => `<button type="button" class="chip2 ${i === 0 ? "on" : ""}" data-motivo="${k}">${l}</button>`).join("")}</div>
    <label class="f" for="cm-nota">Nota (opcional)</label><input id="cm-nota" class="in" maxlength="80" placeholder="Ej: se venció / se lo comieron">
    <div class="preview" id="cm-prev"></div>
    <div class="err" id="cm-err"></div><button class="btn" id="cm-ok">Guardar consumo</button>
    <div class="gap"></div><button class="btn sec" id="cm-close">✖️ Cerrar</button>`);
  let motivo = "consumo";
  document.querySelectorAll("#cm-motivos [data-motivo]").forEach((b) => (b.onclick = () => {
    motivo = b.dataset.motivo;
    document.querySelectorAll("#cm-motivos [data-motivo]").forEach((x) => x.classList.toggle("on", x === b));
  }));
  const prev = () => {
    const x = prodById(val("cm-prod")); if (!x) return;
    const u = unitSh(x.unit) ? " " + unitSh(x.unit) : "", costo = Number(x.cost) || 0;
    document.getElementById("cm-stock").textContent = `Quedan ${qtyFmt(x.stock)}${u} · costo ${usd(costo)}${u ? "/" + unitSh(x.unit) : " c/u"}`;
    const q = parseNum(val("cm-qty"));
    document.getElementById("cm-prev").innerHTML = q > 0
      ? `Salen <b>${qtyFmt(q)}${u} ${esc(x.name)}</b> del inventario.<br>Se descuenta el costo: <b class="red">−${usd(q * costo)}</b>${S.tasa > 0 ? ` · −${bs(q * costo * S.tasa)}` : ""}<br>Te quedarán: <b>${qtyFmt(Math.max(0, Number(x.stock) - q))}${u}</b>${q > Number(x.stock) + 1e-9 ? `<br><span class="red">Ojo: solo te quedan ${qtyFmt(x.stock)}${u}.</span>` : ""}`
      : "Escribe la cantidad para ver la cuenta.";
  };
  document.getElementById("ov").addEventListener("input", prev);
  document.getElementById("cm-prod").addEventListener("change", prev);
  prev();
  on("cm-close", closeSheet);
  on("cm-ok", () => {
    if (readOnly()) return sheetPago();
    const err = document.getElementById("cm-err"); err.textContent = "";
    let doc;
    try { doc = C.buildConsumo({ product: prodById(val("cm-prod")), qty: parseNum(val("cm-qty")), motivo, nota: val("cm-nota"), tasa: S.tasa }); }
    catch (e) { err.textContent = e.message; return; }
    const { F } = S.fb, b = F.writeBatch(S.fb.db);
    b.set(F.doc(userCol("consumos")), doc);
    b.update(userDoc("products", doc.productId), { stock: F.increment(-doc.qty), updatedAt: Date.now() });
    fire(b.commit(), `🍽️ Consumo guardado: −${usd(doc.costoUsd)} de costo`);
    closeSheet();
  });
}
function borrarConsumo(id) {
  const m = hist("consumos").find((x) => x.id === id); if (!m) return;
  if (!confirm(`¿Borrar este ${motivoLbl(m.motivo).replace(/^\S+ /, "").toLowerCase()} de ${qtyFmt(m.qty)} ${m.productName || ""}? La mercancía vuelve al inventario y la ganancia se restaura.`)) return;
  const { F } = S.fb, b = F.writeBatch(S.fb.db);
  b.delete(userDoc("consumos", id));
  if (prodById(m.productId)) b.update(userDoc("products", m.productId), { stock: F.increment(Number(m.qty) || 0), updatedAt: Date.now() });
  dropOld("consumos", id);
  fire(b.commit(), "Consumo borrado: inventario restaurado");
}

// ----- 💰 capital y liquidación -----
// Separar el capital de trabajo (prestado o propio) de la ganancia: cuánto se puede
// retirar sin descapitalizarse. Todo el historial, no el período de Reportes.
// Definiciones en calc.js liquidacion() (consumo ya restado en la ganancia vendida
// y cobrada; gastos se restan una sola vez; Cashea pendiente es por cobrar).
const CAP_COLS = ["sales", "abonos", "purchases", "gastos", "consumos"];
const capFull = () => covered(0, CAP_COLS);
const liquidacionNow = () => C.liquidacion({ products: S.data.products, customers: S.data.customers,
  sales: hist("sales"), abonos: hist("abonos"), purchases: hist("purchases"),
  gastos: hist("gastos"), consumos: hist("consumos"), capital: S.data.capital || [] });
function capitalCard() {
  const movs = S.data.capital || [];
  if (!movs.length) return `<div class="card" id="capital-card"><h3>💰 Capital y liquidación</h3>
    <p class="note">Si empezaste con un capital (ej: te prestaron $22 para comprar mercancía), anótalo aquí. La app separa ese capital de tu ganancia y te dice cuánto puedes retirar sin descapitalizarte. Es de todo el historial, no del período de arriba.</p>
    <button class="btn" data-act="capital" data-tipo="aporte">💰 Anotar capital inicial</button><div class="gap"></div>
    <button class="btn sec" data-act="capital-ver">Ver liquidación</button></div>`;
  const split = C.capitalSplit(movs);
  const disp = capFull() ? liquidacionNow().disponibleEfectivo : null;
  const row = (t, v, cls = "") => `<div class="row"><div class="l"><div class="t">${t}</div></div><div class="r"><div class="a ${cls}">${usd(v)}</div><div class="s">${bsOnly(v)}</div></div></div>`;
  return `<div class="card" id="capital-card"><h3>💰 Capital y liquidación</h3>
    <div class="list">
      ${row("Capital total de trabajo", split.neto)}
      ${row("Capital prestado", split.prestado, split.prestado > 0.004 ? "red" : "")}
      ${row("Capital propio", split.propio, "green")}
      ${disp != null ? row("Disponible para retirar de ganancia", disp, "green") : ""}
    </div>
    <button class="btn" data-act="capital-ver">💰 Ver liquidación</button></div>`;
}
const CAP_LBL = { aporte: "➕ Aporte de capital", retiro_capital: "➖ Retiro de capital", retiro_ganancia: "💸 Retiro de ganancia", pago_capital: "🤝 Pago de capital con ganancia" };
function capitalHistRows() {
  const list = [...(S.data.capital || [])].sort((a, b) => (b.at || 0) - (a.at || 0));
  if (!list.length) return `<div class="empty">Sin movimientos de capital todavía.</div>`;
  return `<div class="list">${list.map((m) => {
    const propio = m.dueno === "propio";
    const lbl = (CAP_LBL[m.tipo] || "💰 Capital") + ((m.tipo === "aporte" || m.tipo === "retiro_capital") ? (propio ? " propio" : " prestado") : "");
    const sign = m.tipo === "aporte" ? "+" : "−";
    return `<div class="row ${m.tipo === "aporte" ? "sale" : "fiado"}"><div class="l"><div class="t">${lbl}</div>
      <div class="s">${whenFmt(m.at)}${m.nota ? " · " + esc(m.nota) : ""} <button class="del" data-cap-del="${esc(m.id)}">borrar</button></div></div>
      <div class="r"><div class="a ${m.tipo === "aporte" ? "green" : "red"}">${sign}${usd(m.amount)}</div></div></div>`;
  }).join("")}</div><p class="note">Borrar un movimiento restaura la liquidación a como estaba antes de anotarlo.</p>`;
}
function sheetCapital() {
  openSheet("💰 Capital y liquidación", `<div id="cap-body"><div class="empty">⏳ Cargando todo el historial…</div></div>`);
  const draw = (warn) => {
    const body = document.getElementById("cap-body"); if (!body) return;
    const L = liquidacionNow();
    const row = (t, v, cls = "", bold = false) => `<div class="row"><div class="l"><div class="t">${bold ? `<b>${t}</b>` : t}</div></div><div class="r"><div class="a ${cls}">${bold ? `<b>${v}</b>` : v}</div></div></div>`;
    const signed = (n) => `${n >= 0 ? "" : "−"}${usd(Math.abs(n))}`;
    body.innerHTML = `
    ${warn ? `<p class="note red">⚠️ Sin internet: puede faltar historial viejo, los números pueden estar incompletos.</p>` : ""}
    ${!(S.data.capital || []).length ? `<p class="note">Todavía no anotaste capital. Si empezaste con plata prestada o tuya para comprar mercancía, anótala como aporte para que el cuadre sea exacto.</p>` : ""}
    <div class="list">
      ${row("Capital aportado", usd(L.aportado))}
      ${L.retiradoCapital > 0.004 ? row("Retiros de capital", "−" + usd(L.retiradoCapital), "red") : ""}
      ${row("Capital prestado", signed(L.capitalPrestado), L.capitalPrestado > 0.004 ? "red" : "")}
      ${row("Capital propio", signed(L.capitalPropio), "green")}
      ${row("Capital total de trabajo", signed(L.capitalNeto), "", true)}
      ${row("Mercancía en inventario (a costo)", usd(L.inventario))}
      ${row("Por cobrar (fiado)", usd(L.porCobrarFiado), L.porCobrarFiado > 0.004 ? "red" : "")}
      ${L.porCobrarCashea > 0.004 ? row("🛍️ Por cobrar a Cashea", usd(L.porCobrarCashea), "red") : ""}
      ${row("Efectivo que debería haber", signed(L.efectivo), L.efectivo < -0.004 ? "red" : "")}
      ${row("Total que deberías tener", signed(L.total), "", true)}
    </div>
    <div class="list" style="margin-top:8px">
      ${row("Ganancia vendida (incluye fiado y Cashea)", signed(L.gananciaVendida), L.gananciaVendida >= 0 ? "green" : "red")}
      ${row("Ganancia ya cobrada", signed(L.gananciaCobrada), L.gananciaCobrada >= 0 ? "green" : "red")}
      ${L.consumos > 0.004 ? row("🍽️ Consumo / merma (ya restado arriba)", "−" + usd(L.consumos), "red") : ""}
      ${row("Gastos", "−" + usd(L.gastos), "red")}
      ${L.retirosGanancia > 0.004 ? row("Retiros de ganancia ya hechos", "−" + usd(L.retirosGanancia), "red") : ""}
      ${L.pagosCapital > 0.004 ? row("Pagos de capital con ganancia", "−" + usd(L.pagosCapital), "red") : ""}
    </div>
    <div class="preview" style="margin-top:10px">💸 <b>Disponible para retirar sin descapitalizarte: ${usd(L.disponibleEfectivo)}</b>${S.tasa > 0 ? ` · ${bs(L.disponibleEfectivo * S.tasa)}` : ""}<br>
    Es la ganancia ya cobrada, menos gastos, retiros y pagos de capital anteriores. El capital (${usd(L.capitalNeto)}: ${usd(L.capitalPrestado)} prestado y ${usd(L.capitalPropio)} propio) queda trabajando entre efectivo, inventario y por cobrar.
    ${L.faltaEfectivo > 0.004 ? `<br><span class="red">Ojo: la ganancia disponible es ${usd(L.disponible)}, pero en efectivo solo debería haber ${usd(Math.max(0, L.efectivo))}. El resto está en mercancía o por cobrar.</span>` : ""}
    ${L.efectivo < -0.004 ? `<br><span class="red">Ojo: el efectivo sale negativo. Revisa si falta anotar un aporte de capital o si gastaste de más.</span>` : ""}</div>
    <p class="note">${L.cuadra ? "✅ Cuadra: efectivo + inventario + por cobrar = capital + ganancia vendida − gastos − retiros − pagos de capital." : `⚠️ No cuadra por ${usd(Math.abs(L.diferencia))}. Puede ser stock inicial puesto sin anotar la compra, un ajuste manual de stock o costo, un abono de más o un movimiento borrado. Revisa el historial.`}</p>
    <button class="btn" data-cap-tipo="retiro_ganancia">💸 Anotar retiro de ganancia</button><div class="gap"></div>
    <button class="btn sec" data-cap-tipo="pago_capital">🤝 Pagar capital con ganancia</button><div class="gap"></div>
    <div class="two"><button class="btn sec" data-cap-tipo="aporte">➕ Aporte de capital</button><button class="btn sec" data-cap-tipo="retiro_capital">➖ Retiro de capital</button></div>
    <h3 style="margin-top:14px">Historial de capital</h3>
    <div id="cap-hist">${capitalHistRows()}</div>
    <div class="gap"></div><button class="btn sec" data-close>✖️ Cerrar</button>`;
    body.querySelectorAll("[data-cap-tipo]").forEach((b) => (b.onclick = () => { if (readOnly()) return sheetPago(); sheetCapitalMov(b.dataset.capTipo); }));
    body.querySelectorAll("[data-cap-del]").forEach((b) => (b.onclick = () => borrarCapital(b.dataset.capDel)));
  };
  loadOld(0, CAP_COLS).then(() => draw(false)).catch(() => draw(true));
}
async function borrarCapital(id) {
  if (readOnly()) return sheetPago();
  const m = (S.data.capital || []).find((x) => x.id === id); if (!m) return;
  if (!confirm(`¿Borrar este movimiento (${CAP_LBL[m.tipo] || "capital"} de ${usd(m.amount)})? La liquidación vuelve a como estaba antes.`)) return;
  try { await S.fb.F.deleteDoc(userDoc("capital", id)); toast("Movimiento borrado: liquidación restaurada"); }
  catch (e) { toast("No se pudo borrar: " + (e.code || e.message)); return; }
  if (document.getElementById("cap-body")) sheetCapital();
}
function sheetCapitalMov(tipo = "aporte") {
  const notas = {
    aporte: "Plata que entra al negocio para trabajar: el capital inicial (ej: los $22 prestados) o un aporte extra. No es ganancia. Di si es prestado (de otra persona) o propio (tuyo).",
    retiro_capital: "Plata del capital que sacas del negocio (ej: devolver parte de lo prestado). Baja tu capital de trabajo. Di si sale del capital prestado o del propio.",
    retiro_ganancia: "Ganancia que ya cobraste y te llevas o pasas a tu cuenta. No toca el capital.",
    pago_capital: "Usas ganancia ya cobrada para pagar parte del capital prestado. Ej: te prestaron $22 y pagas $10 con la ganancia: quedan debiendo $12 y esos $10 pasan a ser capital propio. El capital total no cambia y la plata sale en efectivo para quien te prestó.",
  };
  const duenoSel = (tipo === "aporte" || tipo === "retiro_capital")
    ? `<label class="f" for="f-cdueno">¿De quién es este capital?</label><select id="f-cdueno" class="in">
        <option value="prestado">Prestado (de otra persona)</option>
        <option value="propio">Propio (tuyo)</option></select>` : "";
  openSheet(CAP_LBL[tipo] || CAP_LBL.aporte, `<p class="note">${notas[tipo] || notas.aporte}</p>
    ${duenoSel}
    ${numField("f-cusd", "Monto en $", "Ej: 22")}
    ${numField("f-cbs", "…o monto en Bs", "Ej: 8.800")}
    <label class="f" for="f-cfecha">Fecha</label><input id="f-cfecha" class="in" type="date" value="${C.dayKey(Date.now())}">
    <label class="f" for="f-cnota">Nota (opcional)</label><input id="f-cnota" class="in" maxlength="80" placeholder="${tipo === "aporte" ? "Ej: capital que me prestaron" : tipo === "pago_capital" ? "Ej: le pagué parte del capital" : "Ej: se lo pasé a su cuenta"}">
    <div class="preview" id="f-prev"></div>
    <div class="err" id="f-err"></div><button class="btn" id="f-ok">Guardar</button>
    <div class="gap"></div><button class="btn sec" id="f-back">← Volver a la liquidación</button>
    <div class="gap"></div><button class="btn sec" data-close>✖️ Cerrar</button>`);
  document.getElementById("f-back").onclick = () => sheetCapital();
  if ((tipo === "retiro_ganancia" || tipo === "pago_capital") && !capFull()) loadOld(0, CAP_COLS).then(() => prev()).catch(() => prev());
  const dueno = () => (document.getElementById("f-cdueno")?.value === "propio" ? "propio" : "prestado");
  const amt = () => { const u = parseNum(val("f-cusd")); if (u > 0) return u; const b = parseNum(val("f-cbs"), { thousandsDot: true }); return b > 0 && S.tasa > 0 ? b / S.tasa : NaN; };
  const prev = () => {
    const el = document.getElementById("f-prev"); if (!el) return;
    const a = amt(), L = liquidacionNow();
    let extra = "";
    if (tipo === "aporte") extra = `<br>Capital ${dueno()}: <b>${usd(dueno() === "propio" ? L.capitalPropio : L.capitalPrestado)}</b>${a > 0 ? ` → quedará en <b>${usd((dueno() === "propio" ? L.capitalPropio : L.capitalPrestado) + a)}</b>` : ""}. Capital total: <b>${usd(L.capitalNeto + (a > 0 ? a : 0))}</b>.`;
    else if (tipo === "retiro_capital") extra = `<br>Capital ${dueno()}: <b>${usd(dueno() === "propio" ? L.capitalPropio : L.capitalPrestado)}</b>${a > 0 ? ` → quedará en <b>${usd((dueno() === "propio" ? L.capitalPropio : L.capitalPrestado) - a)}</b>` : ""}.`;
    else if (tipo === "pago_capital") extra = capFull() || !S.oldLoading
      ? `<br>Capital prestado: <b>${usd(L.capitalPrestado)}</b>${a > 0 ? ` → quedará en <b>${usd(L.capitalPrestado - a)}</b>` : ""}. Capital propio: <b>${usd(L.capitalPropio)}</b>${a > 0 ? ` → quedará en <b>${usd(L.capitalPropio + a)}</b>` : ""}.<br>Disponible de ganancia: <b class="green">${usd(L.disponibleEfectivo)}</b>${a > 0 ? ` · después del pago quedará <b>${usd(L.disponibleEfectivo - a)}</b>` : ""}.`
      : `<br>⏳ Cargando historial para calcular lo disponible…`;
    else extra = capFull() || !S.oldLoading
      ? `<br>Disponible para retirar: <b class="green">${usd(L.disponibleEfectivo)}</b>${a > 0 ? ` · después de este retiro quedará <b>${usd(L.disponibleEfectivo - a)}</b>` : ""}.`
      : `<br>⏳ Cargando historial para calcular lo disponible…`;
    el.innerHTML = `${a > 0 ? `Monto: <b>${usd(a)}</b> · ${bsOnly(a)}` : "Escribe el monto."}${extra}${!(parseNum(val("f-cusd")) > 0) && parseNum(val("f-cbs"), { thousandsDot: true }) > 0 && !(S.tasa > 0) ? `<br><span class="red">Pon la tasa para usar Bs.</span>` : ""}`;
  };
  document.getElementById("ov").addEventListener("input", prev);
  document.getElementById("ov").addEventListener("change", prev); prev();
  document.getElementById("f-ok").onclick = async () => {
    const err = document.getElementById("f-err"); err.textContent = "";
    const a = amt(); if (!(a > 0)) return (err.textContent = "Escribe el monto.");
    const fv = val("f-cfecha");
    if (!/^\d{4}-\d{2}-\d{2}$/.test(fv)) return (err.textContent = "Pon la fecha.");
    if (fv > C.dayKey(Date.now())) return (err.textContent = "La fecha no puede ser futura.");
    if (tipo === "retiro_ganancia" || tipo === "pago_capital") {
      if (!capFull()) { try { await loadOld(0, CAP_COLS); } catch { return (err.textContent = "No se pudo cargar todo el historial (¿sin internet?). Intenta de nuevo con conexión."); } }
    }
    const L = liquidacionNow();
    if (tipo === "retiro_capital") {
      const saldo = dueno() === "propio" ? L.capitalPropio : L.capitalPrestado;
      if (a > saldo + 0.004)
        return (err.textContent = saldo > 0.004 ? `Tu capital ${dueno()} es ${usd(saldo)}. No puedes retirar más que eso.` : `No tienes capital ${dueno()} anotado. Primero anota el aporte.`);
    }
    if (tipo === "retiro_ganancia" || tipo === "pago_capital") {
      if (tipo === "pago_capital" && a > L.capitalPrestado + 0.004)
        return (err.textContent = L.capitalPrestado > 0.004 ? `El capital prestado es ${usd(L.capitalPrestado)}. No puedes pagar más que eso.` : "No tienes capital prestado anotado para pagar.");
      if (a > L.disponibleEfectivo + 0.004)
        return (err.textContent = L.disponibleEfectivo > 0.004 ? (tipo === "pago_capital" ? `Lo disponible de ganancia es ${usd(L.disponibleEfectivo)}. Más que eso tocaría el capital.` : `Lo disponible para retirar es ${usd(L.disponibleEfectivo)}. Más que eso tocaría el capital.`) : (tipo === "pago_capital" ? "Todavía no hay ganancia cobrada disponible para pagar capital." : "Todavía no hay ganancia cobrada disponible para retirar."));
    }
    const btn = document.getElementById("f-ok"); btn.disabled = true;
    try {
      const at = fv === C.dayKey(Date.now()) ? Date.now() : C.keyMs(fv) + 12 * 3600e3;
      const mov = { tipo, amount: r2(a), nota: val("f-cnota").trim().slice(0, 80), tasa: S.tasa || null, at, createdAt: Date.now() };
      if (tipo === "aporte" || tipo === "retiro_capital") mov.dueno = dueno();
      await S.fb.F.addDoc(userCol("capital"), mov);
      toast(tipo === "aporte" ? `💰 Capital ${dueno()} anotado: ${usd(a)}` : tipo === "retiro_ganancia" ? `💸 Retiro de ganancia: ${usd(a)}` : tipo === "pago_capital" ? `🤝 Pago de capital con ganancia: ${usd(a)}` : `Retiro de capital ${dueno()}: ${usd(a)}`);
      sheetCapital();
    } catch (e) { btn.disabled = false; err.textContent = e.code || e.message || String(e); }
  };
}

// ----- cierre de caja -----
function sheetCierre() {
  const today = C.dayKey(Date.now());
  openSheet("🧮 Cierre de caja", `<label class="f" for="k-day">Día</label><input id="k-day" class="in" type="date" value="${today}" max="${today}">
    <div class="two">${numField("k-fu", "Fondo inicial $", "0", numStr(S.fondo.usd || ""))}${numField("k-fb", "Fondo inicial Bs", "0", numStr(S.fondo.bs || ""))}</div>
    <div id="k-card"></div>
    <h3>¿Cuánto efectivo contaste?</h3>
    <div class="two">${numField("k-cu", "Contado $", "", "")}${numField("k-cb", "Contado Bs", "", "")}</div>
    <div id="k-dif"></div>
    <div class="two"><button class="btn sec" id="k-img">🖼️ Guardar imagen</button><button class="btn sec" id="k-share">📤 Compartir</button></div>
    <div class="gap"></div><a class="btn sec" id="k-wa" target="_blank" rel="noopener">💬 Mandar por WhatsApp</a>
    <div class="gap"></div><button class="btn" id="k-save">✅ Guardar cierre</button>`);
  let K, contado = null, day = today;
  const draw = () => {
    day = val("k-day") || today;
    const fondo = { usd: parseNum(val("k-fu")) || 0, bs: parseNum(val("k-fb"), { thousandsDot: true }) || 0 };
    const KC = ["sales", "abonos", "gastos", "cierres", "consumos"];
    if (C.keyMs(day) < S.cutoff && !covered(C.keyMs(day), KC)) loadOld(C.keyMs(day), KC).then(() => { if (document.getElementById("k-day")) draw(); }).catch(() => {});
    K = C.cierre({ sales: hist("sales"), abonos: hist("abonos"), gastos: hist("gastos"), consumos: hist("consumos") }, day, { fondo });
    const cu = val("k-cu").trim(), cb = val("k-cb").trim();
    contado = cu || cb ? { usd: parseNum(cu) || 0, bs: parseNum(cb, { thousandsDot: true }) || 0 } : null;
    const prev = hist("cierres").find((c) => c.day === day);
    document.getElementById("k-card").innerHTML = `<div class="card hero" style="margin-top:10px"><div class="label">${esc(dayF(day))} · ${K.nSales} venta${K.nSales === 1 ? "" : "s"}</div>
      <div class="big">${usd(K.gananciaNeta)}</div><div class="sub">ganancia neta${S.tasa > 0 ? " · " + bs(K.gananciaNeta * S.tasa) : ""}</div></div>
      <div class="kv"><span>Vendido</span><b>${usd(K.ventaUsd)}${K.ventaBs ? " · " + bs(K.ventaBs) : ""}</b></div>
      <div class="kv"><span>Costo de lo vendido</span><b>${usd(K.costoUsd)}</b></div>
      <div class="kv"><span>Ganancia bruta</span><b class="green">${usd(K.gananciaBruta)}</b></div>
      <div class="kv"><span>Gastos</span><b class="red">−${usd(K.gastosUsd)}</b></div>
      ${K.consumoUsd > 0 ? `<div class="kv"><span>🍽️ Consumo / merma (solo costo, no salió de caja)</span><b class="red">−${usd(K.consumoUsd)}</b></div>` : ""}
      <div class="kv"><span>📒 Fiado dado</span><b>${usd(K.fiadoUsd)}</b></div>
      <div class="kv"><span>💵 Abonos cobrados</span><b>${usd(K.abonosUsd)}</b></div>
      ${K.casheaPendienteUsd > 0 ? `<div class="kv"><span>🛍️ Por cobrar a Cashea</span><b class="red">${usd(K.casheaPendienteUsd)}</b></div><p class="note">Lo de Cashea pendiente no está en el efectivo esperado: llega después a tu cuenta.</p>` : ""}
      <h3>Ventas por método (menos vuelto)</h3>${methodRows(K.byMethod)}
      ${Object.keys(K.abByMethod).length ? `<h3>Abonos por método</h3>${methodRows(K.abByMethod)}` : ""}
      <div class="kv big-kv"><span>Efectivo esperado</span><b>${usd(K.esperado.usd)} · ${bs(K.esperado.bs)}</b></div>
      ${prev ? `<p class="note">Ya guardaste un cierre de este día (${timeFmt(prev.at)}). Si guardas otra vez, se reemplaza.</p>` : ""}`;
    if (contado) { const d = C.diferencia(K.esperado, contado);
      const t = (n, f) => Math.abs(n) < 0.005 ? `<b class="green">cuadra ✓</b>` : `<b class="${n > 0 ? "green" : "red"}">${n > 0 ? "sobran " : "faltan "}${f(Math.abs(n))}</b>`;
      document.getElementById("k-dif").innerHTML = `<div class="kv"><span>Diferencia $</span>${t(d.usd, usd)}</div><div class="kv"><span>Diferencia Bs</span>${t(d.bs, bs)}</div>`;
    } else document.getElementById("k-dif").innerHTML = "";
    document.getElementById("k-wa").href = "https://wa.me/?text=" + encodeURIComponent(texto());
  };
  const texto = () => C.textoCierre(K, { negocio: negocio(), dia: dayF(day), tasa: S.tasa, contado });
  const ov = document.getElementById("ov"); onInput(ov, draw); document.getElementById("k-day").onchange = draw; draw();
  const png = () => new Promise((ok) => cierreCanvas(K, day, contado).toBlob(ok, "image/png"));
  on("k-img", async () => { const b = await png(); const a = document.createElement("a"); a.href = URL.createObjectURL(b); a.download = `cierre-${day}.png`; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); toast("Imagen guardada"); });
  on("k-share", async () => {
    const text = texto();
    try {
      const b = await png(); const f = new File([b], `cierre-${day}.png`, { type: "image/png" });
      if (navigator.canShare && navigator.canShare({ files: [f] })) { await navigator.share({ files: [f], text }); return; }
      if (navigator.share) { await navigator.share({ text }); return; }
      await navigator.clipboard.writeText(text); toast("Cierre copiado: pégalo donde quieras");
    } catch (e) { if (e && e.name === "AbortError") return; try { await navigator.clipboard.writeText(text); toast("Cierre copiado"); } catch { toast("No se pudo compartir; usa WhatsApp"); } }
  });
  on("k-save", () => {
    if (readOnly()) return sheetPago();
    const { F } = S.fb, fondo = { usd: parseNum(val("k-fu")) || 0, bs: parseNum(val("k-fb"), { thousandsDot: true }) || 0 };
    const d = contado ? C.diferencia(K.esperado, contado) : null;
    fire(F.setDoc(userDoc("cierres", day), { day, at: Date.now(), nSales: K.nSales, ventaUsd: K.ventaUsd, costoUsd: K.costoUsd, gastosUsd: K.gastosUsd, gananciaNeta: K.gananciaNeta, fiadoUsd: K.fiadoUsd, abonosUsd: K.abonosUsd, casheaPendienteUsd: K.casheaPendienteUsd, consumoUsd: K.consumoUsd, fondo, esperado: K.esperado, contado, diferencia: d, tasa: S.tasa || null }));
    fire(F.setDoc(settingsRef(), { fondo }, { merge: true }), "Cierre guardado ✅"); closeSheet();
  });
}
/** Imagen del cierre (canvas 1080 de ancho, sin librerías). */
function cierreCanvas(K, day, contado) {
  const W = 1080, pad = 70, rows = [];
  const f = (w, s) => `${w} ${s}px system-ui, sans-serif`;
  rows.push({ t: dayF(day), f: f(500, 40), c: "#bbf7d0", h: 60 });
  rows.push({ t: "Ganancia neta", f: f(500, 34), c: "#dcfce7", h: 56 });
  rows.push({ t: usd(K.gananciaNeta), f: f(800, 96), c: K.gananciaNeta >= 0 ? "#ffffff" : "#fecaca", h: 112 });
  if (S.tasa > 0) rows.push({ t: bs(K.gananciaNeta * S.tasa), f: f(800, 54), c: "#fdba74", h: 80 });
  rows.push({ t: `${K.nSales} ventas · vendido ${usd(K.ventaUsd)} · gastos ${usd(K.gastosUsd)}`, f: f(500, 32), c: "#dcfce7", h: 64 });
  rows.push({ t: "💳 Por método", f: f(700, 40), c: "#ffffff", h: 66, sep: true });
  const ms = Object.entries(K.byMethod).filter(([, m]) => Math.abs(m.amount) > 0.004);
  if (ms.length) ms.forEach(([k, m]) => rows.push({ t: `${METHODS[k]?.label || k}:  ${inCur(m.amount, curOf(k))}`, f: f(600, 36), c: "#dcfce7", h: 54 }));
  else rows.push({ t: "Nada cobrado", f: f(500, 34), c: "#bbf7d0", h: 54 });
  if (K.consumoUsd > 0) rows.push({ t: `🍽️ Consumo/merma −${usd(K.consumoUsd)} (solo costo)`, f: f(600, 34), c: "#fecaca", h: 60, sep: true });
  if (K.fiadoUsd > 0 || K.abonosUsd > 0) rows.push({ t: `📒 Fiado ${usd(K.fiadoUsd)}  ·  Abonos ${usd(K.abonosUsd)}`, f: f(600, 34), c: "#fde68a", h: 60, sep: true });
  if (K.casheaPendienteUsd > 0) rows.push({ t: `🛍️ Por cobrar a Cashea ${usd(K.casheaPendienteUsd)}`, f: f(600, 34), c: "#fde68a", h: 60, sep: true });
  rows.push({ t: "💵 Efectivo esperado", f: f(700, 40), c: "#ffffff", h: 66, sep: true });
  rows.push({ t: `${usd(K.esperado.usd)}  ·  ${bs(K.esperado.bs)}`, f: f(700, 40), c: "#fdba74", h: 60 });
  if (contado) { const d = C.diferencia(K.esperado, contado);
    rows.push({ t: `Contado ${usd(contado.usd)} · ${bs(contado.bs)}`, f: f(500, 34), c: "#dcfce7", h: 54 });
    rows.push({ t: `Diferencia ${d.usd >= 0 ? "+" : ""}${usd(d.usd)} / ${d.bs >= 0 ? "+" : ""}${bs(d.bs)}`, f: f(700, 36), c: Math.abs(d.usd) < 0.005 && Math.abs(d.bs) < 0.005 ? "#86efac" : "#fca5a5", h: 56 }); }
  const H = pad * 2 + 110 + rows.reduce((a, r) => a + r.h + (r.sep ? 30 : 0), 0) + 60;
  const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
  const g = cv.getContext("2d");
  const bg = g.createLinearGradient(0, 0, W, H); bg.addColorStop(0, "#14532d"); bg.addColorStop(1, "#052e16");
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  const glow = g.createRadialGradient(W - 120, 120, 10, W - 120, 120, 420); glow.addColorStop(0, "rgba(249,115,22,.38)"); glow.addColorStop(1, "rgba(249,115,22,0)");
  g.fillStyle = glow; g.fillRect(0, 0, W, H);
  g.fillStyle = "#fdba74"; g.font = f(800, 46); g.textBaseline = "top";
  g.fillText(`🏪  ${negocio()} · Cierre de caja`, pad, pad);
  let y = pad + 110;
  for (const r of rows) {
    if (r.sep) { g.strokeStyle = "rgba(187,247,208,.35)"; g.lineWidth = 2; g.beginPath(); g.moveTo(pad, y + 8); g.lineTo(W - pad, y + 8); g.stroke(); y += 30; }
    g.font = r.f; g.fillStyle = r.c;
    let t = r.t; while (g.measureText(t).width > W - 2 * pad && t.length > 4) t = t.slice(0, -2);
    if (t !== r.t) t = t.slice(0, -1) + "…";
    g.fillText(t, pad, y); y += r.h;
  }
  g.font = f(500, 26); g.fillStyle = "rgba(220,252,231,.6)"; g.fillText("Hecho con Mi Bodega", pad, H - pad);
  return cv;
}

// ----- 🛒 lista de compras al proveedor (no crea compras: solo arma el pedido) -----
/** Último proveedor de cada producto según las compras guardadas. */
export function proveedorDe(purchases = []) {
  const m = {};
  for (const c of [...purchases].sort((a, b) => (a.at || 0) - (b.at || 0))) if (c.supplierId || c.supplierName) for (const i of c.items || []) m[i.productId] = { id: c.supplierId || c.supplierName, name: c.supplierName || "Proveedor" };
  return m;
}
function sheetPedido() {
  const st = { cob: 7, pronto: false, filtro: "", costos: false, edits: {}, off: {}, loading: true, failed: false };
  openSheet("🛒 Lista de compras al proveedor", `<p class="note">Te sugiero cuánto pedir según lo que vendes (últimos 14 días) y tu stock mínimo. Revisa las cantidades y mándaselo al proveedor. <b>No se anota ninguna compra</b>: cuando llegue la mercancía, regístrala con «🚚 Reposición».</p>
    <label class="f">Que te alcance para</label><div class="chips2" id="pd-cob">${[7, 15, 30].map((d) => `<button type="button" class="chip2 ${d === 7 ? "on" : ""}" data-cob="${d}">${d} días</button>`).join("")}</div>
    <label class="chk"><input type="checkbox" id="pd-pronto"> Incluir los que se acaban en 7 días o menos</label>
    <div id="pd-filtros"></div>
    <div id="pd-list"><div class="empty">⏳ Revisando tus ventas de los últimos 14 días…</div></div>
    <div id="pd-tot"></div>
    <label class="chk"><input type="checkbox" id="pd-costos"> Incluir costos en el mensaje</label>
    <div class="err" id="pd-err"></div>
    <button class="btn" id="pd-wa">💬 Mandar al proveedor por WhatsApp</button><div class="gap"></div><button class="btn sec" id="pd-copy">📋 Copiar</button>`);
  const now = Date.now(), from14 = C.keyMs(C.dayKey(now)) - 13 * 864e5;
  const calc = () => {
    const sales = hist("sales"), sup = proveedorDe(hist("purchases"));
    const r = C.sugerirCompra(S.data.products, sales, { cobertura: st.cob, incluirPronto: st.pronto, now });
    r.items.forEach((i) => { i.sup = sup[i.id] || null; if (st.edits[i.id] != null) i.qty = st.edits[i.id]; i.on = !st.off[i.id] && i.qty > 0; });
    return r;
  };
  const draw = () => {
    if (!document.getElementById("pd-list")) return;
    const r = calc(), sups = [...new Map(r.items.filter((i) => i.sup).map((i) => [i.sup.id, i.sup.name])).entries()];
    const bySup = sups.length > 0, groups = bySup ? sups : C.categories(r.items).map((c) => [c, c]);
    document.getElementById("pd-filtros").innerHTML = groups.length ? `<label class="f">${bySup ? "Proveedor" : "Categoría"}</label><div class="chips2" id="pd-f"><button type="button" class="chip2 ${!st.filtro ? "on" : ""}" data-f="">Todos</button>${groups.map(([k, l]) => `<button type="button" class="chip2 ${st.filtro === k ? "on" : ""}" data-f="${esc(k)}">${esc(l)}</button>`).join("")}</div>` : "";
    const vis = r.items.filter((i) => !st.filtro || (bySup ? i.sup?.id === st.filtro : i.category === st.filtro));
    st.vis = vis;
    document.getElementById("pd-list").innerHTML = (st.loading ? `<p class="note">⏳ Cargando ventas anteriores…</p>` : st.failed ? `<p class="note">Sin internet: el promedio usa solo las ventas que hay en el teléfono.</p>` : `<p class="note">Promedio con ${r.span || 0} día${r.span === 1 ? "" : "s"} de ventas.</p>`) +
      (vis.length ? vis.map((i) => `<div class="ped-row"><input type="checkbox" data-pon="${esc(i.id)}" ${i.on ? "checked" : ""} aria-label="Incluir ${esc(i.name)}">
        <div style="min-width:0"><div class="t">${esc(i.name)}</div><div class="s">Hay ${qtyFmt(i.stock)}${unitSh(i.unit) ? " " + unitSh(i.unit) : ""} · mín. ${qtyFmt(i.min)} · vende ${qtyFmt(C.r2(i.avg))}/día${i.quedan != null ? ` · ~${qtyFmt(Math.floor(i.quedan))} días` : ""}${i.sup ? " · " + esc(i.sup.name) : ""}</div><div class="s" data-pcost="${esc(i.id)}">${i.cost > 0 ? `≈ ${usd(i.qty * i.cost)}` : "Sin costo"}</div></div>
        <input class="in" data-pq="${esc(i.id)}" type="text" inputmode="decimal" value="${numStr(i.qty)}" aria-label="Cantidad de ${esc(i.name)}"></div>`).join("")
        : `<div class="empty">${S.data.products.some((p) => Number(p.minStock) > 0) ? "Nada por pedir: ningún producto está en su mínimo. Prueba «Incluir los que se acaban en 7 días»." : "Ponle «stock mínimo» a tus productos (Productos → tocar el producto) para que sepa cuándo pedir."}</div>`);
    document.querySelectorAll("#pd-f [data-f]").forEach((b) => (b.onclick = () => { st.filtro = b.dataset.f; draw(); }));
    document.querySelectorAll("[data-pon]").forEach((c) => (c.onchange = () => { st.off[c.dataset.pon] = !c.checked; tot(); }));
    document.querySelectorAll("#pd-list input[data-pq]").forEach((inp) => inp.addEventListener("input", () => { const v = parseNum(inp.value); st.edits[inp.dataset.pq] = v >= 0 ? v : 0; const i = st.vis.find((x) => x.id === inp.dataset.pq); if (i) { i.qty = st.edits[i.id]; const e = [...document.querySelectorAll("[data-pcost]")].find((x) => x.dataset.pcost === i.id); if (e) e.textContent = i.cost > 0 ? `≈ ${usd(i.qty * i.cost)}` : "Sin costo"; } tot(); }));
    tot();
  };
  const chosen = () => (st.vis || []).filter((i) => !st.off[i.id] && Number(i.qty) > 0);
  const tot = () => { const sel = chosen(), t = sel.reduce((a, i) => a + i.qty * i.cost, 0); const el = document.getElementById("pd-tot"); if (el) el.innerHTML = `<div class="kv"><span>${sel.length} producto${sel.length === 1 ? "" : "s"} · costo estimado</span><b>${money(t)}</b></div>`; };
  const msg = () => C.pedidoMensaje({ negocio: negocio(), items: chosen(), costos: document.getElementById("pd-costos").checked, tasa: S.tasa });
  document.querySelectorAll("#pd-cob [data-cob]").forEach((b) => (b.onclick = () => { st.cob = Number(b.dataset.cob); st.edits = {}; document.querySelectorAll("#pd-cob [data-cob]").forEach((x) => x.classList.toggle("on", x === b)); draw(); }));
  document.getElementById("pd-pronto").onchange = (e) => { st.pronto = e.target.checked; draw(); };
  on("pd-wa", () => { if (!chosen().length) { document.getElementById("pd-err").textContent = "Marca al menos un producto con cantidad."; return; } window.open("https://wa.me/?text=" + encodeURIComponent(msg()), "_blank", "noopener"); });
  on("pd-copy", async () => { if (!chosen().length) { document.getElementById("pd-err").textContent = "Marca al menos un producto con cantidad."; return; } try { await navigator.clipboard.writeText(msg()); toast("Pedido copiado 📋"); } catch { toast("No se pudo copiar"); } });
  draw();
  Promise.all([loadOld(from14, ["sales"]), loadOld(now - 90 * 864e5, ["purchases"])]).catch(() => { st.failed = true; }).finally(() => { st.loading = false; draw(); });
}

// ----- escáner de código de barras -----
let scanStream = null, scanTimer = null;
function stopScan() { clearInterval(scanTimer); scanTimer = null; if (scanStream) { scanStream.getTracks().forEach((t) => t.stop()); scanStream = null; } }
async function scanInto(box, onCode) {
  if (!box) return;
  stopScan();
  const manual = (why) => {
    box.innerHTML = `<p class="note">${why} Escribe el código a mano:</p><div class="searchrow"><input id="sc-man" class="in" inputmode="numeric" placeholder="Código"><button class="btn small" id="sc-ok">OK</button></div>`;
    on("sc-ok", () => { const c = val("sc-man").trim(); if (c) { box.innerHTML = ""; onCode(c); } });
  };
  if (!("BarcodeDetector" in window) || !navigator.mediaDevices?.getUserMedia) return manual("Este teléfono no lee códigos con la cámara.");
  let det;
  try { det = new window.BarcodeDetector({ formats: ["ean_13", "ean_8", "upc_a", "upc_e", "code_128", "code_39", "itf", "qr_code"] }); }
  catch { try { det = new window.BarcodeDetector(); } catch { return manual("Este teléfono no lee códigos con la cámara."); } }
  try { scanStream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" }, audio: false }); }
  catch { return manual("No se pudo abrir la cámara (permiso)."); }
  box.innerHTML = `<div class="scanbox"><video id="sc-v" playsinline muted></video><div class="scanline"></div></div><button class="btn sec small" id="sc-stop">Cerrar cámara</button>`;
  const v = document.getElementById("sc-v"); v.srcObject = scanStream; try { await v.play(); } catch {}
  on("sc-stop", () => { stopScan(); box.innerHTML = ""; });
  scanTimer = setInterval(async () => {
    if (!scanStream || v.readyState < 2) return;
    try { const r = await det.detect(v); if (r && r[0]?.rawValue) { const code = r[0].rawValue; stopScan(); box.innerHTML = ""; try { navigator.vibrate?.(80); } catch {} onCode(code); } } catch {}
  }, 250);
}
function sheetScanCaja() {
  openSheet("📷 Escanear producto", `<div id="sc-box"></div><p class="note">Apunta al código de barras. Se agrega al carrito solo.</p>`);
  scanInto(document.getElementById("sc-box"), (code) => {
    const p = S.data.products.find((x) => !x.oculto && String(x.barcode || "") === String(code));
    closeSheet();
    if (p) addProduct(p);
    else if (confirm(`No tienes un producto con el código ${code}. ¿Crearlo?`)) sheetProducto(null, { barcode: code });
  });
}

// ----- respaldo -----
function allData() { return Object.fromEntries(COLS.map((c) => [c, GROW.includes(c) ? hist(c) : S.data[c]])); }
async function backupObj() {
  await loadFull();
  return { app: "mi-bodega", version: 1, exportedAt: new Date().toISOString(), email: S.user?.email || "", settings: { tasa: S.tasa, rateSource: S.rateSource, negocio: S.negocio, fondo: S.fondo }, ...allData() };
}
function download(blob, name) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); }
async function exportJson() {
  let o; try { o = await backupObj(); } catch { return; }
  download(new Blob([JSON.stringify(o, null, 2)], { type: "application/json" }), `mi-bodega-respaldo-${C.dayKey(Date.now())}.json`); toast("Respaldo bajado ✅");
}
let xlsxP = null;
function loadXLSX() { if (window.XLSX) return Promise.resolve(window.XLSX); if (!xlsxP) xlsxP = new Promise((ok, ko) => { const s = document.createElement("script"); s.src = XLSX_URL; s.onload = () => ok(window.XLSX); s.onerror = () => { xlsxP = null; ko(new Error("sin conexión")); }; document.head.appendChild(s); }); return xlsxP; }
export function excelSheets(data, tasa = 0) {
  const d = (ms) => (ms ? new Date(ms).toLocaleString("es-VE", { timeZone: TZ }) : "");
  return {
    Productos: data.products.map((p) => ({ Nombre: p.name, Categoría: p.category || "", Código: p.barcode || "", Unidad: p.unit || "unidad", "Costo $": p.cost || 0, "Precio $": C.r2(C.unitPrice(p, tasa).usd), "Precio Bs": C.r2(C.unitPrice(p, tasa).bs), "Bs fijo": p.bsFijo ? "sí" : "", Stock: p.stock || 0, "Stock mínimo": p.minStock || 0 })),
    Ventas: data.sales.map((s) => ({ Fecha: d(s.at), Productos: (s.items || []).map((i) => `${C.r4(i.qty)} ${i.name}`).join(", "), "Total $": s.totalUsd, "Total Bs": s.totalBs, "Costo $": s.costUsd, "Ganancia $": s.profitUsd, Pagos: (s.payments || []).map((p) => p.method === "cashea" ? `Cashea ${p.amount} (inicial ${C.casheaDe(s)?.inicial ?? 0}, por cobrar ${C.casheaPendiente(s)})` : `${METHODS[p.method]?.label || p.method} ${p.amount}`).join(" + "), "Cashea inicial $": C.casheaDe(s)?.inicial ?? "", "Por cobrar a Cashea $": C.casheaDe(s) ? C.casheaPendiente(s) : "", "Fiado $": s.fiadoUsd || 0, Cliente: s.customerName || "", Vuelto: s.change ? `${s.change.amount} ${s.change.cur}` : "", Tasa: s.tasa || "" })),
    Fiado: Object.values(C.debts(data.customers, data.sales, data.abonos)).map((x) => ({ Cliente: x.name, Teléfono: x.phone, "Fiado $": x.fiado, "Abonado $": x.paid, "Debe $": x.balance })),
    Abonos: data.abonos.map((a) => ({ Fecha: d(a.at), Cliente: a.customerName, Método: METHODS[a.method]?.label || a.method, Monto: a.amount, Moneda: a.cur, "En $": C.r2(a.usd) })),
    Compras: data.purchases.map((c) => ({ Fecha: d(c.at), Proveedor: c.supplierName || "", Productos: (c.items || []).map((i) => `${i.qty} ${i.name} a $${i.cost}`).join(", "), "Total $": c.totalUsd })),
    "Consumo y merma": (data.consumos || []).map((m) => ({ Fecha: d(m.at), Producto: m.productName || "", Cantidad: m.qty, Unidad: m.unit || "unidad", Motivo: C.MOTIVOS_CONSUMO[m.motivo] || m.motivo || "", Nota: m.nota || "", "Costo c/u $": m.unitCost ?? "", "Costo perdido $": C.r2(C.consumoCosto(m)) })),
    Gastos: data.gastos.map((g) => ({ Fecha: d(g.at), Concepto: g.concept, Método: METHODS[g.method]?.label || g.method, Monto: g.amount, Moneda: g.cur, "En $": C.r2(g.usd) })),
    Cierres: data.cierres.map((k) => ({ Día: k.day, Ventas: k.nSales, "Vendido $": k.ventaUsd, "Ganancia neta $": k.gananciaNeta, "Esperado $": k.esperado?.usd, "Esperado Bs": k.esperado?.bs, "Contado $": k.contado?.usd ?? "", "Contado Bs": k.contado?.bs ?? "", "Diferencia $": k.diferencia?.usd ?? "", "Diferencia Bs": k.diferencia?.bs ?? "", "Por cobrar a Cashea $": k.casheaPendienteUsd ?? "", "Consumo/merma $": k.consumoUsd ?? "" })),
    Capital: (data.capital || []).map((m) => ({ Fecha: d(m.at), Tipo: { aporte: "Aporte", retiro_capital: "Retiro de capital", retiro_ganancia: "Retiro de ganancia", pago_capital: "Pago de capital con ganancia" }[m.tipo] || m.tipo || "", "De quién": (m.tipo === "aporte" || m.tipo === "retiro_capital") ? (m.dueno === "propio" ? "propio" : "prestado") : "", "Monto $": m.amount, Nota: m.nota || "" })),
  };
}
async function exportXlsx() {
  try {
    try { await loadFull(); } catch { return; }
    const X = await loadXLSX(), wb = X.utils.book_new();
    for (const [n, rows] of Object.entries(excelSheets(allData(), S.tasa))) X.utils.book_append_sheet(wb, X.utils.json_to_sheet(rows.length ? rows : [{ "(vacío)": "" }]), n);
    X.writeFile(wb, `mi-bodega-${C.dayKey(Date.now())}.xlsx`); toast("Excel bajado ✅");
  } catch { toast("Para el Excel necesitas internet la primera vez. Prueba el JSON."); }
}
/** Qué documentos de un respaldo faltan (no pisa lo que ya existe). */
export function importPlan(backup, current) {
  const out = [];
  for (const c of COLS) {
    const have = new Set((current[c] || []).map((x) => x.id));
    for (const x of Array.isArray(backup?.[c]) ? backup[c] : []) if (x && x.id && typeof x.id === "string" && !have.has(x.id)) { const { id, ...rest } = x; out.push({ col: c, id, data: rest }); }
  }
  return out;
}
function importJson() {
  const inp = document.createElement("input"); inp.type = "file"; inp.accept = "application/json,.json";
  inp.onchange = async () => {
    const f = inp.files?.[0]; if (!f) return;
    let j; try { j = JSON.parse(await f.text()); } catch { toast("Ese archivo no es un respaldo válido"); return; }
    if (j.app !== "mi-bodega") { toast("Ese respaldo no es de Mi Bodega"); return; }
    try { await loadFull(); } catch { return; }
    const todo = importPlan(j, allData());
    if (!todo.length) { toast("No hay nada nuevo que cargar"); return; }
    if (!confirm(`Se van a agregar ${todo.length} registros (lo que ya tienes no se toca). ¿Seguir?`)) return;
    const { F } = S.fb;
    for (let i = 0; i < todo.length; i += 400) { const b = F.writeBatch(S.fb.db); todo.slice(i, i + 400).forEach((x) => b.set(userDoc(x.col, x.id), x.data)); fire(b.commit()); }
    // lo viejo que entró se suma al historial cargado y se recalcula la base del fiado
    for (const x of todo) if (GROW.includes(x.col) && !((x.data.at || 0) >= S.cutoff)) (S.old[x.col] = S.old[x.col] || []).push({ id: x.id, ...x.data });
    S.base = C.addToBase(null, S.old.sales || [], S.old.abonos || [], S.cutoff);
    if (!readOnly()) F.setDoc(settingsRef(), { base: S.base }, { mergeFields: ["base"] }).catch(() => {});
    toast(`${todo.length} registros cargados ✅`);
  };
  inp.click();
}

const { dayKey, keyMs, promesaQuick, promesaInfo, diaCorto, diaLargo, estadoCuenta, cobrosList } = C;
// ---------- 📅 «¿Cuándo te paga?» (selector de fecha) ----------
const PQ = [["hoy", "Hoy"], ["manana", "Mañana"], ["viernes", "Viernes"], ["15", "El 15"], ["fin", "Fin de mes"]];
function promesaPicker(pre, label, cur = null) {
  return `<div class="promesa-box" id="${pre}-box"><label class="f" for="${pre}-date">${label}</label>
    <div class="chips2">${PQ.map(([k, l]) => `<button type="button" class="chip2" data-pq="${k}">${l}</button>`).join("")}<button type="button" class="chip2" data-pq="">Sin fecha</button></div>
    <input id="${pre}-date" class="in" type="date" value="${cur ? dayKey(cur) : ""}"><div class="note" id="${pre}-lbl"></div></div>`;
}
const promesaVal = (pre) => { const v = document.getElementById(pre + "-date")?.value || ""; return /^\d{4}-\d{2}-\d{2}$/.test(v) ? keyMs(v) : null; };
function wirePromesa(pre) {
  const box = document.getElementById(pre + "-box"), inp = document.getElementById(pre + "-date"), lbl = document.getElementById(pre + "-lbl");
  if (!box || !inp) return;
  const upd = () => { const v = promesaVal(pre); lbl.textContent = v ? `📅 Te paga el ${diaCorto(v)}` : "Sin fecha (puedes ponerla después)"; box.querySelectorAll("[data-pq]").forEach((b) => b.classList.toggle("on", v ? (b.dataset.pq && keyMs(dayKey(promesaQuick(b.dataset.pq))) === v) : b.dataset.pq === "")); };
  box.querySelectorAll("[data-pq]").forEach((b) => (b.onclick = (e) => { e.preventDefault(); inp.value = b.dataset.pq ? dayKey(promesaQuick(b.dataset.pq)) : ""; upd(); }));
  inp.addEventListener("change", upd); inp.addEventListener("input", upd); upd();
}
function promesaTag(d) {
  if (!(d.balance > 0.004)) return "";
  const i = promesaInfo(d.promesa); if (!i) return "";
  return i.cls === "atrasado" ? `<span class="tag r">Atrasado</span>` : i.cls === "hoy" ? `<span class="tag v">Hoy</span>` : `<span class="tag p">📅 ${esc(i.dia)}</span>`;
}

// ---------- 🧾 imagen del estado de cuenta (canvas, fondo claro, sin librerías) ----------
const dlBlob = (blob, name) => { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };
const nowFmt = () => new Intl.DateTimeFormat("es-VE", { timeZone: TZ, day: "2-digit", month: "short", year: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date());
const m2 = (n) => "$" + fmt(Math.abs(n));
function estadoCanvas({ app, negocio = "", cliente, est, tasa = 0, promesa = null, all = false, accent = "#0f766e" }) {
  const W = 1080, pad = 60, rowH = 58;
  const f = (w, s) => `${w} ${s}px system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
  const nRows = Math.max(1, est.rows.length);
  const H = pad + 250 + 60 + nRows * rowH + 40 + 330 + (promesa ? 50 : 0) + 90;
  const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
  let g = null; try { g = cv.getContext("2d"); } catch {} if (!g) { cv.noDraw = true; return cv; }
  g.fillStyle = "#f1f5f9"; g.fillRect(0, 0, W, H);
  g.fillStyle = "#ffffff"; g.fillRect(24, 24, W - 48, H - 48);
  g.fillStyle = accent; g.fillRect(24, 24, W - 48, 14);
  g.textBaseline = "top";
  const fit = (t, maxW) => { let s = String(t); if (g.measureText(s).width <= maxW) return s; while (s.length > 2 && g.measureText(s + "…").width > maxW) s = s.slice(0, -1); return s + "…"; };
  const txt = (t, x, y, font, color, align = "left", maxW = W - 2 * pad) => { g.font = font; g.fillStyle = color; g.textAlign = align; g.fillText(fit(t, maxW), x, y); g.textAlign = "left"; };
  let y = pad + 10;
  txt(negocio && negocio !== app ? `${negocio} · ${app}` : app, pad, y, f(700, 30), accent); y += 50;
  txt("Estado de cuenta", pad, y, f(800, 52), "#0f172a"); y += 70;
  txt(cliente, pad, y, f(700, 40), "#334155"); y += 56;
  txt(all ? "Todo el historial" : est.desde ? `Desde ${diaLargo(est.desde)}${est.ciclo ? " (desde que quedó en cero)" : ""}` : "Sin movimientos", pad, y, f(500, 28), "#64748b"); y += 64;
  // encabezado de tabla
  const cF = pad, cC = pad + 160, cM = W - pad - 250, cS = W - pad;
  g.fillStyle = "#f8fafc"; g.fillRect(pad - 10, y - 10, W - 2 * pad + 20, 50);
  txt("Fecha", cF, y, f(700, 26), "#475569"); txt("Concepto", cC, y, f(700, 26), "#475569"); txt("Monto", cM, y, f(700, 26), "#475569", "right"); txt("Saldo", cS, y, f(700, 26), "#475569", "right");
  y += 60;
  if (!est.rows.length) { txt("No hay movimientos en este período.", cF, y + 10, f(500, 28), "#64748b"); y += rowH; }
  est.rows.forEach((r, i) => {
    if (i % 2) { g.fillStyle = "#f8fafc"; g.fillRect(pad - 10, y - 12, W - 2 * pad + 20, rowH); }
    txt(r.at ? diaLargo(r.at).replace(/ \d{4}$/, "") : "—", cF, y, f(500, 26), "#475569", "left", 150);
    txt(r.t === "abono" ? r.txt : r.t === "fiado" ? r.txt : r.txt, cC, y, f(500, 26), "#0f172a", "left", cM - cC - 150);
    const sign = r.t === "abono" ? "−" : "+";
    txt(sign + m2(r.usd), cM, y, f(700, 26), r.t === "abono" ? "#15803d" : "#b91c1c", "right");
    txt(m2(r.saldo), cS, y, f(600, 26), "#0f172a", "right");
    y += rowH;
  });
  y += 20; g.strokeStyle = "#cbd5e1"; g.lineWidth = 2; g.beginPath(); g.moveTo(pad, y); g.lineTo(W - pad, y); g.stroke(); y += 26;
  if (est.anterior) { txt("Saldo anterior", pad, y, f(500, 30), "#475569"); txt(m2(est.anterior), W - pad, y, f(700, 30), "#0f172a", "right"); y += 46; }
  txt("Total fiado", pad, y, f(500, 30), "#475569"); txt(m2(est.totalFiado), W - pad, y, f(700, 30), "#b91c1c", "right"); y += 46;
  txt("Total abonado", pad, y, f(500, 30), "#475569"); txt(m2(est.totalAbonado), W - pad, y, f(700, 30), "#15803d", "right"); y += 60;
  txt(est.alDia ? "ESTÁ AL DÍA ✅" : "DEBE AHORA", pad, y + 14, f(800, 38), est.alDia ? "#15803d" : "#0f172a");
  if (!est.alDia) txt(m2(est.debe), W - pad, y, f(800, 72), "#b91c1c", "right");
  y += 86;
  if (!est.alDia && tasa > 0) { txt(`Bs ${fmt(est.debe * tasa)} a la tasa de hoy (Bs ${fmt(tasa)} por $)`, W - pad, y, f(600, 28), "#475569", "right"); y += 46; }
  if (promesa && !est.alDia) { txt(`📅 Fecha acordada de pago: ${diaLargo(promesa)}`, pad, y, f(600, 30), accent); y += 50; }
  txt(`Generado el ${nowFmt()} · Hecho con ${app}`, pad, H - pad - 20, f(500, 22), "#94a3b8");
  return cv;
}
/** Hoja con el estado de cuenta: carga el historial completo del cliente antes de dibujar. */
function sheetEstadoCuenta({ id, app, accent, negocio, cliente, phone, load, movs, debe, promesa }) {
  let all = false, est = null;
  openSheet(`🧾 Estado de cuenta`, `<p class="note"><b>${esc(cliente)}</b></p>
    <label class="chk" style="display:flex;gap:8px;align-items:center;margin:6px 0"><input type="checkbox" id="ec-all"> Ver todo el historial</label>
    <div id="ec-body"><div class="empty">⏳ Cargando todo el historial de ${esc(cliente)}…</div></div>
    <div class="err" id="ec-err"></div>
    <button class="btn" id="ec-wa" disabled>💬 Mandar por WhatsApp</button><div class="gap"></div>
    <div class="two"><button class="btn sec" id="ec-dl" disabled>⬇️ Guardar imagen</button><button class="btn sec" id="ec-sh" disabled>📤 Compartir</button></div>`);
  const fname = () => `estado-cuenta-${String(cliente).toLowerCase().replace(/[^a-z0-9áéíóúñ]+/gi, "-").replace(/^-|-$/g, "") || "cliente"}-${dayKey(Date.now())}.png`;
  const canvas = () => estadoCanvas({ app, negocio, cliente, est, tasa: S.tasa, promesa, all, accent });
  const png = () => new Promise((ok, ko) => { const cv = canvas(); if (cv.noDraw || !cv.toBlob) return ko(new Error("sin imagen")); try { cv.toBlob((b) => (b ? ok(b) : ko(new Error("sin imagen"))), "image/png"); } catch (e) { ko(e); } });
  const shortText = () => est.alDia ? `Hola ${cliente}, te paso tu estado de cuenta. ¡Estás al día! 🙏` : `Hola ${cliente}, te paso tu estado de cuenta. Debes ${m2(est.debe)}${S.tasa > 0 ? ` (Bs ${fmt(est.debe * S.tasa)})` : ""}. ¡Gracias! 🙏`;
  const draw = () => {
    const body = document.getElementById("ec-body"); if (!body) return;
    est = estadoCuenta(movs(), { all, debe: debe() });
    let prev = ""; try { const cv = canvas(); const u = !cv.noDraw && cv.toDataURL ? cv.toDataURL("image/png") : ""; if (u && u.startsWith("data:image/png")) prev = `<img src="${u}" alt="Estado de cuenta" style="width:100%;border-radius:12px;border:1px solid var(--border);margin:8px 0">`; } catch {}
    body.innerHTML = `${prev}<div class="list" id="ec-sum">
      <div class="row"><div class="l"><div class="t">${est.rows.length} movimiento${est.rows.length === 1 ? "" : "s"}</div><div class="s">${all ? "Todo el historial" : est.desde ? "Desde " + esc(diaLargo(est.desde)) : "Sin movimientos"}</div></div></div>
      <div class="row"><div class="l"><div class="t">Total fiado</div></div><div class="r"><div class="a red">${m2(est.totalFiado)}</div></div></div>
      <div class="row"><div class="l"><div class="t">Total abonado</div></div><div class="r"><div class="a green">${m2(est.totalAbonado)}</div></div></div>
      <div class="row"><div class="l"><div class="t"><b>${est.alDia ? "Está al día" : "DEBE AHORA"}</b></div></div><div class="r"><div class="a ${est.alDia ? "green" : "red"}">${est.alDia ? "✅" : m2(est.debe)}</div>${!est.alDia && S.tasa > 0 ? `<div class="s">Bs ${fmt(est.debe * S.tasa)}</div>` : ""}</div></div></div>`;
    ["ec-wa", "ec-dl", "ec-sh"].forEach((k) => { const b = document.getElementById(k); if (b) b.disabled = false; });
  };
  document.getElementById("ec-all").onchange = (e) => { all = e.target.checked; if (est) draw(); };
  const err = (m) => { const e = document.getElementById("ec-err"); if (e) e.textContent = m; };
  Promise.resolve().then(load).catch(() => err("No se pudo cargar todo el historial (¿sin internet?). Se muestra lo que hay en el teléfono.")).finally(draw);
  document.getElementById("ec-dl").onclick = async () => { try { dlBlob(await png(), fname()); toast("Imagen guardada"); } catch { err("Este teléfono no pudo crear la imagen."); } };
  const shareFile = async (text) => { const b = await png(); const fl = new File([b], fname(), { type: "image/png" }); if (navigator.canShare && navigator.canShare({ files: [fl] })) { await navigator.share({ files: [fl], text }); return true; } return b; };
  document.getElementById("ec-wa").onclick = async () => {
    const text = shortText();
    try { const r = await shareFile(text); if (r === true) return; dlBlob(r, fname()); toast("Imagen guardada: adjúntala en el chat"); }
    catch (e) { if (e && e.name === "AbortError") return; }
    window.open(P.waLink(phone, text) || "https://wa.me/?text=" + encodeURIComponent(text), "_blank", "noopener");
  };
  document.getElementById("ec-sh").onclick = async () => {
    const text = shortText();
    try { const r = await shareFile(text); if (r === true) return; if (navigator.share) { await navigator.share({ text }); return; } dlBlob(r, fname()); toast("Imagen guardada"); }
    catch (e) { if (e && e.name === "AbortError") return; err("No se pudo compartir; usa «Guardar imagen»."); }
  };
}

// ---------- eventos ----------
const WRITE_ACTS = new Set(["add", "cobrar", "suelto", "producto-nuevo", "producto", "producto-restaurar", "compra", "subir", "gasto", "consumo", "borrar-consumo", "capital", "cliente-nuevo", "mensaje-cobro", "save-neg", "borrar-gasto", "import-json", "proveedores", "tasa", "scan-caja"]);
document.addEventListener("click", async (ev) => {
  if (!ev.target.closest) return;
  const cm = ev.target.closest("[data-comma]");
  if (cm) {
    const inp = document.getElementById(cm.dataset.comma); if (!inp) return;
    const s = inp.selectionStart ?? inp.value.length, en = inp.selectionEnd ?? inp.value.length;
    inp.value = inp.value.slice(0, s) + "," + inp.value.slice(en); inp.focus();
    try { inp.setSelectionRange(s + 1, s + 1); } catch {}
    inp.dispatchEvent(new Event("input", { bubbles: true })); return;
  }
  const pk = ev.target.closest("[data-estilo-pick]"); if (pk) { pickEstilo(pk.dataset.estiloPick); return; }
  if (ev.target.closest("[data-estilo-toggle]")) { sheetEstilo(); return; }
  if (ev.target.closest("[data-share]")) { openShare({ key: "bodega", price: S.user ? P.priceFor(S.profile, S.pagoPrice) : null, openSheet, toast }); return; }
  const el = ev.target.closest("[data-act]"); if (!el) return;
  const a = el.dataset.act, id = el.dataset.id;
  if (WRITE_ACTS.has(a) && readOnly()) { sheetPago(); return; }
  if (a === "logout") { stopListeners(); stopData(); S.tab = "caja"; await S.fb.A.signOut(S.fb.auth); }
  else if (a === "install") doInstall();
  else if (a === "tab") { S.tab = el.dataset.tab; render(); window.scrollTo(0, 0); }
  else if (a === "period") { S.period = el.dataset.p; render(); }
  else if (a === "cat") { S.prodCat = el.dataset.c; render(); }
  else if (a === "tasa") sheetTasa();
  else if (a === "rate-refresh") refreshRate({ manualClick: true });
  else if (a === "add") { const p = prodById(id); if (p) addProduct(p); }
  else if (a === "mas1") { const l = S.cart.find((x) => x.productId === id); if (l) { S.cart = C.setQty(S.cart, id, l.qty + 1); saveCart(); render(); } }
  else if (a === "menos") { const l = S.cart.find((x) => x.productId === id); if (l) { S.cart = C.setQty(S.cart, id, l.unit === "kg" ? Math.max(0, C.r4(l.qty - 0.25)) : l.qty - 1); saveCart(); render(); } }
  else if (a === "cant") sheetCantidad(id);
  else if (a === "vaciar") { if (confirm("¿Vaciar el carrito?")) { S.cart = []; saveCart(); render(); } }
  else if (a === "cobrar") sheetCobrar();
  else if (a === "suelto") sheetSuelto();
  else if (a === "scan-caja") sheetScanCaja();
  else if (a === "venta-ver") sheetVentaVer(id);
  else if (a === "producto-nuevo") sheetProducto(null, { name: el.dataset.name || "" });
  else if (a === "producto") { if (readOnly()) return sheetPago(); sheetProducto(id); }
  else if (a === "producto-restaurar") fire(S.fb.F.updateDoc(userDoc("products", id), { oculto: false, updatedAt: Date.now() }), "Producto restaurado ✅");
  else if (a === "subir") sheetSubir();
  else if (a === "compra") sheetCompra();
  else if (a === "proveedores") sheetProveedores();
  else if (a === "gasto") sheetGasto();
  else if (a === "consumo") sheetConsumo();
  else if (a === "borrar-consumo") borrarConsumo(id);
  else if (a === "borrar-gasto") { if (confirm("¿Borrar este gasto?")) fire(S.fb.F.deleteDoc(userDoc("gastos", id)), "Gasto borrado"); }
  else if (a === "cliente-nuevo") sheetClienteNuevo();
  else if (a === "cliente") sheetCliente(id);
  else if (a === "cobro-wa") cobroWa(id);
  else if (a === "mensaje-cobro") sheetMensajeCobro();
  else if (a === "pedido") sheetPedido();
  else if (a === "cierre") sheetCierre();
  else if (a === "capital-ver") sheetCapital();
  else if (a === "capital") sheetCapitalMov(el.dataset.tipo || "aporte");
  else if (a === "save-neg") fire(S.fb.F.setDoc(settingsRef(), { negocio: val("m-neg").trim() }, { merge: true }), "Nombre guardado ✅");
  else if (a === "export-json") exportJson();
  else if (a === "export-xlsx") exportXlsx();
  else if (a === "import-json") importJson();
  else if (a === "pago") sheetPago();
  else if (a === "save-pago") savePago();
  else if (a === "plan") changePlan(id, Number(el.dataset.m));
  else if (a === "precio") sheetPrecio(id);
  else if (a === "plan-menos") menosMes(id);
  else if (a === "plan-fecha") sheetFechaExacta(id);
  else if (a === "st") changeStatus(id, el.dataset.st);
  else if (a === "uso-load") loadUsoAdmin();
      else if (a === "uso-close") { usoState = null; scheduleRender(); }
});
// búsqueda en vivo sin perder el foco
document.addEventListener("input", (ev) => {
  const t = ev.target; if (!t || !t.id) return;
  if (t.id === "c-q") { S.q = t.value; const r = document.getElementById("c-res"); if (r) r.innerHTML = searchResults(); }
  else if (t.id === "p-q") { S.prodQ = t.value; scheduleRender(); }
});
document.addEventListener("keydown", (ev) => {
  // lector de código USB/Bluetooth: escribe el código + Enter en el buscador
  if (ev.key === "Enter" && ev.target?.id === "c-q") {
    const q = ev.target.value.trim(); if (!q) return;
    const p = S.data.products.find((x) => !x.oculto && String(x.barcode || "") === q) || (C.searchProducts(S.data.products, q).length === 1 ? C.searchProducts(S.data.products, q)[0] : null);
    if (p) { if (readOnly()) return sheetPago(); S.q = ""; ev.target.value = ""; addProduct(p); }
  }
});

if (!globalThis.__MB_NO_BOOT) boot();
export const __test = { S, render, boot, loadFull, ensureBase, allData, usage: () => USAGE };
