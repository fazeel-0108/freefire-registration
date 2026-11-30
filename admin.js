/* ==================================================================
   QQGPT organiser dashboard
   ------------------------------------------------------------------
   Talks to the Apps Script backend on POST <URL>?action=admin.
   Signing in posts an organiser ID and a PIN; the server verifies the
   PIN against a salted PBKDF2 verifier and answers with a session
   token. Every later request carries that token, and the server checks
   it and the caller's role before reading anything.

   Nothing here is trusted by the server: record ids are hashes,
   statuses and note text are validated again on the other side, and
   the account actions are refused with FORBIDDEN for an Organizer no
   matter what this page chooses to render.
   ================================================================== */

/* Must stay identical to APPS_SCRIPT_URL in script.js — both files point at
   the same Web App deployment. */
const APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbw_-E7L9mE7xGk_Fypf6tnTvAbG4wZu9idrycpawkakihtgKndDMknDLdZnt333T3y-/exec";

/* Apps Script answers a cold request in 20-30 seconds. A shorter timeout used
   to report "took too long" for a save that had actually gone through, which
   invited the organiser to press the button a second time. */
const REQUEST_TIMEOUT_MS = 45000;
const AUTO_REFRESH_MS = 30000;
const PAGE_SIZE = 25;
const STATUSES = ["PENDING", "APPROVED", "REJECTED", "WAITLISTED"];

/* The server hands back a session token at sign-in. It is the only credential
   this page holds: this tab keeps it in sessionStorage, and "keep me signed in"
   additionally lets it survive a reload in localStorage. No PIN is ever stored,
   and no key ships in this file. */
const KEY_SESSION = "qqsgp_org_session";
const KEY_PERSIST = "qqsgp_org_session_remembered";
const KEY_LEGACY = "qqsgp_admin_key";
const KEY_LEGACY_PERSIST = "qqsgp_admin_key_remembered";
const KEY_ACTOR = "qqsgp_org_actor";

/* Mirrors ORG_PERMISSIONS.SUPER on the server. Only used to decide which panel
   to show; the server enforces the real thing. */
/* Must match ORG_PERMISSIONS.SUPER in apps-script.js. Payment and settings
   permissions were missing here, so the break-glass key could see a payment
   row but the browser refused to let it mark cash received — even though the
   server would have allowed the same Super Admin. */
const SUPER_PERMISSIONS = [
  "records.view", "records.update", "records.export",
  "pay.view", "pay.update",
  "wa.view", "wa.send",
  "accounts.manage", "sessions.manage", "audit.view"
];

/* ------------------------------ elements ------------------------------ */

const el = (id) => document.getElementById(id);

const gate = el("gate");
const gateForm = el("gateForm");
const gateId = el("gateId");
const gatePin = el("gatePin");
const gateKey = el("gateKey");
const gateRemember = el("gateRemember");
const gateSubmit = el("gateSubmit");
const gateKeySubmit = el("gateKeySubmit");
const gateError = el("gateError");

const shell = el("shell");
const refreshState = el("refreshState");
const refreshBtn = el("refreshBtn");
const exportBtn = el("exportBtn");
const signOutBtn = el("signOutBtn");

const stats = {
  teams: el("statTeams"),
  teamsNote: el("statTeamsNote"),
  players: el("statPlayers"),
  PENDING: el("statPending"),
  APPROVED: el("statApproved"),
  WAITLISTED: el("statWaitlisted"),
  REJECTED: el("statRejected"),
  onlineAwaiting: el("statOnlineAwaiting"),
  cashPending: el("statCashPending"),
  paid: el("statPaid"),
  paidNote: el("statPaidNote")
};

const regSummary = el("regSummary");
const searchInput = el("searchInput");
const departmentFilter = el("departmentFilter");
const paymentFilter = el("paymentFilter");
const methodFilter = el("methodFilter");
const statusChips = Array.from(document.querySelectorAll(".chip[data-status]"));
const regRows = el("regRows");
const stateBox = el("stateBox");
const stateTitle = el("stateTitle");
const stateCopy = el("stateCopy");
const pageInfo = el("pageInfo");
const prevBtn = el("prevBtn");
const nextBtn = el("nextBtn");

const drawer = el("drawer");
const drawerBackdrop = el("drawerBackdrop");
const drawerMeta = el("drawerMeta");
const drawerTitle = el("drawerTitle");
const drawerDepartment = el("drawerDepartment");
const drawerStatus = el("drawerStatus");
const drawerId = el("drawerId");
const drawerRoster = el("drawerRoster");
const drawerClose = el("drawerClose");
const noteInput = el("noteInput");
const noteCount = el("noteCount");
const noteSave = el("noteSave");
const copyMessageBtn = el("copyMessageBtn");
const openWaLink = el("openWaLink");
const drawerContactHint = el("drawerContactHint");
const statusButtons = Array.from(drawer.querySelectorAll("[data-set-status]"));

// Payment controls in the drawer.
const drawerFee = el("drawerFee");
const drawerMethod = el("drawerMethod");
const drawerPayStatus = el("drawerPayStatus");
const drawerUtr = el("drawerUtr");
const drawerUtrLine = el("drawerUtrLine");
const drawerPayUpdated = el("drawerPayUpdated");
const drawerPayUpdatedLine = el("drawerPayUpdatedLine");
const payNoteInput = el("payNoteInput");
const payStatusButtons = Array.from(drawer.querySelectorAll("[data-pay-status]"));
const drawerVerified = el("drawerVerified");
const drawerVerifiedLine = el("drawerVerifiedLine");
const drawerPaymentId = el("drawerPaymentId");
const drawerPaymentIdLine = el("drawerPaymentIdLine");

// The live entry fee, written to the sheet and read back from it.
const feeInput = el("feeInput");
const feeSave = el("feeSave");
const settingsState = el("settingsState");
const reviewRows = el("reviewRows");
const reviewState = el("reviewState");
const reviewEmpty = el("reviewEmpty");
const reviewRefresh = el("reviewRefresh");

const confirmBackdrop = el("confirmBackdrop");
const confirmTitle = el("confirmTitle");
const confirmCopy = el("confirmCopy");
const confirmCancel = el("confirmCancel");
const confirmOk = el("confirmOk");

/* Who receives the approval message, shown only when the leader has no usable
   number and another player does. */
const waPickBackdrop = el("waPickBackdrop");
const waPickTitle = el("waPickTitle");
const waPickCopy = el("waPickCopy");
const waPickList = el("waPickList");
const waPickOk = el("waPickOk");
const waPickCancel = el("waPickCancel");

const toasts = el("toasts");

const whoName = el("whoName");
const whoRole = el("whoRole");
const sessionBtn = el("sessionBtn");
const orgPanel = el("organisers");
const orgSummary = el("orgSummary");
const orgRows = el("orgRows");
const orgSessions = el("orgSessions");
const orgAudit = el("orgAudit");
const orgRefresh = el("orgRefresh");
const orgCreateForm = el("orgCreateForm");
const orgNewId = el("orgNewId");
const orgNewName = el("orgNewName");
const orgNewRole = el("orgNewRole");
const orgNewPin = el("orgNewPin");
const orgCreateBtn = el("orgCreateBtn");
const orgSelfForm = el("orgSelfForm");
const orgCurrentPin = el("orgCurrentPin");
const orgNewSelfPin = el("orgNewSelfPin");
const orgSelfBtn = el("orgSelfBtn");

/* -------------------------------- state ------------------------------- */

const state = {
  /* "session" once signed in with an id and PIN; "key" only for the recovery
     credential. The server decides everything else. */
  mode: "",
  /* One approval at a time: a double tap must not save twice or open two tabs. */
  approving: false,
  /* The last WhatsApp link this page prepared, so a blocked tab can be
     recovered from the drawer instead of approving again. */
  pendingWa: null,
  session: "",
  key: "",
  actor: null,
  permissions: [],
  accounts: [],
  records: [],
  counts: {
    total: 0, players: 0, PENDING: 0, APPROVED: 0, REJECTED: 0, WAITLISTED: 0,
    onlineAwaiting: 0, cashPending: 0, paid: 0, needsReview: 0, notSelected: 0,
    paidTeams: 0, amountCollected: 0, amountOutstanding: 0, selfReported: 0, fee: 100
  },
  departments: [],
  page: 1,
  pageSize: PAGE_SIZE,
  total: 0,
  status: "ALL",
  department: "",
  payment: "",
  method: "",
  query: "",
  openId: null,
  lastFocus: null,
  busy: false,
  autoTimer: null,
  searchTimer: null
};

/* ------------------------------- helpers ------------------------------ */

function readStorage(name) {
  try {
    return sessionStorage.getItem(name) || localStorage.getItem(name + "_remembered") || "";
  } catch (ignored) {
    return "";
  }
}

function writeStorage(name, value, remember) {
  try {
    sessionStorage.setItem(name, value);
  } catch (ignored) {}
  try {
    if (remember) localStorage.setItem(name + "_remembered", value);
    else localStorage.removeItem(name + "_remembered");
  } catch (ignored) {}
}

function clearStorage(name) {
  try {
    sessionStorage.removeItem(name);
    localStorage.removeItem(name + "_remembered");
  } catch (ignored) {}
}

function loadStoredActor() {
  try {
    const raw = localStorage.getItem(KEY_ACTOR) || sessionStorage.getItem(KEY_ACTOR);
    return raw ? JSON.parse(raw) : null;
  } catch (ignored) {
    return null;
  }
}

function storeActor(actor, remember) {
  const raw = JSON.stringify(actor);
  try {
    if (remember) localStorage.setItem(KEY_ACTOR, raw);
    else sessionStorage.setItem(KEY_ACTOR, raw);
  } catch (ignored) {}
}

function forgetEverything() {
  clearStorage(KEY_SESSION);
  clearStorage(KEY_LEGACY);
  try {
    sessionStorage.removeItem(KEY_ACTOR);
    localStorage.removeItem(KEY_ACTOR);
  } catch (ignored) {}
  state.mode = "";
  state.session = "";
  state.key = "";
  state.actor = null;
  state.permissions = [];
}

function can(permission) {
  return state.permissions.indexOf(permission) !== -1;
}

/** A short description of the browser, so a session row is recognisable. */
function deviceLabel() {
  const ua = navigator.userAgent || "";
  const platform = /Android/i.test(ua) ? "Android"
    : /iPhone|iPad|iPod/i.test(ua) ? "iOS"
    : /Windows/i.test(ua) ? "Windows"
    : /Mac OS X/i.test(ua) ? "Mac"
    : /Linux/i.test(ua) ? "Linux" : "Device";
  const browser = /Edg\//.test(ua) ? "Edge"
    : /OPR\//.test(ua) ? "Opera"
    : /Chrome\//.test(ua) ? "Chrome"
    : /Firefox\//.test(ua) ? "Firefox"
    : /Safari\//.test(ua) ? "Safari" : "browser";
  return browser + " on " + platform;
}

function toast(message, kind) {
  const node = document.createElement("div");
  node.className = "toast" + (kind ? " is-" + kind : "");
  node.textContent = message;
  toasts.appendChild(node);
  setTimeout(() => node.remove(), kind === "error" ? 7000 : 4500);
}

function setRefreshState(mode, label) {
  refreshState.className = "live-pill" + (mode === "live" ? "" : " is-" + mode);
  refreshState.innerHTML = "<i></i>" + (label || "Live");
}

/* POSTs one admin action. Network and HTTP problems come back as
   { ok:false, code } so callers only ever branch on the result object. */
async function api(action, extra) {
  if (APPS_SCRIPT_URL.includes("PASTE_YOUR")) {
    return { ok: false, code: "CONFIG", error: "The dashboard is not connected to the Apps Script URL yet." };
  }

  /* The server accepts a session token or, for the recovery path only, the
     dashboard key. Whatever is sent, the server re-checks it and re-checks the
     role before touching a row. */
  const credential = state.mode === "key" ? { key: state.key } : { session: state.session };
  const body = Object.assign({ action: action }, credential, extra || {});
  const url = APPS_SCRIPT_URL + (APPS_SCRIPT_URL.includes("?") ? "&" : "?") + "action=admin";
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);

  try {
    /* text/plain keeps this a CORS-simple request, which is what Apps Script
       answers. Combined with a credential that travels in the body rather than
       in a cookie, a page on another origin cannot ride along on a signed-in
       session: it can neither read the token nor replay it. */
    const response = await fetch(url, {
      method: "POST",
      mode: "cors",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify(body),
      signal: controller.signal,
      redirect: "follow"
    });

    if (!response.ok) {
      return { ok: false, code: "HTTP", error: "The server answered " + response.status + ". Try again." };
    }

    const text = await response.text();
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch (ignored) {
      return { ok: false, code: "PARSE", error: "The server sent a response the dashboard could not read. Check that the Web App is deployed with access set to anyone." };
    }

    if (!parsed || typeof parsed !== "object") {
      return { ok: false, code: "PARSE", error: "The server sent an empty response." };
    }

    return parsed.ok
      ? parsed
      : { ok: false, code: parsed.code || "ERROR", error: parsed.error || "The request was refused." };

  } catch (error) {
    const aborted = error && error.name === "AbortError";
    return {
      ok: false,
      code: aborted ? "TIMEOUT" : "NETWORK",
      error: aborted ? "The server took too long to answer. Try again." : "Could not reach the server. Check your connection and try again."
    };
  } finally {
    clearTimeout(timer);
  }
}

function escapeHtml(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/* ------------------- WhatsApp number + click-to-chat ------------------- */

/**
 * An Indian mobile number in the only shape WhatsApp accepts: country code 91
 * followed by a 10-digit number that starts 6-9.
 *
 * Returns "" for anything else. A missing digit or a stray prefix is never
 * guessed at: the approval flow would otherwise open a conversation with a
 * stranger, which is worse than telling the organiser the number is wrong.
 */
function waNumber(value) {
  const digits = String(value === undefined || value === null ? "" : value).replace(/\D/g, "");
  if (/^[6-9]\d{9}$/.test(digits)) return "91" + digits;
  if (/^0[6-9]\d{9}$/.test(digits)) return "91" + digits.slice(1);
  if (/^91[6-9]\d{9}$/.test(digits)) return digits;
  // Anything else is refused rather than "repaired": a guessed digit sends a
  // stranger a message about a tournament they never entered. These are Indian
  // numbers only, which is what the registration form collects.
  return "";
}

function waUrl(number, message) {
  const to = waNumber(number);
  if (!to) return "";
  return "https://wa.me/" + to + (message ? "?text=" + encodeURIComponent(message) : "");
}

/* Kept for the roster links, which only need the number. */
function whatsappLink(number, message) {
  return waUrl(number, message);
}

/**
 * The roster as possible recipients, in sheet order. Index 0 is the team
 * leader: that is the first player column, the one the registration form
 * treats as the contact. Nothing here invents a number.
 */
function waRecipients(record) {
  return (record.players || []).map((player, index) => ({
    name: player.name || "Player " + (index + 1),
    label: index === 0 ? "Team leader" : "Player " + (index + 1),
    raw: player.whatsapp || "",
    number: waNumber(player.whatsapp)
  }));
}

/**
 * One honest line about money. A team that has not paid is never told that it
 * has, and a team that has paid is not nagged. Run after the approval has been
 * saved, using the server's copy of the record.
 */
function paymentStatusLine(payment) {
  const pay = payment || {};
  const status = String(pay.status || "NOT SELECTED").toUpperCase();
  // The fee comes from the row, never from a number typed into this file: a
  // team that registered before a price change must be told its own fee.
  const fee = pay.entryFee ? formatMoney(pay.entryFee) : "the entry fee";
  if (status === "PAID") return "💰 Payment status: Paid — thank you!";
  if (status === "PENDING VERIFICATION") {
    return "💰 Payment status: Pending verification — your " + fee + " payment is being checked.";
  }
  if (status === "NEEDS REVIEW") {
    return "💰 Payment status: Needs review — an organiser will contact you about the " + fee + " entry fee.";
  }
  if (status === "REJECTED") {
    return "💰 Payment status: Rejected — please contact the organisers about the " + fee + " entry fee.";
  }
  if (status === "PENDING") {
    return "💰 Payment status: Pending — the " + fee + " team entry fee is still due.";
  }
  return "💰 Payment status: Not selected — please choose Online (UPI QR) or Cash for the " + fee + " team entry fee.";
}

/**
 * The approval message. Every value comes from the saved registration, so what
 * the team receives can never disagree with the sheet.
 */
function approvalMessage(record, recipientName) {
  const team = record.teamName || "your team";
  const leader = recipientName || ((record.players || [])[0] || {}).name || "team";

  return [
    "Hello " + leader + "!",
    "",
    "Congratulations! 🎉 Your team *" + team + "* has been APPROVED for the QQGPT Free Fire Tournament!",
    "",
    "🏆 Team: " + team,
    "🏫 Department: " + (record.department || "Not recorded"),
    "🆔 Registration ID: " + record.id,
    "",
    paymentStatusLine(record.payment),
    "",
    "Please stay tuned for the official match schedule and further tournament updates.",
    "",
    "Best of luck, team! 🔥",
    "",
    "— QQGPT Free Fire Tournament Organizing Team"
  ].join("\n");
}

/**
 * Where a rejected team is told to ask questions. This is the same WhatsApp
 * number the public pages publish (index.html and rules.html, "Organizer
 * contact"), copied here because a message that says "contact the organisers"
 * without saying how is not an answer. Change all three together.
 */
const ORGANISER_CONTACT_WA = "917075593104";

/**
 * The rejection message. Polite, honest about what happened, and it points at a
 * contact that actually exists on the public site. It never claims a refund, a
 * reason or a next round that nobody decided, and it is prepared for the
 * organiser to send — nothing here sends anything.
 */
function rejectionMessage(record, recipientName) {
  const team = record.teamName || "your team";
  const leader = recipientName || ((record.players || [])[0] || {}).name || "team";

  return [
    "Hello " + leader + ",",
    "",
    "Thank you for registering *" + team + "* for the QQGPT Free Fire Tournament.",
    "After reviewing the entries, we are sorry to say that we cannot offer your team a slot this time.",
    "",
    "🏆 Team: " + team,
    "🏫 Department: " + (record.department || "Not recorded"),
    "🆔 Registration ID: " + record.id,
    "",
    paymentStatusLine(record.payment),
    "",
    "If you have a question about this decision, please message the organising team on WhatsApp:",
    "https://wa.me/" + ORGANISER_CONTACT_WA,
    "",
    "We hope to see your squad at a future event.",
    "",
    "— QQGPT Free Fire Tournament Organizing Team"
  ].join("\n");
}

/* ------------------------------ sign in ------------------------------- */

function showGateError(message) {
  gateError.hidden = false;
  gateError.textContent = message;
}

function setGateBusy(busy) {
  gateSubmit.disabled = busy;
  gateKeySubmit.disabled = busy;
  gateSubmit.textContent = busy ? "Checking..." : "Sign in";
}

function organisIdSafe(value) {
  return String(value || "").trim().toLowerCase().replace(/[^a-z0-9._-]/g, "");
}

/* ORG_JS */
async function openDashboard(key, remember) {
  return signInWithKey(key, remember);
}

/** Shared tail of both sign-in paths: prove the credential, then open up. */
async function enterDashboard(remember) {
  const result = await api("list", { page: 1, pageSize: state.pageSize, status: "ALL" });
  setGateBusy(false);

  if (!result.ok) {
    forgetEverything();
    showGateError(result.code === "AUTH"
      ? "That credential was refused. Check your organiser ID and PIN."
      : result.error);
    gateId.focus();
    return false;
  }

  if (state.mode === "session") writeStorage(KEY_SESSION, state.session, remember);
  else writeStorage(KEY_LEGACY, state.key, remember);
  storeActor(state.actor, remember);

  gate.hidden = true;
  shell.hidden = false;
  applyIdentity();
  applyResult(result, { keepPage: false });
  startAutoRefresh();
  /* Signing in goes straight to applyResult, not through load(), so the hold
     queue has to be read here too: a payment that arrived while the page was
     closed must not look like "Nothing waiting" until the next refresh. */
  loadReview();
  loadTournament();
  loadRules();
  refreshBtn.focus();
  // The log and the account panel are separate reads, so a slow provider can
  // never hold up the registrations table.
  waLoadLog(true);
  if (can("accounts.manage")) orgRefresh_();
  return true;
}

async function signIn(organiserId, pin, remember) {
  state.mode = "session";
  state.session = "";
  state.key = "";
  setGateBusy(true);
  gateError.hidden = true;

  const result = await api("login", {
    organiserId: organisIdSafe(organiserId),
    pin: pin,
    device: deviceLabel(),
    remember: remember === true
  });

  if (!result.ok) {
    setGateBusy(false);
    state.mode = "";
    gatePin.value = "";
    showGateError(result.error);
    if (result.code === "LOCKED") gateId.focus();
    else gatePin.focus();
    return false;
  }

  state.session = result.session;
  state.actor = result.actor;
  state.permissions = result.permissions || [];

  const opened = await enterDashboard(remember);
  if (opened) {
    gatePin.value = "";
    gateId.value = result.actor.id;
    toast("Signed in as " + result.actor.name + " (" + result.actor.role + ").");
  }
  return opened;
}

async function signInWithKey(key, remember) {
  state.mode = "key";
  state.key = key;
  state.session = "";
  state.actor = { id: "dashboard-key", name: "Dashboard key", role: "SUPER" };
  /* The key is a Super Admin credential. The panel is shown for it, and the
     server still refuses anything the key is not entitled to. */
  state.permissions = SUPER_PERMISSIONS.slice(0);
  setGateBusy(true);
  gateError.hidden = true;
  const opened = await enterDashboard(remember);
  if (opened) toast("Signed in with the recovery key.");
  return opened;
}

/** Resumes a session this browser kept, and re-checks it with the server. */
async function resumeSession(session, remember) {
  state.mode = "session";
  state.session = session;
  state.actor = loadStoredActor();
  state.permissions = [];
  setGateBusy(true);

  const who = await api("session-info", {});
  if (!who.ok) {
    setGateBusy(false);
    forgetEverything();
    if (who.code === "SESSION" || who.code === "AUTH") showGateError(who.error);
    return false;
  }

  state.actor = who.actor;
  state.permissions = who.permissions || [];
  return enterDashboard(remember);
}

function applyIdentity() {
  const actor = state.actor || { name: "\u2014", role: "\u2014" };
  whoName.textContent = actor.name || actor.id || "\u2014";
  whoRole.textContent = actor.role || "\u2014";
  whoRole.className = "role-chip" + (actor.role === "SUPER" ? " is-super" : "");
  orgPanel.hidden = !can("accounts.manage");
}

gateForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const id = organisIdSafe(gateId.value);
  const pin = gatePin.value;

  if (!id) {
    showGateError("Enter your organiser ID.");
    gateId.focus();
    return;
  }
  if (pin.length < 6) {
    showGateError("Enter your personal PIN - at least 6 characters.");
    gatePin.focus();
    return;
  }

  signIn(id, pin, gateRemember.checked);
});

