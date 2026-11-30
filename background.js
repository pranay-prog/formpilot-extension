// FormPilot Background Service Worker (Manifest V3)
// Storage defaults, local matching, and Q&A learning.
// 100% local: no network requests are made — everything stays in chrome.storage.local.

const DEFAULT_DATA = {
  settings: {
    autoFillOnLoad: true,
    autoLearn: true,
    autoUploadFiles: true,
    maxLearnLength: 180,
    genericAutoFill: true, // fill forms on other websites automatically
    genericBlocklist: [] // hostnames where the any-website filler never runs
  },
  profiles: {
    core: {
      full_name: "",
      first_name: "",
      last_name: "",
      phone: "",
      linkedin: "",
      github: "",
      portfolio: "",
      city: "",
      state: "",
      country: "India",
      degree: "B.Tech",
      graduation_year: "",
      cgpa: "",
      skills: ""
    },
    college: {
      email: "",
      college_name: "",
      roll_number: "",
      register_number: "",
      department: "",
      section: "",
      year_of_study: "",
      hostel_status: ""
    },
    job: {
      email: "",
      resume_link: "",
      preferred_role: "",
      availability: "Immediate",
      notice_period: "0 days / Immediate",
      expected_stipend: "",
      willing_to_relocate: "Yes",
      work_mode_preference: "Hybrid / Remote / On-site",
      experience_years: "0 (Fresher)"
    }
  },
  learnedQA: []
};

const MAX_LEARNED = 500;

// Local synonym map so autofill works fast & free even without an API key.
// Matched as whole words/phrases, so short entries like "cv" or "usn" are safe.
const SYNONYM_MAP = {
  full_name: ["full name", "your name", "candidate name", "student name", "applicant name", "name"],
  first_name: ["first name", "given name"],
  last_name: ["last name", "surname", "family name"],
  email: ["email", "e-mail", "email address", "email id", "mail id", "contact email", "college email", "personal email", "gmail"],
  phone: ["phone", "phone number", "mobile", "mobile number", "mobile no", "contact number", "contact no", "whatsapp", "whatsapp number", "tel"],
  linkedin: ["linkedin", "linkedin url", "linkedin profile", "linkedin link"],
  github: ["github", "github url", "github profile", "github link", "git profile"],
  portfolio: ["portfolio", "personal website", "website", "portfolio url", "portfolio link"],
  city: ["city", "current city", "location", "current location", "hometown"],
  state: ["state", "province"],
  country: ["country", "nationality"],
  degree: ["degree", "course", "program", "programme", "qualification", "pursuing degree"],
  graduation_year: ["graduation year", "year of graduation", "passing year", "year of passing", "passout year", "batch", "expected graduation"],
  cgpa: ["cgpa", "gpa", "current cgpa", "current gpa", "grade point", "percentage cgpa", "aggregate"],
  skills: ["skills", "technical skills", "tech stack", "key skills", "programming languages"],
  college_name: ["college", "college name", "university", "university name", "institution", "institute", "institute name", "school"],
  roll_number: ["roll number", "roll no", "college roll", "student id", "id number"],
  register_number: ["register number", "reg no", "registration number", "registration no", "usn", "enrollment number", "enrolment number", "enrollment no", "prn"],
  department: ["department", "branch", "stream", "specialization", "specialisation", "major", "dept"],
  section: ["section", "class section", "division"],
  year_of_study: ["year of study", "current year", "semester", "current semester", "year"],
  hostel_status: ["hostel", "hosteller", "day scholar", "accommodation"],
  resume_link: ["resume", "resume link", "resume url", "cv", "cv link", "drive link to resume", "link to resume"],
  preferred_role: ["preferred role", "role", "position", "position applying for", "role applying for", "track", "domain"],
  availability: ["availability", "when can you start", "joining date", "earliest start date", "available to join"],
  notice_period: ["notice period"],
  expected_stipend: ["stipend", "expected stipend", "expected ctc", "expected salary", "compensation"],
  willing_to_relocate: ["relocate", "willing to relocate", "open to relocation", "relocation"],
  work_mode_preference: ["work mode", "preferred work mode", "remote", "hybrid", "on-site"],
  experience_years: ["years of experience", "experience", "total experience", "work experience"]
};

