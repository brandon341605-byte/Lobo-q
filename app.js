/* LOBO-Q v1.0 · Asistente local de análisis documental de calidad
   Uso personal exclusivo de Brando de Jesús Villalobos Villalobos.
   Todo el procesamiento ocurre en el dispositivo. El chat NO modifica la base de conocimiento. */
(() => {
"use strict";

/* ═════════════ Identidad, licencia e integridad ═════════════ */
const APP = { name: "LOBO-Q", ver: "1.2.3", fmt: 1 };
const OWNER = "Brando de Jesús Villalobos Villalobos";
const OWNER_SIG = "4b2c83e9fdbe9dfda2ca5f923fd8b04ea8f946a1da69709221c1e3cdbcece1cd";
const LIC = "LQ-BJVV-" + OWNER_SIG.slice(0, 8).toUpperCase();
const PBKDF2_ITER = 250000;
const MODELS = {
  "Qwen2.5-0.5B-Instruct-q4f32_1-MLC": "Qwen 2.5 · 0.5B estable (≈600 MB, recomendado en iPhone)",
  "Qwen2.5-1.5B-Instruct-q4f32_1-MLC": "Qwen 2.5 · 1.5B estable (≈1.6 GB, solo teléfonos con mucha memoria)",
  "Qwen2.5-1.5B-Instruct-q4f16_1-MLC": "Qwen 2.5 · 1.5B rápido (≈1 GB, mejor en Android/PC)",
  "Qwen2.5-0.5B-Instruct-q4f16_1-MLC": "Qwen 2.5 · 0.5B rápido (≈400 MB)"
};
const CDN = {
  pdf: "pdf.min.js",
  pdfWorker: "pdf.worker.min.js",
  jszip: "jszip.min.js",
  tess: "tesseract.min.js",
  tessWorker: "worker.min.js",
  tessCore: "./",
  tessLang: "./",
  webllm: "web-llm.js"
};
const absURL = p => new URL(p, location.href).href;

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const enc = new TextEncoder(), dec = new TextDecoder();

async function sha256hex(s) {
  const b = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, "0")).join("");
}
async function integrityOK() {
  try { return (await sha256hex(OWNER + "|LOBO-Q|2026")) === OWNER_SIG; } catch { return false; }
}

/* Marca de agua persistente */
function paintWatermark() {
  const txt = `${OWNER} · ${LIC} · USO PERSONAL`;
  const svg = `<svg xmlns='http://www.w3.org/2000/svg' width='340' height='200'><g transform='rotate(-24 170 100)'><text x='10' y='105' font-family='Arial' font-size='12' fill='#9fb4cc'>${txt}</text></g></svg>`;
  let wm = $("#wm");
  if (!wm) { wm = document.createElement("div"); wm.id = "wm"; wm.setAttribute("aria-hidden", "true"); document.body.prepend(wm); }
  wm.style.backgroundImage = `url("data:image/svg+xml;utf8,${encodeURIComponent(svg)}")`;
}
new MutationObserver(() => {
  const wm = $("#wm");
  if (!wm || getComputedStyle(wm).display === "none" || +getComputedStyle(wm).opacity < 0.03) {
    if (wm) wm.remove();
    paintWatermark();
  }
}).observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["style", "class"] });

/* ═════════════ IndexedDB ═════════════ */
const DB = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open("loboq", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("kv");
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction("kv", mode); const s = t.objectStore("kv"); const r = fn(s); t.oncomplete = () => res(r && r.result); t.onerror = () => rej(t.error); }); };
  return {
    get: k => tx("readonly", s => s.get(k)),
    set: (k, v) => tx("readwrite", s => s.put(v, k)),
    del: k => tx("readwrite", s => s.delete(k)),
    clear: () => tx("readwrite", s => s.clear())
  };
})();

/* ═════════════ Criptografía (PBKDF2 + AES-GCM) ═════════════ */
const b64 = u8 => { let s = ""; const a = new Uint8Array(u8); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function deriveKey(pin, salt, iter = PBKDF2_ITER) {
  const base = await crypto.subtle.importKey("raw", enc.encode(pin + "|" + OWNER_SIG), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function seal(key, obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: enc.encode(LIC) }, key, enc.encode(JSON.stringify(obj)));
  return { iv: b64(iv), ct: b64(ct) };
}
async function open_(key, box) {
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv), additionalData: enc.encode(LIC) }, key, unb64(box.ct));
  return JSON.parse(dec.decode(pt));
}

/* ═════════════ Estado ═════════════ */
const S = {
  key: null, meta: null,
  user: null,            // {items:[], settings:{}, lastBackup, created}
  index: null,
  session: { lastQuery: "", lastLang: "es", lastResults: [], lastAnswer: null, history: [], topic: null, suggest: [] },
  llm: null, llmLoading: false,
  lockTimer: null
};
const defaultUser = () => ({
  items: [], created: Date.now(), lastBackup: 0,
  settings: { lang: "auto", engine: "local", autolock: 5, style: "normal", suggest: true, model: Object.keys(MODELS)[0], baseOn: { "ISO 9001:2026": true, "ISO 19011:2018": true, "ISO 9004:2018": true, "ISO 9000:2015": true, "Práctica de auditoría": true, "Práctica documental": true, "Aplicación papelera": true } }
});
async function saveVault() {
  if (!S.key) return;
  await DB.set("vault", await seal(S.key, S.user));
}