gateKeySubmit.addEventListener("click", () => {
  const key = gateKey.value.trim();
  if (key.length < 20) {
    showGateError("The key looks too short - keys from setupAdminKey() are 64 characters.");
    return;
  }
  openDashboard(key, gateRemember.checked);
});

sessionBtn.addEventListener("click", async () => {
  if (state.mode !== "session") {
    toast("Signed in with the recovery key. It stays valid until the admin_key property is deleted.");
    return;
  }

  const who = await api("session-info", {});
  if (!who.ok) {
    handleFailure(who, {});
    return;
  }

  toast("This device: " + deviceLabel() + ". Sessions end after 12 idle hours, or now if you sign out or a PIN is reset.");
});

signOutBtn.addEventListener("click", () => {
  /* Tell the server to end the session, then clear this browser whether or not
     that call got through: a local sign-out must not depend on the network. */
  const token = state.session;

  stopAutoRefresh();
  forgetEverything();
  state.records = [];
  orgPanel.hidden = true;
  closeDrawer();
  shell.hidden = true;
  gate.hidden = false;
  gatePin.value = "";
  gateKey.value = "";
  gateId.focus();
  toast("Signed out.");

  if (!token) return;

  fetch(APPS_SCRIPT_URL + (APPS_SCRIPT_URL.includes("?") ? "&" : "?") + "action=admin", {
    method: "POST",
    mode: "cors",
    headers: { "Content-Type": "text/plain;charset=utf-8" },
    body: JSON.stringify({ action: "logout", session: token }),
    keepalive: true
  }).catch(() => {});
});

/* ------------------------------- loading ------------------------------ */

function applyResult(result, options) {
  const opts = options || {};

  state.records = result.records || [];
  state.counts = result.counts || state.counts;
  state.departments = result.departments || state.departments;
  state.total = typeof result.total === "number" ? result.total : state.records.length;
  if (!opts.keepPage) state.page = result.page || state.page;
  state.pageSize = result.pageSize || state.pageSize;

  renderStats();
  renderDepartments();
  renderTable();

  setRefreshState("live", "Live · " + (result.generatedAt ? timeOf(result.generatedAt) : "now"));
  setHint("");
}

/* Rebuilding a table can briefly shorten the page, and the browser clamps the
   scroll position while it is short. Restoring only that clamp keeps a silent
   refresh from fighting a scroll the organiser started themselves. */
/* Re-rendering replaces table bodies, so for one frame the document can be
   shorter than the reader's scroll position. The browser clamps the scroll at
   that instant, which is what makes the page appear to jump. The position is
   re-asserted after the render and once more after the next paint, when the
   document has its full height again. */
function keepScrollDuring(render) {
  const before = window.scrollY;
  render();
  const restore = () => {
    if (window.scrollY !== before) window.scrollTo({ top: before, behavior: "instant" });
  };
  if (window.scrollY !== before) window.scrollTo({ top: before, behavior: "instant" });
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(restore);
}

