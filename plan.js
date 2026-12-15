// Plan / suscripción — compartido por «Cuentas P2P» y «Cuentas de Ventas».
// Debe dar EXACTAMENTE lo mismo que la función planOk() de firestore.rules.
export const TRIAL_DAYS = 5; // prueba gratis de usuarios nuevos (desde el 14 dic 2026)
export const DAY = 864e5;
// Usuarios legacy (sin trialEnds): conservan su prueba original de 7 días desde el lanzamiento,
// aunque la prueba nueva bajó a 5 días. No usar TRIAL_DAYS aquí o se les acorta.
export const LAUNCH_MS = Date.UTC(2026, 11, 9, 4); // 9 dic 2026 00:00 hora de Caracas
export const LEGACY_END_MS = LAUNCH_MS + 7 * DAY; // 16 dic 2026 00:00 Caracas = 1797393600000 (fijo)

export const tsMs = (v) => {
  if (v == null) return null;
  if (typeof v === "number") return v;
  if (typeof v.toMillis === "function") return v.toMillis();
  if (v instanceof Date) return v.getTime();
  if (typeof v.seconds === "number") return v.seconds * 1000 + Math.round((v.nanoseconds || 0) / 1e6);
  return null;
};

// kind: owner | paid | trial | expired
export function planState(p, now = Date.now(), owner = false) {
  if (owner) return { kind: "owner", active: true };
  if (p && p.free === true) return { kind: "free", active: true };
  const paid = tsMs(p?.paidUntil);
  if (paid && paid > now) return { kind: "paid", active: true, until: paid, daysLeft: Math.ceil((paid - now) / DAY) };
  const hasTrial = !!p && Object.prototype.hasOwnProperty.call(p, "trialEnds") && p.trialEnds != null;
  // Sin trialEnds = legacy: 7 días desde el registro, igual que planOk() en firestore.rules.
  const trial = hasTrial ? tsMs(p.trialEnds) : Math.max(LEGACY_END_MS, (tsMs(p?.createdAt) || 0) + 7 * DAY);
  if (trial && trial > now) return { kind: "trial", active: true, until: trial, daysLeft: Math.ceil((trial - now) / DAY) };
  return { kind: "expired", active: false, until: Math.max(paid || 0, trial || 0) || null, wasPaid: !!paid };
}

// +N meses (30 días c/u) desde hoy o desde lo que ya tenía pagado si aún no vence
export const extendPaid = (currentPaidMs, months, now = Date.now()) => Math.max(now, currentPaidMs || 0) + months * 30 * DAY;
export const newTrialEnd = (now = Date.now()) => now + TRIAL_DAYS * DAY;

// −1 mes: baja 30 días de lo pagado (para corregir si se puso un mes de más).
// Sin paidUntil devuelve null: no hay mes pagado que bajar.
export const subtractMonth = (currentPaidMs) => (currentPaidMs ? currentPaidMs - 30 * DAY : null);
// Fecha exacta «YYYY-MM-DD» → fin de ese día hora de Caracas (UTC−4, sin horario de verano).
export function exactDateEndMs(str) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(str || "").trim());
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  const base = Date.UTC(y, mo - 1, d);
  const chk = new Date(base);
  if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== d) return null;
  return base + DAY + 4 * 3600e3 - 1; // 23:59:59.999 en Caracas
}
// ms → «YYYY-MM-DD» en Caracas, para precargar el input de fecha.
export function dateInputValue(ms) {
  const d = new Date(ms - 4 * 3600e3), p = (n) => String(n).padStart(2, "0");
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())}`;
}

// Número venezolano → formato wa.me (0414… → 58414…)
export function waNumber(raw) {
  let d = String(raw || "").replace(/\D/g, "");
  if (!d) return "";
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("0")) d = "58" + d.slice(1);
  else if (d.length === 10 && d.startsWith("4")) d = "58" + d;
  return d;
}
export function waLink(phone, text) {
  const n = waNumber(phone);
  return n ? `https://wa.me/${n}?text=${encodeURIComponent(text)}` : "";
}

// Aviso al admin cuando un usuario nuevo espera aprobación (pantalla de espera).
// Sin WhatsApp en Ajustes de cobro devuelve "" y el botón no se muestra.
export function avisoAprobacionLink(whatsapp, appName, email) {
  return waLink(whatsapp, `Hola, me registré en ${appName} con el correo ${email} y estoy esperando aprobación. ¿Me puedes aprobar, por favor?`);
}

export const DEFAULT_PAGO = { price: 2, methods: "", whatsapp: "" };
export function cleanPago(d) {
  const price = Number(d?.price);
  return { price: price > 0 ? price : DEFAULT_PAGO.price, methods: String(d?.methods || ""), whatsapp: String(d?.whatsapp || "") };
}

// Precio especial por usuario (campo `precio` en su perfil; solo un admin lo escribe).
// null = usa el precio general de «Ajustes de cobro». $0 se permite (mejor usar «Gratis siempre»).
export function cleanPrecio(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : null;
}
export function priceFor(profile, generalPrice) {
  const esp = cleanPrecio(profile?.precio);
  return esp != null ? esp : generalPrice;
}
// Campos del perfil que el propio usuario NUNCA puede cambiar (igual que firestore.rules)
export const LOCKED_KEYS = ["status", "email", "createdAt", "reviewedAt", "trialEnds", "paidUntil", "approvedAt", "planChangedAt", "free", "precio"];