const ESSAY_BLOCKLIST = [
  "why do you want",
  "why should we hire",
  "why this company",
  "why this role",
  "why are you interested",
  "cover letter",
  "tell us about a time",
  "tell us about yourself",
  "describe yourself",
  "describe a project",
  "what excites you about",
  "what do you know about",
  "anything else you'd like to share",
  "additional comments"
];

// Words that mean the question is about someone/something other than the user
// ("Father's name", "Emergency contact number", "Team name"). Matched as word prefixes.
const FOREIGN_QUALIFIERS = [
  "father", "mother", "parent", "guardian", "spouse", "husband", "wife", "sibling", "brother", "sister",
  "friend", "refer", "emergency", "alternate", "alternative", "secondary", "mentor", "faculty",
  "professor", "teacher", "manager", "supervisor", "hod", "team", "company", "organi", "project",
  "event", "club", "nominee", "partner"
];

// Extra words that rule out one specific profile key even though a synonym matched.
const KEY_EXCLUSIONS = {
  full_name: ["college", "university", "institut", "school", "first", "last", "middle", "course", "degree", "branch", "department"],
  college_name: ["10th", "12th", "high school", "ssc", "hsc", "previous", "secondary"],
  year_of_study: ["birth", "graduat", "passing", "passout", "gap"],
  city: ["birth"],
  experience_years: ["describe", "explain", "share", "relevant"],
  preferred_role: ["describe", "why"]
};