function timeOf(iso) {
  const date = new Date(iso);
  if (isNaN(date.getTime())) return "now";
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

function setHint(message) {
  regSummary.textContent = message || (
    state.total === 0
      ? "No registrations match this view."
      : state.total + (state.total === 1 ? " registration" : " registrations") + " match this view."
  );
}

async function load(options) {
  const opts = options || {};
  if (state.busy) return;
  state.busy = true;

  if (!opts.silent) setRefreshState("busy", "Refreshing…");
  refreshBtn.disabled = true;

  const result = await api("list", {
    page: state.page,
    pageSize: state.pageSize,
    status: state.status,
    department: state.department,
    payment: state.payment,
    method: state.method,
    q: state.query
  });

  state.busy = false;
  refreshBtn.disabled = false;

  if (!result.ok) {
    handleFailure(result, opts);
    return;
  }

  if (opts.silent) {
    keepScrollDuring(() => applyResult(result, { keepPage: true }));
  } else {
    applyResult(result, { keepPage: true });
  }

  // The fee is sheet data, so it is read once per sign-in rather than on every
  // 20-second refresh. The review queue is refreshed with every list so a
  // payment that arrived while the page was open shows up.
  if (!settingsLoaded) {
    settingsLoaded = true;
    loadSettings();
  }
  loadReview();
  loadTournament({ silent: opts.silent });
  loadRules({ silent: true });

  /* Keep the open drawer in step with fresh data; close it if the record
     was changed by someone else and no longer exists in the list. */
  if (state.openId) {
    const still = state.records.filter((record) => record.id === state.openId)[0];
    if (still) fillDrawer(still);
    else closeDrawer();
  }
}

function handleFailure(result, opts) {
  /* A dead whitelist session, a revoked credential or a non-whitelisted role
     all send the organiser back to the gate with the server's own wording. */
  if (result.code === "AUTH" || result.code === "SESSION") {
    stopAutoRefresh();
    forgetEverything();
    orgPanel.hidden = true;
    shell.hidden = true;
    gate.hidden = false;
    showGateError(result.error || "Your session has ended. Sign in again.");
    gateId.focus();
    return;
  }

  if (result.code === "FORBIDDEN") {
    toast(result.error, "error");
    return;
  }

  setRefreshState("error", result.code === "TIMEOUT" ? "Timed out" : "Offline");

  if (state.records.length === 0) {
    showState("Could not load registrations", result.error);
  }
  if (!opts.silent) toast(result.error, "error");
}

/* ------------------------------- render ------------------------------- */

/* ------------------------------- money -------------------------------- */

function formatMoney(value) {
  const amount = Number(value);
  return "₹" + (isFinite(amount) ? amount.toLocaleString("en-IN") : "0");
}

/* Sheet-facing status strings, and the shorter words a phone screen can hold. */
const PAY_LABELS = {
  "NOT SELECTED": "Not chosen",
  "PENDING": "Cash pending",
  "PENDING VERIFICATION": "To verify",
  "PAID": "Paid",
  "NEEDS REVIEW": "Needs review",
  "REJECTED": "Rejected"
};

function payLabel(status) {
  return PAY_LABELS[status] || status || "Not chosen";
}

function renderStats() {
  const counts = state.counts;
  stats.teams.textContent = counts.total;
  stats.teamsNote.textContent = counts.total === 1 ? "Team submitted" : "Teams submitted";
  stats.players.textContent = counts.players;
  stats.PENDING.textContent = counts.PENDING || 0;
  stats.APPROVED.textContent = counts.APPROVED || 0;
  stats.WAITLISTED.textContent = counts.WAITLISTED || 0;
  stats.REJECTED.textContent = counts.REJECTED || 0;

  // Payment totals come from the same records, never from a second store.
  stats.onlineAwaiting.textContent = counts.onlineAwaiting || 0;
  stats.cashPending.textContent = counts.cashPending || 0;
  stats.paid.textContent = counts.paidTeams || 0;
  stats.paidNote.textContent = formatMoney(counts.amountCollected || 0) + " collected" +
    (counts.selfReported ? " · " + counts.selfReported + " self-declared online" : "");
}

function renderDepartments() {
  const current = departmentFilter.value;
  departmentFilter.innerHTML = '<option value="">All departments</option>' +
    state.departments.map((name) =>
      '<option value="' + escapeHtml(name) + '">' + escapeHtml(name) + "</option>").join("");
  departmentFilter.value = state.departments.indexOf(current) !== -1 ? current : "";
}

function showState(title, copy) {
  stateTitle.textContent = title;
  stateCopy.textContent = copy;
  stateBox.hidden = false;
}

function renderTable() {
  regRows.innerHTML = "";

  if (state.records.length === 0) {
    regRows.innerHTML = "";
    showState(
      state.total === 0 && !state.query && state.status === "ALL" &&
        !state.department && !state.payment && !state.method
        ? "No registrations yet"
        : "No teams in this view",
      state.total === 0
        ? "Teams will appear here the moment the first squad submits the form."
        : "Try clearing the search box, the department filter or the status filter."
    );
  } else {
    stateBox.hidden = true;

    const fragment = document.createDocumentFragment();
    state.records.forEach((record) => {
      const tr = document.createElement("tr");
      tr.tabIndex = 0;
      tr.dataset.id = record.id;
      tr.innerHTML =
        '<td class="cell-team">' + escapeHtml(record.teamName) +
          "<small>" + escapeHtml(leaderLabel(record)) + "</small></td>" +
        '<td class="cell-dept">' + escapeHtml(record.department || "—") + "</td>" +
        '<td class="cell-players">' + record.playerCount + " of 4</td>" +
        '<td class="cell-date">' + escapeHtml(record.timestampLabel || "—") + "</td>" +
        '<td class="cell-pay">' + paymentCell(record) + "</td>" +
        '<td><span class="badge" data-status="' + escapeHtml(record.status) + '">' + escapeHtml(record.status) + "</span></td>" +
        '<td class="row-open">Details</td>';
      fragment.appendChild(tr);
    });
    regRows.appendChild(fragment);
  }

  const first = state.total === 0 ? 0 : (state.page - 1) * state.pageSize + 1;
  const last = Math.min(state.page * state.pageSize, state.total);
  pageInfo.textContent = "Showing " + first + "–" + last + " of " + state.total;
  prevBtn.disabled = state.page <= 1;
  nextBtn.disabled = last >= state.total;
}

/** A payment chip plus the amount, so the row answers "how much" as well. */
function paymentCell(record) {
  const pay = record.payment || {};
  const status = pay.status || "NOT SELECTED";
  const method = pay.method ? pay.method.charAt(0) + pay.method.slice(1).toLowerCase() : "";

  return '<span class="pay-chip" data-pay="' + escapeHtml(status) + '">' +
    escapeHtml(payLabel(status)) + "</span>" +
    '<small class="pay-meta">' + escapeHtml(formatMoney(pay.entryFee)) +
    (method ? " · " + escapeHtml(method) : "") + "</small>";
}

function leaderLabel(record) {
  const leader = record.players && record.players[0] ? record.players[0].name : "";
  return leader ? "Leader: " + leader : "Leader not recorded";
}

/* ------------------------------- drawer ------------------------------- */

function findRecord(id) {
  return state.records.filter((record) => record.id === id)[0] || null;
}

function openDrawer(record) {
  state.openId = record.id;
  state.lastFocus = document.activeElement;
  fillDrawer(record);
  drawer.hidden = false;
  drawerBackdrop.hidden = false;
  drawerClose.focus();
}

function fillDrawer(record) {
  /* Which rules version this team accepted, and when. A row written before the
     rulebook existed says so instead of looking accepted. */
  const rulesLine = record.rulesVersion
    ? " · Rules v" + record.rulesVersion
    : " · Rules acceptance not recorded";
  drawerMeta.textContent = (record.timestampLabel || "Registration") + " · " +
    record.playerCount + " players" + rulesLine;
  drawerTitle.textContent = record.teamName || "Team";
  drawerDepartment.textContent = record.department || "Department not recorded";

  drawerStatus.textContent = record.status;
  drawerStatus.dataset.status = record.status;
  drawerId.textContent = record.id;

  drawerRoster.innerHTML = (record.players || []).map((player, index) => {
    const label = index === 0 ? "Leader" : "Player " + (index + 1);
    const link = whatsappLink(player.whatsapp);
    const contact = link
      ? '<a href="' + link + '" target="_blank" rel="noopener">+' + escapeHtml(player.whatsapp) + " (WhatsApp)</a>"
      : '<span class="no-phone">No number on file</span>';
    return '<li><span class="who"><span class="idx">' + (index + 1) + "</span>" +
      escapeHtml(player.name) + '</span><span class="role">' + label + "</span>" +
      contact + "</li>";
  }).join("") || '<li class="no-phone">No players recorded on this row.</li>';

  noteInput.value = record.note || "";
  noteCount.textContent = String(noteInput.value.length);

  statusButtons.forEach((button) => {
    const isCurrent = button.dataset.setStatus === record.status;
    button.disabled = isCurrent;
    button.setAttribute("aria-pressed", isCurrent ? "true" : "false");
    button.title = isCurrent ? "This is the current status" : "";
  });

  /* ---- payment ---- */
  const pay = record.payment || {};
  const payStatus = pay.status || "NOT SELECTED";

  drawerFee.textContent = pay.entryFee ? formatMoney(pay.entryFee) : "—";
  drawerMethod.textContent = pay.method
    ? pay.method.charAt(0) + pay.method.slice(1).toLowerCase()
    : "Not chosen";
  drawerPayStatus.textContent = payStatus;
  drawerPayStatus.dataset.pay = payStatus;
  drawerUtr.textContent = pay.utr || "—";
  drawerUtrLine.hidden = !pay.utr;

  // Evidence from the provider, shown only when there is some. A cash row has
  // none, and must not look as if it had been verified by anybody.
  drawerVerifiedLine.hidden = !pay.paymentId;
  drawerVerified.textContent = pay.paymentId
    ? (pay.provider || "Provider") + " · " + formatMoney(pay.paidAmount || pay.entryFee) +
      " " + (pay.paidCurrency || "INR") + (pay.verifiedAt ? " · " + pay.verifiedAt : "")
    : "—";
  drawerPaymentIdLine.hidden = !pay.paymentId;
  drawerPaymentId.textContent = pay.paymentId || "—";
  drawerPayUpdated.textContent = pay.updatedAt
    ? pay.updatedAt + (pay.updatedBy ? " · " + pay.updatedBy : "")
    : "—";
  drawerPayUpdatedLine.hidden = !pay.updatedAt;
  payNoteInput.value = pay.note || "";

  payStatusButtons.forEach((button) => {
    const same = button.dataset.payStatus === payStatus;
    button.disabled = same;
    button.setAttribute("aria-pressed", same ? "true" : "false");
    button.title = same ? "This is the current payment status" : "";
  });

  /* ---- contact / WhatsApp ---- */
  const recipients = waRecipients(record);
  const leader = recipients[0] || {};
  const usable = recipients.filter((who) => who.number);

  if (record.status === "APPROVED" && leader.number) {
    drawerContactHint.textContent = "Approved. Approve again is not possible — use Open WhatsApp to send the message to " +
      leader.name + " (+" + leader.number + ") if it was not sent.";
  } else if (record.status === "REJECTED" && leader.number) {
    drawerContactHint.textContent = "Rejected. Use Open WhatsApp to send " + leader.name + " (+" + leader.number +
      ") the rejection message, which points at the organisers' WhatsApp for questions.";
  } else if (!usable.length) {
    drawerContactHint.textContent = "No usable WhatsApp number is stored for this team. Approve still works, but no message can be opened.";
  } else if (leader.number) {
    drawerContactHint.textContent = "Approve saves the status, then opens WhatsApp with the message ready for " +
      leader.name + " (+" + leader.number + "). Press Send in WhatsApp.";
  } else {
    drawerContactHint.textContent = "The team leader has no usable WhatsApp number. Approving will ask which player should receive the message.";
  }

  copyMessageBtn.disabled = !usable.length;

  const pending = state.pendingWa;
  if (pending && pending.id === record.id && pending.url) {
    openWaLink.href = pending.url;
    openWaLink.textContent = "Open WhatsApp for " + pending.name;
    openWaLink.hidden = false;
  } else {
    openWaLink.hidden = true;
    openWaLink.removeAttribute("href");
  }
}

function closeDrawer() {
  if (drawer.hidden) return;
  state.openId = null;
  drawer.hidden = true;
  drawerBackdrop.hidden = true;
  if (state.lastFocus && state.lastFocus.focus) state.lastFocus.focus();
}

drawerClose.addEventListener("click", closeDrawer);
drawerBackdrop.addEventListener("click", closeDrawer);

noteInput.addEventListener("input", () => {
  noteCount.textContent = String(noteInput.value.length);
});

/* --------------------------- status changes --------------------------- */

function askConfirm(title, copy, confirmLabel, onConfirm) {
  confirmTitle.textContent = title;
  confirmCopy.textContent = copy;
  confirmOk.textContent = confirmLabel || "Confirm";
  confirmBackdrop.hidden = false;
  confirmOk.focus();

  const cleanup = () => {
    confirmBackdrop.hidden = true;
    confirmOk.removeEventListener("click", ok);
    confirmCancel.removeEventListener("click", cancel);
    document.removeEventListener("keydown", onKey);
  };
  const ok = () => { cleanup(); onConfirm(); };
  const cancel = () => { cleanup(); drawerClose.focus(); };
  const onKey = (event) => { if (event.key === "Escape") cancel(); };

  confirmOk.addEventListener("click", ok);
  confirmCancel.addEventListener("click", cancel);
  document.addEventListener("keydown", onKey);
}

function changeStatus(nextStatus) {
  const record = findRecord(state.openId);
  if (!record) return;
  if (STATUSES.indexOf(nextStatus) === -1) {
    toast("That is not a valid status.", "error");
    return;
  }
  if (record.status === nextStatus) return;

  /* Approving is its own flow: it saves first, then opens WhatsApp with the
     message already typed. Everything below is the old status switch. */
  if (nextStatus === "APPROVED") {
    approveTeam(record);
    return;
  }

  const apply = async () => {
    noteSave.disabled = true;
    statusButtons.forEach((button) => { button.disabled = true; });

    const result = await api("status", {
      id: record.id,
      status: nextStatus,
      expectedStatus: record.status
    });

    noteSave.disabled = false;

    if (!result.ok) {
      if (result.code === "STALE") {
        toast("Someone else changed this team. Reloading the list.", "error");
        await load({ silent: true });
        return;
      }
      fillDrawer(record);
      toast(result.error, "error");
      return;
    }

    /* Only trust the server's copy: whatever it wrote is what the row now says. */
    replaceRecord(result.record);
    if (result.counts) state.counts = result.counts;
    renderStats();
    /* A rejection gets a message of its own, prepared before the drawer is
       painted so its "Open WhatsApp" link is already there if a popup was
       blocked. Nothing is sent from here — the organiser presses Send. */
    if (result.record.status === "REJECTED") offerRejection(result.record);
    fillDrawer(result.record);
    renderRowsOnly();
    if (result.record.status !== "REJECTED") {
      toast(record.teamName + " is now " + result.record.status + ".", "ok");
    }
    // The status change may have produced a WhatsApp message (or a skipped
    // row when there was no consent); refresh the log to show the real result.
    waLoadLog(true);
  };

  if (nextStatus === "REJECTED") {
    askConfirm(
      "Reject " + record.teamName + "?",
      "The team is kept in the sheet with a REJECTED status. This does not delete the record, and you can change the status again later.",
      "Reject team",
      apply
    );
    return;
  }

  apply();
}

/**
 * Prepares the rejection message once the rejection is saved. It is never sent
 * from here: wa.me opens WhatsApp with the text ready and the organiser presses
 * Send. A missing or unusable number is said plainly — the rejection itself
 * still stands, and no message is claimed to have gone anywhere.
 */
function offerRejection(record) {
  const recipient = waRecipients(record).filter((who) => who.number)[0] || null;

  if (!recipient) {
    state.pendingWa = null;
    toast(record.teamName + " rejected. No usable WhatsApp number is stored, so no message could be prepared — reach the team another way.", "error");
    return;
  }

  const url = waUrl(recipient.raw, rejectionMessage(record, recipient.name));
  state.pendingWa = { id: record.id, url: url, name: recipient.name };

  let tab = null;
  try {
    tab = window.open(url, "_blank");
  } catch (ignored) {
    tab = null;
  }

  if (tab && tab !== window) {
    toast(record.teamName + " rejected. WhatsApp is open with the message — press Send.", "ok");
  } else {
    toast(record.teamName + " rejected. The browser blocked the new tab — tap “Open WhatsApp for " +
      recipient.name + "” in Contact.", "error");
  }
}

/* -------------------- approve → save → WhatsApp -------------------- */

/**
 * Approve is one action, not two: the status is saved first, and only a saved
 * approval opens WhatsApp. The message and the recipient both come from the
 * record the server returns, so the team is never told something the sheet does
 * not say.
 *
 * The tab is reserved while the click is still live, because browsers drop that
 * permission as soon as we await the network. If the save fails the tab is
 * closed again — nothing is ever opened on a failed write.
 */
async function approveAndOpenWhatsApp(record, recipient) {
  if (state.approving) return;
  if (record.status === "APPROVED") {
    toast(record.teamName + " is already approved. Nothing was saved again.", "ok");
    return;
  }

  state.approving = true;
  const wantsMessage = !!recipient;
  let tab = null;

  if (wantsMessage) {
    try {
      tab = window.open("", "_blank");
    } catch (ignored) {
      tab = null;
    }

    /* A browser that blocks popups may hand back this very window, or a handle
       whose document is this page. Painting "Opening WhatsApp" onto the
       dashboard would wipe the organiser's screen, so any doubt at all drops
       the handle and leaves the Open WhatsApp button to do the job. */
    if (!tab || tab === window) {
      tab = null;
    } else {
      let doc = null;
      try {
        doc = tab.document;
      } catch (ignored) {
        doc = null;
      }
      if (doc === document) {
        tab = null;
      } else if (doc) {
        /* Cosmetic only: the navigation below is what matters. */
        try {
          doc.title = "Opening WhatsApp…";
          doc.body.textContent = "Saving the approval, then opening WhatsApp…";
        } catch (ignored) { /* an unwritable blank tab is still navigable */ }
      }
    }
  }

  statusButtons.forEach((button) => { button.disabled = true; });
  noteSave.disabled = true;

  const result = await api("status", {
    id: record.id,
    status: "APPROVED",
    expectedStatus: record.status
  });

  noteSave.disabled = false;
  state.approving = false;

  if (!result.ok) {
    if (tab) { try { tab.close(); } catch (ignored) {} }
    if (result.code === "STALE") {
      toast("This team was changed somewhere else. Reload and approve it again.", "error");
      await load({ silent: true });
      return;
    }
    if (result.code === "NETWORK" || result.code === "TIMEOUT" || result.code === "HTTP") {
      /* The write may or may not have landed. Say so, and reload to find out. */
      toast(result.error + " The approval was NOT confirmed — check the team again before messaging.", "error");
      await load({ silent: true });
      fillDrawer(result.record || record);
      return;
    }
    fillDrawer(record);
    toast(result.error + " The team is still " + record.status + ".", "error");
    return;
  }

  /* Only the server's copy counts from here on. */
  const saved = result.record;
  replaceRecord(saved);
  if (result.counts) state.counts = result.counts;
  renderStats();
  renderRowsOnly();

  const url = wantsMessage ? waUrl(recipient.raw, approvalMessage(saved, recipient.name)) : "";
  state.pendingWa = url ? { id: saved.id, url: url, name: recipient.name } : null;
  fillDrawer(saved);

  if (!wantsMessage) {
    toast(saved.teamName + " approved. No usable WhatsApp number, so no message was opened.", "error");
    waLoadLog(true);
    return;
  }

  if (tab && !tab.closed) {
    try {
      tab.location.replace(url);
    } catch (ignored) {
      tab = null;
    }
  }

  if (tab && !tab.closed) {
    toast(saved.teamName + " approved. WhatsApp is open with the message — press Send.", "ok");
  } else {
    toast("Approved and saved. The browser blocked the new tab — tap “Open WhatsApp for " + recipient.name + "” in Contact.", "error");
  }

  waLoadLog(true);
}

/** Choose a recipient when the leader's number is missing or wrong. */
function pickRecipient(record, options) {
  const leader = waRecipients(record)[0] || {};

  waPickTitle.textContent = "Who gets the approval message?";
  waPickCopy.textContent = (leader.name ? leader.name : "The team leader") +
    " has no usable WhatsApp number on this registration. Choose another player, or the approval can be saved without a message.";
  waPickList.innerHTML = options.map((who, index) =>
    '<label class="wa-pick">' +
      '<input type="radio" name="waPick" value="' + index + '"' + (index === 0 ? " checked" : "") + ">" +
      '<span><b>' + escapeHtml(who.name) + "</b>" +
      "<em>" + escapeHtml(who.label) + " · +" + escapeHtml(who.number) + "</em></span>" +
    "</label>"
  ).join("");
  waPickBackdrop.hidden = false;
  waPickOk.disabled = false;
  waPickOk.focus();

  const chosen = () => {
    const picked = waPickList.querySelector('input[name="waPick"]:checked');
    return options[Number(picked ? picked.value : 0)] || options[0];
  };

  const cleanup = () => {
    waPickBackdrop.hidden = true;
    waPickOk.removeEventListener("click", ok);
    waPickCancel.removeEventListener("click", cancel);
    document.removeEventListener("keydown", onKey);
  };
  const ok = () => { cleanup(); approveAndOpenWhatsApp(record, chosen()); };
  const cancel = () => { cleanup(); drawerClose.focus(); };
  const onKey = (event) => { if (event.key === "Escape") cancel(); };

  waPickOk.addEventListener("click", ok);
  waPickCancel.addEventListener("click", cancel);
  document.addEventListener("keydown", onKey);
}

/**
 * Approve always runs this. A usable leader number goes straight to WhatsApp;
 * an unusable one is a question, never a guess.
 */
function approveTeam(record) {
  if (state.approving) return;

  const recipients = waRecipients(record);
  const leader = recipients[0] || null;
  const usable = recipients.filter((who) => who.number);

  if (leader && leader.number) {
    approveAndOpenWhatsApp(record, leader);
    return;
  }

  if (usable.length) {
    pickRecipient(record, usable);
    return;
  }

  askConfirm(
    "Approve " + record.teamName + "?",
    "This registration has no usable WhatsApp number, so WhatsApp cannot be opened. The approval itself will still be saved.",
    "Approve without message",
    () => approveAndOpenWhatsApp(record, null)
  );
}

statusButtons.forEach((button) => {
  button.addEventListener("click", () => changeStatus(button.dataset.setStatus));
});

/* --------------------------- payment changes --------------------------- */

/**
 * Payment status is the organiser's call and is never inferred from a team's
 * typed reference. The server refuses a stale write, so two phones can look
 * at the same team without one silently overwriting the other.
 */
async function changePayment(nextStatus) {
  const record = findRecord(state.openId);
  if (!record) return;

  const pay = record.payment || {};
  const current = pay.status || "NOT SELECTED";
  if (current === nextStatus) return;

  if (!can("pay.update")) {
    toast("Your role cannot change payments.", "error");
    return;
  }

  const apply = async () => {
    payStatusButtons.forEach((button) => { button.disabled = true; });

    const result = await api("payment-status", {
      id: record.id,
      paymentStatus: nextStatus,
      expectedPayment: current,
      method: pay.method || "",
      note: payNoteInput.value.trim()
    });

    if (!result.ok) {
      if (result.code === "STALE") {
        toast("Someone else changed this payment. Reloading.", "error");
        await load({ silent: true });
        fillDrawer(findRecord(state.openId) || record);
        return;
      }
      fillDrawer(record);
      toast(result.error, "error");
      return;
    }

    replaceRecord(result.record);
    if (result.counts) state.counts = result.counts;
    renderStats();
    fillDrawer(result.record);
    renderRowsOnly();
    toast(record.teamName + " payment is now " + payLabel(result.record.payment.status) + ".", "ok");
  };

  if (nextStatus === "PAID") {
    const how = pay.method === "CASH" ? "in cash" : "in your UPI app";
    askConfirm(
      "Mark " + record.teamName + " as paid?",
      "Only do this after you have seen the money — " + formatMoney(pay.entryFee) +
        " " + how + ". The change is recorded against your organiser account.",
      "Mark paid",
      apply
    );
    return;
  }

  apply();
}

payStatusButtons.forEach((button) => {
  button.addEventListener("click", () => changePayment(button.dataset.payStatus));
});

/* Re-draws the table body while the drawer stays open. */
function renderRowsOnly() {
  const openId = state.openId;
  renderTable();
  if (openId) {
    const row = regRows.querySelector('tr[data-id="' + openId + '"]');
    if (row) row.classList.add("is-open");
  }
}

function replaceRecord(updated) {
  state.records = state.records.map((record) => (record.id === updated.id ? updated : record));
}

noteSave.addEventListener("click", async () => {
  const record = findRecord(state.openId);
  if (!record) return;

  noteSave.disabled = true;
  const result = await api("note", {
    id: record.id,
    note: noteInput.value,
    expectedStatus: record.status
  });
  noteSave.disabled = false;

  if (!result.ok) {
    if (result.code === "STALE") {
      toast("Someone else changed this team. Reloading the list.", "error");
      await load({ silent: true });
      return;
    }
    toast(result.error, "error");
    return;
  }

  replaceRecord(result.record);
  if (result.counts) state.counts = result.counts;
  renderStats();
  fillDrawer(result.record);
  toast("Note saved.", "ok");
});

/* ------------------------------ WhatsApp ------------------------------ */

copyMessageBtn.addEventListener("click", async () => {
  const record = findRecord(state.openId);
  if (!record) return;

  const usable = waRecipients(record).filter((who) => who.number);
  const leader = usable[0];
  if (!leader) {
    toast("This team has no usable WhatsApp number to message.", "error");
    return;
  }

  /* An approved or rejected team gets exactly the message that flow would
     open, so copying by hand and opening WhatsApp cannot say different
     things. Every other status keeps the neutral status note. */
  const message = record.status === "APPROVED"
    ? approvalMessage(record, leader.name)
    : record.status === "REJECTED"
    ? rejectionMessage(record, leader.name)
    : [
        "QQGPT Free Fire Championship — " + record.teamName,
        "",
        "Hi " + leader.name + ", this is the tournament organising team.",
        "Your squad (" + record.playerCount + " players) is currently " + record.status + ".",
        "",
        "Please make sure every player is ready at the reporting time and shares the same in-game names as registered."
      ].join("\n");

  try {
    await navigator.clipboard.writeText(message);
    toast("Message copied. Paste it into WhatsApp and send it yourself.", "ok");
  } catch (ignored) {
    toast("This browser blocked the clipboard. Use Open WhatsApp instead.", "error");
  }
});

/* ------------------------------ settings ----------------------------- */

/* Loaded once per sign-in: the fee lives in the sheet, so the dashboard reads
   it rather than assuming the number it was written with. */
let settingsLoaded = false;

async function loadSettings() {
  const result = await api("settings-get");

  if (!result.ok) {
    if (settingsState) settingsState.textContent = "The fee could not be read. " + (result.error || "");
    if (feeSave) feeSave.disabled = true;
    return;
  }

  if (feeInput) feeInput.value = String(result.fee);
  if (feeSave) feeSave.disabled = false;
  if (settingsState) {
    settingsState.textContent = "Live fee " + formatMoney(result.fee) + " · online payment " +
      (result.online
        ? "on (" + (result.provider || "provider") + ")" +
          (result.provider === "YOUPI"
            ? " · hosted checkout · needs verification level " + result.minVerification
            : "")
        : "not configured yet" +
          (Array.isArray(result.missing) && result.missing.length
            ? " — missing Script Properties: " + result.missing.join(", ")
            : ""));
  }
}

if (feeSave) {
  feeSave.addEventListener("click", async () => {
    const fee = Number(feeInput.value);
    if (!Number.isFinite(fee) || fee < 1 || fee > 10000 || Math.round(fee) !== fee) {
      toast("Enter a whole number between 1 and 10000.", "error");
      feeInput.focus();
      return;
    }

    feeSave.disabled = true;
    const result = await api("settings-set", { fee: Math.round(fee) });
    feeSave.disabled = false;

    if (!result.ok) {
      toast(result.error, "error");
      return;
    }

    feeInput.value = String(result.fee);
    toast("Entry fee saved as " + formatMoney(result.fee) + ". New registrations will be charged this.", "ok");
    loadSettings();
  });
}

/* ------------------------- payments to review ------------------------- */

const REVIEW_REASONS = {
  "NEEDS REVIEW": "Gateway could not verify strongly enough",
  "MISMATCH": "Amount or currency did not match the fee",
  "PAID - NO SLOT": "Paid, but the team could not be added"
};

function reviewRow(draft) {
  const amount = draft.paidAmount ? draft.paidAmount : draft.fee;
  return (
    "<tr data-token=\"" + escapeHtml(draft.token) + "\">" +
    "<td class=\"cell-team\">" + escapeHtml(draft.teamName) +
      "<small>" + escapeHtml(draft.department || "") + "</small></td>" +
    "<td>" + escapeHtml(formatMoney(amount)) + "</td>" +
    "<td>" + escapeHtml(draft.provider || "—") + "</td>" +
    "<td class=\"mono\">" + escapeHtml(draft.paymentId || draft.orderId || "—") + "</td>" +
    "<td>" + escapeHtml(REVIEW_REASONS[draft.status] || draft.status) +
      (draft.verification ? "<small>" + escapeHtml(draft.verification) + "</small>" : "") + "</td>" +
    "<td class=\"cell-actions\">" +
      "<button class=\"btn btn-primary btn-sm\" data-review=\"accept\" type=\"button\">Accept</button> " +
      "<button class=\"btn btn-ghost btn-sm\" data-review=\"reject\" type=\"button\">Reject</button>" +
    "</td></tr>"
  );
}

async function loadReview() {
  if (!reviewRows) return;

  const result = await api("drafts-list");
  if (!result.ok) {
    if (reviewState) reviewState.textContent = result.error || "The review queue could not be read.";
    return;
  }

  const drafts = result.drafts || [];
  reviewRows.innerHTML = drafts.map(reviewRow).join("");
  if (reviewEmpty) reviewEmpty.hidden = drafts.length > 0;
  if (reviewState) {
    reviewState.textContent = drafts.length
      ? drafts.length + (drafts.length === 1 ? " payment is" : " payments are") +
        " waiting for a human decision. Gateway: " + (result.provider || "—") +
        (result.provider === "YOUPI" ? " (needs verification level " + result.minVerification + ")" : "")
      : "Nothing waiting. Gateway: " + (result.provider || "—") +
        (result.provider === "YOUPI" ? " (needs verification level " + result.minVerification + ")" : "");
  }
}

if (reviewRefresh) {
  reviewRefresh.addEventListener("click", () => {
    reviewRefresh.disabled = true;
    loadReview().finally(() => { reviewRefresh.disabled = false; });
  });
}

if (reviewRows) {
  reviewRows.addEventListener("click", async (event) => {
    const button = event.target.closest("button[data-review]");
    if (!button) return;
    const row = button.closest("tr");
    const token = row ? row.getAttribute("data-token") : "";
    const decision = button.getAttribute("data-review");
    if (!token) return;

    const note = window.prompt(
      decision === "accept"
        ? "How did you check that this money arrived? (For example: \"seen in UPI app, UTR 1234\")"
        : "Why is this payment rejected?"
    );
    if (note === null) return;
    if (!note.trim()) {
      toast("A short note is required for the audit trail.", "error");
      return;
    }

    button.disabled = true;
    const result = await api("draft-resolve", { token: token, decision: decision, note: note.trim() });
    button.disabled = false;

    if (!result.ok) {
      toast(result.error || "That payment could not be resolved.", "error");
      return;
    }

    toast(
      decision === "accept"
        ? "Saved as Paid" + (result.registrationId ? " · " + result.registrationId : "") + "."
        : "Payment rejected; nothing was registered.",
      "ok"
    );
    loadReview();
    load({ silent: true });
  });
}

/* -------------------------------- CSV -------------------------------- */

exportBtn.addEventListener("click", async () => {
  exportBtn.disabled = true;
  const result = await api("export", {
    status: state.status,
    department: state.department,
    q: state.query
  });
  exportBtn.disabled = false;

  if (!result.ok) {
    toast(result.error, "error");
    return;
  }

  const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = result.filename || "qqsgp-registrations.csv";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(result.total + (result.total === 1 ? " record exported." : " records exported."), "ok");
});

/* ------------------------------- filters ----------------------------- */

regRows.addEventListener("click", (event) => {
  const row = event.target.closest("tr[data-id]");
  if (!row) return;
  const record = findRecord(row.dataset.id);
  if (record) openDrawer(record);
});

regRows.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" && event.key !== " ") return;
  const row = event.target.closest("tr[data-id]");
  if (!row) return;
  event.preventDefault();
  const record = findRecord(row.dataset.id);
  if (record) openDrawer(record);
});

searchInput.addEventListener("input", () => {
  clearTimeout(state.searchTimer);
  state.searchTimer = setTimeout(() => {
    state.query = searchInput.value.trim();
    state.page = 1;
    load();
  }, 320);
});

departmentFilter.addEventListener("change", () => {
  state.department = departmentFilter.value;
  state.page = 1;
  load();
});

paymentFilter.addEventListener("change", () => {
  state.payment = paymentFilter.value;
  state.page = 1;
  load();
});

methodFilter.addEventListener("change", () => {
  state.method = methodFilter.value;
  state.page = 1;
  load();
});

statusChips.forEach((chip) => {
  chip.addEventListener("click", () => {
    state.status = chip.dataset.status;
    state.page = 1;
    statusChips.forEach((other) => {
      const active = other === chip;
      other.classList.toggle("is-active", active);
      other.setAttribute("aria-pressed", active ? "true" : "false");
    });
    load();
  });
});

prevBtn.addEventListener("click", () => {
  if (state.page <= 1) return;
  state.page -= 1;
  load();
});

