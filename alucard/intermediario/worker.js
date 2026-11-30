/* ALUCARD · intermediario entre el libro de tienda, la página interna y el catálogo público (Cloudflare Worker).
   Guarda la llave de GitHub como secreto y solo escribe dos cosas en el sitio: alucard/existencias.js y las imágenes
   alucard/assets/ilus/n<clave>.webp. Quien publica solo necesita la contraseña de la tienda.

   Secretos (Configuración › Variables y secretos): GITHUB_TOKEN (llave fina con «Contents: Read and write» solo en
   certeza-operativa) y CLAVE_TIENDA (la contraseña de la tienda, 10 caracteres o más, sin acentos).

   Rutas (todas piden el encabezado X-Clave con la contraseña, menos GET /):
     GET  /          → «activo» (para revisar que está prendido)
     GET  /estado    → lo publicado: {x, sha}
     POST /libro     → texto del libro (inventario completo o cambios). Responde texto para el libro; ?formato=json para la página.
                       ?forzar=1 publica aunque haya precios que cambian más del tope, existencias negativas o datos viejos.
     POST /pagina    → {x, sha} armado por la página interna
     POST /imagen    → {id: "n<clave>", b64} imagen de un producto nuevo (webp, jpeg o png) */

const REPO = "keyacuevaca-dot/certeza-operativa", RAMA = "main";
const RUTA_X = "alucard/existencias.js", RUTA_CAT = "alucard/index.html", RUTA_IMG = "alucard/assets/ilus/";
const API = "https://api.github.com/repos/" + REPO;
const ORIGEN = "https://keyacuevaca-dot.github.io";
const TOPE = 0.30;                  // un precio que cambia más de 30 % contra lo publicado pide confirmar
const RX_F = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/;
const MES = ["ene", "feb", "mar", "abr", "may", "jun", "jul", "ago", "sep", "oct", "nov", "dic"];
const MAX_TEXTO = 2000000, MAX_IMG = 2500000;

/* ---------- utilidades ---------- */
const norm = s => String(s == null ? "" : s).toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
const limpia = (s, m) => String(s == null ? "" : s).replace(/\s+/g, " ").trim().slice(0, m);
const okN = x => typeof x === "number" && isFinite(x) && x >= 0;
const igE = (a, b) => Math.abs((a || 0) - (b || 0)) < 0.00005;
const igP = (a, b) => Math.abs((a || 0) - (b || 0)) < 0.0051;     // menos de un centavo es el mismo precio
const red = (x, d) => { const k = Math.pow(10, d); return Math.round(x * k) / k; };
const plural = (n, uno, varios) => n + " " + (n === 1 ? uno : varios);
const fP = x => x > 0 ? "$" + (Number.isInteger(x) ? String(x) : x.toFixed(2)).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : "sin precio";
const fN = x => Number.isInteger(x) ? String(x) : String(red(x, 4));
const fF = c => { const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}:\d{2})$/.exec(c || ""); return m ? (+m[3]) + "-" + MES[+m[2] - 1] + " " + m[4] : "sin fecha"; };

function ahoraTepic(ms) {   // Tepic: UTC-7 todo el año (sin horario de verano desde 2022). Sin Intl: es caro en el primer uso.
  const d = new Date((ms == null ? Date.now() : ms) - 7 * 3600e3), z = n => (n < 10 ? "0" : "") + n;
  return d.getUTCFullYear() + "-" + z(d.getUTCMonth() + 1) + "-" + z(d.getUTCDate()) + " " + z(d.getUTCHours()) + ":" + z(d.getUTCMinutes());
}
function b64DeTexto(s) { const b = new TextEncoder().encode(s); let x = ""; for (let i = 0; i < b.length; i += 0x8000) x += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000)); return btoa(x); }
function textoDeB64(s) { const x = atob(String(s).replace(/\s/g, "")), b = new Uint8Array(x.length); for (let i = 0; i < x.length; i++) b[i] = x.charCodeAt(i); return new TextDecoder().decode(b); }

/* ---------- lo que manda el libro ----------
   Lo normal es JSON compacto (lo arman el libro y la página interna):
     {v: 1, tipo: "inventario" | "cambios", dato: "AAAA-MM-DD hh:mm" (último movimiento del libro), archivo,
      r: [[clave, existencia, precio, baja (0/1), producto, familia, grupo, color, unidad], …]}
   También entiende el texto con tabuladores de COPIAR INVENTARIO o COPIAR CAMBIOS. Cada renglón queda como
   [c, e, t, baja, n, fa, g, k, u]; e y t en null cuando no vienen. Todo se lee en un solo recorrido: el plan gratis de
   Cloudflare da 10 ms de cálculo por llamada. */
