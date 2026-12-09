// Compartir la app: enlace, QR (generado en el teléfono, sin internet), WhatsApp, copiar y guardar QR.
import qrcode from "./qr.js";

export const APPS = {
  p2p: {
    name: "Cuentas P2P",
    url: "https://dixonfrdez-dev.github.io/cuentas-p2p/",
    pitch: "lleva tus operaciones de Apolo Pay y Syklo, tus lotes, las ganancias en Bs y USDT y la brecha",
    emoji: "📊",
  },
  ventas: {
    name: "Cuentas de Ventas",
    url: "https://dixonfrdez-dev.github.io/cuentas-ventas/",
    pitch: "anota tus compras y ventas, lo que dejas fiado, quién te debe y cuánto, y tu ganancia en $ y Bs",
    emoji: "🛍️",
  },
  bodega: {
    name: "Mi Bodega",
    url: "https://dixonfrdez-dev.github.io/mi-bodega/",
    pitch: "vende rápido con la caja, lleva tu inventario, lo que fías y quién te debe, y haz el cierre de caja del día, todo en $ y Bs con la tasa BCV automática",
    emoji: "🏪",
  },
};

const priceStr = (p) => {
  const n = Number(p);
  if (!(n > 0)) return "";
  return "$" + (Number.isInteger(n) ? String(n) : n.toFixed(2).replace(".", ","));
};

/** Mensaje listo para mandar. price: número o null (si no hay precio configurado, no se menciona). */
export function shareMessage(key, price = null) {
  const a = APPS[key];
  const ps = priceStr(price);
  return `Te paso ${a.name} ${a.emoji}: ${a.pitch}. 7 días de prueba gratis${ps ? `, luego ${ps} al mes` : ""}. ` +
    `Entra aquí: ${a.url} — se instala en el teléfono desde el menú de Chrome (⋮) «Agregar a pantalla principal».`;
}

/** Matriz del QR: { n, dark(r,c) } */
export function qrMatrix(text) {
  const q = qrcode(0, "M");
  q.addData(text);
  q.make();
  const n = q.getModuleCount();
  return { n, dark: (r, c) => q.isDark(r, c) };
}

/** SVG del QR (negro sobre blanco para que siempre se pueda escanear). */
export function qrSvg(text, quiet = 4) {
  const { n, dark } = qrMatrix(text);
  const size = n + quiet * 2;
  let d = "";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (dark(r, c)) d += `M${c + quiet} ${r + quiet}h1v1h-1z`;
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="Código QR del enlace"><rect width="${size}" height="${size}" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

/** PNG del QR con el nombre de la app debajo. */
export function qrPngBlob(text, title = "", scale = 12, quiet = 4) {
  const { n, dark } = qrMatrix(text);
  const side = (n + quiet * 2) * scale;
  const extra = title ? Math.round(scale * 5) : 0;
  const cv = document.createElement("canvas");
  cv.width = side; cv.height = side + extra;
  const g = cv.getContext("2d");
  g.fillStyle = "#fff"; g.fillRect(0, 0, cv.width, cv.height);
  g.fillStyle = "#000";
  for (let r = 0; r < n; r++) for (let c = 0; c < n; c++) if (dark(r, c)) g.fillRect((c + quiet) * scale, (r + quiet) * scale, scale, scale);
  if (title) {
    g.font = `bold ${Math.round(scale * 2.4)}px system-ui, sans-serif`;
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(title, side / 2, side + extra / 2 - scale);
  }
  return new Promise((res) => cv.toBlob((b) => res(b), "image/png"));
}

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); return true; } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = t; ta.setAttribute("readonly", ""); ta.style.position = "fixed"; ta.style.opacity = "0";
    document.body.appendChild(ta); ta.select();
    const ok = document.execCommand("copy"); ta.remove(); return ok;
  } catch { return false; }
}
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

/** Abre la hoja de compartir usando el openSheet/toast de la app. */
export function openShare({ key, price = null, openSheet, toast }) {
  const a = APPS[key];
  const msg = shareMessage(key, price);
  openSheet("📤 Compartir la app", `<p class="note">Mándale este enlace a quien quieras. Cuando se registre, tú lo apruebas desde el panel 👑.</p>
    <div class="share-qr">${qrSvg(a.url)}</div>
    <div class="share-link">${esc(a.url)}</div>
    <div class="share-msg">${esc(msg)}</div>
    <button class="btn" id="sh-share">📤 Compartir</button>
    <a class="btn share-wa" id="sh-wa" href="https://wa.me/?text=${encodeURIComponent(msg)}" target="_blank" rel="noopener">💬 Mandar por WhatsApp</a>
    <div class="two"><button class="btn sec" id="sh-copy">🔗 Copiar enlace</button><button class="btn sec" id="sh-qr">⬇️ Guardar QR</button></div>`);
  const $ = (id) => document.getElementById(id);
  $("sh-copy").onclick = async () => toast((await copyText(a.url)) ? "¡Copiado! ✅" : "No se pudo copiar; mantén presionado el enlace.");
  $("sh-share").onclick = async () => {
    if (navigator.share) {
      try { await navigator.share({ title: a.name, text: msg }); return; }
      catch (e) { if (e && e.name === "AbortError") return; }
    }
    toast((await copyText(msg)) ? "Mensaje copiado ✅ pégalo donde quieras" : "No se pudo copiar el mensaje.");
  };
  $("sh-qr").onclick = async () => {
    try {
      const blob = await qrPngBlob(a.url, a.name);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url; link.download = `QR-${a.name.replace(/\s+/g, "-")}.png`;
      document.body.appendChild(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      toast("QR guardado ✅");
    } catch { toast("No se pudo guardar el QR."); }
  };
}