nextBtn.addEventListener("click", () => {
  const last = Math.min(state.page * state.pageSize, state.total);
  if (last >= state.total) return;
  state.page += 1;
  load();
});

refreshBtn.addEventListener("click", () => load());

document.addEventListener("keydown", (event) => {
  if (event.key === "Escape" && !drawer.hidden && confirmBackdrop.hidden) closeDrawer();
});

/* --------------------------- auto refresh ---------------------------- */

function startAutoRefresh() {
  stopAutoRefresh();
  state.autoTimer = setInterval(() => {
    if (document.hidden) return;
    if (document.activeElement === noteInput) return;
    load({ silent: true });
  }, AUTO_REFRESH_MS);
}

function stopAutoRefresh() {
  if (state.autoTimer) clearInterval(state.autoTimer);
  state.autoTimer = null;
}

document.addEventListener("visibilitychange", () => {
  if (!document.hidden && (state.session || state.key)) load({ silent: true });
});

/* ==================================================================
   ORGANISER ACCOUNTS  (Super Admin only)
   ------------------------------------------------------------------
   Every action here is a server call. The panel is hidden for an
   Organizer, but hiding it is only cosmetic: the server refuses the
   same calls with FORBIDDEN if an Organizer ever sends them.
   ================================================================== */

function orgRow(account) {
  const tone = account.enabled ? "is-good" : "is-bad";
  const stateLabel = account.enabled ? "Enabled" : "Disabled";
  const last = account.lastLogin ? timeOf(account.lastLogin) + " · " + escapeHtml(account.lastDevice || "") : "Never";

  return '<tr>' +
    '<td data-label="Organiser"><strong>' + escapeHtml(account.name) + '</strong>' +
      '<span class="row-sub">' + escapeHtml(account.id) + '</span></td>' +
    '<td data-label="Role"><span class="role-chip' +
      (account.role === "SUPER" ? ' is-super' : '') + '">' + escapeHtml(account.role) + '</span></td>' +
    '<td data-label="State"><span class="badge ' + tone + '">' + stateLabel + '</span></td>' +
    '<td data-label="Last sign-in">' + last + '</td>' +
    '<td data-label="Actions">' +
      '<button class="btn btn-mini" data-org-reset="' + escapeHtml(account.id) + '">Reset PIN</button> ' +
      '<button class="btn btn-mini" data-org-toggle="' + escapeHtml(account.id) + '">' +
        (account.enabled ? "Disable" : "Enable") + '</button> ' +
      '<button class="btn btn-mini" data-org-role="' + escapeHtml(account.id) + '">' +
        (account.role === "SUPER" ? "Make Organizer" : "Make Super Admin") + '</button> ' +
      '<button class="btn btn-mini" data-org-revoke="' + escapeHtml(account.id) + '">Sign out</button>' +
    '</td></tr>';
}

function orgSessionRow(session) {
  return '<tr>' +
    '<td data-label="Organiser">' + escapeHtml(session.name) + '</td>' +
    '<td data-label="Device">' + escapeHtml(session.device) + '</td>' +
    '<td data-label="Last seen">' + timeOf(session.lastSeen) + '</td>' +
    '<td data-label="Action"><button class="btn btn-mini" data-session-revoke="' +
      escapeHtml(session.handle) + '" data-session-who="' + escapeHtml(session.name) + '">End session</button></td>' +
    '</tr>';
}

function orgAuditRow(entry) {
  const tone = entry.result === "refused" ? "is-bad" : "is-good";
  return '<tr>' +
    '<td data-label="When">' + escapeHtml(entry.atLabel) + '</td>' +
    '<td data-label="Actor">' + escapeHtml(entry.actor) + '</td>' +
    '<td data-label="Action">' + escapeHtml(entry.action) + '</td>' +
    '<td data-label="Target">' + escapeHtml(entry.target) + '</td>' +
    '<td data-label="Result"><span class="badge ' + tone + '">' + escapeHtml(entry.result) + '</span></td>' +
    '</tr>';
}

async function orgRefresh_() {
  if (!can("accounts.manage")) return;

  const accounts = await api("account-list", {});
  if (!accounts.ok) {
    handleFailure(accounts, {});
    return;
  }

  state.accounts = accounts.accounts;
  orgSummary.textContent = accounts.accounts.length + " account(s), " +
    accounts.superAdmins + " active Super Admin(s), " + accounts.sessions.length + " signed-in device(s).";
  orgRows.innerHTML = accounts.accounts.map(orgRow).join("");
  orgSessions.innerHTML = accounts.sessions.length
    ? accounts.sessions.map(orgSessionRow).join("")
    : '<tr><td colspan="4">No device is signed in.</td></tr>';

  const audit = await api("audit-list", { pageSize: 25 });
  if (audit.ok) {
    orgAudit.innerHTML = audit.entries.length
      ? audit.entries.map(orgAuditRow).join("")
      : '<tr><td colspan="5">Nothing recorded yet.</td></tr>';
  } else if (audit.code === "FORBIDDEN") {
    orgAudit.innerHTML = '<tr><td colspan="5">Your role cannot read the audit trail.</td></tr>';
  }
}

orgRefresh.addEventListener("click", () => orgRefresh_());

orgCreateForm.addEventListener("submit", (event) => {
  event.preventDefault();
  const id = organisIdSafe(orgNewId.value);
  const pin = orgNewPin.value;

  if (!id || pin.length < 6) {
    toast("Enter an organiser ID and a PIN of at least 6 characters.", "error");
    return;
  }

  askConfirm("Create this account?", "\"" + id + "\" will be able to sign in with the PIN you typed. " +
    "The PIN is hashed on the server and cannot be read back, so write it down before you continue.",
    "Create account", async () => {
      orgCreateBtn.disabled = true;
      const result = await api("account-create", {
        organiserId: id,
        name: orgNewName.value,
        role: orgNewRole.value,
        pin: pin
      });
      orgCreateBtn.disabled = false;

      if (!result.ok) {
        toast(result.error, "error");
        return;
      }

      orgCreateForm.reset();
      toast("Created " + result.account.id + " as " + result.account.role + ".");
      orgRefresh_();
    });
});

orgSelfForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  orgSelfBtn.disabled = true;

  const result = await api("self-change-pin", {
    currentPin: orgCurrentPin.value,
    newPin: orgNewSelfPin.value,
    device: deviceLabel()
  });

  orgSelfBtn.disabled = false;
  orgCurrentPin.value = "";
  orgNewSelfPin.value = "";

  if (!result.ok) {
    toast(result.error, "error");
    return;
  }

  /* The server ended every session for this account, including this one, and
     issued a replacement so the organiser is not thrown out mid-task. */
  if (result.session) {
    state.session = result.session;
    writeStorage(KEY_SESSION, result.session, false);
  }
  toast("PIN changed. Your other devices were signed out.");
  orgRefresh_();
});

function orgHandleClick(event) {
  const reset = event.target.closest("[data-org-reset]");
  if (reset) return orgResetPin(reset.getAttribute("data-org-reset"));

  const toggle = event.target.closest("[data-org-toggle]");
  if (toggle) return orgToggleAccount(toggle.getAttribute("data-org-toggle"));

  const role = event.target.closest("[data-org-role]");
  if (role) return orgChangeRole(role.getAttribute("data-org-role"));

  const revoke = event.target.closest("[data-org-revoke]");
  if (revoke) return orgRevokeSessions(revoke.getAttribute("data-org-revoke"));

  const sessionEnd = event.target.closest("[data-session-revoke]");
  if (sessionEnd) {
    return orgEndSession(sessionEnd.getAttribute("data-session-revoke"), sessionEnd.getAttribute("data-session-who"));
  }
}

orgPanel.addEventListener("click", orgHandleClick);

function orgResetPin(id) {
  const pin = window.prompt("New PIN for \"" + id + "\" (6+ characters). It is hashed on the server and never shown again:");
  if (pin === null) return;

  if (pin.length < 6) {
    toast("The PIN must be at least 6 characters.", "error");
    return;
  }

  askConfirm("Reset this PIN?", "The old PIN stops working immediately and every device signed in as \"" +
    id + "\" is signed out.", "Reset PIN", async () => {
      const result = await api("account-reset-pin", { id: id, pin: pin });
      if (!result.ok) {
        toast(result.error, "error");
        return;
      }
      toast("PIN reset. " + result.sessionsRevoked + " session(s) ended.");
      orgRefresh_();
    });
}

function orgToggleAccount(id) {
  const account = (state.accounts || []).filter((a) => a.id === id)[0];
  const next = account ? !account.enabled : false;

  askConfirm(next ? "Enable this account?" : "Disable this account?",
    next ? "\"" + id + "\" will be able to sign in again."
         : "\"" + id + "\" cannot sign in, and any device already signed in as them is signed out now.",
    next ? "Enable" : "Disable",
    async () => {
      const result = await api("account-update", { id: id, enabled: next });
      if (!result.ok) {
        toast(result.error, "error");
        return;
      }
      toast(id + " is now " + (next ? "enabled" : "disabled") + ".");
      orgRefresh_();
    });
}

function orgChangeRole(id) {
  const account = (state.accounts || []).filter((a) => a.id === id)[0];
  const next = account && account.role === "SUPER" ? "ORGANIZER" : "SUPER";

  askConfirm("Change this role?", "\"" + id + "\" becomes " + next +
    (next === "SUPER" ? ", which grants full access to accounts and the audit trail." : ", which removes account management.") +
    " Their sessions are ended so the change takes effect at once.",
    "Change role",
    async () => {
      const result = await api("account-update", { id: id, role: next });
      if (!result.ok) {
        toast(result.error, "error");
        return;
      }
      toast(id + " is now " + result.account.role + ".");
      orgRefresh_();
    });
}

function orgRevokeSessions(id) {
  askConfirm("Sign this organiser out everywhere?", "Every device signed in as \"" + id +
    "\" must sign in again. The account and PIN are unchanged.", "Sign out", async () => {
      const result = await api("account-revoke-sessions", { id: id });
      if (!result.ok) {
        toast(result.error, "error");
        return;
      }
      toast("Ended " + result.revoked + " session(s).");
      orgRefresh_();
    });
}

function orgEndSession(handle, who) {
  askConfirm("End this session?", "That device is signed out of " + (who || "this account") +
    ". It can sign in again with its PIN.", "End session", async () => {
      const result = await api("session-revoke", { handle: handle });
      if (!result.ok) {
        toast(result.error, "error");
        return;
      }
      toast("Session ended.");
      orgRefresh_();
    });
}

/* ------------------------------- startup ----------------------------- */

(function start() {
  statusChips.forEach((chip) => chip.setAttribute("aria-pressed", chip.classList.contains("is-active") ? "true" : "false"));

  /* Order matters: a real session is preferred, and the recovery key is only
     used when there is no session to resume. */
  const session = readStorage(KEY_SESSION);
  if (/^[a-f0-9]{64}$/.test(session)) {
    gateRemember.checked = true;
    resumeSession(session, true);
    return;
  }

  /* The recovery key is deliberately NOT resumed on load. Signing in with an
     organiser ID and PIN is the normal path; a leftover key is only offered,
     never used on its own, so this page always starts at the login. */
  const legacy = readStorage(KEY_LEGACY);
  if (legacy && legacy.length >= 20) {
    const recovery = document.querySelector(".gate-recovery");
    if (recovery) recovery.open = true;
    gateKey.value = legacy;
    gateRemember.checked = true;
  }

  gateId.focus();
})();

/* ==================================================================
   WHATSAPP PANEL
   ------------------------------------------------------------------
   Everything here talks to the Apps Script admin endpoints:
     notif-list      -> the log + whether the provider is connected
     notif-retry     -> resend one failed message (never a sent one)
     announce-preview-> recipient count + a one-time confirmation token
     announce-send   -> sends exactly the recipients that were previewed

   States shown are the ones the provider actually reported. "Accepted by
   provider" is not "delivered": delivery and read only arrive through the
   webhook, so they are only ever displayed when a receipt was recorded.
   ================================================================== */

const waState = {
  config: null,
  preview: null,
  teamsLoaded: false,
  teams: [],
  selected: {}
};

const waStateEl = document.getElementById("waState");
const waStateFilter = document.getElementById("waStateFilter");
const waRefresh = document.getElementById("waRefresh");
const waAudience = document.getElementById("waAudience");
const waSelectedBox = document.getElementById("waSelectedBox");
const waTeamList = document.getElementById("waTeamList");
const waMessage = document.getElementById("waMessage");
const waCount = document.getElementById("waCount");
const waConsentNote = document.getElementById("waConsentNote");
const waPreviewBox = document.getElementById("waPreviewBox");
const waPreviewCount = document.getElementById("waPreviewCount");
const waPreviewList = document.getElementById("waPreviewList");
const waPreviewBlocked = document.getElementById("waPreviewBlocked");
const waPreviewBtn = document.getElementById("waPreviewBtn");
const waSendBtn = document.getElementById("waSendBtn");
const waSendResult = document.getElementById("waSendResult");
const waRows = document.getElementById("waRows");
const waEmpty = document.getElementById("waEmpty");
const waTotals = document.getElementById("waTotals");

const WA_LABELS = {
  QUEUED: "Queued",
  SENT: "Accepted by provider",
  DELIVERED: "Delivered",
  READ: "Read",
  FAILED: "Failed",
  UNCERTAIN: "Uncertain",
  SKIPPED: "Skipped"
};

function waBadgeTone(state) {
  if (state === "FAILED" || state === "UNCERTAIN") return "is-bad";
  if (state === "SKIPPED") return "is-muted";
  if (state === "DELIVERED" || state === "READ") return "is-good";
  if (state === "SENT") return "is-sent";
  return "is-muted";
}

function waRenderConfig(config) {
  waState.config = config;
  if (!config) return;

  waStateEl.className = "wa-connection";
  if (!config.configured) {
    waStateEl.classList.add("is-off");
    waStateEl.textContent = config.enabled
      ? "Not connected — the provider credentials are missing in Script Properties."
      : "Switched off — set whatsapp_enabled to yes after adding the credentials.";
    waPreviewBtn.disabled = false;
    waSendBtn.disabled = true;
    return;
  }

  waStateEl.classList.add("is-on");
  waStateEl.textContent = "Connected · " +
    (config.mode === "template" ? "approved templates" : "text mode (testing only)") +
    " · templates " + Object.keys(config.templates || {}).length;
}

async function waLoadLog(silent) {
  if (!waRows) return;
  if (!silent) waRows.innerHTML = '<tr><td colspan="6" class="wa-loading">Loading…</td></tr>';

  const result = await api("notif-list", {
    state: waStateFilter ? waStateFilter.value : "ALL",
    page: 1,
    pageSize: 25
  });

  if (!result.ok) {
    waStateEl.className = "wa-connection is-off";
    waStateEl.textContent = result.error;
    waRows.innerHTML = '<tr><td colspan="6" class="wa-loading">Could not load notifications.</td></tr>';
    return;
  }

  waRenderConfig(result.config);
  waRenderLog(result.notifications || [], result.counts || {});
}

function waRenderLog(notifications, counts) {
  waRows.innerHTML = "";
  waEmpty.hidden = notifications.length > 0;

  if (waTotals) {
    waTotals.textContent = counts.total
      ? counts.total + " total · " + (counts.SENT || 0) + " accepted · " +
        (counts.DELIVERED || 0) + " delivered · " + (counts.FAILED || 0) + " failed"
      : "";
  }

  const fragment = document.createDocumentFragment();

  notifications.forEach((n) => {
    const tr = document.createElement("tr");
    tr.dataset.notification = n.id;

    const canRetry = n.state === "FAILED" || n.state === "UNCERTAIN";
    tr.innerHTML =
      '<td class="cell-team">' + escapeHtml(n.teamName || "—") +
        "<small>" + escapeHtml(n.registrationId || "") + "</small></td>" +
      '<td class="cell-dept">' + escapeHtml(n.typeLabel) + "</td>" +
      '<td class="cell-dept">+' + escapeHtml(n.recipient || "—") + "</td>" +
      '<td><span class="badge ' + waBadgeTone(n.state) + '">' +
        escapeHtml(WA_LABELS[n.state] || n.state) + "</span>" +
        (n.error ? '<small class="wa-error">' + escapeHtml(n.error) + "</small>" : "") +
        (n.attempts > 1 ? "<small>" + n.attempts + " attempts</small>" : "") + "</td>" +
      '<td class="cell-date">' + escapeHtml(n.createdLabel || "—") + "</td>" +
      '<td class="row-open">' +
        (canRetry ? '<button class="btn btn-ghost wa-retry" type="button">Retry</button>' : "") +
      "</td>";

    fragment.appendChild(tr);
  });

  waRows.appendChild(fragment);
}

async function waRetry(id, force) {
  const result = await api("notif-retry", { id: id, force: force === true });

  if (!result.ok) {
    if (result.code === "UNCERTAIN") {
      askConfirm(
        "Resend this message?",
        "The earlier attempt may already have reached the team. Sending again can deliver the same message twice.",
        "Resend anyway",
        () => waRetry(id, true)
      );
      return;
    }
    toast(result.error, "error");
    return;
  }

  toast("Message retried: " + (WA_LABELS[result.notification.state] || result.notification.state), "ok");
  waLoadLog(true);
}

async function waLoadTeams() {
  if (waState.teamsLoaded) return;
  const result = await api("list", { page: 1, pageSize: 100, status: "ALL" });
  if (!result.ok) return;

  waState.teams = result.records || [];
  waState.teamsLoaded = true;
  waRenderTeamList();
}

function waRenderTeamList() {
  waTeamList.innerHTML = "";

  if (!waState.teams.length) {
    waTeamList.innerHTML = '<li class="hint">No teams to choose from.</li>';
    return;
  }

  const fragment = document.createDocumentFragment();
  waState.teams.forEach((team) => {
    const li = document.createElement("li");
    const consent = team.whatsappConsent === true;
    li.innerHTML =
      '<label' + (consent ? "" : ' class="is-disabled"') + ">" +
        '<input type="checkbox" data-team="' + escapeHtml(team.id) + '"' +
          (consent ? "" : " disabled") + ">" +
        "<span><strong>" + escapeHtml(team.teamName) + "</strong>" +
          " · " + escapeHtml(team.status) +
          (consent ? "" : " · no WhatsApp consent") + "</span>" +
      "</label>";
    fragment.appendChild(li);
  });
  waTeamList.appendChild(fragment);
}

async function waPreview() {
  const message = waMessage.value.trim();
  if (!message) {
    toast("Write the announcement first.", "error");
    waMessage.focus();
    return;
  }

  const audience = waAudience.value;
  const ids = audience === "SELECTED"
    ? Object.keys(waState.selected).filter((id) => waState.selected[id])
    : [];

  if (audience === "SELECTED" && ids.length === 0) {
    toast("Tick at least one team.", "error");
    return;
  }

  waPreviewBtn.disabled = true;
  waPreviewBtn.textContent = "Checking…";

  const result = await api("announce-preview", { audience: audience, message: message, ids: ids });

  waPreviewBtn.disabled = false;
  waPreviewBtn.textContent = "Preview recipients";

  if (!result.ok) {
    toast(result.error, "error");
    return;
  }

  waState.preview = result;

  waPreviewBox.hidden = false;
  waPreviewCount.textContent = result.count === 0
    ? "No team would receive this message."
    : result.count + (result.count === 1 ? " team will receive it" : " teams will receive it") +
      (result.configured ? "" : " — but WhatsApp is not connected yet");

  waPreviewList.innerHTML = (result.samples || []).map((sample) =>
    "<li><strong>" + escapeHtml(sample.team) + "</strong> · " +
    escapeHtml(sample.leader || "leader not recorded") + " · " +
    escapeHtml(sample.status) + "</li>").join("");

  const blocked = result.blocked || { noConsent: 0, noNumber: 0 };
  waPreviewBlocked.textContent =
    (blocked.noConsent ? blocked.noConsent + " skipped (no consent). " : "") +
    (blocked.noNumber ? blocked.noNumber + " skipped (no number). " : "") +
    (result.count && result.samples && result.samples.length < result.count
      ? "Showing the first " + result.samples.length + "." : "");

  waSendBtn.disabled = result.count === 0 || !result.configured;
  waSendBtn.textContent = "Send announcement";
}