function leeNum(s) {
  if (s == null || s === "") return null; const r = +s; if (r === r && r !== Infinity && r !== -Infinity && /\d/.test(s) && !/[xe]/i.test(s)) return r;   // lo común: 190, 3.5, -2
  s = String(s).replace(/[$\s]/g, ""); if (s === "") return null;
  if (s.includes(",") && s.includes(".")) s = s.replace(/,/g, ""); else if (/^-?\d{1,3}(,\d{3})+$/.test(s)) s = s.replace(/,/g, ""); else s = s.replace(",", ".");
  if (!/^-?(\d+(\.\d*)?|\.\d+)$/.test(s)) return null; const n = Number(s); return isFinite(n) ? n : null;
}
const numO = x => typeof x === "number" && isFinite(x) ? x : null;
const txtO = x => typeof x === "string" ? x : "";
export function deJSON(o) {
  if (!o || typeof o !== "object" || !Array.isArray(o.r)) return null;
  const filas = []; let dudosas = 0;
  for (let i = 0; i < o.r.length; i++) {
    const x = o.r[i];
    if (!Array.isArray(x) || !Number.isInteger(x[0]) || x[0] <= 0) { dudosas++; continue; }
    filas.push([x[0], numO(x[1]), numO(x[2]), x[3] ? 1 : 0, txtO(x[4]), txtO(x[5]), txtO(x[6]), txtO(x[7]), txtO(x[8])]);
  }
  const dato = typeof o.dato === "string" && RX_F.test(o.dato) ? o.dato : "";
  return {tipo: o.tipo === "cambios" ? "cambios" : o.tipo === "inventario" ? "inventario" : "lista", filas, dudosas, meta: {dato, archivo: limpia(o.archivo, 160)}};
}
export function parte(txt) {
  const meta = {}, L = [];
  const lineas = String(txt || "").replace(/^\uFEFF/, "").replace(/\r/g, "").split("\n");
  for (const l of lineas) {
    if (l.charCodeAt(0) === 35) { const m = /^#\s*([a-z]+)\s*=\s*(.*)$/i.exec(l.trim()); if (m) { meta[m[1].toLowerCase()] = m[2].trim(); continue; } }
    if (l.trim() !== "") L.push(l);
  }
  if (meta.dato && !RX_F.test(meta.dato)) meta.dato = "";
  const filas = []; let tipo = "lista", dudosas = 0;
  if (!L.length) return {tipo, filas, dudosas, meta};
  const conTab = L.filter(l => l.includes("\t")).length >= Math.max(1, L.length * 0.6);
  if (conTab) {
    let ix, ini = 0;
    const H = L[0].split("\t").map(norm), bus = (...ns) => H.findIndex(h => ns.includes(h));
    if (H.includes("clave")) {
      ix = {c: bus("clave"), n: bus("producto"), e: bus("existencia", "existencia hoy", "existencias"), t: bus("precio", "precio de tienda", "precio tienda"),
            q: bus("que cambio"), fa: bus("familia"), g: bus("grupo"), k: bus("color"), u: bus("unidad"), s: bus("estado", "activo")};
      tipo = H.includes("que cambio") || H[0] === "cambio" ? "cambios" : (H.includes("actualizado") || H.includes("familia") ? "inventario" : "lista");
      ini = 1;
    } else if (RX_F.test(L[0].split("\t")[0].trim())) { ix = {c: 1, n: 2, q: 3, e: 4, t: 5}; tipo = "cambios"; }
    else if (L[0].split("\t").length >= 9) { ix = {c: 0, n: 1, fa: 2, g: 3, k: 4, u: 5, e: 6, t: 7}; tipo = "inventario"; }
    else { ix = {c: 0, e: 1, t: 2}; }
    const col = k => ix[k] === undefined ? -1 : ix[k];
    const C = col("c"), N = col("n"), E = col("e"), T = col("t"), Q = col("q"), FA = col("fa"), G = col("g"), K = col("k"), U = col("u"), S = col("s");
    for (let i = ini; i < L.length; i++) {
      const r = L[i].split("\t"), v = j => j >= 0 && j < r.length ? r[j].trim() : "", c = leeNum(v(C));
      if (c === null || !Number.isInteger(c) || c <= 0) { dudosas++; continue; }
      const est = v(S).toLowerCase(), q = v(Q).toLowerCase(), baja = (q !== "" && /\bbaja\b/.test(q)) || est === "baja" || est === "no" || est === "inactivo" ? 1 : 0;
      filas.push([c, leeNum(v(E)), leeNum(v(T)), baja, v(N), v(FA), v(G), v(K), v(U)]);
    }
  } else {
    // sin tabuladores (algunos chats los cambian por espacios): clave al inicio y los dos últimos números son existencia y precio
    for (const l of L) {
      let s = l.trim(), m;
      if (/^(cambio|clave)\b/i.test(s)) { tipo = /^cambio/i.test(s) ? "cambios" : "inventario"; continue; }
      if ((m = /^(\d{4}-\d{2}-\d{2} \d{2}:\d{2})\s+(.*)$/.exec(s))) { s = m[2]; if (tipo === "lista") tipo = "cambios"; }
      else if ((m = /^(.*?)\s+(\d{4}-\d{2}-\d{2} \d{2}:\d{2})$/.exec(s))) { s = m[1]; if (tipo === "lista") tipo = "inventario"; }
      const tk = s.split(/\s+/), c = leeNum(tk[0]);
      if (c === null || !Number.isInteger(c) || c <= 0) { dudosas++; continue; }
      const cola = []; for (let i = tk.length - 1; i > 0 && cola.length < 2; i--) { const x = leeNum(tk[i]); if (x === null) break; cola.unshift(x); }
      const baja = /\bbaja\b/.test(norm(s)) ? 1 : 0;
      if (cola.length === 2) filas.push([c, cola[0], cola[1], baja, tk.slice(1, tk.length - 2).join(" "), "", "", "", ""]);
      else if (cola.length === 1 && tk.length === 2) filas.push([c, cola[0], null, baja, "", "", "", "", ""]);
      else dudosas++;
    }
  }
  return {tipo, filas, dudosas, meta};
}
export function leeEntrada(cuerpo) {   // JSON compacto o texto del libro
  const t = String(cuerpo || "").replace(/^\uFEFF/, "");
  if (/^\s*\{/.test(t)) { let o; try { o = JSON.parse(t); } catch (e) { return null; } return deJSON(o); }
  return parte(t);
}

/* ---------- archivo publicado ---------- */
export function leeArchivo(txt) {
  const m = /window\.ALUCARD_EXIST\s*=\s*(\{[\s\S]*\})\s*;?\s*$/.exec(String(txt).trim()); if (!m) throw new Error("existencias.js no tiene el formato esperado");
  const X = JSON.parse(m[1]);
  return {corte: typeof X.corte === "string" ? X.corte : "", p: X.p && typeof X.p === "object" && !Array.isArray(X.p) ? X.p : {},
          n: Array.isArray(X.n) ? X.n.filter(o => o && typeof o === "object" && Number.isInteger(o.c) && o.c > 0) : [],
          ig: Array.isArray(X.ig) ? X.ig.filter(c => Number.isInteger(c) && c > 0) : [],
          pl: Array.isArray(X.pl) ? X.pl.filter(o => o && typeof o === "object" && Number.isInteger(o.c) && o.c > 0) : [],
          fa: typeof X.fa === "string" && RX_F.test(X.fa) ? X.fa : ""};
}
export function haceArchivo(X) {
  const o = {v: 2, corte: X.corte, p: X.p}; if (X.n && X.n.length) o.n = X.n; if (X.ig && X.ig.length) o.ig = X.ig;
  if (X.pl && X.pl.length) o.pl = X.pl; if (X.fa) o.fa = X.fa;
  return "/* ALUCARD · existencias y precios del día. Lo escribe la página interna (alucard/interno/) o el libro de tienda por el intermediario. No se edita a mano. */\n" +
         "window.ALUCARD_EXIST=" + JSON.stringify(o) + ";\n";
}

/* ---------- catálogo incrustado en la página pública ---------- */
/* emb: clave → [existencia, precio de tienda, oferta, etiqueta de liquidación]. Los nombres solo se arman si hacen falta. */
export function leeCatalogo(h) {
  const a = '<script type="application/json" id="data">', i = h.indexOf(a); if (i < 0) throw new Error("el catálogo público no trae sus datos");
  const j = h.indexOf("</script>", i + a.length), F = JSON.parse(h.slice(i + a.length, j)), b = /const BASE_CORTE = "([^"]+)"/.exec(h);
  const emb = new Map();
  for (const f of F) for (const t of f.t) for (const v of t.v) { const cl = v[5] || ""; emb.set(v[1], [v[3] || 0, cl ? (v[4] || 0) : (v[2] || 0), cl ? (v[2] || 0) : 0, cl]); }
  let nom = null;
  const nombre = c => { if (!nom) { nom = new Map(); for (const f of F) for (const t of f.t) for (const v of t.v) nom.set(v[1], t.n + (v[0] && v[0] !== "Único" ? " · " + v[0] : "")); } return nom.get(c) || ""; };
  return {emb, nombre, baseCorte: b ? b[1] : "", acepta: h.includes("const NIMG = ")};
}

