/*!
 * lobo-pocketpal.js · v1.0.0
 * Puente opcional entre LOBO-Q y un modelo de lenguaje local (PocketPal u otro).
 * - LOBO-Q busca en TU base (normas, documentos, entrenamiento) los fragmentos relevantes.
 * - Arma una instrucción con esos fragmentos y reglas anti-invención, y la copia al portapapeles.
 * - Tú la pegas en PocketPal: el modelo conversa con fluidez, pero apoyado en tus fuentes.
 * - La respuesta de PocketPal se puede evaluar en lobo-evaluator con motor "pocketpal".
 * No modifica app.js ni envía nada por la red: solo usa el portapapeles cuando tocas el botón.
 */
(function () {
  "use strict";
  if (window.LoboPocketPal) return;
  const $ = (s, r = document) => r.querySelector(s);
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const LS = { get(k, d) { try { return localStorage.getItem(k) ?? d; } catch (e) { return d; } }, set(k, v) { try { localStorage.setItem(k, v); } catch (e) { /* noop */ } } };
  const CTX_SIZES = { corto: 2000, normal: 3500, largo: 6000 };
  const ctxLimit = () => CTX_SIZES[LS.get("lobopp_ctx", "normal")] || 3500;
  const modelName = () => LS.get("lobopp_model", "");
  const isUnlocked = () => { const a = $("#app"); return !!(a && !a.classList.contains("hidden")); };

  /* ── Instrucción fija para crear el "Pal" en PocketPal (se configura una sola vez) ── */
  const PAL_PROMPT = `Eres LOBO-Q, asistente personal de calidad y auditoría de Brando Villalobos, experto en normas ISO (9001:2026, 19011:2018, 9004:2018 y otras), normatividad sanitaria mexicana y laboratorio de papel.
Reglas:
1. Responde solo en español o inglés, en el idioma de la pregunta.
2. Cuando el mensaje incluya un bloque CONTEXTO, úsalo como fuente principal y cita entre corchetes el número de fragmento, por ejemplo [2].
3. Si la información no está en el CONTEXTO, dilo claramente. Si respondes con conocimiento general, márcalo como "conocimiento general, no verificado".
4. Nunca inventes requisitos, numerales de cláusula, cifras, nombres de normas ni fechas.
5. Distingue entre lo que dice la fuente (hecho), lo que tú concluyes (inferencia) y lo que recomiendas (opinión).
6. Sé claro y conversacional: primero la respuesta corta, luego el detalle en viñetas y, si ayuda, un ejemplo práctico.
7. No afirmes cosas sobre ti mismo que no puedas comprobar (quién te entrenó, si te actualizas, cómo funcionas por dentro).`;

  /* ── Construcción de la instrucción con contexto recuperado por LOBO-Q ── */
  function labelOf(d) {
    if (d.origin === "user") return `${d.src || d.n || "Mi entrenamiento"}${d.page ? " p." + d.page : ""}`;
    return `${d.n}${d.c ? " §" + d.c : ""}`;
  }
  /* Quita encabezados y pies que se repiten en las páginas de un mismo documento (ahorra contexto). */
  const headerCache = new Map();
  const nrm = s => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/\s+/g, " ").trim();
  function repeatedLines(grp) {
    if (headerCache.has(grp)) return headerCache.get(grp);
    const st = window.__LOBOQ && window.__LOBOQ.state;
    const items = (st && st.user ? st.user.items : []).filter(i => i.grp === grp);
    const cnt = new Map();
    for (const it of items) for (const l of new Set(String(it.es || "").split(/\n+/).map(nrm).filter(Boolean))) cnt.set(l, (cnt.get(l) || 0) + 1);
    const min = Math.max(3, Math.ceil(items.length * 0.3));
    const rep = new Set([...cnt].filter(([l, c]) => c >= min || /^\d{1,3}$/.test(l)).map(([l]) => l));
    headerCache.set(grp, rep); return rep;
  }
  function cleanDocText(d) {
    const rep = d.grp ? repeatedLines(d.grp) : new Set();
    return String(d.es || "").split(/\n+/).filter(l => l.trim() && !rep.has(nrm(l)) && !/^\d{1,3}$/.test(l.trim())).join("\n");
  }
  function textOf(d) {
    if (d.type === "qa") return `Pregunta entrenada: ${d.qq}\nRespuesta entrenada: ${d.a}`;
    if (d.origin === "base") {
      const g = (window.LOBO_SIMPLE || {})[d.id];
      return [g ? `En corto: ${g[0]}` : "", d.es || "", d.ev ? `Evidencia típica: ${d.ev}` : "", d.q ? `Pregunta de auditoría: ${d.q}` : ""].filter(Boolean).join("\n");
    }
    return cleanDocText(d);
  }
  function buildPrompt(question, { limit = ctxLimit() } = {}) {
    const L = window.__LOBOQ;
    if (!L || !L.search) throw new Error("LOBO-Q no está listo.");
    const lang = (() => { try { return L.detectLang(question) === "en" ? "en" : "es"; } catch (e) { return "es"; } })();
    headerCache.clear();
    const qt = new Set((L.qTokens ? L.qTokens(question) : []).filter(t => t.length > 2));
    const results = L.search(question, 10).filter(r => r.s >= 2).map(r => {
      const t = textOf(r.d);
      const tk = L.tokens ? L.tokens(t) : [];
      const hits = tk.filter(x => qt.has(x)).length;
      return { ...r, t, rank: r.s + Math.min(6, hits * 0.8) - (t.length < 150 ? 4 : 0) };
    }).sort((a, b) => b.rank - a.rank);
    const frags = []; let total = 0;
    for (const r of results) {
      if (total >= limit) break;
      let t = r.t.replace(/[ \t]+/g, " ").replace(/\n{3,}/g, "\n\n").trim();
      if (!t) continue;
      const room = limit - total;
      if (t.length > room) t = t.slice(0, Math.max(250, room)).replace(/\s+\S*$/, "") + " …";
      const label = labelOf(r.d), title = r.d.t || r.d.qq || "";
      frags.push({ n: frags.length + 1, label, title: title && title !== label ? title : "", text: t });
      total += t.length;
    }
    const ctx = frags.length ? frags.map(f => `[${f.n}] ${f.label}${f.title ? " — " + f.title : ""}\n${f.text}`).join("\n\n") : (lang === "en" ? "(LOBO-Q found nothing about this in its base)" : "(LOBO-Q no encontró información sobre esto en su base)");
    const rules = lang === "en"
      ? `Answer as LOBO-Q, a quality and audit assistant based on ISO standards. Reply in English, conversational, clear and structured (short answer first, then details).
Use ONLY the CONTEXT below and cite the fragment number in brackets, e.g. [1].
If the CONTEXT does not contain the answer, say so; if you add general knowledge, label it "general knowledge, not verified".
Do not invent requirements, clause numbers, figures or dates. Separate facts from the context, your inferences and your recommendations.`
      : `Responde como LOBO-Q, asistente de calidad y auditoría basado en normas ISO. Responde en español, de forma conversacional, clara y estructurada (primero la respuesta corta, luego el detalle).
Usa SOLO el CONTEXTO de abajo y cita entre corchetes el número de fragmento, por ejemplo [1].
Si el CONTEXTO no contiene la respuesta, dilo; si agregas conocimiento general, márcalo como "conocimiento general, no verificado".
No inventes requisitos, numerales de cláusula, cifras ni fechas. Distingue los hechos del contexto, tus inferencias y tus recomendaciones.`;
    const prompt = `${rules}\n\nCONTEXTO:\n${ctx}\n\n${lang === "en" ? "QUESTION" : "PREGUNTA"}: ${question}`;
    return { prompt, fragments: frags, lang, chars: prompt.length };
  }

  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); return true; }
    catch (e) {
      const ta = document.createElement("textarea"); ta.value = text; ta.setAttribute("readonly", ""); ta.style.cssText = "position:fixed;top:-1000px;opacity:0";
      document.body.appendChild(ta); ta.select(); ta.setSelectionRange(0, text.length);
      let ok = false; try { ok = document.execCommand("copy"); } catch (e2) { ok = false; }
      ta.remove(); return ok;
    }
  }

  /* ── Interfaz ── */
  const CSS = `.lpp-ov{position:fixed;inset:0;background:rgba(0,0,0,.62);z-index:9000;display:flex;align-items:flex-end;justify-content:center}
.lpp-sh{background:var(--panel,#161f2c);color:var(--txt,#e6edf3);border:1px solid var(--line,#263446);border-radius:18px 18px 0 0;width:100%;max-width:640px;max-height:90vh;overflow:auto;padding:16px 16px calc(18px + env(safe-area-inset-bottom,0px))}
.lpp-sh h3{margin:0 0 6px;font-size:17px}.lpp-n{font-size:13px;color:var(--mut,#8b9bb0);margin:6px 0;line-height:1.45}
.lpp-steps{margin:8px 0 4px;padding-left:20px;font-size:14px}.lpp-steps li{margin:4px 0}
.lpp-pre{background:var(--bg2,#111823);border:1px solid var(--line,#263446);border-radius:10px;padding:8px 10px;font-size:12px;max-height:180px;overflow:auto;white-space:pre-wrap}
.lpp-btns{display:flex;gap:8px;margin-top:12px;flex-wrap:wrap}.lpp-btns>*{flex:1 1 140px}
.lpp-b{border:0;border-radius:12px;padding:11px 14px;font:inherit;font-weight:700;min-height:44px;background:linear-gradient(180deg,var(--ice,#5ec8ff),var(--ice2,#2a8fc4));color:#04121c}
.lpp-b.s{background:var(--panel2,#1c2736);color:var(--txt,#e6edf3);border:1px solid var(--line,#263446);font-weight:600}
.lpp-tag{display:inline-block;font-size:11px;padding:2px 7px;border-radius:999px;border:1px solid var(--line,#263446);color:var(--mut,#8b9bb0);margin:2px 3px 0 0}
@media (min-width:700px){.lpp-ov{align-items:center}.lpp-sh{border-radius:18px}}`;
  function css() { if (!$("#lpp-style")) { const s = document.createElement("style"); s.id = "lpp-style"; s.textContent = CSS; document.head.appendChild(s); } }
  function sheet(html) {
    css();
    const ov = document.createElement("div"); ov.className = "lpp-ov"; ov.innerHTML = `<div class="lpp-sh" role="dialog" aria-modal="true">${html}</div>`;
    ov.addEventListener("click", e => { if (e.target === ov) ov.remove(); });
    document.body.appendChild(ov); return ov;
  }
  const closeAll = () => document.querySelectorAll(".lpp-ov").forEach(o => o.remove());

  async function openForQuestion(question) {
    let built;
    try { built = buildPrompt(question); } catch (e) { alert(e.message); return; }
    const copied = await copyText(built.prompt);
    const ov = sheet(`<h3>${copied ? "✅ Copiado para PocketPal" : "Copia el texto para PocketPal"}</h3>
      <ol class="lpp-steps"><li>Abre <b>PocketPal</b> con tu Pal “LOBO-Q”.</li><li>Mantén presionado el cuadro de mensaje → <b>Pegar</b> → envía.</li><li>Si la respuesta te sirve o no, regresa y evalúala aquí.</li></ol>
      <p class="lpp-n">LOBO-Q incluyó <b>${built.fragments.length}</b> fragmento(s) de tu base (${built.chars} caracteres):</p>
      <div>${built.fragments.map(f => `<span class="lpp-tag">[${f.n}] ${esc(f.label)}</span>`).join("") || `<span class="lpp-tag">sin fragmentos: el modelo deberá decir que no lo tiene</span>`}</div>
      <details style="margin-top:8px"><summary class="lpp-n">Ver el texto copiado</summary><div class="lpp-pre">${esc(built.prompt)}</div></details>
      <div class="lpp-btns"><button class="lpp-b s" data-c>Copiar otra vez</button>${window.LoboEvaluator ? `<button class="lpp-b" data-ev>Evaluar respuesta de PocketPal</button>` : ""}<button class="lpp-b s" data-x>Cerrar</button></div>`);
    $("[data-x]", ov).onclick = () => ov.remove();
    $("[data-c]", ov).onclick = async () => { const ok = await copyText(built.prompt); $("[data-c]", ov).textContent = ok ? "¡Copiado!" : "No se pudo copiar"; };
    const evb = $("[data-ev]", ov);
    if (evb) evb.onclick = () => { ov.remove(); evaluateExternal(question, built); };
  }
  async function evaluateExternal(question, built) {
    const LE = window.LoboEvaluator, B = window.LoboEvaluatorBridge;
    if (!LE || !B) { alert("El evaluador no está instalado."); return; }
    try {
      const inst = await B.getInstance();
      if (inst.locked) { await B.openPanel(); return; }
      const ver = (window.__LOBOQ && String(window.__LOBOQ.answerLocal("quién eres", "es")).match(/v(\d+\.\d+\.\d+[\w.\-]*)/)) || null;
      await LE.ui.openForm(inst, { question, answer: "", engine: "pocketpal", engineModel: modelName(), appVersion: ver ? ver[1] : "desconocida", language: built ? built.lang : "", sources: built ? built.fragments.map(f => f.label) : [] });
    } catch (e) { alert("No se pudo abrir el evaluador: " + e.message); }
  }

  /* ── Integración con el chat y Ajustes (solo lectura del DOM de LOBO-Q) ── */
  function questionFor(bub) {
    let prev = bub.closest(".msg"); prev = prev && prev.previousElementSibling;
    while (prev && !prev.classList.contains("me")) prev = prev.previousElementSibling;
    return prev ? ($(".bub", prev) || prev).textContent.trim() : "";
  }
  function addButtons() {
    document.querySelectorAll("#msgs .msg.bot .bub").forEach(bub => {
      if (bub.dataset.lppDone) return;
      const acts = $(".acts", bub); if (!acts) return;
      const q = questionFor(bub); if (!q || q.startsWith("📎")) return;
      bub.dataset.lppDone = "1";
      const b = document.createElement("button"); b.type = "button"; b.className = "btn sec sm"; b.textContent = "Llevar a PocketPal"; b.setAttribute("data-lpp", "1");
      b.onclick = () => { if (isUnlocked()) openForQuestion(q); };
      acts.appendChild(b);
    });
  }
  function addSettingsCard() {
    const v = $("#vSet"); if (!v || v.classList.contains("hidden") || $("#lpp-card", v)) return;
    const card = document.createElement("div"); card.className = "card"; card.id = "lpp-card";
    card.innerHTML = `<h2>Conversación avanzada con PocketPal</h2>
      <p class="note">LOBO-Q encuentra la información en tus normas y documentos; PocketPal la explica con la fluidez de un modelo de lenguaje. Debajo de cada respuesta toca <b>Llevar a PocketPal</b>, pega en PocketPal y envía.</p>
      <label class="f">Modelo que usas en PocketPal (para comparar en el evaluador)</label>
      <input class="inp" id="lpp-model" placeholder="Ej. Gemma 2 2B, Qwen 2.5 3B" value="${esc(modelName())}">
      <label class="f">Tamaño del contexto copiado</label>
      <select class="inp" id="lpp-ctx"><option value="corto">Corto (~2 000 caracteres): modelos pequeños o contexto de 2K</option><option value="normal">Normal (~3 500)</option><option value="largo">Largo (~6 000): modelos con contexto de 8K o más</option></select>
      <div class="row" style="margin-top:12px"><button class="btn sec" type="button" id="lpp-pal">Copiar instrucciones del Pal “LOBO-Q”</button></div>
      <div class="row" style="margin-top:8px"><button class="btn sec" type="button" id="lpp-free">Preguntar a PocketPal con contexto…</button></div>
      <p class="note" id="lpp-msg"></p>`;
    const ev = $("#lev-card", v); ev ? ev.after(card) : (v.querySelector(".card") ? v.querySelector(".card").after(card) : v.prepend(card));
    $("#lpp-ctx", card).value = LS.get("lobopp_ctx", "normal");
    $("#lpp-model", card).onchange = e => LS.set("lobopp_model", e.target.value.trim().slice(0, 80));
    $("#lpp-ctx", card).onchange = e => LS.set("lobopp_ctx", e.target.value);
    $("#lpp-pal", card).onclick = async () => { const ok = await copyText(PAL_PROMPT); $("#lpp-msg", card).innerHTML = ok ? "✅ Copiado. En PocketPal: <b>Pals → crear Pal</b> → pega en “System prompt” y ponle de nombre LOBO-Q." : "No se pudo copiar."; };
    $("#lpp-free", card).onclick = () => {
      const ov = sheet(`<h3>Pregunta para PocketPal</h3><p class="lpp-n">LOBO-Q buscará el contexto en tu base y copiará la instrucción completa.</p>
        <textarea class="inp" id="lpp-q" style="width:100%;min-height:90px;font-size:16px" placeholder="Ej. Explícame la guía de autoverificación y qué debo preparar"></textarea>
        <div class="lpp-btns"><button class="lpp-b s" data-x>Cancelar</button><button class="lpp-b" data-go>Preparar y copiar</button></div>`);
      $("[data-x]", ov).onclick = () => ov.remove();
      $("[data-go]", ov).onclick = () => { const q = $("#lpp-q", ov).value.trim(); if (!q) return; ov.remove(); openForQuestion(q); };
    };
  }
  let pending = false;
  const mo = new MutationObserver(() => {
    if (pending) return; pending = true;
    requestAnimationFrame(() => { pending = false; if (!isUnlocked()) { closeAll(); return; } addButtons(); addSettingsCard(); });
  });
  function start() { const app = $("#app"); if (!app) return; mo.observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] }); addButtons(); addSettingsCard(); }
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", start) : start();

  window.LoboPocketPal = Object.freeze({ version: "1.0.0", buildPrompt, PAL_PROMPT, openForQuestion, evaluateExternal });
})();
