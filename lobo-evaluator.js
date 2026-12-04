/*!
 * lobo-evaluator.js · v1.0.0
 * Módulo independiente de evaluación MANUAL y seguimiento de calidad para LOBO-Q.
 * Uso personal de Brando de Jesús Villalobos Villalobos.
 *
 * Principios:
 *  - Todo es local: IndexedDB propia ("lobo-evaluator"), sin red, sin dependencias.
 *  - Toda puntuación la asigna una persona (evaluationType = "manual"). El módulo NO califica solo.
 *  - Una puntuación alta NO significa que la respuesta sea verdadera. La veracidad se registra
 *    aparte en `verification` (no_verificada / verificada_por_usuario / refutada).
 *  - No modifica app.js, kb.js, kb_simple.js ni web-llm.js.
 *
 * Funciona en navegador (window.LoboEvaluator) y en Node ≥ 18 (module.exports) con almacenamiento en memoria.
 */
(function (root, factory) {
  "use strict";
  const api = factory(root);
  if (typeof module === "object" && module.exports) module.exports = api;
  else if (root.LoboEvaluator && !root.LoboEvaluator.__isLoboEvaluator) {
    console.warn("[lobo-evaluator] Ya existe un objeto global LoboEvaluator distinto; no se sobrescribe. Usa window.__LoboEvaluatorModule.");
    root.__LoboEvaluatorModule = api;
  } else root.LoboEvaluator = api;
})(typeof self !== "undefined" ? self : globalThis, function (root) {
  "use strict";

  /* ═════════════ Catálogos ═════════════ */
  const VERSION = "1.1.0";
  const SCHEMA = 1;
  const CRITERIA = Object.freeze([
    { key: "precision", label: "Precisión", help: "¿Los datos, cláusulas y cifras son correctos?" },
    { key: "coherence", label: "Coherencia", help: "¿La respuesta es lógica y sin contradicciones internas?" },
    { key: "relevance", label: "Relevancia", help: "¿Responde a lo que se preguntó?" },
    { key: "comprehension", label: "Comprensión", help: "¿Entendió la intención y el contexto de la pregunta?" },
    { key: "usefulness", label: "Utilidad", help: "¿Sirve para actuar o decidir?" }
  ]);
  const CRITERIA_KEYS = CRITERIA.map(c => c.key);
  const EPISTEMIC = Object.freeze({
    hecho: "Hecho", inferencia: "Inferencia", hipotesis: "Hipótesis", opinion: "Opinión", desconocido: "Desconocido"
  });
  const EPISTEMIC_HELP = Object.freeze({
    hecho: "Afirmación comprobable contra una fuente (norma, documento, registro).",
    inferencia: "Conclusión razonada a partir de hechos, no dicha textualmente por la fuente.",
    hipotesis: "Suposición plausible que requiere comprobación.",
    opinion: "Juicio de valor o recomendación.",
    desconocido: "No se puede determinar el estatus de lo afirmado."
  });
  const ERROR_TYPES = Object.freeze({
    alucinacion: "Alucinación",
    perdida_contexto: "Pérdida de contexto",
    error_factual: "Error factual",
    recuperacion_deficiente: "Recuperación documental deficiente",
    contradiccion: "Contradicción",
    respuesta_incompleta: "Respuesta incompleta"
  });
  const VERIFICATION = Object.freeze({
    no_verificada: "No verificada",
    verificada_por_usuario: "Verificada por el usuario contra una fuente",
    refutada: "Refutada (es incorrecta)"
  });
  const LIMITS = Object.freeze({ question: 20000, answer: 60000, correction: 20000, observations: 5000, note: 2000, engine: 40, engineModel: 80, appVersion: 24, source: 200, sources: 12, importBytes: 25 * 1024 * 1024, importRecords: 50000 });
  const NOTICE = "Evaluaciones manuales del usuario. Una puntuación alta no demuestra que una respuesta sea verdadera; la veracidad se registra por separado en el campo de verificación.";
  const DB_NAME = "lobo-evaluator";
  const DB_VERSION = 1;
  const CSV_COLUMNS = ["id", "createdAt", "updatedAt", "appVersion", "engine", "engineModel", "language", "question", "answer", "correction", "observations", ...CRITERIA_KEYS, "mean", "epistemic", "errors", "verificationStatus", "verificationNote", "sources", "evaluationType", "ratingMode", "trainingExportedAt"];

  /* ═════════════ Errores ═════════════ */
  class LoboEvaluatorError extends Error {
    constructor(code, message, details) { super(message); this.name = "LoboEvaluatorError"; this.code = code; if (details) this.details = details; }
  }

  /* ═════════════ Utilidades ═════════════ */
  const isObj = v => v !== null && typeof v === "object" && !Array.isArray(v);
  const stripAccents = s => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "");
  const keyify = s => stripAccents(s).trim().toLowerCase().replace(/[\s-]+/g, "_");
  /** Acepta la clave o la etiqueta visible (con o sin acentos): "Pérdida de contexto" → "perdida_contexto". */
  function resolveKey(catalog, raw) {
    const k = keyify(raw);
    if (Object.prototype.hasOwnProperty.call(catalog, k)) return k;
    for (const [key, label] of Object.entries(catalog)) if (keyify(label) === k || keyify(label.split(" (")[0]) === k) return key;
    return null;
  }
  const getCrypto = () => (root.crypto && root.crypto.subtle) ? root.crypto : null;
  function uid() {
    const c = getCrypto();
    if (c && c.randomUUID) return "ev_" + c.randomUUID().replace(/-/g, "");
    const r = () => Math.random().toString(36).slice(2, 10);
    return "ev_" + Date.now().toString(36) + r() + r();
  }
  const round2 = n => Math.round(n * 100) / 100;
  const meanOf = arr => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null;
  function recordMean(scores) { return round2(meanOf(CRITERIA_KEYS.map(k => scores[k]))); }
  function isoOrNull(v) { if (v == null || v === "") return null; const d = new Date(v); return isNaN(d.getTime()) ? null : d.toISOString(); }
  const pad = n => String(n).padStart(2, "0");
  function localDay(d) { return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; }
  function isoWeek(d) {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const day = (t.getDay() + 6) % 7; t.setDate(t.getDate() - day + 3);
    const firstThu = new Date(t.getFullYear(), 0, 4);
    const w = 1 + Math.round(((t - firstThu) / 86400000 - 3 + ((firstThu.getDay() + 6) % 7)) / 7);
    return `${t.getFullYear()}-S${pad(w)}`;
  }
  function periodKey(iso, groupBy) {
    const d = new Date(iso);
    if (groupBy === "day") return localDay(d);
    if (groupBy === "week") return isoWeek(d);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
  }
  function cmpVersion(a, b) {
    const pa = String(a).split(/[.\-+]/), pb = String(b).split(/[.\-+]/);
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const x = pa[i] ?? "", y = pb[i] ?? "";
      const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
      if (nx && ny) { const d = +x - +y; if (d) return d; }
      else if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
  }

  /* ═════════════ Validación ═════════════ */
  function str(errors, field, v, max, { required = false } = {}) {
    if (v == null || v === "") { if (required) errors.push(`${field}: es obligatorio.`); return ""; }
    if (typeof v !== "string" && typeof v !== "number") { errors.push(`${field}: debe ser texto.`); return ""; }
    const s = String(v).replace(/\r\n?/g, "\n");
    if (required && !s.trim()) { errors.push(`${field}: es obligatorio.`); return ""; }
    if (s.length > max) errors.push(`${field}: excede ${max} caracteres.`);
    return s;
  }
  function parseList(v) {
    if (v == null || v === "") return [];
    if (Array.isArray(v)) return v;
    if (typeof v === "string") return v.split(/[|;]/).map(x => x.trim()).filter(Boolean);
    return null;
  }
  /**
   * Valida y normaliza una evaluación. No lanza: devuelve { ok, errors, warnings, value }.
   * @param {object} input
   * @param {{now?: string}} [opts]
   */
  function validate(input, opts = {}) {
    const errors = [], warnings = [];
    if (!isObj(input)) return { ok: false, errors: ["La evaluación debe ser un objeto."], warnings, value: null };
    const now = opts.now || new Date().toISOString();
    const v = {};
    v.schema = SCHEMA;
    if (input.id != null && input.id !== "") {
      if (typeof input.id === "string" && /^[A-Za-z0-9_-]{6,64}$/.test(input.id)) v.id = input.id;
      else errors.push("id: formato no válido (6 a 64 caracteres: letras, números, _ o -).");
    } else v.id = uid();
    if (input.evaluationType != null && input.evaluationType !== "manual") errors.push('evaluationType: solo se admite "manual". Este módulo no registra evaluaciones automáticas.');
    v.evaluationType = "manual";
    v.question = str(errors, "question", input.question, LIMITS.question, { required: true });
    v.answer = str(errors, "answer", input.answer, LIMITS.answer, { required: true });
    v.correction = str(errors, "correction", input.correction, LIMITS.correction);
    v.observations = str(errors, "observations", input.observations, LIMITS.observations);
    // Puntuaciones 1–5 (enteros)
    const sc = isObj(input.scores) ? input.scores : null;
    v.scores = {};
    if (!sc) errors.push("scores: faltan las puntuaciones (precision, coherence, relevance, comprehension, usefulness).");
    for (const k of CRITERIA_KEYS) {
      const raw = sc ? sc[k] : undefined;
      const n = typeof raw === "string" && raw.trim() !== "" ? Number(raw) : raw;
      if (n === undefined || n === null || raw === "") { if (sc) errors.push(`scores.${k}: es obligatoria (1 a 5).`); continue; }
      if (!Number.isInteger(n) || n < 1 || n > 5) { errors.push(`scores.${k}: debe ser un entero de 1 a 5.`); continue; }
      v.scores[k] = n;
    }
    if (sc) for (const k of Object.keys(sc)) if (!CRITERIA_KEYS.includes(k)) warnings.push(`scores.${k}: criterio desconocido, se ignora.`);
    // Clasificación epistemológica
    const ep = input.epistemic == null || input.epistemic === "" ? "desconocido" : resolveKey(EPISTEMIC, input.epistemic);
    if (!ep) errors.push(`epistemic: "${input.epistemic}" no es válido (${Object.keys(EPISTEMIC).join(", ")}).`);
    v.epistemic = ep || "desconocido";
    // Errores
    const el = parseList(input.errors);
    v.errors = [];
    if (el === null) errors.push("errors: debe ser una lista.");
    else for (const e of el) {
      const k = resolveKey(ERROR_TYPES, e);
      if (!k) errors.push(`errors: "${e}" no es un tipo válido (${Object.keys(ERROR_TYPES).join(", ")}).`);
      else if (!v.errors.includes(k)) v.errors.push(k);
    }
    // Contexto del asistente
    v.engine = (str(errors, "engine", input.engine, LIMITS.engine) || "desconocido").trim().toLowerCase();
    v.engineModel = str(errors, "engineModel", input.engineModel, LIMITS.engineModel).trim();
    const av = (str(errors, "appVersion", input.appVersion, LIMITS.appVersion) || "desconocida").trim();
    if (av !== "desconocida" && !/^[0-9A-Za-z.\-+]+$/.test(av)) errors.push("appVersion: solo letras, números, punto, guion o +.");
    v.appVersion = av;
    const lang = input.language == null ? "" : String(input.language).toLowerCase();
    if (!["", "es", "en"].includes(lang)) errors.push('language: solo "es", "en" o vacío.');
    v.language = ["es", "en"].includes(lang) ? lang : "";
    const srcs = parseList(input.sources);
    v.sources = [];
    if (srcs === null) errors.push("sources: debe ser una lista.");
    else {
      if (srcs.length > LIMITS.sources) warnings.push(`sources: se conservan solo las primeras ${LIMITS.sources}.`);
      for (const s of srcs.slice(0, LIMITS.sources)) { const t = String(s).trim(); if (t) v.sources.push(t.slice(0, LIMITS.source)); }
    }
    // Verificación de veracidad (independiente de las puntuaciones)
    const ver = isObj(input.verification) ? input.verification : (input.verificationStatus != null ? { status: input.verificationStatus, note: input.verificationNote } : {});
    const vs = ver.status == null || ver.status === "" ? "no_verificada" : resolveKey(VERIFICATION, ver.status);
    if (!vs) errors.push(`verification.status: "${ver.status}" no es válido (${Object.keys(VERIFICATION).join(", ")}).`);
    v.verification = { status: vs || "no_verificada", note: str(errors, "verification.note", ver.note, LIMITS.note) };
    // Fechas
    const c = isoOrNull(input.createdAt), u = isoOrNull(input.updatedAt);
    if (input.createdAt != null && input.createdAt !== "" && !c) errors.push("createdAt: fecha no válida.");
    if (input.updatedAt != null && input.updatedAt !== "" && !u) errors.push("updatedAt: fecha no válida.");
    v.createdAt = c || now;
    v.updatedAt = u || v.createdAt;
    const rm = input.ratingMode == null || input.ratingMode === "" ? "detallada" : keyify(input.ratingMode);
    if (!["detallada", "rapida"].includes(rm)) errors.push('ratingMode: solo "detallada" o "rapida".');
    v.ratingMode = rm === "rapida" ? "rapida" : "detallada";
    const tx = isoOrNull(input.trainingExportedAt);
    if (input.trainingExportedAt != null && input.trainingExportedAt !== "" && !tx) errors.push("trainingExportedAt: fecha no válida.");
    v.trainingExportedAt = tx;
    // Advertencias de coherencia (no bloquean)
    if (v.verification.status === "verificada_por_usuario" && (v.errors.includes("alucinacion") || v.errors.includes("error_factual")))
      warnings.push("Marcaste la respuesta como verificada y a la vez con alucinación o error factual; revisa la coherencia del registro.");
    if (v.verification.status === "refutada" && !v.correction) warnings.push("La respuesta está refutada pero no registraste una corrección.");
    if (Object.keys(v.scores).length === 5 && recordMean(v.scores) >= 4.5 && v.verification.status === "no_verificada")
      warnings.push("Puntuación alta sin verificación: la calificación no confirma que la respuesta sea verdadera.");
    return { ok: errors.length === 0, errors, warnings, value: errors.length ? null : v };
  }

  /* ═════════════ Almacenamiento ═════════════ */
  function reqP(r) { return new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }); }
  class IDBAdapter {
    constructor(name) { this.name = name; this.kind = "indexeddb"; this.persistent = true; }
    async open() {
      if (!root.indexedDB) throw new LoboEvaluatorError("NO_IDB", "IndexedDB no está disponible en este navegador.");
      this.db = await new Promise((res, rej) => {
        const r = root.indexedDB.open(this.name, DB_VERSION);
        r.onupgradeneeded = () => {
          const db = r.result;
          if (!db.objectStoreNames.contains("evaluations")) {
            const s = db.createObjectStore("evaluations", { keyPath: "id" });
            s.createIndex("createdAt", "createdAt"); s.createIndex("appVersion", "appVersion"); s.createIndex("engine", "engine");
          }
          if (!db.objectStoreNames.contains("meta")) db.createObjectStore("meta");
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(new LoboEvaluatorError("IDB_OPEN", "No se pudo abrir la base local de evaluaciones: " + (r.error && r.error.message)));
        r.onblocked = () => rej(new LoboEvaluatorError("IDB_BLOCKED", "La base de evaluaciones está bloqueada por otra pestaña abierta."));
      });
      this.db.onversionchange = () => { try { this.db.close(); } catch (e) { /* noop */ } };
      return this;
    }
    _tx(store, mode, fn) {
      return new Promise((res, rej) => {
        let out;
        const t = this.db.transaction(store, mode);
        t.oncomplete = () => res(out);
        t.onerror = () => rej(new LoboEvaluatorError("IDB_TX", "Error de almacenamiento: " + (t.error && t.error.message)));
        t.onabort = () => rej(new LoboEvaluatorError("IDB_ABORT", "Operación de almacenamiento cancelada: " + (t.error && t.error.message)));
        Promise.resolve(fn(t.objectStore(store))).then(v => { out = v; }, rej);
      });
    }
    put(r) { return this._tx("evaluations", "readwrite", s => { s.put(r); }); }
    putMany(rs) { return this._tx("evaluations", "readwrite", s => { for (const r of rs) s.put(r); }); }
    get(id) { return this._tx("evaluations", "readonly", s => reqP(s.get(id))); }
    delete(id) { return this._tx("evaluations", "readwrite", s => { s.delete(id); }); }
    getAll() { return this._tx("evaluations", "readonly", s => reqP(s.getAll())); }
    clear() { return this._tx("evaluations", "readwrite", s => { s.clear(); }); }
    getMeta(k) { return this._tx("meta", "readonly", s => reqP(s.get(k))); }
    setMeta(k, v) { return this._tx("meta", "readwrite", s => { s.put(v, k); }); }
    close() { try { this.db && this.db.close(); } catch (e) { /* noop */ } }
  }
  class MemoryAdapter {
    constructor() { this.kind = "memory"; this.persistent = false; this.m = new Map(); this.meta = new Map(); }
    async open() { return this; }
    async put(r) { this.m.set(r.id, structuredCloneSafe(r)); }
    async putMany(rs) { for (const r of rs) this.m.set(r.id, structuredCloneSafe(r)); }
    async get(id) { const r = this.m.get(id); return r ? structuredCloneSafe(r) : undefined; }
    async delete(id) { this.m.delete(id); }
    async getAll() { return [...this.m.values()].map(structuredCloneSafe); }
    async clear() { this.m.clear(); }
    async getMeta(k) { return this.meta.get(k); }
    async setMeta(k, v) { this.meta.set(k, v); }
    close() {}
  }
  function structuredCloneSafe(o) { return typeof structuredClone === "function" ? structuredClone(o) : JSON.parse(JSON.stringify(o)); }

  /* ═════════════ Cifrado opcional (contraseña propia del evaluador) ═════════════ */
  const te = new TextEncoder(), td = new TextDecoder();
  const b64 = u8 => { let s = ""; const a = new Uint8Array(u8); for (let i = 0; i < a.length; i += 0x8000) s += String.fromCharCode.apply(null, a.subarray(i, i + 0x8000)); return btoa(s); };
  const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
  const AAD = te.encode("lobo-evaluator/v1");
  async function deriveKey(pass, salt, iter) {
    const c = getCrypto(); if (!c) throw new LoboEvaluatorError("NO_CRYPTO", "Web Crypto no está disponible (se requiere https o localhost).");
    const base = await c.subtle.importKey("raw", te.encode(pass), "PBKDF2", false, ["deriveKey"]);
    return c.subtle.deriveKey({ name: "PBKDF2", salt, iterations: iter, hash: "SHA-256" }, base, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
  }
  async function seal(key, obj) {
    const c = getCrypto(); const iv = c.getRandomValues(new Uint8Array(12));
    const ct = await c.subtle.encrypt({ name: "AES-GCM", iv, additionalData: AAD }, key, te.encode(JSON.stringify(obj)));
    return { iv: b64(iv), ct: b64(ct) };
  }
  async function unseal(key, box) {
    const c = getCrypto();
    const pt = await c.subtle.decrypt({ name: "AES-GCM", iv: unb64(box.iv), additionalData: AAD }, key, unb64(box.ct));
    return JSON.parse(td.decode(pt));
  }

  /* ═════════════ CSV ═════════════ */
  const DANGEROUS = /^[=+\-@\t\r]/;
  function csvCell(v) {
    let s = v == null ? "" : String(v);
    if (DANGEROUS.test(s)) s = "'" + s; // evita inyección de fórmulas en Excel
    return /[",\r\n;]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  }
  function parseCSV(text) {
    text = String(text).replace(/^﻿/, "");
    const firstLine = text.split(/\r?\n/, 1)[0] || "";
    const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ";" : ",";
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (q) {
        if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += ch;
      } else if (ch === '"') q = true;
      else if (ch === delim) { row.push(cell); cell = ""; }
      else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cell); rows.push(row); row = []; cell = ""; }
      else cell += ch;
    }
    if (q) throw new LoboEvaluatorError("CSV_PARSE", "CSV mal formado: comillas sin cerrar.");
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows.filter(r => r.some(c => c !== ""));
  }
  const unguard = s => (typeof s === "string" && /^'[=+\-@\t\r]/.test(s)) ? s.slice(1) : s;

  /* ═════════════ Filtros y estadística ═════════════ */
  function applyFilter(list, f = {}) {
    if (!isObj(f)) f = {};
    const from = f.from ? new Date(f.from).getTime() : null;
    const to = f.to ? new Date(f.to).getTime() : null;
    const text = f.text ? stripAccents(String(f.text)).toLowerCase() : "";
    let out = list.filter(r => {
      const t = new Date(r.createdAt).getTime();
      if (from != null && !isNaN(from) && t < from) return false;
      if (to != null && !isNaN(to) && t > to) return false;
      if (f.engine && r.engine !== String(f.engine).toLowerCase()) return false;
      if (f.appVersion && r.appVersion !== String(f.appVersion)) return false;
      if (f.epistemic && r.epistemic !== resolveKey(EPISTEMIC, f.epistemic)) return false;
      if (f.error && !r.errors.includes(resolveKey(ERROR_TYPES, f.error))) return false;
      if (f.verification && r.verification.status !== resolveKey(VERIFICATION, f.verification)) return false;
      if (f.hasCorrection === true && !r.correction) return false;
      const m = recordMean(r.scores);
      if (f.minMean != null && m < +f.minMean) return false;
      if (f.maxMean != null && m > +f.maxMean) return false;
      if (text && !stripAccents(`${r.question} ${r.answer} ${r.correction} ${r.observations}`).toLowerCase().includes(text)) return false;
      return true;
    });
    const sort = f.sort || "-createdAt";
    const desc = sort.startsWith("-"), key = sort.replace(/^-/, "");
    out.sort((a, b) => {
      const x = key === "mean" ? recordMean(a.scores) : a[key], y = key === "mean" ? recordMean(b.scores) : b[key];
      return (x < y ? -1 : x > y ? 1 : 0) * (desc ? -1 : 1);
    });
    const off = Math.max(0, +f.offset || 0);
    return f.limit ? out.slice(off, off + Math.max(0, +f.limit)) : out.slice(off);
  }
  function summarize(list) {
    const n = list.length;
    const averages = {};
    for (const k of CRITERIA_KEYS) averages[k] = n ? round2(meanOf(list.map(r => r.scores[k]))) : null;
    const overall = n ? round2(meanOf(list.map(r => recordMean(r.scores)))) : null;
    const errorCounts = Object.fromEntries(Object.keys(ERROR_TYPES).map(k => [k, 0]));
    let withErrors = 0;
    for (const r of list) { if (r.errors.length) withErrors++; for (const e of r.errors) errorCounts[e]++; }
    const errorRates = Object.fromEntries(Object.entries(errorCounts).map(([k, c]) => [k, n ? round2(100 * c / n) : 0]));
    const refuted = list.filter(r => r.verification.status === "refutada").length;
    return { count: n, averages, overall, errorCounts, errorRates, withErrorsPct: n ? round2(100 * withErrors / n) : 0, refutedPct: n ? round2(100 * refuted / n) : 0 };
  }
  function distribution(list, getter, keys) {
    const d = Object.fromEntries(keys.map(k => [k, 0]));
    for (const r of list) { const k = getter(r); if (k in d) d[k]++; }
    return d;
  }

  /* ═════════════ Instancia ═════════════ */
  class Evaluator {
    constructor(adapter, opts) { this.adapter = adapter; this.opts = opts; this.key = null; this._raw = null; this.hostKey = null; this.encrypted = false; this.locked = false; this.encMode = null; }
    get storageKind() { return this.adapter.kind; }
    get persistent() { return this.adapter.persistent; }
    /** Estado del cifrado: { encrypted, locked, host: bool, recovery: bool } */
    async encryptionInfo() {
      const kr = await this.adapter.getMeta("keyring");
      return { encrypted: !!kr, locked: this.locked, host: !!(kr && kr.wraps.host), recovery: !!(kr && kr.wraps.pass), hostKeyAttached: !!this.hostKey };
    }

    async _init(opts) {
      const kr = await this.adapter.getMeta("keyring");
      if (kr) {
        this.encrypted = true; this.locked = true;
        if (opts.hostKey) { try { await this.attachHostKey(opts.hostKey); } catch (e) { if (!opts.passphrase) throw e; } }
        if (this.locked && opts.passphrase) await this.unlock(opts.passphrase);
      } else if (opts.hostKey) await this.attachHostKey(opts.hostKey);
      return this;
    }
    _ensureOpen() { if (this.locked) throw new LoboEvaluatorError("LOCKED", "Las evaluaciones están cifradas: desbloquea LOBO-Q o usa la contraseña de recuperación."); }
    async _setDataKey(raw, kr) {
      const c = getCrypto();
      const key = await c.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
      if (kr) { try { if ((await unseal(key, kr.check)) !== "LOBO-EVAL-OK") throw 0; } catch (e) { throw new LoboEvaluatorError("KEYRING", "La llave de datos no coincide con este almacén."); } }
      this.key = key; this._raw = raw; this.locked = false;
    }
    async _wrapRaw(wrapKey) { return seal(wrapKey, b64(this._raw)); }
    async _unwrapRaw(wrapKey, box) { return unb64(await unseal(wrapKey, box)); }
    /**
     * Activa el cifrado con una llave de datos aleatoria (AES-256-GCM) envuelta por:
     *  - hostKey: una CryptoKey AES-GCM del anfitrión (en LOBO-Q, la llave derivada del PIN), y/o
     *  - passphrase: contraseña de recuperación (≥ 8 caracteres).
     */
    async enableEncryption({ hostKey, passphrase } = {}) {
      this._ensureOpen();
      if (typeof arguments[0] === "string") passphrase = arguments[0];
      if (this.encrypted) throw new LoboEvaluatorError("ALREADY_ENCRYPTED", "El cifrado ya está activado.");
      if (!hostKey && !passphrase) throw new LoboEvaluatorError("VALIDATION", "Indica hostKey, passphrase o ambos.");
      if (passphrase != null && (typeof passphrase !== "string" || passphrase.length < 8)) throw new LoboEvaluatorError("WEAK_PASSPHRASE", "La contraseña de recuperación debe tener al menos 8 caracteres.");
      const c = getCrypto(); if (!c) throw new LoboEvaluatorError("NO_CRYPTO", "Web Crypto no está disponible.");
      const all = await this._loadAll();
      await this._setDataKey(c.getRandomValues(new Uint8Array(32)));
      const kr = { v: 2, check: await seal(this.key, "LOBO-EVAL-OK"), wraps: {}, since: new Date().toISOString() };
      if (hostKey) { kr.wraps.host = await this._wrapRaw(hostKey); this.hostKey = hostKey; }
      if (passphrase) { const salt = c.getRandomValues(new Uint8Array(16)), iter = 250000; kr.wraps.pass = { salt: b64(salt), iter, ...(await this._wrapRaw(await deriveKey(passphrase, salt, iter))) }; }
      // Primero el llavero (si se interrumpe, los registros en claro siguen legibles), luego los registros.
      await this.adapter.setMeta("keyring", kr);
      this.encrypted = true;
      const stored = []; for (const r of all) stored.push(await this._toStored(r));
      if (stored.length) await this.adapter.putMany(stored);
      return { encrypted: all.length };
    }
    /** Conecta la llave del anfitrión: cifra por primera vez (autoEnable), desbloquea, o agrega su envoltura. */
    async attachHostKey(hostKey, { autoEnable = true } = {}) {
      if (!hostKey) throw new LoboEvaluatorError("VALIDATION", "Falta la llave del anfitrión.");
      const kr = await this.adapter.getMeta("keyring");
      if (!kr) { if (autoEnable) { this.locked = false; await this.enableEncryption({ hostKey }); } this.hostKey = hostKey; return "enabled"; }
      if (!this.locked) {
        if (!kr.wraps.host) { kr.wraps.host = await this._wrapRaw(hostKey); await this.adapter.setMeta("keyring", kr); }
        this.hostKey = hostKey; return "attached";
      }
      if (!kr.wraps.host) throw new LoboEvaluatorError("HOST_KEY_MISMATCH", "Este almacén no está ligado a LOBO-Q; usa la contraseña de recuperación.");
      let raw; try { raw = await this._unwrapRaw(hostKey, kr.wraps.host); } catch (e) { throw new LoboEvaluatorError("HOST_KEY_MISMATCH", "La llave de LOBO-Q no abre las evaluaciones (¿cambió el PIN sin el evaluador activo?). Usa la contraseña de recuperación."); }
      await this._setDataKey(raw, kr); this.hostKey = hostKey; return "unlocked";
    }
    /** Vuelve a envolver la llave de datos con una nueva llave del anfitrión (p. ej. tras cambiar el PIN). */
    async rewrapHostKey(newHostKey) {
      this._ensureOpen();
      const kr = await this.adapter.getMeta("keyring"); if (!kr) return false;
      kr.wraps.host = await this._wrapRaw(newHostKey); await this.adapter.setMeta("keyring", kr);
      this.hostKey = newHostKey; return true;
    }
    /** Agrega o cambia la contraseña de recuperación (requiere estar desbloqueado). */
    async setRecoveryPassphrase(passphrase) {
      this._ensureOpen();
      if (typeof passphrase !== "string" || passphrase.length < 8) throw new LoboEvaluatorError("WEAK_PASSPHRASE", "La contraseña de recuperación debe tener al menos 8 caracteres.");
      const kr = await this.adapter.getMeta("keyring");
      if (!kr) return this.enableEncryption({ passphrase, hostKey: this.hostKey || undefined });
      const c = getCrypto(), salt = c.getRandomValues(new Uint8Array(16)), iter = 250000;
      kr.wraps.pass = { salt: b64(salt), iter, ...(await this._wrapRaw(await deriveKey(passphrase, salt, iter))) };
      await this.adapter.setMeta("keyring", kr); return true;
    }
    /** Desbloquea con la contraseña de recuperación. */
    async unlock(passphrase) {
      const kr = await this.adapter.getMeta("keyring");
      if (!kr) { this.locked = false; return true; }
      if (!kr.wraps.pass) throw new LoboEvaluatorError("NO_RECOVERY", "No se configuró contraseña de recuperación.");
      let raw;
      try { raw = await this._unwrapRaw(await deriveKey(String(passphrase || ""), unb64(kr.wraps.pass.salt), kr.wraps.pass.iter), kr.wraps.pass); }
      catch (e) { throw new LoboEvaluatorError("BAD_PASSPHRASE", "Contraseña de recuperación incorrecta."); }
      await this._setDataKey(raw, kr);
      if (this.hostKey && !kr.wraps.host) await this.rewrapHostKey(this.hostKey);
      return true;
    }
    lock() { if (this.encrypted) { this.key = null; this._raw = null; this.hostKey = null; this.locked = true; } }
    async _toStored(r) {
      if (!this.encrypted) return r;
      // Metadatos mínimos en claro para indexar; preguntas, respuestas y notas cifradas.
      return { id: r.id, schema: r.schema, createdAt: r.createdAt, enc: await seal(this.key, r) };
    }
    async _fromStored(s) {
      if (!s) return s;
      if (s.enc) { if (!this.key) throw new LoboEvaluatorError("LOCKED", "Registro cifrado: falta desbloquear."); return unseal(this.key, s.enc); }
      return s;
    }
    async _loadAll() { const raw = await this.adapter.getAll(); const out = []; for (const s of raw) out.push(await this._fromStored(s)); return out; }

    /** Registra una evaluación manual. Lanza LoboEvaluatorError("VALIDATION") con details.errors si no es válida. */
    async add(input) {
      this._ensureOpen();
      const res = validate(input);
      if (!res.ok) throw new LoboEvaluatorError("VALIDATION", "La evaluación no es válida: " + res.errors.join(" "), { errors: res.errors, warnings: res.warnings });
      const existing = await this.adapter.get(res.value.id);
      if (existing) throw new LoboEvaluatorError("DUPLICATE_ID", `Ya existe una evaluación con id ${res.value.id}.`);
      await this.adapter.put(await this._toStored(res.value));
      return { ...res.value, mean: recordMean(res.value.scores), warnings: res.warnings };
    }
    async get(id) {
      this._ensureOpen();
      const r = await this._fromStored(await this.adapter.get(id));
      return r ? { ...r, mean: recordMean(r.scores) } : null;
    }
    /** Actualiza campos de una evaluación existente (id y createdAt no cambian). */
    async update(id, patch) {
      this._ensureOpen();
      const cur = await this._fromStored(await this.adapter.get(id));
      if (!cur) throw new LoboEvaluatorError("NOT_FOUND", `No existe la evaluación ${id}.`);
      if (!isObj(patch)) throw new LoboEvaluatorError("VALIDATION", "El cambio debe ser un objeto.");
      const merged = { ...cur, ...patch, id: cur.id, createdAt: cur.createdAt, updatedAt: new Date().toISOString(), scores: { ...cur.scores, ...(patch.scores || {}) }, verification: { ...cur.verification, ...(patch.verification || {}) } };
      const res = validate(merged);
      if (!res.ok) throw new LoboEvaluatorError("VALIDATION", "La evaluación no es válida: " + res.errors.join(" "), { errors: res.errors, warnings: res.warnings });
      await this.adapter.put(await this._toStored(res.value));
      return { ...res.value, mean: recordMean(res.value.scores), warnings: res.warnings };
    }
    async remove(id) { this._ensureOpen(); if (!(await this.adapter.get(id))) return false; await this.adapter.delete(id); return true; }
    async clear(opts = {}) {
      if (opts.confirm !== true) throw new LoboEvaluatorError("CONFIRM_REQUIRED", "Para borrar todo pasa { confirm: true }.");
      await this.adapter.clear(); return true;
    }
    /** Consulta con filtros: from, to, engine, appVersion, epistemic, error, verification, hasCorrection, minMean, maxMean, text, sort, limit, offset. */
    async list(filter = {}) { this._ensureOpen(); return applyFilter(await this._loadAll(), filter).map(r => ({ ...r, mean: recordMean(r.scores) })); }
    async count(filter = {}) { return (await this.list(filter)).length; }

    /** Panel estadístico. groupBy: "day" | "week" | "month" (hora local). */
    async stats(filter = {}, { groupBy = "month" } = {}) {
      const list = await this.list({ ...filter, limit: undefined, offset: 0, sort: "createdAt" });
      const s = summarize(list);
      const scoreDistribution = {};
      for (const k of CRITERIA_KEYS) scoreDistribution[k] = distribution(list, r => String(r.scores[k]), ["1", "2", "3", "4", "5"]);
      const tl = new Map();
      for (const r of list) {
        const p = periodKey(r.createdAt, groupBy);
        const g = tl.get(p) || { period: p, items: [] }; g.items.push(r); tl.set(p, g);
      }
      const timeline = [...tl.values()].sort((a, b) => a.period < b.period ? -1 : 1).map(g => {
        const ss = summarize(g.items);
        return { period: g.period, count: ss.count, overall: ss.overall, averages: ss.averages, withErrorsPct: ss.withErrorsPct };
      });
      return {
        ...s,
        scoreDistribution,
        epistemic: distribution(list, r => r.epistemic, Object.keys(EPISTEMIC)),
        verification: distribution(list, r => r.verification.status, Object.keys(VERIFICATION)),
        withCorrectionPct: s.count ? round2(100 * list.filter(r => r.correction).length / s.count) : 0,
        ratingModes: distribution(list, r => r.ratingMode || "detallada", ["detallada", "rapida"]),
        groupBy, timeline,
        evaluationType: "manual",
        notice: NOTICE
      };
    }

    /** Compara por "appVersion", "engine" o "appVersion+engine". baseline: clave del grupo de referencia (por defecto el primero). */
    async compare({ by = "appVersion", filter = {}, baseline, minSample = 5 } = {}) {
      if (!["appVersion", "engine", "appVersion+engine"].includes(by)) throw new LoboEvaluatorError("VALIDATION", 'by debe ser "appVersion", "engine" o "appVersion+engine".');
      const list = await this.list({ ...filter, limit: undefined, offset: 0 });
      const keyOf = r => by === "appVersion" ? r.appVersion : by === "engine" ? r.engine : `${r.appVersion} · ${r.engine}`;
      const map = new Map();
      for (const r of list) { const k = keyOf(r); (map.get(k) || map.set(k, []).get(k)).push(r); }
      let keys = [...map.keys()];
      keys.sort(by === "engine" ? (a, b) => a < b ? -1 : 1 : (a, b) => cmpVersion(a.split(" · ")[0], b.split(" · ")[0]) || (a < b ? -1 : 1));
      const groups = keys.map(k => ({ key: k, ...summarize(map.get(k)), smallSample: map.get(k).length < minSample }));
      const base = groups.find(g => g.key === baseline) || groups[0] || null;
      const deltas = base ? groups.filter(g => g !== base).map(g => ({
        key: g.key, vs: base.key,
        overall: g.overall != null && base.overall != null ? round2(g.overall - base.overall) : null,
        criteria: Object.fromEntries(CRITERIA_KEYS.map(k => [k, g.averages[k] != null && base.averages[k] != null ? round2(g.averages[k] - base.averages[k]) : null])),
        errorRates: Object.fromEntries(Object.keys(ERROR_TYPES).map(k => [k, round2(g.errorRates[k] - base.errorRates[k])])),
        withErrorsPct: round2(g.withErrorsPct - base.withErrorsPct)
      })) : [];
      const warnings = groups.filter(g => g.smallSample).map(g => `"${g.key}" tiene solo ${g.count} evaluaciones (menos de ${minSample}); la comparación es poco confiable.`);
      return { by, baseline: base ? base.key : null, groups, deltas, warnings, evaluationType: "manual", notice: NOTICE };
    }

    /**
     * Pendientes de atención (manuales): refutadas sin corrección, puntuación alta sin verificar,
     * errores graves sin corrección y correcciones aún no enviadas a Entrenar.
     */
    async pending() {
      const all = await this.list();
      const serious = r => r.errors.includes("alucinacion") || r.errors.includes("error_factual");
      const out = {
        refutedNoCorrection: all.filter(r => r.verification.status === "refutada" && !r.correction.trim()),
        seriousNoCorrection: all.filter(r => serious(r) && !r.correction.trim() && r.verification.status !== "refutada"),
        highUnverified: all.filter(r => r.mean >= 4.5 && r.verification.status === "no_verificada"),
        correctionsNotInTraining: all.filter(r => r.correction.trim() && (!r.trainingExportedAt || r.trainingExportedAt < r.updatedAt))
      };
      out.total = out.refutedNoCorrection.length + out.seriousNoCorrection.length + out.correctionsNotInTraining.length;
      return out;
    }
    /**
     * Genera un paquete de entrenamiento de LOBO-Q (Entrenar → Paquete) con TUS correcciones.
     * No entrena nada por sí mismo: tú decides importarlo. Usa siempre el mismo nombre para que,
     * al reimportarlo, LOBO-Q reemplace la versión anterior en lugar de duplicarla.
     */
    async exportCorrectionsPack({ filter = {}, markExported = true, name = "Correcciones evaluadas" } = {}) {
      const all = (await this.list({ ...filter, sort: "createdAt" })).filter(r => r.correction.trim());
      const byQ = new Map();
      for (const r of all) byQ.set(stripAccents(r.question).toLowerCase().replace(/\s+/g, " ").trim(), r); // la más reciente gana
      const recs = [...byQ.values()];
      const items = recs.map(r => ({
        tipo: "qa", tema: "Correcciones evaluadas",
        preguntas: [r.question.trim().slice(0, 500)],
        respuesta: r.correction.trim(),
        claves: [...r.errors.map(e => ERROR_TYPES[e]), ...r.sources].join(", ").slice(0, 300)
      }));
      const pack = {
        lobo_pack: 1, nombre: name, autor: "lobo-evaluator · correcciones manuales del usuario",
        descripcion: `Respuestas corregidas por el usuario en ${recs.length} evaluaciones manuales. Generado el ${localDay(new Date())}. Revisa antes de importar.`,
        items
      };
      if (markExported && recs.length) {
        const now = new Date().toISOString();
        const stored = []; for (const r of recs) { const { mean, warnings, ...clean } = r; stored.push(await this._toStored({ ...clean, trainingExportedAt: now, updatedAt: clean.updatedAt })); }
        await this.adapter.putMany(stored);
      }
      return { json: JSON.stringify(pack, null, 2), count: items.length };
    }
    /** Respaldo cifrado (AES-GCM) con la llave indicada o la del anfitrión. En LOBO-Q se abre con el mismo PIN. */
    async exportSealed(key = this.hostKey, filter = {}) {
      if (!key) throw new LoboEvaluatorError("NO_KEY", "No hay llave para cifrar el respaldo (desbloquea LOBO-Q).");
      const c = getCrypto(); const iv = c.getRandomValues(new Uint8Array(12));
      const ct = await c.subtle.encrypt({ name: "AES-GCM", iv, additionalData: te.encode("lobo-evaluator/backup") }, key, te.encode(await this.exportJSON(filter, { pretty: false })));
      return JSON.stringify({ format: "lobo-evaluator-sealed", schema: SCHEMA, moduleVersion: VERSION, createdAt: new Date().toISOString(), iv: b64(iv), ct: b64(ct) });
    }
    async importSealed(text, key = this.hostKey, opts = {}) {
      if (!key) throw new LoboEvaluatorError("NO_KEY", "No hay llave para abrir el respaldo (desbloquea LOBO-Q).");
      let d; try { d = JSON.parse(text); } catch (e) { throw new LoboEvaluatorError("JSON_PARSE", "El respaldo no es válido."); }
      if (!d || d.format !== "lobo-evaluator-sealed") throw new LoboEvaluatorError("FORMAT", "No es un respaldo cifrado de lobo-evaluator.");
      let pt;
      try { pt = td.decode(await getCrypto().subtle.decrypt({ name: "AES-GCM", iv: unb64(d.iv), additionalData: te.encode("lobo-evaluator/backup") }, key, unb64(d.ct))); }
      catch (e) { throw new LoboEvaluatorError("BAD_KEY", "No se pudo abrir el respaldo: se creó con otro PIN de LOBO-Q u otra llave."); }
      return this.importJSON(pt, opts);
    }

    /* ── Exportación ── */
    async exportJSON(filter = {}, { pretty = true } = {}) {
      const list = (await this.list(filter)).map(({ mean, warnings, ...r }) => r);
      const doc = { format: "lobo-evaluator", schema: SCHEMA, moduleVersion: VERSION, exportedAt: new Date().toISOString(), count: list.length, evaluationType: "manual", notice: NOTICE, evaluations: list };
      return JSON.stringify(doc, null, pretty ? 2 : 0);
    }
    async exportCSV(filter = {}, { bom = true, delimiter = "," } = {}) {
      if (![",", ";"].includes(delimiter)) throw new LoboEvaluatorError("VALIDATION", 'delimiter debe ser "," o ";".');
      const list = await this.list(filter);
      const lines = [CSV_COLUMNS.join(delimiter)];
      for (const r of list) {
        const row = { ...r, ...r.scores, mean: recordMean(r.scores), errors: r.errors.join("|"), verificationStatus: r.verification.status, verificationNote: r.verification.note, sources: r.sources.join("|") };
        lines.push(CSV_COLUMNS.map(c => csvCell(row[c])).join(delimiter));
      }
      return (bom ? "﻿" : "") + lines.join("\r\n") + "\r\n";
    }

    /* ── Importación ── */
    async importJSON(text, opts = {}) {
      if (typeof text !== "string") throw new LoboEvaluatorError("VALIDATION", "Se esperaba el texto del archivo JSON.");
      if (text.length > LIMITS.importBytes) throw new LoboEvaluatorError("TOO_LARGE", "El archivo excede 25 MB.");
      let data; try { data = JSON.parse(text); } catch (e) { throw new LoboEvaluatorError("JSON_PARSE", "El archivo no es un JSON válido."); }
      const arr = Array.isArray(data) ? data : (isObj(data) && data.format === "lobo-evaluator" && Array.isArray(data.evaluations) ? data.evaluations : null);
      if (!arr) throw new LoboEvaluatorError("FORMAT", 'Formato no reconocido: se esperaba un export de lobo-evaluator o una lista de evaluaciones.');
      if (isObj(data) && data.schema > SCHEMA) throw new LoboEvaluatorError("SCHEMA", `El archivo usa el esquema ${data.schema}, más nuevo que el soportado (${SCHEMA}). Actualiza lobo-evaluator.js.`);
      return this._import(arr, opts);
    }
    async importCSV(text, opts = {}) {
      if (typeof text !== "string") throw new LoboEvaluatorError("VALIDATION", "Se esperaba el texto del archivo CSV.");
      if (text.length > LIMITS.importBytes) throw new LoboEvaluatorError("TOO_LARGE", "El archivo excede 25 MB.");
      const rows = parseCSV(text);
      if (!rows.length) throw new LoboEvaluatorError("FORMAT", "El CSV está vacío.");
      const head = rows[0].map(h => h.trim());
      for (const req of ["question", "answer", ...CRITERIA_KEYS]) if (!head.includes(req)) throw new LoboEvaluatorError("FORMAT", `Falta la columna obligatoria "${req}" en el CSV.`);
      const arr = rows.slice(1).map(r => {
        const o = {}; head.forEach((h, i) => { o[h] = unguard(r[i] ?? ""); });
        return {
          id: o.id, createdAt: o.createdAt, updatedAt: o.updatedAt, appVersion: o.appVersion, engine: o.engine, engineModel: o.engineModel, language: o.language,
          question: o.question, answer: o.answer, correction: o.correction, observations: o.observations,
          scores: Object.fromEntries(CRITERIA_KEYS.map(k => [k, o[k]])),
          epistemic: o.epistemic, errors: o.errors, sources: o.sources, evaluationType: o.evaluationType || undefined, ratingMode: o.ratingMode, trainingExportedAt: o.trainingExportedAt,
          verification: { status: o.verificationStatus, note: o.verificationNote }
        };
      });
      return this._import(arr, opts);
    }
    /** mode: "merge" (defecto) | "replace" (requiere confirm:true). onConflict: "skip" (defecto) | "overwrite" | "newer". */
    async _import(arr, { mode = "merge", onConflict = "skip", confirm = false, dryRun = false } = {}) {
      this._ensureOpen();
      if (!["merge", "replace"].includes(mode)) throw new LoboEvaluatorError("VALIDATION", 'mode debe ser "merge" o "replace".');
      if (!["skip", "overwrite", "newer"].includes(onConflict)) throw new LoboEvaluatorError("VALIDATION", 'onConflict debe ser "skip", "overwrite" o "newer".');
      if (mode === "replace" && confirm !== true) throw new LoboEvaluatorError("CONFIRM_REQUIRED", "El modo replace borra todo: pasa { confirm: true }.");
      if (arr.length > LIMITS.importRecords) throw new LoboEvaluatorError("TOO_LARGE", `Máximo ${LIMITS.importRecords} registros por importación.`);
      const report = { total: arr.length, imported: 0, overwritten: 0, skipped: 0, invalid: 0, errors: [], warnings: [], dryRun };
      const valid = [], seen = new Set();
      arr.forEach((item, i) => {
        const res = validate(item);
        if (!res.ok) { report.invalid++; report.errors.push({ index: i, row: i + 1, errors: res.errors }); return; }
        if (seen.has(res.value.id)) { report.invalid++; report.errors.push({ index: i, row: i + 1, errors: [`id repetido dentro del archivo: ${res.value.id}`] }); return; }
        seen.add(res.value.id); valid.push(res.value);
      });
      const existing = mode === "replace" ? new Map() : new Map((await this._loadAll()).map(r => [r.id, r]));
      const toWrite = [];
      for (const v of valid) {
        const cur = existing.get(v.id);
        if (!cur) { toWrite.push(v); report.imported++; continue; }
        if (onConflict === "overwrite" || (onConflict === "newer" && v.updatedAt > cur.updatedAt)) { toWrite.push(v); report.overwritten++; }
        else report.skipped++;
      }
      if (!dryRun) {
        if (mode === "replace") await this.adapter.clear();
        const stored = []; for (const v of toWrite) stored.push(await this._toStored(v));
        if (stored.length) await this.adapter.putMany(stored);
      }
      return report;
    }
    close() { this.adapter.close(); }
  }

  /**
   * Crea una instancia.
   * @param {{storage?: "indexeddb"|"memory"|"auto", dbName?: string, passphrase?: string}} [opts]
   */
  async function create(opts = {}) {
    const storage = opts.storage || "auto";
    let adapter;
    if (storage === "memory") adapter = new MemoryAdapter();
    else if (storage === "indexeddb") adapter = new IDBAdapter(opts.dbName || DB_NAME);
    else adapter = root.indexedDB ? new IDBAdapter(opts.dbName || DB_NAME) : new MemoryAdapter();
    if (adapter.kind === "indexeddb" && (opts.dbName || DB_NAME) === "loboq") throw new LoboEvaluatorError("NAME_CONFLICT", 'El nombre "loboq" pertenece a la base cifrada de LOBO-Q; usa otro.');
    try { await adapter.open(); }
    catch (e) {
      if (storage === "auto") { adapter = new MemoryAdapter(); await adapter.open(); console.warn("[lobo-evaluator] IndexedDB no disponible; se usa memoria (no persistente).", e); }
      else throw e;
    }
    return new Evaluator(adapter, opts)._init(opts);
  }

  /* ═════════════ Interfaz gráfica opcional (sin dependencias) ═════════════ */
  const ui = (() => {
    if (typeof document === "undefined") return null;
    const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
    const CSS = `
.lev-ov{position:fixed;inset:0;background:rgba(0,0,0,.62);z-index:9000;display:flex;align-items:flex-end;justify-content:center;font-family:inherit}
.lev-sh{background:var(--panel,#161f2c);color:var(--txt,#e6edf3);border:1px solid var(--line,#263446);border-radius:18px 18px 0 0;width:100%;max-width:640px;max-height:92vh;overflow:auto;padding:16px 16px calc(18px + env(safe-area-inset-bottom,0px));box-sizing:border-box}
.lev-sh *{box-sizing:border-box}
.lev-sh h3{margin:0 0 4px;font-size:17px}.lev-sh h4{margin:14px 0 6px;font-size:14px;color:var(--silver,#c3ccd8)}
.lev-note{font-size:12.5px;color:var(--mut,#8b9bb0);margin:4px 0 10px;line-height:1.4}
.lev-warn{font-size:12.5px;color:var(--warn,#e3b341);margin:6px 0}
.lev-err{font-size:12.5px;color:var(--bad,#f2716b);margin:6px 0}
.lev-box{background:var(--bg2,#111823);border:1px solid var(--line,#263446);border-radius:10px;padding:8px 10px;font-size:13px;max-height:120px;overflow:auto;white-space:pre-wrap}
.lev-row{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:7px 0;flex-wrap:wrap}
.lev-row>span{font-size:14px;min-width:110px}
.lev-seg{display:flex;gap:4px}
.lev-seg button{width:40px;height:40px;border-radius:10px;border:1px solid var(--line,#263446);background:var(--bg2,#111823);color:inherit;font-size:15px}
.lev-seg button.on{background:var(--ice2,#2a8fc4);border-color:var(--ice,#5ec8ff);color:#04121c;font-weight:700}
.lev-chips{display:flex;flex-wrap:wrap;gap:6px}
.lev-chips label{display:flex;align-items:center;gap:6px;border:1px solid var(--line,#263446);border-radius:999px;padding:7px 11px;font-size:13px;background:var(--bg2,#111823)}
.lev-chips input{accent-color:var(--ice,#5ec8ff)}
.lev-in{width:100%;border-radius:10px;border:1px solid var(--line,#263446);background:var(--bg2,#111823);color:inherit;padding:9px 10px;font:inherit;font-size:16px}
textarea.lev-in{min-height:72px;resize:vertical}
.lev-btns{display:flex;gap:8px;margin-top:14px}.lev-btns>*{flex:1}
.lev-b{border:0;border-radius:12px;padding:11px 14px;font:inherit;font-weight:700;background:linear-gradient(180deg,var(--ice,#5ec8ff),var(--ice2,#2a8fc4));color:#04121c;min-height:44px}
.lev-b.s{background:var(--panel2,#1c2736);color:var(--txt,#e6edf3);border:1px solid var(--line,#263446);font-weight:600}
.lev-b.d{background:#3a1d1f;color:#ffb4ae;border:1px solid #6b2b2b}
.lev-tabs{display:flex;gap:4px;overflow-x:auto;scrollbar-width:none;background:var(--bg2,#111823);border:1px solid var(--line,#263446);border-radius:12px;padding:3px;margin:10px 0}
.lev-tabs button{flex:1 0 auto;white-space:nowrap;border:0;background:none;color:var(--mut,#8b9bb0);padding:8px 2px;border-radius:9px;font:inherit;font-size:13px}
.lev-cnt{display:inline-block;min-width:18px;padding:0 5px;border-radius:999px;background:var(--bad,#f2716b);color:#fff;font-size:11px;font-weight:700;line-height:18px}
.lev-tabs button.on{background:var(--panel2,#1c2736);color:var(--ice,#5ec8ff)}
.lev-kpis{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}
.lev-kpi{background:var(--bg2,#111823);border:1px solid var(--line,#263446);border-radius:12px;padding:10px;text-align:center}
.lev-kpi b{display:block;font-size:22px;color:var(--ice,#5ec8ff)}.lev-kpi small{font-size:11.5px;color:var(--mut,#8b9bb0)}
.lev-bar{display:grid;grid-template-columns:minmax(0,9.5em) minmax(0,1fr) 3.4em;align-items:center;gap:8px;font-size:13px;margin:5px 0}
.lev-bar i{display:block;height:10px;border-radius:999px;background:var(--bg2,#111823);overflow:hidden}
.lev-bar i u{display:block;height:100%;background:var(--ice,#5ec8ff)}
.lev-bar i u.e{background:var(--bad,#f2716b)}
.lev-bar em{font-style:normal;text-align:right;color:var(--silver,#c3ccd8)}
.lev-fig{position:relative;height:170px;margin-top:6px}.lev-fig svg{position:absolute;inset:0;width:100%;height:100%}
.lev-item{border-top:1px solid var(--line,#263446);padding:9px 0;font-size:13.5px}
.lev-item summary{cursor:pointer;list-style:none}.lev-item summary::-webkit-details-marker{display:none}
.lev-tag{display:inline-block;font-size:11px;padding:2px 7px;border-radius:999px;border:1px solid var(--line,#263446);color:var(--mut,#8b9bb0);margin:2px 3px 0 0}
.lev-tag.e{color:var(--bad,#f2716b);border-color:#6b2b2b}
.lev-tbl{width:100%;border-collapse:collapse;font-size:12.5px}
.lev-tbl th,.lev-tbl td{border:1px solid var(--line,#263446);padding:5px 6px;text-align:right;white-space:nowrap}
.lev-tbl th:first-child,.lev-tbl td:first-child{text-align:left}
.lev-scroll{overflow-x:auto}
.lev-sel{display:flex;gap:6px;flex-wrap:wrap}.lev-sel select{flex:1;min-width:0}
@media (min-width:700px){.lev-ov{align-items:center}.lev-sh{border-radius:18px}}
`;
    function injectCSS() { if (!document.getElementById("lev-style")) { const s = document.createElement("style"); s.id = "lev-style"; s.textContent = CSS; document.head.appendChild(s); } }
    function overlay(html) {
      injectCSS();
      const ov = document.createElement("div"); ov.className = "lev-ov"; ov.setAttribute("data-lev", "1");
      ov.innerHTML = `<div class="lev-sh" role="dialog" aria-modal="true">${html}</div>`;
      document.body.appendChild(ov);
      return ov;
    }
    function closeAll() { document.querySelectorAll(".lev-ov").forEach(o => o.remove()); }
    function download(name, text, type) {
      const blob = new Blob([text], { type });
      try {
        const file = new File([blob], name, { type });
        if (navigator.canShare && navigator.canShare({ files: [file] }) && /iphone|ipad|android/i.test(navigator.userAgent)) return navigator.share({ files: [file], title: name }).catch(() => {});
      } catch (e) { /* sin Web Share */ }
      const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500);
    }
    const errLabel = k => ERROR_TYPES[k] || k;

    /** Formulario de evaluación manual. ctx: {question, answer, engine, engineModel, appVersion, language, sources, record?}. Resuelve con el registro guardado o null. */
    function openForm(inst, ctx = {}) {
      return new Promise(resolve => {
        const rec = ctx.record || null;
        const st = { scores: rec ? { ...rec.scores } : {}, epistemic: rec ? rec.epistemic : "desconocido", errors: new Set(rec ? rec.errors : []), mode: rec ? (rec.ratingMode || "detallada") : "detallada" };
        const q = rec ? rec.question : (ctx.question || ""), a = rec ? rec.answer : (ctx.answer || "");
        const meta = rec ? rec : ctx;
        const ov = overlay(`
          <h3>${rec ? "Editar evaluación" : "Evaluar respuesta"}</h3>
          <p class="lev-note">Evaluación <b>manual</b>: las calificaciones las asignas tú. Una puntuación alta no significa que la respuesta sea verdadera; para eso usa “Verificación”.</p>
          <h4>Pregunta</h4>${q ? `<div class="lev-box">${esc(q)}</div>` : `<textarea class="lev-in" data-f="question" placeholder="Pregunta"></textarea>`}
          <h4>Respuesta original</h4>${a ? `<div class="lev-box">${esc(a)}</div>` : `<textarea class="lev-in" data-f="answer" placeholder="Respuesta del asistente"></textarea>`}
          <p class="lev-note">Motor: <b>${esc(meta.engine || "desconocido")}</b>${meta.engineModel ? " (" + esc(meta.engineModel) + ")" : ""} · Versión: <b>${esc(meta.appVersion || "desconocida")}</b></p>
          <h4>Puntuaciones (1 = muy malo, 5 = excelente)</h4>
          <div class="lev-row"><span><b>Calificación rápida</b></span><div class="lev-seg" data-quick role="radiogroup" aria-label="Calificación rápida">${[1, 2, 3, 4, 5].map(n => `<button type="button" data-n="${n}" aria-label="Todos los criterios ${n}">${n}</button>`).join("")}</div></div>
          <p class="lev-note" style="margin-top:0">Pone el mismo valor en los cinco criterios; luego puedes ajustar cualquiera.</p>
          ${CRITERIA.map(c => `<div class="lev-row"><span title="${esc(c.help)}">${c.label}</span><div class="lev-seg" data-c="${c.key}" role="radiogroup" aria-label="${c.label}">${[1, 2, 3, 4, 5].map(n => `<button type="button" data-n="${n}" aria-label="${c.label} ${n}" class="${st.scores[c.key] === n ? "on" : ""}">${n}</button>`).join("")}</div></div>`).join("")}
          <h4>Clasificación epistemológica de lo que afirma la respuesta</h4>
          <select class="lev-in" data-f="epistemic">${Object.entries(EPISTEMIC).map(([k, l]) => `<option value="${k}" ${st.epistemic === k ? "selected" : ""}>${l}</option>`).join("")}</select>
          <p class="lev-note" data-eph>${esc(EPISTEMIC_HELP[st.epistemic])}</p>
          <h4>Errores detectados</h4>
          <div class="lev-chips">${Object.entries(ERROR_TYPES).map(([k, l]) => `<label><input type="checkbox" data-e="${k}" ${st.errors.has(k) ? "checked" : ""}>${l}</label>`).join("")}</div>
          <h4>Corrección del usuario</h4><textarea class="lev-in" data-f="correction" placeholder="Cómo debió responder (opcional)">${esc(rec ? rec.correction : "")}</textarea>
          <h4>Observaciones</h4><textarea class="lev-in" data-f="observations" placeholder="Notas (opcional)">${esc(rec ? rec.observations : "")}</textarea>
          <h4>Verificación de veracidad</h4>
          <select class="lev-in" data-f="vstatus">${Object.entries(VERIFICATION).map(([k, l]) => `<option value="${k}" ${(rec ? rec.verification.status : "no_verificada") === k ? "selected" : ""}>${l}</option>`).join("")}</select>
          <input class="lev-in" data-f="vnote" style="margin-top:6px" placeholder="Fuente contra la que verificaste (opcional)" value="${esc(rec ? rec.verification.note : "")}">
          <div data-msg></div>
          <div class="lev-btns"><button class="lev-b s" data-x>Cancelar</button><button class="lev-b" data-ok>Guardar evaluación</button></div>`);
        const $ = s => ov.querySelector(s);
        const quick = ov.querySelector("[data-quick]");
        quick.addEventListener("click", e => {
          const b = e.target.closest("button[data-n]"); if (!b) return;
          const n = +b.dataset.n; st.mode = "rapida";
          quick.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
          for (const c of CRITERIA) { st.scores[c.key] = n; ov.querySelectorAll(`.lev-seg[data-c="${c.key}"] button`).forEach(x => x.classList.toggle("on", +x.dataset.n === n)); }
        });
        ov.querySelectorAll(".lev-seg[data-c]").forEach(g => g.addEventListener("click", e => {
          const b = e.target.closest("button[data-n]"); if (!b) return;
          st.mode = "detallada"; quick.querySelectorAll("button").forEach(x => x.classList.remove("on"));
          st.scores[g.dataset.c] = +b.dataset.n;
          g.querySelectorAll("button").forEach(x => x.classList.toggle("on", x === b));
        }));
        $('[data-f="epistemic"]').onchange = e => { $("[data-eph]").textContent = EPISTEMIC_HELP[e.target.value] || ""; };
        const done = v => { ov.remove(); resolve(v); };
        $("[data-x]").onclick = () => done(null);
        ov.addEventListener("click", e => { if (e.target === ov) done(null); });
        $("[data-ok]").onclick = async () => {
          const errs = [...ov.querySelectorAll("input[data-e]:checked")].map(i => i.dataset.e);
          const payload = {
            question: q || ($('[data-f="question"]') || {}).value, answer: a || ($('[data-f="answer"]') || {}).value,
            scores: st.scores, ratingMode: st.mode, epistemic: $('[data-f="epistemic"]').value, errors: errs,
            correction: $('[data-f="correction"]').value, observations: $('[data-f="observations"]').value,
            verification: { status: $('[data-f="vstatus"]').value, note: $('[data-f="vnote"]').value },
            engine: meta.engine, engineModel: meta.engineModel, appVersion: meta.appVersion, language: meta.language, sources: meta.sources
          };
          const msg = $("[data-msg]");
          try {
            const saved = rec ? await inst.update(rec.id, payload) : await inst.add(payload);
            if (saved.warnings && saved.warnings.length) {
              msg.innerHTML = saved.warnings.map(w => `<p class="lev-warn">⚠️ ${esc(w)}</p>`).join("");
              setTimeout(() => done(saved), 1600);
            } else done(saved);
          } catch (e) {
            const list = e.details && e.details.errors ? e.details.errors : [e.message];
            msg.innerHTML = list.map(x => `<p class="lev-err">• ${esc(x)}</p>`).join("");
          }
        };
      });
    }

    /** Panel estadístico, registros, comparación y datos. */
    async function openPanel(inst, opts = {}) {
      const ov = overlay(`<div class="lev-row" style="margin:0"><h3>Evaluación de calidad · LOBO-Q</h3><button class="lev-b s" data-x style="flex:0 0 auto;padding:8px 12px">Cerrar</button></div>
        <p class="lev-note">${esc(NOTICE)} Almacenamiento: <b>${inst.persistent ? "local en este dispositivo" : "memoria temporal (no persistente)"}</b>${inst.encrypted ? " · <b>cifrado</b>" : ""}.</p>
        <div class="lev-tabs"><button data-t="sum" class="on">Resumen</button><button data-t="pen">Pendientes</button><button data-t="rec">Registros</button><button data-t="cmp">Comparar</button><button data-t="dat">Datos</button></div><div data-body></div>`);
      const body = ov.querySelector("[data-body]");
      ov.querySelector("[data-x]").onclick = () => ov.remove();
      ov.addEventListener("click", e => { if (e.target === ov) ov.remove(); });
      const tabs = { sum: renderSummary, pen: renderPending, rec: renderRecords, cmp: renderCompare, dat: renderData };
      const stampD = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
      async function refreshBadge() {
        try { if (inst.locked) return; const p = await inst.pending(); const b = ov.querySelector('.lev-tabs [data-t="pen"]'); b.innerHTML = p.total ? `Pendientes <span class="lev-cnt">${p.total}</span>` : "Pendientes"; } catch (e) { /* noop */ }
      }
      async function downloadPack(msgEl) {
        const { json, count } = await inst.exportCorrectionsPack();
        if (!count) { msgEl.innerHTML = `<p class="lev-note">No hay correcciones para enviar.</p>`; return; }
        download(`LOBO-Q_paquete_correcciones_${stampD()}.json`, json, "application/json");
        msgEl.innerHTML = `<p class="lev-note">✅ Paquete con <b>${count}</b> correcciones generado. Para que LOBO-Q las aprenda: <b>Entrenar → Paquete</b> → elige ese archivo. Como siempre lleva el mismo nombre, reemplaza la versión anterior en lugar de duplicarla.</p>`;
        refreshBadge();
      }
      async function renderPending() {
        const p = await inst.pending();
        const SECTIONS = [
          ["correctionsNotInTraining", "Correcciones aún no enviadas a Entrenar", "Tus correcciones solo mejoran a LOBO-Q si las importas como paquete."],
          ["refutedNoCorrection", "Refutadas sin corrección", "Escribe cómo debió responder para poder enseñárselo."],
          ["seriousNoCorrection", "Con alucinación o error factual y sin corrección", "Son las más importantes de corregir."],
          ["highUnverified", "Puntuación alta pero sin verificar", "Una buena calificación no comprueba que sea verdad: verifícala contra la fuente."]
        ];
        body.innerHTML = `${p.correctionsNotInTraining.length ? `<div class="lev-btns" style="margin-top:4px"><button class="lev-b" data-pk>Generar paquete de correcciones (${p.correctionsNotInTraining.length})</button></div>` : ""}<div data-pm></div>` +
          SECTIONS.map(([k, title, help]) => `<h4>${title} · ${p[k].length}</h4><p class="lev-note" style="margin-top:0">${help}</p>` +
            p[k].slice(0, 30).map(r => `<div class="lev-item lev-row" data-id="${esc(r.id)}" style="flex-wrap:nowrap"><span style="flex:1;min-width:0"><b>${r.mean.toFixed(1)}</b> · ${esc(r.question.slice(0, 80))}</span><button class="lev-b s" data-ed style="flex:0 0 auto;padding:8px 12px">Editar</button></div>`).join("")).join("") +
          (!p.total && !p.highUnverified.length ? `<p class="lev-note">Nada pendiente. 🐺</p>` : "");
        const pk = body.querySelector("[data-pk]"); if (pk) pk.onclick = async () => { await downloadPack(body.querySelector("[data-pm]")); };
        body.querySelectorAll("[data-ed]").forEach(b => b.onclick = async () => { const r = await inst.get(b.closest("[data-id]").dataset.id); if (await openForm(inst, { record: r })) { renderPending(); refreshBadge(); } });
        refreshBadge();
      }
      ov.querySelectorAll(".lev-tabs button").forEach(b => b.onclick = () => { ov.querySelectorAll(".lev-tabs button").forEach(x => x.classList.toggle("on", x === b)); show(b.dataset.t); });
      async function show(t) {
        body.innerHTML = `<p class="lev-note">Cargando…</p>`;
        try {
          if (inst.locked) return renderUnlock(t);
          await tabs[t]();
        } catch (e) { body.innerHTML = `<p class="lev-err">${esc(e.message)}</p>`; }
      }
      function renderUnlock(t) {
        body.innerHTML = `<p class="lev-note">Las evaluaciones están cifradas. Se abren solas al desbloquear LOBO-Q; si no se pudieron abrir con tu PIN, escribe tu contraseña de recuperación.</p><input type="password" class="lev-in" data-p autocomplete="off"><div data-m></div><div class="lev-btns"><button class="lev-b" data-u>Desbloquear</button></div>`;
        body.querySelector("[data-u]").onclick = async () => { try { await inst.unlock(body.querySelector("[data-p]").value); show(t); } catch (e) { body.querySelector("[data-m]").innerHTML = `<p class="lev-err">${esc(e.message)}</p>`; } };
      }
      async function filterBar(onChange, current = {}) {
        const all = await inst.list();
        const versions = [...new Set(all.map(r => r.appVersion))].sort(cmpVersion);
        const engines = [...new Set(all.map(r => r.engine))].sort();
        const wrap = document.createElement("div"); wrap.className = "lev-sel";
        wrap.innerHTML = `<select class="lev-in" data-v><option value="">Todas las versiones</option>${versions.map(v => `<option ${current.appVersion === v ? "selected" : ""}>${esc(v)}</option>`).join("")}</select>
          <select class="lev-in" data-g><option value="">Todos los motores</option>${engines.map(v => `<option ${current.engine === v ? "selected" : ""}>${esc(v)}</option>`).join("")}</select>`;
        wrap.onchange = () => onChange({ appVersion: wrap.querySelector("[data-v]").value || undefined, engine: wrap.querySelector("[data-g]").value || undefined });
        return wrap;
      }
      let filt = {}, groupBy = "day";
      async function renderSummary() {
        const s = await inst.stats(filt, { groupBy });
        body.innerHTML = "";
        body.appendChild(await filterBar(f => { filt = f; renderSummary(); }, filt));
        const d = document.createElement("div");
        if (!s.count) { d.innerHTML = `<p class="lev-note">Aún no hay evaluaciones con este filtro. Evalúa respuestas desde el chat con el botón “Evaluar”.</p>`; body.appendChild(d); return; }
        const bar = (label, val, max, cls = "", txt) => `<div class="lev-bar"><span>${esc(label)}</span><i><u class="${cls}" style="width:${max ? Math.max(0, Math.min(100, 100 * val / max)) : 0}%"></u></i><em>${txt != null ? txt : val}</em></div>`;
        d.innerHTML = `<div class="lev-kpis" style="margin-top:10px"><div class="lev-kpi"><b>${s.count}</b><small>evaluaciones</small></div><div class="lev-kpi"><b>${s.overall.toFixed(2)}</b><small>promedio general (1–5)</small></div><div class="lev-kpi"><b>${s.withErrorsPct}%</b><small>con algún error</small></div></div>
          <h4>Promedio por criterio</h4>${CRITERIA.map(c => bar(c.label, s.averages[c.key], 5, "", s.averages[c.key].toFixed(2))).join("")}
          <h4>Distribución de errores (% de evaluaciones)</h4>${Object.entries(ERROR_TYPES).map(([k, l]) => bar(l, s.errorRates[k], 100, "e", s.errorRates[k] + "%")).join("")}
          <h4>Clasificación epistemológica</h4>${Object.entries(EPISTEMIC).map(([k, l]) => bar(l, s.epistemic[k], s.count, "", s.epistemic[k])).join("")}
          <h4>Verificación de veracidad</h4>${Object.entries(VERIFICATION).map(([k, l]) => bar(l.split(" (")[0], s.verification[k], s.count, k === "refutada" ? "e" : "", s.verification[k])).join("")}
          <p class="lev-note">Con corrección del usuario: <b>${s.withCorrectionPct}%</b>.</p>
          <div class="lev-row"><h4 style="margin:0">Evolución del promedio general</h4><select class="lev-in" data-gb style="width:auto"><option value="day">Por día</option><option value="week">Por semana</option><option value="month">Por mes</option></select></div>
          <div class="lev-fig"><svg data-svg aria-label="Evolución del promedio"></svg></div>`;
        body.appendChild(d);
        d.querySelector("[data-gb]").value = groupBy;
        d.querySelector("[data-gb]").onchange = e => { groupBy = e.target.value; renderSummary(); };
        drawLine(d.querySelector("[data-svg]"), s.timeline);
      }
      function drawLine(svg, tl) {
        const draw = () => {
          const W = svg.clientWidth || 300, H = svg.clientHeight || 170, p = { l: 26, r: 10, t: 10, b: 22 };
          if (!tl.length) { svg.innerHTML = ""; return; }
          const x = i => p.l + (tl.length === 1 ? (W - p.l - p.r) / 2 : i * (W - p.l - p.r) / (tl.length - 1));
          const y = v => p.t + (5 - v) * (H - p.t - p.b) / 4;
          const grid = [1, 2, 3, 4, 5].map(v => `<line x1="${p.l}" x2="${W - p.r}" y1="${y(v)}" y2="${y(v)}" stroke="currentColor" stroke-opacity=".12"/><text x="4" y="${y(v) + 4}" font-size="10" fill="currentColor" fill-opacity=".6">${v}</text>`).join("");
          const pts = tl.map((g, i) => `${x(i)},${y(g.overall)}`).join(" ");
          const every = Math.ceil(tl.length / Math.max(1, Math.floor((W - p.l) / 70)));
          const labels = tl.map((g, i) => i % every === 0 ? `<text x="${x(i)}" y="${H - 6}" font-size="10" text-anchor="middle" fill="currentColor" fill-opacity=".6">${esc(g.period)}</text>` : "").join("");
          const dots = tl.map((g, i) => `<circle cx="${x(i)}" cy="${y(g.overall)}" r="3.5" fill="var(--ice,#5ec8ff)"><title>${esc(g.period)}: ${g.overall} (${g.count})</title></circle>`).join("");
          svg.innerHTML = grid + `<polyline points="${pts}" fill="none" stroke="var(--ice,#5ec8ff)" stroke-width="2"/>` + dots + labels;
        };
        draw();
        if (root.ResizeObserver) new root.ResizeObserver(draw).observe(svg);
      }
      async function renderRecords() {
        body.innerHTML = `<input class="lev-in" data-s placeholder="Buscar en preguntas, respuestas o correcciones…"><div data-l></div>`;
        const lst = body.querySelector("[data-l]");
        const draw = async () => {
          const items = await inst.list({ text: body.querySelector("[data-s]").value, limit: 200 });
          lst.innerHTML = items.length ? items.map(r => `<details class="lev-item" data-id="${esc(r.id)}"><summary><b>${r.mean.toFixed(1)}</b> · ${esc(r.question.slice(0, 90))}<br><span class="lev-tag">${esc(new Date(r.createdAt).toLocaleString())}</span><span class="lev-tag">${esc(r.appVersion)}</span><span class="lev-tag">${esc(r.engine)}</span><span class="lev-tag">${esc(EPISTEMIC[r.epistemic])}</span><span class="lev-tag">${esc(VERIFICATION[r.verification.status].split(" (")[0])}</span>${r.errors.map(e => `<span class="lev-tag e">${esc(errLabel(e))}</span>`).join("")}</summary>
            <p class="lev-note">${CRITERIA.map(c => `${c.label}: <b>${r.scores[c.key]}</b>`).join(" · ")}</p>
            <h4>Respuesta original</h4><div class="lev-box">${esc(r.answer)}</div>
            ${r.correction ? `<h4>Corrección</h4><div class="lev-box">${esc(r.correction)}</div>` : ""}
            ${r.observations ? `<h4>Observaciones</h4><div class="lev-box">${esc(r.observations)}</div>` : ""}
            <div class="lev-btns"><button class="lev-b s" data-ed>Editar</button><button class="lev-b d" data-del>Eliminar</button></div></details>`).join("") : `<p class="lev-note">Sin registros.</p>`;
          lst.querySelectorAll("[data-ed]").forEach(b => b.onclick = async () => { const id = b.closest("[data-id]").dataset.id; const r = await inst.get(id); if (await openForm(inst, { record: r })) draw(); });
          lst.querySelectorAll("[data-del]").forEach(b => b.onclick = async () => {
            if (b.dataset.sure) { await inst.remove(b.closest("[data-id]").dataset.id); draw(); }
            else { b.dataset.sure = "1"; b.textContent = "Toca otra vez para eliminar"; }
          });
        };
        body.querySelector("[data-s]").oninput = draw; draw();
      }
      async function renderCompare(by = "appVersion") {
        const c = await inst.compare({ by });
        const fmtD = v => v == null ? "–" : (v > 0 ? "+" : "") + v;
        body.innerHTML = `<div class="lev-sel"><select class="lev-in" data-by><option value="appVersion">Por versión del asistente</option><option value="engine">Por motor de respuesta</option><option value="appVersion+engine">Por versión y motor</option></select></div>
          ${c.groups.length ? `<div class="lev-scroll" style="margin-top:10px"><table class="lev-tbl"><tr><th>Grupo</th><th>n</th><th>Prom.</th>${CRITERIA.map(k => `<th>${k.label.slice(0, 5)}.</th>`).join("")}<th>% err.</th><th>% refut.</th></tr>
            ${c.groups.map(g => `<tr><td>${esc(g.key)}${g.smallSample ? " ⚠️" : ""}</td><td>${g.count}</td><td>${g.overall.toFixed(2)}</td>${CRITERIA.map(k => `<td>${g.averages[k.key].toFixed(2)}</td>`).join("")}<td>${g.withErrorsPct}</td><td>${g.refutedPct}</td></tr>`).join("")}</table></div>
            ${c.deltas.length ? `<h4>Diferencia contra “${esc(c.baseline)}”</h4><div class="lev-scroll"><table class="lev-tbl"><tr><th>Grupo</th><th>Prom.</th>${CRITERIA.map(k => `<th>${k.label.slice(0, 5)}.</th>`).join("")}<th>% err.</th></tr>${c.deltas.map(d => `<tr><td>${esc(d.key)}</td><td>${fmtD(d.overall)}</td>${CRITERIA.map(k => `<td>${fmtD(d.criteria[k.key])}</td>`).join("")}<td>${fmtD(d.withErrorsPct)}</td></tr>`).join("")}</table></div>` : ""}
            ${c.warnings.map(w => `<p class="lev-warn">⚠️ ${esc(w)}</p>`).join("")}` : `<p class="lev-note">Sin datos para comparar.</p>`}
          <p class="lev-note">Las diferencias reflejan tus calificaciones manuales, no una medición automática ni una prueba de veracidad.</p>`;
        const sel = body.querySelector("[data-by]"); sel.value = by; sel.onchange = () => renderCompare(sel.value);
      }
      function privacyText(info) {
        if (info.encrypted && info.host) return `🔒 Cifradas (AES-256) y ligadas a tu PIN de LOBO-Q: se abren solas al desbloquear la app y se cierran al bloquearla. ${info.recovery ? "Contraseña de recuperación configurada." : "<b>Recomendado:</b> guarda una contraseña de recuperación por si algún día no se pudieran abrir con el PIN."}`;
        if (info.encrypted) return `🔒 Cifradas con contraseña de recuperación. Si la olvidas no se pueden recuperar.`;
        return `⚠️ Se guardan solo en este dispositivo, pero <b>sin cifrar</b>.`;
      }
      async function renderData() {
        const info = await inst.encryptionInfo();
        body.innerHTML = `<h4>Exportar</h4><div class="lev-btns" style="margin-top:4px"><button class="lev-b s" data-j>JSON</button><button class="lev-b s" data-c>CSV (Excel)</button></div>
          <h4>Importar</h4><p class="lev-note">Acepta JSON exportado por lobo-evaluator o CSV con las mismas columnas. Los registros inválidos se reportan y no se guardan.</p>
          <select class="lev-in" data-cf><option value="skip">Si el id ya existe: conservar el actual</option><option value="newer">Si el id ya existe: quedarse con el más reciente</option><option value="overwrite">Si el id ya existe: reemplazar</option></select>
          <div class="lev-btns"><button class="lev-b s" data-i>Elegir archivo…</button></div><input type="file" data-f accept=".json,.csv,application/json,text/csv" hidden><div data-r></div>
          <h4>Enseñar a LOBO-Q con tus correcciones</h4><p class="lev-note">Genera un paquete con tus correcciones para importarlo en Entrenar → Paquete. Nada se aprende sin que tú lo importes.</p>
          <div class="lev-btns"><button class="lev-b s" data-pk>Generar paquete de correcciones</button></div><div data-pm></div>
          ${inst.hostKey ? `<h4>Respaldo cifrado de evaluaciones</h4><p class="lev-note">Archivo <b>.loboeval</b> cifrado con tu PIN de LOBO-Q. Sirve para pasar tus evaluaciones a otro equipo: primero restaura tu respaldo .lobo y después importa este archivo.</p>
          <div class="lev-btns"><button class="lev-b s" data-se>Exportar .loboeval</button><button class="lev-b s" data-si>Importar .loboeval</button></div><input type="file" data-sf accept=".loboeval,application/json" hidden><div data-sm></div>` : ""}
          <h4>Privacidad</h4><p class="lev-note">${privacyText(info)}</p>
          ${!info.encrypted && inst.hostKey ? `<div class="lev-btns"><button class="lev-b s" data-eh>Cifrar con mi PIN de LOBO-Q</button></div>` : ""}
          ${!info.encrypted && !inst.hostKey ? `<input type="password" class="lev-in" data-pw placeholder="Contraseña (mínimo 8 caracteres)" autocomplete="new-password"><div class="lev-btns"><button class="lev-b s" data-en>Activar cifrado</button></div>` : ""}
          ${info.encrypted ? `<input type="password" class="lev-in" data-rp placeholder="${info.recovery ? "Nueva contraseña de recuperación" : "Contraseña de recuperación (mínimo 8)"}" autocomplete="new-password"><div class="lev-btns"><button class="lev-b s" data-rs>${info.recovery ? "Cambiar contraseña de recuperación" : "Guardar contraseña de recuperación"}</button></div>` : ""}
          <h4>Borrar</h4><input class="lev-in" data-cl placeholder='Escribe BORRAR para eliminar todas las evaluaciones'><div class="lev-btns"><button class="lev-b d" data-clb>Borrar todo</button></div><div data-m></div>`;
        const $ = s => body.querySelector(s), stamp = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
        $("[data-j]").onclick = async () => download(`lobo-evaluaciones_${stamp()}.json`, await inst.exportJSON(), "application/json");
        $("[data-c]").onclick = async () => download(`lobo-evaluaciones_${stamp()}.csv`, await inst.exportCSV(), "text/csv;charset=utf-8");
        $("[data-i]").onclick = () => $("[data-f]").click();
        $("[data-f]").onchange = async e => {
          const f = e.target.files[0]; e.target.value = ""; if (!f) return;
          const r = $("[data-r]");
          try {
            const text = await f.text();
            const rep = /\.csv$/i.test(f.name) || f.type.includes("csv") ? await inst.importCSV(text, { onConflict: $("[data-cf]").value }) : await inst.importJSON(text, { onConflict: $("[data-cf]").value });
            r.innerHTML = `<p class="lev-note">Importadas: <b>${rep.imported}</b> · reemplazadas: ${rep.overwritten} · omitidas: ${rep.skipped} · inválidas: ${rep.invalid}</p>` + rep.errors.slice(0, 8).map(x => `<p class="lev-err">Fila ${x.row}: ${esc(x.errors.join(" "))}</p>`).join("");
          } catch (err) { r.innerHTML = `<p class="lev-err">${esc(err.message)}</p>`; }
        };
        $("[data-pk]").onclick = () => downloadPack($("[data-pm]"));
        if ($("[data-se]")) $("[data-se]").onclick = async () => { try { download(`lobo-evaluaciones_${stampD()}.loboeval`, await inst.exportSealed(), "application/json"); $("[data-sm]").innerHTML = `<p class="lev-note">Respaldo cifrado exportado.</p>`; } catch (e) { $("[data-sm]").innerHTML = `<p class="lev-err">${esc(e.message)}</p>`; } };
        if ($("[data-si]")) { $("[data-si]").onclick = () => $("[data-sf]").click(); $("[data-sf]").onchange = async e => { const f = e.target.files[0]; e.target.value = ""; if (!f) return; try { const rep = await inst.importSealed(await f.text(), undefined, { onConflict: "newer" }); $("[data-sm]").innerHTML = `<p class="lev-note">Importadas: <b>${rep.imported}</b> · actualizadas: ${rep.overwritten} · omitidas: ${rep.skipped} · inválidas: ${rep.invalid}</p>`; } catch (err) { $("[data-sm]").innerHTML = `<p class="lev-err">${esc(err.message)}</p>`; } }; }
        if ($("[data-eh]")) $("[data-eh]").onclick = async () => { try { await inst.attachHostKey(inst.hostKey); renderData(); } catch (e) { $("[data-m]").innerHTML = `<p class="lev-err">${esc(e.message)}</p>`; } };
        if ($("[data-rs]")) $("[data-rs]").onclick = async () => { try { await inst.setRecoveryPassphrase($("[data-rp]").value); $("[data-m]").innerHTML = `<p class="lev-note">Contraseña de recuperación guardada. Anótala en un lugar seguro.</p>`; setTimeout(renderData, 1200); } catch (e) { $("[data-m]").innerHTML = `<p class="lev-err">${esc(e.message)}</p>`; } };
        if ($("[data-en]")) $("[data-en]").onclick = async () => { try { const r = await inst.enableEncryption({ passphrase: $("[data-pw]").value }); $("[data-m]").innerHTML = `<p class="lev-note">Cifrado activado (${r.encrypted} registros).</p>`; setTimeout(renderData, 900); } catch (e) { $("[data-m]").innerHTML = `<p class="lev-err">${esc(e.message)}</p>`; } };
        $("[data-clb]").onclick = async () => { if ($("[data-cl]").value !== "BORRAR") { $("[data-m]").innerHTML = `<p class="lev-err">Escribe BORRAR para confirmar.</p>`; return; } await inst.clear({ confirm: true }); $("[data-m]").innerHTML = `<p class="lev-note">Evaluaciones borradas.</p>`; };
      }
      show(opts.tab || "sum");
      refreshBadge();
      return ov;
    }
    return { openForm, openPanel, closeAll, injectCSS };
  })();

  return Object.freeze({
    __isLoboEvaluator: true,
    VERSION, SCHEMA, CRITERIA, EPISTEMIC, EPISTEMIC_HELP, ERROR_TYPES, VERIFICATION, LIMITS, NOTICE, DB_NAME, CSV_COLUMNS,
    LoboEvaluatorError, create, validate, recordMean, parseCSV, ui,
    _internal: { cmpVersion, periodKey, applyFilter, summarize }
  });
});