function waSend() {
  if (!waState.preview || !waState.preview.token) return;

  const count = waState.preview.count;
  const token = waState.preview.token;

  askConfirm(
    "Send to " + count + (count === 1 ? " team?" : " teams?"),
    "This submits the approved announcement template to each recipient on WhatsApp. " +
    "Messages that were already sent are never repeated.",
    "Send now",
    async () => {
      waSendBtn.disabled = true;
      waSendBtn.textContent = "Sending…";

      const result = await api("announce-send", { token: token });

      waSendBtn.textContent = "Send announcement";

      if (!result.ok) {
        toast(result.error, "error");
        waSendBtn.disabled = false;
        return;
      }

      waSendResult.hidden = false;
      waSendResult.textContent =
        result.sent + " sent · " + result.failed + " failed · " +
        result.skipped + " skipped" +
        (result.duplicate ? " · " + result.duplicate + " already sent" : "");

      toast(result.sent
        ? "Announcement sent to " + result.sent + (result.sent === 1 ? " team." : " teams.")
        : "Nothing new to send.", result.sent ? "ok" : "error");

      // The preview token is single-use in this UI: prepare again before
      // another send, so an accidental second click cannot blast the list.
      waState.preview = null;
      waSendBtn.disabled = true;
      waLoadLog(true);
    }
  );
}

if (waRows) {
  waRows.addEventListener("click", (event) => {
    const button = event.target.closest(".wa-retry");
    if (!button) return;
    const row = button.closest("tr[data-notification]");
    if (row) waRetry(row.dataset.notification, false);
  });

  waRefresh.addEventListener("click", () => waLoadLog(false));
  waStateFilter.addEventListener("change", () => waLoadLog(false));

  waAudience.addEventListener("change", () => {
    const selected = waAudience.value === "SELECTED";
    waSelectedBox.hidden = !selected;
    if (selected) waLoadTeams();
    waPreviewBox.hidden = true;
    waState.preview = null;
    waSendBtn.disabled = true;
    waSendResult.hidden = true;
  });

  waTeamList.addEventListener("change", (event) => {
    const input = event.target.closest("input[data-team]");
    if (!input) return;
    waState.selected[input.dataset.team] = input.checked;
    waPreviewBox.hidden = true;
    waState.preview = null;
    waSendBtn.disabled = true;
  });

  waMessage.addEventListener("input", () => {
    waCount.textContent = String(waMessage.value.length);
    waPreviewBox.hidden = true;
    waState.preview = null;
    waSendBtn.disabled = true;
    waSendResult.hidden = true;
  });

  waPreviewBtn.addEventListener("click", waPreview);
  waSendBtn.addEventListener("click", waSend);
}

/* ==================================================================
   ROOMS, SLOT ASSIGNMENT, SCHEDULE, RESULTS
   ------------------------------------------------------------------
   A match is played in Room A and Room B. Each room owns 12 slots and
   its own Room ID / password / release time, so a credential can never
   drift from one room to the other. Everything below renders from
   state.tournament, which is read from the sheet, never typed by hand.
   ================================================================== */
const matchForm = el("matchForm");
const matchSelect = el("matchSelect");
const matchStage = el("matchStage");
const matchMap = el("matchMap");
const matchWhen = el("matchWhen");
const matchStatus = el("matchStatus");
const matchNotes = el("matchNotes");
const matchRowsEl = el("matchRows");
const matchSummaryEl = el("matchSummary");
const matchCountSelect = el("matchCountSelect");
const matchCountSave = el("matchCountSave");
const roomPanelsEl = el("roomPanels");
const assignSearch = el("assignSearch");
const assignAllMatches = el("assignAllMatches");
const assignAuto = el("assignAuto");
const roomCounts = el("roomCounts");
const assignNote = el("assignNote");
const roomOverallTitle = el("roomOverallTitle");
const roomOverallState = el("roomOverallState");
const roomOverallHead = el("roomOverallHead");
const roomOverallRows = el("roomOverallRows");
const qualifierStateEl = el("qualifierState");
const qualifierCount = el("qualifierCount");
const qualifierLimit = el("qualifierLimit");
const qualifierSave = el("qualifierSave");
const qualifierBoardHead = el("qualifierBoardHead");
const qualifierBoardRows = el("qualifierBoardRows");
const qualifierSelectedRows = el("qualifierSelectedRows");
const qualifierConfirm = el("qualifierConfirm");
const qualifierPublish = el("qualifierPublish");
const qualifierUnpublish = el("qualifierUnpublish");
const assignMatch = el("assignMatch");
const assignRoom = el("assignRoom");
const assignTeam = el("assignTeam");
const assignSlot = el("assignSlot");
const cleanupNames = el("cleanupNames");
const cleanupPrefix = el("cleanupPrefix");
const cleanupReason = el("cleanupReason");
const cleanupRun = el("cleanupRun");
const cleanupNote = el("cleanupNote");
const assignBtn = el("assignBtn");
const assignRows = el("assignRows");
const slotSummary = el("slotSummary");
const slotRefresh = el("slotRefresh");
const slotPoster = el("slotPoster");
const slotListMeta = el("slotListMeta");
const slotListCopy = el("slotListCopy");
const slotListShare = el("slotListShare");
const slotListAll = el("slotListAll");
const resultStage = el("resultStage");
const resultMatch = el("resultMatch");
const resultRoom = el("resultRoom");
const resultRoomStatus = el("resultRoomStatus");
const resultRoomTitle = el("roomResultTitle");
const roomResultRows = el("roomResultRows");
const resultSaveRoom = el("resultSaveRoom");
const resultSubmit = el("resultSubmit");
const resultVerify = el("resultVerify");
const resultPublish = el("resultPublish");
const resultUnpublish = el("resultUnpublish");
const resultCopyRoom = el("resultCopyRoom");
const resultShareRoom = el("resultShareRoom");
const evidenceFile = el("evidenceFile");
const evidenceUpload = el("evidenceUpload");
const evidenceLink = el("evidenceLink");
const roomBoardRows = el("roomBoardRows");
const matchBoardRows = el("matchBoardRows");
const matchBoardTitle = el("matchBoardTitle");
const stageTitle = el("stageTitle");
const stageState = el("stageState");
const stageRows = el("stageRows");
const stageHead = el("stageHead");
const stageCopy = el("stageCopy");
const stageShare = el("stageShare");
const maxTeamsInput = el("maxTeamsInput");
const killPointsInput = el("killPointsInput");
const placementPointsInput = el("placementPointsInput");
const tieBreakersInput = el("tieBreakersInput");
const scoringSave = el("scoringSave");
const scheduleCopy = el("scheduleCopy");
const scheduleShare = el("scheduleShare");
const resultSummaryEl = el("resultSummary");

const MATCH_MAPS = ["Bermuda", "Purgatory", "Kalahari", "Alpine", "NeXTerra", "Solara", "Bermuda Remastered", "Purgatory Remastered"];
const STATUS_LABEL = {
  DRAFT: "Draft", SCHEDULED: "Scheduled", LIVE: "Live", COMPLETED: "Completed", CANCELLED: "Cancelled",
  APPROVED: "Submitted", VERIFIED: "Verified", PUBLISHED: "Published", EMPTY: "No results yet"
};

/* Set as soon as the organiser touches a form. A silent refresh must never
   overwrite half-typed room details or move the page while they work. */
let matchFormTouched = false;
let roomFormTouched = {};
let assignSearchText = "";

function localInput(iso) {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d.getTime())) return "";
  // The form always speaks IST, even when the organiser opens it abroad.
  try {
    const parts = new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23"
    }).formatToParts(d);
    const get = (type) => (parts.find((part) => part.type === type) || {}).value || "";
    return get("year") + "-" + get("month") + "-" + get("day") + "T" + get("hour") + ":" + get("minute");
  } catch (ignored) {
    const p = (n) => String(n).padStart(2, "0");
    return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + "T" + p(d.getHours()) + ":" + p(d.getMinutes());
  }
}

function fillMapOptions(matches) {
  const values = MATCH_MAPS.slice();
  (matches || []).forEach((m) => { if (m.map && values.indexOf(m.map) === -1) values.push(m.map); });
  const current = matchMap.value;
  matchMap.innerHTML = values.map((map) => `<option value="${escapeHtml(map)}">${escapeHtml(map)}</option>`).join("");
  matchMap.value = values.indexOf(current) === -1 ? values[0] : current;
}

function setSelectValue(select, value) {
  const text = value || "";
  if (text && !Array.from(select.options).some((option) => option.value === text)) {
    const option = document.createElement("option");
    option.value = text;
    option.textContent = text;
    select.appendChild(option);
  }
  select.value = text;
}

function stageText(match) {
  return match.stage || "QUALIFIER";
}

function stageShareName(stage) {
  const value = String(stage || "QUALIFIER").toUpperCase();
  if (value === "KNOCKOUT 1") return "KNOCKOUT STAGE 1";
  if (value === "KNOCKOUT 2") return "KNOCKOUT STAGE 2";
  if (value === "GRAND FINAL") return "GRAND FINAL";
  return "QUALIFIER";
}

function roomShareName(code) {
  return "ROOM " + String(code || "A").toUpperCase();
}

function matchShareTitle(match, room) {
  return [stageShareName(match && match.stage), roomShareName(room)].filter(Boolean).join(" — ");
}

function shareWhatsApp(text, emptyMessage) {
  if (!text) return toast(emptyMessage || "There is nothing to share yet.", "error");
  const link = document.createElement("a");
  link.href = "https://wa.me/?text=" + encodeURIComponent(text);
  link.target = "_blank";
  link.rel = "noopener";
  link.click();
}

async function copyChart(text, okMessage) {
  if (!text) return toast("There is nothing to copy yet.", "error");
  try {
    await navigator.clipboard.writeText(text);
    toast(okMessage || "Copied. Paste it into WhatsApp.", "ok");
  } catch (ignored) {
    toast("This browser blocked the clipboard.", "error");
  }
}

function visibleMatches() {
  const list = (state.tournament && state.tournament.matches) || [];
  const visible = list.filter((m) => m.visible !== false);
  return visible.length ? visible : list;
}

function matchById(id) {
  return ((state.tournament && state.tournament.matches) || []).find((m) => m.id === id) || null;
}

function currentMatch() {
  const list = visibleMatches();
  return list.find((m) => m.id === matchSelect.value) || list[0] || null;
}

function currentAssignMatch() {
  const list = visibleMatches();
  return list.find((m) => m.id === assignMatch.value) || list[0] || null;
}

function currentResultMatch() {
  const list = visibleMatches();
  return list.find((m) => m.id === resultMatch.value) || list[0] || null;
}

function roomCode(value) {
  return String(value || "A").toUpperCase().slice(0, 1) || "A";
}

function roomPanel(match, code) {
  if (!match) return null;
  return (match.rooms || []).find((r) => r.room === roomCode(code)) || null;
}

function roomSeats(match, code) {
  const panel = roomPanel(match, code);
  return panel ? panel.teams || [] : [];
}

function resultRowsFor(matchId, code) {
  return ((state.tournament && state.tournament.results) || [])
    .filter((r) => r.matchId === matchId && roomCode(r.room) === roomCode(code));
}

function resultTieBreakers() {
  const configured = state.tournament && state.tournament.tieBreakers;
  return Array.isArray(configured) && configured.length === 3 ? configured : ["total", "kills", "placement"];
}

function sortStandings(rows, tieBreakers) {
  const order = Array.isArray(tieBreakers) && tieBreakers.length === 3 ? tieBreakers : resultTieBreakers();
  return rows.slice().sort((a, b) => {
    for (const key of order) {
      let diff = 0;
      if (key === "total") diff = (Number(b.total) || 0) - (Number(a.total) || 0);
      else if (key === "kills") diff = (Number(b.kills) || 0) - (Number(a.kills) || 0);
      else diff = (Number(a.placement) || 999) - (Number(b.placement) || 999);
      if (diff) return diff;
    }
    return String(a.teamName || "").localeCompare(String(b.teamName || ""));
  });
}

function fillMatchForm(match, options) {
  const opts = options || {};
  if (!match) return;
  matchSelect.value = match.id;
  setSelectValue(matchMap, match.map || "Bermuda");
  setSelectValue(matchStage, match.stage || "QUALIFIER");
  matchWhen.value = localInput(match.scheduledAt);
  matchStatus.value = match.status || "SCHEDULED";
  matchNotes.value = match.notes || "";
  /* Only an explicit Edit click may move the page. The 30-second silent
     refresh used to land here and scroll the organiser back to the top. */
  if (opts.scroll) matchForm.scrollIntoView({ behavior: "smooth", block: "center" });
  matchFormTouched = false;
}

/* ------------------------------ rooms ------------------------------ */

const ROOM_STATUS_OPTIONS = ["DRAFT", "SCHEDULED", "LIVE", "COMPLETED", "CANCELLED"];

/* Rooms are created by the backend from the approved field (12 teams per
   room). The dashboard therefore never assumes Room A and Room B exist: every
   panel below is built from state.tournament.rooms. */
function roomCodesNow() {
  const list = (state.tournament && state.tournament.rooms) || [];
  return list.length ? list : ["A"];
}

function renderRoomPanels() {
  if (!roomPanelsEl) return;
  const match = currentMatch();
  if (!match) { roomPanelsEl.innerHTML = ""; return; }
  /* Never rebuild under the organiser's cursor. */
  const focused = document.activeElement && document.activeElement.closest &&
    document.activeElement.closest(".room-panel");
  if (focused) return;

  roomPanelsEl.innerHTML = roomCodesNow().map((code) => {
    const panel = roomPanel(match, code) || {};
    const seated = {};
    (panel.teams || []).forEach((team) => { seated[team.slot] = team; });
    const rows = [];
    for (let slot = 1; slot <= 12; slot++) {
      const team = seated[slot];
      rows.push(`<tr><td><b>${String(slot).padStart(2, "0")}</b></td>` +
        `<td class="cell-team">${team ? escapeHtml(team.teamName) : '<span class="hint">Open slot</span>'}</td>` +
        `<td class="cell-actions">${team
          ? `<button class="btn btn-ghost btn-sm" type="button" data-unseat="${escapeHtml(team.teamId)}" data-unseat-room="${code}">Remove</button>`
          : ""}</td></tr>`);
    }
    const status = panel.scheduleStatus || match.status || "SCHEDULED";
    const resultLabel = STATUS_LABEL[panel.status || "EMPTY"] || "No results yet";
    return `<article class="room-panel" data-room="${code}">
      <div class="room-panel-head">
        <h3>ROOM ${code}</h3>
        <span class="badge${panel.status === "PUBLISHED" ? " badge-q" : ""}">${escapeHtml(resultLabel)} · ${Number(panel.teamCount || 0)}/12</span>
      </div>
      <form class="room-cred" data-room="${code}">
        <label class="field"><span>Room ID</span><input data-room-field="roomId" type="text" maxlength="40" autocomplete="off" value="${escapeHtml(panel.roomId || "")}"></label>
        <label class="field"><span>Room password</span><input data-room-field="roomPassword" type="text" maxlength="40" autocomplete="off" value="${escapeHtml(panel.hasRoom ? (panel.roomPassword || "") : "")}"></label>
        <label class="field"><span>Release at (IST)</span><input data-room-field="releaseAt" type="datetime-local" value="${localInput(panel.releaseAt)}"></label>
        <label class="field"><span>Map</span><input data-room-field="map" type="text" maxlength="40" autocomplete="off" value="${escapeHtml(panel.map || match.map || "")}"></label>
        <label class="field"><span>Scheduled at (IST)</span><input data-room-field="scheduledAt" type="datetime-local" value="${localInput(panel.scheduledAt && !panel.scheduleInherited ? panel.scheduledAt : match.scheduledAt)}"></label>
        <label class="field"><span>Status</span><select data-room-field="status">${ROOM_STATUS_OPTIONS.map((option) => `<option value="${option}"${option === status ? " selected" : ""}>${option}</option>`).join("")}</select></label>
        <input data-room-field="mapReason" type="text" maxlength="120" placeholder="Map change reason (only if asked)" class="room-reason">
        <button class="btn btn-ghost" type="submit">Save ROOM ${code}</button>
      </form>
      <p class="room-cred-note">Credentials stay hidden on the website until this room's release time. A blank map, time or status inherits the match.</p>
      <div class="table-wrap">
        <table class="reg-table slot-table">
          <thead><tr><th>Slot</th><th>Team</th><th><span class="sr-only">Remove</span></th></tr></thead>
          <tbody>${rows.join("")}</tbody>
        </table>
      </div>
      <div class="slot-copy-bar">
        <button class="btn btn-ghost btn-sm" data-room-copy="${code}" type="button">Copy ROOM ${code} slot list</button>
        <button class="btn btn-ghost btn-sm" data-room-share="${code}" type="button">Share ROOM ${code}</button>
      </div>
    </article>`;
  }).join("");
}

function renderRooms() {
  renderRoomPanels();
}

/* -------------------------- match table --------------------------- */

function renderMatchRows() {
  const list = (state.tournament && state.tournament.matches) || [];
  matchRowsEl.innerHTML = list.filter((m) => m.visible !== false).map((m) => {
    const rooms = (m.rooms || []).map((panel) =>
      `<span class="room-pill">${escapeHtml(panel.room)} ${Number(panel.teamCount || 0)}/12` +
      `<small>${escapeHtml(panel.scheduleStatus || m.status)}</small></span>`).join(" ") || "—";
    return `<tr data-match="${m.id}">
      <td class="cell-team">${m.id}<small>${escapeHtml(stageText(m))}</small></td>
      <td>${escapeHtml(stageText(m))}</td>
      <td>${escapeHtml(m.map || "Map TBD")}</td>
      <td>${escapeHtml(m.scheduledLabel || "Not scheduled")}</td>
      <td><span class="badge">${escapeHtml(m.status)}</span></td>
      <td>${rooms}</td>
      <td>${m.resultCount || 0} entered<small>${m.publishedCount || 0} published</small></td>
      <td class="cell-actions"><button class="btn btn-ghost btn-sm" data-edit-match="${m.id}" type="button">Edit</button></td>
    </tr>`;
  }).join("");
}

/* ------------------------ slot assignment ------------------------- */

function currentAssignMatchRooms() {
  const match = currentAssignMatch();
  return (match && match.rooms) || [];
}

/* Team-centric room assignment: the approved team list with its room, slot and
   status for the selected match, so an organiser can see at a glance who still
   needs a seat. Search narrows the list without touching the data. */