/* ---------- lo que manda el libro, sobre lo publicado ---------- */
/* Misma regla que la página interna: lo que se publica son diferencias contra el catálogo incrustado; las ofertas, los
   productos agregados y las claves ocultas se conservan. Una baja deja la existencia en 0. Las claves del libro que no están
   en el catálogo quedan como pendientes («pl») para que la página interna las muestre con su foto y familia. */
export function aplicaLibro(L, X0, cat, opc) {
  opc = opc || {};
  if (!L) return {estado: "ERROR", mensaje: "Lo que llegó no se pudo leer. Vuelva a oprimir el botón."};
  if (!L.filas.length) return {estado: "ERROR", mensaje: "No llegó ningún producto con clave. Revise que el libro mande el inventario."};
  const emb = cat.emb, baseCorte = cat.baseCorte, usa = RX_F.test(X0.corte) && X0.corte >= baseCorte, P0 = usa ? X0.p : {};
  const nMap = new Map(); if (usa) for (const o of X0.n) if (!emb.has(o.c)) nMap.set(o.c, o);
  const igSet = new Set(X0.ig);
  // lo vigente (lo que hoy muestra la página) de una clave: [e, t, o]
  const vig = c => { const o0 = nMap.get(c); if (o0) return [okN(o0.e) ? o0.e : 0, okN(o0.t) ? o0.t : 0, 0];
    const b = emb.get(c), q = P0[c]; let e = b[0], t = b[1], o = b[2];
    if (q) { if (okN(q.e)) e = q.e; if (okN(q.t)) t = q.t; if (okN(q.o)) o = q.o; }
    return [e, t, b[3] ? o : 0]; };
  const nombre = (c, n) => limpia(n, 80) || (emb.has(c) ? cat.nombre(c) : nMap.has(c) ? limpia(nMap.get(c).n, 80) : "");
  const cambia = new Map(), pend = new Map(), revisar = [], negativos = []; let nBaja = 0, nIg = 0;
  for (const r of L.filas) {
    const c = r[0];
    if (!emb.has(c) && !nMap.has(c)) {
      if (igSet.has(c)) { nIg++; continue; }
      if (!r[3] && (limpia(r[4], 90) || limpia(r[6], 90))) pend.set(c, {c, n: limpia(r[4], 90), fa: limpia(r[5], 40), g: limpia(r[6], 90), k: limpia(r[7], 30), u: limpia(r[8], 12),
        e: r[1] !== null ? red(Math.max(0, r[1]), 4) : 0, t: r[2] !== null && r[2] >= 0 ? red(r[2], 2) : 0});
      continue;
    }
    const v = vig(c); let e, t;
    if (r[3]) { e = 0; if (v[0] > 0) nBaja++; }
    else if (r[1] !== null) { e = r[1] < 0 ? 0 : r[1]; if (r[1] < 0) negativos.push({c, n: nombre(c, r[4]), e: r[1]}); }
    if (r[2] !== null && r[2] >= 0) {
      t = r[2];
      if (!igP(t, v[1]) && v[1] > 0 && (t === 0 || Math.abs(t / v[1] - 1) > TOPE)) revisar.push({c, n: nombre(c, r[4]), antes: v[1], ahora: t, pct: t === 0 ? -100 : Math.round((t / v[1] - 1) * 100)});
    }
    cambia.set(c, [e, t]);
  }
  // estado final, como armaX de la página interna
  const p = {}, n = []; let nE = 0, nT = 0;
  for (const [c, b] of emb) {
    const q = cambia.get(c), v = q || P0[c] ? vig(c) : [b[0], b[1], b[2]];
    const e = q && q[0] !== undefined ? q[0] : v[0], t = q && q[1] !== undefined ? q[1] : v[1], o = v[2];
    if (q) { if (!igE(e, v[0])) nE++; if (!igP(t, v[1])) nT++; }
    let d = null;
    if (!igE(e, b[0])) (d = d || {}).e = red(e, 4); if (!igP(t, b[1])) (d = d || {}).t = red(t, 2); if (b[3] && !igP(o, b[2])) (d = d || {}).o = red(o, 2);
    if (d) p[c] = d;
  }
  for (const [c, o0] of nMap) { const q = cambia.get(c), x = Object.assign({}, o0), v = vig(c);
    x.e = red(q && q[0] !== undefined ? q[0] : v[0], 4); x.t = red(q && q[1] !== undefined ? q[1] : v[1], 2);
    if (!igE(x.e, v[0])) nE++; if (!igP(x.t, v[1])) nT++; n.push(x); }
  const dentro = new Set(n.map(o => o.c)), ig = X0.ig.filter(c => !dentro.has(c) && !emb.has(c));
  // pendientes: con el inventario completo se rehace la lista; con cambios sueltos se suma a la anterior
  const pl0 = L.tipo === "inventario" ? [] : (X0.pl || []).filter(o => !pend.has(o.c));
  const pl = pl0.concat([...pend.values()]).filter(o => !emb.has(o.c) && !dentro.has(o.c) && !igSet.has(o.c)).sort((a, b) => a.c - b.c);
  const plAntes = new Set((X0.pl || []).map(o => o.c)), plNuevos = pl.filter(o => !plAntes.has(o.c)).length;
  let corte = opc.ahora || ahoraTepic(); if (usa && X0.corte > corte) corte = X0.corte; if (baseCorte > corte) corte = baseCorte;
  const dato = L.meta.dato || "";
  const X1 = {corte, p, n, ig, pl, fa: dato && dato > (X0.fa || "") ? dato : (X0.fa || dato)};
  const resumen = {tipo: L.tipo, filas: L.filas.length, dudosas: L.dudosas, nE, nT, nBaja, nNeg: negativos.length, nPend: pl.length, nPendNuevos: plNuevos, nIg};
  // lo que pide confirmar antes de publicar
  const viejo = dato && X0.fa && dato < X0.fa ? {dato, fa: X0.fa} : null;
  if (!opc.forzar && (revisar.length || negativos.length || viejo)) {
    const ls = [];
    if (viejo) ls.push("El libro trae movimientos hasta el " + fF(viejo.dato) + ", pero la página ya tiene datos del libro hasta el " + fF(viejo.fa) + ". ¿Abrió una copia vieja del libro?");
    revisar.slice(0, 25).forEach(x => ls.push("Clave " + x.c + (x.n ? " · " + x.n : "") + ": precio " + fP(x.antes) + " → " + fP(x.ahora) + " (" + (x.pct > 0 ? "+" : "") + x.pct + " %)"));
    if (revisar.length > 25) ls.push("… y " + (revisar.length - 25) + " precios más.");
    negativos.slice(0, 10).forEach(x => ls.push("Clave " + x.c + (x.n ? " · " + x.n : "") + ": existencia " + fN(x.e) + " en el libro; se publicaría 0."));
    if (negativos.length > 10) ls.push("… y " + (negativos.length - 10) + " existencias negativas más.");
    return {estado: viejo ? "VIEJO" : "REVISAR", X1, resumen, revisar, negativos, viejo,
            mensaje: "Antes de publicar, revise:\n" + ls.join("\n") + "\n\nSi está bien, publique de todas formas."};
  }
  return {estado: "PUBLICAR", X1, resumen, revisar, negativos, viejo};
}

