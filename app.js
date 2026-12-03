/* LOBO-Q v1.0 · Asistente local de análisis documental de calidad
   Uso personal exclusivo de Brando de Jesús Villalobos Villalobos.
   Todo el procesamiento ocurre en el dispositivo. El chat NO modifica la base de conocimiento. */
(() => {
"use strict";

/* ═════════════ Identidad, licencia e integridad ═════════════ */
const APP = { name: "LOBO-Q", ver: "1.0.0", fmt: 1 };
const OWNER = "Brando de Jesús Villalobos Villalobos";
const OWNER_SIG = "4b2c83e9fdbe9dfda2ca5f923fd8b04ea8f946a1da69709221c1e3cdbcece1cd";
const LIC = "LQ-BJVV-" + OWNER_SIG.slice(0, 8).toUpperCase();
const PBKDF2_ITER = 250000;
const MODELS = {
  "Qwen2.5-1.5B-Instruct-q4f16_1-MLC": "Qwen 2.5 · 1.5B (≈1 GB, mejor calidad)",
  "Qwen2.5-0.5B-Instruct-q4f16_1-MLC": "Qwen 2.5 · 0.5B (≈400 MB, más ligero)"
};
const CDN = {
  pdf: "lib/pdf.min.js",
  pdfWorker: "lib/pdf.worker.min.js",
  jszip: "lib/jszip.min.js",
  tess: "lib/tesseract.min.js",
  tessWorker: "lib/ocr/worker.min.js",
  tessCore: "lib/ocr/",
  tessLang: "lib/ocr/lang",
  webllm: "lib/web-llm.js"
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
  session: { lastQuery: "", lastLang: "es", lastResults: [], lastAnswer: null, history: [] },
  llm: null, llmLoading: false,
  lockTimer: null
};
const defaultUser = () => ({
  items: [], created: Date.now(), lastBackup: 0,
  settings: { lang: "auto", engine: "local", autolock: 5, model: Object.keys(MODELS)[0], baseOn: { "ISO 9001:2026": true, "ISO 19011:2018": true, "ISO 9004:2018": true, "ISO 9000:2015": true, "Práctica de auditoría": true, "Práctica documental": true, "Aplicación papelera": true } }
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
  "the of and to in is are was were be been it its this that these those for on with as by at from or an a do does did can could would should will what which who whom how why when where about into than then them they their there here you your i me my we our please tell explain show give iso norma standard clausula clause apartado requiere require requires pide exige dice says").split(/\s+/));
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
  es: "de la que el en y los se del las un por con una su para es al lo como mas pero sus le ya fue este ha porque esta son entre cuando muy sin sobre tambien hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese eso ante ellos esto antes algunos unos yo otro otras otra el tanto esa estos mucho nada cual poco ella estar estas algo como cual dime explica hola gracias puedes requisito norma clausula auditoria calidad necesito redacta haz dame cuales debe".split(" "),
  en: "the of and to in is you that it was for on are as with they at be this have from or one had by but not what all were we when your can said there an each which she do how their if will up other about out many then them these so some would make like into has more could people than been who its now did get come made may hello hi thanks please explain tell write audit quality requirement clause give list should does".split(" "),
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
  add(d.es); add(d.en); add(d.ev); add(d.q); add(d.qq, 3); add(d.a);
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
}
function search(query, k = 6) {
  if (!S.index) buildIndex();
  const { rows, df, N, avg } = S.index;
  const qt = tokens(query, { expandClause: false });
  const qset = [...new Set(qt)];
  const qClauses = clausesIn(query);
  const qn = norm(query);
  const k1 = 1.4, b = 0.75;
  const res = [];
  for (const r of rows) {
    let s = 0;
    for (const w of qset) {
      const f = r.tf.get(w); if (!f) continue;
      const n = df.get(w) || 0;
      const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
      s += idf * (f * (k1 + 1)) / (f + k1 * (1 - b + b * r.len / avg));
    }
    const d = r.d;
    const qw = qset.filter(w => !w.startsWith("§") && !/^\d+$/.test(w));
    if (s > 0 && qw.length) s += 3.5 * qw.filter(w => r.tt.has(w)).length / qw.length;
    for (const c of qClauses) {
      if (d.c === c) s += 9; else if (d.c && (d.c.startsWith(c + ".") || c.startsWith(d.c + "."))) s += 3;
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
  const renderTbl = t => { const [h, , ...body] = t; const cells = r => r.replace(/^\||\|$/g, "").split("|").map(c => inline(c.trim())); return `<div class="tw"><table><tr>${cells(h).map(c => `<th>${c}</th>`).join("")}</tr>${body.map(r => `<tr>${cells(r).map(c => `<td>${c}</td>`).join("")}</tr>`).join("")}</table></div>`; };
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
function intentOf(q) {
  const n = norm(q).trim();
  if (/^(hola|buen(os|as)( dias| tardes| noches)?|que tal|hi|hello|hey|good (morning|afternoon|evening))\b[\s!.,?]*$/.test(n) || (/^(hola|hi|hello|hey)\b/.test(n) && n.split(/\s+/).length <= 3)) return "greet";
  if (/^(gracias|muchas gracias|thanks|thank you|thx)\b/.test(n)) return "thanks";
  if (/(que puedes hacer|como funcionas|ayuda\b|what can you do|^help\b|how do you work)/.test(n)) return "help";
  if (/(quien eres|who are you|tu nombre|your name)/.test(n)) return "about";
  if (/(en ingles|in english|translate.*english|traduce.*ingles)/.test(n) && n.split(/\s+/).length <= 6) return "toEN";
  if (/(en espanol|in spanish|traduce.*espanol)/.test(n) && n.split(/\s+/).length <= 6) return "toES";
  if (/^(y )?(mas|more|ampl|detall|profundiza|go deeper|tell me more|continua|sigue)\b/.test(n)) return "more";
  if (/(check ?list|lista de verificacion|preguntas de auditoria|preguntas para auditar|audit questions|questions to audit|que preguntar)/.test(n)) return "checklist";
  if (/(redact|escrib|elabora|write|draft|formula).{0,40}(no ?conformidad|hallazgo|nonconformit|finding|\bnc\b)/.test(n)) return "ncwrite";
  if (/(diferencia|diferencias|compara|comparar|comparacion|\bvs\.?\b|versus|difference|compare|que cambio|que cambia|cambios? (de|en|entre)|what changed|changes in)/.test(n)) return "compare";
  if (/(analiza|analizar|analyze|analyse|revisa (este|mi) documento|review (this|my) document)/.test(n) && n.split(/\s+/).length < 8) return "analyzeHint";
  if (/^(que es|que son|que significa|define|definicion|what is|what are|what does|meaning of)\b/.test(n)) return "define";
  return "general";
}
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
  return `\n<<SRC>>${T.src}: ` + uniq.slice(0, 4).map(d => `${label(d)} (${d.origin === "user" ? T.mine : T.base})`).join(" · ");
}
function bodyOf(d, lang) {
  if (d.type === "qa") return d.a;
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

function answerLocal(query, lang, intent) {
  const T = L10N[lang];
  const sess = S.session;
  if (intent === "greet" || intent === "help") return greetText(lang);
  if (intent === "thanks") return lang === "en" ? "You're welcome. Anything else on quality or audits?" : "Con gusto. ¿Algo más sobre calidad o auditoría?";
  if (intent === "about") return lang === "en"
    ? `I'm **LOBO-Q** v${APP.ver}, a local assistant for quality document analysis based on ISO standards. Personal license **${LIC}** for ${OWNER}.`
    : `Soy **LOBO-Q** v${APP.ver}, asistente local de análisis documental basado en normas ISO. Licencia personal **${LIC}** de ${OWNER}.`;
  if (intent === "analyzeHint") return lang === "en" ? "Tap the 📎 button and choose the document (PDF, DOCX, TXT or a photo). I'll review its structure, ISO 9001 coverage and wording, and give you a findings matrix." : "Toca el botón 📎 y elige el documento (PDF, DOCX, TXT o una foto). Revisaré su estructura, cobertura ISO 9001 y redacción, y te entregaré una matriz de hallazgos.";

  // Seguimiento contextual (solo de esta sesión; nada se guarda)
  let q = query;
  if ((intent === "toEN" || intent === "toES") && sess.lastQuery) return answerLocal(sess.lastQuery, intent === "toEN" ? "en" : "es", intentOf(sess.lastQuery));
  if (intent === "more" && sess.lastResults.length > 1) {
    const extra = sess.lastResults.slice(1, 4);
    let out = lang === "en" ? "### More on the topic\n" : "### Más sobre el tema\n";
    for (const r of extra) out += `#### ${titleOf(r.d, lang)} (${label(r.d)})\n${r.d.origin === "user" && r.d.type === "doc" ? bestSentences(bodyOf(r.d, lang), tokens(sess.lastQuery), 3) : bodyOf(r.d, lang)}\n`;
    return out + sourcesLine(extra, lang);
  }
  const qtok0 = tokens(q).filter(t => !t.startsWith("§"));
  if (qtok0.length <= 2 && !clausesIn(q).length && sess.lastQuery && intent === "general") {
    const own = search(q, 1);
    const follow = /(ejemplo|example|evidencia|evidence|pregunta|question|registro|record|indicador|indicator|aplica|apply|papel|paper)/.test(norm(q));
    if ((own.length && own[0].s < 4) || follow) q = sess.lastQuery + " " + q;
  }

  const results = search(q, 8);
  sess.lastResults = results; sess.lastQuery = q;
  if (!results.length || results[0].s < 2.5) return T.none;
  const qtok = tokens(q);

  // Pregunta-respuesta entrenada con alta coincidencia
  const qa = results.find(r => r.d.type === "qa");
  if (qa) {
    const a = new Set(tokens(qa.d.qq)), bq = new Set(qtok);
    const inter = [...a].filter(x => bq.has(x)).length;
    if (inter / Math.max(1, Math.min(a.size, bq.size)) >= 0.6) return `### ${T.trained}\n${qa.d.a}` + sourcesLine([qa], lang);
  }

  if (intent === "checklist") return checklist(q, results, lang);
  if (intent === "ncwrite") return ncDraft(query, results, lang);
  if (intent === "compare") {
    const n = norm(q);
    if (/2015|2026|cambio|change|nuevo|new|transicion/.test(n)) {
      const ch = allDocs().find(d => d.id === "9001-cambios");
      if (ch) return `### ${titleOf(ch, lang)}\n${bodyOf(ch, lang)}` + sourcesLine([{ d: ch }], lang);
    }
    const cl = clausesIn(q);
    let pair = [];
    if (cl.length >= 2) pair = cl.slice(0, 2).map(c => results.find(r => r.d.c === c) || search(c, 1)[0]).filter(Boolean);
    if (pair.length < 2) pair = results.slice(0, 2);
    let out = lang === "en" ? "### Comparison\n" : "### Comparación\n";
    for (const r of pair) out += `#### ${titleOf(r.d, lang)} (${label(r.d)})\n${r.d.type === "doc" ? bestSentences(bodyOf(r.d, lang), qtok, 3) : bodyOf(r.d, lang)}\n`;
    return out + sourcesLine(pair, lang);
  }

  const top = results[0].d;
  let out = `### ${titleOf(top, lang)}${top.origin === "base" ? ` · ${top.n}${top.c ? " §" + top.c : ""}` : ""}\n`;
  out += (top.type === "doc" ? bestSentences(bodyOf(top, lang), qtok, 4) : bodyOf(top, lang)) + "\n";
  if (top.ev) out += `\n**${T.ev}:** ${top.ev}\n`;
  if (top.q) out += `**${T.q}:** ${top.q}\n`;
  const rel = results.slice(1, 4).filter(r => r.s > results[0].s * 0.35);
  if (rel.length) out += `\n**${T.rel}:** ` + rel.map(r => `${titleOf(r.d, lang)} (${label(r.d)})`).join(" · ") + "\n";
  if (lang === "en" && top.origin === "base" && (top.ev || top.q)) out += "\n_Evidence and audit question are stored in Spanish._\n";
  return out + sourcesLine(results.slice(0, 3).filter(r => r.s >= results[0].s * 0.4), lang);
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
  out += lang === "en" ? "| # | Clause | Question | Expected evidence | Result |\n|---|---|---|---|---|\n" : "| # | Cláusula | Pregunta | Evidencia esperada | Resultado |\n|---|---|---|---|---|\n";
  pool.forEach((d, i) => { out += `| ${i + 1} | ${d.c || "-"} ${titleOf(d, lang)} | ${d.q} | ${d.ev || "-"} | ☐ C ☐ NC ☐ OM |\n`; });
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
  try {
    const webllm = await import(absURL(CDN.webllm));
    S.llm = await webllm.CreateMLCEngine(S.user.settings.model, { initProgressCallback: p => onProgress && onProgress(p) });
    return S.llm;
  } finally { S.llmLoading = false; }
}
const S_TXT = { noGPU: "Este navegador no tiene WebGPU. El motor neuronal requiere iOS 26+/Safari reciente o Chrome Android reciente. LOBO-Q sigue funcionando con el motor local." };
async function answerNeural(query, lang, bubble) {
  const results = search(query, 5);
  S.session.lastResults = results; S.session.lastQuery = query;
  const ctx = results.map((r, i) => `[${i + 1}] ${label(r.d)} — ${titleOf(r.d, "es")}: ${r.d.type === "doc" ? bestSentences(r.d.es, tokens(query), 5) : bodyOf(r.d, "es")}${r.d.ev ? " Evidencia: " + r.d.ev : ""}`).join("\n");
  const sys = `Eres LOBO-Q, asistente personal de análisis documental y gestión de la calidad de ${OWNER}. Te basas en normas ISO (9001:2026, 19011:2018, 9004:2018, 9000) y en lo que el usuario te ha enseñado. Reglas: 1) Responde SOLO en ${lang === "en" ? "inglés (English)" : "español"}. 2) Usa el CONTEXTO como fuente principal y cita entre corchetes el número de fuente o la cláusula. 3) Si el contexto no contiene la respuesta, dilo y sugiere enseñarlo en la pestaña Entrenar; nunca inventes requisitos ni numerales. 4) Parafrasea; no reproduzcas textos completos de normas. 5) Sé claro, estructurado y conciso; usa viñetas cuando ayuden.`;
  const hist = S.session.history.slice(-4);
  const messages = [{ role: "system", content: sys }, ...hist, { role: "user", content: `CONTEXTO:\n${ctx || "(sin coincidencias en la base)"}\n\nPREGUNTA: ${query}` }];
  let acc = "";
  const stream = await S.llm.chat.completions.create({ messages, stream: true, temperature: 0.3, max_tokens: 700 });
  for await (const ch of stream) {
    acc += ch.choices[0]?.delta?.content || "";
    bubble.innerHTML = md(acc);
    scrollMsgs();
  }
  S.session.history.push({ role: "user", content: query }, { role: "assistant", content: acc });
  return acc + (results.length ? sourcesLine(results.slice(0, 3), lang) : "");
}

/* ═════════════ Carga diferida de librerías ═════════════ */
const loaded = {};
function loadScript(url) {
  return loaded[url] || (loaded[url] = new Promise((res, rej) => { const s = document.createElement("script"); s.src = url; s.onload = res; s.onerror = () => { delete loaded[url]; rej(new Error("No se pudo cargar " + url)); }; document.head.appendChild(s); }));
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
  S.key = null; S.user = null; S.index = null; S.session = { lastQuery: "", lastLang: "es", lastResults: [], lastAnswer: null, history: [] };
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
  if (S.user.settings.engine === "neural" && "gpu" in navigator && !S.llm) loadLLM().then(updateBadge).catch(() => {});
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
    const useNeural = S.user.settings.engine === "neural" && S.llm && !["greet", "thanks", "about", "help", "analyzeHint", "checklist", "ncwrite"].includes(intent);
    if (useNeural) out = await answerNeural(text, lang, bub);
    else out = answerLocal(text, lang, intent);
    setBub(bub, out);
    const copyBtn = document.createElement("div"); copyBtn.className = "acts";
    copyBtn.innerHTML = `<button class="btn sec sm">${lang === "en" ? "Copy" : "Copiar"}</button>`;
    copyBtn.firstChild.onclick = () => { navigator.clipboard?.writeText(out.replace("\n<<SRC>>", "\n") + `\n— LOBO-Q · ${LIC}`).then(() => toast(lang === "en" ? "Copied" : "Copiado")); };
    bub.appendChild(copyBtn);
  } catch (err) {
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
  const docs = {}; items.filter(i => i.type === "doc").forEach(i => { (docs[i.grp] ||= { src: i.src, n: i.n, count: 0, active: i.active !== false, created: i.created }).count++; });
  const singles = items.filter(i => i.type !== "doc").sort((a, b) => b.created - a.created);
  v.innerHTML = `
  <div class="card"><h2>Entrenamiento</h2>
    <p class="note">Esta es la única forma en que LOBO-Q aprende. El chat <b>nunca</b> modifica esta base. Todo queda cifrado en el dispositivo.</p>
    <div class="seg"><button data-t="nota">Nota / tema</button><button data-t="qa">Pregunta-respuesta</button><button data-t="doc">Documento</button></div>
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
    for (const [g, d] of Object.entries(docs)) if (!fn || norm(d.src + " " + d.n).includes(fn)) rows.push(`<div class="it"><div class="b"><b>📄 ${esc(d.src)}</b><small><span class="tag">${esc(d.n)}</span>${d.count} fragmentos · ${fmtDate(d.created)}</small></div><label class="sw"><input type="checkbox" data-g="${g}" ${d.active ? "checked" : ""}><span></span></label><button class="btn bad sm" data-dg="${g}">✕</button></div>`);
    for (const i of singles) if (!fn || norm(i.t + " " + i.es + " " + i.n).includes(fn)) rows.push(`<div class="it"><div class="b"><b>${i.type === "qa" ? "❓ " : "📝 "}${esc(i.t)}</b><small><span class="tag">${esc(i.n)}</span>${i.c ? "§" + esc(i.c) + " · " : ""}${fmtDate(i.created)}</small><div class="pv">${esc(i.type === "qa" ? i.a : i.es)}</div></div><label class="sw"><input type="checkbox" data-i="${i.id}" ${i.active !== false ? "checked" : ""}><span></span></label><button class="btn bad sm" data-di="${i.id}">✕</button></div>`);
    list.innerHTML = rows.join("") || `<p class="note">Aún no me has enseñado nada propio. Mi base inicial cubre ISO 9001:2026, 19011, 9004 y práctica de auditoría.</p>`;
    $$("input[data-g]", list).forEach(c => c.onchange = async () => { S.user.items.forEach(i => { if (i.grp === c.dataset.g) i.active = c.checked; }); await saveVault(); buildIndex(); });
    $$("input[data-i]", list).forEach(c => c.onchange = async () => { const it = S.user.items.find(i => i.id === c.dataset.i); it.active = c.checked; await saveVault(); buildIndex(); });
    $$("button[data-dg]", list).forEach(b => b.onclick = async () => { if (!confirm("¿Eliminar este documento del entrenamiento?")) return; S.user.items = S.user.items.filter(i => i.grp !== b.dataset.dg); await saveVault(); buildIndex(); renderTrain(); });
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
  window.addEventListener("load", () => navigator.serviceWorker.register("sw.js").catch(() => {}));
}

/* API mínima para pruebas automatizadas */
window.__LOBOQ = { tokens, search: (q, k) => search(q, k), detectLang, intentOf, answerLocal: (q, l) => answerLocal(q, l || "es", intentOf(q)), analyzeDocument, md, state: S };

initLock();
})();