function normalizeText(str) {
  return String(str ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9+\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const prefixRegex = words => new RegExp(`\\b(?:${words.map(normalizeText).join("|")})`);
const FOREIGN_RE = prefixRegex(FOREIGN_QUALIFIERS);
const KEY_EXCLUSION_RE = Object.fromEntries(
  Object.entries(KEY_EXCLUSIONS).map(([k, words]) => [k, prefixRegex(words)])
);
const SYNONYM_NORM = Object.fromEntries(
  Object.entries(SYNONYM_MAP).map(([k, list]) => [k, list.map(normalizeText)])
);
const ESSAY_NORM = ESSAY_BLOCKLIST.map(normalizeText);

// Whole-word containment: "name" is in "your name" but not in "username".
function containsPhrase(haystack, needle) {
  return Boolean(needle) && ` ${haystack} `.includes(` ${needle} `);
}

function isEssayQuestion(normQ) {
  return ESSAY_NORM.some(phrase => normQ.includes(phrase));
}

function tokenJaccard(normA, normB) {
  const setA = new Set(normA.split(" ").filter(Boolean));
  const setB = new Set(normB.split(" ").filter(Boolean));
  if (setA.size === 0 || setB.size === 0) return 0;
  let intersection = 0;
  for (const t of setA) if (setB.has(t)) intersection++;
  return intersection / (setA.size + setB.size - intersection);
}

function getMergedProfile(profiles, context) {
  const core = profiles.core || {};
  const overlay = context === "college" ? profiles.college || {} : context === "job" ? profiles.job || {} : {};
  const merged = {};
  for (const source of [core, overlay]) {
    for (const [k, v] of Object.entries(source)) {
      const s = String(v ?? "").trim();
      if (s) merged[k] = s;
    }
  }
  if (merged.full_name) {
    const parts = merged.full_name.split(/\s+/);
    if (!merged.first_name) merged.first_name = parts[0];
    if (!merged.last_name && parts.length > 1) merged.last_name = parts.slice(1).join(" ");
  }
  return merged;
}

// Returns the option text that best fits `value`, or null. Exact match wins,
// then the closest whole-word containment (so "No" never matches "Not applicable").
function matchChoiceOption(value, options) {
  const normVal = normalizeText(value);
  if (!normVal) return null;
  let best = null;
  let bestScore = 0;
  for (const opt of options) {
    const normOpt = normalizeText(opt);
    if (!normOpt) continue;
    if (normOpt === normVal) return opt;
    if (containsPhrase(normOpt, normVal) || containsPhrase(normVal, normOpt)) {
      const score = Math.min(normOpt.length, normVal.length) / Math.max(normOpt.length, normVal.length);
      if (score > bestScore) {
        best = opt;
        bestScore = score;
      }
    }
  }
  return best;
}

// Shapes a stored answer for a given question: option text for choice
// questions, an array for checkboxes, a plain string for text fields.
function fitValueToQuestion(answer, question) {
  const options = Array.isArray(question.options) ? question.options : [];
  if (options.length === 0) {
    const s = Array.isArray(answer) ? answer.join(", ") : String(answer ?? "").trim();
    return s || null;
  }
  if (question.type === "checkbox") {
    const parts = Array.isArray(answer) ? answer : String(answer ?? "").split(",");
    const matched = [...new Set(parts.map(v => matchChoiceOption(v, options)).filter(Boolean))];
    return matched.length > 0 ? matched : null;
  }
  return matchChoiceOption(Array.isArray(answer) ? answer[0] : answer, options);
}

function findLearnedAnswer(normQ, items, context) {
  let best = null;
  let bestScore = 0;
  for (const item of items) {
    let score = item._norm === normQ ? 1 : tokenJaccard(normQ, item._norm);
    if (score < 0.8) continue;
    score += item.context === context ? 0.02 : item.context === "core" ? 0.01 : 0;
    if (score > bestScore) {
      best = item;
      bestScore = score;
    }
  }
  return best;
}

function findProfileKey(normQ, profile) {
  const foreign = FOREIGN_RE.test(normQ);
  let bestKey = null;
  let bestScore = 0;
  for (const key of Object.keys(profile)) {
    const candidates = [normalizeText(key.replace(/_/g, " ")), ...(SYNONYM_NORM[key] || [])];
    const exclusion = KEY_EXCLUSION_RE[key];
    for (const cand of candidates) {
      if (!cand) continue;
      if (cand === normQ) return key;
      if (!containsPhrase(normQ, cand)) continue;
      if (foreign && !FOREIGN_RE.test(cand)) continue;
      if (exclusion && exclusion.test(normQ)) continue;
      const score = 0.85 + (cand.length / normQ.length) * 0.1;
      if (score > bestScore) {
        bestScore = score;
        bestKey = key;
      }
    }
  }
  return bestKey;
}

// Order: learned answers from this context (or core) -> profile -> learned answers from other contexts.
function localMatchQuestion(question, profile, primaryQA, otherQA, context) {
  const normQ = normalizeText(question.label);
  if (!normQ || isEssayQuestion(normQ)) return null;

  const tryLearned = items => {
    const item = findLearnedAnswer(normQ, items, context);
    const value = item ? fitValueToQuestion(item.answer, question) : null;
    return value != null ? { value, source: "learned" } : null;
  };

  const learned = tryLearned(primaryQA);
  if (learned) return learned;

  const key = findProfileKey(normQ, profile);
  if (key) {
    const value = fitValueToQuestion(profile[key], question);
    if (value != null) return { value, source: "profile" };
  }

  return tryLearned(otherQA);
}

async function getData() {
  // Named keys only, so saved file contents (fileData_*) aren't read on every request.
  const stored = await chrome.storage.local.get(["settings", "profiles", "learnedQA", "files"]);
  return {
    settings: { ...DEFAULT_DATA.settings, ...(stored.settings || {}) },
    profiles: stored.profiles || DEFAULT_DATA.profiles,
    learnedQA: Array.isArray(stored.learnedQA) ? stored.learnedQA : [],
    files: stored.files && typeof stored.files === "object" ? stored.files : {}
  };
}

// ---------- Context detection for other websites (Google Forms detects its own) ----------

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
const wordRegex = kw => new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
const COLLEGE_RE = COLLEGE_KEYWORDS.map(wordRegex);
const JOB_RE = JOB_KEYWORDS.map(wordRegex);

function detectContext(corpus, collegeName) {
  const text = corpus.toLowerCase();
  let college = 0;
  let job = 0;
  const name = (collegeName || "").trim().toLowerCase();
  if (name.length > 2 && text.includes(name)) college += 5;
  for (const re of COLLEGE_RE) if (re.test(text)) college++;
  for (const re of JOB_RE) if (re.test(text)) job++;
  return college > job ? "college" : "job";
}

// "auto" (sent by the any-website filler) is resolved here; other values pass through.
function resolveContext(message, data) {
  if (message.context && message.context !== "auto") return message.context;
  if (message.context !== "auto") return "job";
  const labels = (message.questions || message.pairs || []).map(q => q.label || q.question || "");
  const corpus = [message.formMeta?.title, message.formMeta?.description, ...labels].join(" ");
  return detectContext(corpus, data.profiles?.college?.college_name);
}

// Browser autocomplete hints on regular websites map straight to profile keys.
const AUTOCOMPLETE_KEYS = {
  name: "full_name",
  "given-name": "first_name",
  "family-name": "last_name",
  email: "email",
  tel: "phone",
  "tel-national": "phone",
  "address-level2": "city",
  "address-level1": "state",
  country: "country",
  "country-name": "country",
  url: "portfolio"
};

async function handleMatch(message) {
  const data = await getData();
  const context = resolveContext(message, data);
  const profile = getMergedProfile(data.profiles, context);
  const learned = data.learnedQA
    .filter(item => item && item.answer != null && item.answer !== "")
    .map(item => ({ ...item, _norm: normalizeText(item.question) }));
  const inContext = item => item.context === context || item.context === "core";
  // Answers learned on other websites rank below your profile, so they can never
  // override what Google Forms fills from your saved details.
  const isWeb = item => item.source === "web";
  const primaryQA = learned.filter(item => inContext(item) && !isWeb(item));
  const otherQA = [...learned.filter(item => inContext(item) && isWeb(item)), ...learned.filter(item => !inContext(item))];

  const results = {};
  for (const q of message.questions || []) {
    const acKey = AUTOCOMPLETE_KEYS[String(q.autocomplete || "").split(/\s+/).pop()];
    if (acKey && profile[acKey]) {
      const value = fitValueToQuestion(profile[acKey], q);
      if (value != null) {
        results[q.id] = { value, source: "profile" };
        continue;
      }
    }
    const local = localMatchQuestion(q, profile, primaryQA, otherQA, context);
    if (local) results[q.id] = local;
  }
  return { results, context };
}

async function learnPairs(message) {
  const data = await getData();
  const maxLen = data.settings.maxLearnLength ?? 180;
  const learnedQA = [...data.learnedQA];
  const context = resolveContext(message, data);
  const fromWeb = message.source === "web";
  let saved = 0;

  for (const pair of message.pairs || []) {
    const label = String(pair.question || "").trim();
    const normQ = normalizeText(label);
    if (!normQ || isEssayQuestion(normQ)) continue;

    const answer = Array.isArray(pair.answer)
      ? pair.answer.map(a => String(a).trim()).filter(Boolean)
      : String(pair.answer ?? "").trim();
    const ansStr = Array.isArray(answer) ? answer.join(", ") : answer;
    if (!ansStr || ansStr.length > maxLen) continue;

    const existing = learnedQA.find(item => item.context === context && normalizeText(item.question) === normQ);
    if (existing) {
      // Other websites never overwrite an answer learned on Google Forms.
      if (fromWeb && existing.source !== "web") continue;
      if (JSON.stringify(existing.answer) !== JSON.stringify(answer)) {
        existing.answer = answer;
        existing.updatedAt = Date.now();
        saved++;
      }
    } else {
      learnedQA.unshift({
        id: `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        question: label,
        answer,
        context,
        type: pair.type || "text",
        ...(fromWeb ? { source: "web" } : {}),
        updatedAt: Date.now()
      });
      saved++;
    }
  }

  if (saved > 0) {
    await chrome.storage.local.set({ learnedQA: learnedQA.slice(0, MAX_LEARNED) });
  }
  return { saved };
}

// Serialise learn writes so two quick Next/Learn clicks can't overwrite each other.
let learnQueue = Promise.resolve();
function handleLearn(message) {
  const run = learnQueue.then(() => learnPairs(message));
  learnQueue = run.catch(() => {});
  return run;
}

async function handleGetConfig() {
  const data = await getData();
  return {
    settings: data.settings,
    collegeName: data.profiles?.college?.college_name || "",
    files: data.files // names/sizes only, not contents
  };
}

// ---------- Resume / CV uploads ----------
// The form page queues a "pending upload" for its tab, then opens Google's upload dialog.
// picker.js inside that dialog claims the job (only once) and inserts the saved file.

const PENDING_TTL_MS = 60000;
let pendingLock = Promise.resolve();
function withPendingLock(fn) {
  const run = pendingLock.then(fn);
  pendingLock = run.catch(() => {});
  return run;
}

function handleSetPendingUpload(message, sender) {
  const tabId = sender.tab?.id;
  if (tabId == null || !["resume", "cv"].includes(message.slot)) return { ok: false };
  return withPendingLock(async () => {
    await chrome.storage.session.set({ pendingUpload: { slot: message.slot, tabId, at: Date.now() } });
    // Wake up any upload dialog already loaded in this tab (sent to all frames).
    chrome.tabs.sendMessage(tabId, { type: "PENDING_UPLOAD_READY" }).catch(() => {});
    return { ok: true };
  });
}

function handleClaimPendingUpload(message, sender) {
  return withPendingLock(async () => {
    const { pendingUpload } = await chrome.storage.session.get("pendingUpload");
    const valid =
      pendingUpload && pendingUpload.tabId === sender.tab?.id && Date.now() - pendingUpload.at < PENDING_TTL_MS;
    if (!valid) return { slot: null };
    await chrome.storage.session.remove("pendingUpload");
    return { slot: pendingUpload.slot };
  });
}

function handleClearPendingUpload() {
  return withPendingLock(async () => {
    await chrome.storage.session.remove("pendingUpload");
    return { ok: true };
  });
}

// Relay the dialog's result to the form page (top frame of the same tab).
async function handleUploadResult(message, sender) {
  const tabId = sender.tab?.id;
  if (tabId != null) {
    await chrome.tabs
      .sendMessage(tabId, { type: "UPLOAD_RESULT", ok: Boolean(message.ok), error: message.error || "", fileName: message.fileName || "" }, { frameId: 0 })
      .catch(() => {});
  }
  return { ok: true };
}

const HANDLERS = {
  MATCH_QUESTIONS: handleMatch,
  LEARN_QA: handleLearn,
  GET_CONFIG: handleGetConfig,
  SET_PENDING_UPLOAD: handleSetPendingUpload,
  CLAIM_PENDING_UPLOAD: handleClaimPendingUpload,
  CLEAR_PENDING_UPLOAD: handleClearPendingUpload,
  UPLOAD_RESULT: handleUploadResult
};

chrome.runtime.onInstalled.addListener(async () => {
  // Fill in any defaults that are missing (also covers upgrades) without touching user data.
  const existing = await chrome.storage.local.get(["settings", "profiles", "learnedQA"]);
  // Wipe any API key saved by older versions that used Gemini.
  await chrome.storage.local.remove(["apiKey", "model"]);
  await chrome.storage.local.set({
    settings: { ...DEFAULT_DATA.settings, ...(existing.settings || {}) },
    profiles: existing.profiles || DEFAULT_DATA.profiles,
    learnedQA: Array.isArray(existing.learnedQA) ? existing.learnedQA : []
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const handler = HANDLERS[message?.type];
  if (!handler) return false;
  Promise.resolve()
    .then(() => handler(message, sender))
    .then(sendResponse, err => {
      console.error(`FormPilot ${message.type} failed:`, err);
      sendResponse({ error: err?.message || String(err) });
    });
  return true; // keep the channel open for the async response
});
