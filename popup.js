// FormPilot Popup UI Controller

const PROFILE_HINTS = {
  core: "Shared details used across every Google Form (name, phone, links, CGPA).",
  job: "Used automatically on internship & job application forms (personal email, resume, stipend).",
  college: "Used automatically on college/campus forms (college email, roll/reg no, department)."
};

let storeData = null;
let activeProfile = "core";

function showStatus(msg, isError = false) {
  const bar = document.getElementById("status-bar");
  bar.style.color = isError ? "#f87171" : "#34d399";
  bar.textContent = msg;
  clearTimeout(bar._t);
  bar._t = setTimeout(() => {
    bar.textContent = "";
  }, 2600);
}

async function loadData() {
  // Only the keys the popup needs — saved file contents (fileData_*) are not loaded here.
  storeData = await chrome.storage.local.get(["profiles", "learnedQA", "settings", "files"]);
  if (!storeData.profiles) {
    storeData.profiles = { core: {}, job: {}, college: {} };
  }
  if (!storeData.learnedQA) storeData.learnedQA = [];
  if (!storeData.settings) {
    storeData.settings = { autoFillOnLoad: true, autoLearn: true, autoUploadFiles: true, maxLearnLength: 180 };
  }
  if (!storeData.files) storeData.files = {};

  renderProfileFields();
  renderFiles();
  renderLearnedList();
  renderSettings();
}

// ---------- Saved files (resume / CV) ----------

const MAX_FILE_BYTES = 10 * 1024 * 1024;

function formatSize(bytes) {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}

function renderFiles() {
  document.querySelectorAll(".file-slot").forEach(slotEl => {
    const meta = storeData.files[slotEl.dataset.slot];
    const nameEl = slotEl.querySelector(".file-name");
    nameEl.textContent = meta ? `${meta.name} · ${formatSize(meta.size)}` : "No file saved";
    nameEl.classList.toggle("has-file", Boolean(meta));
    slotEl.querySelector(".file-choose").textContent = meta ? "Replace" : "Choose file";
    slotEl.querySelector(".file-remove").hidden = !meta;
  });
}

document.querySelectorAll(".file-slot").forEach(slotEl => {
  const slot = slotEl.dataset.slot;
  const input = slotEl.querySelector(".file-input");

  slotEl.querySelector(".file-choose").addEventListener("click", () => input.click());

  input.addEventListener("change", async () => {
    const file = input.files[0];
    input.value = "";
    if (!file) return;
    if (file.size > MAX_FILE_BYTES) {
      showStatus("File is over 10 MB — most forms won't accept it.", true);
      return;
    }
    try {
      const dataUrl = await readAsDataUrl(file);
      storeData.files = {
        ...storeData.files,
        [slot]: { name: file.name, type: file.type, size: file.size, updatedAt: Date.now() }
      };
      await chrome.storage.local.set({ files: storeData.files, [`fileData_${slot}`]: dataUrl });
      renderFiles();
      showStatus(`Saved ${file.name}`);
    } catch (err) {
      showStatus(`Couldn't save file: ${err.message}`, true);
    }
  });

  slotEl.querySelector(".file-remove").addEventListener("click", async () => {
    const { [slot]: removed, ...rest } = storeData.files;
    storeData.files = rest;
    await chrome.storage.local.set({ files: storeData.files });
    await chrome.storage.local.remove(`fileData_${slot}`);
    renderFiles();
    showStatus(`Removed ${removed?.name || slot}`);
  });
});

document.getElementById("open-in-tab").addEventListener("click", e => {
  e.preventDefault();
  chrome.tabs.create({ url: chrome.runtime.getURL("popup.html") });
});

function renderProfileFields() {
  const container = document.getElementById("fields-container");
  document.getElementById("profile-hint").textContent = PROFILE_HINTS[activeProfile];
  container.innerHTML = "";

  const profileObj = storeData.profiles[activeProfile] || {};
  const entries = Object.entries(profileObj);

  if (entries.length === 0) {
    addFieldRow("", "");
  } else {
    entries.forEach(([k, v]) => addFieldRow(k, v));
  }
}

function addFieldRow(key = "", value = "") {
  const container = document.getElementById("fields-container");
  const row = document.createElement("div");
  row.className = "field-row";
  row.innerHTML = `
    <input type="text" class="field-key" placeholder="field_name" value="${escapeAttr(key)}" />
    <input type="text" class="field-val" placeholder="Your value..." value="${escapeAttr(value)}" />
    <button type="button" class="btn-icon" title="Remove field">&times;</button>
  `;
  row.querySelector(".btn-icon").addEventListener("click", () => row.remove());
  container.appendChild(row);
}

