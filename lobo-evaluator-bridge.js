/*!
 * lobo-evaluator-bridge.js · v1.1.1
 * Puente OPCIONAL entre LOBO-Q y lobo-evaluator.js, sin modificar app.js.
 * - Agrega un botón "Evaluar" a cada respuesta terminada del chat.
 * - Agrega la tarjeta "Evaluación de calidad" en Ajustes para abrir el panel.
 * - Cierra cualquier ventana del evaluador cuando LOBO-Q se bloquea.
 * - Cifra las evaluaciones con la llave del PIN de LOBO-Q (sin contraseña extra) y
 *   vuelve a envolver la llave de datos si cambias el PIN.
 * Solo LEE el DOM y window.__LOBOQ; no escribe en la base "loboq" ni en el estado de la app.
 * Requiere cargarse DESPUÉS de lobo-evaluator.js (y de app.js).
 */
(function () {
  "use strict";
  const LE = window.LoboEvaluator;
  if (!LE || !LE.__isLoboEvaluator || !LE.ui) { console.warn("[lobo-evaluator-bridge] lobo-evaluator.js no está cargado; el puente no se activa."); return; }
  if (window.LoboEvaluatorBridge) return; // evita doble carga

  let instP = null, cachedVersion = null, lastKey = null, syncing = null, keyProblem = "";
  const getInst = () => (instP ||= LE.create({ storage: "auto" }).catch(e => { instP = null; throw e; }));
  /* Liga el cifrado de las evaluaciones a la llave que LOBO-Q deriva del PIN (solo se usa para envolver la llave de datos). */
  function syncKey() {
    if (syncing) return syncing;
    syncing = (async () => {
      const st = window.__LOBOQ && window.__LOBOQ.state;
      const key = st && st.key;
      if (!isUnlocked() || !key) return;
      const inst = await getInst();
      if (key === lastKey && !inst.locked) return;
      try {
        if (inst.locked || !inst.hostKey) await inst.attachHostKey(key);
        else await inst.rewrapHostKey(key); // la llave cambió estando desbloqueado: cambio de PIN
        keyProblem = "";
      } catch (e) { keyProblem = e.message; console.warn("[lobo-evaluator-bridge]", e.message); }
      lastKey = key;
    })().finally(() => { syncing = null; });
    return syncing;
  }
  async function ready() { const inst = await getInst(); await syncKey(); return inst; }
  const $ = (s, r = document) => r.querySelector(s);

  function isUnlocked() {
    const app = $("#app");
    return !!(app && !app.classList.contains("hidden"));
  }
  function appVersion() {
    if (cachedVersion) return cachedVersion;
    // 1) Texto de Ajustes (si ya se mostró)  2) respuesta "quién eres" del motor local (solo lectura de APP.ver)
    const kv = [...document.querySelectorAll("#vSet .kv")].find(k => /Versi[oó]n/.test(k.textContent));
    let m = kv && kv.textContent.match(/(\d+\.\d+\.\d+[\w.\-]*)/);
    if (!m) { try { const L = window.__LOBOQ; m = L && L.answerLocal && String(L.answerLocal("quién eres", "es")).match(/v(\d+\.\d+\.\d+[\w.\-]*)/); } catch (e) { /* noop */ } }
    cachedVersion = m ? m[1] : "desconocida";
    return cachedVersion;
  }
  function engineInfo(bub) {
    // Respuestas de módulos externos (p. ej. lobo-ia.js) declaran su motor y modelo reales.
    if (bub.dataset && bub.dataset.levEngine) return { engine: bub.dataset.levEngine, engineModel: bub.dataset.levModel || "" };
    const st = window.__LOBOQ && window.__LOBOQ.state;
    const badge = ($("#engineBadge") || {}).textContent || "";
    let engine = /NEURONAL/i.test(badge) ? "neural" : "local";
    // Si el chat mostró una respuesta local de respaldo, se registra como local.
    if (/motor local|respuesta local|local answer|local engine/i.test(bub.textContent)) engine = "local";
    const model = engine === "neural" && st && st.user && st.user.settings ? st.user.settings.model : "";
    return { engine, engineModel: model || "" };
  }
  // Texto legible conservando saltos de línea de títulos, párrafos, viñetas y tablas (el nodo clonado no está en el DOM).
  function toText(node) {
    let out = "";
    const BLOCK = /^(P|DIV|H[1-6]|LI|TR|UL|OL|TABLE|BR)$/;
    (function walk(n) {
      for (const c of n.childNodes) {
        if (c.nodeType === 3) out += c.nodeValue;
        else if (c.nodeType === 1) {
          if (c.tagName === "BR") { out += "\n"; continue; }
          if (c.tagName === "LI") out += "\n- ";
          else if (c.tagName === "TD" || c.tagName === "TH") out += " | ";
          else if (BLOCK.test(c.tagName)) out += "\n";
          walk(c);
          if (BLOCK.test(c.tagName) && c.tagName !== "LI") out += "\n";
        }
      }
    })(node);
    return out.replace(/[ \t]+\n/g, "\n");
  }
  function extract(bub) {
    const msg = bub.closest(".msg");
    let prev = msg && msg.previousElementSibling;
    while (prev && !prev.classList.contains("me")) prev = prev.previousElementSibling;
    const question = prev ? ($(".bub", prev) || prev).textContent.trim() : "";
    const clone = bub.cloneNode(true);
    clone.querySelectorAll(".acts,.sugg,.src,button,.ia-tag,.ia-run").forEach(n => n.remove());
    const answer = toText(clone).replace(/\n{3,}/g, "\n\n").trim();
    const srcEl = $(".src", bub);
    const sources = srcEl ? srcEl.textContent.replace(/^📚\s*/, "").split(" · ").map(s => s.trim()).filter(Boolean) : [];
    let language = "";
    try { const d = window.__LOBOQ.detectLang(question); language = d === "es" || d === "en" ? d : ""; } catch (e) { /* noop */ }
    return { question, answer, sources, language };
  }
  function addButton(bub) {
    if (bub.dataset.levDone) return;
    const acts = $(".acts", bub);
    if (!acts) return;
    const info = extract(bub);
    if (!info.question || !info.answer) return;
    bub.dataset.levDone = "1";
    const b = document.createElement("button");
    b.className = "btn sec sm"; b.type = "button"; b.textContent = "Evaluar"; b.setAttribute("data-lev-eval", "1");
    const ctx = { ...info, ...engineInfo(bub), appVersion: appVersion() };   // se captura al terminar la respuesta
    b.onclick = async () => {
      if (!isUnlocked()) return;
      try {
        const inst = await ready();
        if (inst.locked) { await LE.ui.openPanel(inst, { tab: "sum" }); return; }
        const existing = b.dataset.levId ? await inst.get(b.dataset.levId) : null;
        const saved = await LE.ui.openForm(inst, existing ? { record: existing } : ctx);
        if (saved) { b.dataset.levId = saved.id; b.textContent = `✓ Evaluada (${saved.mean.toFixed(1)})`; }
      } catch (e) { console.error("[lobo-evaluator-bridge]", e); b.textContent = "Error al evaluar"; }
    };
    acts.appendChild(b);
  }
  setInterval(() => { if (isUnlocked()) syncKey(); }, 1500);
  function scan() { document.querySelectorAll("#msgs .msg.bot .bub").forEach(addButton); }
  function addSettingsCard() {
    const v = $("#vSet");
    if (!v || v.classList.contains("hidden") || $("#lev-card", v)) return;
    const card = document.createElement("div");
    card.className = "card"; card.id = "lev-card";
    card.innerHTML = `<h2>Evaluación de calidad</h2><p class="note">Califica manualmente las respuestas de LOBO-Q, sigue su evolución por versión y motor, y convierte tus correcciones en un paquete de entrenamiento. Se guardan cifradas con tu PIN, solo en este dispositivo.</p><p class="note" id="lev-pend"></p><div class="row"><button class="btn" type="button" id="lev-open">Abrir panel de evaluación</button></div>`;
    const first = v.querySelector(".card");
    first ? first.after(card) : v.prepend(card);
    $("#lev-open", card).onclick = async () => { try { await LE.ui.openPanel(await ready()); } catch (e) { alert("No se pudo abrir el evaluador: " + e.message); } };
    ready().then(async inst => {
      const el = $("#lev-pend", card); if (!el) return;
      if (inst.locked) { el.textContent = keyProblem ? "⚠️ " + keyProblem : ""; return; }
      const [n, p] = await Promise.all([inst.count(), inst.pending()]);
      el.innerHTML = n ? `${n} evaluaciones · <b>${p.total}</b> pendientes${p.correctionsNotInTraining.length ? ` · ${p.correctionsNotInTraining.length} correcciones por enviar a Entrenar` : ""}` : "Aún no hay evaluaciones.";
    }).catch(() => {});
  }
  function onLockChange() {
    if (!isUnlocked()) {
      LE.ui.closeAll();
      cachedVersion = null;
      if (instP) instP.then(i => i.lock()).catch(() => {});
    }
  }

  let pending = false;
  const mo = new MutationObserver(() => {
    if (pending) return; pending = true;
    requestAnimationFrame(() => { pending = false; scan(); addSettingsCard(); onLockChange(); });
  });
  function start() {
    const app = $("#app"); if (!app) return;
    mo.observe(app, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    scan(); addSettingsCard();
  }
  document.readyState === "loading" ? document.addEventListener("DOMContentLoaded", start) : start();

  window.LoboEvaluatorBridge = Object.freeze({ version: "1.1.0", getInstance: ready, openPanel: async () => LE.ui.openPanel(await ready()), rescan: scan });
})();
