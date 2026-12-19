// Mi Bodega — cálculos puros (sin Firebase ni pantalla), probados en node.
export const TZ = "America/Caracas";
export const r2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
export const r4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const num = (n) => (Number.isFinite(Number(n)) ? Number(n) : 0);
export const EPS = 0.005; // medio centavo

// ---------- números con coma ----------
/** Lee números escritos con coma o punto. thousandsDot: en Bs "1.060,3" o "1.060" = mil sesenta */
export function parseNum(raw, { thousandsDot = false } = {}) {
  let s = String(raw ?? "").trim().replace(/\s|\$|bs/gi, "");
  if (!s) return NaN;
  if (s.includes(",")) {
    s = s.replace(/\./g, "").replace(",", ".");
    s = s.replace(/,/g, "");
  } else if ((s.match(/\./g) || []).length > 1) {
    s = s.replace(/\./g, "");
  } else if (thousandsDot && /^\d{1,3}\.\d{3}$/.test(s)) {
    s = s.replace(".", "");
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : NaN;
}

// ---------- fechas (hora de Venezuela) ----------
export const dayKey = (ms) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(ms));
export function weekStartKey(ms) {
  const [y, m, d] = dayKey(ms).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() - ((dt.getUTCDay() + 6) % 7)); // lunes
  return dt.toISOString().slice(0, 10);
}
export function inPeriod(ms, period, now = Date.now()) {
  if (period === "todo") return true;
  if (ms == null) return false;
  const k = dayKey(ms), today = dayKey(now);
  if (period === "hoy") return k === today;
  if (period === "semana") return k >= weekStartKey(now) && k <= today;
  if (period === "mes") return k.slice(0, 7) === today.slice(0, 7);
  if (/^\d{4}-\d{2}-\d{2}$/.test(period)) return k === period; // un día exacto
  return true;
}

// ---------- métodos de pago ----------
export const METHODS = {
  efectivo_usd: { label: "Efectivo $", cur: "USD", icon: "💵", cash: true },
  efectivo_bs: { label: "Efectivo Bs", cur: "VES", icon: "💴", cash: true },
  pago_movil: { label: "Pago Móvil", cur: "VES", icon: "📱" },
  punto: { label: "Punto de venta", cur: "VES", icon: "💳" },
  biopago: { label: "Biopago", cur: "VES", icon: "👆" },
  transferencia: { label: "Transferencia", cur: "VES", icon: "🏦" },
  zelle: { label: "Zelle", cur: "USD", icon: "🇺🇸" },
  cashea: { label: "Cashea", cur: "USD", icon: "🛍️" },
};
export const METHOD_KEYS = Object.keys(METHODS);
/** Cashea solo al cobrar una venta: no sirve para abonos de fiado ni gastos. */
export const METHOD_KEYS_SIN_CASHEA = METHOD_KEYS.filter((k) => k !== "cashea");
export const curOf = (m) => METHODS[m]?.cur || "USD";
export const UNITS = { unidad: "unidad", kg: "kg", paquete: "paquete" };

/** Monto de un pago pasado a $. */
export function payUsd(p, tasa) {
  const a = num(p?.amount);
  if (curOf(p?.method) === "USD") return a;
  return tasa > 0 ? a / tasa : 0;
}

// ---------- 🛍️ Cashea ----------
// El cliente paga una inicial en caja y el resto lo paga en cuotas a Cashea, que se lo
// pasa al comercio: la venta queda cerrada (no es fiado del cliente), pero lo que falta
// es «por cobrar a Cashea», no dinero recibido. Pago guardado:
// { method: "cashea", amount: total vendido por Cashea, inicial: cobrada hoy,
//   pendiente: por cobrar a Cashea, recibido: lo que ya llegó después }
export function casheaPago(p) {
  if (p?.method !== "cashea") return null;
  const total = r2(Math.max(0, num(p.amount)));
  const inicial = r2(Math.max(0, Math.min(total, num(p.inicial))));
  const recibido = r2(Math.max(0, Math.min(total - inicial, num(p.recibido))));
  const pendiente = p.pendiente == null ? r2(total - inicial - recibido)
    : r2(Math.max(0, Math.min(total - inicial - recibido, num(p.pendiente))));
  return { total, inicial, recibido, pendiente, cobrado: r2(inicial + recibido) };
}
/** Resumen Cashea de una venta, o null si no se pagó con Cashea. */
export function casheaDe(sale) {
  const ps = (sale?.payments || []).map(casheaPago).filter(Boolean);
  if (!ps.length) return null;
  const t = { total: 0, inicial: 0, recibido: 0, pendiente: 0, cobrado: 0 };
  for (const x of ps) for (const k of Object.keys(t)) t[k] = r2(t[k] + x[k]);
  return t;
}
export const casheaPendiente = (sale) => casheaDe(sale)?.pendiente || 0;
/** Pagos de la venta con Cashea marcado como recibido (pendiente en 0). */
export function marcarCasheaRecibido(sale, at = Date.now()) {
  return (sale?.payments || []).map((p) => {
    const c = casheaPago(p);
    return c ? { ...p, inicial: c.inicial, recibido: r2(c.total - c.inicial), pendiente: 0, recibidoAt: at } : p;
  });
}

// ---------- productos ----------
/** Precio de venta de un producto con la tasa: { usd, bs, fixedBs } */
export function unitPrice(p, tasa) {
  const fixed = num(p?.priceBs) > 0 && p?.bsFijo === true;
  if (fixed) return { usd: tasa > 0 ? num(p.priceBs) / tasa : 0, bs: num(p.priceBs), fixedBs: true };
  const usd = num(p?.price);
  return { usd, bs: tasa > 0 ? usd * tasa : 0, fixedBs: false };
}
/** Margen sobre el precio de venta: (precio − costo) / precio */
export function margin(cost, priceUsd) {
  const c = num(cost), pr = num(priceUsd);
  if (!(pr > 0)) return null;
  return ((pr - c) / pr) * 100;
}
/** 📦 Compré por bulto/gavera: costo por unidad y precio con % de ganancia (sobre el costo).
 *  Ej: gavera de 24 en Bs 1.000 → costo Bs 41,67; con 20 % se vende en Bs 50 y se ganan Bs 200.
 *  precioVenta directo manda sobre pct. Bs redondea a entero; $ a 2 decimales. */