function renderAssignRows() {
  const match = currentAssignMatch();
  if (!match || !assignRows) return;
  const seats = {};
  (match.rooms || []).forEach((panel) => {
    (panel.teams || []).forEach((team) => { seats[team.teamId] = { room: panel.room, slot: team.slot }; });
  });
  const approved = ((state.tournament && state.tournament.teams) || [])
    .filter((team) => team.status === "APPROVED")
    .sort((a, b) => a.teamName.localeCompare(b.teamName));
  const needle = assignSearchText.trim().toLowerCase();
  const shown = needle ? approved.filter((team) => team.teamName.toLowerCase().indexOf(needle) !== -1) : approved;

  const rooms = roomCodesNow();
  assignRows.innerHTML = shown.length
    ? shown.map((team) => {
      const seat = seats[team.id];
      const roomOptions = rooms.map((code) => `<option value="${code}"${seat && seat.room === code ? " selected" : ""}>${code}</option>`).join("");
      const slotOptions = ['<option value="">Auto</option>'].concat(Array.from({ length: 12 }, (_, i) => {
        const slot = i + 1;
        return `<option value="${slot}"${seat && Number(seat.slot) === slot ? " selected" : ""}>${slot}</option>`;
      })).join("");
      return `<tr data-team-row="${escapeHtml(team.id)}">
        <td class="cell-team">${escapeHtml(team.teamName)}</td>
        <td><select data-assign-room aria-label="Room for ${escapeHtml(team.teamName)}">${roomOptions}</select></td>
        <td><select data-assign-slot aria-label="Slot for ${escapeHtml(team.teamName)}">${slotOptions}</select></td>
        <td>${seat ? escapeHtml(roomShareName(seat.room)) + " · " + seat.slot : '<span class="hint">Not seated</span>'}</td>
        <td><span class="badge${seat ? "" : " badge-warn"}">${seat ? "Assigned" : "Unassigned"}</span></td>
        <td class="cell-actions">
          <button class="btn btn-ghost btn-sm" type="button" data-assign-save="${escapeHtml(team.id)}">${seat ? "Change" : "Assign"}</button>
          ${seat ? `<button class="btn btn-ghost btn-sm" type="button" data-transfer="${escapeHtml(team.id)}">Transfer</button>` : ""}
        </td></tr>`;
    }).join("")
    : '<tr><td colspan="6">No approved team matches that search yet.</td></tr>';

  const counts = ((state.tournament && state.tournament.matches) || [])
    .find((m) => m.id === match.id);
  if (roomCounts) {
    roomCounts.innerHTML = (counts && counts.rooms || []).map((panel) =>
      `<span class="room-count${panel.teamCount >= 12 ? " is-full" : ""}">${roomShareName(panel.room)} <b>${panel.teamCount}/12</b></span>`).join("");
  }
  if (assignNote) {
    const seated = Object.keys(seats).length;
    assignNote.textContent = seated + " of " + approved.length + " approved team(s) seated in " + match.id +
      " · " + roomCodesNow().length + " room(s) open · 12 slots per room. " +
      (assignAllMatches && assignAllMatches.checked ? "Changes apply to every configured match." : "Changes apply to " + match.id + " only.");
  }
  slotSummary.textContent = approved.length + " approved team(s) · " + roomCodesNow().length +
    " room(s) · " + visibleMatches().length + " match(es) · 12 slots per room";
}

/* --------------------------- slot lists --------------------------- */

function slotListRows(match, code) {
  const bySlot = {};
  roomSeats(match, code).forEach((assignment) => { bySlot[assignment.slot] = assignment; });
  const rows = [];
  for (let slot = 1; slot <= 12; slot++) {
    const assignment = bySlot[slot];
    rows.push({ slot: slot, teamName: assignment ? assignment.teamName : "" });
  }
  return rows;
}

function renderSlotList(match, code) {
  if (!slotPoster) return;
  if (!match) {
    slotListMeta.textContent = "Pick a room to build its slot list.";
    slotPoster.innerHTML = '<p class="slot-poster-empty">No room selected yet.</p>';
    return;
  }
  const panel = roomPanel(match, code);
  slotListMeta.textContent = [match.id, roomShareName(code), stageText(match), match.map || "Map TBD",
    match.scheduledLabel || "Not scheduled"].join(" · ");
  const rows = slotListRows(match, code);
  const cell = (row) => '<div class="slot-row">' +
    '<span class="slot-no">' + String(row.slot).padStart(2, "0") + '</span>' +
    '<span class="slot-team' + (row.teamName ? "" : " is-open") + '">' +
    escapeHtml(row.teamName || "OPEN SLOT") + '</span></div>';
  const half = Math.ceil(rows.length / 2);
  const left = rows.slice(0, half).map(cell).join("");
  const right = rows.slice(half).map(cell).join("");
  let credentials;
  if (!panel || !panel.hasRoom) credentials = '<span>Room ID &amp; password not set yet</span>';
  else if (panel.roomReleased && (panel.roomId || panel.roomPassword)) {
    credentials = '<span>Room ID <b>' + escapeHtml(panel.roomId || "—") + '</b></span>' +
      '<span>Password <b>' + escapeHtml(panel.roomPassword || "—") + '</b></span>';
  } else {
    credentials = '<span>Room ID &amp; password release at <b>' + escapeHtml(panel.releaseLabel || "TBA") + '</b></span>';
  }
  slotPoster.innerHTML =
    '<div class="slot-poster-brand"><span>QQGPT</span> FREE FIRE TOURNAMENT</div>' +
    '<div class="slot-poster-title">SLOT LIST</div>' +
    '<div class="slot-poster-sub">' + escapeHtml(matchShareTitle(match, code)) + '</div>' +
    '<div class="slot-poster-cred">' + credentials + '</div>' +
    '<div class="slot-grid"><div class="slot-col">' + left + '</div>' +
    '<div class="slot-col">' + right + '</div></div>' +
    '<div class="slot-poster-foot">' +
    '<span>' + escapeHtml(match.id + " · " + (match.map || "Map TBD")) + '</span>' +
    '<span>' + escapeHtml(match.scheduledLabel || "Not scheduled") + '</span>' +
    '<span>Qualifiers announced separately</span></div>';
}

function slotListText(match, code) {
  if (!match) return "";
  const panel = roomPanel(match, code);
  const rows = slotListRows(match, code);
  const filled = rows.filter((row) => row.teamName).length;
  const lines = ["🏆 QQGPT FREE FIRE TOURNAMENT", "", "MATCH: " + match.id, "ROOM: " + roomShareName(code),
    "MAP: " + (match.map || "TBD"), ""];
  rows.forEach((row) => {
    lines.push("SLOT " + row.slot + " — " + (row.teamName || "OPEN SLOT"));
  });
  lines.push("", "SCHEDULED AT: " + (match.scheduledLabel || "Not scheduled"));
  if (panel && panel.hasRoom && panel.roomReleased && (panel.roomId || panel.roomPassword)) {
    lines.push("ROOM ID: " + (panel.roomId || "—"));
    lines.push("PASSWORD: " + (panel.roomPassword || "—"));
  } else if (panel && panel.hasRoom) {
    lines.push("ROOM ID & PASSWORD: released at " + (panel.releaseLabel || "TBA"));
  }
  if (filled < 12) lines.push("", filled + " of 12 slots filled — " + (12 - filled) + " still open.");
  lines.push("", "Qualifiers are chosen by the organisers and announced separately.", "Best of luck, everyone!");
  return lines.join("\n");
}

function scheduleShareText(matches) {
  const list = matches || [];
  if (!list.length) return "";
  const lines = ["QQGPT FREE FIRE TOURNAMENT", "", "MATCH SCHEDULE", ""];
  list.forEach((match) => {
    lines.push(match.id + " — " + stageShareName(match.stage));
    lines.push("Map: " + (match.map || "TBD"));
    lines.push("Scheduled at: " + (match.scheduledLabel || "Not scheduled"));
    lines.push("Status: " + (match.status || "SCHEDULED"));
    (match.rooms || []).forEach((panel) => {
      lines.push(roomShareName(panel.room) + ": " +
        (panel.hasRoom ? (panel.roomReleased ? "ID " + (panel.roomId || "—") + " · password " + (panel.roomPassword || "—")
          : "released at " + (panel.releaseLabel || "TBA")) : "not set yet"));
    });
    lines.push("");
  });
  return lines.join("\n").trim();
}

/* ----------------------------- results ---------------------------- */

let resultGridDirty = false;

function resultEntryRows(match, code) {
  const existing = {};
  resultRowsFor(match.id, code).forEach((row) => { existing[row.teamId] = row; });
  return roomSeats(match, code).slice().sort((a, b) => a.slot - b.slot).map((seat) => {
    const row = existing[seat.teamId];
    return {
      teamId: seat.teamId,
      teamName: seat.teamName,
      slot: seat.slot,
      placement: row ? Number(row.placement) || "" : "",
      kills: row ? Number(row.kills) || 0 : "",
      penalty: row ? Number(row.penaltyPoints) || 0 : 0,
      status: row ? row.status : ""
    };
  });
}

function pointsFor(placement, kills) {
  const table = (state.tournament && state.tournament.placementPoints) || [12, 9, 8, 7, 6, 5, 4, 3, 2, 1];
  const perKill = Number((state.tournament && state.tournament.killPoints) || 1);
  const placementPoints = Number(table[Number(placement) - 1]) || 0;
  const killPoints = Math.round((Number(kills) || 0) * perKill * 100) / 100;
  return { placementPoints: placementPoints, killPoints: killPoints, total: Math.round((placementPoints + killPoints) * 100) / 100 };
}

function recalcResultGrid() {
  const rows = Array.from(roomResultRows.querySelectorAll("tr[data-team-id]"));
  const computed = rows.map((tr) => {
    const placement = Number(tr.querySelector("[data-field=placement]").value);
    const kills = Number(tr.querySelector("[data-field=kills]").value);
    const pts = pointsFor(placement, kills);
    /* A penalty is already recorded against the match and team, so the grid
       subtracts it exactly like the server board does. */
    const penalty = Number(tr.dataset.penalty) || 0;
    const effective = Math.round((pts.total - penalty) * 100) / 100;
    tr.querySelector("[data-out=placementPoints]").textContent = placement ? pts.placementPoints : "—";
    tr.querySelector("[data-out=killPoints]").textContent = placement ? pts.killPoints : "—";
    tr.querySelector("[data-out=penalty]").textContent = penalty ? "−" + penalty : "0";
    tr.querySelector("[data-out=total]").textContent = placement ? effective : "—";
    return { tr: tr, placement: placement, kills: kills, total: effective, teamName: tr.dataset.teamName };
  });
  /* The same tie-breaker order the server uses, read from the tournament. */
  const ranked = sortStandings(computed.filter((r) => r.placement));
  computed.forEach((r) => { r.tr.querySelector("[data-out=rank]").textContent = ""; });
  ranked.forEach((r, index) => { r.tr.querySelector("[data-out=rank]").textContent = "#" + (index + 1); });
}

function renderResultGrid(force) {
  const match = currentResultMatch();
  const code = roomCode(resultRoom.value);
  if (!match) {
    resultRoomTitle.textContent = "No match configured";
    roomResultRows.innerHTML = "";
    return;
  }
  const focused = document.activeElement && roomResultRows.contains(document.activeElement);
  if (!force && (resultGridDirty || focused)) return;

  resultRoomTitle.textContent = "MATCH " + match.id + " — " + roomShareName(code);
  const panel = roomPanel(match, code);
  resultRoomStatus.value = STATUS_LABEL[panel ? panel.status : "EMPTY"] || "No results yet";
  const rows = resultEntryRows(match, code);
  roomResultRows.innerHTML = rows.length ? rows.map((row) => `<tr data-team-id="${escapeHtml(row.teamId)}" data-team-name="${escapeHtml(row.teamName)}" data-penalty="${Number(row.penalty) || 0}">
      <td><b>${String(row.slot).padStart(2, "0")}</b></td>
      <td class="cell-team">${escapeHtml(row.teamName)}</td>
      <td><input class="num-input" type="number" min="1" max="12" inputmode="numeric" data-field="placement" value="${row.placement}"></td>
      <td><input class="num-input" type="number" min="0" max="100" inputmode="numeric" data-field="kills" value="${row.kills}"></td>
      <td data-out="placementPoints">—</td>
      <td data-out="killPoints">—</td>
      <td data-out="penalty">${Number(row.penalty) ? "−" + Number(row.penalty) : "0"}</td>
      <td><b data-out="total">—</b></td>
      <td><span class="badge">${escapeHtml(STATUS_LABEL[row.status] || (row.status || "Not saved"))}</span></td>
      <td data-out="rank">—</td>
    </tr>`).join("")
    : '<tr><td colspan="10">No team is seated in this room yet. Use Room assignment first.</td></tr>';
  resultGridDirty = false;
  recalcResultGrid();
  renderEvidence(panel);
}

function renderEvidence(panel) {
  if (!evidenceLink) return;
  const match = currentResultMatch();
  const code = roomCode(resultRoom.value);
  const record = ((state.tournament && state.tournament.evidence) || [])
    .find((item) => match && item.matchId === match.id && item.room === code);
  if (record && record.url) {
    evidenceLink.href = record.url;
    evidenceLink.textContent = "View attached evidence (" + (record.name || "photo") + ") →";
    evidenceLink.hidden = false;
  } else {
    evidenceLink.hidden = true;
    evidenceLink.removeAttribute("href");
  }
}

function renderBoards() {
  const match = currentResultMatch();
  const code = roomCode(resultRoom.value);
  if (!match) return;
  const panel = roomPanel(match, code);
  const roomBoard = (panel && panel.leaderboard) || [];
  roomBoardRows.innerHTML = roomBoard.length ? roomBoard.map((row) => `<tr>
      <td>#${row.rank}</td><td>${row.slot || "—"}</td><td class="cell-team">${escapeHtml(row.teamName)}</td>
      <td>${row.kills}</td><td><b>${row.total}</b></td></tr>`).join("")
    : '<tr><td colspan="5">No verified results in this room yet.</td></tr>';

  const matchBoard = ((state.tournament && state.tournament.matchBoards) || {})[match.id] || [];
  matchBoardTitle.textContent = "Match leaderboard — " + match.id + " (all rooms)";
  matchBoardRows.innerHTML = matchBoard.length ? matchBoard.map((row) => `<tr>
      <td>#${row.rank}</td><td>${escapeHtml(roomShareName(row.room || "A"))}</td><td>${row.slot || "—"}</td>
      <td class="cell-team">${escapeHtml(row.teamName)}</td><td>${row.placement}</td>
      <td>${row.kills}</td><td><b>${row.total}</b></td></tr>`).join("")
    : '<tr><td colspan="7">No verified result for this match yet.</td></tr>';

  const stage = resultStage.value || "QUALIFIER";
  const board = ((state.tournament && state.tournament.stageBoards) || {})[stage] || { rows: [], matches: [], provisional: true, final: false };
  stageTitle.textContent = "Stage leaderboard — " + stageShareName(stage);
  const matchIds = (board.matches || []).map((m) => m.id);
  stageHead.innerHTML = '<tr><th>#</th><th>Team</th>' +
    matchIds.map((id) => "<th>" + escapeHtml(id) + "</th>").join("") +
    '<th>Kills</th><th>Points</th></tr>';
  stageRows.innerHTML = (board.rows || []).length ? board.rows.map((row) => `<tr>
      <td>#${row.rank}</td><td class="cell-team">${escapeHtml(row.teamName)}</td>` +
    matchIds.map((id) => "<td>" + (row.byMatch && row.byMatch[id] !== undefined ? row.byMatch[id] : "—") + "</td>").join("") +
    `<td>${row.kills}</td><td><b>${row.total}</b></td></tr>`).join("")
    : '<tr><td colspan="' + (matchIds.length + 4) + '">No verified results for this stage yet.</td></tr>';
  const pending = (board.matches || []).filter((m) => !m.verified && !m.cancelled).map((m) => m.id);
  const cancelled = (board.matches || []).filter((m) => m.cancelled).map((m) => m.id);
  stageState.textContent = board.final
    ? "Final — every configured match has verified results." + (cancelled.length ? " Cancelled: " + cancelled.join(", ") + "." : "")
    : "Provisional — waiting on " + (pending.length ? pending.join(", ") : "verified results") + "." +
      (cancelled.length ? " Cancelled: " + cancelled.join(", ") + "." : "");
}

/* ------------------------- room overall --------------------------- */

function renderRoomOverall() {
  if (!roomOverallRows) return;
  const stage = (resultStage && resultStage.value) || "QUALIFIER";
  const code = roomCode(resultRoom.value);
  const byStage = (state.tournament && state.tournament.roomOveralls) || {};
  const board = (byStage[stage] && byStage[stage][code]) ||
    { rows: [], matches: [], final: false, provisional: true };
  if (roomOverallTitle) {
    roomOverallTitle.textContent = "Room overall — " + roomShareName(code) + " · " + stageShareName(stage);
  }
  const ids = (board.matches || []).map((m) => m.id);
  if (roomOverallHead) {
    roomOverallHead.innerHTML = '<tr><th>#</th><th>Team</th>' +
      ids.map((id) => "<th>" + escapeHtml(id) + "</th>").join("") +
      '<th>Played</th><th>Kills</th><th>Penalty</th><th>Points</th></tr>';
  }
  roomOverallRows.innerHTML = (board.rows || []).length
    ? board.rows.map((row) => `<tr>
        <td>#${row.rank}</td><td class="cell-team">${escapeHtml(row.teamName)}</td>` +
      ids.map((id) => {
        const played = row.byMatch && row.byMatch[id] !== undefined;
        return `<td>${played ? row.byMatch[id] : '<span class="hint">—</span>'}</td>`;
      }).join("") +
      `<td>${row.matches}</td><td>${row.kills}</td><td>${row.penaltyPoints ? "−" + row.penaltyPoints : "0"}</td><td><b>${row.total}</b></td></tr>`).join("")
    : '<tr><td colspan="' + (ids.length + 7) + '">No verified result in this room for this stage yet.</td></tr>';
  if (roomOverallState) {
    const cancelled = (board.matches || []).filter((m) => m.cancelled).map((m) => m.id);
    roomOverallState.textContent = (board.final ? "Final" : "Provisional") +
      " — verified and published results only. An unplayed match stays empty, never zero." +
      (cancelled.length ? " Cancelled and never counted: " + cancelled.join(", ") + "." : "");
  }
}

/* -------------------------- qualifiers ---------------------------- */

function qualifierSelection() {
  return (state.tournament && state.tournament.qualifiers) ||
    { selected: [], limit: 0, confirmed: false };
}

function renderQualifiers() {
  if (!qualifierBoardRows) return;
  const board = (state.tournament && (state.tournament.overallBoard || state.tournament.leaderboard)) || [];
  const selection = qualifierSelection();
  const picked = {};
  (selection.selected || []).forEach((pick) => { picked[pick.teamId] = pick; });
  const ids = visibleMatches().map((m) => m.id);

  if (qualifierBoardHead) {
    qualifierBoardHead.innerHTML = '<tr><th>Select</th><th>#</th><th>Team</th><th>Room</th><th>Slot</th>' +
      ids.map((id) => "<th>" + escapeHtml(id) + "</th>").join("") +
      '<th>Played</th><th>Points</th></tr>';
  }
  qualifierBoardRows.innerHTML = board.length
    ? board.map((row) => `<tr class="${picked[row.teamId] ? "is-qualifier" : ""}">
        <td><input type="checkbox" data-qualifier-toggle="${escapeHtml(row.teamId)}"${picked[row.teamId] ? " checked" : ""} aria-label="Select ${escapeHtml(row.teamName)}"></td>
        <td>${row.rank}</td><td class="cell-team">${escapeHtml(row.teamName)}</td>
        <td>${escapeHtml(row.room || "—")}</td><td>${row.slot || "—"}</td>` +
      ids.map((id) => `<td>${row.byMatch && row.byMatch[id] !== undefined ? row.byMatch[id] : '<span class="hint">—</span>'}</td>`).join("") +
      `<td>${row.matches}</td><td><b>${row.total}</b></td></tr>`).join("")
    : '<tr><td colspan="' + (ids.length + 6) + '">No official result yet. Qualifiers can still be chosen from the approved team list.' + '</td></tr>';

  qualifierSelectedRows.innerHTML = (selection.selected || []).length
    ? selection.selected.map((pick) => {
      const row = board.find((entry) => entry.teamId === pick.teamId) || {};
      return `<tr><td class="cell-team">${escapeHtml(pick.teamName || row.teamName || pick.teamId)}</td>
        <td>${escapeHtml(row.room || "—")}</td><td>${row.slot || "—"}</td>
        <td>${escapeHtml(pick.note || "")}</td><td>${escapeHtml(pick.by || "")}</td>
        <td>${pick.at ? escapeHtml(String(pick.at).slice(0, 16).replace("T", " ")) : ""}</td>
        <td><button class="btn btn-ghost btn-sm" type="button" data-qualifier-remove="${escapeHtml(pick.teamId)}">Remove</button></td></tr>`;
    }).join("")
    : '<tr><td colspan="7">No team selected yet. Tick a team above — rank is not used automatically.</td></tr>';

  if (qualifierCount) qualifierCount.textContent = (selection.selected || []).length + " selected";
  if (qualifierLimit && document.activeElement !== qualifierLimit) {
    qualifierLimit.value = selection.limit ? String(selection.limit) : "";
  }
  if (qualifierStateEl) {
    qualifierStateEl.textContent = selection.confirmed
      ? "Published " + (selection.confirmedAt ? "on " + String(selection.confirmedAt).slice(0, 10) : "") +
        " — the website shows these " + (selection.selected || []).length + " qualifier(s)."
      : "Not published. Only the organiser can decide who qualifies; the rank never decides it.";
  }
  if (qualifierUnpublish) qualifierUnpublish.disabled = !selection.confirmed;
}

