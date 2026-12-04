/*!
 * lobo-ia.js · v1.0.0 — IA conversacional en el teléfono para LOBO-Q
 * Motor: wllama (llama.cpp compilado a WebAssembly) en CPU. Funciona en Safari/iPhone sin WebGPU.
 * - Responde en el chat con un modelo de lenguaje local, apoyado en el contexto que LOBO-Q recupera
 *   de tus normas, documentos y entrenamiento (cita [n], no inventa).
 * - Recuerda la conversación de la sesión (sin guardarla ni aprender de ella).
 * - "Conversar sobre este documento": preguntas libres sobre el último archivo analizado (📎).
 * - "Analizar con IA": dictamen narrativo del documento (lectura por partes si es largo).
 * No modifica app.js. El modelo se descarga una vez (Hugging Face) y luego funciona sin conexión.
 * Uso personal de Brando de Jesús Villalobos Villalobos.
 */
(function () {
  "use strict";
  if (window.LoboIA) return;

  /* ═════════════ Configuración ═════════════ */
  const MODELS = {
    qwen05: { label: "Qwen 2.5 · 0.5B (≈490 MB) · recomendado para iPhone", short: "Qwen 0.5B", url: "https://huggingface.co/Qwen/Qwen2.5-0.5B-Instruct-GGUF/resolve/main/qwen2.5-0.5b-instruct-q4_k_m.gguf" },
    llama1b: { label: "Llama 3.2 · 1B (≈810 MB) · equilibrio", short: "Llama 1B", url: "https://huggingface.co/bartowski/Llama-3.2-1B-Instruct-GGUF/resolve/main/Llama-3.2-1B-Instruct-Q4_K_M.gguf" },
    qwen15: { label: "Qwen 2.5 · 1.5B (≈1.1 GB) · mejor español; iPhone 15 Pro o más nuevo / Android 8 GB", short: "Qwen 1.5B", url: "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf" },
    custom: { label: "Otro modelo (URL de archivo .gguf)", short: "Personalizado", url: "" },
    file: { label: "Archivo .gguf guardado en este dispositivo", short: "Archivo local", url: "" }
  };
  const CTX_CHARS = { 2048: 2600, 4096: 5200, 8192: 10000 };
  const SKIP_INTENTS = new Set(["greet", "thanks", "bye", "help", "about", "howareyou", "creator", "learn", "toEN", "toES", "more", "analyzeHint"]);
  const LSK = "loboia_cfg", BUSY = "loboia_busy";
  const DEF = { model: "qwen05", customUrl: "", auto: true, compact: true, gpu: false, ctx: 4096, active: false };
  const cfg = (() => { try { return { ...DEF, ...JSON.parse(localStorage.getItem(LSK) || "{}") }; } catch (e) { return { ...DEF }; } })();
  const saveCfg = () => { try { localStorage.setItem(LSK, JSON.stringify(cfg)); } catch (e) { /* noop */ } };
  const setBusy = v => { try { v ? localStorage.setItem(BUSY, v) : localStorage.removeItem(BUSY); } catch (e) { /* noop */ } };
  const abs = p => new URL(p, location.href).href;

  const S = { wl: null, mod: null, loadedKey: "", loading: null, gen: null, history: [], doc: null, docFile: null, crashed: "", status: "" };
  const $ = (s, r = document) => r.querySelector(s);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const L = () => window.__LOBOQ;
  const isUnlocked = () => { const a = $("#app"); return !!(a && !a.classList.contains("hidden")); };
  const md = t => { try { return L().md(t); } catch (e) { return esc(t).replace(/\n/g, "<br>"); } };
  const clean = s => String(s).replace(/[\uFFFD\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
  const nrm = s => String(s).normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/\s+/g, " ").trim();

  // Las cancelaciones internas del motor no son errores de la app.
  window.addEventListener("unhandledrejection", e => { const r = e.reason; if (r && (r.name === "AbortError" || r.name === "WllamaAbortError" || /Operation aborted/.test(r.message || r))) e.preventDefault(); });
  // Si la app se cerró durante una carga o generación, se desactiva el modo automático.
  try { const b = localStorage.getItem(BUSY); if (b) { S.crashed = b; cfg.auto = false; cfg.active = false; saveCfg(); localStorage.removeItem(BUSY); } } catch (e) { /* noop */ }

  /* ═════════════ Motor (wllama) ═════════════ */
  function modelKey() { return cfg.model === "custom" ? "custom:" + cfg.customUrl : cfg.model; }
  function modelShort() { return (MODELS[cfg.model] || {}).short || "IA"; }
  async function ensureModel(onProgress, file) {
    if (S.wl && S.loadedKey === modelKey() && !file) return S.wl;
    if (S.loading) return S.loading;
    S.loading = (async () => {
      setBusy("load");
      try {
        if (!S.mod) S.mod = await import(abs("wllama.js"));
        if (S.wl) { try { await S.wl.exit(); } catch (e) { /* noop */ } S.wl = null; S.loadedKey = ""; }
        const wl = new S.mod.Wllama({ default: abs("wllama.wasm") }, { suppressNativeLog: true, allowOffline: true });
        try { wl.setCompat({ wasm: abs("wllama-compat.wasm") }); } catch (e) { /* versiones sin compat */ }
        const params = { n_ctx: +cfg.ctx || 4096, n_parallel: 1, n_gpu_layers: cfg.gpu ? 99 : 0, progressCallback: p => onProgress && onProgress(p) };
        if (!window.crossOriginIsolated) params.n_threads = 1;
        if (cfg.model === "file") {
          if (!file) {
            // reutiliza el archivo local guardado en caché
            const list = await wl.cacheManager.list();
            const ent = list.find(e => e.name.includes("lobo_local_"));
            if (!ent) throw new Error("Elige primero el archivo .gguf del dispositivo.");
            const blob = await wl.cacheManager.open(ent.name);
            await wl.loadModel([blob], params);
          } else {
            try { await wl.cacheManager.write("lobo_local_" + file.name.replace(/[^\w.\-]/g, "_"), file.stream(), { etag: String(file.size), originalSize: file.size, originalURL: "local:" + file.name }); } catch (e) { /* si no se puede guardar, se carga igual */ }
            await wl.loadModel([file], params);
          }
        } else {
          const url = cfg.model === "custom" ? cfg.customUrl : MODELS[cfg.model].url;
          if (!/^(https:\/\/|http:\/\/localhost[:/]).+\.gguf(\?.*)?$/i.test(url)) throw new Error("La URL del modelo debe ser https y terminar en .gguf");
          await wl.loadModelFromUrl(url, params);
        }
        S.wl = wl; S.loadedKey = modelKey(); cfg.active = true; saveCfg();
        return wl;
      } finally { setBusy(null); S.loading = null; }
    })();
    return S.loading;
  }
  async function unload() { if (S.gen) S.gen.abort(); if (S.wl) { try { await S.wl.exit(); } catch (e) { /* noop */ } } S.wl = null; S.loadedKey = ""; cfg.active = false; saveCfg(); }
  async function cachedModels() {
    try {
      if (!S.mod) S.mod = await import(abs("wllama.js"));
      const cm = S.wl ? S.wl.cacheManager : new S.mod.CacheManager();
      return await cm.list();
    } catch (e) { return []; }
  }
  async function clearModels() {
    if (!S.mod) S.mod = await import(abs("wllama.js"));
    await unload();
    const cm = new S.mod.CacheManager(); await cm.clear();
  }

  function isDegenerate(t) {
    const tail = t.slice(-260);
    if (/([a-záéíóúñ]{2,10})\1{3,}/i.test(tail)) return true;
    if (/[a-záéíóúñ]{30,}/i.test(tail)) return true;
    if (/[�]{2,}/.test(tail)) return true;
    const w = tail.split(/\s+/).filter(Boolean);
    return w.length > 30 && new Set(w).size / w.length < 0.3;
  }
  /** Genera en streaming. onToken(textoAcumulado), onProgress(fracción de lectura del prompt). */
  async function generate(messages, opts = {}) {
    try { return await generateOnce(messages, opts); }
    catch (e) {   // un token con bytes UTF-8 incompletos puede romper el flujo: se reintenta una vez
      if (/utf-?8/i.test(String(e && e.message))) return await generateOnce(messages, { ...opts, temp: (opts.temp || 0.3) + 0.1 });
      throw e;
    }
  }
  async function generateOnce(messages, { onToken, onProgress, maxTokens = 450, temp = 0.3 } = {}) {
    const wl = await ensureModel();
    if (S.gen) S.gen.abort();
    const ac = new AbortController(); S.gen = ac;
    setBusy("gen");
    let acc = "";
    try {
      const it = await wl.createChatCompletion({ messages, stream: true, max_tokens: maxTokens, temp, top_p: 0.9, top_k: 40, min_p: 0.05, penalty_repeat: 1.12, penalty_last_n: 128, abortSignal: ac.signal, return_progress: true });
      for await (const ch of it) {
        if (ch.prompt_progress && onProgress) { const pp = ch.prompt_progress; if (pp.total) onProgress(pp.processed / pp.total); }
        const d = ch.choices && ch.choices[0] && ch.choices[0].delta && ch.choices[0].delta.content;
        if (d) { acc += d; onToken && onToken(acc); if (!S.noGuard && isDegenerate(acc)) { ac.abort(); throw Object.assign(new Error("degenerate"), { partial: acc }); } }
      }
      return acc.trim();
    } catch (e) {
      if (e && typeof e === "object" && e.partial === undefined) { try { e.partial = acc; } catch (x) { /* noop */ } }
      throw e;
    } finally { setBusy(null); if (S.gen === ac) S.gen = null; }
  }

  /** Cuenta tokens reales del modelo cargado (aprox. si falla). */
  async function countTokens(text) {
    try { return (await S.wl.tokenize(text, { addSpecial: false, parseSpecial: false })).length; } catch (e) { return Math.ceil(text.length / 3); }
  }
  function nCtx() { try { const i = S.wl.getLoadedContextInfo(); return Math.min(i.n_ctx || +cfg.ctx, i.n_ctx_train || Infinity); } catch (e) { return +cfg.ctx || 4096; } }
  /** Caracteres por token del modelo para un texto de muestra (para presupuestar contexto). */
  async function charsPerToken(sample) {
    const t = String(sample || "").slice(0, 3000); if (t.length < 200) return 3;
    return Math.max(1, Math.min(5, t.length / Math.max(1, await countTokens(t))));
  }
  /** Ajusta el prompt al contexto del modelo: build(presupuestoEnCaracteres) → messages. */
  async function fit(build, budget, maxTokens) {
    const limit = nCtx() - maxTokens - 48;
    let messages = build(budget);
    for (let i = 0; i < 6; i++) {
      const n = await countTokens(messages.map(m => m.content).join("\n")) + messages.length * 8;
      if (n <= limit) return messages;
      const nb = Math.floor(budget * (limit / n) * 0.9);
      if (budget <= 300) break;
      budget = Math.max(300, nb); messages = build(budget);
    }
    const n = await countTokens(messages.map(m => m.content).join("\n")) + messages.length * 8;
    if (n > limit) throw new Error("La pregunta no cabe en la memoria del modelo; elige un contexto más largo en Ajustes.");
    return messages;
  }

  /* ═════════════ Recuperación de contexto ═════════════ */
  const headerCache = new Map();
  function repeatedLines(key, texts) {
    if (headerCache.has(key)) return headerCache.get(key);
    const cnt = new Map();
    for (const t of texts) for (const l of new Set(String(t).split(/\n+/).map(nrm).filter(Boolean))) cnt.set(l, (cnt.get(l) || 0) + 1);
    const min = Math.max(3, Math.ceil(texts.length * 0.3));
    const set = new Set([...cnt].filter(([, c]) => c >= min).map(([l]) => l));
    headerCache.set(key, set); return set;
  }
  function cleanText(text, rep) { return String(text || "").split(/\n+/).filter(l => l.trim() && !rep.has(nrm(l)) && !/^\s*\d{1,3}\s*$/.test(l)).join("\n"); }
  function labelOf(d) { return d.origin === "user" ? `${d.src || d.n || "Mi entrenamiento"}${d.page ? " p." + d.page : ""}` : `${d.n}${d.c ? " §" + d.c : ""}`; }
  function textOf(d) {
    if (d.type === "qa") return `Pregunta entrenada: ${d.qq}\nRespuesta entrenada: ${d.a}`;
    if (d.origin === "base") { const g = (window.LOBO_SIMPLE || {})[d.id]; return [g ? `En corto: ${g[0]}` : "", d.es, d.ev ? `Evidencia típica: ${d.ev}` : ""].filter(Boolean).join("\n"); }
    const st = L().state, items = st && st.user ? st.user.items.filter(i => i.grp === d.grp) : [];
    return cleanText(d.es, d.grp ? repeatedLines("g:" + d.grp, items.map(i => i.es)) : new Set());
  }
  function docHits(question, k = 4) {
    if (!S.doc) return [];
    const qt = new Set(L().qTokens(question).filter(t => t.length > 2));
    const N = S.doc.chunks.length, df = new Map();
    for (const c of S.doc.chunks) for (const t of c.tk) df.set(t, (df.get(t) || 0) + 1);
    const sc = S.doc.chunks.map((c, i) => {
      let s = 0; const tf = new Map(); for (const t of c.tk) if (qt.has(t)) tf.set(t, (tf.get(t) || 0) + 1);
      for (const [t, f] of tf) s += Math.log(1 + N / (df.get(t) || 1)) * (f / (f + 1.2));
      return { i, s, c };
    }).filter(x => x.s > 0).sort((a, b) => b.s - a.s);
    return sc.slice(0, k);
  }
  function buildContext(question, budget) {
    headerCache.clear();
    const frags = []; let total = 0;
    const push = (label, title, text) => {
      if (total >= budget) return;
      let t = String(text).replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim(); if (!t) return;
      const room = budget - total; if (frags.length && room < 200) { total = budget; return; } if (t.length > room) t = t.slice(0, Math.max(200, room)).replace(/\s+\S*$/, "") + " …";
      frags.push({ n: frags.length + 1, label, title: title && title !== label ? title : "", text: t }); total += t.length;
    };
    // 1) documento activo (conversación sobre el último archivo analizado)
    const dh = docHits(question, 4);
    const refersDoc = /\b(documento|archivo|procedimiento|guia|manual|instructivo|este|esta|document|file)\b/.test(nrm(question));
    if (S.doc && (dh.length || refersDoc)) {
      const picks = dh.length ? dh.map(x => x.c) : S.doc.chunks.slice(0, 2);
      for (const c of picks) push(`${S.doc.name}${c.page ? " p." + c.page : ""}`, "documento activo", c.text);
    }
    // 2) base de LOBO-Q (normas, entrenamiento) con reordenamiento por densidad de términos
    const qt = new Set(L().qTokens(question).filter(t => t.length > 2));
    const res = L().search(question, 10).filter(r => r.s >= 2).map(r => {
      const t = textOf(r.d); const hits = L().tokens(t).filter(x => qt.has(x)).length;
      return { d: r.d, t, rank: r.s + Math.min(6, hits * 0.8) - (t.length < 150 ? 4 : 0) };
    }).sort((a, b) => b.rank - a.rank);
    for (const r of res) push(labelOf(r.d), r.d.t || r.d.qq || "", r.t);
    return frags;
  }
  function systemPrompt(lang) {
    return lang === "en"
      ? `You are LOBO-Q, Brando's quality and audit assistant (ISO standards, health regulations, paper lab). Speak naturally, like an expert colleague, in English.
Rules: base your answer on the CONTEXT and cite fragments like [1]; if the context does not contain it, say so and do not invent clauses, figures or requirements; start with a direct 1–2 sentence answer, then details in bullets only if useful; keep it under ~200 words unless asked for more; use the previous messages to understand follow-ups.`
      : `Eres LOBO-Q, el asistente de calidad y auditoría de Brando (normas ISO, regulación sanitaria, laboratorio papelero). Hablas en español natural, como un colega experto.
Reglas: basa tu respuesta en el CONTEXTO y cita los fragmentos así [1]; si el contexto no lo contiene, dilo y no inventes cláusulas, cifras ni requisitos; empieza con una respuesta directa de 1 o 2 frases y luego da detalle en viñetas solo si ayuda; máximo unas 200 palabras salvo que pidan más; usa los mensajes anteriores para entender preguntas de seguimiento como "¿y eso?" o "dame un ejemplo".`;
  }
  function langOf(q) { try { return L().detectLang(q) === "en" ? "en" : "es"; } catch (e) { return "es"; } }

  /* ═════════════ Interfaz en el chat ═════════════ */
  const CSS = `.ia-tag{display:inline-block;font-size:10.5px;padding:2px 7px;border-radius:999px;border:1px solid var(--ice2,#2a8fc4);color:var(--ice,#5ec8ff);margin-bottom:6px}
.ia-prog{height:4px;background:var(--bg2,#111823);border-radius:999px;overflow:hidden;margin:6px 0}.ia-prog i{display:block;height:100%;width:0;background:var(--ice,#5ec8ff);transition:width .2s}
.ia-collapsed>*:not(.ia-toggle){display:none!important}
.ia-toggle{background:none;border:0;color:var(--mut,#8b9bb0);font:inherit;font-size:12.5px;padding:0;cursor:pointer}
#ia-docchip{display:flex;align-items:center;gap:8px;margin:0 12px 6px;padding:6px 10px;border:1px solid var(--ice2,#2a8fc4);border-radius:12px;font-size:12.5px;color:var(--ice,#5ec8ff);background:var(--bg2,#111823)}
#ia-docchip span{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}#ia-docchip button{background:none;border:0;color:var(--mut,#8b9bb0);font-size:16px;min-width:32px;min-height:32px}
.ia-run{margin-top:8px}.ia-status{font-size:12.5px;color:var(--mut,#8b9bb0);margin:6px 0}`;
  function css() { if (!$("#ia-style")) { const s = document.createElement("style"); s.id = "ia-style"; s.textContent = CSS; document.head.appendChild(s); } }
  function newBotMsg() {
    const el = document.createElement("div"); el.className = "msg bot"; el.dataset.ia = "1";
    el.innerHTML = `<div class="av"><svg><use href="#wolf"/></svg></div><div class="bub"></div>`;
    $("#msgs").appendChild(el); scroll(); return $(".bub", el);
  }
  const scroll = () => { const m = $("#msgs"); if (m) m.scrollTop = m.scrollHeight; };
  function finishBubble(bub, { text, frags, error, onRegenerate }) {
    const head = `<span class="ia-tag">🐺 IA en el teléfono · ${esc(modelShort())}</span>`;
    bub.innerHTML = head + (text ? md(text) : "") + (error ? `<p><i>${esc(error)}</i></p>` : "") +
      (frags && frags.length ? `<div class="src">📚 ${frags.map(f => `[${f.n}] ${esc(f.label)}`).join(" · ")}</div>` : "");
    bub.dataset.levEngine = "ia-local"; bub.dataset.levModel = MODELS[cfg.model] ? (cfg.model === "custom" ? cfg.customUrl.split("/").pop() : MODELS[cfg.model].short) : "";
    const acts = document.createElement("div"); acts.className = "acts";
    if (text) { const c = document.createElement("button"); c.className = "btn sec sm"; c.textContent = "Copiar"; c.onclick = () => navigator.clipboard && navigator.clipboard.writeText(text + "\n— LOBO-Q (IA)"); acts.appendChild(c); }
    if (onRegenerate) { const r = document.createElement("button"); r.className = "btn sec sm"; r.textContent = "Regenerar"; r.onclick = onRegenerate; acts.appendChild(r); }
    bub.appendChild(acts); scroll();
  }
  function questionBefore(msgEl) {
    let p = msgEl && msgEl.previousElementSibling;
    while (p && !p.classList.contains("me")) p = p.previousElementSibling;
    return p ? ($(".bub", p) || p).textContent.trim() : "";
  }

  /** Responde una pregunta con la IA (conversación + contexto recuperado). */
  async function answer(question, { localBub = null } = {}) {
    css();
    const lang = langOf(question);
    const bub = newBotMsg();
    let frags = [];
    const build = budget => {
      frags = buildContext(question, budget);
      const ctxText = frags.length ? frags.map(f => `[${f.n}] ${f.label}${f.title ? " — " + f.title : ""}\n${f.text}`).join("\n\n") : (lang === "en" ? "(nothing found in LOBO-Q's base)" : "(no se encontró nada en la base de LOBO-Q)");
      const turns = budget <= 400 ? 0 : budget < 1200 ? 2 : 6, per = budget < 1200 ? 300 : 700;
      const hist = (turns ? S.history.slice(-turns) : []).map(h => ({ role: h.role, content: h.content.slice(0, per) }));
      return [{ role: "system", content: systemPrompt(lang) }, ...hist, { role: "user", content: `CONTEXTO:\n${ctxText}\n\n${lang === "en" ? "QUESTION" : "PREGUNTA"}: ${question}` }];
    };
    frags = buildContext(question, CTX_CHARS[cfg.ctx] || 5200);
    const head = `<span class="ia-tag">🐺 IA en el teléfono · ${esc(modelShort())}</span>`;
    const stopBtn = `<div class="ia-run"><button class="btn sec sm" data-ia-stop>Detener</button></div>`;
    let loadingModel = !S.wl || S.loadedKey !== modelKey();
    bub.innerHTML = head + `<div class="ia-body"><p class="ia-status">${loadingModel ? "Cargando el modelo…" : `Leyendo ${frags.length} fragmento(s) de tu base…`}</p><div class="ia-prog"><i></i></div></div>` + stopBtn;
    const body = $(".ia-body", bub);
    const bar = () => $(".ia-prog i", bub), status = () => $(".ia-status", bub);
    const wireStop = () => { const s = $("[data-ia-stop]", bub); if (s) s.onclick = () => { if (S.gen) { S.gen.__user = true; S.gen.abort(); } }; };
    wireStop();
    try {
      if (loadingModel) await ensureModel(p => { if (bar() && p.total) bar().style.width = Math.round(100 * p.loaded / p.total) + "%"; });
      const cpt = await charsPerToken(frags.map(f => f.text).join("\n"));
      const messages = await fit(build, Math.floor((nCtx() - 450 - 350) * cpt), 450);
      if (status()) status().textContent = `Leyendo ${frags.length} fragmento(s) de tu base…`;
      if (bar()) bar().style.width = "0%";
      let started = false;
      const text = await generate(messages, {
        onProgress: f => { if (!started && bar()) bar().style.width = Math.round(f * 100) + "%"; },
        onToken: acc => { started = true; body.innerHTML = md(acc); scroll(); }
      });
      if (!text) throw new Error("La IA no generó texto.");
      S.history.push({ role: "user", content: question }, { role: "assistant", content: clean(text) });
      finishBubble(bub, { text, frags, onRegenerate: () => { bub.closest(".msg").remove(); S.history.splice(-2, 2); answer(question, { localBub }); } });
      if (localBub && cfg.compact) collapse(localBub);
      return text;
    } catch (e) {
      const user = S.gen === null && e && (e.name === "AbortError" || e.name === "WllamaAbortError");
      let msg;
      if (e && e.message === "degenerate") msg = "La IA empezó a generar texto incoherente y la detuve. Prueba “Regenerar”, un modelo más grande, o usa la respuesta de la base.";
      else if (e && (e.name === "AbortError" || e.name === "WllamaAbortError")) msg = "Detenido.";
      else msg = "No se pudo usar la IA: " + (e && e.message || e) + (/fetch|network|Failed/i.test(String(e && e.message)) ? " (la primera descarga necesita internet)" : "");
      finishBubble(bub, { text: e && e.partial && !/degenerate/.test(e.message) ? e.partial : "", frags, error: msg, onRegenerate: () => { bub.closest(".msg").remove(); answer(question, { localBub }); } });
      return null;
    }
  }
  function collapse(bub) {
    if (bub.classList.contains("ia-collapsed")) return;
    const t = document.createElement("button"); t.className = "ia-toggle"; t.type = "button"; t.textContent = "Ver respuesta de la base ▾";
    t.onclick = () => { const c = bub.classList.toggle("ia-collapsed"); t.textContent = c ? "Ver respuesta de la base ▾" : "Ocultar respuesta de la base ▴"; };
    bub.prepend(t); bub.classList.add("ia-collapsed");
  }

  /* ═════════════ Documentos: captura, conversación y dictamen ═════════════ */
  document.addEventListener("change", e => { const t = e.target; if (t && t.id === "fileChat" && t.files && t.files[0]) S.docFile = t.files[0]; }, true);
  async function extractText(file) {
    const ext = (file.name.split(".").pop() || "").toLowerCase();
    if (ext === "pdf" || file.type === "application/pdf") {
      const pdfjs = window.pdfjsLib; if (!pdfjs) throw new Error("El lector de PDF no está cargado.");
      const doc = await pdfjs.getDocument({ data: await file.arrayBuffer() }).promise; const pages = [];
      for (let i = 1; i <= doc.numPages; i++) {
        const tc = await (await doc.getPage(i)).getTextContent(); let last = null, txt = "";
        for (const it of tc.items) { if (last !== null && Math.abs(it.transform[5] - last) > 2) txt += "\n"; else if (txt && !txt.endsWith(" ")) txt += " "; txt += it.str; last = it.transform[5]; }
        pages.push({ n: i, text: txt.trim() });
      }
      return pages;
    }
    if (ext === "docx") {
      const JSZip = window.JSZip; if (!JSZip) throw new Error("El lector de Word no está cargado.");
      const xml = await (await JSZip.loadAsync(await file.arrayBuffer())).file("word/document.xml").async("string");
      return [{ n: 1, text: xml.replace(/<\/w:p>/g, "\n").replace(/<[^>]+>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, "&") }];
    }
    if (/^(txt|md|csv)$/.test(ext)) return [{ n: 1, text: await file.text() }];
    throw new Error("Para conversar con fotos o PDF escaneados, primero usa “Entrenar con este documento”.");
  }
  async function setActiveDoc(file) {
    const pages = await extractText(file);
    const rep = repeatedLines("doc:" + file.name + file.size, pages.map(p => p.text));
    const chunks = [];
    for (const p of pages) {
      const paras = cleanText(p.text, rep).split(/\n/).map(s => s.trim()).filter(Boolean); let buf = "";
      for (const para of paras) { if ((buf + " " + para).length > 1200 && buf.length > 200) { chunks.push({ page: p.n, text: buf }); buf = ""; } buf += (buf ? "\n" : "") + para; }
      if (buf.trim().length > 40) chunks.push({ page: p.n, text: buf });
    }
    if (!chunks.length) throw new Error("No encontré texto legible (¿PDF escaneado?). Usa “Entrenar con este documento” para aplicar OCR.");
    for (const c of chunks) c.tk = L().qTokens(c.text);
    S.doc = { name: file.name, chunks, pages: pages.length };
    renderDocChip();
    return S.doc;
  }
  function renderDocChip() {
    const v = $("#vChat"); if (!v) return;
    let chip = $("#ia-docchip");
    if (!S.doc) { if (chip) chip.remove(); return; }
    css();
    if (!chip) { chip = document.createElement("div"); chip.id = "ia-docchip"; const chips = $("#chips"); chips ? chips.before(chip) : v.appendChild(chip); }
    chip.innerHTML = `📄 <span>Conversando sobre: ${esc(S.doc.name)}</span><button type="button" aria-label="Dejar de usar el documento">✕</button>`;
    $("button", chip).onclick = () => { S.doc = null; renderDocChip(); };
  }
  async function analyzeDoc(file, analysisText) {
    css();
    const bub = newBotMsg();
    const head = `<span class="ia-tag">🐺 Dictamen con IA · ${esc(modelShort())}</span>`;
    bub.innerHTML = head + `<div class="ia-body"><p class="ia-status">Preparando el documento…</p><div class="ia-prog"><i></i></div></div><div class="ia-run"><button class="btn sec sm" data-ia-stop>Detener</button></div>`;
    const body = $(".ia-body", bub);
    const st = t => { const s = $(".ia-status", bub); if (s) s.textContent = t; };
    const bar = f => { const i = $(".ia-prog i", bub); if (i) i.style.width = Math.round(f * 100) + "%"; };
    let stopped = false; $("[data-ia-stop]", bub).onclick = () => { stopped = true; if (S.gen) S.gen.abort(); };
    try {
      const doc = S.doc && S.doc.name === file.name ? S.doc : await setActiveDoc(file);
      if (!S.wl || S.loadedKey !== modelKey()) { st("Cargando el modelo…"); await ensureModel(p => p.total && bar(p.loaded / p.total)); }
      const full = doc.chunks.map(c => c.text).join("\n\n");
      const cpt = await charsPerToken(full);
      const budget = Math.floor((nCtx() - 650 - 300) * cpt);           // caracteres que caben junto al dictamen
      const findings = String(analysisText || "").slice(0, Math.min(1500, Math.floor(budget * 0.3)));
      let material, mapped = false;
      if (full.length <= budget - findings.length) material = full;
      else {
        mapped = true;
        // Lectura por partes: hasta 8 secciones repartidas en el documento → notas breves
        const groups = []; const per = Math.max(1, Math.ceil(doc.chunks.length / 8));
        const gmax = Math.floor((nCtx() - 160 - 200) * cpt);
        for (let i = 0; i < doc.chunks.length; i += per) groups.push(doc.chunks.slice(i, i + per).map(c => c.text).join("\n").slice(0, gmax));
        const notes = [];
        for (let i = 0; i < groups.length; i++) {
          if (stopped) throw Object.assign(new Error("Detenido."), { name: "AbortError" });
          st(`Leyendo parte ${i + 1} de ${groups.length}…`); bar(i / groups.length);
          const msgs = await fit(b => [{ role: "system", content: "Eres un auditor de calidad. Extrae información de forma breve y fiel, sin inventar." },
            { role: "user", content: `FRAGMENTO ${i + 1}/${groups.length} del documento "${doc.name}":\n${groups[i].slice(0, b)}\n\nEscribe máximo 4 viñetas cortas con lo importante para evaluar el documento: propósito, responsables, actividades clave, registros, criterios, y vacíos o ambigüedades.` }], groups[i].length, 160);
          const n = await generate(msgs, { maxTokens: 160, temp: 0.2 });
          notes.push(`Parte ${i + 1}:\n${n}`);
        }
        material = notes.join("\n\n");
      }
      st("Redactando el dictamen…"); bar(0.95);
      const finalMsgs = await fit(b => {
        const fd = findings.slice(0, Math.floor(b * 0.3)), mt = material.slice(0, Math.max(200, b - fd.length));
        return [{ role: "system", content: "Eres LOBO-Q, auditor experto en sistemas de gestión de calidad (ISO 9001:2026) y regulación. Redactas en español claro y profesional, sin inventar datos." },
        { role: "user", content: `Documento: "${doc.name}" (${doc.pages} páginas).\n\nCONTENIDO${mapped ? " (notas de lectura por partes)" : ""}:\n${mt}\n\nREVISIÓN AUTOMÁTICA DE ESTRUCTURA (de LOBO-Q):\n${fd || "(no disponible)"}\n\nRedacta un dictamen con estas secciones:\n1. De qué trata y para qué sirve (2-3 frases).\n2. Fortalezas.\n3. Debilidades y riesgos de cumplimiento (menciona cláusulas ISO solo si aparecen en el texto o en la revisión).\n4. Recomendaciones priorizadas (3 a 5).\nSé concreto y breve.` }];
      }, material.length + findings.length, 650);
      const text = await generate(finalMsgs,
        { maxTokens: 650, temp: 0.25, onToken: acc => { body.innerHTML = md(acc); scroll(); } });
      S.history.push({ role: "user", content: `Analiza el documento ${doc.name}` }, { role: "assistant", content: clean(text) });
      finishBubble(bub, { text: text + "\n\n_Dictamen generado por IA a partir del documento; confírmalo con evidencia._", frags: [{ n: 1, label: doc.name }], onRegenerate: () => { bub.closest(".msg").remove(); analyzeDoc(file, analysisText); } });
      bub.querySelector(".ia-tag").textContent = `🐺 Dictamen con IA · ${modelShort()}`;
    } catch (e) {
      const msg = e && e.message === "degenerate" ? "La IA generó texto incoherente; prueba un modelo más grande." : (e && (e.name === "AbortError" || e.name === "WllamaAbortError") ? "Detenido." : (e && e.message) || String(e));
      finishBubble(bub, { text: "", error: msg, onRegenerate: () => { bub.closest(".msg").remove(); analyzeDoc(file, analysisText); } });
    }
  }

  /* ═════════════ Observación del chat ═════════════ */
  function onBotBubble(bub) {
    if (bub.dataset.iaSeen) return;
    const acts = $(".acts", bub); if (!acts) return;            // la respuesta aún no termina
    const msg = bub.closest(".msg"); if (!msg || msg.dataset.ia) { bub.dataset.iaSeen = "1"; return; }
    const q = questionBefore(msg); if (!q) return;
    bub.dataset.iaSeen = "1";
    const isAnalysis = /^(Análisis documental|Document analysis)/.test((bub.textContent || "").trim()) || q.startsWith("📎");
    if (isAnalysis) {
      if (!S.docFile) return;
      const file = S.docFile, analysisText = (bub.innerText || bub.textContent || "");
      const b1 = document.createElement("button"); b1.className = "btn sm"; b1.textContent = "Analizar con IA";
      b1.onclick = () => { if (isUnlocked()) analyzeDoc(file, analysisText); };
      const b2 = document.createElement("button"); b2.className = "btn sec sm"; b2.textContent = "Conversar sobre este documento";
      b2.onclick = async () => { try { await setActiveDoc(file); b2.textContent = "✓ Documento activo"; $("#q") && $("#q").focus(); } catch (e) { b2.textContent = e.message.slice(0, 60); } };
      acts.append(b1, b2);
      return;
    }
    let intent = "general"; try { intent = L().intentOf(q); } catch (e) { /* noop */ }
    if (SKIP_INTENTS.has(intent)) return;
    const b = document.createElement("button"); b.className = "btn sec sm"; b.textContent = "Responder con IA";
    b.onclick = () => { if (isUnlocked()) { b.remove(); answer(q, { localBub: bub }); } };
    acts.appendChild(b);
    if (cfg.auto && cfg.active && !S.gen && !S.loading) { b.remove(); answer(q, { localBub: bub }); }
  }

  /* ═════════════ Tarjeta en Ajustes ═════════════ */
  async function renderCard() {
    const v = $("#vSet"); if (!v || v.classList.contains("hidden") || $("#ia-card", v)) return;
    css();
    const card = document.createElement("div"); card.className = "card"; card.id = "ia-card";
    card.innerHTML = `<h2>IA en el teléfono (conversación)</h2>
      <p class="note">Un modelo de lenguaje corre dentro de LOBO-Q, sin internet después de descargarlo, y responde con naturalidad usando tus normas y documentos como fuente. Funciona en CPU (también en iPhone, sin WebGPU). La primera descarga necesita Wi-Fi.</p>
      ${S.crashed ? `<p class="note" style="color:var(--warn,#e3b341)">⚠️ La app se cerró la última vez mientras ${S.crashed === "load" ? "cargaba" : "usaba"} la IA (probablemente por memoria). Desactivé la respuesta automática. Prueba un modelo más pequeño o un contexto menor.</p>` : ""}
      <label class="f">Modelo</label>
      <select class="inp" id="ia-model">${Object.entries(MODELS).map(([k, m]) => `<option value="${k}">${esc(m.label)}</option>`).join("")}</select>
      <input class="inp" id="ia-url" style="margin-top:6px" placeholder="https://huggingface.co/…/resolve/main/modelo-Q4_K_M.gguf">
      <input type="file" id="ia-file" accept=".gguf" style="margin-top:6px">
      <label class="f">Memoria de conversación (contexto)</label>
      <select class="inp" id="ia-ctx"><option value="2048">Corta (2K) · menos memoria</option><option value="4096">Normal (4K)</option><option value="8192">Larga (8K) · modelos ≥1B y equipos potentes</option></select>
      <div class="row" style="margin-top:10px;justify-content:space-between"><span style="flex:1;font-size:14px">Responder automáticamente con IA en el chat</span><label class="sw" style="flex:0 0 44px"><input type="checkbox" id="ia-auto"><span></span></label></div>
      <div class="row" style="justify-content:space-between"><span style="flex:1;font-size:14px">Ocultar la respuesta de la base cuando responde la IA</span><label class="sw" style="flex:0 0 44px"><input type="checkbox" id="ia-compact"><span></span></label></div>
      <div class="row" style="justify-content:space-between"><span style="flex:1;font-size:14px">Usar GPU (experimental; en iPhone puede dar texto incoherente)</span><label class="sw" style="flex:0 0 44px"><input type="checkbox" id="ia-gpu"><span></span></label></div>
      <div class="row" style="margin-top:12px"><button class="btn" type="button" id="ia-load">Descargar y activar</button><button class="btn sec" type="button" id="ia-unload">Liberar memoria</button></div>
      <div class="ia-prog" id="ia-bar" style="display:none"><i></i></div>
      <p class="ia-status" id="ia-st"></p>
      <div class="row"><button class="btn bad sm" type="button" id="ia-clear">Borrar modelos descargados</button></div>`;
    const anchor = $("#lpp-card", v) || $("#lev-card", v) || v.querySelector(".card");
    anchor ? anchor.after(card) : v.prepend(card);
    const sel = $("#ia-model", card), url = $("#ia-url", card), file = $("#ia-file", card);
    const sync = () => { url.style.display = sel.value === "custom" ? "" : "none"; file.style.display = sel.value === "file" ? "" : "none"; };
    sel.value = cfg.model; url.value = cfg.customUrl; $("#ia-ctx", card).value = String(cfg.ctx);
    $("#ia-auto", card).checked = cfg.auto; $("#ia-compact", card).checked = cfg.compact; $("#ia-gpu", card).checked = cfg.gpu; sync();
    sel.onchange = () => { cfg.model = sel.value; saveCfg(); sync(); status(); };
    url.onchange = () => { cfg.customUrl = url.value.trim(); saveCfg(); };
    $("#ia-ctx", card).onchange = e => { cfg.ctx = +e.target.value; saveCfg(); S.loadedKey = ""; };
    $("#ia-auto", card).onchange = e => { cfg.auto = e.target.checked; saveCfg(); };
    $("#ia-compact", card).onchange = e => { cfg.compact = e.target.checked; saveCfg(); };
    $("#ia-gpu", card).onchange = e => { cfg.gpu = e.target.checked; saveCfg(); S.loadedKey = ""; };
    const st = $("#ia-st", card), barW = $("#ia-bar", card);
    async function status() {
      const list = await cachedModels();
      const mb = list.reduce((a, e) => a + (e.size || 0), 0) / 1048576;
      st.textContent = (S.wl ? `✅ Activa: ${modelShort()} (${window.crossOriginIsolated ? "varios hilos" : "1 hilo"}, ${cfg.gpu ? "GPU" : "CPU"}). ` : "Inactiva. ") + (list.length ? `Modelos guardados en el dispositivo: ${list.length} (${mb.toFixed(0)} MB).` : "Aún no hay modelos descargados.");
      $("#ia-load", card).textContent = S.wl && S.loadedKey === modelKey() ? "Activa ✓" : "Descargar y activar";
    }
    $("#ia-load", card).onclick = async () => {
      const f = cfg.model === "file" ? file.files[0] : null;
      barW.style.display = ""; st.textContent = "Descargando o cargando el modelo… no cierres la app.";
      try {
        await ensureModel(p => { if (p.total) { $("i", barW).style.width = Math.round(100 * p.loaded / p.total) + "%"; st.textContent = `Descargando… ${(p.loaded / 1048576).toFixed(0)} de ${(p.total / 1048576).toFixed(0)} MB`; } }, f);
        S.crashed = ""; barW.style.display = "none"; status();
      } catch (e) { barW.style.display = "none"; st.textContent = "No se pudo activar: " + e.message + (/fetch|network|Failed|load/i.test(e.message) ? " (revisa tu conexión la primera vez)" : ""); }
    };
    $("#ia-unload", card).onclick = async () => { await unload(); status(); };
    $("#ia-clear", card).onclick = async () => { if (!confirm("¿Borrar los modelos descargados? Tendrás que descargarlos de nuevo.")) return; await clearModels(); status(); };
    status();
  }

  /* ═════════════ Arranque y bloqueo ═════════════ */
  let wasUnlocked = false, pend = false;
  const mo = new MutationObserver(() => {
    if (pend) return; pend = true;
    requestAnimationFrame(() => {
      pend = false;
      const un = isUnlocked();
      if (!un && wasUnlocked) { if (S.gen) S.gen.abort(); S.history = []; S.doc = null; S.docFile = null; renderDocChip(); }
      if (un && !wasUnlocked && cfg.active && !S.wl && !S.loading) ensureModel().catch(() => {}); // recarga desde la caché, sin red
      wasUnlocked = un;
      if (!un) return;
      document.querySelectorAll("#msgs .msg.bot .bub").forEach(onBotBubble);
      renderCard(); renderDocChip();
    });
  });
  function start() { const app = $("#app"); if (!app) return; mo.observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] }); }
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", start) : start();

  window.LoboIA = Object.freeze({ version: "1.0.0", MODELS, answer, analyzeDoc, setActiveDoc, ensureModel, unload, buildContext, config: cfg, _state: S });
})();