function escapeAttr(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

async function saveCurrentProfile() {
  const rows = document.querySelectorAll("#fields-container .field-row");
  const updated = {};
  rows.forEach(row => {
    const rawKey = row.querySelector(".field-key").value.trim().toLowerCase().replace(/\s+/g, "_");
    const val = row.querySelector(".field-val").value.trim();
    if (rawKey) {
      updated[rawKey] = val;
    }
  });
  storeData.profiles[activeProfile] = updated;
  await chrome.storage.local.set({ profiles: storeData.profiles });
  showStatus(`Saved ${activeProfile} profile!`);
}

function renderLearnedList() {
  const listEl = document.getElementById("learned-list");
  const query = (document.getElementById("learned-search").value || "").toLowerCase();
  const filter = document.getElementById("learned-filter").value;

  const all = storeData.learnedQA || [];
  document.getElementById("learned-count").textContent = all.length;

  const filtered = all.filter(item => {
    if (filter !== "all" && item.context !== filter) return false;
    if (query) {
      const hay = `${item.question} ${item.answer}`.toLowerCase();
      return hay.includes(query);
    }
    return true;
  });

  listEl.innerHTML = "";
  if (filtered.length === 0) {
    listEl.innerHTML = `<div class="empty-state">No learned Q&As yet.<br/>Fill out a Google Form and click Next/Submit (or Learn) — FormPilot will remember repeating questions automatically.</div>`;
    return;
  }

  filtered.forEach(item => {
    const card = document.createElement("div");
    card.className = "learned-card";
    const ansDisplay = Array.isArray(item.answer) ? item.answer.join(", ") : String(item.answer || "");
    card.innerHTML = `
      <div class="learned-top">
        <span class="learned-q">${escapeAttr(item.question)}</span>
        <span class="ctx-pill ${item.context}">${item.context}</span>
      </div>
      <div class="learned-bottom">
        <input type="text" value="${escapeAttr(ansDisplay)}" />
        <button class="btn-icon" title="Delete">&times;</button>
      </div>
    `;

    const input = card.querySelector("input");
    input.addEventListener("change", async () => {
      const target = storeData.learnedQA.find(x => x.id === item.id);
      if (target) {
        const raw = input.value.trim();
        // Checkbox answers are stored as lists so they can tick several boxes again.
        target.answer = target.type === "checkbox"
          ? raw.split(",").map(s => s.trim()).filter(Boolean)
          : raw;
        target.updatedAt = Date.now();
        await chrome.storage.local.set({ learnedQA: storeData.learnedQA });
        showStatus("Updated learned answer");
      }
    });

    card.querySelector(".btn-icon").addEventListener("click", async () => {
      storeData.learnedQA = storeData.learnedQA.filter(x => x.id !== item.id);
      await chrome.storage.local.set({ learnedQA: storeData.learnedQA });
      renderLearnedList();
      showStatus("Deleted entry");
    });

    listEl.appendChild(card);
  });
}

function renderSettings() {
  document.getElementById("opt-autofill").checked = storeData.settings?.autoFillOnLoad ?? true;
  document.getElementById("opt-autolearn").checked = storeData.settings?.autoLearn ?? true;
  document.getElementById("opt-autoupload").checked = storeData.settings?.autoUploadFiles ?? true;
  document.getElementById("opt-generic").checked = storeData.settings?.genericAutoFill ?? true;
  document.getElementById("opt-blocklist").value = (storeData.settings?.genericBlocklist || []).join("\n");
  document.getElementById("opt-maxlen").value = storeData.settings?.maxLearnLength ?? 180;
}

async function saveSettings() {
  storeData.settings = {
    autoFillOnLoad: document.getElementById("opt-autofill").checked,
    autoLearn: document.getElementById("opt-autolearn").checked,
    autoUploadFiles: document.getElementById("opt-autoupload").checked,
    genericAutoFill: document.getElementById("opt-generic").checked,
    genericBlocklist: document
      .getElementById("opt-blocklist")
      .value.split(/[\n,]+/)
      .map(s => s.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, ""))
      .filter(Boolean),
    maxLearnLength: Math.max(30, parseInt(document.getElementById("opt-maxlen").value, 10) || 180)
  };
  await chrome.storage.local.set({
    settings: storeData.settings
  });
  showStatus("Settings saved!");
}

