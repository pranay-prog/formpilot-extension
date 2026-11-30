// FormPilot Generic Filler — fills forms on any website (job portals, college sites, sign-ups…).
// Google Forms has its own script (content.js); this one never runs there.
// Everything stays local: values come from your saved profile / learned answers.

(() => {
  if (location.hostname === "docs.google.com" && /^\/(forms|picker)/.test(location.pathname)) return;

  // Each injection claims the frame; an older copy (orphaned by an extension reload or
  // re-injected from the popup) notices it lost the claim and stops.
  const INSTANCE = Math.random().toString(36).slice(2);
  document.documentElement.dataset.fpGeneric = INSTANCE;
  let stopped = false;
  const isActive = () =>
    !stopped && document.documentElement.dataset.fpGeneric === INSTANCE && Boolean(chrome.runtime?.id);

  const FIELD_SELECTOR = "input, select, textarea";
  const TEXT_TYPES = new Set(["", "text", "email", "tel", "url", "number", "date"]);
  const MIN_AUTO_MATCHES = 2; // auto mode only fills when it recognises at least this many fields
  const MAX_AUTO_RUNS = 25;
  const HIGHLIGHT = "2px solid #10b981";

  // Never filled, never learned: secrets, payment details, one-time codes, site search boxes.
  const NEVER_FILL_RE =
    /\b(password|passwd|passcode|pwd)\b|otp\b|one[- ]?time|verification code|captcha|cvv|cvc|security code|card ?(number|no)|credit|debit|expir|\biban\b|routing|swift|bank|\bpin\b(?! ?code)|search/i;
  const NEVER_FILL_AUTOCOMPLETE_RE = /^(cc-|current-password|new-password|one-time-code)/;
  // Filled if you saved them yourself, but never learned automatically.
  const NO_LEARN_RE = /aadhaa?r|\bpan\b|passport|\bssn\b|social security/i;
  const SUBMIT_TEXT_RE = /^(submit|apply|apply now|next|continue|save|save and continue|send|register|sign up|finish)\b/i;

  let settings = {};
  let files = {};
  let busy = false;
  let autoRuns = 0;
  let lastContext = "";
  let lastRun = []; // [{ field, prev }] for Undo
  const seen = new WeakSet(); // fields already considered by auto mode
  const filledByUs = new WeakMap(); // element -> value FormPilot set

  // ---------- helpers ----------

  const norm = s => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");
  const clean = s =>
    String(s ?? "")
      .replace(/\s+/g, " ")
      .replace(/^\s*\*\s*/, "")
      .replace(/\s*[*:]+\s*$/, "")
      .trim();

  function send(message) {
    return new Promise(resolve => {
      if (!chrome.runtime?.id) {
        stopped = true;
        resolve(null);
        return;
      }
      try {
        chrome.runtime.sendMessage(message, res => resolve(chrome.runtime.lastError ? null : res));
      } catch {
        stopped = true;
        resolve(null);
      }
    });
  }

  // Visible text of an element, ignoring the text of form controls inside it.
  function textOf(el) {
    if (!el) return "";
    const clone = el.cloneNode(true);
    clone.querySelectorAll("input, select, textarea, option, script, style, button, svg").forEach(n => n.remove());
    return clean(clone.textContent);
  }

  const humanize = s =>
    clean(
      String(s || "")
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .replace(/[_\-.[\]]+/g, " ")
    );

  const isVisible = el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden";

  function labelFor(el) {
    const by = el.getAttribute("aria-labelledby");
    if (by) {
      const t = clean(by.split(/\s+/).map(id => textOf(document.getElementById(id))).join(" "));
      if (t) return t;
    }
    if (el.labels && el.labels.length > 0) {
      const t = textOf(el.labels[0]);
      if (t) return t;
    }
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return aria;

    // Nearest wrapper that holds only this field: use its label-like text.
    let node = el.parentElement;
    for (let depth = 0; node && depth < 4; depth++, node = node.parentElement) {
      if (node.querySelectorAll(FIELD_SELECTOR).length > 1) break;
      const lab = node.querySelector("label, legend, [class*='label' i]");
      if (lab && !lab.contains(el)) {
        const t = textOf(lab);
        if (t && t.length <= 120) return t;
      }
    }
    const prev = el.previousElementSibling;
    if (prev && !prev.matches(FIELD_SELECTOR)) {
      const t = textOf(prev);
      if (t && t.length <= 80) return t;
    }
    return clean(el.getAttribute("placeholder")) || clean(el.getAttribute("title")) || humanize(el.name || el.id);
  }

  function radioGroupLabel(radios) {
    const first = radios[0];
    const legend = first.closest("fieldset")?.querySelector("legend");
    if (legend) return textOf(legend);
    const group = first.closest('[role="radiogroup"]');
    if (group) {
      const t = clean(group.getAttribute("aria-label")) || textOf(document.getElementById(group.getAttribute("aria-labelledby") || ""));
      if (t) return t;
    }
    let node = first.parentElement;
    while (node && !radios.every(r => node.contains(r))) node = node.parentElement;
    const optionLabels = new Set(radios.flatMap(r => Array.from(r.labels || [])));
    for (let depth = 0; node && depth < 3; depth++, node = node.parentElement) {
      for (const cand of node.querySelectorAll("label, legend, p, span, div, h1, h2, h3, h4, h5, h6")) {
        if (optionLabels.has(cand) || cand.querySelector("input")) continue;
        const t = textOf(cand);
        if (t.length > 1 && t.length < 150) return t;
      }
    }
    return humanize(first.name);
  }

  const radioOptionText = r => (r.labels && r.labels[0] ? textOf(r.labels[0]) : "") || clean(r.value);

  function isSensitive(el, label) {
    const ac = norm(el.getAttribute("autocomplete"));
    if (NEVER_FILL_AUTOCOMPLETE_RE.test(ac)) return true;
    if (el.type === "search" || el.closest('[role="search"], form[role="search"]')) return true;
    return NEVER_FILL_RE.test(`${label} ${el.name || ""} ${el.id || ""} ${ac}`);
  }

  function isOwnUi(el) {
    return Boolean(el.closest("#fp-generic-toast"));
  }

  // Which saved file fits a file input? Falls back to the other slot (resume <-> CV).
  function pickFileSlot(label) {
    const l = norm(label).replace(/\./g, "");
    const wantsCv = /(^|[^a-z])(cv|curriculum vitae)([^a-z]|$)/.test(l);
    const wantsResume = /r[eé]sum[eé]|bio ?data/.test(l);
    if (!wantsCv && !wantsResume) return null;
    return (wantsCv ? ["cv", "resume"] : ["resume", "cv"]).find(slot => files?.[slot]) || null;
  }

  // ---------- collecting fields ----------

  function collectFields(root = document) {
    const fields = [];
    const seenRadioNames = new Set();
    let n = 0;
    for (const el of root.querySelectorAll(FIELD_SELECTOR)) {
      if (el.disabled || el.readOnly || isOwnUi(el)) continue;
      const tag = el.tagName;
      const type = tag === "INPUT" ? (el.getAttribute("type") || "").toLowerCase() : "";

      if (tag === "INPUT" && type === "radio") {
        const name = el.name;
        if (!name || seenRadioNames.has(name)) continue;
        seenRadioNames.add(name);
        const scope = el.form || document;
        const radios = Array.from(scope.querySelectorAll(`input[type="radio"][name="${CSS.escape(name)}"]`));
        if (!radios.some(r => isVisible(r) || (r.labels && Array.from(r.labels).some(isVisible)))) continue;
        const label = radioGroupLabel(radios);
        if (isSensitive(el, label)) continue;
        const options = radios.map(radioOptionText).filter(Boolean);
        fields.push({ id: `g${n++}`, kind: "radio", el, radios, label, options });
        continue;
      }

      if (tag === "INPUT" && type === "file") {
        // Upload buttons are often hidden behind a styled button, so don't require visibility.
        const label = labelFor(el);
        if (pickFileSlot(label) || /r[eé]sum[eé]|(^|[^a-z])cv([^a-z]|$)/i.test(label)) {
          fields.push({ id: `g${n++}`, kind: "file", el, label });
        }
        continue;
      }

      const kind =
        tag === "SELECT" ? (el.multiple ? null : "select") : tag === "TEXTAREA" ? "textarea" : TEXT_TYPES.has(type) ? "text" : null;
      if (!kind || !isVisible(el)) continue;
      const label = labelFor(el);
      if (!label || isSensitive(el, label)) continue;

      const field = { id: `g${n++}`, kind, el, label, autocomplete: norm(el.getAttribute("autocomplete")) };
      if (kind === "select") {
        field.options = Array.from(el.options)
          .filter(o => o.value !== "" && !o.disabled)
          .map(o => clean(o.text))
          .filter(Boolean);
      }
      fields.push(field);
    }
    return fields;
  }

  function isPlaceholderOption(opt) {
    return !opt || opt.value === "" || /^(-+|select|choose|please select|--.*)/i.test(clean(opt.text));
  }

  function currentValue(f) {
    switch (f.kind) {
      case "text":
      case "textarea":
        return f.el.value.trim();
      case "select": {
        const opt = f.el.selectedOptions[0];
        return isPlaceholderOption(opt) ? "" : clean(opt.text);
      }
      case "radio": {
        const checked = f.radios.find(r => r.checked);
        return checked ? radioOptionText(checked) : "";
      }
      case "file":
        return f.el.files && f.el.files.length > 0 ? f.el.files[0].name : "";
      default:
        return "";
    }
  }

  // ---------- filling ----------

  function pickBest(items, getText, target) {
    const t = norm(target);
    if (!t) return null;
    let fallback = null;
    for (const item of items) {
      const v = norm(getText(item));
      if (!v) continue;
      if (v === t) return item;
      if (!fallback && (v.includes(t) || t.includes(v))) fallback = item;
    }
    return fallback;
  }

  function setNativeValue(el, value) {
    const proto =
      el.tagName === "TEXTAREA"
        ? HTMLTextAreaElement.prototype
        : el.tagName === "SELECT"
          ? HTMLSelectElement.prototype
          : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
  }

  function snapshot(f) {
    if (f.kind === "radio") return f.radios.find(r => r.checked) || null;
    if (f.kind === "file") return null;
    return f.el.value;
  }

  function highlight(el, on) {
    if (on) {
      if (!el.dataset.fpPrevOutline) el.dataset.fpPrevOutline = el.style.outline || "none";
      el.style.setProperty("outline", HIGHLIGHT, "important");
      el.style.setProperty("outline-offset", "1px", "important");
    } else if (el.dataset.fpPrevOutline) {
      el.style.removeProperty("outline");
      el.style.removeProperty("outline-offset");
      if (el.dataset.fpPrevOutline !== "none") el.style.outline = el.dataset.fpPrevOutline;
      delete el.dataset.fpPrevOutline;
    }
  }

  // Returns true when the field now holds the value.
  function fillField(f, value) {
    const single = Array.isArray(value) ? value[0] : value;
    switch (f.kind) {
      case "text":
      case "textarea": {
        const str = Array.isArray(value) ? value.join(", ") : String(value);
        setNativeValue(f.el, str);
        return f.el.value === str; // number/date inputs reject wrong formats
      }
      case "select": {
        const options = Array.from(f.el.options).filter(o => !isPlaceholderOption(o) && !o.disabled);
        const opt = pickBest(options, o => o.text, single) || pickBest(options, o => o.value, single);
        if (!opt) return false;
        setNativeValue(f.el, opt.value);
        return f.el.value === opt.value;
      }
      case "radio": {
        const radio = pickBest(f.radios, radioOptionText, single);
        if (!radio) return false;
        if (!radio.checked) radio.click();
        return radio.checked;
      }
      default:
        return false;
    }
  }

  function dataUrlToFile({ name, type }, dataUrl) {
    const [header, base64] = dataUrl.split(",");
    const mime = type || header.match(/^data:([^;]+)/)?.[1] || "application/octet-stream";
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], name, { type: mime, lastModified: Date.now() });
  }

  function acceptsFile(accept, file) {
    if (!accept) return true;
    const name = file.name.toLowerCase();
    return accept
      .split(",")
      .map(s => s.trim().toLowerCase())
      .filter(Boolean)
      .some(rule =>
        rule.startsWith(".")
          ? name.endsWith(rule)
          : rule.endsWith("/*")
            ? file.type.startsWith(rule.slice(0, -1))
            : file.type === rule
      );
  }

  async function uploadFile(f) {
    const slot = pickFileSlot(f.label);
    if (!slot) return { ok: false, reason: "no saved resume/CV" };
    const stored = await chrome.storage.local.get(["files", `fileData_${slot}`]);
    const meta = stored.files?.[slot];
    const dataUrl = stored[`fileData_${slot}`];
    if (!meta || !dataUrl) return { ok: false, reason: "saved file missing" };
    const file = dataUrlToFile(meta, dataUrl);
    if (!acceptsFile(f.el.getAttribute("accept"), file)) return { ok: false, reason: `this site doesn't accept ${meta.name}` };
    const transfer = new DataTransfer();
    transfer.items.add(file);
    f.el.files = transfer.files;
    f.el.dispatchEvent(new Event("input", { bubbles: true }));
    f.el.dispatchEvent(new Event("change", { bubbles: true }));
    return { ok: f.el.files.length > 0, name: meta.name };
  }

  function undoLastRun() {
    for (const { field: f, prev } of lastRun) {
      if (f.kind === "radio") {
        if (prev) prev.click();
        else
          f.radios.forEach(r => {
            r.checked = false;
            r.dispatchEvent(new Event("change", { bubbles: true }));
          });
        f.radios.forEach(r => highlight(r, false));
      } else if (f.kind === "file") {
        f.el.files = new DataTransfer().files;
        f.el.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        setNativeValue(f.el, prev ?? "");
        highlight(f.el, false);
      }
      filledByUs.delete(f.el);
    }
    const count = lastRun.length;
    lastRun = [];
    showToast(`undid ${count} field${count === 1 ? "" : "s"}`);
  }

  // ---------- toast (shadow DOM so site CSS can't break it) ----------

  function showToast(text, { undo = false, duration = 7000 } = {}) {
    let host = document.getElementById("fp-generic-toast");
    if (!host) {
      host = document.createElement("div");
      host.id = "fp-generic-toast";
      host.style.cssText = "position:fixed;right:20px;bottom:20px;z-index:2147483647;";
      host.attachShadow({ mode: "open" });
      document.documentElement.appendChild(host);
    }
    const root = host.shadowRoot;
    root.innerHTML = `
      <style>
        .t{display:flex;align-items:center;gap:10px;padding:10px 12px;background:#111827;color:#f9fafb;
           border:1px solid #374151;border-radius:12px;box-shadow:0 10px 25px rgba(0,0,0,.25);
           font:500 13px -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;}
        b{color:#818cf8}
        button{font:600 12px inherit;border:none;border-radius:7px;padding:5px 10px;cursor:pointer;
               background:#4f46e5;color:#fff}
        button.x{background:transparent;color:#9ca3af;font-size:16px;padding:0 4px}
      </style>
      <div class="t"><b>FormPilot</b><span class="msg"></span>
        <button class="undo" type="button">Undo</button><button class="x" type="button" aria-label="Close">×</button></div>`;
    root.querySelector(".msg").textContent = text;
    const undoBtn = root.querySelector(".undo");
    undoBtn.hidden = !undo;
    undoBtn.addEventListener("click", () => {
      undoLastRun();
    });
    root.querySelector(".x").addEventListener("click", () => host.remove());
    clearTimeout(host._timer);
    host._timer = setTimeout(() => host.remove(), duration);
  }

  // ---------- main ----------

  function onBlocklist() {
    const host = location.hostname.replace(/^www\./, "");
    return (settings.genericBlocklist || []).some(d => {
      const domain = norm(d).replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
      return domain && (host === domain || host.endsWith(`.${domain}`));
    });
  }

  async function loadSettings() {
    try {
      const stored = await chrome.storage.local.get(["settings", "files"]);
      settings = stored.settings || {};
      files = stored.files || {};
    } catch {
      stopped = true;
    }
  }

  async function fillPage({ force = false } = {}) {
    if (!isActive() || busy) return { filled: 0 };
    busy = true;
    try {
      const fields = collectFields().filter(
        f => !filledByUs.has(f.el) && (force || !seen.has(f.el)) && !currentValue(f)
      );
      fields.forEach(f => seen.add(f.el));
      const fileFields = fields.filter(f => f.kind === "file");
      const valueFields = fields.filter(f => f.kind !== "file");
      if (valueFields.length === 0 && !(force && fileFields.length)) return { filled: 0 };
      if (!force && valueFields.length < MIN_AUTO_MATCHES) return { filled: 0 };

      let results = {};
      if (valueFields.length > 0) {
        const res = await send({
          type: "MATCH_QUESTIONS",
          context: "auto",
          formMeta: {
            title: document.title,
            description: document.querySelector('meta[name="description"]')?.content || ""
          },
          questions: valueFields.map(f => ({
            id: f.id,
            label: f.label,
            type: f.kind === "select" ? "dropdown" : f.kind,
            options: f.options || [],
            autocomplete: f.autocomplete || ""
          }))
        });
        if (!res || res.error) return { filled: 0 };
        results = res.results || {};
        if (res.context) lastContext = res.context;
      }

      const matched = valueFields.filter(f => results[f.id] && results[f.id].value != null);
      if (!force && matched.length < MIN_AUTO_MATCHES) return { filled: 0 };

      const changes = [];
      for (const f of matched) {
        if (currentValue(f)) continue; // the user typed something meanwhile
        const prev = snapshot(f);
        let ok = false;
        try {
          ok = fillField(f, results[f.id].value);
        } catch (err) {
          console.warn("FormPilot could not fill", f.label, err);
        }
        if (!ok) continue;
        changes.push({ field: f, prev });
        filledByUs.set(f.el, currentValue(f));
        if (f.kind === "radio") f.radios.filter(r => r.checked).forEach(r => highlight(r, true));
        else highlight(f.el, true);
      }

      let uploaded = "";
      if (settings.autoUploadFiles !== false) {
        for (const f of fileFields) {
          const result = await uploadFile(f);
          if (result.ok) {
            changes.push({ field: f, prev: null });
            uploaded = result.name;
          } else if (force) {
            showToast(`Didn't upload a file: ${result.reason}`);
          }
        }
      }

      if (changes.length > 0) {
        lastRun = changes;
        const n = changes.length;
        showToast(`filled ${n} field${n === 1 ? "" : "s"}${uploaded ? ` (uploaded ${uploaded})` : ""}`, { undo: true });
      } else if (force) {
        showToast("found nothing it could fill on this page");
      }
      return { filled: changes.length };
    } finally {
      busy = false;
    }
  }

  // ---------- learning ----------

  async function learnFrom(root) {
    if (!isActive() || settings.autoLearn === false) return;
    const fields = collectFields(root).filter(f => f.kind !== "file");
    // Login boxes (a password plus a field or two) aren't worth learning from.
    if (root.querySelector?.('input[type="password"]') && fields.length < 4) return;
    const pairs = [];
    for (const f of fields) {
      const value = currentValue(f);
      if (!value || NO_LEARN_RE.test(f.label)) continue;
      if (filledByUs.has(f.el) && norm(filledByUs.get(f.el)) === norm(value)) continue; // ours, unchanged
      pairs.push({ question: f.label, answer: value, type: f.kind === "select" ? "dropdown" : f.kind });
    }
    if (pairs.length === 0) return;
    await send({
      type: "LEARN_QA",
      source: "web",
      context: lastContext || "auto",
      formMeta: { title: document.title },
      pairs
    });
  }

  function attachHooks() {
    document.addEventListener("submit", e => learnFrom(e.target), true);
    document.addEventListener(
      "click",
      e => {
        const btn = e.target.closest?.('button, input[type="submit"], [role="button"]');
        if (!btn || isOwnUi(btn)) return;
        const text = clean(btn.innerText || btn.value || btn.getAttribute("aria-label"));
        if (SUBMIT_TEXT_RE.test(text)) learnFrom(btn.form || btn.closest("form") || document);
      },
      true
    );
    // The user typing into a field we filled: drop the highlight (synthetic events aren't trusted).
    document.addEventListener(
      "input",
      e => {
        if (e.isTrusted && e.target?.dataset?.fpPrevOutline) highlight(e.target, false);
      },
      true
    );
  }

  function watchForNewFields() {
    const counts = () =>
      document.getElementsByTagName("input").length +
      document.getElementsByTagName("select").length +
      document.getElementsByTagName("textarea").length;
    let last = counts();
    let timer = null;
    const observer = new MutationObserver(() => {
      if (!isActive()) return observer.disconnect();
      clearTimeout(timer);
      timer = setTimeout(() => {
        const now = counts();
        if (now === last) return;
        last = now;
        if (autoRuns++ < MAX_AUTO_RUNS) fillPage();
      }, 800);
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg?.type !== "TRIGGER_GENERIC_FILL" || !isActive()) return;
    loadSettings()
      .then(() => fillPage({ force: true }))
      .then(sendResponse);
    return true;
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (isActive() && area === "local" && (changes.settings || changes.files)) loadSettings();
  });

  async function init() {
    await loadSettings();
    if (!isActive() || onBlocklist()) return; // blocked sites: only the popup's Fill button works
    attachHooks();
    if (settings.genericAutoFill === false) return;
    setTimeout(() => fillPage(), 600);
    watchForNewFields();
  }

  init();
})();
