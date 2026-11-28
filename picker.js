// FormPilot Picker Script — runs inside the Google upload dialog ("Picker") iframe that
// Google Forms opens for file-upload questions. It only acts when the form page has just
// asked for a saved file to be uploaded (a "pending upload"); otherwise it does nothing.
// The file goes from this browser's storage straight into Google's own upload box.

(() => {
  if (window.top === window) return; // only inside the dialog iframe

  const FIND_TIMEOUT_MS = 20000;
  let busy = false;

  const sleep = ms => new Promise(res => setTimeout(res, ms));
  const isVisible = el => Boolean(el) && el.getClientRects().length > 0;

  async function waitFor(fn, timeout, interval = 250) {
    const end = Date.now() + timeout;
    for (;;) {
      const result = fn();
      if (result) return result;
      if (Date.now() > end) return null;
      await sleep(interval);
    }
  }

  function send(message) {
    return new Promise(resolve => {
      try {
        chrome.runtime.sendMessage(message, res => resolve(chrome.runtime.lastError ? null : res));
      } catch {
        resolve(null);
      }
    });
  }

  const findFileInput = () => document.querySelector('input[type="file"]');

  // Deepest visible element saying "Drag a file here" (the drop zone).
  function findDropZone() {
    let zone = null;
    for (const el of document.querySelectorAll("div")) {
      if (/drag (a |your )?files? here/i.test(el.textContent || "") && isVisible(el)) zone = el;
    }
    return zone;
  }

  function dataUrlToFile({ name, type }, dataUrl) {
    const [header, base64] = dataUrl.split(",");
    const mime = type || header.match(/^data:([^;]+)/)?.[1] || "application/octet-stream";
    const binary = atob(base64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new File([bytes], name, { type: mime, lastModified: Date.now() });
  }

  // Some dialog versions want a confirm click after the file is chosen.
  function findConfirmButton() {
    return Array.from(document.querySelectorAll('button, [role="button"]')).find(
      b =>
        /^(upload|insert|select)$/i.test((b.textContent || "").trim()) &&
        isVisible(b) &&
        b.getAttribute("aria-disabled") !== "true" &&
        !b.disabled &&
        !b.closest('[role="tablist"], [role="tab"]')
    );
  }

  async function tryUpload() {
    if (busy) return;
    busy = true;
    try {
      // Wait until this frame actually shows an upload box before claiming the job,
      // so an outer/unrelated frame never takes it.
      const target = await waitFor(() => findFileInput() || findDropZone(), FIND_TIMEOUT_MS);
      if (!target) return;

      const pending = await send({ type: "CLAIM_PENDING_UPLOAD" });
      if (!pending?.slot) return;

      const slot = pending.slot;
      const stored = await chrome.storage.local.get(["files", `fileData_${slot}`]);
      const meta = stored.files?.[slot];
      const dataUrl = stored[`fileData_${slot}`];
      if (!meta || !dataUrl) {
        await send({ type: "UPLOAD_RESULT", ok: false, error: "Saved file is missing — re-add it in the Files tab" });
        return;
      }

      const transfer = new DataTransfer();
      transfer.items.add(dataUrlToFile(meta, dataUrl));

      const input = findFileInput();
      if (input) {
        input.files = transfer.files;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        const zone = findDropZone();
        for (const type of ["dragenter", "dragover", "drop"]) {
          zone.dispatchEvent(new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer }));
        }
      }

      const confirm = await waitFor(findConfirmButton, 3000, 200);
      if (confirm) confirm.click();

      await send({ type: "UPLOAD_RESULT", ok: true, fileName: meta.name });
    } catch (err) {
      console.error("FormPilot picker upload failed:", err);
      await send({ type: "UPLOAD_RESULT", ok: false, error: `Couldn't add the file automatically (${err.message})` });
    } finally {
      busy = false;
    }
  }

  // The form page pings every frame when it queues an upload (covers dialogs that were
  // preloaded and are just being shown again); fresh dialogs also check on load.
  chrome.runtime.onMessage.addListener(msg => {
    if (msg?.type === "PENDING_UPLOAD_READY") tryUpload();
  });
  tryUpload();
})();