/* ═════════════ Utilidades de texto ═════════════ */
const norm = s => (s || "").normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase();
const esc = s => (s || "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const fmtDate = t => t ? new Date(t).toLocaleString("es-MX", { dateStyle: "medium", timeStyle: "short" }) : "nunca";

const STOP = new Set(("a al algo algunas algunos ante antes como con contra cual cuales cuando de del desde donde dos e el ella ellas ellos en entre era es esa esas ese eso esos esta estas este esto estos fue ha hay la las le les lo los mas me mi mis mucho muy nada ni no nos o otra otras otro otros para pero poco por porque que quien se ser si sin sobre son su sus tambien te tiene tu un una uno unos y ya yo " +
  "dime explica explicame quiero saber puedes podrias favor hola necesito sobre cual cuales sea seria dame muestra muestrame acerca " +
  "the of and to in is are was were be been it its this that these those for on with as by at from or an a do does did can could would should will what which who whom how why when where about into than then them they their there here you your i me my we our please tell explain show give iso norma standard clausula clause apartado requiere require requires pide exige dice says debe deben debera deberan tener tienen puede pueden hacer hace cuenta contar must shall have has").split(/\s+/));
const PHRASES = [
  [/\bno ?conformidad(es)?\b|\bnon-?conformit(y|ies)\b/g, " noconformidad "],
  [/\bacci(o|ó)n(es)? correctivas?\b|\bcorrective actions?\b/g, " accioncorrectiva "],
  [/\bpartes? interesadas?\b|\binterested part(y|ies)\b|\bstakeholders?\b/g, " parteinteresada "],
  [/\brevision por la direccion\b|\bmanagement review\b/g, " revisiondireccion "],
  [/\balta direccion\b|\btop management\b/g, " altadireccion "],
  [/\bmejora continua\b|\bcontinual improvement\b|\bcontinuous improvement\b/g, " mejoracontinua "],
  [/\binformacion documentada\b|\bdocumented information\b/g, " infodocumentada "],
  [/\bauditorias? internas?\b|\binternal audits?\b/g, " auditoriainterna "],
  [/\b(producto|salidas?) no conformes?\b|\bnonconforming (outputs?|products?)\b/g, " noconforme "],
  [/\bcausa raiz\b|\broot cause\b/g, " causaraiz "],
  [/\blistas? de verificacion\b|\bcheck ?lists?\b/g, " checklist "],
  [/\breunion de apertura\b|\bopening meeting\b/g, " reunionapertura "],
  [/\breunion de cierre\b|\bclosing meeting\b/g, " reunioncierre "],
  [/\bexito sostenido\b|\bsustained success\b/g, " exitosostenido "],
  [/\bniveles? de madurez\b|\bmaturity( levels?)?\b/g, " madurez "],
  [/\bcambio climatico\b|\bclimate change\b/g, " climatico "],
  [/\bcultura de (la )?calidad\b|\bquality culture\b/g, " culturacalidad "],
  [/\bprograma de auditoria\b|\baudit programme?\b/g, " programaauditoria "],
  [/\bplan de auditoria\b|\baudit plan\b/g, " planauditoria "],
  [/\bauto-?evaluacion\b|\bself-?assessment\b/g, " autoevaluacion "],
  [/\boportunidad(es)? de mejora\b|\bopportunit(y|ies) for improvement\b/g, " oportunidadmejora "]
];
const WORDMAP = { audit: "auditoria", audits: "auditoria", auditing: "auditoria", risk: "riesgo", risks: "riesgo", opportunity: "oportunidad", opportunities: "oportunidad", supplier: "proveedor", suppliers: "proveedor", provider: "proveedor", providers: "proveedor", purchasing: "compras", customer: "cliente", customers: "cliente", client: "cliente", competence: "competencia", training: "capacitacion", calibration: "calibracion", traceability: "trazabilidad", release: "liberacion", policy: "politica", objective: "objetivo", objectives: "objetivo", scope: "alcance", context: "contexto", leadership: "liderazgo", awareness: "conciencia", communication: "comunicacion", infrastructure: "infraestructura", knowledge: "conocimiento", design: "diseno", development: "desarrollo", change: "cambio", changes: "cambio", evidence: "evidencia", finding: "hallazgo", findings: "hallazgo", principle: "principio", principles: "principio", report: "informe", program: "programa", programme: "programa", satisfaction: "satisfaccion", complaint: "queja", complaints: "queja", improvement: "mejora", performance: "desempeno", indicator: "indicador", indicators: "indicador", kpi: "indicador", kpis: "indicador", maintenance: "mantenimiento", process: "proceso", processes: "proceso", procedure: "procedimiento", requirement: "requisito", requirements: "requisito", innovation: "innovacion", learning: "aprendizaje", culture: "cultura", ethics: "etica", ethical: "etica", difference: "diferencia", differences: "diferencia", correction: "correccion", preventive: "preventiva", resources: "recursos", resource: "recursos", people: "personas", environment: "ambiente", measurement: "medicion", monitoring: "seguimiento", analysis: "analisis", evaluation: "evaluacion", identification: "identificacion", preservation: "preservacion", property: "propiedad", planning: "planificacion", quality: "calidad", auditor: "auditoria", auditors: "auditoria", auditoria: "auditoria", auditorias: "auditoria", auditar: "auditoria", tests: "ensayos", test: "ensayos", paper: "papel", mill: "planta", grade: "clasificacion", major: "mayor", minor: "menor", sampling: "muestreo", interview: "entrevista", remote: "remota", mission: "mision", vision: "vision", values: "valores", identity: "identidad", strategy: "estrategia", benchmarking: "benchmarking", records: "registros", record: "registros", document: "documento", documents: "documento", control: "control", nonconformity: "noconformidad" };
const PTOK = new Set(PHRASES.map(p => p[1].trim()));
const stem = w => (w.length > 6 && !PTOK.has(w)) ? w.slice(0, 6) : w;
function tokens(text, opts = {}) {
  let s = " " + norm(text) + " ";
  const clauses = [];
  s = s.replace(/\b\d{1,2}(?:\.\d{1,2}){1,3}\b/g, m => { clauses.push(m); return " "; });
  for (const [re, rep] of PHRASES) s = s.replace(re, rep);
  const out = [];
  for (let w of s.split(/[^a-z0-9ñ]+/)) {
    if (!w || w.length < 2 || STOP.has(w)) continue;
    if (/^\d+$/.test(w) && !/^(9001|9004|19011|9000|2015|2026|2018|14001|45001|17025|31000|50001|22000)$/.test(w)) { if (w.length <= 2) { if (opts.keepSmallNums) out.push(w); } continue; }
    w = WORDMAP[w] || w;
    out.push(stem(w));
  }
  for (const c of clauses) { out.push("§" + c); if (opts.expandClause) { const p = c.split("."); while (p.length > 1) { p.pop(); out.push("§" + p.join(".")); } } }
  return out;
}
const clausesIn = text => (norm(text).match(/\b\d{1,2}(?:\.\d{1,2}){1,3}\b/g) || []);

/* ═════════════ Detección de idioma (solo ES / EN) ═════════════ */
const LW = {
  es: "de la que el en y los se del las un por con una su para es al lo como mas pero sus le ya fue este ha porque esta son entre cuando muy sin sobre tambien hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese eso ante ellos esto antes algunos unos yo otro otras otra el tanto esa estos mucho nada cual poco ella estar estas algo como cual dime explica hola gracias puedes requisito norma clausula auditoria calidad necesito redacta haz dame cuales debe explicalo sencillo ejemplo evidencia pide audito planta papelera relaciona resumelo".split(" "),
  en: "the of and to in is you that it was for on are as with they at be this have from or one had by but not what all were we when your can said there an each which she do how their if will up other about out many then them these so some would make like into has more could people than been who its now did get come made may hello hi thanks please explain tell write audit quality requirement clause give list should does example simply evidence needed related apply".split(" "),
  pt: "nao voce uma sao isso muito obrigado entao seu sua pelo pela nos ola tudo bem fazer qual quais voces tambem".split(" "),
  fr: "le les est et une des pour pas vous je avec qui dans ce sur bonjour merci cest etre tres quoi comment pourquoi nous".split(" "),
  de: "der die das und ist nicht ich sie mit auf fur ein eine danke bitte wie was warum wir haben".split(" "),
  it: "il che non sono della gli per una grazie ciao questo anche molto perche come cosa".split(" ")
};
const LSETS = Object.fromEntries(Object.entries(LW).map(([k, v]) => [k, new Set(v)]));
function detectLang(text) {
  if (/[Ѐ-ӿ֐-׿؀-ۿऀ-ॿ぀-ヿ㐀-鿿가-힯฀-๿]/.test(text)) return "other";
  const raw = text.toLowerCase();
  const words = norm(text).split(/[^a-z]+/).filter(Boolean);
  const sc = { es: 0, en: 0, pt: 0, fr: 0, de: 0, it: 0 };
  for (const w of words) for (const k in sc) if (LSETS[k].has(w)) sc[k]++;
  if (/[ñ¿¡]/.test(raw)) sc.es += 2;
  if (/ción|ciones|ía\b/.test(raw)) sc.es += 1;
  if (/ção|ções|ão\b|õe/.test(raw)) sc.pt += 3;
  if (/[ßäöü]/.test(raw)) sc.de += 3;
  if (/\b(qu'|c'est|l'|d'|j')/.test(raw) || /[èêàç]/.test(raw)) sc.fr += 2;
  const top = Object.entries(sc).sort((a, b) => b[1] - a[1]);
  const best = top[0];
  if (best[1] === 0) return "unknown";
  if (!["es", "en"].includes(best[0]) && best[1] >= 2 && best[1] > sc.es && best[1] > sc.en) return "other";
  if (sc.es === 0 && sc.en === 0) return "unknown";
  return sc.es >= sc.en ? "es" : "en";
}
function replyLang(q) {
  const pref = S.user.settings.lang;
  const d = detectLang(q);
  if (d === "other") return "other";
  if (pref === "es" || pref === "en") return pref;
  if (d === "unknown") return S.session.lastLang || "es";
  return d;
}

/* ═════════════ Índice BM25 ═════════════ */
function allDocs() {
  const on = S.user.settings.baseOn || {};
  const base = (window.LOBO_KB || []).filter(e => on[e.n] !== false).map(e => ({ ...e, origin: "base" }));
  const mine = S.user.items.filter(i => i.active !== false).map(i => ({ ...i, origin: "user" }));
  return base.concat(mine);
}
function docTokens(d) {
  const t = [];
  const add = (txt, w = 1) => { const tk = tokens(txt || ""); for (let i = 0; i < w; i++) t.push(...tk); };
  add(d.t, 3); add(d.te, 2); add(d.k, 2); add(d.n, 1);
  if (d.c) { const p = String(d.c).split("."); for (let i = 0; i < 3; i++) t.push("§" + d.c); while (p.length > 1) { p.pop(); t.push("§" + p.join(".")); } }
  add(d.es); add(d.en); add(d.ev); add(d.q); add(d.qq, 3); add(d.qv, 2); add(d.a);
  return t;
}
function buildIndex() {
  const docs = allDocs();
  const df = new Map(); let total = 0;
  const rows = docs.map(d => {
    const tk = docTokens(d); total += tk.length;
    const tf = new Map(); for (const w of tk) tf.set(w, (tf.get(w) || 0) + 1);
    for (const w of tf.keys()) df.set(w, (df.get(w) || 0) + 1);
    return { d, tf, len: tk.length, tt: new Set(tokens((d.t || "") + " " + (d.te || "") + " " + (d.qq || ""))) };
  });
  S.index = { rows, df, N: rows.length, avg: total / Math.max(1, rows.length) };
  fixCache.clear();
}
function lev1(a, b) {
  if (a === b) return true;
  const la = a.length, lb = b.length;
  if (la === lb) { const d = []; for (let i = 0; i < la; i++) if (a[i] !== b[i]) { d.push(i); if (d.length > 2) return false; } return d.length === 1 || (d.length === 2 && d[1] === d[0] + 1 && a[d[0]] === b[d[1]] && a[d[1]] === b[d[0]]); }
  if (Math.abs(la - lb) !== 1) return false;
  const [x, y] = la < lb ? [a, b] : [b, a]; let i = 0, j = 0, skip = false;
  while (i < x.length && j < y.length) { if (x[i] === y[j]) { i++; j++; } else { if (skip) return false; skip = true; j++; } }
  return true;
}
const fixCache = new Map();
function fixTok(w, df) {
  if (df.has(w) || w.startsWith("§") || /^\d/.test(w) || w.length < 4) return w;
  if (fixCache.has(w)) return fixCache.get(w);
  let best = w, bestDf = 0;
  for (const [v, f] of df) { if (v[0] !== w[0] || Math.abs(v.length - w.length) > 1 || v.startsWith("§")) continue; if (f > bestDf && lev1(w, v)) { best = v; bestDf = f; } }
  fixCache.set(w, best); return best;
}
function qTokens(q) { if (!S.index) buildIndex(); return tokens(q).map(w => fixTok(w, S.index.df)); }
function search(query, k = 6) {
  if (!S.index) buildIndex();
  const { rows, df, N, avg } = S.index;
  const qt = tokens(query, { expandClause: false }).map(w => fixTok(w, df));
  const qset = [...new Set(qt)];
  const qClauses = clausesIn(query);
  const qn = norm(query);
  const k1 = 1.4, b = 0.75;
  const res = [];
  const idfOf = w => Math.log(1 + (N - (df.get(w) || 0) + 0.5) / ((df.get(w) || 0) + 0.5));
  const idfTot = qset.reduce((a, w) => a + (df.has(w) ? idfOf(w) : 0), 0) || 1;
  for (const r of rows) {
    let s = 0, idfHit = 0;
    for (const w of qset) {
      const f = r.tf.get(w); if (!f) continue;
      const idf = idfOf(w); idfHit += idf;
      s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * r.len / avg));
    }
    s *= 0.4 + 0.6 * (idfHit / idfTot);
    const d = r.d;
    const qw = qset.filter(w => !w.startsWith("§") && !/^\d+$/.test(w));
    if (s > 0 && qw.length) s += 3.5 * qw.filter(w => r.tt.has(w)).length / qw.length;
    for (const c of qClauses) {
      const own = (/19011/.test(qn) && /19011/.test(d.n)) || (/9004/.test(qn) && /9004/.test(d.n)) || (!/19011|9004/.test(qn) && /9001/.test(d.n));
      if (d.c === c) s += own ? 9 : 3; else if (d.c && (d.c.startsWith(c + ".") || c.startsWith(d.c + "."))) s += 3;
    }
    if (/19011/.test(qn) && /19011/.test(d.n)) s += 2.5;
    if (/9004/.test(qn) && /9004/.test(d.n)) s += 2.5;
    if (/9001|2026/.test(qn) && /9001/.test(d.n)) s += 1.2;
    if (/papel|papeler|bobina|paper|mill/.test(qn) && /papel/i.test(d.n)) s += 2;
    if (d.origin === "user" && s > 0) s *= 1.15;
    if (s > 0) res.push({ d, s });
  }
  res.sort((a, b) => b.s - a.s);
  return res.slice(0, k);
}

/* ═════════════ Markdown mínimo ═════════════ */
function md(src) {
  const lines = esc(src).split("\n");
  let html = "", inUl = false, inOl = false, tbl = null;
  const inline = s => s.replace(/\*\*(.+?)\*\*/g, "<b>$1</b>").replace(/`(.+?)`/g, "<code>$1</code>").replace(/(^|[\s(])_(.+?)_(?=[\s).,;:]|$)/g, "$1<i>$2</i>");
  const close = () => { if (inUl) { html += "</ul>"; inUl = false; } if (inOl) { html += "</ol>"; inOl = false; } if (tbl) { html += renderTbl(tbl); tbl = null; } };
  const renderTbl = t => { const [h, , ...body] = t; const cells = r => r.replace(/^\||\|$/g, "").split("|").map(c => inline(c.trim())); const hd = cells(h); return `<div class="tw"><table class="stk"><tr>${hd.map(c => `<th>${c}</th>`).join("")}</tr>${body.map(r => `<tr>${cells(r).map((c, k) => `<td data-l="${(hd[k] || "").replace(/<[^>]+>/g, "")}">${c}</td>`).join("")}</tr>`).join("")}</table></div>`; };
  for (const L of lines) {
    if (/^\s*\|.*\|\s*$/.test(L)) { if (!tbl) { close(); tbl = []; } tbl.push(L.trim()); continue; }
    if (tbl) { html += renderTbl(tbl); tbl = null; }
    let m;
    if ((m = L.match(/^###\s+(.*)/))) { close(); html += `<h3>${inline(m[1])}</h3>`; }
    else if ((m = L.match(/^####\s+(.*)/))) { close(); html += `<h4>${inline(m[1])}</h4>`; }
    else if ((m = L.match(/^\s*[-•]\s+(.*)/))) { if (inOl) { html += "</ol>"; inOl = false; } if (!inUl) { html += "<ul>"; inUl = true; } html += `<li>${inline(m[1])}</li>`; }
    else if ((m = L.match(/^\s*\d+[.)]\s+(.*)/))) { if (inUl) { html += "</ul>"; inUl = false; } if (!inOl) { html += "<ol>"; inOl = true; } html += `<li>${inline(m[1])}</li>`; }
    else if (!L.trim()) { close(); }
    else { close(); html += `<p>${inline(L)}</p>`; }
  }
  close();
  return html;
}

/* ═════════════ Motor conversacional local ═════════════ */
const L10N = {
  es: { ev: "Evidencia típica", q: "Pregunta de auditoría", rel: "Relacionado", src: "Fuentes", base: "base LOBO-Q", mine: "mi entrenamiento", none: "No encontré información sobre eso en mi base. Puedes enseñármelo en la pestaña **Entrenar** (nota, pregunta-respuesta o documento) y lo tendré disponible.", trained: "Respuesta entrenada" },
  en: { ev: "Typical evidence", q: "Audit question", rel: "Related", src: "Sources", base: "LOBO-Q base", mine: "my training", none: "I couldn't find that in my knowledge base. You can teach me in the **Train** tab (note, Q&A or document).", trained: "Trained answer" }
};
const ONLY_ES_EN = "Solo puedo conversar en **español** o **inglés**. / I can only chat in **Spanish** or **English**.";
const OPEN = { es: ["Claro.", "Va, te explico.", "Aquí lo tienes.", "Con gusto."], en: ["Sure.", "Here you go.", "Of course.", "Happy to explain."] };
const pick = a => a[Math.floor(Math.random() * a.length)];
const nwords = n => n.split(/\s+/).filter(Boolean).length;
function intentOf(q) {
  const n = norm(q).replace(/[¿?¡!.,;:]+/g, " ").replace(/\s+/g, " ").trim();
  if (/(como estas|como te va|que tal estas|como andas|how are you|how is it going|hows it going)/.test(n)) return "howareyou";
  if (/^(hola|buen(os|as)( dias| tardes| noches)?|buenas|que tal|hi|hello|hey|good (morning|afternoon|evening))$/.test(n) || (/^(hola|hi|hello|hey|buenas)\b/.test(n) && nwords(n) <= 3)) return "greet";
  if (/^(gracias|muchas gracias|mil gracias|thanks|thank you|thx)\b/.test(n)) return "thanks";
  if (/^(adios|hasta luego|hasta manana|nos vemos|bye|goodbye|see you)\b/.test(n)) return "bye";
  if (/(quien te (creo|hizo|programo|diseno|desarrollo)|who (made|created|built|designed) you)/.test(n)) return "creator";
  if (/(aprendes|puedes aprender|como te enseno|como aprendes|como te entreno|recuerdas lo que|do you learn|can you learn|how do i (teach|train) you)/.test(n)) return "learn";
  if (/(que puedes hacer|como funcionas|^ayuda\b|ayudame a usarte|what can you do|^help\b|how do you work)/.test(n)) return "help";
  if (/(quien eres|who are you|tu nombre|como te llamas|your name)/.test(n)) return "about";
  if (/(en ingles|in english|translate.*english|traduce.*ingles)/.test(n) && nwords(n) <= 6) return "toEN";
  if (/(en espanol|in spanish|traduce.*espanol)/.test(n) && nwords(n) <= 6) return "toES";
  if (/^(y )?(mas|more|ampl|detall|profundiza|go deeper|tell me more|continua|sigue)\b/.test(n)) return "more";
  if (/(check ?list|lista de verificacion|preguntas de auditoria|preguntas para auditar|audit questions|questions to audit)/.test(n)) return "checklist";
  if (/(redact|escrib|elabora|write|draft|formula).{0,40}(no ?conformidad|hallazgo|nonconformit|finding|\bnc\b)/.test(n)) return "ncwrite";
  if (/(diferencia|diferencias|compara|comparar|comparacion|\bvs\b|versus|difference|compare|que cambio|que cambia|cambios? (de|en|entre)|what changed|changes in)/.test(n)) return "compare";
  if (/(analiza|analizar|analyze|analyse|revisa (este|mi) documento|review (this|my) document)/.test(n) && nwords(n) < 8) return "analyzeHint";
  if (/^(que es|que son|que significa|define|definicion|what is|what are|what does|meaning of)\b/.test(n)) return "define";
  return "general";
}
function followKind(n) {
  if (/(que evidencia|evidencias?\b|evidence|que registros|what records)/.test(n)) return "ev";
  if (/(como (lo |la |se )?audit|como (lo |la )?reviso|que (le )?pregunto|how (do i|to|would i|should i) audit)/.test(n)) return "audit";
  if (/(ejemplo|example|caso practico|for instance)/.test(n)) return "example";
  if (/(sencill|simple|facil|pocas palabras|resum|breve|simply|summar|in short|eli5)/.test(n)) return "simple";
  if (/(en (la|mi) planta|papeler|en papel|bobina|ceypabasa|paper mill|in (a|my) mill)/.test(n)) return "plant";
  if (/(con que se relaciona|relacion con|se relaciona|conecta con|vincul|related to|relates|linked)/.test(n)) return "related";
  return null;
}
const ANAPH = /\b(eso|esto|ese|esa|este|esta|esos|esas|lo anterior|dicho requisito|ese requisito|esa clausula|it|that|this|those)\b/;
const FOLLOW_STOP = new Set(["ejempl", "exampl", "eviden", "audito", "audita", "audit", "sencil", "simple", "simply", "explic", "explai", "planta", "aplica", "apply", "applie", "relaci", "relate", "pide", "piden", "pregun", "questi", "regist", "resume", "resumi", "summar", "breve", "dame", "papel", "paper", "papele", "mill", "facil", "pocas", "palabr", "short", "instan", "caso", "practi", "reviso", "need", "needed", "requir", "requis", "eso", "esto", "ese", "esa", "dar", "das", "puedes", "conect", "vincul", "linked", "bobina", "ceypab", "anteri", "tema", "aplico", "show", "mostra"]);
function bestSentences(text, qtok, n = 3) {
  const sents = (text || "").replace(/\s+/g, " ").split(/(?<=[.;:!?])\s+(?=[A-ZÁÉÍÓÚÑ0-9•(])/).filter(s => s.length > 25);
  if (sents.length <= n) return sents.join(" ");
  const qs = new Set(qtok);
  const sc = sents.map((s, i) => ({ i, s, v: tokens(s).filter(t => qs.has(t)).length }));
  const top = sc.sort((a, b) => b.v - a.v).slice(0, n).sort((a, b) => a.i - b.i);
  return top.map(x => x.s).join(" … ");
}
function label(d) {
  if (d.origin === "user") return d.src ? `${d.src}${d.page ? " p." + d.page : ""}` : (d.t || "Nota");
  return `${d.n}${d.c ? " §" + d.c : ""}`;
}
function sourcesLine(list, lang) {
  const T = L10N[lang];
  const uniq = [...new Map(list.map(r => [label(r.d), r.d])).values()];
  return `\n<<SRC>>📚 ` + uniq.slice(0, 3).map(d => `${label(d)}${d.origin === "user" ? " (" + T.mine + ")" : ""}`).join(" · ");
}
function bodyOf(d, lang) {
  if (d.type === "qa") return (lang === "en" && d.ae) ? d.ae : d.a;
  if (lang === "en" && d.en) return d.en;
  return d.es || d.en || "";
}
function titleOf(d, lang) { return (lang === "en" && d.te) ? d.te : (d.t || d.qq || "Nota"); }

function greetText(lang) {
  const nItems = S.user.items.length;
  return lang === "en"
    ? `### Hello, Brando 🐺\nI'm **LOBO-Q**, your private quality-document assistant. Everything runs on this device.\n- Ask about **ISO 9001:2026, ISO 19011, ISO 9004** clauses, changes and audit practice.\n- Tap 📎 to **analyze a document** (PDF, Word, TXT or a photo).\n- Ask me for **audit checklists** or to **draft a nonconformity**.\n- Teach me new topics in **Train** (${nItems} items so far). I never learn from this chat.`
    : `### Hola, Brando 🐺\nSoy **LOBO-Q**, tu asistente privado de análisis documental de calidad. Todo se procesa en este dispositivo.\n- Pregúntame por cláusulas, cambios y práctica de auditoría de **ISO 9001:2026, ISO 19011 e ISO 9004**.\n- Toca 📎 para **analizar un documento** (PDF, Word, TXT o una foto).\n- Pídeme **listas de verificación** o que **redacte una no conformidad**.\n- Enséñame temas nuevos en **Entrenar** (${nItems} elementos hasta ahora). Nunca aprendo de este chat.`;
}

function firstSents(text, n = 1) {
  const s = (text || "").replace(/\s+/g, " ").split(/(?<=[.!?])\s+(?=[A-ZÁÉÍÓÚÑ0-9(])/);
  return s.slice(0, n).join(" ");
}
function setSuggest(d, lang, used) {
  if (!S.user.settings.suggest) { S.session.suggest = []; return; }
  const E = lang === "en", out = [];
  if (d.ev && used !== "ev") out.push(E ? "What evidence is needed?" : "¿Qué evidencia pide?");
  if (d.c && /9001/.test(d.n || "") && used !== "audit") out.push(E ? "How do I audit it?" : "¿Cómo lo audito?");
  if (used !== "example" && d.type !== "qa") out.push(E ? "Give me an example" : "Dame un ejemplo");
  if (used !== "simple" && d.type !== "qa") out.push(E ? "Explain it simply" : "Explícalo sencillo");
  if (d.c && /9001/.test(d.n || "") && used !== "plant") out.push(E ? "How does it apply in a paper mill?" : "¿Cómo aplica en la planta papelera?");
  if (d.c && used !== "related" && out.length < 4) out.push(E ? "What is it related to?" : "¿Con qué se relaciona?");
  S.session.suggest = out.slice(0, 4);
}
function headOf(d, lang) { return `${titleOf(d, lang)}${d.c ? ` (§${d.c})` : ""}`; }
function plantFor(d) {
  const docs = allDocs();
  const hits = d.c ? docs.filter(x => /papel/i.test(x.n) && x.id !== d.id && (x.es || "").includes(d.c)) : [];
  const proc = docs.find(x => x.id === "papel-proceso");
  const steps = (d.c && proc) ? proc.es.split("→").map(s => s.trim()).filter(s => new RegExp("\\b" + d.c.replace(/\./g, "\\.") + "\\b").test(s)) : [];
  const mine = search(`${d.t} planta papel bobina`, 6).filter(r => r.d.origin === "user" && r.s > 3).slice(0, 2);
  return { hits, steps, mine };
}
function renderKind(kind, d, lang, q, results) {
  const E = lang === "en", T = L10N[lang], body = bodyOf(d, lang);
  S.session.topic = d; setSuggest(d, lang, kind);
  const src = sourcesLine([{ d }], lang);
  const c = d.c ? `§${d.c}` : "";
  if (kind === "ev") {
    if (d.ev) return `### ${E ? "Evidence" : "Evidencia"} · ${headOf(d, lang)}\n${d.ev}\n\n${E ? "It is usually confirmed by reviewing records, interviewing people and observing the activity on the floor." : "Normalmente se confirma revisando registros, entrevistando al personal y observando la actividad en piso."}${d.q ? `\n\n**${T.q}:** ${d.q}` : ""}` + src;
    return (E ? `I don't have typical evidence stored for **${titleOf(d, lang)}**. In general, look for records, interviews and observation tied to the requirement.` : `No tengo evidencia típica registrada para **${titleOf(d, lang)}**. En general busca registros, entrevistas y observación ligados al requisito.`) + src;
  }
  if (kind === "audit") {
    if (d.c && /9001/.test(d.n || "")) return checklist(d.c, [{ d }], lang);
    return (E ? `### Auditing · ${headOf(d, lang)}\nDefine the criteria, choose a sample, ask open questions ("show me…", "how do you…") and record the evidence you actually see.` : `### Cómo auditarlo · ${headOf(d, lang)}\nDefine los criterios, elige una muestra, haz preguntas abiertas ("muéstreme…", "¿cómo hace…?") y registra la evidencia que realmente observes.`) + (d.q ? `\n**${T.q}:** ${d.q}` : "") + src;
  }
  if (kind === "simple") {
    return `### ${E ? "In short" : "En pocas palabras"}: ${titleOf(d, lang)}\n${gist(d, lang) || firstSents(body, 1)}${d.ev ? `\n\n**${E ? "What you'll be asked to show" : "Lo que te pedirán demostrar"}:** ${firstSents(d.ev, 1)}` : ""}` + src;
  }
  if (kind === "plant") {
    const p = plantFor(d);
    let out = `### ${E ? "In a paper mill" : "En planta papelera"} · ${headOf(d, lang)}\n`;
    if (p.steps.length) out += (E ? "Process stages where it applies:" : "Etapas del proceso donde aplica:") + "\n" + p.steps.map(s => `- ${s}`).join("\n") + "\n";
    for (const h of p.hits.slice(0, 2)) out += `\n**${titleOf(h, lang)}:** ${firstSents(bodyOf(h, lang), 2)}\n`;
    for (const m of p.mine) out += `\n**${E ? "From your training" : "De tu entrenamiento"} (${label(m.d)}):** ${bestSentences(m.d.es, tokens(d.t), 2)}\n`;
    if (!p.steps.length && !p.hits.length && !p.mine.length) out += E ? "I don't have a paper-mill application stored for this topic yet. You can teach me one in Train." : "Aún no tengo una aplicación específica de este tema en planta papelera. Puedes enseñármela en Entrenar.";
    return out + sourcesLine([{ d }, ...p.hits.map(h => ({ d: h })), ...p.mine], lang);
  }
  if (kind === "related") {
    const co = [];
    if (d.c) for (const st of plantFor(d).steps) co.push(...clausesIn(st));
    const cls = [...new Set([...clausesIn(bodyOf(d, "es")), ...co].filter(x => x !== d.c))];
    const rel = cls.map(cc => allDocs().find(x => x.origin === "base" && x.c === cc && /9001/.test(x.n))).filter(Boolean);
    const sr = rel.length >= 3 ? [] : search(d.t + " " + (d.k || ""), 6).filter(r => r.d.id !== d.id);
    const extra = sr.filter(r => r.s >= (sr[0] ? sr[0].s * 0.5 : 0)).slice(0, 3).map(r => r.d);
    const list = [...new Map([...rel, ...extra].map(x => [x.id, x])).values()].slice(0, 6);
    return `### ${E ? "Related to" : "Se relaciona con"} · ${headOf(d, lang)}\n` + (list.length ? list.map(x => `- ${x.c ? "§" + x.c + " " : ""}${titleOf(x, lang)}`).join("\n") : (E ? "No direct links stored." : "No tengo vínculos directos registrados.")) + src;
  }
  if (kind === "example") {
    const p = plantFor(d);
    if (E) {
      let out = `### Practical example · ${headOf(d, lang)}\n`;
      if (d.ev || d.q) out += `Picture an internal audit of the process linked to ${c || "this topic"}. ${d.ev ? `The auditor asks to see: ${d.ev}` : ""}${d.q ? ` A typical question: "${d.q}"` : ""}\nIf 2 out of 10 sampled records lack the required information, that is a **finding** against ${c || "the requirement"}; if everything is complete and visibly applied on the floor, it is **conformity**.\n_Evidence and question are stored in Spanish._`;
      else out += `${firstSents(body, 2)}\nI don't have a specific example stored; you can teach me one in Train.`;
      if (p.steps.length) out += `\n\n**In a paper mill:** ${p.steps[0]}`;
      return out + src;
    }
    let out = `### Ejemplo práctico · ${headOf(d, lang)}\n`;
    if (d.ev || d.q) out += `Imagina una auditoría interna al proceso ligado a ${c || "este tema"}. ${d.ev ? `El auditor pide ver: ${d.ev.charAt(0).toLowerCase() + d.ev.slice(1)}` : ""}${d.q ? ` Una pregunta típica: “${d.q}”` : ""}\nSi en una muestra de 10 registros 2 no tienen la información requerida, eso sería un **hallazgo** contra ${c || "el requisito"}; si todo está completo y se ve aplicado en piso, hay **conformidad**.`;
    else out += `${firstSents(body, 2)}\nNo tengo un ejemplo específico guardado; puedes enseñarme uno en Entrenar.`;
    if (p.steps.length) out += `\n\n**En planta papelera:** ${p.steps[0]}`;
    return out + src;
  }
  return renderFull(d, lang, q, results || [{ d, s: 10 }]);
}
function gist(d, lang) {
  const g = (window.LOBO_SIMPLE || {})[d.id];
  if (g) return lang === "en" ? g[1] : g[0];
  return "";
}
/* Convierte enumeraciones largas en viñetas para que se lean claro en el teléfono */
function splitTop(str, sep) {
  const out = []; let depth = 0, cur = "";
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === "(") depth++; else if (ch === ")") depth = Math.max(0, depth - 1);
    if (depth === 0 && str.startsWith(sep, i)) { out.push(cur); cur = ""; i += sep.length - 1; continue; }
    cur += ch;
  }
  out.push(cur); return out.map(x => x.trim()).filter(Boolean);
}
function bulletize(text) {
  if (!text) return "";
  const t = text.replace(/\s+/g, " ").trim();
  // Enumeraciones (1) … (2) … o 1) … 2) …
  const num = t.split(/(?:^|\s)\(?(\d{1,2})\)\s+/);
  if (num.length >= 7) {
    let out = num[0] ? num[0].replace(/[:.]\s*$/, ":") + "\n" : "";
    for (let k = 1; k < num.length; k += 2) out += `${num[k]}. ${num[k + 1].replace(/[;.]\s*$/, "")}\n`;
    return out.trim();
  }
  const sents = t.split(/(?<=[.])\s+(?=[A-ZÁÉÍÓÚÑ¿])/);
  const lines = [];
  for (const se of sents) {
    const m = se.match(/^([^:]{6,140}):\s+(.+)$/);
    if (m) {
      const sep = m[2].includes("; ") ? "; " : ", ";
      const items = splitTop(m[2].replace(/\.$/, ""), sep);
      if (items.length >= 3) { lines.push(m[1] + ":"); items.forEach(it => { it = it.replace(/^(y|e|and)\s+/i, ""); lines.push("- " + it.charAt(0).toUpperCase() + it.slice(1)); }); continue; }
    }
    lines.push(se);
  }
  return lines.join("\n");
}
function renderFull(top, lang, q, results) {
  const T = L10N[lang], E = lang === "en", st = S.user.settings, style = st.style || "normal";
  const qtok = qTokens(q);
  S.session.topic = top; setSuggest(top, lang, null);
  const g = gist(top, lang);
  let out = `### ${titleOf(top, lang)}
`;
  if (top.origin === "base") out += `_${top.n}${top.c ? " · §" + top.c : ""}_
`;
  if (top.type === "doc") {
    out += bestSentences(bodyOf(top, lang), qtok, style === "breve" ? 2 : style === "detallado" ? 6 : 4) + "\n";
  } else if (g) {
    out += `**${E ? "In short" : "En corto"}:** ${g}\n`;
    if (style !== "breve") out += `\n**${E ? "What it asks for" : "Lo que pide"}:**\n${bulletize(bodyOf(top, lang))}\n`;
  } else {
    out += (style === "breve" ? firstSents(bodyOf(top, lang), 2) : bulletize(bodyOf(top, lang))) + "\n";
  }
  if (style !== "breve") {
    if (top.ev) out += `\n**${E ? "How it is shown (evidence)" : "Cómo se demuestra"}:** ${top.ev}\n`;
    if (top.q && style === "detallado") out += `**${E ? "What an auditor would ask" : "Lo que preguntaría un auditor"}:** ${top.q}\n`;
  }
  const rel = results.slice(1, 4).filter(r => r.s > results[0].s * 0.35 && r.d.id !== top.id);
  if (style === "detallado") for (const r of rel.slice(0, 2)) out += `\n#### ${titleOf(r.d, lang)}${r.d.c ? " (§" + r.d.c + ")" : ""}\n${gist(r.d, lang) || firstSents(bodyOf(r.d, lang), 2)}\n`;
  if (lang === "en" && top.origin === "base" && style !== "breve" && top.ev) out += "_(Evidence text is stored in Spanish.)_\n";
  const r1 = results[1];
  if (r1 && r1.d.id !== top.id && r1.s >= results[0].s * 0.9 && nwords(norm(q)) <= 5) {
    out += `\n${E ? "Or did you mean" : "¿O te referías a"} **${titleOf(r1.d, lang)}**?\n`;
    S.session.suggest = [titleOf(r1.d, lang), ...S.session.suggest].slice(0, 4);
  } else if (style === "normal" && rel.length) {
    S.session.suggest = [...S.session.suggest.slice(0, 3), titleOf(rel[0].d, lang)];
  }
  return out + sourcesLine(results.slice(0, 3).filter(r => r.s >= results[0].s * 0.4), lang);
}

/* Explicación de un documento completo del entrenamiento */
const DOC_GENERIC = new Set(["guia", "archiv", "docume", "file", "pdf", "explic", "explai", "resume", "resumi", "summar", "trata", "dice", "says", "conten", "conteni", "about", "manual", "norma", "este", "ese"]);
function findDocGroup(query) {
  const groups = {};
  for (const i of S.user.items) if (i.grp && i.active !== false && i.type === "doc") (groups[i.grp] ||= { grp: i.grp, src: i.src, n: i.n, items: [] }).items.push(i);
  const list = Object.values(groups);
  if (!list.length) return null;
  const qt = new Set(qTokens(query).filter(t => !DOC_GENERIC.has(t)));
  let best = null, bestScore = 0;
  for (const g of list) {
    const nt = new Set(qTokens(`${g.src.replace(/\.[a-z0-9]+$/i, "").replace(/[_-]+/g, " ")} ${g.n}`));
    const sc = [...qt].filter(t => nt.has(t)).length;
    if (sc > bestScore) { bestScore = sc; best = g; }
  }
  if (best) return best;
  const r = search(query, 3).find(x => x.d.origin === "user" && x.d.type === "doc");
  return r ? groups[r.d.grp] || null : (list.length === 1 ? list[0] : null);
}
function summarizeGroup(g, lang) {
  const E = lang === "en";
  const ch = g.items.slice().sort((a, b) => (a.page || 0) - (b.page || 0));
  const pages = new Set(ch.map(c => c.page)).size;
  const lines = ch.map(c => c.es).join("\n").split(/\n+/).map(l => l.replace(/\s+/g, " ").trim()).filter(Boolean);
  const cnt = {}; for (const l of lines) { const k = norm(l); cnt[k] = (cnt[k] || 0) + 1; }
  const rep = l => cnt[norm(l)] >= 3 || /^(p[aá]gina|page)?\s*\d{1,3}$/i.test(l);
  const heads = [], seen = new Set();
  for (const l of lines) {
    if (l.length < 4 || l.length > 90 || rep(l)) continue;
    const isNum = /^(\d{1,2}(\.\d{1,2}){0,3}\.?|[IVX]{1,4}\.|[A-Z]\))\s+\S/.test(l);
    const isUp = l === l.toUpperCase() && /[A-ZÁÉÍÓÚÑ]{4}/.test(l);
    const k = norm(l);
    if ((isNum || isUp) && !seen.has(k)) { seen.add(k); heads.push(l); }
  }
  const text = lines.filter(l => !rep(l)).join(" ");
  const sents = text.split(/(?<=[.;:])\s+(?=[A-ZÁÉÍÓÚÑ¿])/).map(s => s.trim()).filter(s => s.length >= 50 && s.length <= 320);
  const tf = {}; for (const s of sents) for (const t of new Set(tokens(s))) tf[t] = (tf[t] || 0) + 1;
  const scored = sents.map((s, i) => { const tk = [...new Set(tokens(s))]; return { i, s, v: tk.reduce((a, t) => a + (tf[t] || 0), 0) / Math.sqrt(tk.length + 1) }; });
  const picked = []; const used = new Set();
  for (const x of scored.slice().sort((a, b) => b.v - a.v)) {
    const k = norm(x.s).slice(0, 60); if (used.has(k)) continue; used.add(k); picked.push(x); if (picked.length >= 6) break;
  }
  picked.sort((a, b) => a.i - b.i);
  const name = g.n && g.n !== "Documento" ? g.n : g.src;
  let out = `### ${name}\n_${g.src} · ${pages} ${E ? "pages" : "páginas"} · ${ch.length} ${E ? "fragments" : "fragmentos"}_\n`;
  if (picked.length) {
    out += `**${E ? "What it is about" : "De qué trata"}:** ${picked[0].s}\n`;
    if (picked.length > 1) out += `\n**${E ? "Main points" : "Puntos principales"}:**\n` + picked.slice(1).map(x => `- ${x.s}`).join("\n") + "\n";
  }
  if (heads.length) out += `\n**${E ? "Sections it contains" : "Secciones que contiene"}:**\n` + heads.slice(0, 12).map(h => `- ${h}`).join("\n") + "\n";
  out += `\n${E ? "Ask me about any specific section for details." : "Pregúntame por cualquier sección específica para darte el detalle."}`;
  S.session.topic = ch[0];
  S.session.suggest = heads.filter(h => h.length < 60).slice(0, 3).map(h => (E ? "What does it say about: " : "¿Qué dice sobre: ") + h.replace(/^[\dIVX.)\s]+/, "").toLowerCase() + "?");
  return out + `\n<<SRC>>📚 ${g.src} (${L10N[lang].mine})`;
}

function answerLocal(query, lang, intent) {
  const T = L10N[lang], E = lang === "en";
  const sess = S.session;
  sess.suggest = [];
  if (intent === "greet" || intent === "help") return greetText(lang);
  if (intent === "howareyou") return E ? "All good and ready to audit 🐺. What are we reviewing today?" : "Todo en orden y listo para auditar 🐺. ¿Qué revisamos hoy, Brando?";
  if (intent === "bye") return E ? "See you, Brando. I'll be here whenever you need to review something." : "Hasta luego, Brando. Aquí estaré cuando necesites revisar algo de calidad. 🐺";
  if (intent === "creator") return E ? "I was designed for you, Brando: a local app built with help from Claude (Anthropic). What I know comes from my base and from what you teach me in **Train**." : "Fui diseñado para ti, Brando: soy una app local construida con apoyo de Claude (Anthropic). Lo que sé viene de mi base inicial y de lo que tú me enseñas en **Entrenar**.";
  if (intent === "learn") return E ? "I only learn from the **Train** tab: notes, Q&A, documents or knowledge packs (.json). I never learn from this chat, so a wrong statement here can't contaminate my base. I do keep the topic of this conversation in mind until you lock the app, so you can ask follow-ups like \"give me an example\"." : "Solo aprendo desde la pestaña **Entrenar**: notas, preguntas-respuestas, documentos o paquetes de conocimiento (.json). Nunca aprendo de este chat, así que algo incorrecto dicho aquí no contamina mi base. Eso sí, recuerdo el tema de esta conversación hasta que bloquees la app, para que me preguntes cosas como \"dame un ejemplo\" o \"¿cómo lo audito?\".";
  if (intent === "thanks") { if (sess.topic) setSuggest(sess.topic, lang, null); return pick(E ? ["You're welcome. Anything else?", "Anytime, Brando."] : ["Con gusto. ¿Algo más?", "Para eso estoy, Brando. ¿Seguimos con otro tema?"]); }
  if (intent === "about") return E
    ? `I'm **LOBO-Q** v${APP.ver}, a local assistant for quality document analysis based on ISO standards. Personal license **${LIC}** for ${OWNER}.`
    : `Soy **LOBO-Q** v${APP.ver}, asistente local de análisis documental basado en normas ISO. Licencia personal **${LIC}** de ${OWNER}.`;
  if (isDocExplain(query)) {
    const g = findDocGroup(query);
    if (g) return summarizeGroup(g, lang);
  }
  if (intent === "analyzeHint") return E ? "Tap the 📎 button and choose the document (PDF, DOCX, TXT or a photo). I'll review its structure, ISO 9001 coverage and wording, and give you a findings matrix." : "Toca el botón 📎 y elige el documento (PDF, DOCX, TXT o una foto). Revisaré su estructura, cobertura ISO 9001 y redacción, y te entregaré una matriz de hallazgos.";

  // Contexto de la conversación (solo en memoria de esta sesión; nunca se guarda)
  let q = query;
  if ((intent === "toEN" || intent === "toES") && sess.lastQuery) return answerLocal(sess.lastQuery, intent === "toEN" ? "en" : "es", intentOf(sess.lastQuery));
  if (intent === "more" && sess.lastResults.length > 1) {
    const extra = sess.lastResults.slice(1, 4);
    let out = E ? "### More on the topic\n" : "### Más sobre el tema\n";
    for (const r of extra) out += `#### ${titleOf(r.d, lang)} (${label(r.d)})\n${r.d.origin === "user" && r.d.type === "doc" ? bestSentences(bodyOf(r.d, lang), tokens(sess.lastQuery), 3) : bodyOf(r.d, lang)}\n`;
    setSuggest(extra[0].d, lang, null);
    return out + sourcesLine(extra, lang);
  }
  const n = norm(query).replace(/[¿?¡!.,;:]+/g, " ");
  const fk = followKind(n);
  const hasClause = clausesIn(query).length > 0;
  if (sess.topic && !hasClause && nwords(n) <= 10 && !["compare"].includes(intent)) {
    const residual = qTokens(query).filter(t => !FOLLOW_STOP.has(t));
    const own = residual.length ? search(query, 1) : [];
    const ownStrong = own.length && own[0].s >= 6 && own[0].d.id !== sess.topic.id;
    if ((intent === "checklist" || intent === "ncwrite") && (ANAPH.test(n) || !residual.length)) {
      if (sess.topic.c) q = query + " " + sess.topic.c;
      else if (intent === "checklist") return renderKind("audit", sess.topic, lang, query);
    }
    else if (fk && (!residual.length || !ownStrong)) return renderKind(fk, sess.topic, lang, query);
    else if (ANAPH.test(n) && !ownStrong) return renderKind("full", sess.topic, lang, query);
  }
  const qtok0 = qTokens(q).filter(t => !t.startsWith("§"));
  if (qtok0.length <= 2 && !clausesIn(q).length && sess.lastQuery && intent === "general") {
    const own = search(q, 1);
    if (own.length && own[0].s < 4) q = sess.lastQuery + " " + q;
  }

  const results = search(q, 8);
  sess.lastResults = results; sess.lastQuery = q;
  if (!results.length || results[0].s < 2.5) {
    const near = results.filter(r => r.s >= 1).slice(0, 3);
    if (near.length) { sess.suggest = near.map(r => titleOf(r.d, lang)); return E ? "I don't have that exact topic. Did you mean one of these? (tap one below) If not, you can teach it to me in **Train**." : "No tengo ese tema exacto. ¿Te refieres a alguno de estos? (toca uno abajo). Si no, puedes enseñármelo en **Entrenar**."; }
    return T.none;
  }
  const qtok = qTokens(q);

  // Pregunta-respuesta entrenada (considera todas sus variantes)
  const qa = results.find(r => r.d.type === "qa");
  if (qa) {
    const bq = new Set(qtok);
    let best = 0;
    for (const v of (qa.d.qv || qa.d.qq || "").split(" | ")) {
      const a = new Set(qTokens(v)); if (!a.size) continue;
      const inter = [...a].filter(x => bq.has(x)).length;
      best = Math.max(best, inter / Math.max(1, Math.min(a.size, bq.size)));
    }
    if (best >= 0.6) { sess.topic = qa.d; setSuggest(qa.d, lang, null); return `### ${qa.d.qq}\n${bodyOf(qa.d, lang)}` + sourcesLine([qa], lang); }
  }

  if (intent === "checklist") { const out = checklist(q, results, lang); const d0 = results.find(r => r.d.c); if (d0) { sess.topic = d0.d; setSuggest(d0.d, lang, "audit"); } return out; }
  if (intent === "ncwrite") return ncDraft(query, results, lang);
  if (intent === "compare") {
    const nq = norm(q);
    if (/2015|2026|cambio|change|nuevo|new|transicion/.test(nq)) {
      const ch = allDocs().find(d => d.id === "9001-cambios");
      if (ch) { sess.topic = ch; setSuggest(ch, lang, null); return `### ${titleOf(ch, lang)}\n${bodyOf(ch, lang)}` + sourcesLine([{ d: ch }], lang); }
    }
    const cl = clausesIn(q);
    let pair = [];
    if (cl.length >= 2) pair = cl.slice(0, 2).map(c => results.find(r => r.d.c === c) || search(c, 1)[0]).filter(Boolean);
    if (pair.length < 2) pair = results.slice(0, 2);
    let out = E ? "### Comparison\n" : "### Comparación\n";
    for (const r of pair) out += `#### ${titleOf(r.d, lang)} (${label(r.d)})\n${r.d.type === "doc" ? bestSentences(bodyOf(r.d, lang), qtok, 3) : bodyOf(r.d, lang)}\n`;
    sess.topic = pair[0].d;
    return out + sourcesLine(pair, lang);
  }
  const top = results[0].d;
  if (fk) return renderKind(fk, top, lang, q, results);
  return renderFull(top, lang, q, results);
}

function checklist(q, results, lang) {
  const cl = clausesIn(q);
  let pool = [];
  if (cl.length) {
    for (const c of cl) pool.push(...allDocs().filter(d => d.c && (d.c === c || d.c.startsWith(c + ".")) && d.q));
  }
  if (!pool.length) pool = results.map(r => r.d).filter(d => d.q);
  if (!pool.length) pool = allDocs().filter(d => d.q && d.n.includes("9001")).slice(0, 8);
  pool = [...new Map(pool.map(d => [d.id, d])).values()].slice(0, 10);
  let out = lang === "en" ? "### Audit checklist (draft)\n" : "### Lista de verificación de auditoría (borrador)\n";
  const E = lang === "en";
  pool.forEach((d, i) => { out += `#### ${i + 1}. ${d.c ? "§" + d.c + " " : ""}${titleOf(d, lang)}\n**${E ? "Ask" : "Pregunta"}:** ${d.q}\n**${E ? "Look for" : "Evidencia a buscar"}:** ${d.ev || "-"}\n${E ? "Result" : "Resultado"}: ☐ C ☐ NC ☐ OM\n`; });
  out += lang === "en"
    ? "\nTip (ISO 19011): use open questions, define the sample, and record the evidence actually observed for each line."
    : "\nConsejo (ISO 19011): usa preguntas abiertas, define la muestra y registra la evidencia realmente observada en cada línea.";
  return out + sourcesLine(pool.map(d => ({ d })), lang);
}

function ncDraft(query, results, lang) {
  const clauseHit = results.find(r => r.d.c && r.d.origin === "base" && /9001/.test(r.d.n)) || results.find(r => r.d.c);
  const d = clauseHit ? clauseHit.d : null;
  const detail = (query.split(/[:—–]\s*/).slice(1).join(": ") || "").trim();
  const req = d ? `${d.n} §${d.c} — ${(bodyOf(d, "es").split(/(?<=\.)\s/)[0] || "").trim()}` : "[Norma y cláusula, o requisito interno]";
  if (lang === "en") {
    return `### Nonconformity draft\n**Requirement:** ${d ? `${d.n} §${d.c} — ${(d.en || "").split(/(?<=\.)\s/)[0]}` : "[Standard and clause, or internal requirement]"}\n**Evidence:** ${detail || "[Specific, verifiable facts: document/record, date, lot, sample size, person interviewed]"}\n**Finding:** ${detail ? `The organization does not demonstrate compliance with the requirement: ${detail}.` : "It was not demonstrated that … [state what is not met, objectively]."}\n**Suggested grading:** Minor if isolated; Major if systemic or risks product conformity.\n\nKeep it factual: no opinions, no solutions in the statement.` + (d ? sourcesLine([{ d }], lang) : "");
  }
  return `### Borrador de no conformidad\n**Requisito:** ${req}\n**Evidencia:** ${detail || "[Hechos verificables y específicos: documento o registro, fecha, lote, tamaño de muestra, persona entrevistada]"}\n**Hallazgo:** ${detail ? `No se evidencia el cumplimiento del requisito: ${detail}.` : "No se evidencia que … [declarar de forma objetiva qué no se cumple]."}\n**Clasificación sugerida:** Menor si es aislado; Mayor si es sistemático o compromete la conformidad del producto.\n\nRedáctalo con hechos: sin opiniones ni soluciones en la declaración. ${d && d.q ? `\n**Pregunta para confirmar evidencia:** ${d.q}` : ""}` + (d ? sourcesLine([{ d }], lang) : "");
}

/* ═════════════ Motor neuronal opcional (WebLLM, WebGPU) ═════════════ */
async function loadLLM(onProgress) {
  if (S.llm) return S.llm;
  if (!("gpu" in navigator)) throw new Error(S_TXT.noGPU);
  S.llmLoading = true;
  try { localStorage.setItem("loboq_llm_busy", "1"); } catch {}
  try {
    const webllm = await import(absURL(CDN.webllm));
    S.llm = await webllm.CreateMLCEngine(S.user.settings.model, { initProgressCallback: p => onProgress && onProgress(p) });
    try { localStorage.removeItem("loboq_llm_busy"); } catch {}
    return S.llm;
  } finally { S.llmLoading = false; }
}
const S_TXT = { noGPU: "Este navegador no tiene WebGPU. El motor neuronal requiere iOS 26+/Safari reciente o Chrome Android reciente. LOBO-Q sigue funcionando con el motor local." };
/* Detecta texto incoherente del modelo (repeticiones o "palabras" imposibles) */
function isDegenerate(t) {
  const tail = t.slice(-260);
  if (/([a-záéíóúñ]{2,10})\1{3,}/i.test(tail)) return true;
  if (/[a-záéíóúñ]{28,}/i.test(tail)) return true;
  const w = tail.split(/\s+/).filter(Boolean);
  if (w.length > 30 && new Set(w).size / w.length < 0.3) return true;
  return false;
}
function isDocExplain(q) {
  const n = norm(q);
  return /(explica|explicame|resume|resumen|resumir|de que trata|que dice|que contiene|explain|summar|what does .* say|what is .* about)/.test(n) && /(archivo|documento|guia|pdf|file|document|manual|norma|nom\b|nom-|procedimiento|instructivo|guide)/.test(n);
}
async function answerNeural(query, lang, bubble) {
  const results = search(query, 5);
  S.session.lastResults = results; S.session.lastQuery = query;
  if (results[0]) { S.session.topic = results[0].d; setSuggest(results[0].d, lang, null); } else S.session.suggest = [];
  const ctx = results.map((r, i) => `[${i + 1}] ${label(r.d)} — ${titleOf(r.d, "es")}: ${r.d.type === "doc" ? bestSentences(r.d.es, tokens(query), 5) : bodyOf(r.d, "es")}${r.d.ev ? " Evidencia: " + r.d.ev : ""}`).join("\n");
  const sys = `Eres LOBO-Q, asistente personal de análisis documental y gestión de la calidad de ${OWNER}. Te basas en normas ISO (9001:2026, 19011:2018, 9004:2018, 9000) y en lo que el usuario te ha enseñado. Reglas: 1) Responde SOLO en ${lang === "en" ? "inglés (English)" : "español"}. 2) Usa el CONTEXTO como fuente principal y cita entre corchetes el número de fuente o la cláusula. 3) Si el contexto no contiene la respuesta, dilo y sugiere enseñarlo en la pestaña Entrenar; nunca inventes requisitos ni numerales. 4) Parafrasea; no reproduzcas textos completos de normas. 5) Sé claro, estructurado y conciso; usa viñetas cuando ayuden. 6) Tono conversacional, cercano y profesional; puedes llamar al usuario Brando. 7) Si la pregunta es ambigua o se refiere a "eso"/"esto", interprétala con el tema reciente de la conversación; si aun así no queda claro, pide una aclaración breve. 8) Cuando sea útil, termina con una sugerencia corta de siguiente paso (evidencia, ejemplo o cómo auditarlo).${S.session.topic ? ` Tema reciente: ${titleOf(S.session.topic, "es")}${S.session.topic.c ? " (§" + S.session.topic.c + ")" : ""}.` : ""}`;
  const hist = S.session.history.slice(-4);
  const messages = [{ role: "system", content: sys }, ...hist, { role: "user", content: `CONTEXTO:\n${ctx || "(sin coincidencias en la base)"}\n\nPREGUNTA: ${query}` }];
  let acc = "";
  try { localStorage.setItem("loboq_llm_busy", "1"); } catch {}
  const stream = await S.llm.chat.completions.create({ messages, stream: true, temperature: 0.2, top_p: 0.85, repetition_penalty: 1.15, frequency_penalty: 0.4, presence_penalty: 0.2, max_tokens: 500 });
  for await (const ch of stream) {
    acc += ch.choices[0]?.delta?.content || "";
    if (isDegenerate(acc)) {
      try { S.llm.interruptGenerate(); } catch {}
      try { localStorage.removeItem("loboq_llm_busy"); } catch {}
      throw new Error("degenerate");
    }
    bubble.innerHTML = md(acc);
    scrollMsgs();
  }
  try { localStorage.removeItem("loboq_llm_busy"); } catch {}
  S.session.history.push({ role: "user", content: query }, { role: "assistant", content: acc });
  return acc + (results.length ? sourcesLine(results.slice(0, 3), lang) : "");
}

/* ═════════════ Carga diferida de librerías ═════════════ */
const loaded = {};
function loadScript(url) {
  return loaded[url] || (loaded[url] = new Promise((res, rej) => { const s = document.createElement("script"); s.src = url; s.onload = res; s.onerror = () => { delete loaded[url]; rej(new Error("No se encontró el componente " + url + ". Verifica que ese archivo esté subido en la página principal de tu repositorio de GitHub.")); }; document.head.appendChild(s); }));
}

/* ═════════════ Extracción de texto de archivos ═════════════ */
async function extractFile(file, onProg = () => {}) {
  const name = file.name || "documento";
  const ext = (name.split(".").pop() || "").toLowerCase();
  if (file.type.startsWith("image/")) {
    onProg("OCR de imagen…", 0);
    const text = await ocrImage(file, p => onProg("OCR de imagen…", p));
    return { name, pages: [{ n: 1, text }] };
  }
  if (ext === "pdf" || file.type === "application/pdf") {
    await loadScript(CDN.pdf);
    const pdfjs = window.pdfjsLib; pdfjs.GlobalWorkerOptions.workerSrc = absURL(CDN.pdfWorker);
    const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise;
    const pages = [];
    for (let i = 1; i <= doc.numPages; i++) {
      const pg = await doc.getPage(i);
      const tc = await pg.getTextContent();
      let last = null, txt = "";
      for (const it of tc.items) { if (last !== null && Math.abs(it.transform[5] - last) > 2) txt += "\n"; else if (txt && !txt.endsWith(" ")) txt += " "; txt += it.str; last = it.transform[5]; }
      pages.push({ n: i, text: txt.trim() });
      onProg(`Leyendo página ${i}/${doc.numPages}`, i / doc.numPages);
    }
    const chars = pages.reduce((a, p) => a + p.text.length, 0);
    return { name, pages, pdf: doc, scanned: chars < 40 * doc.numPages };
  }
  if (ext === "docx") {
    await loadScript(CDN.jszip);
    const zip = await window.JSZip.loadAsync(await file.arrayBuffer());
    const xml = await zip.file("word/document.xml").async("string");
    const text = xml.replace(/<w:tab\/>/g, "\t").replace(/<\/w:p>/g, "\n").replace(/<w:br[^>]*\/>/g, "\n").replace(/<[^>]+>/g, "")
      .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&");
    return { name, pages: [{ n: 1, text }] };
  }
  if (ext === "doc") throw new Error("Formato .doc antiguo no soportado; guárdalo como .docx o PDF.");
  const text = await file.text();
  return { name, pages: [{ n: 1, text }] };
}
let tessWorker = null;
async function getTess(onP) {
  await loadScript(CDN.tess);
  if (!tessWorker) tessWorker = await window.Tesseract.createWorker(["spa", "eng"], 1, { workerPath: absURL(CDN.tessWorker), corePath: absURL(CDN.tessCore), langPath: absURL(CDN.tessLang), gzip: true, logger: m => m.status === "recognizing text" && onP && onP(m.progress) });
  return tessWorker;
}
async function ocrImage(src, onP) { const w = await getTess(onP); const { data } = await w.recognize(src); return data.text || ""; }
async function ocrPdf(ex, onProg) {
  const out = [];
  for (let i = 1; i <= ex.pdf.numPages; i++) {
    const pg = await ex.pdf.getPage(i);
    const vp = pg.getViewport({ scale: 2 });
    const cv = document.createElement("canvas"); cv.width = vp.width; cv.height = vp.height;
    await pg.render({ canvasContext: cv.getContext("2d"), viewport: vp }).promise;
    const text = await ocrImage(cv, p => onProg(`OCR página ${i}/${ex.pdf.numPages}`, (i - 1 + p) / ex.pdf.numPages));
    out.push({ n: i, text });
  }
  ex.pages = out; ex.scanned = false;
  return ex;
}

/* ═════════════ Análisis documental (no se guarda ni se aprende) ═════════════ */
const STRUCT = [
  { k: "codigo", es: "Código / identificación del documento", en: "Document code / ID", re: /\b(c[oó]digo|clave del documento|document (code|no\.?|number))\b|\b[A-Z]{2,8}-?\d{1,3}(-\d{1,3})?\b/, c: "7.5.2", sev: "m" },
  { k: "version", es: "Versión / número de revisión", en: "Version / revision", re: /\b(versi[oó]n|revisi[oó]n|rev\.|edici[oó]n|version|revision)\s*[:#nNo.°]*\s*\d+/i, c: "7.5.2", sev: "m" },
  { k: "fecha", es: "Fecha de emisión o vigencia", en: "Issue / effective date", re: /\b(fecha|vigencia|emisi[oó]n|effective|issue date)\b|\b\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b/i, c: "7.5.2", sev: "m" },
  { k: "objetivo", es: "Objetivo / propósito", en: "Purpose / objective", re: /\b(objetivo|prop[oó]sito|purpose|objective)\b/i, c: "4.4", sev: "o" },
  { k: "alcance", es: "Alcance", en: "Scope", re: /\b(alcance|aplica (a|para)|scope|applies to)\b/i, c: "4.4", sev: "o" },
  { k: "resp", es: "Responsabilidades y autoridades", en: "Responsibilities and authorities", re: /\b(responsabilidad|responsable|autoridad|responsibilit|authorit)/i, c: "5.3", sev: "m" },
  { k: "defs", es: "Definiciones / términos", en: "Definitions", re: /\b(definiciones|definici[oó]n|t[eé]rminos|glosario|definitions?|glossary)\b/i, c: "7.5.1", sev: "om" },
  { k: "refs", es: "Referencias / documentos relacionados", en: "References", re: /\b(referencias?|documentos? relacionados?|normas? de referencia|normative references?|references?)\b/i, c: "7.5.3", sev: "om" },
  { k: "desarrollo", es: "Desarrollo / descripción de actividades", en: "Activities / method", re: /\b(desarrollo|descripci[oó]n (de|del)|actividades|metodolog[ií]a|secuencia|activities|method)\b/i, c: "8.1", sev: "m" },
  { k: "registros", es: "Registros / formatos generados", en: "Records / forms", re: /\b(registros?|formatos?|formularios?|bit[aá]coras?|records?|forms?|logs?)\b/i, c: "7.5.3", sev: "m" },
  { k: "retencion", es: "Tiempo de conservación de registros", en: "Record retention time", re: /\b(retenci[oó]n|conservaci[oó]n|se conserva|conservar|tiempo de archivo|resguardo|retention|retain(ed)?)\b/i, c: "7.5.3", sev: "o" },
  { k: "criterios", es: "Criterios de aceptación / control", en: "Acceptance / control criteria", re: /\b(criterios?|especificaci[oó]n|l[ií]mites?|tolerancia|rango|acceptance|criteria|specification|tolerance)\b/i, c: "8.1", sev: "o" },
  { k: "indicadores", es: "Indicadores / medición del desempeño", en: "Indicators / performance measures", re: /\b(indicador(es)?|kpi|meta|medici[oó]n del desempe|indicators?|metrics?)\b/i, c: "9.1.1", sev: "om" },
  { k: "riesgos", es: "Riesgos y controles asociados", en: "Risks and controls", re: /\b(riesgos?|amfe|fmea|peligros?|risks?)\b/i, c: "6.1.2", sev: "om" },
  { k: "nc", es: "Tratamiento de desviaciones o no conformes", en: "Handling of deviations / nonconforming outputs", re: /\b(no conform|desviaci[oó]n|desviaciones|nonconform|deviation)/i, c: "8.7", sev: "om" },
  { k: "cambios", es: "Control de cambios / historial de revisiones", en: "Change / revision history", re: /\b(control de cambios|historial|registro de cambios|cambios realizados|descripci[oó]n del cambio|change (history|log|control)|revision history)\b/i, c: "7.5.2", sev: "o" },
  { k: "aprob", es: "Elaboró / revisó / aprobó", en: "Prepared / reviewed / approved", re: /\b(aprob[oó]|aprobado|aprobaci[oó]n|elabor[oó]|elaborado|revis[oó]|autoriz[oó]|approved|prepared by|reviewed by)(?![a-záéíóúñ])/i, c: "7.5.2", sev: "m" }
];
const AMBIG = ["adecuad", "apropiad", "oportun", "cuando sea necesario", "segun sea necesario", "cuando se requiera", "en lo posible", "de ser posible", "si es posible", "aproximadamente", "etc", "periodicamente", "regularmente", "suficiente", "razonable", "lo antes posible", "as needed", "as appropriate", "when necessary", "periodically", "if possible", "approximately"];
const ROLES = /\b(jefe|jefa|supervisor|gerente|coordinador|coordinadora|analista|operador|operadora|responsable de|encargado|encargada|inspector|laboratorista|auditor|director|directora|t[eé]cnico|almacenista|comprador|vendedor|manager|supervisor|operator|analyst|lead|head of)\b/gi;
const COV_STOP = new Set(["desarr", "alcanc", "objeti", "produc", "proces", "calida", "docume", "inform", "servic", "requis", "organi", "gestio", "sgc"]);
function analyzeDocument(ex, lang) {
  const full = ex.pages.map(p => p.text).join("\n");
  const n = norm(full);
  const words = n.split(/\s+/).filter(Boolean).length;
  const head = n.slice(0, 2500);
  const type = /matriz|matrix/.test(head) ? (lang === "en" ? "Matrix" : "Matriz") : /instructivo|instruccion de trabajo|work instruction/.test(head) ? (lang === "en" ? "Work instruction" : "Instructivo")
    : /procedimiento|procedure/.test(head) ? (lang === "en" ? "Procedure" : "Procedimiento")
    : /manual/.test(head) ? "Manual" : /politica|policy/.test(head) ? (lang === "en" ? "Policy" : "Política")
    : /informe|reporte|report/.test(head) ? (lang === "en" ? "Report" : "Informe")
    : /formato|registro|form\b/.test(head) ? (lang === "en" ? "Form / record" : "Formato / registro") : (lang === "en" ? "Document" : "Documento");
  const found = STRUCT.map(s => ({ ...s, ok: s.re.test(full) }));
  const req = found.filter(s => s.sev !== "om");
  const score = Math.round(100 * req.filter(s => s.ok).length / req.length);
  // Ambigüedad
  const lines = full.split(/\n+/).map(l => l.trim()).filter(Boolean);
  const amb = [];
  for (const a of AMBIG) {
    const re = new RegExp("\\b" + a.replace(/ /g, "\\s+"), "i");
    const hits = lines.filter(l => re.test(norm(l)));
    if (hits.length) amb.push({ a, n: hits.length, ex: hits[0].slice(0, 140) });
  }
  const passive = (n.match(/\bse (debe|deben|realiza|realizan|revisa|revisan|verifica|verifican|registra|registran|elabora|lleva)\b/g) || []).length;
  const roles = (full.match(ROLES) || []).length;
  const periodicVague = /periodic|regularmente|periodically/.test(n) && !/(diari|semanal|mensual|anual|cada \d|por turno|trimestr|bimestr|semestr|daily|weekly|monthly|yearly|annual)/.test(n);
  // Cobertura de cláusulas ISO 9001
  const dset = new Set(tokens(full));
  const cov = (window.LOBO_KB || []).filter(e => /9001/.test(e.n) && e.c && e.id.startsWith("9001-") && !/intro|cambios|pdca|aplic/.test(e.id)).map(e => {
    const kt = [...new Set(tokens(e.k + " " + e.t))];
    const hit = kt.filter(t => dset.has(t) && !COV_STOP.has(t));
    return { e, s: hit.length / Math.max(3, kt.length), hit: hit.length };
  }).filter(x => x.hit >= 2 && x.s >= 0.12).sort((a, b) => b.s - a.s).slice(0, 8);
  const refs = [...new Set(clausesIn(full))].slice(0, 15);
  // Matriz de hallazgos
  const F = [];
  const sevTxt = { m: lang === "en" ? "Potential minor NC" : "NC potencial menor", o: lang === "en" ? "Observation" : "Observación", om: lang === "en" ? "Opportunity for improvement" : "Oportunidad de mejora" };
  for (const s of found) if (!s.ok) F.push({ h: lang === "en" ? `${s.en} not identified` : `No se identifica: ${s.es.toLowerCase()}`, c: s.c, sev: sevTxt[s.sev], r: recFor(s.k, lang) });
  if (passive > 6 && roles < 3) F.push({ h: lang === "en" ? `Many impersonal instructions ("it shall be…", ${passive}) with few named roles (${roles})` : `Muchas instrucciones impersonales ("se debe…", ${passive}) y pocos responsables nombrados (${roles})`, c: "5.3", sev: sevTxt.o, r: lang === "en" ? "Assign each activity to a specific role." : "Asignar cada actividad a un puesto específico (quién hace qué)." });
  if (periodicVague) F.push({ h: lang === "en" ? "Periodicity stated without a defined frequency" : "Se menciona periodicidad sin frecuencia definida", c: "8.1", sev: sevTxt.o, r: lang === "en" ? "State the frequency (per shift, weekly, monthly…)." : "Definir la frecuencia (por turno, semanal, mensual…)." });
  if (amb.length >= 3) F.push({ h: lang === "en" ? `Ambiguous wording (${amb.length} kinds of terms)` : `Redacción ambigua (${amb.length} tipos de términos)`, c: "7.5.2", sev: sevTxt.om, r: lang === "en" ? "Replace with measurable criteria." : "Sustituir por criterios medibles o verificables." });
  if (!refs.length && /iso|norma/.test(n) === false) F.push({ h: lang === "en" ? "No reference to standards or clauses" : "No hace referencia a normas ni cláusulas", c: "7.5.3", sev: sevTxt.om, r: lang === "en" ? "Add a references section linking to ISO clauses." : "Agregar sección de referencias con las cláusulas ISO aplicables." });

  const E = lang === "en";
  let out = `### ${E ? "Document analysis" : "Análisis documental"}: ${ex.name}\n`;
  out += `**${E ? "Type" : "Tipo"}:** ${type} · **${E ? "Pages" : "Páginas"}:** ${ex.pages.length} · **${E ? "Words" : "Palabras"}:** ${words}\n`;
  out += `**${E ? "Structural completeness" : "Completitud estructural"}:** ${score}% ${score >= 85 ? "🟢" : score >= 60 ? "🟡" : "🔴"}\n`;
  out += `\n#### ${E ? "Structure check" : "Revisión de estructura"}\n`;
  out += found.map(s => `- ${s.ok ? "✅" : "❌"} ${E ? s.en : s.es} (§${s.c})`).join("\n") + "\n";
  if (cov.length) out += `\n#### ${E ? "ISO 9001:2026 clauses the document relates to" : "Cláusulas ISO 9001:2026 con las que se relaciona"}\n` + cov.map(x => `- §${x.e.c} ${titleOf(x.e, lang)}`).join("\n") + "\n";
  if (refs.length) out += `\n**${E ? "Clause numbers cited in the text" : "Numerales citados en el texto"}:** ${refs.join(", ")}\n`;
  if (amb.length) out += `\n#### ${E ? "Ambiguous terms" : "Términos ambiguos"}\n` + amb.slice(0, 6).map(a => `- "${a.a}" ×${a.n} — _${a.ex.replace(/[|*_`]/g, " ")}_`).join("\n") + "\n";
  out += `\n#### ${E ? "Findings matrix" : "Matriz de hallazgos"}\n`;
  if (F.length) {
    out += E ? "| # | Finding | Clause | Type | Recommendation |\n|---|---|---|---|---|\n" : "| # | Hallazgo | Cláusula | Tipo | Recomendación |\n|---|---|---|---|---|\n";
    F.forEach((f, i) => out += `| ${i + 1} | ${f.h} | ${f.c} | ${f.sev} | ${f.r} |\n`);
  } else out += E ? "No structural gaps detected.\n" : "No se detectaron brechas estructurales.\n";
  out += `\n_${E ? "Automated document review: findings are potential and must be confirmed with objective evidence and auditor judgment. The document was not stored." : "Revisión documental automatizada: los hallazgos son potenciales y deben confirmarse con evidencia objetiva y juicio del auditor. El documento no se guardó."}_`;
  return { md: out, findings: F, score, name: ex.name };
}
function recFor(k, lang) {
  const R = {
    codigo: ["Asignar código único según el listado maestro.", "Assign a unique code per the master list."],
    version: ["Indicar número de revisión vigente.", "State the current revision number."],
    fecha: ["Indicar fecha de emisión o de entrada en vigor.", "State the issue or effective date."],
    objetivo: ["Agregar el propósito del documento.", "Add the document purpose."],
    alcance: ["Delimitar a qué procesos, áreas o productos aplica.", "Define which processes, areas or products it covers."],
    resp: ["Definir responsables y autoridades por actividad.", "Define responsibilities and authorities per activity."],
    defs: ["Definir términos técnicos o siglas usadas.", "Define technical terms and acronyms."],
    refs: ["Listar normas y documentos relacionados.", "List related standards and documents."],
    desarrollo: ["Describir quién, qué, cuándo, cómo y con qué criterio.", "Describe who, what, when, how and against which criteria."],
    registros: ["Listar registros que genera y dónde se guardan.", "List records produced and where they are kept."],
    retencion: ["Indicar tiempo y lugar de conservación de registros.", "State record retention time and location."],
    criterios: ["Incluir criterios de aceptación o límites de control.", "Include acceptance criteria or control limits."],
    indicadores: ["Definir cómo se mide el desempeño del proceso.", "Define how process performance is measured."],
    riesgos: ["Vincular riesgos del proceso y sus controles.", "Link process risks and controls."],
    nc: ["Describir qué hacer ante desviaciones o producto no conforme.", "Describe what to do with deviations or nonconforming output."],
    cambios: ["Agregar tabla de historial de cambios.", "Add a revision history table."],
    aprob: ["Incluir elaboró, revisó y aprobó con fecha.", "Include prepared, reviewed and approved with dates."]
  };
  return (R[k] || ["Revisar.", "Review."])[lang === "en" ? 1 : 0];
}
function reportHTML(rep) {
  const now = new Date().toLocaleString("es-MX");
  const wm = encodeURIComponent(`<svg xmlns='http://www.w3.org/2000/svg' width='360' height='210'><g transform='rotate(-24 180 105)'><text x='10' y='110' font-family='Arial' font-size='12' fill='#8aa'>${OWNER} · ${LIC} · USO PERSONAL</text></g></svg>`);
  return `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Informe LOBO-Q · ${esc(rep.name)}</title>
<style>body{font-family:Arial,Helvetica,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;color:#111;background:#fff url("data:image/svg+xml;utf8,${wm}") repeat;line-height:1.45}
h1{font-size:20px;border-bottom:3px solid #2a8fc4;padding-bottom:6px}h3{font-size:18px}h4{font-size:15px;margin:16px 0 6px;color:#1f4e79}
table{border-collapse:collapse;width:100%;font-size:13px}th,td{border:1px solid #bbb;padding:6px;text-align:left;vertical-align:top}th{background:#e8f1f8}
footer{margin-top:24px;font-size:11px;color:#555;border-top:1px solid #ccc;padding-top:8px}button{padding:8px 14px;margin:8px 0}@media print{button{display:none}}</style></head>
<body><h1>LOBO-Q · Informe de análisis documental</h1><button onclick="print()">Imprimir / Guardar PDF</button>${md(rep.md)}
<footer>Generado por LOBO-Q v${APP.ver} el ${now}. Licencia personal ${LIC} · ${OWNER}. Uso personal; prohibida su reproducción no autorizada.</footer></body></html>`;
}

/* ═════════════ Interfaz: utilidades ═════════════ */
function toast(msg, ms = 2600) { const t = $("#toast"); t.textContent = msg; t.classList.remove("hidden"); clearTimeout(t._h); t._h = setTimeout(() => t.classList.add("hidden"), ms); }
function download(name, data, type) {
  const blob = data instanceof Blob ? data : new Blob([data], { type });
  const file = new File([blob], name, { type });
  if (navigator.canShare && navigator.canShare({ files: [file] }) && /iphone|ipad|android/i.test(navigator.userAgent)) {
    return navigator.share({ files: [file], title: name }).catch(() => {});
  }
  const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
}
function modal(html, onMount) {
  const m = document.createElement("div"); m.className = "modal"; m.innerHTML = `<div class="sheet">${html}</div>`;
  m.addEventListener("click", e => { if (e.target === m) m.remove(); });
  document.body.appendChild(m); onMount && onMount(m); return m;
}
function askPin(title, note = "") {
  return new Promise(res => {
    const m = modal(`<h3>${esc(title)}</h3><p class="note" style="color:var(--mut);font-size:13px">${esc(note)}</p><input class="pin" type="password" inputmode="numeric" maxlength="12" id="mp"><div class="row" style="margin-top:12px"><button class="btn sec" id="mc">Cancelar</button><button class="btn" id="mo">Aceptar</button></div>`, m => {
      const i = $("#mp", m); setTimeout(() => i.focus(), 50);
      $("#mc", m).onclick = () => { m.remove(); res(null); };
      $("#mo", m).onclick = () => { m.remove(); res(i.value); };
      i.onkeydown = e => { if (e.key === "Enter") { m.remove(); res(i.value); } };
    });
  });
}
function resetAutolock() {
  clearTimeout(S.lockTimer);
  const min = +S.user?.settings?.autolock || 0;
  if (S.key && min > 0) S.lockTimer = setTimeout(lockApp, min * 60000);
}
["pointerdown", "keydown"].forEach(ev => document.addEventListener(ev, () => S.key && resetAutolock(), { passive: true }));

/* ═════════════ Bloqueo / desbloqueo ═════════════ */
let lockMode = "unlock";
async function initLock() {
  paintWatermark();
  $("#ownerTag").textContent = `Uso personal exclusivo · ${OWNER} · ${LIC}`;
  const standalone = matchMedia("(display-mode: standalone)").matches || navigator.standalone;
  if (!standalone && /iphone|ipad|android/i.test(navigator.userAgent) && !$("#installHint")) {
    const h = document.createElement("div"); h.id = "installHint"; h.style.cssText = "max-width:320px;margin-top:14px;font-size:12px;color:#8b9bb0";
    h.textContent = "Consejo: abre LOBO-Q desde el ícono instalado (Safari → Compartir → Agregar a inicio, o Chrome → Instalar app), no desde el navegador interno de otras apps.";
    $("#lockForm").after(h);
  }
  if (!window.crypto || !crypto.subtle) { $("#lockMsg").textContent = "Abre LOBO-Q desde una dirección https (o instalada en pantalla de inicio). El cifrado no está disponible en este contexto."; $("#lockBtn").disabled = true; return; }
  if (!(await integrityOK())) { document.body.innerHTML = `<div style="padding:40px;text-align:center;color:#f2716b;font-family:sans-serif"><h2>Copia no autorizada</h2><p>La firma de propietario de LOBO-Q fue alterada. Esta aplicación es de uso personal exclusivo de su titular.</p></div>`; return; }
  S.meta = await DB.get("meta");
  if (!S.meta) {
    lockMode = "setup";
    $("#lockSub").textContent = "Configuración inicial · crea un PIN de 6 a 12 dígitos";
    $("#pin2").classList.remove("hidden");
    $("#lockBtn").textContent = "Crear PIN y comenzar";
    $("#lockRestore").classList.remove("hidden");
  } else {
    lockMode = "unlock";
    $("#lockSub").textContent = "Introduce tu PIN";
    $("#pin2").classList.add("hidden");
    $("#lockBtn").textContent = "Desbloquear";
    $("#lockRestore").classList.add("hidden");
  }
  setTimeout(() => $("#pin1").focus(), 100);
}
$("#lockForm").addEventListener("submit", async e => {
  e.preventDefault();
  const p1 = $("#pin1").value.trim(), p2 = $("#pin2").value.trim(), msg = $("#lockMsg");
  if (!/^\d{6,12}$/.test(p1)) { msg.textContent = "El PIN debe tener de 6 a 12 dígitos."; return; }
  $("#lockBtn").disabled = true; msg.textContent = "Procesando…";
  try {
    if (lockMode === "setup") {
      if (p1 !== p2) { msg.textContent = "Los PIN no coinciden."; return; }
      const salt = crypto.getRandomValues(new Uint8Array(16));
      S.key = await deriveKey(p1, salt);
      S.meta = { salt: b64(salt), iter: PBKDF2_ITER, check: await seal(S.key, { ok: "LOBO", lic: LIC }), created: Date.now(), owner: OWNER_SIG };
      await DB.set("meta", S.meta);
      S.user = defaultUser(); await saveVault();
      try { navigator.storage && navigator.storage.persist && navigator.storage.persist(); } catch {}
    } else {
      const key = await deriveKey(p1, unb64(S.meta.salt), S.meta.iter);
      try { const c = await open_(key, S.meta.check); if (c.ok !== "LOBO") throw 0; } catch { msg.textContent = "PIN incorrecto."; await new Promise(r => setTimeout(r, 900)); return; }
      S.key = key;
      const v = await DB.get("vault");
      S.user = v ? await open_(key, v) : defaultUser();
      S.user.settings = { ...defaultUser().settings, ...S.user.settings };
    }
    $("#pin1").value = $("#pin2").value = ""; msg.textContent = "";
    enterApp();
  } catch (err) { msg.textContent = "Error: " + err.message; }
  finally { $("#lockBtn").disabled = false; }
});
$("#lockRestore").onclick = () => $("#fileRestore").click();
function lockApp() {
  S.key = null; S.user = null; S.index = null; S.session = { lastQuery: "", lastLang: "es", lastResults: [], lastAnswer: null, history: [], topic: null, suggest: [] };
  $("#msgs").innerHTML = ""; $("#app").classList.add("hidden"); $("#lock").classList.remove("hidden");
  initLock();
}
$("#btnLock").onclick = lockApp;

function enterApp() {
  $("#lock").classList.add("hidden"); $("#app").classList.remove("hidden");
  $("#hdrSub").textContent = `Uso personal · ${OWNER}`;
  buildIndex(); renderChips(); updateBadge(); resetAutolock();
  if (!$("#msgs").children.length) addMsg("bot", greetText("es"));
  backupReminder();
  showView("vChat");
  let crashed = false; try { crashed = localStorage.getItem("loboq_llm_busy") === "1"; localStorage.removeItem("loboq_llm_busy"); } catch {}
  if (crashed && S.user.settings.engine === "neural") {
    S.user.settings.engine = "local"; saveVault(); updateBadge();
    addMsg("bot", "⚠️ La última vez la app se cerró mientras usaba el **motor neuronal**; probablemente el teléfono se quedó sin memoria. Lo desactivé y volví al motor **local**. Si quieres reintentarlo, en Ajustes elige el modelo ligero de 0.5B.");
  } else if (S.user.settings.engine === "neural" && "gpu" in navigator && !S.llm) loadLLM().then(updateBadge).catch(() => {});
}
function backupReminder() {
  const days = (Date.now() - (S.user.lastBackup || 0)) / 86400000;
  if (S.user.items.length && days > 7) setTimeout(() => toast("🐺 Han pasado más de 7 días sin respaldo. Ve a Ajustes → Exportar respaldo.", 5000), 1200);
}

/* ═════════════ Navegación ═════════════ */
$$("nav button").forEach(b => b.onclick = () => showView(b.dataset.v));
function showView(id) {
  $$(".view").forEach(v => v.classList.toggle("hidden", v.id !== id));
  $$("nav button").forEach(b => b.classList.toggle("on", b.dataset.v === id));
  if (id === "vTrain") renderTrain();
  if (id === "vLib") renderLib();
  if (id === "vSet") renderSet();
}
function updateBadge() { const on = S.user.settings.engine === "neural" && S.llm; const b = $("#engineBadge"); b.textContent = on ? "NEURONAL" : "LOCAL"; b.classList.toggle("on", !!on); }

/* ═════════════ Chat ═════════════ */
const WOLF_AV = `<svg><use href="#wolf"/></svg>`;
function addMsg(who, mdText, opts = {}) {
  const el = document.createElement("div"); el.className = "msg " + (who === "me" ? "me" : "bot");
  el.innerHTML = `<div class="av">${who === "me" ? '<svg viewBox="0 0 24 24" fill="none" stroke="#c3ccd8" stroke-width="2"><circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/></svg>' : WOLF_AV}</div><div class="bub"></div>`;
  const bub = $(".bub", el);
  if (who === "me") bub.textContent = mdText; else setBub(bub, mdText);
  if (opts.actions) { const a = document.createElement("div"); a.className = "acts"; opts.actions.forEach(([t, fn]) => { const b = document.createElement("button"); b.className = "btn sec sm"; b.textContent = t; b.onclick = fn; a.appendChild(b); }); bub.appendChild(a); }
  $("#msgs").appendChild(el); scrollMsgs(); return bub;
}
function setBub(bub, text) {
  const [main, src] = text.split("\n<<SRC>>");
  bub.innerHTML = md(main) + (src ? `<div class="src">${esc(src)}</div>` : "");
}
function scrollMsgs() { const m = $("#msgs"); m.scrollTop = m.scrollHeight; }
function typing() { return addMsg("bot", ""); }

async function send(text) {
  text = (text || "").trim(); if (!text) return;
  addMsg("me", text);
  $("#q").value = ""; autoGrow();
  const lang = replyLang(text);
  const bub = typing(); bub.innerHTML = '<span class="typing"><span></span><span></span><span></span></span>';
  await new Promise(r => setTimeout(r, 120));
  if (lang === "other") { setBub(bub, ONLY_ES_EN); return; }
  S.session.lastLang = lang;
  const intent = intentOf(text);
  try {
    let out;
    const useNeural = S.user.settings.engine === "neural" && S.llm && !["greet", "thanks", "about", "help", "analyzeHint", "checklist", "ncwrite", "howareyou", "bye", "creator", "learn"].includes(intent) && !isDocExplain(text);
    if (useNeural) out = await answerNeural(text, lang, bub);
    else out = answerLocal(text, lang, intent);
    setBub(bub, out);
    const copyBtn = document.createElement("div"); copyBtn.className = "acts";
    copyBtn.innerHTML = `<button class="btn sec sm">${lang === "en" ? "Copy" : "Copiar"}</button>`;
    copyBtn.firstChild.onclick = () => { navigator.clipboard?.writeText(out.replace("\n<<SRC>>", "\n") + `\n— LOBO-Q · ${LIC}`).then(() => toast(lang === "en" ? "Copied" : "Copiado")); };
    bub.appendChild(copyBtn);
    const sg = S.session.suggest || [];
    if (sg.length) {
      const box = document.createElement("div"); box.className = "sugg";
      sg.forEach(t => { const c = document.createElement("button"); c.className = "chip"; c.textContent = t; c.onclick = () => send(t); box.appendChild(c); });
      bub.appendChild(box);
    }
  } catch (err) {
    if (err.message === "degenerate") {
      S.degenerateCount = (S.degenerateCount || 0) + 1;
      let note = lang === "en" ? "The neural engine produced garbled text, so I'm showing the local engine's answer." : "El motor neuronal empezó a generar texto incoherente, así que te muestro la respuesta del motor local.";
      if (S.degenerateCount >= 2) { S.user.settings.engine = "local"; saveVault(); updateBadge(); note += lang === "en" ? " It happened twice, so I switched to **Local**." : " Pasó dos veces, así que cambié a motor **Local**. Puedes probar el modelo \"0.5B estable\" en Ajustes."; }
      setBub(bub, answerLocal(text, lang, intent) + `\n\n_⚠️ ${note}_`);
    } else
    setBub(bub, answerLocal(text, lang, intent) + `\n\n_(${lang === "en" ? "Neural engine failed; local answer shown" : "El motor neuronal falló; se muestra respuesta local"}: ${esc(err.message)})_`);
  }
  scrollMsgs();
}
function autoGrow() { const q = $("#q"); q.style.height = "auto"; q.style.height = Math.min(140, q.scrollHeight) + "px"; }
$("#q").addEventListener("input", autoGrow);
$("#q").addEventListener("keydown", e => { if (e.key === "Enter" && !e.shiftKey && !/iphone|android/i.test(navigator.userAgent)) { e.preventDefault(); send($("#q").value); } });
$("#btnSend").onclick = () => send($("#q").value);
function renderChips() {
  const chips = ["¿Qué cambió en ISO 9001:2026?", "Checklist de auditoría 8.5.2", "Redacta una no conformidad: certificado del lote 4512 sin firma de liberación", "Principios de auditoría ISO 19011", "Niveles de madurez ISO 9004", "Diferencia entre corrección y acción correctiva", "What does clause 7.1.5.2 require?"];
  $("#chips").innerHTML = chips.map(c => `<button class="chip">${esc(c)}</button>`).join("");
  $$("#chips .chip").forEach(b => b.onclick = () => send(b.textContent));
}

/* Adjuntar documento para análisis (no se guarda) */
$("#btnAttach").onclick = () => $("#fileChat").click();
$("#fileChat").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  const lang = S.user.settings.lang === "en" ? "en" : (S.session.lastLang || "es");
  addMsg("me", `📎 ${f.name}`);
  const bub = typing();
  const prog = (t, p) => bub.innerHTML = `${esc(t)}<div class="prog"><i style="width:${Math.round((p || 0) * 100)}%"></i></div>`;
  try {
    let ex = await extractFile(f, prog);
    if (ex.scanned) {
      bub.innerHTML = md(lang === "en" ? "This PDF looks **scanned** (no selectable text). I can run OCR on the device; it may take a while for many pages." : "Este PDF parece **escaneado** (sin texto seleccionable). Puedo aplicar OCR en el dispositivo; puede tardar si tiene muchas páginas.");
      const a = document.createElement("div"); a.className = "acts";
      a.innerHTML = `<button class="btn sm">${lang === "en" ? "Run OCR" : "Aplicar OCR"}</button>`;
      bub.appendChild(a);
      a.firstChild.onclick = async () => { try { ex = await ocrPdf(ex, prog); showAnalysis(bub, ex, lang); } catch (err) { setBub(bub, "OCR: " + err.message); } };
      return;
    }
    showAnalysis(bub, ex, lang);
  } catch (err) { setBub(bub, (lang === "en" ? "Could not read the file: " : "No pude leer el archivo: ") + err.message); }
};
function showAnalysis(bub, ex, lang) {
  if (ex.pages.reduce((a, p) => a + p.text.trim().length, 0) < 20) { setBub(bub, lang === "en" ? "I couldn't recognize readable text in this file (blank page or very low image quality)." : "No reconocí texto legible en este archivo (página en blanco o imagen de muy baja calidad)."); return; }
  const rep = analyzeDocument(ex, lang);
  setBub(bub, rep.md);
  const a = document.createElement("div"); a.className = "acts";
  const b1 = document.createElement("button"); b1.className = "btn sm"; b1.textContent = lang === "en" ? "Export report" : "Exportar informe";
  b1.onclick = () => download(`LOBO-Q_informe_${ex.name.replace(/\.[^.]+$/, "")}.html`, reportHTML(rep), "text/html");
  const b2 = document.createElement("button"); b2.className = "btn sec sm"; b2.textContent = lang === "en" ? "Train with this document" : "Entrenar con este documento";
  b2.onclick = async () => { if (!confirm(lang === "en" ? "Add this document to the training base?" : "¿Agregar este documento a la base de entrenamiento?")) return; const n = addDocToTraining(ex, "Documento propio"); await saveVault(); buildIndex(); toast(`${n} fragmentos agregados al entrenamiento`); };
  a.append(b1, b2); bub.appendChild(a); scrollMsgs();
}

/* ═════════════ Entrenamiento (única vía para aprender) ═════════════ */
let trainTab = "nota";
function chunkPages(pages, size = 1100) {
  const out = [];
  for (const p of pages) {
    const paras = p.text.split(/\n{1,}/).map(s => s.trim()).filter(Boolean);
    let buf = "";
    for (const para of paras) {
      if ((buf + " " + para).length > size && buf.length > 200) { out.push({ page: p.n, text: buf.trim() }); buf = ""; }
      buf += (buf ? "\n" : "") + para;
    }
    if (buf.trim().length > 40) out.push({ page: p.n, text: buf.trim() });
  }
  return out;
}
function addDocToTraining(ex, tema) {
  const grp = uid();
  const chunks = chunkPages(ex.pages);
  for (const ch of chunks) {
    const m = ch.text.match(/^\s*(\d{1,2}(?:\.\d{1,2}){0,3})\s+([^\n]{3,80})/);
    S.user.items.push({ id: uid(), grp, type: "doc", src: ex.name, page: ch.page, n: tema || "Documento", c: m && m[1].includes(".") ? m[1] : "", t: m ? m[2].trim() : `${ex.name} p.${ch.page}`, k: "", es: ch.text, active: true, created: Date.now() });
  }
  return chunks.length;
}
function renderTrain() {
  const v = $("#vTrain");
  const items = S.user.items;
  const docs = {}; items.filter(i => i.grp).forEach(i => { (docs[i.grp] ||= { src: i.src, n: i.n, count: 0, active: i.active !== false, created: i.created, pack: !!i.pack }).count++; });
  const singles = items.filter(i => !i.grp).sort((a, b) => b.created - a.created);
  v.innerHTML = `
  <div class="card"><h2>Entrenamiento</h2>
    <p class="note">Esta es la única forma en que LOBO-Q aprende. El chat <b>nunca</b> modifica esta base. Todo queda cifrado en el dispositivo.</p>
    <div class="seg"><button data-t="nota">Nota / tema</button><button data-t="qa">Pregunta-respuesta</button><button data-t="doc">Documento</button><button data-t="pack">Paquete</button></div>
    <div id="tForm"></div>
  </div>
  <div class="card"><h2>Lo que he aprendido <span class="tag ice">${items.length}</span></h2>
    <input class="inp" id="tSearch" placeholder="Buscar en mi entrenamiento…">
    <div class="list" id="tList"></div>
  </div>`;
  $$(".seg button", v).forEach(b => { b.classList.toggle("on", b.dataset.t === trainTab); b.onclick = () => { trainTab = b.dataset.t; renderTrain(); }; });
  const f = $("#tForm", v);
  const temaSel = `<label class="f">Norma o tema</label><input class="inp" id="tN" list="temas" placeholder="Ej. ISO 14001:2015, ISO/IEC 17025, Procedimientos CEYPABASA"><datalist id="temas">${[...new Set(["ISO 9001:2026", "ISO 19011:2018", "ISO 9004:2018", "ISO 14001:2015", "ISO 45001:2018", "ISO/IEC 17025:2017", "ISO 31000:2018", "NOM", "TAPPI", ...items.map(i => i.n)])].map(t => `<option value="${esc(t)}">`).join("")}</datalist>`;
  if (trainTab === "nota") {
    f.innerHTML = `${temaSel}<div class="row"><div><label class="f">Cláusula (opcional)</label><input class="inp" id="tC" placeholder="Ej. 6.1.2"></div></div>
      <label class="f">Título</label><input class="inp" id="tT" placeholder="Ej. Requisitos de calibración de micrómetros">
      <label class="f">Contenido (en tus palabras)</label><textarea class="inp" id="tE" placeholder="Escribe o pega el conocimiento que quieres que LOBO-Q use…"></textarea>
      <label class="f">Palabras clave (opcional)</label><input class="inp" id="tK" placeholder="sinónimos, siglas, términos en inglés">
      <div class="row" style="margin-top:12px"><button class="btn" id="tSave">Guardar en mi base</button></div>`;
    $("#tSave").onclick = async () => {
      const it = { id: uid(), type: "nota", n: $("#tN").value.trim() || "Tema propio", c: $("#tC").value.trim(), t: $("#tT").value.trim(), es: $("#tE").value.trim(), k: $("#tK").value.trim(), active: true, created: Date.now() };
      if (!it.t || it.es.length < 10) return toast("Agrega título y contenido.");
      S.user.items.push(it); await saveVault(); buildIndex(); toast("Aprendido ✔"); renderTrain();
    };
  } else if (trainTab === "qa") {
    f.innerHTML = `${temaSel}<label class="f">Pregunta</label><input class="inp" id="tQ" placeholder="Ej. ¿Cada cuándo se calibra la báscula de recepción?">
      <label class="f">Respuesta que debe dar LOBO-Q</label><textarea class="inp" id="tA" placeholder="Respuesta exacta…"></textarea>
      <div class="row" style="margin-top:12px"><button class="btn" id="tSave">Guardar pregunta-respuesta</button></div>`;
    $("#tSave").onclick = async () => {
      const it = { id: uid(), type: "qa", n: $("#tN").value.trim() || "Pregunta-respuesta", qq: $("#tQ").value.trim(), a: $("#tA").value.trim(), t: $("#tQ").value.trim(), es: $("#tA").value.trim(), active: true, created: Date.now() };
      if (!it.qq || !it.a) return toast("Escribe pregunta y respuesta.");
      S.user.items.push(it); await saveVault(); buildIndex(); toast("Aprendido ✔"); renderTrain();
    };
  } else if (trainTab === "pack") {
    f.innerHTML = `<p class="note">Un <b>paquete</b> (.json) agrega de una vez muchas preguntas-respuestas (con varias formas de preguntar) y notas. Si importas de nuevo un paquete con el mismo nombre, se reemplaza su versión anterior.</p>
      <div class="row"><button class="btn" id="pPick">Elegir paquete .json</button></div><div id="pProg"></div>
      <input type="file" id="pFile" class="hidden" accept=".json,application/json">`;
    $("#pPick").onclick = () => $("#pFile").click();
    $("#pFile").onchange = async e => {
      const file = e.target.files[0]; e.target.value = ""; if (!file) return;
      const pr = $("#pProg");
      try {
        const data = JSON.parse(await file.text());
        if (!data.lobo_pack || !Array.isArray(data.items)) throw new Error("El archivo no es un paquete de LOBO-Q.");
        const name = String(data.nombre || file.name).slice(0, 80);
        const before = S.user.items.length;
        S.user.items = S.user.items.filter(i => !(i.pack && i.src === name));
        const replaced = before - S.user.items.length;
        const grp = uid(), now = Date.now(); let n = 0;
        for (const it of data.items) {
          const base = { id: uid(), grp, pack: true, src: name, n: String(it.tema || name).slice(0, 60), c: String(it.clausula || ""), k: String(it.claves || ""), active: true, created: now };
          if (it.tipo === "qa" && Array.isArray(it.preguntas) && it.preguntas.length && it.respuesta) {
            const qs = it.preguntas.map(String).filter(Boolean);
            S.user.items.push({ ...base, type: "qa", qq: qs[0], qv: qs.join(" | "), a: String(it.respuesta), ae: it.respuesta_en ? String(it.respuesta_en) : "", t: qs[0], es: String(it.respuesta) }); n++;
          } else if (it.tipo === "nota" && it.titulo && it.contenido) {
            S.user.items.push({ ...base, type: "nota", t: String(it.titulo), es: String(it.contenido), en: it.contenido_en ? String(it.contenido_en) : "" }); n++;
          }
        }
        if (!n) throw new Error("El paquete no contiene elementos válidos.");
        await saveVault(); buildIndex();
        toast(`📦 ${n} elementos aprendidos de "${name}"${replaced ? " (versión anterior reemplazada)" : ""}`); renderTrain();
      } catch (err) { pr.innerHTML = `<p class="note" style="color:var(--bad)">${esc(err.message)}</p>`; }
    };
  } else {
    f.innerHTML = `${temaSel}<p class="note">PDF, Word (.docx), TXT o foto. Los PDF escaneados se pueden leer con OCR en el dispositivo (lento). El texto se divide en fragmentos y se cifra.</p>
      <div class="row"><button class="btn" id="tPick">Elegir documento</button></div><div id="tProg"></div>
      <input type="file" id="tFile" class="hidden" accept=".pdf,.docx,.txt,.md,.csv,image/*">`;
    $("#tPick").onclick = () => $("#tFile").click();
    $("#tFile").onchange = async e => {
      const file = e.target.files[0]; e.target.value = ""; if (!file) return;
      const pr = $("#tProg"); const prog = (t, p) => pr.innerHTML = `<p class="note">${esc(t)}</p><div class="prog"><i style="width:${Math.round((p || 0) * 100)}%"></i></div>`;
      try {
        let ex = await extractFile(file, prog);
        if (ex.scanned) {
          if (!confirm("El PDF parece escaneado. ¿Aplicar OCR en el dispositivo? (puede tardar varios minutos)")) { pr.innerHTML = ""; return; }
          ex = await ocrPdf(ex, prog);
        }
        const n = addDocToTraining(ex, $("#tN").value.trim() || "Documento");
        if (!n) { pr.innerHTML = `<p class="note">No se encontró texto legible.</p>`; return; }
        await saveVault(); buildIndex(); toast(`${n} fragmentos aprendidos de ${ex.name}`); renderTrain();
      } catch (err) { pr.innerHTML = `<p class="note" style="color:var(--bad)">${esc(err.message)}</p>`; }
    };
  }
  const list = $("#tList", v);
  const draw = (filter = "") => {
    const fn = norm(filter);
    const rows = [];
    for (const [g, d] of Object.entries(docs)) if (!fn || norm(d.src + " " + d.n).includes(fn)) rows.push(`<div class="it"><div class="b"><b>${d.pack ? "📦" : "📄"} ${esc(d.src)}</b><small><span class="tag">${esc(d.n)}</span>${d.count} ${d.pack ? "elementos" : "fragmentos"} · ${fmtDate(d.created)}</small></div><label class="sw"><input type="checkbox" data-g="${g}" ${d.active ? "checked" : ""}><span></span></label><button class="btn bad sm" data-dg="${g}">✕</button></div>`);
    for (const i of singles) if (!fn || norm(i.t + " " + i.es + " " + i.n).includes(fn)) rows.push(`<div class="it"><div class="b"><b>${i.type === "qa" ? "❓ " : "📝 "}${esc(i.t)}</b><small><span class="tag">${esc(i.n)}</span>${i.c ? "§" + esc(i.c) + " · " : ""}${fmtDate(i.created)}</small><div class="pv">${esc(i.type === "qa" ? i.a : i.es)}</div></div><label class="sw"><input type="checkbox" data-i="${i.id}" ${i.active !== false ? "checked" : ""}><span></span></label><button class="btn bad sm" data-di="${i.id}">✕</button></div>`);
    list.innerHTML = rows.join("") || `<p class="note">Aún no me has enseñado nada propio. Mi base inicial cubre ISO 9001:2026, 19011, 9004 y práctica de auditoría.</p>`;
    $$("input[data-g]", list).forEach(c => c.onchange = async () => { S.user.items.forEach(i => { if (i.grp === c.dataset.g) i.active = c.checked; }); await saveVault(); buildIndex(); });
    $$("input[data-i]", list).forEach(c => c.onchange = async () => { const it = S.user.items.find(i => i.id === c.dataset.i); it.active = c.checked; await saveVault(); buildIndex(); });
    $$("button[data-dg]", list).forEach(b => b.onclick = async () => { if (!confirm("¿Eliminar este documento o paquete del entrenamiento?")) return; S.user.items = S.user.items.filter(i => i.grp !== b.dataset.dg); await saveVault(); buildIndex(); renderTrain(); });
    $$("button[data-di]", list).forEach(b => b.onclick = async () => { if (!confirm("¿Eliminar este elemento?")) return; S.user.items = S.user.items.filter(i => i.id !== b.dataset.di); await saveVault(); buildIndex(); renderTrain(); });
  };
  draw(); $("#tSearch", v).oninput = e => draw(e.target.value);
}

/* ═════════════ Biblioteca (base inicial) ═════════════ */
function renderLib() {
  const v = $("#vLib");
  const kb = window.LOBO_KB || [];
  const groups = [...new Set(kb.map(e => e.n))];
  const on = S.user.settings.baseOn;
  v.innerHTML = `<div class="card"><h2>Biblioteca base</h2><p class="note">${kb.length} fichas parafraseadas por LOBO-Q (no reproducen el texto oficial de las normas). Desactiva un grupo si no quieres que se use en las respuestas.</p><input class="inp" id="lSearch" placeholder="Buscar cláusula o tema…"></div><div id="lBody"></div>`;
  const draw = (f = "") => {
    const fn = norm(f);
    $("#lBody").innerHTML = groups.map(g => {
      const ents = kb.filter(e => e.n === g && (!fn || norm(e.t + " " + e.c + " " + e.k + " " + e.es).includes(fn)));
      if (!ents.length) return "";
      return `<div class="row lib-grp" style="justify-content:space-between"><span style="flex:1">${esc(g)} · ${ents.length}</span><label class="sw" style="flex:0 0 44px"><input type="checkbox" data-n="${esc(g)}" ${on[g] !== false ? "checked" : ""}><span></span></label></div>` +
        ents.map(e => `<details class="ent"><summary>${e.c ? `<span class="tag ice">§${esc(e.c)}</span>` : ""}<b>${esc(e.t)}</b></summary><div class="body"><p>${esc(e.es)}</p>${e.ev ? `<p><b>Evidencia típica:</b> ${esc(e.ev)}</p>` : ""}${e.q ? `<p><b>Pregunta de auditoría:</b> ${esc(e.q)}</p>` : ""}<p style="color:var(--mut)"><i>EN:</i> ${esc(e.en || "")}</p><button class="btn sec sm" data-ask="${esc(e.t)}">Preguntar en el chat</button></div></details>`).join("");
    }).join("");
    $$("input[data-n]", v).forEach(c => c.onchange = async () => { S.user.settings.baseOn[c.dataset.n] = c.checked; await saveVault(); buildIndex(); });
    $$("button[data-ask]", v).forEach(b => b.onclick = () => { showView("vChat"); send(b.dataset.ask); });
  };
  draw(); $("#lSearch").oninput = e => draw(e.target.value);
}

/* ═════════════ Ajustes ═════════════ */
function renderSet() {
  const v = $("#vSet"), st = S.user.settings;
  const gpu = "gpu" in navigator;
  v.innerHTML = `
  <div class="card"><h2>Licencia y propietario</h2>
    <div class="kv"><span>Propietario</span><span>${esc(OWNER)}</span></div>
    <div class="kv"><span>Licencia</span><span>${LIC}</span></div>
    <div class="kv"><span>Versión</span><span>${APP.name} ${APP.ver}</span></div>
    <div class="kv"><span>Creado en este equipo</span><span>${fmtDate(S.meta.created)}</span></div>
    <div class="kv"><span>Elementos entrenados</span><span>${S.user.items.length}</span></div>
  </div>
  <div class="card"><h2>Idioma de respuesta</h2>
    <p class="note">LOBO-Q solo conversa en español o inglés. En automático responde en el idioma de tu pregunta.</p>
    <select class="inp" id="sLang"><option value="auto">Automático</option><option value="es">Siempre español</option><option value="en">Always English</option></select>
  </div>
  <div class="card"><h2>Conversación</h2>
    <label class="f">Estilo de respuesta</label>
    <select class="inp" id="sStyle"><option value="breve">Breve (directo al punto)</option><option value="normal">Normal</option><option value="detallado">Detallado (más contexto)</option></select>
    <div class="row" style="margin-top:12px;justify-content:space-between"><span style="flex:1;font-size:14px">Sugerencias de seguimiento bajo cada respuesta</span><label class="sw" style="flex:0 0 44px"><input type="checkbox" id="sSugg"><span></span></label></div>
    <p class="note">LOBO-Q recuerda el tema de la conversación mientras la app está desbloqueada (para preguntas como "dame un ejemplo" o "¿cómo lo audito?"), pero no lo guarda ni aprende de él.</p>
  </div>
  <div class="card"><h2>Motor de respuesta</h2>
    <p class="note"><b>Local</b>: búsqueda semántica ligera sobre tu base; funciona sin conexión en cualquier teléfono. <b>Neuronal (experimental)</b>: modelo de lenguaje que corre en el teléfono con WebGPU para redactar con más naturalidad usando tu base como contexto. Se descarga una sola vez y luego funciona sin conexión.</p>
    <select class="inp" id="sEngine"><option value="local">Local (recomendado)</option><option value="neural">Neuronal en el dispositivo</option></select>
    <label class="f">Modelo neuronal</label><select class="inp" id="sModel">${Object.entries(MODELS).map(([k, t]) => `<option value="${k}">${t}</option>`).join("")}</select>
    <p class="note">WebGPU en este navegador: <b style="color:${gpu ? "var(--ok)" : "var(--warn)"}">${gpu ? "disponible" : "no disponible"}</b>${S.llm ? " · modelo cargado" : ""}</p>
    <div class="row"><button class="btn sec" id="sLoad" ${gpu ? "" : "disabled"}>${S.llm ? "Modelo listo ✔" : "Descargar / cargar modelo"}</button></div><div id="sProg"></div>
  </div>
  <div class="card"><h2>Respaldo y migración</h2>
    <p class="note">El archivo <b>.lobo</b> contiene todo tu entrenamiento y ajustes, cifrado con tu PIN. Sirve para pasar LOBO-Q a otro teléfono, tableta o computadora (iOS, Android, Windows, macOS o Linux). Guárdalo en iCloud, Google Drive o tu correo. Último respaldo: <b>${fmtDate(S.user.lastBackup)}</b>.</p>
    <div class="row"><button class="btn" id="sExport">Exportar respaldo</button><button class="btn sec" id="sImport">Importar respaldo</button></div>
  </div>
  <div class="card"><h2>Seguridad</h2>
    <label class="f">Bloqueo automático por inactividad</label>
    <select class="inp" id="sLock"><option value="0">Nunca</option><option value="2">2 minutos</option><option value="5">5 minutos</option><option value="15">15 minutos</option><option value="60">60 minutos</option></select>
    <div class="row" style="margin-top:12px"><button class="btn sec" id="sPin">Cambiar PIN</button></div>
  </div>
  <div class="card"><h2>Instalar en el teléfono</h2>
    <p class="note"><b>iPhone (Safari):</b> botón Compartir → “Agregar a pantalla de inicio”.<br><b>Android (Chrome):</b> menú ⋮ → “Instalar aplicación” o “Agregar a la pantalla principal”.<br>Una vez instalada funciona sin conexión.</p>
  </div>
  <div class="card"><h2>Zona de riesgo</h2><p class="note">Borra todo LOBO-Q de este dispositivo (entrenamiento, PIN y ajustes). Haz un respaldo antes.</p><button class="btn bad" id="sWipe">Borrar todo</button></div>
  <p class="note" style="text-align:center;color:var(--mut);font-size:11px">LOBO-Q · ${LIC} · Uso personal exclusivo de ${esc(OWNER)}. Prohibida su copia o distribución no autorizada.</p>`;
  $("#sStyle").value = st.style || "normal"; $("#sSugg").checked = st.suggest !== false;
  $("#sStyle").onchange = async e => { st.style = e.target.value; await saveVault(); };
  $("#sSugg").onchange = async e => { st.suggest = e.target.checked; await saveVault(); };
  $("#sLang").value = st.lang; $("#sEngine").value = st.engine; $("#sModel").value = st.model; $("#sLock").value = String(st.autolock);
  $("#sLang").onchange = async e => { st.lang = e.target.value; await saveVault(); };
  $("#sLock").onchange = async e => { st.autolock = +e.target.value; await saveVault(); resetAutolock(); };
  $("#sModel").onchange = async e => { st.model = e.target.value; S.llm = null; await saveVault(); renderSet(); };
  $("#sEngine").onchange = async e => { st.engine = e.target.value; await saveVault(); updateBadge(); if (st.engine === "neural" && !S.llm) toast("Carga el modelo para activar el motor neuronal."); };
  $("#sLoad").onclick = async () => {
    const pr = $("#sProg");
    try {
      await loadLLM(p => pr.innerHTML = `<p class="note">${esc(p.text || "")}</p><div class="prog"><i style="width:${Math.round((p.progress || 0) * 100)}%"></i></div>`);
      st.engine = "neural"; await saveVault(); updateBadge(); toast("Motor neuronal listo 🐺"); renderSet();
    } catch (err) { pr.innerHTML = `<p class="note" style="color:var(--bad)">No se pudo cargar el modelo. La primera descarga requiere internet (de preferencia Wi-Fi). Detalle: ${esc(err.message)}</p>`; }
  };
  $("#sExport").onclick = exportBackup;
  $("#sImport").onclick = () => $("#fileRestore").click();
  $("#sPin").onclick = changePin;
  $("#sWipe").onclick = async () => {
    const t = prompt('Escribe BORRAR para eliminar todo LOBO-Q de este dispositivo');
    if (t !== "BORRAR") return;
    await DB.clear(); S.meta = null; lockApp(); toast("LOBO-Q fue borrado de este dispositivo.");
  };
}

async function exportBackup() {
  const pin = await askPin("Confirma tu PIN", "El respaldo se cifra con tu PIN actual. Lo necesitarás para restaurarlo.");
  if (!pin) return;
  try {
    const key = await deriveKey(pin, unb64(S.meta.salt), S.meta.iter);
    await open_(key, S.meta.check);
    S.user.lastBackup = Date.now();
    const box = await seal(key, S.user);
    const file = { app: APP.name, fmt: APP.fmt, ver: APP.ver, owner: OWNER_SIG, lic: LIC, created: new Date().toISOString(), salt: S.meta.salt, iter: S.meta.iter, ...box };
    await saveVault();
    download(`LOBO-Q_respaldo_${new Date().toISOString().slice(0, 10)}.lobo`, JSON.stringify(file), "application/json");
    toast("Respaldo exportado 🐺");
    if ($("#vSet") && !$("#vSet").classList.contains("hidden")) renderSet();
  } catch { toast("PIN incorrecto."); }
}
$("#fileRestore").onchange = async e => {
  const f = e.target.files[0]; e.target.value = ""; if (!f) return;
  let data;
  try { data = JSON.parse(await f.text()); } catch { return toast("Archivo de respaldo no válido."); }
  if (data.app !== APP.name || data.owner !== OWNER_SIG || data.lic !== LIC) return toast("Este respaldo no pertenece a esta licencia de LOBO-Q.");
  const pin = await askPin("PIN del respaldo", "Introduce el PIN que tenías cuando creaste este respaldo.");
  if (!pin) return;
  let restored;
  try { const k = await deriveKey(pin, unb64(data.salt), data.iter); restored = await open_(k, data); }
  catch { return toast("PIN incorrecto para este respaldo."); }
  if (!S.key) {
    // Restauración en equipo nuevo: el PIN del respaldo se vuelve el PIN del equipo
    const k = await deriveKey(pin, unb64(data.salt), data.iter);
    S.meta = { salt: data.salt, iter: data.iter, check: await seal(k, { ok: "LOBO", lic: LIC }), created: Date.now(), owner: OWNER_SIG };
    await DB.set("meta", S.meta);
    S.key = k; S.user = restored; S.user.settings = { ...defaultUser().settings, ...S.user.settings };
    await saveVault(); toast("Respaldo restaurado en este equipo 🐺"); enterApp(); return;
  }
  const replace = confirm(`Respaldo con ${restored.items.length} elementos.\n\nAceptar = REEMPLAZAR tu base actual\nCancelar = COMBINAR (agregar lo que falte)`);
  if (replace) S.user = { ...restored, settings: { ...defaultUser().settings, ...restored.settings } };
  else { const ids = new Set(S.user.items.map(i => i.id)); restored.items.forEach(i => { if (!ids.has(i.id)) S.user.items.push(i); }); }
  await saveVault(); buildIndex(); toast("Respaldo importado ✔"); renderSet();
};
async function changePin() {
  const old = await askPin("PIN actual"); if (!old) return;
  try { const k = await deriveKey(old, unb64(S.meta.salt), S.meta.iter); await open_(k, S.meta.check); } catch { return toast("PIN incorrecto."); }
  const n1 = await askPin("Nuevo PIN", "De 6 a 12 dígitos"); if (!n1 || !/^\d{6,12}$/.test(n1)) return toast("PIN no válido.");
  const n2 = await askPin("Confirma el nuevo PIN"); if (n1 !== n2) return toast("No coinciden.");
  const salt = crypto.getRandomValues(new Uint8Array(16));
  S.key = await deriveKey(n1, salt);
  S.meta = { ...S.meta, salt: b64(salt), iter: PBKDF2_ITER, check: await seal(S.key, { ok: "LOBO", lic: LIC }) };
  await DB.set("meta", S.meta); await saveVault();
  toast("PIN actualizado. Exporta un nuevo respaldo.");
}

/* ═════════════ PWA ═════════════ */
if ("serviceWorker" in navigator && location.protocol === "https:") {
  const hadCtrl = !!navigator.serviceWorker.controller;
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").then(r => r.update()).catch(() => {}));
  let reloaded = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => { if (hadCtrl && !reloaded && !S.key) { reloaded = true; location.reload(); } else if (hadCtrl) toast("🐺 LOBO-Q se actualizó. Bloquea y vuelve a abrir para usar la nueva versión.", 5000); });
}

/* API mínima para pruebas automatizadas */
window.__LOBOQ = { qTokens, tokens, search: (q, k) => search(q, k), detectLang, intentOf, answerLocal: (q, l) => answerLocal(q, l || "es", intentOf(q)), analyzeDocument, md, state: S };

initLock();
})();