export function resumenTexto(R, corte) {
  const s = R.resumen, ls = [];
  ls.push(s.nE || s.nT ? "Cambiaron " + plural(s.nE, "existencia", "existencias") + " y " + plural(s.nT, "precio", "precios") + "." : "Sin cambios de existencias ni precios.");
  if (s.nBaja) ls.push(plural(s.nBaja, "producto dado de baja quedó", "productos dados de baja quedaron") + " sin existencia.");
  if (s.nNeg) ls.push(plural(s.nNeg, "existencia negativa se publicó", "existencias negativas se publicaron") + " como 0.");
  if (s.nPend) ls.push(plural(s.nPend, "producto del libro no está", "productos del libro no están") + " en la página" + (s.nPendNuevos ? " (" + s.nPendNuevos + " nuevos)" : "") + ": se agregan con su foto en la página interna, paso 3.");
  if (s.dudosas) ls.push(plural(s.dudosas, "renglón no se leyó", "renglones no se leyeron") + " (sin clave).");
  ls.push("Existencias al " + fF(corte) + ". La página lo muestra en 1 a 2 minutos.");
  return ls.join("\n");
}

/* ---------- lo que manda la página interna ---------- */
export function validaX(x, X0) {
  if (!x || typeof x !== "object") throw new Error("No llegó el archivo a publicar.");
  if (typeof x.corte !== "string" || !RX_F.test(x.corte)) throw new Error("La fecha del corte no es válida.");
  if (!x.p || typeof x.p !== "object" || Array.isArray(x.p)) throw new Error("Faltan las existencias y precios.");
  const p = {}; Object.keys(x.p).forEach(k => { const c = Number(k), o = x.p[k]; if (!Number.isInteger(c) || c <= 0 || !o || typeof o !== "object") return;
    const d = {}; ["e", "t", "o"].forEach(j => { if (okN(o[j])) d[j] = red(o[j], j === "e" ? 4 : 2); }); if (Object.keys(d).length) p[c] = d; });
  const n = (Array.isArray(x.n) ? x.n : []).filter(o => o && typeof o === "object" && Number.isInteger(o.c) && o.c > 0 && limpia(o.n, 90) && typeof o.f === "string").map(o => {
    const y = {c: o.c, f: limpia(o.f, 40), n: limpia(o.n, 90), u: limpia(o.u, 12) || "Pieza", e: okN(o.e) ? red(o.e, 4) : 0, t: okN(o.t) ? red(o.t, 2) : 0};
    if (limpia(o.s, 40)) y.s = limpia(o.s, 40); if (limpia(o.k, 30)) y.k = limpia(o.k, 30); if (limpia(o.m, 30)) y.m = limpia(o.m, 30);
    if (typeof o.i === "string" && /^n\d{1,9}$/.test(o.i)) y.i = o.i; return y; });
  const ig = (Array.isArray(x.ig) ? x.ig : []).filter(c => Number.isInteger(c) && c > 0);
  const fuera = new Set(n.map(o => o.c).concat(ig));
  const pl = (Array.isArray(x.pl) ? x.pl : (X0.pl || [])).filter(o => o && typeof o === "object" && Number.isInteger(o.c) && o.c > 0 && !fuera.has(o.c))
    .map(o => ({c: o.c, n: limpia(o.n, 90), fa: limpia(o.fa, 40), g: limpia(o.g, 90), k: limpia(o.k, 30), u: limpia(o.u, 12), e: okN(o.e) ? red(o.e, 4) : 0, t: okN(o.t) ? red(o.t, 2) : 0}));
  return {corte: x.corte, p, n, ig, pl, fa: X0.fa || ""};
}

