// Plan / suscripción — compartido por «Cuentas P2P» y «Cuentas de Ventas».
// Debe dar EXACTAMENTE lo mismo que la función planOk() de firestore.rules.
export const TRIAL_DAYS = 7;
export const DAY = 864e5;
// Usuarios que ya existían antes del cobro (sin trialEnds): prueba hasta 7 días después del lanzamiento.
export const LAUNCH_MS = Date.UTC(2026, 11, 9, 4); // 9 dic 2026 00:00 hora de Caracas
export const LEGACY_END_MS = LAUNCH_MS + TRIAL_DAYS * DAY; // 16 dic 2026 00:00 Caracas = 1797393600000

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
  const trial = hasTrial ? tsMs(p.trialEnds) : Math.max(LEGACY_END_MS, (tsMs(p?.createdAt) || 0) + TRIAL_DAYS * DAY);
  if (trial && trial > now) return { kind: "trial", active: true, until: trial, daysLeft: Math.ceil((trial - now) / DAY) };
  return { kind: "expired", active: false, until: Math.max(paid || 0, trial || 0) || null, wasPaid: !!paid };
}

// +N meses (30 días c/u) desde hoy o desde lo que ya tenía pagado si aún no vence
export const extendPaid = (currentPaidMs, months, now = Date.now()) => Math.max(now, currentPaidMs || 0) + months * 30 * DAY;
export const newTrialEnd = (now = Date.now()) => now + TRIAL_DAYS * DAY;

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