export function bultoCalc({ moneda = "bs", total, bultos, porBulto, pct = null, precioVenta = null, tasa = 0 } = {}) {
  total = Number(total); bultos = Number(bultos); porBulto = Number(porBulto); tasa = Number(tasa) || 0;
  if (!(total > 0 && bultos > 0 && porBulto > 0)) return null;
  const totalUnidades = bultos * porBulto;
  const costoUnidad = total / totalUnidades;
  let precioRaw;
  if (Number(precioVenta) > 0) precioRaw = Number(precioVenta);
  else if (pct != null && Number.isFinite(Number(pct)) && Number(pct) > -100) precioRaw = costoUnidad * (1 + Number(pct) / 100);
  else return null;
  const precioUnidad = moneda === "bs" ? Math.round(precioRaw) : Math.round(precioRaw * 100) / 100;
  const gananciaUnidad = precioUnidad - costoUnidad;
  const gananciaTotal = gananciaUnidad * totalUnidades;
  const totalVenta = precioUnidad * totalUnidades;
  const enUsd = (n) => (moneda === "usd" ? n : tasa > 0 ? n / tasa : null);
  const enBs = (n) => (moneda === "bs" ? n : tasa > 0 ? n * tasa : null);
  return { moneda, total, bultos, porBulto, totalUnidades, costoUnidad, precioUnidad, gananciaUnidad, gananciaTotal, totalVenta,
    pctEfectivo: costoUnidad > 0 ? (precioUnidad / costoUnidad - 1) * 100 : 0,
    costoUnidadUsd: enUsd(costoUnidad), costoUnidadBs: enBs(costoUnidad),
    precioUnidadUsd: enUsd(precioUnidad), precioUnidadBs: enBs(precioUnidad),
    gananciaTotalUsd: enUsd(gananciaTotal), gananciaTotalBs: enBs(gananciaTotal),
    totalVentaUsd: enUsd(totalVenta), totalVentaBs: enBs(totalVenta) };
}
export const lowStock = (products) => products.filter((p) => !p.oculto && num(p.minStock) > 0 && num(p.stock) <= num(p.minStock)).sort((a, b) => num(a.stock) - num(b.stock));