/* ---------- GitHub ---------- */
let CAT = null;   // catálogo leído por última vez: {etag, cat}
function gh(env, path, opt, acepta) {
  const h = {"Accept": acepta || "application/vnd.github+json", "Authorization": "Bearer " + env.GITHUB_TOKEN, "User-Agent": "alucard-publica", "X-GitHub-Api-Version": "2022-11-28"};
  if (opt && opt.body) h["Content-Type"] = "application/json"; if (opt && opt.etag) h["If-None-Match"] = opt.etag;
  return fetch(API + path, {method: (opt && opt.method) || "GET", headers: h, body: opt && opt.body});
}
class FallaGH extends Error { constructor(r, que) { super(que); this.status = r.status; } }
function errGH(r, que) {
  if (r.status === 401) return new FallaGH(r, "La llave de GitHub del intermediario no sirve o ya venció. Avise a Kevin.");
  if (r.status === 403 || r.status === 404) return new FallaGH(r, "La llave de GitHub del intermediario no tiene permiso de escritura en el sitio. Avise a Kevin.");
  if (r.status === 409 || r.status === 422) return new FallaGH(r, "El archivo cambió mientras se publicaba.");
  return new FallaGH(r, "GitHub respondió " + r.status + " al " + que + ". Intente de nuevo en un minuto.");
}
async function leeX(env) {
  const r = await gh(env, "/contents/" + RUTA_X + "?ref=" + RAMA);
  if (r.status === 404) return {X: {corte: "", p: {}, n: [], ig: [], pl: [], fa: ""}, sha: null};
  if (!r.ok) throw errGH(r, "leer lo publicado");
  const j = await r.json(); return {X: leeArchivo(textoDeB64(j.content)), sha: j.sha};
}
async function leeCat(env) {
  const r = await gh(env, "/contents/" + RUTA_CAT + "?ref=" + RAMA, {etag: CAT && CAT.etag}, "application/vnd.github.raw+json");
  if (r.status === 304 && CAT) return CAT.cat;
  if (!r.ok) throw errGH(r, "leer el catálogo");
  const cat = leeCatalogo(await r.text()); CAT = {etag: r.headers.get("ETag") || "", cat}; return cat;
}
async function escribeX(env, X, sha, mensaje) {
  const cuerpo = {message: mensaje, content: b64DeTexto(haceArchivo(X)), branch: RAMA}; if (sha) cuerpo.sha = sha;
  const r = await gh(env, "/contents/" + RUTA_X, {method: "PUT", body: JSON.stringify(cuerpo)});
  if (!r.ok) throw errGH(r, "publicar");
  const j = await r.json().catch(() => ({})); return {sha: j && j.content && j.content.sha, url: j && j.commit && j.commit.html_url};
}

