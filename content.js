// FormPilot Content Script — runs on Google Forms response pages (viewform / formResponse).
// Extracts questions, detects context (College vs. Job), fills fields safely, and learns new answers.

(() => {
  // Each injection claims the page. An older copy (e.g. one orphaned by an extension
  // reload, or re-injected from the popup) notices it lost the claim and goes quiet.
  const INSTANCE = Math.random().toString(36).slice(2);
  document.documentElement.dataset.fpInstance = INSTANCE;
  let stopped = false;
  const isActive = () =>
    !stopped && document.documentElement.dataset.fpInstance === INSTANCE && Boolean(chrome.runtime?.id);

  const COLLEGE_KEYWORDS = [
    "roll", "roll no", "register", "registration", "reg no", "usn", "section", "semester", "hostel",
    "department", "faculty", "mentor", "college", "university", "campus", "club", "attendance",
    "student id", "branch", "academic", "enrollment", "enrolment"
  ];

  const JOB_KEYWORDS = [
    "internship", "intern", "stipend", "ctc", "salary", "resume", "cv", "hiring", "recruit",
    "recruitment", "role", "position", "notice period", "relocate", "experience", "company",
    "job", "career", "careers", "portfolio", "interview", "offer", "applicant", "candidate"
  ];

  // Text of Google Forms navigation buttons that should trigger auto-learn.
  const NAV_BUTTON_TEXT = new Set([
    "next", "submit", "weiter", "senden", "suivant", "envoyer", "siguiente", "enviar", "avanti", "invia"
  ]);

  const SOURCE_LABELS = { profile: "profile", learned: "memory", file: "saved file" };
  const UPLOAD_TIMEOUT_MS = 45000;
  const OWN_UI_SELECTOR = "#fp-floating-bar, #fp-toast, .fp-badge";

  const escapeRegex = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const toWordRegex = kw => new RegExp(`\\b${escapeRegex(kw)}\\b`);
  const COLLEGE_RE = COLLEGE_KEYWORDS.map(toWordRegex);
  const JOB_RE = JOB_KEYWORDS.map(toWordRegex);

  let currentContext = "job";
  let userContextOverride = null; // null = auto
  let config = { settings: { autoFillOnLoad: true, autoLearn: true }, collegeName: "" };
  const autofilledMap = new Map(); // questionId -> value FormPilot put there
  let lastPageSignature = "";
  let isFilling = false;
  let pendingRun = null;
  let observer = null;
  let uploadingFiles = false;
  let uploadResult = null; // last UPLOAD_RESULT relayed from the file picker
  let lastFillSummary = "";

  const sleep = ms => new Promise(res => setTimeout(res, ms));
  const norm = s => String(s ?? "").trim().toLowerCase().replace(/\s+/g, " ");

  function shutdown() {
    stopped = true;
    if (observer) observer.disconnect();
  }

  // Promise wrapper around runtime messaging; resolves null if the extension is gone.
  function send(message) {
    return new Promise(resolve => {
      if (!chrome.runtime?.id) {
        shutdown();
        resolve(null);
        return;
      }
      try {
        chrome.runtime.sendMessage(message, res => {
          resolve(chrome.runtime.lastError ? null : res);
        });
      } catch {
        shutdown();
        resolve(null);
      }
    });
  }

  async function waitFor(fn, timeout = 1200, interval = 50) {
    const end = Date.now() + timeout;
    for (;;) {
      const result = fn();
      if (result) return result;
      if (Date.now() > end) return null;
      await sleep(interval);
    }
  }

  function showToast(text, duration = 3200) {
    let toast = document.getElementById("fp-toast");
    if (!toast) {
      toast = document.createElement("div");
      toast.id = "fp-toast";
      document.body.appendChild(toast);
    }
    toast.textContent = text;
    toast.classList.add("fp-toast-visible");
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => toast.classList.remove("fp-toast-visible"), duration);
  }

  function updateStatus(text) {
    const el = document.querySelector("#fp-floating-bar .fp-status");
    if (el) {
      el.textContent = text;
      el.title = text;
    }
  }

  function getFormMeta() {
    const titleEl =
      document.querySelector('div[role="heading"][aria-level="1"]') || document.querySelector(".F9yp7e");
    const descEl = document.querySelector(".cBGGJ");
    return {
      title: titleEl ? titleEl.innerText.trim() : document.title,
      description: descEl ? descEl.innerText.trim() : ""
    };
  }

  function detectContext(meta, questions) {
    if (userContextOverride) return userContextOverride;

    const corpus = [meta.title, meta.description, ...questions.map(q => q.label)].join(" ").toLowerCase();
    let collegeScore = 0;
    let jobScore = 0;

    const collegeName = (config.collegeName || "").trim().toLowerCase();
    if (collegeName.length > 2 && corpus.includes(collegeName)) collegeScore += 5;

    for (const re of COLLEGE_RE) if (re.test(corpus)) collegeScore++;
    for (const re of JOB_RE) if (re.test(corpus)) jobScore++;

    return collegeScore > jobScore ? "college" : "job";
  }

  // ---------- Reading the form ----------

  const radioValue = r => (r.getAttribute("data-value") || r.getAttribute("aria-label") || r.innerText || "").trim();
  const checkboxValue = c =>
    (c.getAttribute("data-answer-value") || c.getAttribute("aria-label") || c.innerText || "").trim();
  // The dropdown placeholder ("Choose", in any language) has an empty data-value.
  const optionValue = o => (o.getAttribute("data-value") ?? o.innerText ?? "").trim();
  const isRealOption = v => Boolean(v) && !v.startsWith("__other_option__");

  function cleanLabel(text) {
    return (text || "").replace(/\s*\*\s*$/, "").replace(/\s*\n+\s*/g, " ").trim();
  }

  function findAddFileButton(item) {
    return (
      Array.from(item.querySelectorAll('div[role="button"], button')).find(b => {
        const text = norm(b.innerText);
        const aria = norm(b.getAttribute("aria-label"));
        return /^(add|upload) files?$/.test(text) || /^(add|upload) files?/.test(aria);
      }) || null
    );
  }

  // After an upload, Forms shows the file as a chip linking to Drive with a remove button.
  function hasUploadedFile(item) {
    return Boolean(
      item.querySelector('a[href*="drive.google.com"], [aria-label^="Remove"], [data-tooltip^="Remove"]')
    );
  }

  // Which saved file fits this question? Falls back to the other slot (resume <-> CV).
  function pickFileSlot(label, files) {
    const l = norm(label);
    const wantsCv = /(^|[^a-z])(cv|curriculum vitae)([^a-z]|$)/.test(l);
    const wantsResume = /r[eé]sum[eé]|bio ?data/.test(l);
    if (!wantsCv && !wantsResume) return null;
    const order = wantsCv ? ["cv", "resume"] : ["resume", "cv"];
    return order.find(slot => files?.[slot]) || null;
  }

  function parseItem(item, id) {
    if (item.offsetParent === null) return null; // hidden
    const headingEl = item.querySelector('div[role="heading"]');
    if (!headingEl) return null;
    const label = cleanLabel(headingEl.innerText);
    if (!label) return null;

    item.dataset.fpId = id;
    const base = { id, label, container: item };

    // File-upload question: has an "Add file" button, or asks you to sign in to upload.
    const fileButton = findAddFileButton(item);
    const signInRequired = /sign in to google to upload/i.test(item.innerText);
    if (fileButton || signInRequired) return { ...base, type: "file", button: fileButton, signInRequired };

    // Choice types are checked first: their "Other" option contains a text input.
    const radioGroups = item.querySelectorAll('div[role="radiogroup"]');
    if (radioGroups.length > 1) return null; // multiple-choice grid — not supported
    if (radioGroups.length === 1) {
      const radios = Array.from(radioGroups[0].querySelectorAll('div[role="radio"]'));
      const options = radios.map(radioValue).filter(isRealOption);
      return { ...base, type: "radio", element: radioGroups[0], radios, options };
    }

    const checkboxes = Array.from(item.querySelectorAll('div[role="checkbox"]'));
    if (checkboxes.length > 0) {
      if (item.querySelectorAll('[role="group"]').length > 1) return null; // checkbox grid
      const options = checkboxes.map(checkboxValue).filter(isRealOption);
      return { ...base, type: "checkbox", checkboxes, options };
    }

    const listbox = item.querySelector('div[role="listbox"]');
    if (listbox) {
      const options = Array.from(listbox.querySelectorAll('div[role="option"]')).map(optionValue).filter(isRealOption);
      return { ...base, type: "dropdown", element: listbox, options };
    }

    const dateInput = item.querySelector('input[type="date"]');
    if (dateInput) return { ...base, type: "date", element: dateInput };

    const textarea = item.querySelector("textarea");
    if (textarea) return { ...base, type: "textarea", element: textarea };

    const textInputs = item.querySelectorAll(
      'input[type="text"], input[type="email"], input[type="url"], input[type="tel"], input[type="number"]'
    );
    // Several inputs = time / split date question; don't guess.
    if (textInputs.length === 1) return { ...base, type: "text", element: textInputs[0] };

    return null;
  }

  function extractQuestions() {
    const items = document.querySelectorAll('div[role="listitem"]');
    const questions = [];
    items.forEach((item, idx) => {
      const q = parseItem(item, `fp_q_${idx}`);
      if (q) questions.push(q);
    });
    return questions;
  }

  const pageSignature = questions => questions.map(q => q.label).join("|");

  function readCurrentAnswer(q) {
    switch (q.type) {
      case "text":
      case "textarea":
      case "date":
        return (q.element.value || "").trim();
      case "radio": {
        const checked = q.radios.find(r => r.getAttribute("aria-checked") === "true");
        return checked ? radioValue(checked) : "";
      }
      case "checkbox":
        return q.checkboxes.filter(c => c.getAttribute("aria-checked") === "true").map(checkboxValue).filter(Boolean);
      case "file":
        return hasUploadedFile(q.container) ? "uploaded" : "";
      case "dropdown": {
        const selected = q.element.querySelector('div[role="option"][aria-selected="true"]');
        return selected ? optionValue(selected) : "";
      }
      default:
        return "";
    }
  }

  const isEmpty = v => (Array.isArray(v) ? v.length === 0 : !v);

  function sameAnswer(a, b) {
    const flat = v => (Array.isArray(v) ? v.map(norm).sort().join("\u0000") : norm(v));
    return flat(a) === flat(b);
  }

  // ---------- Filling ----------

  // Exact (case-insensitive) match first, partial match only as a fallback.
  function pickElement(elements, getValue, target) {
    const t = norm(target);
    if (!t) return null;
    let fallback = null;
    for (const el of elements) {
      const v = norm(getValue(el));
      if (!v) continue;
      if (v === t) return el;
      if (!fallback && (v.includes(t) || t.includes(v))) fallback = el;
    }
    return fallback;
  }

  function setNativeInputValue(el, value) {
    const proto = el.tagName === "TEXTAREA" ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (setter) setter.call(el, value);
    else el.value = value;
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    el.dispatchEvent(new Event("blur", { bubbles: true }));
  }

  function closeDropdown(q) {
    const init = { key: "Escape", code: "Escape", keyCode: 27, bubbles: true };
    (document.activeElement || q.element).dispatchEvent(new KeyboardEvent("keydown", init));
  }

  async function fillDropdown(q, value) {
    q.element.click();
    const visibleOptions = root =>
      Array.from(root.querySelectorAll('div[role="option"]')).filter(
        o => o.offsetParent !== null && isRealOption(optionValue(o)) && o.getAttribute("aria-selected") !== "true"
      );
    // The open menu normally renders inside the question; fall back to any popup on the page.
    const match = await waitFor(
      () =>
        pickElement(visibleOptions(q.container), optionValue, value) ||
        pickElement(
          visibleOptions(document).filter(o => o.closest('[role="presentation"]')),
          optionValue,
          value
        )
    );
    if (!match) {
      closeDropdown(q);
      return "failed";
    }
    const wanted = optionValue(match);
    match.click();
    const confirmed = await waitFor(() => sameAnswer(readCurrentAnswer(q), wanted), 800);
    return confirmed ? "filled" : "failed";
  }

  // Returns "filled" (FormPilot set it), "kept" (left the existing answer) or "failed".
  async function fillQuestion(q, value, overwriteOwn) {
    const current = readCurrentAnswer(q);
    if (!isEmpty(current)) {
      if (sameAnswer(current, value)) return "filled";
      // Only replace answers FormPilot itself put there — never something the user typed.
      const ours = autofilledMap.has(q.id) && sameAnswer(autofilledMap.get(q.id), current);
      if (!(overwriteOwn && ours)) return "kept";
    }

    switch (q.type) {
      case "text":
      case "textarea":
      case "date": {
        const str = String(Array.isArray(value) ? value.join(", ") : value);
        setNativeInputValue(q.element, str);
        // Number/date inputs silently reject values in the wrong format.
        return q.element.value === str ? "filled" : "failed";
      }
      case "radio": {
        const match = pickElement(q.radios, radioValue, Array.isArray(value) ? value[0] : value);
        if (!match) return "failed";
        if (match.getAttribute("aria-checked") !== "true") match.click();
        return "filled";
      }
      case "checkbox": {
        const targets = Array.isArray(value) ? value : String(value).split(",");
        const wanted = new Set();
        for (const t of targets) {
          const el = pickElement(q.checkboxes, checkboxValue, t);
          if (el) wanted.add(el);
        }
        if (wanted.size === 0) return "failed";
        for (const cb of q.checkboxes) {
          const checked = cb.getAttribute("aria-checked") === "true";
          if (wanted.has(cb) !== checked) cb.click();
        }
        return "filled";
      }
      case "dropdown":
        return fillDropdown(q, Array.isArray(value) ? value[0] : value);
      default:
        return "failed";
    }
  }

  function markField(container, status, source = "", text = "") {
    container.classList.remove("fp-filled", "fp-skipped");
    container.querySelectorAll(".fp-badge").forEach(b => b.remove());
    if (!status) return;

    const badge = document.createElement("div");
    badge.className = `fp-badge ${status === "filled" ? "fp-badge-filled" : "fp-badge-skipped"}`;
    if (status === "filled") {
      container.classList.add("fp-filled");
      const label = SOURCE_LABELS[source] || source;
      badge.textContent = text || (label ? `✓ Auto-filled (${label})` : "✓ Auto-filled");
    } else {
      container.classList.add("fp-skipped");
      badge.textContent = text || "Needs your input";
    }

    const heading = container.querySelector('div[role="heading"]');
    if (heading && heading.parentNode) heading.parentNode.appendChild(badge);
  }

  function pressButton(el) {
    for (const type of ["mousedown", "mouseup"]) {
      el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true, view: window }));
    }
    el.click();
  }

  // Opens Google's upload dialog for one question and waits for the picker script
  // (picker.js, running inside that dialog) to add the saved file.
  async function uploadToQuestion(q, slot) {
    const ack = await send({ type: "SET_PENDING_UPLOAD", slot });
    if (!ack?.ok) return { ok: false, error: "Extension not reachable — refresh the page" };
    uploadResult = null;
    pressButton(q.button);
    const outcome = await waitFor(
      () => {
        if (hasUploadedFile(q.container)) return { ok: true };
        if (uploadResult && !uploadResult.ok) return uploadResult;
        return null;
      },
      UPLOAD_TIMEOUT_MS,
      300
    );
    await send({ type: "CLEAR_PENDING_UPLOAD" });
    return outcome || { ok: false, error: "Upload didn't finish — add the file in the open dialog" };
  }

  async function processFileQuestions(fileQuestions) {
    if (uploadingFiles || !isActive()) return;
    uploadingFiles = true;
    try {
      const files = config.files || {};
      for (const q of fileQuestions) {
        if (!isActive()) return;
        if (hasUploadedFile(q.container)) {
          if (!autofilledMap.has(q.id)) markField(q.container, null);
          continue;
        }
        const slot = pickFileSlot(q.label, files);
        if (!slot) {
          const asksForResume = pickFileSlot(q.label, { resume: true, cv: true });
          markField(q.container, "skipped", "", asksForResume ? "No resume/CV saved in FormPilot — add one in the Files tab" : "");
          continue;
        }
        if (q.signInRequired || !q.button) {
          markField(q.container, "skipped", "", "Sign in to Google to upload your file");
          continue;
        }
        if (!config.settings?.autoUploadFiles) {
          markField(q.container, "skipped", "", "Needs your file (auto-upload is off)");
          continue;
        }

        updateStatus(`Uploading ${files[slot].name}…`);
        const result = await uploadToQuestion(q, slot);
        if (result.ok) {
          autofilledMap.set(q.id, "uploaded");
          markField(q.container, "filled", "file", `✓ Uploaded ${files[slot].name}`);
          showToast(`FormPilot uploaded ${files[slot].name}`);
        } else {
          markField(q.container, "skipped", "", result.error);
          showToast(`FormPilot: ${result.error}`, 5000);
        }
      }
      updateStatus(lastFillSummary ? `${lastFillSummary} • files done` : "Files done");
    } finally {
      uploadingFiles = false;
    }
  }

  async function doAutofill(overwriteOwn) {
    let questions = extractQuestions();
    if (questions.length === 0) {
      updateStatus("No fields found");
      return;
    }

    const meta = getFormMeta();
    currentContext = detectContext(meta, questions);
    syncToolbarContext();

    // File questions are handled separately (they open Google's upload dialog one at a time).
    const fileQuestions = questions.filter(q => q.type === "file");
    questions = questions.filter(q => q.type !== "file");
    if (fileQuestions.length > 0) processFileQuestions(fileQuestions);
    if (questions.length === 0) {
      updateStatus(fileQuestions.length ? "File questions only" : "No fields found");
      return;
    }

    updateStatus(`Matching ${questions.length} fields…`);

    const response = await send({
      type: "MATCH_QUESTIONS",
      context: currentContext,
      formMeta: meta,
      questions: questions.map(({ id, label, type, options }) => ({ id, label, type, options: options || [] }))
    });

    if (!response) {
      updateStatus("Extension reloaded — refresh page");
      return;
    }
    if (response.error) {
      updateStatus("Matching failed");
      showToast(`FormPilot: ${response.error}`, 4000);
      return;
    }

    const results = response.results || {};
    let filledCount = 0;
    let skippedCount = 0;

    for (const q of questions) {
      if (!isActive()) return;
      const match = results[q.id];
      const hasMatch = match && match.value != null;
      let outcome;
      try {
        outcome = hasMatch ? await fillQuestion(q, match.value, overwriteOwn) : isEmpty(readCurrentAnswer(q)) ? "failed" : "kept";
      } catch (err) {
        console.warn("FormPilot could not fill", q.label, err);
        outcome = "failed";
      }

      if (outcome === "filled") {
        filledCount++;
        autofilledMap.set(q.id, match.value);
        markField(q.container, "filled", match.source);
      } else if (outcome === "kept") {
        filledCount++;
        const ours = autofilledMap.has(q.id) && sameAnswer(autofilledMap.get(q.id), readCurrentAnswer(q));
        if (!ours) markField(q.container, null);
      } else {
        skippedCount++;
        markField(q.container, "skipped");
      }
    }

    lastFillSummary = `Filled ${filledCount}/${questions.length} • ${skippedCount} left`;
    updateStatus(uploadingFiles ? `${lastFillSummary} • uploading…` : lastFillSummary);
  }

  async function runAutofill({ overwriteOwn = false } = {}) {
    if (!isActive()) return;
    if (isFilling) {
      pendingRun = { overwriteOwn: overwriteOwn || Boolean(pendingRun?.overwriteOwn) };
      return;
    }
    isFilling = true;
    try {
      await doAutofill(overwriteOwn);
    } catch (err) {
      console.error("FormPilot autofill failed:", err);
      updateStatus("Autofill error");
    } finally {
      isFilling = false;
    }
    if (pendingRun) {
      const next = pendingRun;
      pendingRun = null;
      runAutofill(next);
    }
  }

  // ---------- Learning ----------

  async function captureAndLearn(silent = false) {
    if (!isActive()) return;
    const pairs = [];
    for (const q of extractQuestions()) {
      if (q.type === "file") continue;
      const current = readCurrentAnswer(q);
      if (isEmpty(current)) continue;
      // Learn answers the user typed, or autofilled answers the user changed.
      if (!autofilledMap.has(q.id) || !sameAnswer(autofilledMap.get(q.id), current)) {
        pairs.push({ question: q.label, answer: current, type: q.type });
      }
    }

    if (pairs.length === 0) {
      if (!silent) showToast("No new answers to learn on this page.");
      return;
    }

    const res = await send({ type: "LEARN_QA", context: currentContext, pairs });
    if (res && res.saved > 0) {
      showToast(`FormPilot learned ${res.saved} new answer${res.saved > 1 ? "s" : ""} (${currentContext})`);
    } else if (!silent) {
      showToast("Answers already saved or skipped (too long/essay).");
    }
  }

  // ---------- Toolbar & hooks ----------

  function syncToolbarContext() {
    const sel = document.getElementById("fp-context-select");
    if (!sel) return;
    if (userContextOverride) {
      sel.value = userContextOverride;
      return;
    }
    // Update the Auto option first, then select it (setting value to a missing option blanks the select).
    const autoOpt = sel.querySelector('option[data-auto="true"]');
    if (autoOpt) {
      autoOpt.value = `auto:${currentContext}`;
      autoOpt.textContent = `Auto (${currentContext.charAt(0).toUpperCase() + currentContext.slice(1)})`;
    }
    sel.value = `auto:${currentContext}`;
  }

  function injectToolbar() {
    document.getElementById("fp-floating-bar")?.remove(); // stale copy from an older injection

    const bar = document.createElement("div");
    bar.id = "fp-floating-bar";
    bar.innerHTML = `
      <span class="fp-brand">FormPilot</span>
      <select id="fp-context-select" title="Form context">
        <option value="auto:job" data-auto="true">Auto (Job)</option>
        <option value="job">Job / Intern</option>
        <option value="college">College</option>
        <option value="core">Core Only</option>
      </select>
      <button id="fp-fill-btn" type="button">Autofill</button>
      <button id="fp-learn-btn" type="button" class="fp-btn-secondary" title="Save manually filled answers to memory">Learn</button>
      <span class="fp-status">Ready</span>
    `;
    document.body.appendChild(bar);

    bar.querySelector("#fp-context-select").addEventListener("change", e => {
      const val = e.target.value;
      userContextOverride = val.startsWith("auto:") ? null : val;
      if (userContextOverride) currentContext = val;
      runAutofill({ overwriteOwn: true });
    });
    bar.querySelector("#fp-fill-btn").addEventListener("click", () => runAutofill({ overwriteOwn: true }));
    bar.querySelector("#fp-learn-btn").addEventListener("click", () => captureAndLearn(false));
  }

  function attachDocumentHooks() {
    // Capture phase so learning runs before Google Forms navigates away.
    document.addEventListener(
      "click",
      e => {
        if (!isActive() || !config.settings?.autoLearn) return;
        const btn = e.target.closest?.('div[role="button"]');
        if (btn && NAV_BUTTON_TEXT.has(norm(btn.innerText))) captureAndLearn(true);
      },
      true
    );

    // Once the user answers a highlighted question, drop the amber "Needs your input" mark.
    const clearIfAnswered = e => {
      if (!isActive()) return;
      const item = e.target.closest?.('div[role="listitem"].fp-skipped');
      if (!item) return;
      setTimeout(() => {
        const q = parseItem(item, item.dataset.fpId || "");
        if (q && !isEmpty(readCurrentAnswer(q))) markField(item, null);
      }, 150);
    };
    document.addEventListener("input", clearIfAnswered, true);
    document.addEventListener("click", clearIfAnswered, true);
  }

  // Watch for multi-page transitions, debounced and ignoring FormPilot's own UI updates.
  function observePageChanges() {
    const isOwn = n => n.nodeType === 1 && (n.matches(OWN_UI_SELECTOR) || n.closest(OWN_UI_SELECTOR));
    let timer = null;

    observer = new MutationObserver(mutations => {
      if (!isActive()) return shutdown();
      const onlyOwn = mutations.every(
        m => isOwn(m.target) || [...m.addedNodes, ...m.removedNodes].every(isOwn)
      );
      if (onlyOwn) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        const sig = pageSignature(extractQuestions());
        if (sig && sig !== lastPageSignature) {
          lastPageSignature = sig;
          autofilledMap.clear();
          if (config.settings?.autoFillOnLoad) runAutofill();
        }
      }, 400);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  async function loadConfig() {
    const res = await send({ type: "GET_CONFIG" });
    if (res && !res.error) config = res;
  }

  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!isActive()) return;
    if (msg.type === "UPLOAD_RESULT") {
      uploadResult = msg;
      return;
    }
    if (msg.type !== "TRIGGER_AUTOFILL") return;
    if (msg.context && msg.context !== "auto") {
      userContextOverride = msg.context;
      currentContext = msg.context;
    }
    runAutofill({ overwriteOwn: true });
    sendResponse({ ok: true });
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (isActive() && area === "local" && (changes.settings || changes.profiles || changes.files)) loadConfig();
  });

  async function init() {
    // Confirmation / already-submitted pages have no form.
    if (!document.querySelector("form")) return;

    injectToolbar();
    attachDocumentHooks();
    await loadConfig();

    const questions = extractQuestions();
    lastPageSignature = pageSignature(questions);
    if (config.settings?.autoFillOnLoad) {
      await runAutofill();
    } else {
      currentContext = detectContext(getFormMeta(), questions);
      syncToolbarContext();
    }
    if (isActive()) observePageChanges();
  }

  init();
})();