/** Subir precios X% (todos o de una categoría). Devuelve [{ id, upd }] solo de los que cambian. */
export function raisePrices(products, pct, category = null, { roundBs = true } = {}) {
  const f = 1 + num(pct) / 100;
  const out = [];
  for (const p of products) {
    if (category && (p.category || "") !== category) continue;
    const upd = {};
    if (num(p.price) > 0) upd.price = r2(num(p.price) * f);
    if (num(p.priceBs) > 0) upd.priceBs = roundBs ? Math.round(num(p.priceBs) * f) : r2(num(p.priceBs) * f);
    if (Object.keys(upd).length) out.push({ id: p.id, upd });
  }
  return out;
}
export const categories = (products) => [...new Set(products.filter((p) => !p.oculto).map((p) => (p.category || "").trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));

/** Compra/reposición: suma stock y deja el último costo. */
export function applyPurchase(product, qty, unitCost) {
  return { stock: r4(num(product?.stock) + num(qty)), cost: r4(num(unitCost)) };
}

// ---------- carrito ----------
/** lines: [{ productId, name, qty, usd, bs, cost, unit }] (usd/bs = precio unitario) */
export function cartLine(product, qty, tasa) {
  const u = unitPrice(product, tasa);
  return { productId: product.id, name: product.name, unit: product.unit || "unidad", qty: num(qty), usd: r4(u.usd), bs: r2(u.bs), fixedBs: u.fixedBs, cost: r4(num(product.cost)) };
}
export function cartTotals(lines, tasa) {
  let usd = 0, bs = 0, cost = 0, items = 0;
  for (const l of lines) {
    usd += l.qty * l.usd; cost += l.qty * l.cost; items += l.unit === "kg" ? 1 : l.qty;
    bs += l.fixedBs ? l.qty * l.bs : l.qty * l.usd * (tasa > 0 ? tasa : 0);
  }
  return { usd: r2(usd), bs: r2(bs), cost: r4(cost), profit: r2(usd - cost), items };
}
/** Agrega (o suma) un producto al carrito. */
export function addToCart(lines, product, qty, tasa) {
  const i = lines.findIndex((l) => l.productId === product.id);
  if (i >= 0) { const c = [...lines]; c[i] = { ...c[i], qty: r4(c[i].qty + num(qty)) }; return c; }
  return [...lines, cartLine(product, qty, tasa)];
}
export function setQty(lines, productId, qty) {
  return lines.map((l) => (l.productId === productId ? { ...l, qty: r4(num(qty)) } : l)).filter((l) => l.qty > 0);
}
/** Cuánto descuenta del inventario la venta: { productId: qty } */
export function stockDelta(lines) {
  const d = {};
  for (const l of lines) d[l.productId] = r4((d[l.productId] || 0) + num(l.qty));
  return d;
}
/** Productos que se quedarían en negativo */
export function stockProblems(lines, products) {
  const by = Object.fromEntries(products.map((p) => [p.id, p]));
  return Object.entries(stockDelta(lines)).filter(([id, q]) => by[id] && num(by[id].stock) < q - 1e-9).map(([id, q]) => ({ id, name: by[id].name, stock: num(by[id].stock), need: q }));
}

/**
 * Cobro con pago dividido.
 * payments: [{ method, amount }] en la moneda del método. fiado: true para dejar el resto fiado.
 * Devuelve pagado, resto, vuelto ($ y Bs) y si se puede cerrar la venta.
 */
export function settle(totalUsd, payments, tasa, { fiado = false } = {}) {
  const paidUsd = payments.reduce((a, p) => a + payUsd(p, tasa), 0);
  const diff = paidUsd - totalUsd;
  const rest = diff < -EPS ? -diff : 0;
  const change = diff > EPS ? diff : 0;
  const fiadoUsd = fiado ? r2(rest) : 0;
  return {
    paidUsd: r2(paidUsd), restUsd: r2(rest), restBs: tasa > 0 ? r2(rest * tasa) : 0,
    changeUsd: r2(change), changeBs: tasa > 0 ? r2(change * tasa) : 0,
    fiadoUsd, ok: rest <= EPS || fiado,
  };
}
/** Vuelto: si se da en Bs, cuánto es; si en $, cuánto. */
export function vueltoIn(changeUsd, cur, tasa) {
  return cur === "VES" ? r2(changeUsd * (tasa > 0 ? tasa : 0)) : r2(changeUsd);
}

/** Arma el documento de venta (lo que se guarda). */
export function buildSale({ lines, payments, tasa, fiado = false, customer = null, vueltoCur = "USD", vueltoMethod = null, at = Date.now() }) {
  const t = cartTotals(lines, tasa);
  const st = settle(t.usd, payments, tasa, { fiado });
  if (!lines.length) throw new Error("El carrito está vacío.");
  if (!st.ok) throw new Error("Falta por cobrar.");
  if (st.fiadoUsd > 0 && !customer) throw new Error("Elige a quién le fías.");
  for (const p of payments) if (p.method === "cashea" && num(p.amount) > 0) {
    if (num(p.amount) > t.usd + EPS) throw new Error("El monto de Cashea no puede pasar del total de la venta.");
    const ini = num(p.inicial);
    if (ini < -EPS || ini > num(p.amount) + EPS) throw new Error("La inicial de Cashea no puede pasar del monto de Cashea.");
  }
  const vm = vueltoMethod || (vueltoCur === "VES" ? "efectivo_bs" : "efectivo_usd");
  return {
    at, tasa: tasa || null,
    items: lines.map((l) => ({ productId: l.productId, name: l.name, unit: l.unit, qty: l.qty, usd: l.usd, bs: l.bs, fixedBs: !!l.fixedBs, cost: l.cost })),
    totalUsd: t.usd, totalBs: t.bs, costUsd: t.cost, profitUsd: t.profit,
    payments: payments.filter((p) => num(p.amount) > 0).map((p) => p.method === "cashea"
      ? { method: p.method, amount: r2(p.amount), cur: "USD", usd: r4(payUsd(p, tasa)), inicial: r2(Math.max(0, num(p.inicial))), pendiente: r2(num(p.amount) - Math.max(0, num(p.inicial))), recibido: 0 }
      : { method: p.method, amount: r2(p.amount), cur: curOf(p.method), usd: r4(payUsd(p, tasa)) }),
    fiadoUsd: st.fiadoUsd,
    customerId: st.fiadoUsd > 0 ? customer.id : null, customerName: st.fiadoUsd > 0 ? customer.name : null,
    change: st.changeUsd > 0 ? { usd: st.changeUsd, cur: curOf(vm), method: vm, amount: vueltoIn(st.changeUsd, curOf(vm), tasa) } : null,
  };
}

// ---------- fiado ----------
/** base = { asOf, c: { idCliente: { f: fiado$, p: abonado$ } } } — totales de todo lo anterior a asOf
 *  (así la app solo escucha lo reciente y las deudas siguen exactas). */
export function debts(customers = [], sales = [], abonos = [], base = null) {
  const d = {};
  for (const c of customers) d[c.id] = { id: c.id, name: c.name, phone: c.phone || "", promesa: Number(c.promesa) || null, promesaNota: c.promesaNota || "", fiado: 0, paid: 0, balance: 0, last: 0 };
  const get = (id, name) => d[id] || (d[id] = { id, name: name || "Cliente", phone: "", fiado: 0, paid: 0, balance: 0, last: 0 });
  const asOf = base ? num(base.asOf) : -Infinity;
  if (base && base.c) for (const [id, v] of Object.entries(base.c)) { if (!d[id] && !(num(v?.f) - num(v?.p) > 0.004)) continue; const x = get(id, v?.n); x.fiado += num(v?.f); x.paid += num(v?.p); }
  sales = sales.filter((s) => !(num(s.at) < asOf)); abonos = abonos.filter((a) => !(num(a.at) < asOf));
  for (const s of sales) if (num(s.fiadoUsd) > 0 && s.customerId) { const x = get(s.customerId, s.customerName); x.fiado += num(s.fiadoUsd); x.last = Math.max(x.last, s.at || 0); }
  for (const a of abonos) if (a.customerId) { const x = get(a.customerId, a.customerName); x.paid += num(a.usd); x.last = Math.max(x.last, a.at || 0); }
  for (const x of Object.values(d)) { x.fiado = r2(x.fiado); x.paid = r2(x.paid); x.balance = r2(x.fiado - x.paid); }
  return d;
}
/** Suma a la base las ventas fiadas y abonos con base.asOf <= at < newAsOf. */
export function addToBase(base, sales = [], abonos = [], newAsOf) {
  const from = base ? num(base.asOf) : 0, c = {};
  for (const [id, v] of Object.entries(base?.c || {})) c[id] = { f: num(v?.f), p: num(v?.p), ...(v?.n ? { n: v.n } : {}) };
  const inR = (x) => num(x.at) >= from && num(x.at) < newAsOf;
  for (const s of sales) if (num(s.fiadoUsd) > 0 && s.customerId && inR(s)) { const x = c[s.customerId] || (c[s.customerId] = { f: 0, p: 0 }); x.f = r4(x.f + num(s.fiadoUsd)); if (s.customerName) x.n = s.customerName; }
  for (const a of abonos) if (a.customerId && inR(a)) { const x = c[a.customerId] || (c[a.customerId] = { f: 0, p: 0 }); x.p = r4(x.p + num(a.usd)); if (a.customerName && !x.n) x.n = a.customerName; }
  return { asOf: newAsOf, c };
}
/** Desde cuándo escucha la app en vivo: el inicio de la semana (lunes) o ayer, lo que sea antes (hora de Venezuela).
 *  Así «Hoy», «Semana» y el cierre de hoy/ayer salen sin leer el historial; lo demás se carga a pedido. */
export const keyMs = (key) => Date.parse(key + "T00:00:00-04:00");
export function windowStart(now = Date.now()) {
  return Math.min(keyMs(weekStartKey(now)), keyMs(dayKey(now - 864e5)));
}
/** Desde qué momento hacen falta datos para un período de reporte (0 = todo). */
export function periodStart(period, now = Date.now()) {
  const today = dayKey(now);
  if (period === "todo") return 0;
  if (period === "hoy") return keyMs(today);
  if (period === "semana") return keyMs(weekStartKey(now));
  if (period === "mes") return keyMs(today.slice(0, 7) + "-01");
  if (/^\d{4}-\d{2}-\d{2}$/.test(period)) return keyMs(period);
  return 0;
}
/** Une historial completo (cargado una vez) con lo reciente en vivo (lo reciente manda). */
export function mergeHist(full, live, cutoff) {
  if (!full) return live;
  return [...full.filter((x) => !(num(x.at) >= cutoff)), ...live];
}

/** Abono: monto en su moneda → $ */
export function buildAbono({ customer, method, amount, tasa, at = Date.now() }) {
  if (method === "cashea") throw new Error("Cashea solo se usa al cobrar una venta.");
  const usd = payUsd({ method, amount }, tasa);
  if (!(usd > 0)) throw new Error("Escribe cuánto pagó.");
  return { at, customerId: customer.id, customerName: customer.name, method, cur: curOf(method), amount: r2(amount), usd: r4(usd), tasa: tasa || null };
}
/** Saludo según la hora del teléfono: 5–11 buenos días, 12–18 buenas tardes, resto buenas noches. */
export function saludoPorHora(hora = new Date().getHours()) {
  const h = hora instanceof Date ? hora.getHours() : Number(hora);
  if (h >= 5 && h < 12) return "Buenos días";
  if (h >= 12 && h < 19) return "Buenas tardes";
  return "Buenas noches";
}
/** Plantilla predeterminada: reproduce el mensaje de siempre. El usuario puede cambiarla
 *  (ej. empezar con {saludo} en vez de Hola, o escribir su propio «Buenos días» fijo).
 *  Mi Bodega no guarda datos de Pago Móvil/transferencia del negocio, así que no hay {datos_pago}. */
export const MENSAJE_COBRO_DEFAULT = "Hola {nombre}, te escribo de {negocio}. {deuda}. {cierre}";
export const cleanMensajeCobro = (v) => String(v ?? "").trim().slice(0, 1000);
export function cobroMessage({ negocio = "la bodega", name, balanceUsd, tasa, tasaLabel = "tasa BCV", plantilla = "", hora } = {}) {
  const f2 = (n) => n.toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const b = r2(balanceUsd);
  const usdS = "$" + f2(b);
  const bsS = tasa > 0 ? ` (Bs ${f2(b * tasa)} a ${tasaLabel} de hoy)` : "";
  const vars = {
    saludo: saludoPorHora(hora),
    nombre: String(name ?? ""),
    negocio: String(negocio ?? ""),
    monto: usdS,
    monto_bs: tasa > 0 ? `Bs ${f2(b * tasa)}` : "",
    deuda: `Tienes pendiente ${usdS}${bsS}`,
    cierre: "Cuando puedas me avisas para abonar. ¡Gracias! 🙏",
  };
  const tpl = cleanMensajeCobro(plantilla) || MENSAJE_COBRO_DEFAULT;
  return tpl.replace(/\{(saludo|nombre|negocio|monto_bs|monto|deuda|cierre)\}/g, (_, k) => vars[k])
    .replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

// ---------- gastos ----------
export function buildGasto({ concept, method, amount, tasa, at = Date.now() }) {
  if (method === "cashea") throw new Error("Cashea solo se usa al cobrar una venta.");
  if (!String(concept || "").trim()) throw new Error("Escribe en qué gastaste.");
  const usd = payUsd({ method, amount }, tasa);
  if (!(usd > 0)) throw new Error("Escribe el monto.");
  return { at, concept: String(concept).trim(), method, cur: curOf(method), amount: r2(amount), usd: r4(usd), tasa: tasa || null };
}

// ---------- 🍽️ consumo / merma ----------
// Sale del inventario sin venderse (se lo comieron, se dañó, se regaló, se venció).
// En Mi Bodega el costo del producto es el guardado en su ficha (el de la última
// reposición): ese costo se copia en el documento (unitCost/costoUsd) al anotarlo,
// así una reposición posterior no cambia la pérdida ya registrada.
// Se pierde solo ese costo: no es venta, no entra a caja/cierre como dinero,
// no crea fiado ni deuda. Resta una sola vez de la ganancia neta (reporte y
// cierre) y de la ganancia vendida/cobrada por producto.
export const MOTIVOS_CONSUMO = { consumo: "🍽️ Consumo", merma: "📉 Merma", regalo: "🎁 Regalo", danado: "💥 Dañado" };
/** Costo perdido de un consumo guardado (acepta documentos sin costoUsd). */
export const consumoCosto = (x) => (Number.isFinite(Number(x?.costoUsd)) && x?.costoUsd != null ? num(x.costoUsd) : num(x?.qty) * num(x?.unitCost));
export function buildConsumo({ product, qty, motivo = "consumo", nota = "", tasa = 0, at = Date.now() } = {}) {
  if (!product || !product.id) throw new Error("Escoge el producto.");
  const q = num(qty), stock = num(product.stock);
  if (!(q > 0)) throw new Error("Escribe la cantidad.");
  if (q > stock + 1e-9) throw new Error(`Solo te quedan ${qtyTxt(stock)}${product.unit === "kg" ? " kg" : ""} de ${product.name || "ese producto"}.`);
  const unitCost = r4(Math.max(0, num(product.cost)));
  return { at, productId: product.id, productName: product.name || "Producto", unit: product.unit || "unidad",
    qty: r4(q), motivo: MOTIVOS_CONSUMO[motivo] ? motivo : "consumo",
    nota: String(nota || "").trim().slice(0, 80), unitCost, costoUsd: r4(q * unitCost), tasa: tasa || null };
}

// ---------- cierre de caja ----------
/**
 * Totales de un día (o período): por método, ganancia, fiado, abonos, gastos y efectivo esperado.
 * fondo: { usd, bs } con que arrancó la caja.
 */
export function cierre({ sales = [], abonos = [], gastos = [], consumos = [] }, period, { now = Date.now(), fondo = { usd: 0, bs: 0 } } = {}) {
  const byMethod = {};
  for (const k of METHOD_KEYS) byMethod[k] = { amount: 0, usd: 0, n: 0 };
  let venta = 0, venBs = 0, costo = 0, nSales = 0, fiado = 0, abonosUsd = 0, gastosUsd = 0, consumoUsd = 0, nConsumos = 0, items = 0;
  let casheaPend = 0, casheaIni = 0, casheaRec = 0;
  const cash = { USD: num(fondo.usd), VES: num(fondo.bs) };
  const abByMethod = {}, gaByMethod = {};
  for (const s of sales) if (inPeriod(s.at, period, now)) {
    nSales++; venta += num(s.totalUsd); venBs += num(s.totalBs); costo += num(s.costUsd); fiado += num(s.fiadoUsd);
    for (const it of s.items || []) items += it.unit === "kg" ? 1 : num(it.qty);
    for (const p of s.payments || []) {
      const m = byMethod[p.method] || (byMethod[p.method] = { amount: 0, usd: 0, n: 0 });
      const cas = casheaPago(p);
      if (cas) { // solo cuenta lo ya recibido (inicial + lo que llegó); lo pendiente va aparte y no es efectivo
        m.amount += cas.cobrado; m.usd += cas.cobrado; m.n++;
        casheaPend += cas.pendiente; casheaIni += cas.inicial; casheaRec += cas.recibido;
      } else {
        m.amount += num(p.amount); m.usd += num(p.usd); m.n++;
        if (METHODS[p.method]?.cash) cash[curOf(p.method)] += num(p.amount);
      }
    }
    if (s.change && num(s.change.amount) > 0) {
      const vm = s.change.method || (s.change.cur === "VES" ? "efectivo_bs" : "efectivo_usd");
      const m = byMethod[vm] || (byMethod[vm] = { amount: 0, usd: 0, n: 0 });
      m.amount -= num(s.change.amount); m.usd -= num(s.change.usd);
      if (METHODS[vm]?.cash) cash[curOf(vm)] -= num(s.change.amount);
    }
  }
  for (const a of abonos) if (inPeriod(a.at, period, now)) {
    abonosUsd += num(a.usd);
    const m = abByMethod[a.method] || (abByMethod[a.method] = { amount: 0, usd: 0, n: 0 });
    m.amount += num(a.amount); m.usd += num(a.usd); m.n++;
    if (METHODS[a.method]?.cash) cash[curOf(a.method)] += num(a.amount);
  }
  for (const g of gastos) if (inPeriod(g.at, period, now)) {
    gastosUsd += num(g.usd);
    const m = gaByMethod[g.method] || (gaByMethod[g.method] = { amount: 0, usd: 0, n: 0 });
    m.amount += num(g.amount); m.usd += num(g.usd); m.n++;
    if (METHODS[g.method]?.cash) cash[curOf(g.method)] -= num(g.amount);
  }
  // 🍽️ consumo/merma: solo baja la ganancia neta por el costo; no toca el efectivo esperado
  for (const m of consumos) if (inPeriod(m.at, period, now)) { consumoUsd += consumoCosto(m); nConsumos++; }
  for (const o of [byMethod, abByMethod, gaByMethod]) for (const m of Object.values(o)) { m.amount = r2(m.amount); m.usd = r2(m.usd); }
  const bruta = venta - costo;
  return {
    period, nSales, items: r4(items), ventaUsd: r2(venta), ventaBs: r2(venBs), costoUsd: r2(costo),
    gananciaBruta: r2(bruta), gastosUsd: r2(gastosUsd), consumoUsd: r2(consumoUsd), nConsumos,
    gananciaNeta: r2(bruta - gastosUsd - consumoUsd),
    fiadoUsd: r2(fiado), abonosUsd: r2(abonosUsd), byMethod, abByMethod, gaByMethod,
    casheaPendienteUsd: r2(casheaPend), casheaInicialUsd: r2(casheaIni), casheaRecibidoUsd: r2(casheaRec),
    esperado: { usd: r2(cash.USD), bs: r2(cash.VES) },
  };
}
/** Diferencia entre lo contado y lo esperado (positivo = sobra). */
export function diferencia(esperado, contado) {
  return { usd: r2(num(contado?.usd) - num(esperado?.usd)), bs: r2(num(contado?.bs) - num(esperado?.bs)) };
}
export function textoCierre(C, { negocio = "Mi Bodega", dia = "", tasa = 0, contado = null } = {}) {
  const $ = (n) => "$" + r2(n).toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const B = (n) => "Bs " + r2(n).toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const lines = [`🏪 ${negocio} · Cierre de caja ${dia}`, `Ventas: ${C.nSales} · ${$(C.ventaUsd)}${tasa > 0 ? ` (${B(C.ventaUsd * tasa)})` : ""}`,
    `Ganancia: ${$(C.gananciaBruta)} − gastos ${$(C.gastosUsd)}${C.consumoUsd > 0 ? ` − consumo/merma ${$(C.consumoUsd)}` : ""} = ${$(C.gananciaNeta)}`];
  for (const [k, m] of Object.entries(C.byMethod)) if (Math.abs(m.amount) > EPS) lines.push(`${METHODS[k]?.label || k}: ${curOf(k) === "USD" ? $(m.amount) : B(m.amount)}`);
  if (C.fiadoUsd > 0) lines.push(`Fiado: ${$(C.fiadoUsd)}`);
  if (C.casheaPendienteUsd > 0) lines.push(`🛍️ Por cobrar a Cashea: ${$(C.casheaPendienteUsd)} (no está en el efectivo)`);
  if (C.abonosUsd > 0) lines.push(`Abonos cobrados: ${$(C.abonosUsd)}`);
  lines.push(`Efectivo esperado: ${$(C.esperado.usd)} y ${B(C.esperado.bs)}`);
  if (contado) { const d = diferencia(C.esperado, contado); lines.push(`Contado: ${$(contado.usd)} y ${B(contado.bs)} · Diferencia: ${d.usd >= 0 ? "+" : ""}${$(d.usd)} / ${d.bs >= 0 ? "+" : ""}${B(d.bs)}`); }
  return lines.join("\n");
}

// ---------- reportes ----------
export function report({ products = [], sales = [], gastos = [], consumos = [] }, period, now = Date.now()) {
  const per = {};
  let venta = 0, costo = 0, gast = 0, consumoUsd = 0, n = 0, casheaPend = 0;
  for (const s of sales) if (inPeriod(s.at, period, now)) {
    n++; venta += num(s.totalUsd); costo += num(s.costUsd); casheaPend += casheaPendiente(s);
    for (const it of s.items || []) {
      const x = per[it.productId] || (per[it.productId] = { id: it.productId, name: it.name, qty: 0, venta: 0, ganancia: 0, consumidas: 0, costoConsumo: 0 });
      x.qty += num(it.qty); x.venta += num(it.qty) * num(it.usd); x.ganancia += num(it.qty) * (num(it.usd) - num(it.cost));
    }
  }
  for (const g of gastos) if (inPeriod(g.at, period, now)) gast += num(g.usd);
  // 🍽️ consumo/merma: la ganancia del producto baja solo por el costo perdido
  for (const m of consumos) if (inPeriod(m.at, period, now)) {
    const c = consumoCosto(m); consumoUsd += c;
    const x = per[m.productId] || (per[m.productId] = { id: m.productId, name: m.productName || "Producto", qty: 0, venta: 0, ganancia: 0, consumidas: 0, costoConsumo: 0 });
    x.consumidas += num(m.qty); x.costoConsumo += c; x.ganancia -= c;
  }
  const list = Object.values(per).map((x) => ({ ...x, qty: r4(x.qty), venta: r2(x.venta), ganancia: r2(x.ganancia), consumidas: r4(x.consumidas), costoConsumo: r2(x.costoConsumo) }));
  const top = [...list].filter((x) => x.venta > 0).sort((a, b) => b.venta - a.venta).slice(0, 10);
  const topGan = [...list].sort((a, b) => b.ganancia - a.ganancia).slice(0, 5);
  const sold = new Set(list.map((x) => x.id));
  const sinMov = products.filter((p) => !sold.has(p.id) && num(p.stock) > 0).map((p) => ({ id: p.id, name: p.name, stock: num(p.stock), valor: r2(num(p.stock) * num(p.cost)) })).sort((a, b) => b.valor - a.valor);
  return { n, ventaUsd: r2(venta), costoUsd: r2(costo), gananciaBruta: r2(venta - costo), gastosUsd: r2(gast), consumoUsd: r2(consumoUsd), gananciaNeta: r2(venta - costo - gast - consumoUsd), casheaPendienteUsd: r2(casheaPend), top, topGan, sinMov };
}
/** 🏆 Ganancia por producto en un período: lo vendido y lo ya cobrado.
 *  Lo pagado al momento de la venta cuenta cobrado; la parte fiada se cobra con los
 *  abonos de cada cliente aplicados a sus ventas fiadas más viejas primero (todas,
 *  sin importar el período). En una venta con varios productos, lo cobrado se reparte
 *  en proporción a lo vendido de cada uno.
 *  base/cutoff: totales de fiado/abonos anteriores a la ventana en vivo (settings.base).
 *  Con eso no hace falta cargar todo el historial: lo fiado viejo que no está en
 *  `sales` consume abonos primero y solo el resto llega a las ventas cargadas. */
export function gananciaPorProducto({ sales = [], abonos = [], consumos = [], base = null, cutoff = Infinity } = {}, period = "todo", now = Date.now()) {
  const pagadoPorCliente = {}, abonoViejoCargado = {}, fiadoViejoCargado = {};
  for (const a of abonos) if (a.customerId) {
    pagadoPorCliente[a.customerId] = (pagadoPorCliente[a.customerId] || 0) + num(a.usd);
    if (num(a.at) < cutoff) abonoViejoCargado[a.customerId] = (abonoViejoCargado[a.customerId] || 0) + num(a.usd);
  }
  const cobradoVenta = {}, fiadasPorCliente = {};
  for (const s of sales) {
    const total = num(s.totalUsd), fiado = Math.max(0, Math.min(total, num(s.fiadoUsd)));
    cobradoVenta[s.id] = Math.max(0, total - fiado - casheaPendiente(s)); // lo ya recibido: lo de Cashea pendiente cuenta como por cobrar
    if (fiado > 0 && s.customerId) {
      (fiadasPorCliente[s.customerId] ||= []).push(s);
      if (num(s.at) < cutoff) fiadoViejoCargado[s.customerId] = (fiadoViejoCargado[s.customerId] || 0) + fiado;
    }
  }
  for (const [cid, list] of Object.entries(fiadasPorCliente)) {
    const b = base?.c?.[cid];
    const fiadoSinCargar = b ? Math.max(0, num(b.f) - (fiadoViejoCargado[cid] || 0)) : 0;
    const abonoSinCargar = b ? Math.max(0, num(b.p) - (abonoViejoCargado[cid] || 0)) : 0;
    let resto = Math.max(0, abonoSinCargar + (pagadoPorCliente[cid] || 0) - fiadoSinCargar);
    for (const s of [...list].sort((a, b) => num(a.at) - num(b.at) || String(a.id).localeCompare(String(b.id)))) {
      const fiado = Math.max(0, Math.min(num(s.totalUsd), num(s.fiadoUsd)));
      const abono = Math.max(0, Math.min(fiado, resto));
      cobradoVenta[s.id] += abono; resto -= abono;
    }
  }
  const porProd = {};
  for (const s of sales) {
    if (!inPeriod(s.at, period, now)) continue;
    const total = num(s.totalUsd), cobrado = cobradoVenta[s.id] || 0;
    for (const it of s.items || []) {
      const vendido = num(it.qty) * num(it.usd), costo = num(it.qty) * num(it.cost), ganancia = vendido - costo;
      const parte = total > 0 ? cobrado / total : 0;
      const r = porProd[it.productId] ||= { id: it.productId, name: it.name || "Producto", unit: it.unit || "unidad",
        unidades: 0, vendido: 0, costo: 0, ganancia: 0, cobrado: 0, gananciaCobrada: 0, consumidas: 0, costoConsumo: 0 };
      r.unidades += num(it.qty); r.vendido += vendido; r.costo += costo; r.ganancia += ganancia;
      r.cobrado += vendido * parte; r.gananciaCobrada += ganancia * parte;
    }
  }
  // 🍽️ consumo/merma del período: baja la ganancia vendida y la cobrada solo por el
  // costo (la pérdida ya pasó); lo vendido, lo cobrado y lo por cobrar no cambian.
  for (const m of consumos) {
    if (!inPeriod(m.at, period, now)) continue;
    const c = consumoCosto(m);
    const r = porProd[m.productId] ||= { id: m.productId, name: m.productName || "Producto", unit: m.unit || "unidad",
      unidades: 0, vendido: 0, costo: 0, ganancia: 0, cobrado: 0, gananciaCobrada: 0, consumidas: 0, costoConsumo: 0 };
    r.consumidas += num(m.qty); r.costoConsumo += c; r.ganancia -= c; r.gananciaCobrada -= c;
  }
  const finish = (r) => ({ ...r, unidades: r4(r.unidades), vendido: r2(r.vendido), costo: r2(r.costo), ganancia: r2(r.ganancia),
    consumidas: r4(r.consumidas || 0), costoConsumo: r2(r.costoConsumo || 0),
    cobrado: r2(r.cobrado), gananciaCobrada: r2(r.gananciaCobrada), porCobrar: r2(r.vendido - r.cobrado),
    margen: r.vendido > 0 ? (r.ganancia / r.vendido) * 100 : null });
  const rows = Object.values(porProd).map(finish).sort((a, b) => b.ganancia - a.ganancia || b.vendido - a.vendido);
  const t = { unidades: 0, vendido: 0, costo: 0, ganancia: 0, cobrado: 0, gananciaCobrada: 0, consumidas: 0, costoConsumo: 0 };
  for (const r of rows) for (const k of Object.keys(t)) t[k] += r[k];
  return { rows, totals: finish(t) };
}
/** Valor del inventario (al costo y a precio de venta). */
export function inventoryValue(products, tasa) {
  let cost = 0, sale = 0;
  for (const p of products) { const s = Math.max(0, num(p.stock)); cost += s * num(p.cost); sale += s * unitPrice(p, tasa).usd; }
  return { cost: r2(cost), sale: r2(sale) };
}
// ---------- 💰 capital y liquidación (todo el historial, no un período) ----------
/** Separa el capital de trabajo de la ganancia y dice cuánto se puede retirar sin
 *  descapitalizarse. Espejo de Cuentas de Ventas, adaptado a cómo cuenta Mi Bodega:
 *  - gananciaVendida = ganancia bruta del reporte (venta − costo de lo vendido)
 *    MENOS el costo del consumo/merma. Los gastos NO van restados aquí: en Bodega
 *    la «ganancia neta» del reporte/cierre ya es bruta − gastos − consumo, así que
 *    usar la neta y restar gastos otra vez sería doble conteo. Aquí los gastos se
 *    restan una sola vez (en disponible y en el cuadre).
 *  - gananciaCobrada = la de gananciaPorProducto (todo): ya resta el consumo una
 *    sola vez, lo fiado cuenta al abonar (lo más viejo primero) y lo de Cashea
 *    pendiente NO cuenta cobrado hasta marcarlo recibido.
 *  - efectivo que debería haber (caja + cuentas, todos los métodos) =
 *    capital neto + cobrado (ventas ya recibidas: total − fiado − Cashea pendiente,
 *    + abonos) − compras − gastos − retiros de ganancia − pagos de capital.
 *    Las compras de Bodega no guardan método: se asumen pagadas al recibirlas.
 *  - Cuadre: efectivo + inventario a costo + por cobrar (fiado + Cashea) =
 *    capital neto + ganancia vendida − gastos − retiros − pagos de capital.
 *    Cuadra exacto si el inventario salió de compras anotadas; el stock inicial
 *    puesto a mano sin compra, ajustes manuales de stock/costo o abonos de más
 *    salen como diferencia (no se inventa ningún ajuste).
 *  - Disponible = ganancia cobrada − gastos − retiros − pagos de capital (nunca
 *    negativo) y no puede pasar del efectivo que debería haber.
 *  - Capital prestado vs propio: aporte/retiro_capital llevan dueno
 *    ("prestado"|"propio"); sin dueno cuenta prestado. «Pagar capital con
 *    ganancia» (pago_capital): prestado −monto, propio +monto (total igual),
 *    disponible −monto y efectivo −monto. Ej: prestaron $22, gana $10 cobrados
 *    y los paga: prestado $12, propio $10, total $22, disponible $0. */
export function capitalSplit(movs = []) {
  let prestado = 0, propio = 0;
  for (const m of movs || []) {
    const a = num(m.amount);
    if (m.tipo === "aporte") { if (m.dueno === "propio") propio += a; else prestado += a; }
    else if (m.tipo === "retiro_capital") { if (m.dueno === "propio") propio -= a; else prestado -= a; }
    else if (m.tipo === "pago_capital") { prestado -= a; propio += a; }
  }
  return { prestado: r2(prestado), propio: r2(propio), neto: r2(prestado + propio) };
}
export function liquidacion({ products = [], customers = [], sales = [], abonos = [], purchases = [], gastos = [], consumos = [], capital = [] } = {}) {
  const R = report({ products, sales, gastos, consumos }, "todo");
  const gp = gananciaPorProducto({ sales, abonos, consumos }, "todo").totals;
  let aportado = 0, retiradoCapital = 0, retirosGanancia = 0, pagosCapital = 0;
  let aportadoPrestado = 0, aportadoPropio = 0, retiradoPrestado = 0, retiradoPropio = 0;
  for (const m of capital || []) {
    const a = num(m.amount), propio = m.dueno === "propio";
    if (m.tipo === "aporte") { aportado += a; if (propio) aportadoPropio += a; else aportadoPrestado += a; }
    else if (m.tipo === "retiro_capital") { retiradoCapital += a; if (propio) retiradoPropio += a; else retiradoPrestado += a; }
    else if (m.tipo === "retiro_ganancia") retirosGanancia += a;
    else if (m.tipo === "pago_capital") pagosCapital += a;
  }
  const capitalPrestado = aportadoPrestado - retiradoPrestado - pagosCapital;
  const capitalPropio = aportadoPropio - retiradoPropio + pagosCapital;
  const capitalNeto = capitalPrestado + capitalPropio;
  const compras = (purchases || []).reduce((a, c) => a + (c.totalUsd != null ? num(c.totalUsd) : (c.items || []).reduce((x, i) => x + num(i.qty) * num(i.cost), 0)), 0);
  const cobradoVentas = (sales || []).reduce((a, s) => a + Math.max(0, num(s.totalUsd) - Math.max(0, num(s.fiadoUsd)) - casheaPendiente(s)), 0);
  const abonosTotal = (abonos || []).reduce((a, x) => a + num(x.usd), 0);
  const cobradoTotal = cobradoVentas + abonosTotal;
  const inventario = inventoryValue(products, 0).cost;
  const porCobrarFiado = Object.values(debts(customers, sales, abonos)).reduce((a, d) => a + Math.max(0, d.balance), 0);
  const porCobrarCashea = (sales || []).reduce((a, s) => a + casheaPendiente(s), 0);
  const porCobrar = porCobrarFiado + porCobrarCashea;
  const gananciaVendida = R.gananciaBruta - R.consumoUsd;
  const efectivo = capitalNeto + cobradoTotal - compras - R.gastosUsd - retirosGanancia - pagosCapital;
  const total = efectivo + inventario + porCobrar;
  const deberia = capitalNeto + gananciaVendida - R.gastosUsd - retirosGanancia - pagosCapital;
  const disponible = Math.max(0, gp.gananciaCobrada - R.gastosUsd - retirosGanancia - pagosCapital);
  const disponibleEfectivo = Math.min(disponible, Math.max(0, efectivo));
  return { aportado: r2(aportado), retiradoCapital: r2(retiradoCapital), capitalNeto: r2(capitalNeto),
    retirosGanancia: r2(retirosGanancia), pagosCapital: r2(pagosCapital),
    aportadoPrestado: r2(aportadoPrestado), aportadoPropio: r2(aportadoPropio),
    retiradoPrestado: r2(retiradoPrestado), retiradoPropio: r2(retiradoPropio),
    capitalPrestado: r2(capitalPrestado), capitalPropio: r2(capitalPropio),
    inventario: r2(inventario), porCobrar: r2(porCobrar), porCobrarFiado: r2(porCobrarFiado), porCobrarCashea: r2(porCobrarCashea),
    efectivo: r2(efectivo), total: r2(total), deberia: r2(deberia),
    diferencia: r2(total - deberia), cuadra: Math.abs(total - deberia) <= 0.01,
    vendido: R.ventaUsd, compras: r2(compras), cobradoTotal: r2(cobradoTotal), cobradoVentas: r2(cobradoVentas), abonosTotal: r2(abonosTotal),
    gananciaVendida: r2(gananciaVendida), gananciaCobrada: gp.gananciaCobrada, gananciaNeta: R.gananciaNeta,
    consumos: R.consumoUsd, gastos: R.gastosUsd, disponible: r2(disponible), disponibleEfectivo: r2(disponibleEfectivo),
    faltaEfectivo: r2(disponible - disponibleEfectivo) };
}
export function searchProducts(products, q) {
  const t = String(q || "").trim().toLowerCase();
  const vis = products.filter((p) => !p.oculto);
  if (!t) return vis;
  return vis.filter((p) => (p.name || "").toLowerCase().includes(t) || (p.category || "").toLowerCase().includes(t) || (p.barcode && String(p.barcode) === t));
}

// ---------- 📅 fecha prometida de pago («Me paga el…») ----------
const DIAS_C = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"], MESES_C = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const keyToUTC = (k) => { const [y, m, d] = k.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
/** Día que corresponde a cada botón rápido (hora de Venezuela). viernes: el que viene (hoy si es viernes); 15: el próximo 15 (hoy si es 15); fin: último día del mes. */
export function promesaQuick(kind, now = Date.now()) {
  const dt = keyToUTC(dayKey(now)), d = dt.getUTCDate();
  if (kind === "manana") dt.setUTCDate(d + 1);
  else if (kind === "viernes") dt.setUTCDate(d + ((5 - dt.getUTCDay() + 7) % 7));
  else if (kind === "15") { if (d > 15) dt.setUTCMonth(dt.getUTCMonth() + 1, 15); else dt.setUTCDate(15); }
  else if (kind === "fin") dt.setUTCMonth(dt.getUTCMonth() + 1, 0);
  return keyMs(dt.toISOString().slice(0, 10));
}
/** «vie 12 dic» */
export function diaCorto(ms) { const dt = keyToUTC(dayKey(ms)); return `${DIAS_C[dt.getUTCDay()]} ${dt.getUTCDate()} ${MESES_C[dt.getUTCMonth()]}`; }
/** «12 dic 2026» */
export function diaLargo(ms) { const dt = keyToUTC(dayKey(ms)); return `${dt.getUTCDate()} ${MESES_C[dt.getUTCMonth()]} ${dt.getUTCFullYear()}`; }
/** Clasifica la fecha prometida: atrasado (antes de hoy), hoy, proximo (1–7 días) o luego. */
export function promesaInfo(promesa, now = Date.now()) {
  const p = Number(promesa); if (!(p > 0)) return null;
  const diff = Math.round((keyToUTC(dayKey(p)) - keyToUTC(dayKey(now))) / 864e5);
  const cls = diff < 0 ? "atrasado" : diff === 0 ? "hoy" : diff <= 7 ? "proximo" : "luego";
  const label = diff < 0 ? `hace ${-diff} día${diff === -1 ? "" : "s"}` : diff === 0 ? "hoy" : diff === 1 ? "mañana" : diaCorto(p);
  return { diff, cls, label, dia: diaCorto(p) };
}
/** Quién debe y prometió pagar, separado en atrasados / hoy / próximos 7 días / más adelante. Sin deuda, la fecha no cuenta. */
export function cobrosList(debts, now = Date.now()) {
  const out = { atrasados: [], hoy: [], proximos: [], luego: [] };
  for (const d of Object.values(debts || {})) {
    if (!(Number(d.balance) > 0.004)) continue;
    const info = promesaInfo(d.promesa, now); if (!info) continue;
    const x = { ...d, info };
    ({ atrasado: out.atrasados, hoy: out.hoy, proximo: out.proximos, luego: out.luego })[info.cls].push(x);
  }
  const byDate = (a, b) => a.promesa - b.promesa || b.balance - a.balance;
  out.atrasados.sort(byDate); out.hoy.sort((a, b) => b.balance - a.balance); out.proximos.sort(byDate); out.luego.sort(byDate);
  return out;
}

// ---------- 🧾 estado de cuenta de un cliente ----------
/** movs: [{ at, t: "fiado" | "abono", usd, txt }]. debe = lo que debe de verdad (si el historial no lo explica todo, sale una fila «Saldo anterior»).
 *  Por defecto solo el ciclo actual: desde la última vez que quedó en cero. all = todo el historial. */
export function estadoCuenta(movs, { all = false, debe = null } = {}) {
  const list = (movs || []).filter((m) => Number(m.usd) > 0).sort((a, b) => (a.at || 0) - (b.at || 0));
  const sum = list.reduce((a, m) => a + (m.t === "fiado" ? Number(m.usd) : -Number(m.usd)), 0);
  const rows = []; let saldo = 0, start = 0;
  if (debe != null && Math.abs(Number(debe) - sum) > 0.004) { saldo = r2(Number(debe) - sum); rows.push({ at: list[0]?.at ?? null, t: "anterior", usd: saldo, txt: "Saldo anterior", saldo }); }
  for (const m of list) {
    saldo = r2(saldo + (m.t === "fiado" ? Number(m.usd) : -Number(m.usd)));
    rows.push({ ...m, usd: r2(m.usd), saldo });
    if (saldo <= 0.004) start = rows.length;
  }
  const alDia = saldo <= 0.004;
  const shown = all ? rows : rows.slice(start);
  let totalFiado = 0, totalAbonado = 0, anterior = 0;
  for (const r of shown) { if (r.t === "fiado") totalFiado += r.usd; else if (r.t === "abono") totalAbonado += r.usd; else anterior += r.usd; }
  return { rows: shown, totalFiado: r2(totalFiado), totalAbonado: r2(totalAbonado), anterior: r2(anterior), debe: r2(Math.max(0, saldo)), alDia, ciclo: !all && start > 0, desde: shown[0]?.at ?? null, total: rows.length };
}

// ---------- 🛒 lista de compras al proveedor ----------
/** Sugerencia de pedido: productos con stock ≤ mínimo (y, si se pide, los que se acaban en ≤7 días).
 *  Promedio diario = lo vendido en los últimos `dias` días ÷ días con datos (si la tienda es nueva, los días que haya).
 *  Cantidad = max(0, ⌈promedio × cobertura + mínimo − stock⌉); en kg se redondea hacia arriba a 0,5. */
export function sugerirCompra(products = [], sales = [], { cobertura = 7, dias = 14, incluirPronto = false, now = Date.now(), desde = null } = {}) {
  const today = keyMs(dayKey(now)), start = today - (dias - 1) * 864e5;
  const rec = sales.filter((s) => num(s.at) >= start && num(s.at) <= now);
  const first = Math.max(start, desde != null ? keyMs(dayKey(desde)) : rec.reduce((a, s) => Math.min(a, num(s.at)), Infinity));
  const span = rec.length && Number.isFinite(first) ? Math.min(dias, Math.round((today - keyMs(dayKey(first))) / 864e5) + 1) : 0;
  const sold = {};
  for (const s of rec) for (const i of s.items || []) if (i.productId) sold[i.productId] = (sold[i.productId] || 0) + num(i.qty);
  const items = [];
  for (const p of products) {
    if (p.oculto) continue;
    const stock = num(p.stock), min = num(p.minStock), avg = span > 0 ? (sold[p.id] || 0) / span : 0;
    const quedan = avg > 0 ? Math.max(0, stock) / avg : Infinity;
    const bajo = min > 0 && stock <= min, pronto = avg > 0 && quedan <= 7;
    if (!(bajo || (incluirPronto && pronto))) continue;
    const raw = Math.max(0, avg * cobertura + min - stock);
    const qty = p.unit === "kg" ? Math.ceil(raw * 2 - 1e-9) / 2 : Math.ceil(raw - 1e-9);
    items.push({ id: p.id, name: p.name || "Producto", unit: p.unit || "unidad", category: (p.category || "").trim(), stock, min, avg: r4(avg), quedan: Number.isFinite(quedan) ? r2(quedan) : null, qty: Math.max(0, qty), cost: num(p.cost), bajo, pronto });
  }
  items.sort((a, b) => (b.bajo - a.bajo) || (a.name || "").localeCompare(b.name || ""));
  return { items, span };
}
const qtyTxt = (n) => (Number(n) || 0).toLocaleString("es-VE", { maximumFractionDigits: 3 });
/** Mensaje de WhatsApp para el proveedor. items: [{ name, unit, qty, cost }] (solo los marcados). */
export function pedidoMensaje({ negocio = "la bodega", items = [], costos = false, tasa = 0 }) {
  const m$ = (n) => "$" + r2(n).toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const lines = items.filter((i) => num(i.qty) > 0).map((i) => `• ${qtyTxt(i.qty)}${i.unit === "kg" ? " kg" : i.unit === "paquete" ? " paq." : ""} ${i.name}${costos && num(i.cost) > 0 ? ` — ${m$(i.qty * i.cost)}` : ""}`);
  let t = `Hola, para pedido de ${negocio}:\n${lines.join("\n")}`;
  if (costos) { const tot = items.reduce((a, i) => a + (num(i.qty) > 0 ? num(i.qty) * num(i.cost) : 0), 0); t += `\n\nTotal estimado: ${m$(tot)}${tasa > 0 ? ` (Bs ${(r2(tot) * tasa).toLocaleString("es-VE", { minimumFractionDigits: 2, maximumFractionDigits: 2 })})` : ""}`; }
  return t + "\n\n¡Gracias!";
}