/* ---------- respuestas ---------- */
function cors(req, env) {
  const o = req.headers.get("Origin") || "", ok = [ORIGEN].concat(String(env.ORIGENES || "").split(",").map(s => s.trim()).filter(Boolean));
  return ok.includes(o) ? {"Access-Control-Allow-Origin": o, "Vary": "Origin"} : {"Vary": "Origin"};
}
function json(req, env, status, obj) { return new Response(JSON.stringify(obj), {status, headers: Object.assign({"Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store"}, cors(req, env))}); }
function texto(req, env, status, s) { return new Response(s, {status, headers: Object.assign({"Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store"}, cors(req, env))}); }
function responde(req, env, status, estado, mensaje, extra) {
  const u = new URL(req.url);
  if (u.searchParams.get("formato") === "json" || u.pathname !== "/libro") return json(req, env, status, Object.assign({ok: status < 300, estado, mensaje}, extra || {}));
  return texto(req, env, status, estado + "\n" + mensaje);
}
const espera = ms => ms > 0 ? new Promise(r => setTimeout(r, ms)) : Promise.resolve();
async function huella(s) { return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(s)))); }
async function claveOk(dada, env) {
  const a = await huella(dada || ""), b = await huella(env.CLAVE_TIENDA); let d = 0; for (let i = 0; i < a.length; i++) d |= a[i] ^ b[i]; return d === 0 && !!dada;
}