/* ---------------------------- rendering --------------------------- */

function renderTournament() {
  const t = state.tournament;
  if (!t) return;
  fillMapOptions(t.matches);
  const ids = visibleMatches().map((m) => m.id);
  const keepOptions = (select, values, fallback) => {
    if (!select) return;
    const current = select.value;
    select.innerHTML = values.map((value) => `<option value="${escapeHtml(value)}">${escapeHtml(value)}</option>`).join("");
    select.value = values.indexOf(current) === -1 ? (fallback || values[0] || "") : current;
  };
  keepOptions(matchSelect, ids);
  keepOptions(assignMatch, ids);
  keepOptions(resultMatch, ids);
  keepOptions(resultRoom, (t.rooms || ["A", "B"]), "A");
  keepOptions(assignRoom, (t.rooms || ["A", "B"]), "A");

  if (matchCountSelect && t.matchCount) matchCountSelect.value = String(t.matchCount);

  const approved = (Array.isArray(t.teams) ? t.teams : []).filter((team) => team.status === "APPROVED");
  const currentTeam = assignTeam.value;
  assignTeam.innerHTML = approved.length
    ? approved.map((team) => `<option value="${escapeHtml(team.id)}">${escapeHtml(team.teamName)}</option>`).join("")
    : '<option value="">No approved teams yet</option>';
  if (currentTeam && Array.from(assignTeam.options).some((o) => o.value === currentTeam)) assignTeam.value = currentTeam;

  const match = currentMatch();
  matchSummaryEl.textContent = ids.length + " match(es) × " + (t.rooms || ["A"]).length +
    " room(s) · 12 slots per room · " + approved.length + " approved teams";

  renderMatchRows();
  renderRooms();
  renderAssignRows();
  renderSlotList(currentAssignMatch(), roomCode(assignRoom.value));
  renderResultGrid(false);
  renderBoards();
  renderRoomOverall();
  renderQualifiers();

  maxTeamsInput.value = t.maxTeams;
  killPointsInput.value = t.killPoints;
  placementPointsInput.value = (t.placementPoints || []).join(",");
  if (tieBreakersInput) setSelectValue(tieBreakersInput, (t.tieBreakers || ["total", "kills", "placement"]).join(","));

  /* Fill the form for the room that is actually selected. It used to always
     load M1, which undid the room the organiser had just picked. */
  if (!matchFormTouched && !matchForm.contains(document.activeElement) && match && !matchWhen.value) {
    fillMatchForm(match, { scroll: false });
  }
  resultSummaryEl.textContent = "Draft results stay private. Publish a room to show its results and the stage board on the website.";
}

/* A backend that predates rooms returns one 12-slot list per match. It is read
   as Room A so the dashboard keeps working (Room B simply stays empty) until
   the new Apps Script version is deployed. */
function normalizeTournament(payload) {
  const t = payload || {};
  const codes = Array.isArray(t.rooms) && t.rooms.length ? t.rooms : ["A", "B"];
  t.rooms = codes;
  t.matchCount = Number(t.matchCount) >= 1 && Number(t.matchCount) <= 6 ? Number(t.matchCount) : 6;
  /* The tournament never plays more than six matches. A board that still
     carries an M7 from an older deployment is trimmed here as well, so the
     dropdown can never offer it. */
  t.matches = (t.matches || []).filter((match) => /^M[1-6]$/.test(match.id));
  t.matches.forEach((match, index) => {
    if (match.visible === undefined) match.visible = index < t.matchCount;
    if (!Array.isArray(match.rooms) || !match.rooms.length) {
      match.rooms = codes.map((code, index) => ({
        room: code,
        label: "ROOM " + code,
        roomId: index === 0 ? (match.roomId || "") : "",
        roomPassword: index === 0 ? (match.roomPassword || "") : "",
        hasRoom: index === 0 ? !!match.hasRoom : false,
        releaseAt: index === 0 ? (match.releaseAt || "") : "",
        releaseLabel: index === 0 ? (match.releaseLabel || "") : "",
        roomReleased: index === 0 ? !!match.roomReleased : false,
        teams: index === 0 ? (match.teams || []).map((team) => Object.assign({ room: "A" }, team)) : [],
        teamCount: index === 0 ? (match.teams || []).length : 0,
        resultCount: 0,
        publishedCount: 0,
        status: "EMPTY",
        leaderboard: []
      }));
    }
  });
  t.matches.forEach((match) => {
    (match.rooms || []).forEach((panel) => {
      if (!panel.map) panel.map = match.map || "";
      if (!panel.scheduledLabel) panel.scheduledLabel = match.scheduledLabel || "Not scheduled";
      if (!panel.scheduleStatus) panel.scheduleStatus = match.status || "SCHEDULED";
      if (!panel.overall) panel.overall = { stage: match.stage, room: panel.room, rows: [], matches: [], provisional: true, final: false };
    });
  });
  if (!t.results) t.results = [];
  t.results.forEach((row) => { if (!row.room) row.room = "A"; });
  if (!t.roomOveralls) t.roomOveralls = {};
  if (!t.overallBoard) t.overallBoard = t.leaderboard || [];
  if (!t.qualifiers) t.qualifiers = { selected: [], limit: 0, confirmed: false };
  if (!Array.isArray(t.qualifiers.selected)) t.qualifiers.selected = [];
  if (!t.resultHistory) t.resultHistory = [];
  if (!t.approvedTeams) t.approvedTeams = 0;
  if (!t.matchBoards) t.matchBoards = {};
  if (!t.stageBoards) {
    t.stageBoards = {};
    (t.stages || ["QUALIFIER"]).forEach((stage) => {
      t.stageBoards[stage] = { stage: stage, matches: [], rows: [], provisional: true, final: false };
    });
  }
  if (!t.evidence) t.evidence = [];
  if (!t.matchCount) t.matchCount = 6;
  return t;
}

async function loadTournament(options) {
  if (!matchRowsEl) return;
  const opts = options || {};
  const result = await api("tournament");
  if (!result.ok) {
    matchSummaryEl.textContent = result.error || "The tournament board could not be read.";
    assignTeam.innerHTML = '<option value="">Teams unavailable — refresh</option>';
    return;
  }
  state.tournament = normalizeTournament(result);
  /* Every refresh keeps the reader where they were, silent or not: a save must
     never move the page. */
  keepScrollDuring(() => renderTournament());
}

/* ----------------------------- events ----------------------------- */

matchCountSave && matchCountSave.addEventListener("click", async () => {
  matchCountSave.disabled = true;
  const result = await api("match-count-set", { matchCount: Number(matchCountSelect.value) });
  matchCountSave.disabled = false;
  if (!result.ok) return toast(result.error, "error");
  toast(result.message || "Match count saved.", "ok");
  await loadTournament();
});

matchRowsEl && matchRowsEl.addEventListener("click", (event) => {
  const button = event.target.closest("[data-edit-match]");
  if (!button || !state.tournament) return;
  const selected = matchById(button.dataset.editMatch);
  if (!selected) return;
  matchSelect.value = selected.id;
  if (assignMatch) assignMatch.value = selected.id;
  if (resultMatch) resultMatch.value = selected.id;
  fillMatchForm(selected, { scroll: true });
  renderTournament();
});

function rowAssignment(teamId) {
  const row = assignRows && assignRows.querySelector(`tr[data-team-row="${teamId}"]`);
  if (!row) return null;
  const room = row.querySelector("[data-assign-room]").value;
  const slot = row.querySelector("[data-assign-slot]").value;
  return { room: room, slot: slot };
}

assignSearch && assignSearch.addEventListener("input", () => {
  assignSearchText = assignSearch.value || "";
  renderAssignRows();
});
assignAllMatches && assignAllMatches.addEventListener("change", () => { renderAssignRows(); });

assignRows && assignRows.addEventListener("click", async (event) => {
  const saveButton = event.target.closest("[data-assign-save]");
  if (saveButton) {
    const match = currentAssignMatch();
    const pick = rowAssignment(saveButton.dataset.assignSave);
    if (!match || !pick) return;
    saveButton.disabled = true;
    const result = await api("match-assign", {
      matchId: match.id, teamId: saveButton.dataset.assignSave,
      room: pick.room, slot: pick.slot,
      allMatches: !!(assignAllMatches && assignAllMatches.checked)
    });
    saveButton.disabled = false;
    if (!result.ok) return toast(result.error + (result.hint ? " " + result.hint : ""), "error");
    toast(result.message || "Team assigned.", "ok");
    await loadTournament();
    return;
  }

  const transferButton = event.target.closest("[data-transfer]");
  if (transferButton) {
    const match = currentAssignMatch();
    const pick = rowAssignment(transferButton.dataset.transfer);
    if (!match || !pick) return;
    const reason = window.prompt("Why is this team being moved? The reason is kept in the audit log.", "") || "";
    if (!reason.trim()) return toast("A transfer needs a reason.", "error");
    const result = await api("room-transfer", {
      matchId: match.id, teamId: transferButton.dataset.transfer,
      room: pick.room, slot: pick.slot, reason: reason.trim(),
      allMatches: !!(assignAllMatches && assignAllMatches.checked)
    });
    if (!result.ok) return toast(result.error, "error");
    toast(result.message || "Team transferred.", "ok");
    await loadTournament();
  }
});

assignAuto && assignAuto.addEventListener("click", async () => {
  const match = currentAssignMatch();
  if (!match) return toast("Pick a match first.", "error");
  if (!confirm("Seat every unassigned approved team in " + match.id + "? Teams that already have a seat are never moved.")) return;
  assignAuto.disabled = true;
  const result = await api("room-auto-assign", {
    matchId: match.id, allMatches: !!(assignAllMatches && assignAllMatches.checked)
  });
  assignAuto.disabled = false;
  if (!result.ok) return toast(result.error, "error");
  toast(result.message || "Free seats allocated.", "ok");
  await loadTournament();
});

cleanupRun && cleanupRun.addEventListener("click", async () => {
  const names = (cleanupNames.value || "").split(",").map((name) => name.trim()).filter(Boolean);
  const prefix = (cleanupPrefix.value || "").trim();
  const reason = (cleanupReason.value || "").trim();

  if (!names.length && !prefix) return toast("Name the teams to remove, or give a prefix of four or more characters.", "error");
  if (!reason) return toast("Write why these teams are being removed.", "error");

  const list = names.length ? names.join(", ") : "every team starting with \"" + prefix + "\"";
  askConfirm(
    "Remove test teams?",
    "This permanently deletes " + list + " from Registrations. Seats are withdrawn and the deletion is audited; teams with a result or penalty are kept.",
    "Remove teams",
    async () => {
      cleanupRun.disabled = true;
      const result = await api("team-cleanup", {
        names: names, prefix: prefix, reason: reason, confirm: true
      });
      cleanupRun.disabled = false;
      if (!result.ok) return toast(result.error, "error");
      if (cleanupNote) {
        cleanupNote.textContent = result.removedCount + " removed, " + result.seatCount +
          " seat(s) withdrawn, " + result.remaining + " registration(s) left." +
          (result.skipped.length ? " Kept: " + result.skipped.map((row) => row.teamName).join(", ") + "." : "");
      }
      cleanupNames.value = "";
      cleanupPrefix.value = "";
      cleanupReason.value = "";
      toast(result.message || "Test teams removed.", "ok");
      await load();
      await loadTournament();
    }
  );
});

assignBtn && assignBtn.addEventListener("click", async () => {
  if (!state.tournament) return;
  const matchId = assignMatch.value;
  const room = roomCode(assignRoom.value);
  const teamId = assignTeam.value;
  const option = assignTeam.options[assignTeam.selectedIndex];
  const teamName = option ? option.textContent.trim() : "This team";
  if (!teamId) return toast("Pick an approved team first.", "error");

  const match = matchById(matchId);
  const seated = roomSeats(match, room).find((team) => team.teamId === teamId);
  if (seated) {
    return toast("This team is already assigned to " + roomShareName(room) + " — Slot " + seated.slot + ".", "error");
  }
  const elsewhere = ((match && match.teams) || []).find((team) => team.teamId === teamId);
  if (elsewhere) {
    return toast("This team is already assigned to " + roomShareName(elsewhere.room) + " — Slot " + elsewhere.slot + ".", "error");
  }

  assignBtn.disabled = true;
  const result = await api("match-assign", {
    matchId: matchId, teamId: teamId, room: room, slot: assignSlot.value,
    allMatches: !!(assignAllMatches && assignAllMatches.checked)
  });
  assignBtn.disabled = false;
  if (!result.ok) return toast(result.error + (result.hint ? " " + result.hint : ""), "error");
  toast(result.message || "Team assigned.", "ok");
  assignSlot.value = "";
  await loadTournament();
});

roomPanelsEl && roomPanelsEl.addEventListener("input", (event) => {
  const form = event.target.closest(".room-cred");
  if (form) roomFormTouched[form.dataset.room] = true;
});

/* One delegated handler covers every room panel, including rooms created after
   the page was opened (C, D, E…). */
async function saveRoomPanel(form, confirmed) {
  const match = currentMatch();
  if (!match) return;
  const code = form.dataset.room;
  const field = (name) => {
    const node = form.querySelector('[data-room-field="' + name + '"]');
    return node ? node.value : undefined;
  };
  const payload = {
    matchId: match.id, room: code,
    roomId: field("roomId"), roomPassword: field("roomPassword"),
    releaseAt: field("releaseAt"),
    map: field("map"), scheduledAt: field("scheduledAt"), status: field("status")
  };
  if (confirmed) {
    payload.confirmMapChange = true;
    payload.mapReason = field("mapReason") || "confirmed in the dashboard";
  }
  const result = await api("room-save", payload);
  if (!result.ok && result.code === "MAP") {
    if (!confirm(result.error + "\n\nChange the map anyway?")) return;
    return saveRoomPanel(form, true);
  }
  if (!result.ok) return toast(result.error, "error");
  roomFormTouched[code] = false;
  toast(result.message || (roomShareName(code) + " saved."), "ok");
  await loadTournament();
}

roomPanelsEl && roomPanelsEl.addEventListener("submit", (event) => {
  const form = event.target.closest(".room-cred");
  if (!form) return;
  event.preventDefault();
  saveRoomPanel(form, false);
});

roomPanelsEl && roomPanelsEl.addEventListener("click", async (event) => {
  const copyButton = event.target.closest("[data-room-copy]");
  if (copyButton) {
    const match = currentMatch();
    if (!match) return;
    const code = copyButton.dataset.roomCopy;
    return copyChart(slotListText(match, code), roomShareName(code) + " slot list copied.");
  }
  const shareButton = event.target.closest("[data-room-share]");
  if (shareButton) {
    const match = currentMatch();
    if (!match) return;
    const code = shareButton.dataset.roomShare;
    return shareWhatsApp(slotListText(match, code), "There is no slot list to share yet.");
  }
  const removeButton = event.target.closest("[data-unseat]");
  if (removeButton) {
    const match = currentMatch();
    if (!match) return;
    const row = removeButton.closest("tr");
    const name = row && row.querySelector(".cell-team") ? row.querySelector(".cell-team").textContent.trim() : "This team";
    if (!confirm("Remove " + name + " from " + match.id + " " + roomShareName(removeButton.dataset.unseatRoom) + "? The slot becomes free.")) return;
    const result = await api("match-unassign", {
      matchId: match.id, teamId: removeButton.dataset.unseat, room: removeButton.dataset.unseatRoom
    });
    if (!result.ok) return toast(result.error, "error");
    toast(result.message || "Team removed.", "ok");
    await loadTournament();
  }
});

matchSelect && matchSelect.addEventListener("change", () => { renderTournament(); });
assignMatch && assignMatch.addEventListener("change", () => {
  matchSelect.value = assignMatch.value;
  renderTournament();
});
assignRoom && assignRoom.addEventListener("change", () => { renderSlotList(currentAssignMatch(), roomCode(assignRoom.value)); });
matchStage && matchStage.addEventListener("change", () => { matchFormTouched = true; });
matchMap && matchMap.addEventListener("change", () => { matchFormTouched = true; });
matchWhen && matchWhen.addEventListener("input", () => { matchFormTouched = true; });
matchStatus && matchStatus.addEventListener("change", () => { matchFormTouched = true; });
matchNotes && matchNotes.addEventListener("input", () => { matchFormTouched = true; });
slotRefresh && slotRefresh.addEventListener("click", () => loadTournament());
el("tournamentRefresh") && el("tournamentRefresh").addEventListener("click", () => { load(); loadTournament(); });

matchForm && matchForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const result = await api("match-save", {
    matchId: matchSelect.value, map: matchMap.value, stage: matchStage.value,
    scheduledAt: matchWhen.value, status: matchStatus.value, notes: matchNotes.value
  });
  if (!result.ok) return toast(result.error, "error");
  matchFormTouched = false;
  toast(result.message || "Match saved.", "ok");
  await loadTournament();
});

[["roomACopy", "A"], ["roomBCopy", "B"]].forEach(([id, code]) => {
  const button = el(id);
  button && button.addEventListener("click", () => {
    const match = currentMatch();
    if (!match) return;
    copyChart(slotListText(match, code), roomShareName(code) + " slot list copied.");
  });
});
[["roomAShare", "A"], ["roomBShare", "B"]].forEach(([id, code]) => {
  const button = el(id);
  button && button.addEventListener("click", () => {
    const match = currentMatch();
    if (!match) return;
    shareWhatsApp(slotListText(match, code), "There is no slot list to share yet.");
  });
});
slotListCopy && slotListCopy.addEventListener("click", () => {
  const match = currentAssignMatch();
  if (!match) return toast("There is no room selected yet.", "error");
  copyChart(slotListText(match, roomCode(assignRoom.value)), "Slot list copied. Paste it into WhatsApp.");
});
slotListShare && slotListShare.addEventListener("click", () => {
  const match = currentAssignMatch();
  if (!match) return toast("There is no room selected yet.", "error");
  shareWhatsApp(slotListText(match, roomCode(assignRoom.value)), "There is no slot list to share yet.");
});
slotListAll && slotListAll.addEventListener("click", () => {
  if (!state.tournament) return;
  const text = visibleMatches().map((match) => (match.rooms || [])
    .map((panel) => slotListText(match, panel.room)).join("\n\n")).join("\n\n————————————\n\n");
  copyChart(text, "Every room's slot list copied.");
});
scheduleCopy && scheduleCopy.addEventListener("click", () => {
  if (!state.tournament) return;
  copyChart(scheduleShareText(visibleMatches()), "Match schedule copied.");
});
scheduleShare && scheduleShare.addEventListener("click", () => {
  if (!state.tournament) return;
  shareWhatsApp(scheduleShareText(visibleMatches()), "There is no schedule to share yet.");
});

/* --------------------------- result grid -------------------------- */

roomResultRows && roomResultRows.addEventListener("input", () => {
  resultGridDirty = true;
  recalcResultGrid();
});

function collectResultRows() {
  return Array.from(roomResultRows.querySelectorAll("tr[data-team-id]")).map((tr) => ({
    teamId: tr.dataset.teamId,
    placement: tr.querySelector("[data-field=placement]").value,
    kills: tr.querySelector("[data-field=kills]").value
  })).filter((row) => row.placement !== "" && row.placement !== null);
}