// Event Listeners
document.querySelectorAll(".tab").forEach(tab => {
  tab.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(t => t.classList.remove("active"));
    document.querySelectorAll(".tab-panel").forEach(p => p.classList.remove("active"));
    tab.classList.add("active");
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add("active");
  });
});

document.querySelectorAll(".subtab").forEach(sub => {
  sub.addEventListener("click", async () => {
    await saveCurrentProfile();
    document.querySelectorAll(".subtab").forEach(s => s.classList.remove("active"));
    sub.classList.add("active");
    activeProfile = sub.dataset.profile;
    renderProfileFields();
  });
});

document.getElementById("add-field-btn").addEventListener("click", () => addFieldRow("", ""));
document.getElementById("save-profile-btn").addEventListener("click", saveCurrentProfile);
document.getElementById("save-settings-btn").addEventListener("click", saveSettings);
document.getElementById("learned-search").addEventListener("input", renderLearnedList);
document.getElementById("learned-filter").addEventListener("change", renderLearnedList);

const FORM_URL_RE = /^https:\/\/docs\.google\.com\/forms\/.*(viewform|formResponse)/;

async function sendTrigger(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "TRIGGER_AUTOFILL" });
    return true;
  } catch {
    return false;
  }
}

async function sendGenericTrigger(tabId) {
  try {
    await chrome.tabs.sendMessage(tabId, { type: "TRIGGER_GENERIC_FILL" });
    return true;
  } catch {
    return false;
  }
}

// Any website other than Google Forms: use the generic filler (all frames, so embedded
// application forms inside iframes are filled too).
async function fillOtherSite(tab) {
  if (await sendGenericTrigger(tab.id)) {
    showStatus("Filling this page — see the message on the page.");
    return;
  }
  try {
    await chrome.scripting.executeScript({ target: { tabId: tab.id, allFrames: true }, files: ["generic.js"] });
    await sendGenericTrigger(tab.id);
    showStatus("FormPilot loaded on this page — filling now.");
  } catch {
    showStatus("FormPilot can't fill this page (browser or store pages are off-limits).", true);
  }
}

document.getElementById("quick-fill-btn").addEventListener("click", async () => {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = tab?.url || "";
  if (!tab || !/^https?:\/\//.test(url)) {
    showStatus("Open a web page with a form first!", true);
    return;
  }
  if (!FORM_URL_RE.test(url)) {
    if (/^https:\/\/docs\.google\.com\/forms\//.test(url)) {
      showStatus("Open the form's fill-in page (not the editor).", true);
      return;
    }
    await fillOtherSite(tab);
    return;
  }
  if (await sendTrigger(tab.id)) {
    showStatus("Autofill triggered!");
    return;
  }
  // Tab was opened before the extension was installed/reloaded: inject FormPilot now.
  try {
    await chrome.scripting.insertCSS({ target: { tabId: tab.id }, files: ["content.css"] });
    await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ["content.js"] });
    await sendTrigger(tab.id);
    showStatus("FormPilot loaded on this tab — filling now");
  } catch {
    showStatus("Refresh the Google Form tab and try again.", true);
  }
});

// Export / Import JSON backup
document.getElementById("export-btn").addEventListener("click", () => {
  const exportObj = {
    profiles: storeData.profiles,
    learnedQA: storeData.learnedQA,
    settings: storeData.settings
  };
  const blob = new Blob([JSON.stringify(exportObj, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "formpilot-backup.json";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000); // revoking immediately can cancel the download
  showStatus("Exported formpilot-backup.json");
});

document.getElementById("import-btn").addEventListener("click", () => {
  document.getElementById("import-file").click();
});

document.getElementById("import-file").addEventListener("change", async e => {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const text = await file.text();
    const parsed = JSON.parse(text);
    if (!parsed.profiles) throw new Error("Invalid backup file");
    storeData.profiles = parsed.profiles;
    storeData.learnedQA = parsed.learnedQA || [];
    if (parsed.settings) storeData.settings = parsed.settings;
    await chrome.storage.local.set({
      profiles: storeData.profiles,
      learnedQA: storeData.learnedQA,
      settings: storeData.settings
    });
    renderProfileFields();
    renderLearnedList();
    renderSettings();
    showStatus("Backup imported!");
  } catch (err) {
    showStatus("Failed to import: " + err.message, true);
  }
});

loadData();