/* ---------- rutas ---------- */
async function atiende(req, env) {
  const u = new URL(req.url), ruta = u.pathname.replace(/\/+$/, "") || "/";
  if (req.method === "OPTIONS") return new Response(null, {status: 204, headers: Object.assign({"Access-Control-Allow-Methods": "GET, POST, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-Clave", "Access-Control-Max-Age": "86400"}, cors(req, env))});
  if (ruta === "/" && req.method === "GET") return texto(req, env, 200, "ALUCARD · intermediario activo");
  if (!["/estado", "/libro", "/pagina", "/imagen"].includes(ruta)) return texto(req, env, 404, "No existe.");
  if (!env.CLAVE_TIENDA || String(env.CLAVE_TIENDA).length < 10) return responde(req, env, 500, "ERROR", "Falta poner la contraseña de la tienda en el intermediario (10 caracteres o más). Avise a Kevin.");
  if (!env.GITHUB_TOKEN) return responde(req, env, 500, "ERROR", "Falta poner la llave de GitHub en el intermediario. Avise a Kevin.");
  if (!(await claveOk(req.headers.get("X-Clave"), env))) { await espera(env.ESPERA_MS !== undefined ? +env.ESPERA_MS : 1000); return responde(req, env, 401, "CLAVE", "La contraseña no es correcta."); }
  if (ruta === "/estado") { if (req.method !== "GET") return responde(req, env, 405, "ERROR", "Use GET.");
    const {X, sha} = await leeX(env); return json(req, env, 200, {ok: true, estado: "OK", x: X, sha}); }
  if (req.method !== "POST") return responde(req, env, 405, "ERROR", "Use POST.");
  const largo = +(req.headers.get("Content-Length") || 0);
  if (largo > (ruta === "/imagen" ? MAX_IMG : MAX_TEXTO)) return responde(req, env, 413, "ERROR", "Lo que se mandó pesa demasiado.");
  if (ruta === "/libro") return libro(req, env, u);
  if (ruta === "/pagina") return pagina(req, env);
  return imagen(req, env);
}