async function saveRoomResults(correct, reason) {
  const match = currentResultMatch();
  if (!match) return;
  const rows = collectResultRows();
  if (!rows.length) return toast("Enter at least one placement first.", "error");
  const payload = { matchId: match.id, room: roomCode(resultRoom.value), rows: rows };
  if (correct) payload.correct = true;
  if (reason) payload.reason = reason;
  const result = await api("room-result-save", payload);
  if (!result.ok && result.code === "CORRECTION") {
    if (!confirm(result.error + "\n\nSave the correction anyway? The previous values are kept in the result history.")) return;
    const reason = window.prompt("Why is this result being corrected?", "") || "";
    if (!reason.trim()) return toast("A correction needs a written reason.", "error");
    return saveRoomResults(true, reason.trim());
  }
  if (!result.ok) return toast(result.error, "error");
  toast(result.message || "Results saved.", "ok");
  resultGridDirty = false;
  await loadTournament();
}

resultSaveRoom && resultSaveRoom.addEventListener("click", () => saveRoomResults(false));
[["resultSubmit", "APPROVED"], ["resultVerify", "VERIFIED"], ["resultPublish", "PUBLISHED"], ["resultUnpublish", "APPROVED"]].forEach(([id, status]) => {
  const button = el(id);
  button && button.addEventListener("click", async () => {
    const match = currentResultMatch();
    if (!match) return;
    if (status === "PUBLISHED" && !confirm("Publish " + match.id + " " + roomShareName(resultRoom.value) + " results to the website?")) return;
    const result = await api("room-result-status", {
      matchId: match.id, room: roomCode(resultRoom.value), status: status,
      unpublish: id === "resultUnpublish"
    });
    if (!result.ok) return toast(result.error, "error");
    toast(result.message || "Room status saved.", "ok");
    await loadTournament();
  });
});

resultStage && resultStage.addEventListener("change", () => { renderBoards(); });
resultMatch && resultMatch.addEventListener("change", () => {
  matchSelect.value = resultMatch.value;
  renderResultGrid(true);
  renderBoards();
});
resultRoom && resultRoom.addEventListener("change", () => {
  renderResultGrid(true);
  renderBoards();
});

evidenceUpload && evidenceUpload.addEventListener("click", () => {
  const match = currentResultMatch();
  const file = evidenceFile && evidenceFile.files && evidenceFile.files[0];
  if (!match) return toast("Pick a match first.", "error");
  if (!file) return toast("Choose a referee photo first.", "error");
  if (!/^image\/(png|jpeg|webp)$/.test(file.type)) return toast("Evidence must be a PNG, JPEG or WebP image.", "error");
  if (file.size > 1572864) return toast("Evidence must be 1.5 MB or smaller.", "error");
  const reader = new FileReader();
  reader.onload = async () => {
    const base64 = String(reader.result || "").split(",").pop() || "";
    evidenceUpload.disabled = true;
    const result = await api("result-evidence", {
      matchId: match.id, room: roomCode(resultRoom.value), fileName: file.name,
      mimeType: file.type, dataBase64: base64
    });
    evidenceUpload.disabled = false;
    if (!result.ok) return toast(result.error, "error");
    toast(result.message || "Evidence attached.", "ok");
    if (evidenceFile) evidenceFile.value = "";
    await loadTournament();
  };
  reader.readAsDataURL(file);
});

resultCopyRoom && resultCopyRoom.addEventListener("click", () => {
  const match = currentResultMatch();
  if (!match) return;
  const text = roomResultText(match, roomCode(resultRoom.value));
  if (!text) return toast("No verified results in this room yet.", "error");
  copyChart(text, "Room result chart copied.");
});
resultShareRoom && resultShareRoom.addEventListener("click", () => {
  const match = currentResultMatch();
  if (!match) return;
  const text = roomResultText(match, roomCode(resultRoom.value));
  if (!text) return toast("No verified results in this room yet.", "error");
  shareWhatsApp(text);
});
stageCopy && stageCopy.addEventListener("click", () => {
  const text = stageBoardText(resultStage.value || "QUALIFIER");
  if (!text) return toast("No verified results for this stage yet.", "error");
  copyChart(text, "Stage leaderboard copied.");
});
stageShare && stageShare.addEventListener("click", () => {
  const text = stageBoardText(resultStage.value || "QUALIFIER");
  if (!text) return toast("No verified results for this stage yet.", "error");
  shareWhatsApp(text);
});

function roomResultText(match, code) {
  const panel = roomPanel(match, code);
  const rows = (panel && panel.leaderboard) || [];
  if (!rows.length) return "";
  const lines = ["🏆 QQGPT FREE FIRE TOURNAMENT", "", "MATCH: " + match.id, "ROOM: " + roomShareName(code), ""];
  rows.forEach((row) => {
    const medal = row.rank === 1 ? "🥇" : row.rank === 2 ? "🥈" : row.rank === 3 ? "🥉" : "";
    lines.push((medal ? medal + " " : "") + "#" + row.rank + " — " + row.teamName + " — " +
      row.kills + " Kills — " + row.total + " Points");
  });
  return lines.join("\n");
}

function stageBoardText(stage) {
  const board = ((state.tournament && state.tournament.stageBoards) || {})[stage] || { rows: [], final: false };
  if (!board.rows || !board.rows.length) return "";
  const lines = ["🏆 QQGPT FREE FIRE TOURNAMENT", "", stageShareName(stage) + " — OVERALL " + (board.final ? "FINAL" : "PROVISIONAL"), ""];
  board.rows.forEach((row) => {
    lines.push("#" + row.rank + " — " + row.teamName + " — " + row.kills + " Kills — " + row.total + " Points");
  });
  lines.push("", board.final ? "Final standings." : "Provisional standings — results are still being verified.");
  return lines.join("\n");
}

/* The tournament settings panel used to write scoring with no confirmation and
   no audit trail. It now sends the same confirmation the rulebook panel needs. */
async function saveScoring(confirmed, reason) {
  const payload = {
    fee: feeInput.value, maxTeams: maxTeamsInput.value,
    killPoints: killPointsInput.value, placementPoints: placementPointsInput.value,
    tieBreakers: tieBreakersInput ? tieBreakersInput.value : "total,kills,placement"
  };
  if (confirmed) {
    payload.confirmScoring = true;
    payload.reason = reason;
  }
  const result = await api("settings-set", payload);
  if (!result.ok && result.code === "CONFIRM") {
    const written = window.prompt(result.error + "\n\nReason for the change:", "") || "";
    if (!written.trim()) return toast("A scoring change needs a written reason.", "error");
    return saveScoring(true, written.trim());
  }
  if (!result.ok) return toast(result.error, "error");
  toast(result.scoringChanged
    ? "Scoring updated. The previous values and the reason are in the audit log."
    : "Tournament settings saved.", "ok");
  loadSettings();
  await loadTournament();
}

scoringSave && scoringSave.addEventListener("click", () => saveScoring(false));

/* --------------------------- qualifiers --------------------------- */

qualifierBoardRows && qualifierBoardRows.addEventListener("change", (event) => {
  const box = event.target.closest("[data-qualifier-toggle]");
  if (!box || !state.tournament) return;
  const selection = qualifierSelection();
  const list = selection.selected || (selection.selected = []);
  const teamId = box.dataset.qualifierToggle;
  const at = list.findIndex((pick) => pick.teamId === teamId);
  if (box.checked && at === -1) {
    const row = ((state.tournament.overallBoard || state.tournament.leaderboard) || [])
      .find((entry) => entry.teamId === teamId) || {};
    const note = window.prompt("Note for this qualifier (optional):", "") || "";
    list.push({
      teamId: teamId, teamName: row.teamName || "", note: note.trim(),
      by: "pending", at: new Date().toISOString()
    });
  } else if (!box.checked && at !== -1) {
    list.splice(at, 1);
  }
  renderQualifiers();
});

qualifierSelectedRows && qualifierSelectedRows.addEventListener("click", (event) => {
  const button = event.target.closest("[data-qualifier-remove]");
  if (!button || !state.tournament) return;
  const selection = qualifierSelection();
  selection.selected = (selection.selected || []).filter((pick) => pick.teamId !== button.dataset.qualifierRemove);
  renderQualifiers();
});

function qualifierPayloadFromState() {
  const selection = qualifierSelection();
  return {
    limit: qualifierLimit ? qualifierLimit.value : "",
    selected: (selection.selected || []).map((pick) => ({ teamId: pick.teamId, note: pick.note || "" }))
  };
}

qualifierSave && qualifierSave.addEventListener("click", async () => {
  const result = await api("qualifier-save", qualifierPayloadFromState());
  if (!result.ok) return toast(result.error, "error");
  state.tournament.qualifiers = result;
  toast(result.message || "Qualifier selection saved.", "ok");
  renderQualifiers();
});

qualifierPublish && qualifierPublish.addEventListener("click", async () => {
  if (!qualifierConfirm || !qualifierConfirm.checked) {
    return toast("Tick the confirmation before publishing the qualifiers.", "error");
  }
  /* Save first so the published list is exactly what is on screen. */
  const saved = await api("qualifier-save", qualifierPayloadFromState());
  if (!saved.ok) return toast(saved.error, "error");
  const result = await api("qualifier-confirm", { confirm: true });
  if (!result.ok) return toast(result.error, "error");
  state.tournament.qualifiers = result;
  if (qualifierConfirm) qualifierConfirm.checked = false;
  toast(result.message || "Qualifiers published.", "ok");
  renderQualifiers();
});

qualifierUnpublish && qualifierUnpublish.addEventListener("click", async () => {
  const result = await api("qualifier-unpublish", {});
  if (!result.ok) return toast(result.error, "error");
  state.tournament.qualifiers = result;
  toast(result.message || "Qualifiers hidden.", "ok");
  renderQualifiers();
});

downloadExport = async function (dataset) {
  const result = await api("export", { dataset: dataset || "registrations", status: state.status, department: state.department, q: state.query });
  if (!result.ok) return toast(result.error, "error");
  const blob = new Blob([result.csv], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url; link.download = result.filename || "qqsgp-export.csv";
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast(result.total + " row(s) exported.", "ok");
};
exportExcel && exportExcel.addEventListener("click", async () => {
  const result = await api("export", { dataset: "registrations", format: "xlsx" });
  if (!result.ok) return toast(result.error, "error");
  const bytes = Uint8Array.from(atob(result.excel), (c) => c.charCodeAt(0));
  const blob = new Blob([bytes], { type: result.mime || "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a"); link.href = url; link.download = result.filename || "qqsgp.xlsx";
  document.body.appendChild(link); link.click(); link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
  toast("Excel workbook exported.", "ok");
});

/* ==================================================================
   RULES, SCORING AND PENALTIES
   ------------------------------------------------------------------
   One panel, one source of truth: the values saved here are the values the
   public rulebook prints and the scoring engine uses. A penalty is a record,
   not an edit of a stored result, so it can never be applied twice.
   ================================================================== */

const rulesStateEl = el("rulesState");
const rulesVersionChip = el("rulesVersionChip");
const rulesGameText = el("rulesGameText");
const rulesCollegeText = el("rulesCollegeText");
const rulesPlacement = el("rulesPlacement");
const rulesKill = el("rulesKill");
const rulesPenaltyScale = el("rulesPenaltyScale");
const rulesConfirmWrap = el("rulesConfirmWrap");
const rulesConfirmScoring = el("rulesConfirmScoring");
const rulesReasonWrap = el("rulesReasonWrap");
const rulesReason = el("rulesReason");
const rulesSaveBtn = el("rulesSave");
const rulesPublishBtn = el("rulesPublish");
const rulesMessage = el("rulesMessage");
const penaltyForm = el("penaltyForm");
const penaltyMatch = el("penaltyMatch");
const penaltyTeam = el("penaltyTeam");
const penaltyType = el("penaltyType");
const penaltyReason = el("penaltyReason");
const penaltyNoteInput = el("penaltyNote");
const penaltyEvidence = el("penaltyEvidence");
const penaltyPointsInput = el("penaltyPoints");
const penaltyWarning = el("penaltyWarning");
const penaltyRowsEl = el("penaltyRows");
const penaltyMessage = el("penaltyMessage");

state.rules = null;
state.rulesTeams = [];

function rulesSay(message, kind) {
  if (!rulesMessage) return;
  rulesMessage.textContent = message || "";
  rulesMessage.dataset.kind = kind || "";
}

function penaltySay(message, kind) {
  if (!penaltyMessage) return;
  penaltyMessage.textContent = message || "";
  penaltyMessage.dataset.kind = kind || "";
}

function fillRulesForm(rules) {
  if (!rules) return;
  rulesGameText.value = rules.gameText || "";
  rulesCollegeText.value = rules.collegeText || "";
  rulesPlacement.value = rules.scoring && rules.scoring.placementPoints
    ? rules.scoring.placementPoints.join(", ") : "";
  rulesKill.value = rules.scoring ? rules.scoring.killPoints : 1;
  rulesPenaltyScale.value = rules.penaltyScaleText || "";
  if (rulesVersionChip) {
    rulesVersionChip.textContent = "Rules v" + (rules.version || "1");
  }
  /* Changing scoring while results exist needs a deliberate confirmation. */
  const needsConfirm = Number(rules.resultsRecorded) > 0;
  if (rulesConfirmWrap) rulesConfirmWrap.hidden = !needsConfirm;
  if (rulesStateEl) {
    rulesStateEl.textContent = needsConfirm
      ? "Results have been recorded, so a scoring change needs the confirmation below."
      : "The published rulebook, the scoring and the penalty scale.";
  }
}

function penaltyMatchOptions() {
  if (!penaltyMatch) return;
  const matches = (state.tournament && state.tournament.matches) || [];
  penaltyMatch.innerHTML = matches
    .map((match) => '<option value="' + escapeHtml(match.id) + '">' +
      escapeHtml(match.id) + (match.stage ? " · " + escapeHtml(match.stage) : "") +
      "</option>")
    .join("") || '<option value="">No matches configured</option>';
}

function penaltyTeamOptions() {
  if (!penaltyTeam) return;
  const current = penaltyTeam.value;
  const teams = state.rulesTeams || [];
  penaltyTeam.innerHTML = teams
    .map((team) => '<option value="' + escapeHtml(team.id) + '">' +
      escapeHtml(team.teamName) + "</option>")
    .join("") || '<option value="">No teams available</option>';
  if (current) penaltyTeam.value = current;
}

function renderPenalties(list) {
  if (!penaltyRowsEl) return;
  const rows = (list && list.penalties) || [];
  if (!rows.length) {
    penaltyRowsEl.innerHTML = '<tr><td colspan="9">No penalties recorded.</td></tr>';
    return;
  }
  penaltyRowsEl.innerHTML = rows.map((row) => {
    const voided = row.status === "VOID";
    const actions = (voided ? ""
      : '<button class="btn btn-ghost btn-sm" type="button" data-void="' +
        escapeHtml(row.id) + '">Void</button>') +
      '<button class="btn btn-ghost btn-sm" type="button" data-notice="' +
      escapeHtml(row.id) + '">Team notice</button>';
    return "<tr" + (voided ? ' class="is-muted"' : "") + ">" +
      "<td>" + escapeHtml(row.timestampLabel || "—") + "</td>" +
      "<td>" + escapeHtml(row.matchId) + "</td>" +
      '<td class="cell-team">' + escapeHtml(row.teamName) + "</td>" +
      "<td>" + escapeHtml(row.misconduct) + "</td>" +
      "<td>" + escapeHtml(row.reason) + "</td>" +
      "<td><b>" + (voided ? "—" : "-" + row.points) + "</b></td>" +
      "<td>" + escapeHtml(row.status) + (row.warning ? " · warned" : "") + "</td>" +
      "<td>" + escapeHtml(row.createdBy || "—") + "</td>" +
      '<td class="cell-actions">' + actions + "</td></tr>";
  }).join("");
}

async function loadRules(options) {
  if (!rulesGameText) return;
  const opts = options || {};
  const [rules, teams, penalties] = await Promise.all([
    api("rules-get"),
    api("teams"),
    api("penalty-list")
  ]);

  if (rules.ok) {
    state.rules = rules;
    fillRulesForm(rules);
  } else if (!opts.silent) {
    rulesSay(rules.error || "The rulebook could not be read.", "error");
  }

  if (teams.ok) {
    state.rulesTeams = teams.teams || [];
    penaltyTeamOptions();
  }
  penaltyMatchOptions();
  if (penalties.ok) renderPenalties(penalties);

  const manage = can("rules.manage");
  [rulesSaveBtn, rulesPublishBtn, el("penaltySave")].forEach((button) => {
    if (button) button.disabled = !manage;
  });
}

async function saveRules(publish) {
  if (!can("rules.manage")) return toast("Your account cannot change the rulebook.", "error");

  rulesSaveBtn.disabled = true;
  rulesPublishBtn.disabled = true;
  const result = await api("rules-save", {
    gameText: rulesGameText.value,
    collegeText: rulesCollegeText.value,
    placementPoints: rulesPlacement.value,
    killPoints: rulesKill.value,
    penaltyScaleText: rulesPenaltyScale.value,
    publish: publish === true,
    confirmScoring: !!(rulesConfirmScoring && rulesConfirmScoring.checked),
    reason: rulesReason ? rulesReason.value : ""
  });
  rulesSaveBtn.disabled = false;
  rulesPublishBtn.disabled = false;

  if (!result.ok) {
    if (result.code === "CONFIRM") {
      if (rulesConfirmWrap) rulesConfirmWrap.hidden = false;
      if (rulesReasonWrap) rulesReasonWrap.hidden = false;
    }
    rulesSay(result.error, "error");
    return toast(result.error, "error");
  }

  state.rules = result.rules;
  fillRulesForm(result.rules);
  rulesSay(publish
    ? "Rulebook published as version " + result.version + ". New registrations accept this version."
    : "Saved. Publish the rulebook to make it the version new registrations accept.", "ok");
  toast(publish ? "Rulebook published." : "Rulebook saved.", "ok");
  await loadRules({ silent: true });
}

rulesSaveBtn && rulesSaveBtn.addEventListener("click", () => saveRules(false));
rulesPublishBtn && rulesPublishBtn.addEventListener("click", () => saveRules(true));

penaltyForm && penaltyForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!can("rules.manage")) return toast("Your account cannot record penalties.", "error");
  if (!penaltyTeam.value) return penaltySay("Choose the team this penalty applies to.", "error");
  if (!penaltyReason.value.trim()) return penaltySay("Write the reason shown to the team.", "error");

  const result = await api("penalty-save", {
    matchId: penaltyMatch.value,
    teamId: penaltyTeam.value,
    misconduct: penaltyType.value,
    reason: penaltyReason.value,
    points: Number(penaltyPointsInput.value || 0),
    warning: !!(penaltyWarning && penaltyWarning.checked),
    note: penaltyNoteInput.value,
    evidence: penaltyEvidence.value
  });

  if (!result.ok) {
    penaltySay(result.error, "error");
    return toast(result.error, "error");
  }

  renderPenalties(result.penalty);
  penaltySay("Penalty recorded. That match's score and the leaderboard now use it.", "ok");
  toast("Penalty recorded.", "ok");
  penaltyReason.value = "";
  penaltyNoteInput.value = "";
  penaltyEvidence.value = "";
  penaltyType.value = "";
  if (penaltyWarning) penaltyWarning.checked = false;
  penaltyPointsInput.value = "0";
  /* Re-read the boards so the deducted score is visible immediately. */
  loadTournament({ silent: true });
});

penaltyRowsEl && penaltyRowsEl.addEventListener("click", async (event) => {
  const voidButton = event.target.closest("[data-void]");
  if (voidButton) {
    if (!can("rules.manage")) return toast("Your account cannot change penalties.", "error");
    const result = await api("penalty-void", {
      id: voidButton.dataset.void,
      reason: "voided from the dashboard"
    });
    if (!result.ok) return toast(result.error, "error");
    renderPenalties(result.penalty);
    toast("Penalty voided. Its deduction is removed.", "ok");
    loadTournament({ silent: true });
    return;
  }

  const noticeButton = event.target.closest("[data-notice]");
  if (noticeButton) {
    const result = await api("penalty-notice", { id: noticeButton.dataset.notice });
    if (!result.ok) return toast(result.error, "error");
    /* Nothing is sent automatically: the organiser copies the wording and
       sends it, so a penalty is never announced to a team by accident. */
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(result.message).catch(() => null);
    }
    toast("Penalty notice copied for " + result.team + ". Send it to the team leader.", "ok");
  }
});