async function libro(req, env, u) {
  const cuerpo = await req.text(); if (cuerpo.length > MAX_TEXTO) return responde(req, env, 413, "ERROR", "Lo que se mandó pesa demasiado.");
  const forzar = u.searchParams.get("forzar") === "1", entrada = leeEntrada(cuerpo);
  if (!entrada || !entrada.filas.length) return responde(req, env, 400, "ERROR", aplicaLibro(entrada, null, null).mensaje);
  const cat = await leeCat(env);
  for (let intento = 0; intento < 2; intento++) {
    const {X, sha} = await leeX(env), R = aplicaLibro(entrada, X, cat, {forzar});
    if (R.estado === "ERROR") return responde(req, env, 400, "ERROR", R.mensaje);
    if (R.estado !== "PUBLICAR") return responde(req, env, 409, R.estado, R.mensaje, {resumen: R.resumen, revisar: R.revisar, negativos: R.negativos, viejo: R.viejo});
    const s = R.resumen, que = [plural(s.nE, "existencia", "existencias"), plural(s.nT, "precio", "precios")].concat(s.nBaja ? [plural(s.nBaja, "baja", "bajas")] : [], s.nPendNuevos ? [plural(s.nPendNuevos, "nuevo por agregar", "nuevos por agregar")] : []);
    const archivo = limpia(entrada.meta.archivo, 160);
    const msg = "ALUCARD · existencias y precios desde el libro · corte " + R.X1.corte + " · " + que.join(", ") + (forzar ? " · confirmado" : "") +
                (archivo || R.X1.fa ? "\n\n" + [archivo ? "Libro: " + archivo : "", R.X1.fa ? "Último movimiento: " + R.X1.fa : ""].filter(Boolean).join("\n") : "");
    try { const w = await escribeX(env, R.X1, sha, msg);
      return responde(req, env, 200, "PUBLICADO", resumenTexto(R, R.X1.corte), {resumen: s, corte: R.X1.corte, commit: w.url || "", pendientes: R.X1.pl.length});
    } catch (e) { if (!(e instanceof FallaGH) || (e.status !== 409 && e.status !== 422) || intento) throw e; }
  }
}

async function pagina(req, env) {
  let b; try { b = await req.json(); } catch (e) { return json(req, env, 400, {ok: false, estado: "ERROR", mensaje: "No llegó un archivo válido."}); }
  const {X, sha} = await leeX(env);
  if (b && b.sha !== undefined && (b.sha || null) !== (sha || null)) return json(req, env, 409, {ok: false, estado: "CAMBIO", mensaje: "Lo publicado cambió desde que abrió la página (quizá se publicó desde el libro). Oprima Publicar otra vez."});
  let X1; try { X1 = validaX(b && b.x, X); } catch (e) { return json(req, env, 400, {ok: false, estado: "ERROR", mensaje: e.message}); }
  if (X.corte && X1.corte < X.corte) X1.corte = X.corte;
  const msg = limpia(b.mensaje, 300) || "ALUCARD · existencias y precios desde la página interna · corte " + X1.corte;
  const w = await escribeX(env, X1, sha, msg);
  return json(req, env, 200, {ok: true, estado: "PUBLICADO", mensaje: "Publicado.", corte: X1.corte, sha: w.sha || null, commit: w.url || "", x: X1});
}

async function imagen(req, env) {
  let b; try { b = await req.json(); } catch (e) { return json(req, env, 400, {ok: false, estado: "ERROR", mensaje: "No llegó una imagen válida."}); }
  const id = b && b.id, d = b && typeof b.b64 === "string" ? b.b64.replace(/\s/g, "") : "";
  if (typeof id !== "string" || !/^n\d{1,9}$/.test(id)) return json(req, env, 400, {ok: false, estado: "ERROR", mensaje: "Nombre de imagen no válido."});
  if (!d || d.length > MAX_IMG || !/^[A-Za-z0-9+/]+=*$/.test(d)) return json(req, env, 400, {ok: false, estado: "ERROR", mensaje: "La imagen no llegó completa."});
  const cab = atob(d.slice(0, 16)), es = (cab.slice(0, 4) === "RIFF" && cab.slice(8, 12) === "WEBP") || cab.slice(0, 3) === "\xFF\xD8\xFF" || cab.slice(0, 8) === "\x89PNG\r\n\x1A\n";
  if (!es) return json(req, env, 400, {ok: false, estado: "ERROR", mensaje: "El archivo no es una imagen webp, jpg o png."});
  const ruta = "/contents/" + RUTA_IMG + id + ".webp", r0 = await gh(env, ruta + "?ref=" + RAMA); let sha = null;
  if (r0.ok) sha = (await r0.json()).sha; else if (r0.status !== 404) throw errGH(r0, "revisar la imagen");
  const cuerpo = {message: "ALUCARD · imagen del producto nuevo " + id.slice(1), content: d, branch: RAMA}; if (sha) cuerpo.sha = sha;
  const r = await gh(env, ruta, {method: "PUT", body: JSON.stringify(cuerpo)}); if (!r.ok) throw errGH(r, "subir la imagen");
  return json(req, env, 200, {ok: true, estado: "PUBLICADO", mensaje: "Imagen subida.", id});
}

export default {
  async fetch(req, env) {
    try { return await atiende(req, env); }
    catch (e) { return responde(req, env, 502, "ERROR", e instanceof FallaGH ? e.message : "No se pudo completar: " + (e && e.message ? e.message : "error desconocido") + ". Intente de nuevo en un minuto."); }
  }
};
