/*
  ================================================================
  QQGPT FREE FIRE TOURNAMENT — REGISTRATION BACKEND
  Quli Qutub Shah Government Polytechnic
  ================================================================

  WHAT THIS SCRIPT DOES
  ---------------------
  • Receives team registrations from the website (doPost).
  • Stores every team as one clean row in the "Registrations" sheet.
  • Runs the verified online payment: YouPI PG sessions, server-side status
    reads with the merchant key, and a review queue for payments the gateway
    could not confirm strongly enough.
  • Keeps the entry fee in the "Settings" tab and snapshots it per team.
  • Serves live counters and the public fee (doGet ?action=stats / config).
  • Serves the organiser dashboard: accounts, audit, notifications, matches.
  • Formats the sheet automatically so it looks organised, not messy.

  SETUP (do this once)
  --------------------
  1. Open your Google Sheet.
  2. Extensions -> Apps Script.
  3. Delete everything and paste this whole file.
  4. Optional: put your email in CONFIG.ORGANIZER_EMAIL.
  5. Optional: set CONFIG.MAX_TEAMS to limit team slots (0 = no limit).
  6. Click Deploy -> Manage deployments -> edit (pencil) the existing
     deployment -> Version: New version -> Deploy.
     (Use "New version" on the SAME deployment so the website URL
      stays the same and you do not have to edit script.js.)
  7. Open the sheet and reload it. The "Tournament" menu appears.

  Online payment stays OFF until the YouPI Script Properties exist, and cash
  registrations keep working meanwhile. See PAYMENTS.md for the properties,
  the verification model and the honest limits of a self-hosted gateway.

  IMPORTANT
  ---------
  After pasting an update you must deploy a NEW VERSION, otherwise the
  website keeps talking to the old code and the counters stay as dashes.
  ================================================================
*/

var CONFIG = {
  // Tab that holds the registrations. Created automatically if missing.
  SHEET_NAME: 'Registrations',

  // Leave '' when this script is bound to the sheet (normal case).
  // Paste a spreadsheet ID here only for a standalone script.
  //
  // A web app deployed as "Execute as me / Anyone" has NO active spreadsheet,
  // so getActiveSpreadsheet() returns null there and the ID has to come from
  // somewhere. Pinning it in this file would put the sheet's ID in a public
  // repository, so it is read from the script_id Script Property instead -- see
  // sheetId_() below and ADMIN.md for the one-line setup. This also means a
  // fresh copy of this file can be deployed without editing anything.
  SHEET_ID: '',
  SHEET_ID_PROPERTY: 'sheet_id',

  // Optional: receive an email for every registration.
  ORGANIZER_EMAIL: '',

  // Default maximum number of active teams. The organiser can change this in
  // Settings (max_teams); 0 means no limit. Rejected rows never count.
  MAX_TEAMS: 60,

  // How long the website counter may reuse a cached result (seconds).
  STATS_CACHE_SECONDS: 20,

  // How long a submission waits for its turn before giving up.
  LOCK_TIMEOUT_MS: 15000,

  // --- Admin dashboard ---------------------------------------------
  // The dashboard key lives in Script Properties, never in this file and never
  // in the published website. Run setupAdminKey() once from the editor (see
  // ADMIN.md) and paste the value it prints into the dashboard once.
  ADMIN_KEY_PROPERTY: 'admin_key',
  // Wrong keys allowed before the dashboard is locked out for a while.
  ADMIN_MAX_FAILS: 8,
  ADMIN_LOCK_SECONDS: 600,
  ADMIN_PAGE_SIZE: 25,
  ADMIN_NOTE_LIMIT: 500,

  // --- Entry fee -----------------------------------------------------
  // ₹100 per TEAM is only the DEFAULT. The live fee comes from the Settings
  // tab (entry_fee), which the organiser dashboard writes, so it lives in one
  // place: the sheet. Whatever the fee is at the moment a team registers is
  // copied onto that row, so a later change never rewrites an older team's fee.
  TEAM_FEE: 100,
  // --- Online payments ---------------------------------------------
  // YouPI PG is the only online gateway. Its credentials live in Script
  // Properties, never in this file, the repository or the published site.
  // See PAYMENTS.md for the exact setup and the honest limits of its
  // verification.
  // The merchant key is the merchant's webhook secret, which YouPI also accepts
  // as X-Merchant-Key on the merchant API. It never reaches the browser.
  YOUPI_BASE_URL_PROPERTY: 'youpi_base_url',
  YOUPI_MERCHANT_ID_PROPERTY: 'youpi_merchant_id',
  YOUPI_MERCHANT_KEY_PROPERTY: 'youpi_merchant_key',
  // YouPI reports how it decided a payment arrived:
  //   0 = unverified, 1 = bank SMS observed, 2 = SMS + Gmail (dual) observed.
  // Anything below this level is held for an organiser instead of registering
  // a team, because the gateway itself says that is not conclusive.
  YOUPI_MIN_VERIFICATION_PROPERTY: 'youpi_min_verification_level',
  YOUPI_DEFAULT_MIN_VERIFICATION: 2,

  PAYMENT_CURRENCY: 'INR',
  // A QR is only useful for a short while; an abandoned draft must expire so
  // the sheet does not fill with dead payment attempts.
  PAYMENT_DRAFT_TTL_MINUTES: 30,
  PAYMENT_SETTINGS_SHEET: 'Settings',
  PAYMENT_DRAFT_SHEET: 'PaymentDrafts',

  // --- Tournament operations ---------------------------------------
  // These tabs are created automatically and are append-only in spirit: a
  // match assignment is withdrawn by changing its state, never by deleting the
  // row, and a published result is kept for the record.
  MATCH_SHEET_NAME: 'Matches',
  MATCH_TEAM_SHEET_NAME: 'MatchTeams',
  RESULT_SHEET_NAME: 'Results',
  ROOM_SHEET_NAME: 'TournamentRooms',
  EVIDENCE_SHEET_NAME: 'Evidence',
  // Every overwritten result keeps its before/after here. A correction never
  // erases what the result used to be.
  RESULT_HISTORY_SHEET_NAME: 'ResultHistory',
  // The ONE place the tournament's match numbers live. The tournament plays
  // at most six matches, so M7 must never exist: the dashboard lists this
  // list only, and no code path appends an id to it.
  MATCH_IDS: ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'],
  // Every match is played in rooms of 12 slots. Rooms are created from the
  // number of approved teams (one per 12, at least one), so a 36-team field is
  // Room A, B and C. This is only the hard ceiling: A..MAX_ROOMS.
  MATCH_ROOMS: ['A', 'B'],
  MAX_ROOMS: 8,
  DEFAULT_MATCH_COUNT: 6,
  // A referee photo is optional evidence, never required to save a result.
  EVIDENCE_MAX_BYTES: 1572864,
  EVIDENCE_FOLDER: 'QQGPT Referee Evidence',
  DEFAULT_PLACEMENT_POINTS: [12, 9, 8, 7, 6, 5, 4, 3, 2, 1],
  DEFAULT_KILL_POINTS: 1,
  // Match times are always written and displayed in Indian Standard Time,
  // regardless of the Apps Script project's own timezone setting.
  TIMEZONE: 'Asia/Kolkata',
  // The order can be changed in the dashboard. Every key must still be used.
  DEFAULT_TIE_BREAKERS: ['total', 'kills', 'placement'],

  // --- Rules, scoring and misconduct penalties ----------------------
  // The sample six-match map rotation. The Matches tab is still the source of
  // truth once a row exists: these only seed a new tournament and are what the
  // rulebook falls back to.
  DEFAULT_MAP_ROTATION: {
    M1: 'Bermuda', M2: 'NeXTerra', M3: 'Kalahari',
    M4: 'Solara', M5: 'Alpine', M6: 'Purgatory'
  },
  // Published rules version. Bumped only when an organiser publishes an
  // approved change, and copied onto every registration that accepts them.
  DEFAULT_RULES_VERSION: 1,
  // One row per confirmed misconduct. Penalties are separate records, never a
  // silent edit of a stored result, so the same deduction cannot be applied
  // twice: the board reads the sum of ACTIVE penalties for that match and team.
  PENALTY_SHEET_NAME: 'Penalties',
  PENALTY_MAX_POINTS: 100,

  // --- WhatsApp notifications (optional) ---------------------------
  // Credentials are NOT here. They live in Script Properties, so they are
  // never in this file, the repository or the published website. The exact
  // property names and setup steps are in WHATSAPP.md.
  NOTIF_SHEET_NAME: 'Notifications',
  WHATSAPP_MAX_ATTEMPTS: 3,
  WHATSAPP_RETRY_BACKOFF_SECONDS: 60,
  WHATSAPP_PER_MINUTE_LIMIT: 25,
  WHATSAPP_ANNOUNCE_MAX: 900,

  // Two identical announcements to the same recipients inside this window are
  // the same announcement: a double click (or a hasty preview/send/preview/send)
  // cannot message the same teams twice. A deliberate reminder later gets a
  // new window and is sent again.
  WHATSAPP_ANNOUNCE_WINDOW_MINUTES: 10
};

// Column order. The website sends exactly this data; Status and Note are
// appended by this script and are never sent by a public registration.
// The payment columns were appended to the END of this list so every sheet
// written by an older version of this script keeps its data in the same
// cells. Nothing is inserted, renamed or moved.
var HEADERS = [
  'Timestamp',
  'Team Name',
  'Department',
  'Player 1 Name', 'Player 1 WhatsApp',
  'Player 2 Name', 'Player 2 WhatsApp',
  'Player 3 Name',
  'Player 4 Name',
  'Status',
  'Note',
  'WhatsApp Consent',
  'Consent At',
  'Entry Fee',
  'Payment Method',
  'Payment Status',
  'UTR / Reference',
  'Payment Note',
  'Payment Updated At',
  'Payment Updated By',
  // Appended again, never inserted: a team's verified-payment evidence is
  // recorded next to the money it describes.
  'Payment Order ID',
  'Payment ID',
  'Paid Amount',
  'Paid Currency',
  'Payment Verified At',
  'Payment Provider',
  // Appended last: a stable identity that survives edits to the team name.
  'Team ID',
  // Appended again, never inserted: which rules version this team accepted and
  // when. The backend refuses a registration that has not accepted them.
  'Rules Version', 'Rules Accepted At'
];

// Organiser workflow states. A blank status on an older row reads as PENDING.
var STATUSES = ['PENDING', 'APPROVED', 'REJECTED', 'WAITLISTED'];

// Payment method and status. These exact strings are what the sheet dropdowns
// offer, so a hand edit on a phone and a dashboard click write the same value.
var PAY = {
  NOT_SELECTED: 'NOT SELECTED',
  PENDING: 'PENDING',
  PENDING_VERIFICATION: 'PENDING VERIFICATION',
  PAID: 'PAID',
  NEEDS_REVIEW: 'NEEDS REVIEW',
  REJECTED: 'REJECTED'
};

var PAYMENT_STATUSES = [
  PAY.NOT_SELECTED, PAY.PENDING, PAY.PENDING_VERIFICATION,
  PAY.PAID, PAY.NEEDS_REVIEW, PAY.REJECTED
];

var PAYMENT_METHODS = ['ONLINE', 'UPI', 'CASH'];

// Statuses a team may never set for itself. Only an organiser can move a
// payment to PAID — a UTR typed by a visitor proves nothing.
var PAYMENT_ORGANISER_ONLY = [PAY.PAID, PAY.NEEDS_REVIEW, PAY.REJECTED];

// A squad may register short-handed: 2 to 4 players is a valid entry.
var MIN_PLAYERS = 2;
var MAX_PLAYERS = 4;

var DEPARTMENTS = [
  'CSE — Computer Science Engineering',
  'EEE — Electrical & Electronics Engineering',
  'Mechanical Engineering',
  'Printing Technology',
  'Electronics & Communication Engineering',
  'Civil Engineering'
];

// 1-based column numbers (kept in one place so nothing drifts).
var COL = {
  TIMESTAMP: 1, TEAM: 2, DEPARTMENT: 3,
  P1: 4, P1_WA: 5, P2: 6, P2_WA: 7, P3: 8, P4: 9,
  STATUS: 10, NOTE: 11,
  CONSENT: 12, CONSENT_AT: 13,
  FEE: 14, METHOD: 15, PAY_STATUS: 16, UTR: 17, PAY_NOTE: 18,
  PAY_AT: 19, PAY_BY: 20,
  PAY_ORDER: 21, PAY_ID: 22, PAID_AMOUNT: 23, PAID_CURRENCY: 24,
  PAY_VERIFIED_AT: 25, PAY_PROVIDER: 26,
  TEAM_ID: 27,
  RULES_VERSION: 28, RULES_ACCEPTED_AT: 29
};

// Only players 1 and 2 give a WhatsApp number.
var PHONE_COLUMNS = [COL.P1_WA, COL.P2_WA];
var NAME_COLUMNS = [COL.P1, COL.P2, COL.P3, COL.P4];

var COLUMN_WIDTHS = [
  160, 170, 280, 135, 150, 135, 150, 135, 135, 110, 260, 100, 120,
  90, 120, 150, 165, 190, 160, 120,
  180, 175, 100, 100, 150, 120, 170
];

// A calm, record-like palette. The brand lime survives only as one thin rule
// under the header and on the tab. Lime text on near-black read as cheap, and
// the green-tinted stripes muddied the data instead of separating it.
var THEME = {
  headerBg: '#1f2933',
  headerText: '#ffffff',
  headerRule: '#b8ff39',
  rowEven: '#ffffff',
  rowOdd: '#f7f8fa',
  border: '#e4e7eb',
  bodyText: '#1c2430',
  tab: '#1f2933',
  duplicateBg: '#fdecec',
  duplicateText: '#b3261e'
};

// Includes the sheet name so renaming the tab can never serve stale counters.
var CACHE_KEY_STATS = 'qqsgp_stats_v2_' + CONFIG.SHEET_NAME;
var PROP_FORMATTED = 'qqsgp_sheet_format_v3';


/* ================================================================
   WEB ENTRY POINTS
   ================================================================ */

/**
 * GET requests.
 *   ?action=stats  -> live counters for the website.
 *   (no action)    -> a small health/info response.
 */
function doGet(e) {
  var action = (e && e.parameter && e.parameter.action) || 'info';

  try {
    // Meta calls this once to verify the webhook URL. It must answer the raw
    // challenge string, not JSON.
    if (action === 'webhook') {
      return whatsappWebhookVerify_(e);
    }

    if (action === 'stats') {
      return jsonResponse_(getStats_());
    }

    // Public, published-only tournament data. Draft results and room
    // credentials are never included.
    if (action === 'results') {
      return jsonResponse_(publicResults_());
    }
    if (action === 'schedule') {
      return jsonResponse_(publicSchedule_());
    }
    // The rulebook is published data, not page copy: the website renders the
    // same placement points, kill points, map rotation and penalty scale the
    // scoring engine uses.
    if (action === 'rules') {
      return jsonResponse_(rulesDoc_());
    }

    // The live entry fee and whether online payment is actually switched on.
    // The page never assumes either: it asks.
    if (action === 'config') {
      return jsonResponse_(publicConfig_());
    }

    return jsonResponse_({
      ok: true,
      service: 'QQGPT Free Fire Registration',
      status: 'running',
      endpoints: ['?action=stats', '?action=config', '?action=schedule', '?action=results', '?action=webhook', '?action=paywebhook']
    });
  } catch (error) {
    return errorResponse_('Server error: ' + messageOf_(error));
  }
}

/**
 * POST requests — a new team registration.
 * Always answers with JSON: { ok: true } or { ok: false, error: '...' }.
 */
function doPost(e) {
  // Administrative traffic arrives on the same URL but is routed first and is
  // answered only after the server checks the key. A public registration never
  // reaches any admin code, and an admin call never falls through to the
  // registration path.
  var route = (e && e.parameter && e.parameter.action) || '';

  // Delivery receipts from Meta. Authenticated by signature, never by the
  // dashboard key, and it can only update notification statuses.
  if (route === 'webhook') {
    try {
      return whatsappWebhookEvent_(e);
    } catch (error) {
      console.error('Webhook failed: ' + messageOf_(error));
      return jsonResponse_({ ok: false });
    }
  }

  if (route === 'admin') {
    try {
      return jsonResponse_(adminHandle_(e));
    } catch (error) {
      return errorResponse_('Server error: ' + messageOf_(error));
    }
  }

  // Verified online payment. The browser can open a session, ask about it and
  // cancel it; it can never tell the server that money arrived. Only the
  // gateway's own API answer can do that (see verifyYoupiPayment_).
  if (route === 'payorder') {
    try {
      return jsonResponse_(publicPaymentOrder_(e));
    } catch (error) {
      return errorResponse_('Server error: ' + messageOf_(error));
    }
  }

  if (route === 'paystatus') {
    try {
      return jsonResponse_(publicPaymentStatus_(e));
    } catch (error) {
      return errorResponse_('Server error: ' + messageOf_(error));
    }
  }

  if (route === 'paycancel') {
    try {
      return jsonResponse_(publicPaymentCancel_(e));
    } catch (error) {
      return errorResponse_('Server error: ' + messageOf_(error));
    }
  }

  // The gateway's callback is a doorbell, not evidence. Its body is read for
  // ids only, then thrown away: the session is re-fetched from YouPI with our
  // merchant key before a single cell is written.
  if (route === 'paywebhook') {
    try {
      return jsonResponse_(publicPaymentWebhook_(e));
    } catch (error) {
      console.error('Payment webhook failed: ' + messageOf_(error));
      return jsonResponse_({ ok: false });
    }
  }

  var lock = null;

  try {
    // 1. Read the body (JSON from fetch, or form-encoded payload).
    var body = readBody_(e);
    if (!body.ok) return errorResponse_(body.error);

    // 2. Validate everything before touching the sheet.
    var checked = validateRegistration_(body.value);
    if (!checked.ok) return errorResponse_(checked.error);

    // 3. One writer at a time, so two teams never collide.
    lock = LockService.getScriptLock();
    if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
      return errorResponse_('The server is busy. Please try again in a few seconds.');
    }

    var sheet = getSheet_();
    ensureHeaders_(sheet);
    ensureTeamIds_(sheet, true);

    // 4. Rules. The conflict check runs under the same lock as the write, so
    // two simultaneous submissions cannot both pass it.
    var maxTeams = maxTeams_();
    if (maxTeams > 0 && activeTeamCount_(sheet) >= maxTeams) {
      return errorResponse_('All ' + maxTeams + ' team slots are taken. Registration is closed.');
    }
    var conflict = registrationConflict_(sheet, checked.value);
    if (!conflict.ok) return errorResponse_(conflict.error);

    // 5. Write the row.
    var rowNumber = appendRegistration_(sheet, checked.value);
    refreshBodyStyles_(sheet);
    clearStatsCache_();

    var stats = collectStats_(sheet);

    lock.releaseLock();
    lock = null;

    // 6. Email the organizer (never allowed to break a registration).
    notifyOrganizer_(checked.value, rowNumber);

    // 7. Optional "entry received" WhatsApp message. Off unless the organisers
    //    switch it on, and it can never fail the registration either.
    maybeSendReceipt_(sheet, rowNumber);

    // The id is the same opaque record id the dashboard uses. Everything the
    // site is told about money is read back from the row that was just
    // written, never taken from the request.
    var newId = sheet.getRange(rowNumber, COL.TEAM_ID).getValue();
    var written = sheet.getRange(rowNumber, 1, 1, HEADERS.length).getValues()[0];
    var payment = paymentFromRow_(written);

    return jsonResponse_({
      ok: true,
      team: checked.value.teamName,
      row: rowNumber,
      teams: stats.teams,
      players: stats.players,
      id: newId,
      fee: payment.entryFee,
      payment: payment
    });

  } catch (error) {
    return errorResponse_('Server error: ' + messageOf_(error));

  } finally {
    if (lock) {
      try { lock.releaseLock(); } catch (ignored) {}
    }
  }
}


/* ================================================================
   SENDING DATA TO THE WEBSITE
   ================================================================ */

/** Live counters, cached briefly so the sheet is not hit on every page view. */
function getStats_() {
  var cache = CacheService.getScriptCache();
  var cached = cache.get(CACHE_KEY_STATS);

  if (cached) {
    try {
      return JSON.parse(cached);
    } catch (ignored) {
      // Corrupt cache entry — fall through and rebuild it.
    }
  }

  var sheet = getSheet_();
  ensureHeaders_(sheet);

  var stats = collectStats_(sheet);
  var payload = {
    ok: true,
    teams: stats.teams,
    players: stats.players,
    departments: stats.departments,
    byDepartment: stats.byDepartment,
    lastRegistration: stats.lastRegistration,
    capacity: maxTeams_(),
    slotsLeft: maxTeams_() > 0 ? Math.max(maxTeams_() - stats.teams, 0) : null,
    generatedAt: new Date().toISOString()
  };

  try {
    cache.put(CACHE_KEY_STATS, JSON.stringify(payload), CONFIG.STATS_CACHE_SECONDS);
  } catch (ignored) {
    // A cache failure must never break the response.
  }

  return payload;
}

function clearStatsCache_() {
  try {
    CacheService.getScriptCache().remove(CACHE_KEY_STATS);
  } catch (ignored) {}
}

function jsonResponse_(object) {
  return ContentService
    .createTextOutput(JSON.stringify(object))
    .setMimeType(ContentService.MimeType.JSON);
}

function errorResponse_(message) {
  return ContentService
    .createTextOutput(JSON.stringify({ ok: false, error: message }))
    .setMimeType(ContentService.MimeType.JSON);
}


/* ================================================================
   READING AND VALIDATING THE SUBMISSION
   ================================================================ */

function readBody_(e) {
  // The website sends JSON in the request body. A plain HTML form POST instead
  // arrives url-encoded, and then postData.contents holds the encoded body
  // ('payload=%7B...') while the decoded JSON shows up in e.parameter.payload.
  // Both are tried in order and the first one that parses as a JSON object
  // wins, so neither sender is told its data is unreadable.
  var candidates = [];

  if (e && e.postData && e.postData.contents) {
    candidates.push(e.postData.contents);
  }
  if (e && e.parameter && e.parameter.payload) {
    candidates.push(e.parameter.payload);
  }

  if (candidates.length === 0) return { ok: false, error: 'No data received.' };

  var parsedSomething = false;

  for (var i = 0; i < candidates.length; i++) {
    try {
      var parsed = JSON.parse(candidates[i]);
      parsedSomething = true;
      if (parsed && typeof parsed === 'object') {
        return { ok: true, value: parsed };
      }
    } catch (ignored) {
      // Not JSON — fall through and try the next candidate.
    }
  }

  // Valid JSON that is not an object (a bare number, string, boolean or null)
  // is a different mistake from an unparseable body, and reads differently.
  if (parsedSomething) return { ok: false, error: 'The submitted data is not valid.' };
  return { ok: false, error: 'The submitted data is not valid JSON.' };
}

function validateRegistration_(payload) {
  // --- Team name ---
  var teamName = cleanText_(payload.teamName);
  if (!teamName) return { ok: false, error: 'Team name is required.' };
  if (teamName.length < 2 || teamName.length > 40) {
    return { ok: false, error: 'Team name must be between 2 and 40 characters.' };
  }
  if (hasMarkup_(teamName)) {
    return { ok: false, error: 'Team name contains characters that are not allowed.' };
  }

  // --- Department ---
  var department = cleanText_(payload.department);
  if (!department) return { ok: false, error: 'Department is required.' };
  if (DEPARTMENTS.indexOf(department) === -1) {
    return { ok: false, error: 'Please choose a department from the list.' };
  }

  // --- Players ---
  // Not every squad fields a full four, so anything from 2 to 4 is accepted.
  var playerCount = (payload.members && Object.prototype.toString.call(payload.members) === '[object Array]')
    ? payload.members.length
    : -1;
  if (playerCount < MIN_PLAYERS || playerCount > MAX_PLAYERS) {
    return {
      ok: false,
      error: 'Enter between ' + MIN_PLAYERS + ' and ' + MAX_PLAYERS + ' players.'
    };
  }

  var members = [];
  for (var i = 0; i < playerCount; i++) {
    var member = payload.members[i];
    if (!member || typeof member !== 'object') {
      return { ok: false, error: 'Player ' + (i + 1) + ' details are missing.' };
    }

    var name = cleanText_(member.name);
    if (!name) {
      return { ok: false, error: 'Player ' + (i + 1) + ' name is required.' };
    }
    if (name.length < 2 || name.length > 50) {
      return { ok: false, error: 'Player ' + (i + 1) + ' name must be between 2 and 50 characters.' };
    }
    if (hasMarkup_(name)) {
      return { ok: false, error: 'Player ' + (i + 1) + ' name contains characters that are not allowed.' };
    }

    // Players 1 and 2 must give a 10-digit WhatsApp number. +91 and 91 are
    // accepted and stored as the same canonical 10 digits. A household may
    // share one number inside a team; cross-team reuse is rejected later.
    var whatsapp = '';
    if (i < 2) {
      var typedDigits = cleanText_(member.whatsapp).replace(/\D/g, '');
      whatsapp = normalizeIndianPhone_(member.whatsapp);
      if (!whatsapp) {
        if (/^0{10}$/.test(typedDigits)) {
          return { ok: false, error: 'Player ' + (i + 1) + ' WhatsApp number is not valid.' };
        }
        return { ok: false, error: 'Player ' + (i + 1) + ' WhatsApp number must be exactly 10 digits. Use +91 or 91 only as the country code.' };
      }
    }

    members.push({ name: name, whatsapp: whatsapp });
  }

  // --- Mandatory confirmation ------------------------------------------
  // The form has one checkbox: it confirms the player details, the game and
  // conduct rules, and the penalty for unauthorised changes. Only a literal
  // true counts, and it is checked here, on the server, not just in the
  // browser.
  if (payload.rulesAccepted !== true) {
    return {
      ok: false,
      error: 'Please read and accept the tournament game rules and the college ' +
        'event conduct rules before submitting.'
    };
  }

  // --- Payment choice ---------------------------------------------------
  // The website now sends the choice WITH the registration, because nothing is
  // registered until a method is picked. The field stays optional so an older
  // page (or a direct POST) still registers a team rather than failing.
  var payment = validatePaymentChoice_(payload.payment || {});
  if (!payment.ok) return { ok: false, error: payment.error };

  return {
    ok: true,
    value: {
      teamName: teamName,
      department: department,
      members: members,
      // That checkbox grants nothing beyond the confirmation above, so it is
      // never read as WhatsApp consent. A new row records NO, and a
      // payload field claiming consent cannot change that: organiser-triggered
      // messages only reach a team whose consent is already recorded on its row
      // (given separately, as older rows did).
      whatsappConsent: false,
      consentAt: '',
      rulesAccepted: true,
      rulesAcceptedAt: new Date(),
      rulesVersion: String(rulesVersion_()),
      payment: payment.value
    }
  };
}

/**
 * Turns the team's choice into the values written on the row.
 *
 *   CASH   -> PENDING. The money has not been handed over yet.
 *   ONLINE -> REFUSED. "I paid" is not evidence: a registration that claims
 *             online payment is only ever written by the verified-payment
 *             path below, after the provider confirms the money. A browser
 *             that posts ONLINE straight at this endpoint is turned away
 *             instead of being trusted.
 *   none   -> NOT SELECTED (older clients).
 */
function validatePaymentChoice_(raw) {
  var source = raw && typeof raw === 'object' ? raw : {};
  var rawText = cleanText_(source.method || (typeof raw === 'string' ? raw : ''));
  var method = normalisePaymentMethod_(rawText);

  // An empty choice is allowed: the previous website sends no payment block and
  // must keep working. Every other value must be one of the two methods.
  if (!method) {
    if (rawText) {
      return { ok: false, error: 'Choose Online or Cash to submit the entry.' };
    }
    return {
      ok: true,
      value: { method: '', status: PAY.NOT_SELECTED, utr: '', note: '', by: '' }
    };
  }

  if (method === 'ONLINE') {
    return {
      ok: false,
      error: 'Gateway payment has to be completed through the payment step, after the ' +
        'provider confirms it. Nothing was submitted. Choose UPI or Cash instead.'
    };
  }

  if (method === 'UPI') {
    var utr = cleanText_(source.utr).slice(0, 40);
    if (utr && !/^[A-Za-z0-9._-]{4,40}$/.test(utr)) {
      return { ok: false, error: 'The UPI reference should be 4-40 letters or digits.' };
    }
    return {
      ok: true,
      value: {
        method: 'UPI',
        status: PAY.PENDING,
        utr: utr,
        note: 'UPI payment submitted for organiser verification.',
        by: 'TEAM'
      }
    };
  }

  return {
    ok: true,
    value: {
      method: 'CASH',
      status: PAY.PENDING,
      utr: '',
      note: 'Cash to be collected by an organiser.',
      by: 'TEAM'
    }
  };
}

function cleanText_(value) {
  if (value === null || value === undefined) return '';
  return String(value).replace(/\s+/g, ' ').trim();
}

function hasMarkup_(value) {
  return /[<>]|&lt;|&gt;|%3C|%3E|javascript:/i.test(value);
}

function messageOf_(error) {
  if (!error) return 'unknown error';
  return error.message ? error.message : String(error);
}


/* ================================================================
   SHEET ACCESS
   ================================================================ */

/**
 * The spreadsheet to use. CONFIG first (a standalone script may pin it), then
 * the sheet_id Script Property. The property is what a deployed web app needs:
 * bound scripts reach their own sheet from the editor, but a web app request
 * running as the deployer has no active spreadsheet.
 */
function sheetId_() {
  if (CONFIG.SHEET_ID) return CONFIG.SHEET_ID;

  try {
    return PropertiesService.getScriptProperties().getProperty(CONFIG.SHEET_ID_PROPERTY) || '';
  } catch (ignored) {
    return '';
  }
}

/** Opens the spreadsheet by ID, falling back to the bound sheet in the editor. */
function openBook_() {
  var id = sheetId_();
  if (id) return SpreadsheetApp.openById(id);
  return SpreadsheetApp.getActiveSpreadsheet();
}

function getSheet_() {
  var spreadsheet = openBook_();

  if (!spreadsheet) {
    throw new Error('No spreadsheet found. Open this script from Extensions > Apps Script inside your Google Sheet.');
  }

  var sheet = spreadsheet.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) {
    sheet = spreadsheet.insertSheet(CONFIG.SHEET_NAME);
  }

  return sheet;
}

/** Writes the header row if it is missing or does not match HEADERS. */
function ensureHeaders_(sheet) {
  var width = HEADERS.length;

  // Make sure the sheet is wide enough before writing.
  if (sheet.getMaxColumns() < width) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), width - sheet.getMaxColumns());
  }

  var neededColumns = sheet.getMaxColumns();

  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, width).setValues([HEADERS]);
    applySheetFormatting_(sheet);
    return;
  }

  var current = sheet.getRange(1, 1, 1, width).getValues()[0];
  var matches = true;

  for (var i = 0; i < width; i++) {
    if (cleanText_(current[i]) !== HEADERS[i]) { matches = false; break; }
  }

  if (!matches) {
    sheet.getRange(1, 1, 1, width).setValues([HEADERS]);
  }

  // Clear leftover header labels from older versions of this script.
  if (neededColumns > width) {
    var leftovers = sheet.getRange(1, width + 1, 1, neededColumns - width).getValues()[0];
    var hasLeftover = leftovers.some(function (value) { return cleanText_(value) !== ''; });
    if (hasLeftover) {
      sheet.getRange(1, width + 1, 1, neededColumns - width).clearContent();
    }
  }

  ensureFormattingApplied_(sheet);
}

function countTeams_(sheet) {
  return Math.max(sheet.getLastRow() - 1, 0);
}

/** Case/space-insensitive key for a team name. */
function normaliseTeamName_(value) {
  return cleanText_(value).toLowerCase();
}

/**
 * Canonical 10-digit Indian mobile number, or ''. Accepts a plain 10-digit
 * number and the +91 / 91 forms, ignoring spaces and dashes.
 */
function normalizeIndianPhone_(value) {
  var digits = cleanText_(value).replace(/\D/g, '');
  if (digits.length === 12 && digits.slice(0, 2) === '91') digits = digits.slice(2);
  if (!/^\d{10}$/.test(digits) || /^0{10}$/.test(digits)) return '';
  return digits;
}

/** Stored Team ID, falling back to the old deterministic id for old rows. */
function teamIdFromRow_(row) {
  var stored = cleanText_(row[COL.TEAM_ID - 1]);
  if (stored) return stored;
  return recordId_(row[COL.TIMESTAMP - 1], cleanText_(row[COL.TEAM - 1]));
}

function teamIdExists_(sheet, id) {
  var rows = countTeams_(sheet);
  if (!id || rows === 0) return false;
  if (sheet.getMaxColumns() < COL.TEAM_ID) return false;
  var values = sheet.getRange(2, COL.TEAM_ID, rows, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    if (cleanText_(values[i][0]) === id) return true;
  }
  return false;
}

/** A new opaque, stable team id. 22 characters, like the legacy ids. */
function newTeamId_(sheet) {
  for (var attempt = 0; attempt < 10; attempt++) {
    var seed = (Utilities.getUuid ? Utilities.getUuid() : '') + '|' +
      new Date().getTime() + '|' + Math.random() + '|' + attempt;
    var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed);
    var token = Utilities.base64EncodeWebSafe(digest)
      .replace(/=+$/, '')
      .replace(/[^A-Za-z0-9_-]/g, '')
      .slice(0, 16);
    var id = 'QQGPT-' + token;
    if (!teamIdExists_(sheet, id)) return id;
  }
  return 'QQGPT-' + String(new Date().getTime()).slice(-16);
}

/**
 * Fills blank Team ID cells once, preserving the id the dashboard already
 * uses for an old row. Safe to call while already holding the script lock.
 */
function ensureTeamIds_(sheet, lockHeld) {
  var rows = countTeams_(sheet);
  if (rows === 0 || sheet.getMaxColumns() < COL.TEAM_ID) return 0;

  var range = sheet.getRange(2, COL.TEAM_ID, rows, 1);
  var ids = range.getValues();
  var missing = 0;
  for (var i = 0; i < ids.length; i++) if (cleanText_(ids[i][0]) === '') missing++;
  if (missing === 0) return 0;

  var lock = null;
  if (!lockHeld) {
    lock = LockService.getScriptLock();
    if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) return 0;
  }

  try {
    ids = range.getValues();
    var used = {};
    for (var u = 0; u < ids.length; u++) {
      var existing = cleanText_(ids[u][0]);
      if (existing) used[existing] = true;
    }

    var filled = 0;
    for (var r = 0; r < ids.length; r++) {
      if (cleanText_(ids[r][0]) !== '') continue;
      var rowValues = sheet.getRange(r + 2, 1, 1, HEADERS.length).getValues()[0];
      var id = recordId_(rowValues[COL.TIMESTAMP - 1], cleanText_(rowValues[COL.TEAM - 1]));
      if (used[id]) id = newTeamId_(sheet);
      ids[r][0] = id;
      used[id] = true;
      filled++;
    }

    if (filled > 0) range.setValues(ids);
    return filled;
  } finally {
    if (lock) { try { lock.releaseLock(); } catch (ignored) {} }
  }
}

/**
 * Rejects a new team when its name, leader number or player number is already
 * in use by another active team. Rejected rows are historical and do not block
 * a corrected re-entry. The error never reveals the other team's details.
 */
function registrationConflict_(sheet, candidate) {
  var rows = countTeams_(sheet);
  if (rows === 0) return { ok: true };

  var nameKey = normaliseTeamName_(candidate.teamName);
  var leader = normalizeIndianPhone_(candidate.members[0] && candidate.members[0].whatsapp);
  var player2 = candidate.members[1] ? normalizeIndianPhone_(candidate.members[1].whatsapp) : '';
  var values = sheet.getRange(2, 1, rows, HEADERS.length).getValues();

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (normaliseStatus_(row[COL.STATUS - 1]) === 'REJECTED') continue;

    if (nameKey && normaliseTeamName_(row[COL.TEAM - 1]) === nameKey) {
      return { ok: false, error: 'This team name is already registered.' };
    }

    var existingLeader = normalizeIndianPhone_(row[COL.P1_WA - 1]);
    var existingPlayer2 = normalizeIndianPhone_(row[COL.P2_WA - 1]);

    if (leader && (leader === existingLeader || leader === existingPlayer2)) {
      return { ok: false, error: 'This team leader mobile number is already used by another team.' };
    }
    if (player2 && (player2 === existingLeader || player2 === existingPlayer2)) {
      return { ok: false, error: 'This player mobile number is already registered with another team.' };
    }
  }

  return { ok: true };
}

/** Read-only duplicate report for the organiser menu. */
function duplicateReport_() {
  var sheet = getSheet_();
  ensureHeaders_(sheet);
  var rows = countTeams_(sheet);
  var report = { teamNames: [], leaderPhones: [], playerPhones: [] };
  if (rows === 0) return report;

  var values = sheet.getRange(2, 1, rows, HEADERS.length).getValues();
  var names = {}, leaders = {}, players = {};

  function add(map, key, label, row) {
    if (!key) return;
    if (!map[key]) map[key] = { teams: [], rows: [] };
    map[key].teams.push(label);
    map[key].rows.push(row);
  }

  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    if (normaliseStatus_(row[COL.STATUS - 1]) === 'REJECTED') continue;
    var team = cleanText_(row[COL.TEAM - 1]);
    var rowNumber = i + 2;
    add(names, normaliseTeamName_(team), team, rowNumber);
    add(leaders, normalizeIndianPhone_(row[COL.P1_WA - 1]), team, rowNumber);
    add(players, normalizeIndianPhone_(row[COL.P2_WA - 1]), team, rowNumber);
  }

  function collect(map, mask) {
    return Object.keys(map).filter(function (key) { return map[key].rows.length > 1; })
      .map(function (key) {
        return {
          value: mask ? '••••' + key.slice(-4) : map[key].teams[0],
          teams: map[key].teams,
          rows: map[key].rows
        };
      });
  }

  report.teamNames = collect(names, false);
  report.leaderPhones = collect(leaders, true);
  report.playerPhones = collect(players, true);
  return report;
}

function dayKey_(date) {
  return Utilities.formatDate(date, Session.getScriptTimeZone(), 'yyyy-MM-dd');
}

/** Appends one registration row and returns its row number. */
function appendRegistration_(sheet, registration) {
  var members = registration.members;
  var payment = registration.payment || null;
  var teamId = registration.teamId || newTeamId_(sheet);

  var row = [
    new Date(),
    registration.teamName,
    registration.department,
    members[0].name, members[0].whatsapp,
    members[1].name, members[1].whatsapp,
    // A short-handed squad simply leaves the later columns empty.
    members[2] ? members[2].name : '',
    members[3] ? members[3].name : '',
    'PENDING',
    '',
    registration.whatsappConsent ? 'YES' : 'NO',
    registration.consentAt || '',
    // The fee is stored per row so a later price change never rewrites
    // what an already-registered team agreed to pay.
    payment && payment.fee ? Number(payment.fee) : entryFee_(),
    payment ? payment.method : '',
    payment ? payment.status : PAY.NOT_SELECTED,
    payment ? (payment.utr || '') : '',
    payment ? (payment.note || '') : '',
    payment ? new Date() : '',
    payment ? (payment.by || 'TEAM') : '',
    // Verified-payment evidence. Empty for cash, which has none.
    payment ? (payment.orderId || '') : '',
    payment ? (payment.paymentId || '') : '',
    payment ? (payment.paidAmount || '') : '',
    payment ? (payment.paidCurrency || '') : '',
    payment ? (payment.verifiedAt || '') : '',
    payment ? (payment.provider || '') : '',
    teamId,
    registration.rulesVersion || String(rulesVersion_()),
    registration.rulesAcceptedAt || new Date()
  ];

  var target = sheet.getLastRow() + 1;

  // Set the timestamp format FIRST, so the Date is never stored as text.
  sheet.getRange(target, COL.TIMESTAMP).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  sheet.getRange(target, 1, 1, HEADERS.length).setValues([row]);

  return target;
}

function notifyOrganizer_(registration, rowNumber) {
  if (!CONFIG.ORGANIZER_EMAIL) return;

  try {
    var lines = registration.members.map(function (member, index) {
      var phone = member.whatsapp ? ' | WhatsApp: ' + member.whatsapp : '';
      return 'Player ' + (index + 1) + ': ' + member.name + phone;
    });

    var body = [
      'New Free Fire Tournament Registration',
      '',
      'Team: ' + registration.teamName,
      'Department: ' + registration.department,
      'Sheet row: ' + rowNumber,
      '',
      lines.join('\n')
    ].join('\n');

    MailApp.sendEmail(
      CONFIG.ORGANIZER_EMAIL,
      'New Free Fire Team: ' + registration.teamName,
      body
    );
  } catch (error) {
    // A failed email must never fail the registration itself.
    console.error('Email notification failed: ' + messageOf_(error));
  }
}


/* ================================================================
   LIVE COUNTERS
   ================================================================ */

/**
 * A registration is a row that names at least one player. A row with a team
 * name but no player columns (an abandoned attempt, or a placeholder a test
 * batch left behind) is kept in the sheet for the organiser, but it is not a
 * team that can play: it must never appear in the public counters, and the
 * slots-left figure built on them must not shrink because of it.
 */
function rowHasPlayers_(row, width) {
  for (var n = 0; n < NAME_COLUMNS.length; n++) {
    var column = NAME_COLUMNS[n];
    if (column <= width && cleanText_(row[column - 1]) !== '') return true;
  }
  return false;
}

function collectStats_(sheet) {
  var rows = countTeams_(sheet);
  var teams = 0;
  var players = 0;
  var byDepartment = {};
  var lastRegistration = '';
  var lastStamp = null;

  if (rows > 0) {
    var width = Math.min(HEADERS.length, sheet.getMaxColumns());
    var values = sheet.getRange(2, 1, rows, width).getValues();

    for (var i = 0; i < values.length; i++) {
      var row = values[i];

      // A rejected team keeps its row as evidence but must not inflate the
      // public board, so it is excluded here and only counted for the organiser.
      if (normaliseStatus_(row[COL.STATUS - 1]) === 'REJECTED') continue;

      // A placeholder row (no player names at all) is not a team. It stays in
      // the sheet, but it is left out of the public count.
      if (!rowHasPlayers_(row, width)) continue;

      teams++;

      for (var n = 0; n < NAME_COLUMNS.length; n++) {
        var column = NAME_COLUMNS[n];
        if (column <= width && cleanText_(row[column - 1]) !== '') players++;
      }

      var department = cleanText_(row[COL.DEPARTMENT - 1]);
      if (department) {
        byDepartment[department] = (byDepartment[department] || 0) + 1;
      }

      lastStamp = row[COL.TIMESTAMP - 1];
    }

    if (Object.prototype.toString.call(lastStamp) === '[object Date]') {
      // NOTE: the am/pm marker must be a lowercase 'a'. SimpleDateFormat treats
      // every unquoted letter as a pattern letter, so 'AM/PM' throws
      // "Invalid argument" and took the whole stats response down with it.
      lastRegistration = Utilities.formatDate(
        lastStamp, Session.getScriptTimeZone(), 'dd MMM, hh:mm a'
      );
    }
  }

  return {
    teams: teams,
    players: players,
    departments: Object.keys(byDepartment).length,
    byDepartment: byDepartment,
    lastRegistration: lastRegistration
  };
}


/* ================================================================
   SHEET FORMATTING
   Every function here is safe to run again at any time.
   ================================================================ */

function ensureFormattingApplied_(sheet) {
  // Formatting is a convenience: if anything here fails, a registration
  // must still go through untouched.
  //
  // Document Properties only exist on a container-bound script. This project is
  // a standalone one (the web app opens the sheet by id), so getDocumentProperties()
  // is null there and a naive memo threw, leaving the sheet unformatted and the
  // payment dropdowns missing. Fall back to Script Properties and, if neither
  // store is reachable, just apply the formatting without remembering it.
  var properties = null;

  try {
    properties = PropertiesService.getDocumentProperties() ||
      PropertiesService.getScriptProperties();
  } catch (ignored) {
    properties = null;
  }

  try {
    if (properties && properties.getProperty(PROP_FORMATTED) === 'yes') return;

    applySheetFormatting_(sheet);
    if (properties) properties.setProperty(PROP_FORMATTED, 'yes');
  } catch (error) {
    console.error('Sheet formatting skipped: ' + messageOf_(error));
  }
}

/** Full styling pass: header, columns, widths, colours, validation. */
function applySheetFormatting_(sheet) {
  var width = HEADERS.length;

  if (sheet.getMaxColumns() < width) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), width - sheet.getMaxColumns());
  }

  // --- Header row ---
  var header = sheet.getRange(1, 1, 1, width);
  header
    .setValues([HEADERS])
    .setBackground(THEME.headerBg)
    .setFontColor(THEME.headerText)
    .setFontWeight('bold')
    .setFontSize(10)
    .setVerticalAlignment('middle')
    .setHorizontalAlignment('left')
    .setWrap(false);
  // A single hairline in the brand colour does the branding that neon text used
  // to shout, and keeps the header readable when this sheet is printed.
  header.setBorder(null, null, true, null, null, null,
    THEME.headerRule, SpreadsheetApp.BorderStyle.SOLID_MEDIUM);
  sheet.setRowHeight(1, 36);
  sheet.setFrozenRows(1);
  sheet.setFrozenColumns(2);
  sheet.setTabColor(THEME.tab);

  // --- Column widths ---
  for (var i = 0; i < width; i++) {
    sheet.setColumnWidth(i + 1, COLUMN_WIDTHS[i]);
  }

  // --- Body formatting across the whole working area ---
  var bodyRows = Math.max(sheet.getMaxRows() - 1, 1);
  var body = sheet.getRange(2, 1, bodyRows, width);

  body.setVerticalAlignment('middle');
  body.setFontSize(10);
  body.setFontColor(THEME.bodyText);
  body.setNumberFormat('@');

  // Timestamps read like a real date, names read like names.
  sheet.getRange(2, COL.TIMESTAMP, bodyRows, 1).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  sheet.getRange(2, COL.TIMESTAMP, bodyRows, 1).setHorizontalAlignment('left');
  sheet.getRange(2, COL.TEAM, bodyRows, 1).setFontWeight('bold');
  sheet.getRange(2, COL.DEPARTMENT, bodyRows, 1).setWrap(true);

  // The department dropdown is installed by refreshBodyStyles_, which also runs
  // on every registration, so its range always matches the registered rows.

  // The fee is a number in the sheet, shown as ₹100, so it can be summed.
  sheet.getRange(2, COL.FEE, bodyRows, 1).setNumberFormat('"₹"#,##0');
  sheet.getRange(2, COL.FEE, bodyRows, 1).setHorizontalAlignment('right');

  // --- Highlight a WhatsApp number that appears in more than one team ---
  applyDuplicateRules_(sheet, width);

  // --- Row stripes, borders and the department dropdown ---
  refreshBodyStyles_(sheet);
}

/** Alternating row colours + light separators, applied only to real data rows. */
function refreshBodyStyles_(sheet) {
  var rows = countTeams_(sheet);

  // Called before the early return so an emptied sheet still loses stale arrows.
  refreshDepartmentDropdown_(sheet);
  refreshPaymentStyles_(sheet);

  if (rows === 0) return;

  var width = HEADERS.length;
  var backgrounds = [];

  for (var r = 0; r < rows; r++) {
    var colour = (r % 2 === 0) ? THEME.rowEven : THEME.rowOdd;
    var line = [];
    for (var c = 0; c < width; c++) line.push(colour);
    backgrounds.push(line);
  }

  var range = sheet.getRange(2, 1, rows, width);
  range.setBackgrounds(backgrounds);
  range.setBorder(null, null, true, null, true, null, THEME.border, SpreadsheetApp.BorderStyle.SOLID);
}

/**
 * Keeps the department dropdown on the registered rows and nowhere else.
 * A validated blank cell draws a small dropdown arrow, so covering the whole
 * column stamped hundreds of arrows onto empty rows and made a tidy record look
 * broken. Runs on every write, so the range always tracks the real data.
 */
function refreshDepartmentDropdown_(sheet) {
  var bodyRows = Math.max(sheet.getMaxRows() - 1, 1);
  var dataRows = Math.min(Math.max(countTeams_(sheet), 0), bodyRows);

  if (dataRows > 0) {
    var departmentRule = SpreadsheetApp.newDataValidation()
      .requireValueInList(DEPARTMENTS, true)
      .setAllowInvalid(true)
      .setHelpText('Pick a department from the list.')
      .build();
    sheet.getRange(2, COL.DEPARTMENT, dataRows, 1).setDataValidation(departmentRule);
  }

  // Drop any arrows a previous run (or the old script) left on empty rows.
  var staleRows = bodyRows - dataRows;
  if (staleRows > 0) {
    sheet.getRange(2 + dataRows, COL.DEPARTMENT, staleRows, 1).clearDataValidations();
  }
}

/**
 * Payment dropdowns, kept only on real rows. This is what lets the sheet be
 * managed from a phone: tap the cell, pick a status, and the dashboard picks
 * the change up on its next refresh.
 */
function refreshPaymentStyles_(sheet) {
  try {
    var bodyRows = Math.max(sheet.getMaxRows() - 1, 1);
    var dataRows = Math.min(Math.max(countTeams_(sheet), 0), bodyRows);

    if (dataRows > 0) {
      var methodRule = SpreadsheetApp.newDataValidation()
        .requireValueInList(PAYMENT_METHODS, true)
        .setAllowInvalid(true)
        .setHelpText('Online or Cash. Anything else is flagged for review.')
        .build();
      sheet.getRange(2, COL.METHOD, dataRows, 1).setDataValidation(methodRule);

      var statusRule = SpreadsheetApp.newDataValidation()
        .requireValueInList(PAYMENT_STATUSES, true)
        .setAllowInvalid(true)
        .setHelpText('Only an organiser can mark a payment PAID, and only after checking it.')
        .build();
      sheet.getRange(2, COL.PAY_STATUS, dataRows, 1).setDataValidation(statusRule);
    }

    var staleRows = bodyRows - dataRows;
    if (staleRows > 0) {
      sheet.getRange(2 + dataRows, COL.METHOD, staleRows, 1).clearDataValidations();
      sheet.getRange(2 + dataRows, COL.PAY_STATUS, staleRows, 1).clearDataValidations();
    }
  } catch (error) {
    // Formatting is a convenience. A registration must still save without it.
    console.error('Payment formatting skipped: ' + messageOf_(error));
  }
}

function applyDuplicateRules_(sheet, width) {
  var rows = Math.max(sheet.getMaxRows() - 1, 1);
  var rules = [];

  // Same number inside the Player 1 WhatsApp column, or between the two.
  var firstRule = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied(
      '=AND($' + columnLetter_(COL.P1_WA) + '2<>"",' +
      'COUNTIF($' + columnLetter_(COL.P1_WA) + '$2:$' + columnLetter_(COL.P1_WA) + ',$' + columnLetter_(COL.P1_WA) + '2)+' +
      'COUNTIF($' + columnLetter_(COL.P2_WA) + '$2:$' + columnLetter_(COL.P2_WA) + ',$' + columnLetter_(COL.P1_WA) + '2)>1)'
    )
    .setBackground(THEME.duplicateBg)
    .setFontColor(THEME.duplicateText)
    .setRanges([sheet.getRange(2, COL.P1_WA, rows, 1)])
    .build();
  rules.push(firstRule);

  var secondRule = SpreadsheetApp.newConditionalFormatRule()
    .whenFormulaSatisfied(
      '=AND($' + columnLetter_(COL.P2_WA) + '2<>"",' +
      'COUNTIF($' + columnLetter_(COL.P1_WA) + '$2:$' + columnLetter_(COL.P1_WA) + ',$' + columnLetter_(COL.P2_WA) + '2)+' +
      'COUNTIF($' + columnLetter_(COL.P2_WA) + '$2:$' + columnLetter_(COL.P2_WA) + ',$' + columnLetter_(COL.P2_WA) + '2)>1)'
    )
    .setBackground(THEME.duplicateBg)
    .setFontColor(THEME.duplicateText)
    .setRanges([sheet.getRange(2, COL.P2_WA, rows, 1)])
    .build();
  rules.push(secondRule);

  // --- Payment status colours -----------------------------------------
  // Deliberately quiet: a coloured cell should be readable at a glance on a
  // phone without turning the sheet into a traffic light.
  var statusColumn = '$' + columnLetter_(COL.PAY_STATUS);
  var payStyles = [
    { value: PAY.PAID, bg: '#e6f4ea', fg: '#137333' },
    { value: PAY.PENDING, bg: '#fef7e0', fg: '#a15c00' },
    { value: PAY.PENDING_VERIFICATION, bg: '#e8f0fe', fg: '#1a56db' },
    { value: PAY.NEEDS_REVIEW, bg: '#fdecec', fg: '#b3261e' },
    { value: PAY.REJECTED, bg: '#f1f3f4', fg: '#5f6368' }
  ];

  for (var p = 0; p < payStyles.length; p++) {
    rules.push(SpreadsheetApp.newConditionalFormatRule()
      .whenFormulaSatisfied('=' + statusColumn + '2="' + payStyles[p].value + '"')
      .setBackground(payStyles[p].bg)
      .setFontColor(payStyles[p].fg)
      .setRanges([sheet.getRange(2, COL.PAY_STATUS, rows, 1)])
      .build());
  }

  sheet.setConditionalFormatRules(rules);
}

function columnLetter_(columnNumber) {
  var letter = '';
  var number = columnNumber;

  while (number > 0) {
    var remainder = (number - 1) % 26;
    letter = String.fromCharCode(65 + remainder) + letter;
    number = Math.floor((number - 1) / 26);
  }

  return letter;
}


/* ================================================================
   SHEET MENU
   Reload the sheet after installing this script to see the menu.
   ================================================================ */

function onOpen() {
  try {
    SpreadsheetApp.getUi()
      .createMenu('Tournament')
      .addItem('Apply sheet formatting', 'menuApplyFormatting')
      .addItem('Show registration stats', 'menuShowStats')
      .addItem('Repair header row', 'menuRepairHeader')
      .addItem('Team IDs: backfill', 'menuBackfillTeamIds')
      .addItem('Duplicates: report', 'menuShowDuplicates')
      .addItem('Payments: backfill ₹100 fee', 'menuBackfillFee')
      .addSeparator()
      .addItem('Organiser accounts: create', 'menuCreateAccount')
      .addItem('Organiser accounts: reset a PIN', 'menuResetPin')
      .addItem('Organiser accounts: enable / disable', 'menuToggleAccount')
      .addItem('Organiser accounts: sign out everywhere', 'menuRevokeSessions')
      .addItem('Organiser accounts: list', 'menuListAccounts')
      .addSeparator()
      .addItem('Clear stats cache', 'menuClearCache')
      .addToUi();
  } catch (error) {
    // Running onOpen outside a spreadsheet UI context is harmless.
    console.log('Menu not created: ' + messageOf_(error));
  }
}

function menuApplyFormatting() {
  var sheet = getSheet_();
  applySheetFormatting_(sheet);
  markFormatted_();
  showAlert_('Formatting applied', 'The "' + CONFIG.SHEET_NAME + '" sheet now uses the tournament layout.');
}

/** Remembers that formatting is done, on whichever property store exists. */
function markFormatted_() {
  try {
    var properties = PropertiesService.getDocumentProperties() ||
      PropertiesService.getScriptProperties();
    if (properties) properties.setProperty(PROP_FORMATTED, 'yes');
  } catch (ignored) {
    // No property store (standalone script): formatting simply re-applies.
  }
}

function menuRepairHeader() {
  var sheet = getSheet_();
  ensureHeaders_(sheet);
  applySheetFormatting_(sheet);
  showAlert_('Header repaired', 'The header row was rebuilt and the sheet was re-formatted.');
}

function menuBackfillTeamIds() {
  var sheet = getSheet_();
  ensureHeaders_(sheet);
  var filled = ensureTeamIds_(sheet, false);
  showAlert_(
    'Team IDs backfilled',
    filled + ' row(s) received a stable Team ID. Rows that already had one were left untouched.'
  );
}

function menuShowDuplicates() {
  var report = duplicateReport_();
  var lines = [];

  function add(title, groups) {
    if (!groups.length) return;
    lines.push(title + ':');
    groups.forEach(function (group) {
      lines.push('  • ' + group.value + ' — rows ' + group.rows.join(', ') + ' — ' + group.teams.join(', '));
    });
    lines.push('');
  }

  add('Duplicate team names', report.teamNames);
  add('Duplicate leader numbers', report.leaderPhones);
  add('Duplicate player numbers', report.playerPhones);

  showAlert_(
    'Duplicate report (read-only)',
    lines.length ? lines.join('\n') : 'No duplicate names or phone numbers were found.'
  );
}

/**
 * Fills a blank Entry Fee on rows written before the fee column existed.
 * It never changes a fee that is already recorded, and never touches a
 * payment status — a team still has to pay until an organiser says otherwise.
 */
function menuBackfillFee() {
  var sheet = getSheet_();
  ensureHeaders_(sheet);

  var rows = countTeams_(sheet);
  if (rows === 0) {
    showAlert_('Nothing to do', 'There are no registrations in this sheet yet.');
    return;
  }

  var range = sheet.getRange(2, COL.FEE, rows, 1);
  var values = range.getValues();
  var filled = 0;

  for (var i = 0; i < values.length; i++) {
    if (cleanText_(values[i][0]) === '') {
      values[i][0] = CONFIG.TEAM_FEE;
      filled++;
    }
  }

  if (filled > 0) {
    range.setValues(values);
    range.setNumberFormat('"₹"#,##0');
  }

  showAlert_(
    'Entry fee backfilled',
    filled + ' row(s) set to ₹' + CONFIG.TEAM_FEE + '.\n' +
      (rows - filled) + ' row(s) already had a fee and were left untouched.'
  );
}

function menuShowStats() {
  var stats = getStats_();
  var lines = [
    'Teams registered: ' + stats.teams,
    'Players registered: ' + stats.players,
    'Departments represented: ' + stats.departments,
    'Last entry: ' + (stats.lastRegistration || 'none yet')
  ];

  if (CONFIG.MAX_TEAMS > 0) {
    lines.push('Slots left: ' + stats.slotsLeft + ' of ' + CONFIG.MAX_TEAMS);
  }

  var departments = Object.keys(stats.byDepartment || {});
  if (departments.length) {
    lines.push('');
    lines.push('By department:');
    departments
      .sort(function (a, b) { return stats.byDepartment[b] - stats.byDepartment[a]; })
      .forEach(function (name) { lines.push('  • ' + name + ': ' + stats.byDepartment[name]); });
  }

  showAlert_('Tournament stats', lines.join('\n'));
}

function menuClearCache() {
  clearStatsCache_();
  showAlert_('Cache cleared', 'The website counters will refresh on the next page load.');
}

function showAlert_(title, message) {
  try {
    SpreadsheetApp.getUi().alert(title, message, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (error) {
    console.log(title + ': ' + message);
  }
}


/* ================================================================
   ONE-TIME SETUP HELPER
   Run this from the Apps Script editor if you ever want to rebuild
   the sheet layout from scratch.
   ================================================================ */

function setupSheet() {
  var sheet = getSheet_();
  ensureHeaders_(sheet);
  applySheetFormatting_(sheet);
  PropertiesService.getDocumentProperties().setProperty(PROP_FORMATTED, 'yes');
  clearStatsCache_();
  console.log('Sheet layout is ready.');
}


/* ================================================================
   ORGANISER ACCOUNTS, PIN LOGIN, ROLES AND SESSIONS
   ----------------------------------------------------------------
   Replaces "one shared key for everybody" with named accounts. Each
   organiser has an id, a role and a personal PIN. PINs are never
   stored: what lives here is a salted PBKDF2-HMAC-SHA256 verifier.
   Signing in mints a server-side session; every later call carries
   the session token, and the server decides what that role may do.

   Everything below is stored in Script Properties, which only this
   script can read. Nothing here is in the website, the repository or
   the sheet, and no PIN or token is ever written to a log line.
   ================================================================ */

var ORG = {
  ACCOUNTS_PROPERTY: 'org_accounts_v1',
  SESSIONS_PROPERTY: 'org_sessions_v1',

  /* A property value tops out at about 9 KB, so both stores are split across
     numbered chunks and rejoined on read. */
  CHUNK_CHARS: 7000,

  /* Sessions: idle timeout, absolute lifetime, and the longer absolute
     lifetime granted when the organiser ticks "keep me signed in". */
  IDLE_SECONDS: 12 * 60 * 60,
  ABSOLUTE_SECONDS: 7 * 24 * 60 * 60,
  REMEMBER_ABSOLUTE_SECONDS: 30 * 24 * 60 * 60,
  /* Sliding renewal is written at most this often, so a busy dashboard does
     not rewrite the session store on every poll. */
  SLIDE_AFTER_SECONDS: 300,
  MAX_SESSIONS_PER_ACCOUNT: 10,
  MAX_SESSIONS_TOTAL: 200,

  /* Lockout after repeated wrong PINs, counted per submitted organiser id so
     guessing ids is as slow as guessing PINs. */
  LOGIN_MAX_FAILS: 5,
  LOGIN_FAIL_WINDOW_SECONDS: 900,
  LOGIN_LOCK_SECONDS: 900,

  ID_MIN: 3,
  ID_MAX: 32,
  NAME_MAX: 60,
  PIN_MIN: 6,
  PIN_MAX: 64,

  /* PBKDF2-HMAC-SHA256. Every iteration is a native call, so the count is
     calibrated to a time budget rather than fixed, and the count actually
     used is recorded inside the verifier. The floor keeps a fast runtime
     from calibrating down to something trivial. */
  PBKDF2_FLOOR: 600,
  PBKDF2_CEIL: 20000,
  PBKDF2_TARGET_MS: 400,
  PBKDF2_CALIBRATE_ITERATIONS: 64,
  PBKDF2_ALGORITHM: 'pbkdf2-sha256',

  AUDIT_SHEET_NAME: 'Audit',
  AUDIT_PAGE_SIZE: 30,
  AUDIT_MAX_ROWS: 2000
};

var ORG_ROLE = { SUPER: 'SUPER', ORGANIZER: 'ORGANIZER' };

/* What each role may do. One table, checked on the server for every action:
   hiding a button in the browser is never what stops somebody. */
var ORG_PERMISSIONS = {
  SUPER: [
    'records.view', 'records.update', 'records.export',
    'pay.view', 'pay.update',
    'matches.view', 'matches.manage', 'results.view', 'results.manage',
    'wa.view', 'wa.send',
    'rules.view', 'rules.manage',
    'accounts.manage', 'sessions.manage', 'audit.view'
  ],
  ORGANIZER: [
    'records.view', 'records.update', 'records.export',
    'pay.view', 'pay.update',
    'matches.view', 'matches.manage', 'results.view', 'results.manage',
    'wa.view', 'wa.send',
    'rules.view', 'rules.manage'
  ]
};

/* Dashboard action -> permission. Every action the dashboard dispatcher can
   reach is listed here, and orgAllowedTo_ denies anything that is not: a new
   action is refused until somebody gives it a permission. */
var ORG_ACTION_PERMISSION = {
  'list': 'records.view',
  'status': 'records.update',
  'note': 'records.update',
  'payment-status': 'pay.update',
  'settings-get': 'pay.view',
  'settings-set': 'pay.update',
  'drafts-list': 'pay.view',
  'draft-resolve': 'pay.update',
  'export': 'records.export',
  'teams': 'matches.view',
  'tournament': 'matches.view',
  'team-cleanup': 'records.update',
  'match-save': 'matches.manage',
  'match-count-set': 'matches.manage',
  'match-assign': 'matches.manage',
  'match-unassign': 'matches.manage',
  'match-add': 'matches.manage',
  'match-remove': 'matches.manage',
  'room-save': 'matches.manage',
  'room-transfer': 'matches.manage',
  'room-auto-assign': 'matches.manage',
  'qualifier-get': 'results.view',
  'qualifier-save': 'results.manage',
  'qualifier-confirm': 'results.manage',
  'qualifier-unpublish': 'results.manage',
  'result-history': 'results.view',
  'result-save': 'results.manage',
  'room-result-save': 'results.manage',
  'room-result-status': 'results.manage',
  'result-evidence': 'results.manage',
  'result-approve': 'results.manage',
  'session-info': 'records.view',
  'self-change-pin': 'records.view',
  'audit-list': 'audit.view',
  'account-list': 'accounts.manage',
  'account-create': 'accounts.manage',
  'account-update': 'accounts.manage',
  'account-reset-pin': 'accounts.manage',
  'account-delete': 'accounts.manage',
  'session-list': 'sessions.manage',
  'session-revoke': 'sessions.manage',
  'account-revoke-sessions': 'sessions.manage',
  'result-approve': 'results.manage',
  'rules-get': 'rules.view',
  'rules-save': 'rules.manage',
  'penalty-list': 'rules.view',
  'penalty-save': 'rules.manage',
  'penalty-void': 'rules.manage',
  'penalty-notice': 'rules.view',
  'result-publish': 'results.manage',
  'result-unpublish': 'results.manage',
  'notif-config': 'wa.view',
  'notif-list': 'wa.view',
  'notif-retry': 'wa.send',
  'announce-preview': 'wa.view',
  'announce-send': 'wa.send',
  'account-list': 'accounts.manage',
  'account-create': 'accounts.manage',
  'account-update': 'accounts.manage',
  'account-reset-pin': 'accounts.manage',
  'account-delete': 'accounts.manage',
  'session-list': 'sessions.manage',
  'session-revoke': 'sessions.manage',
  'account-revoke-sessions': 'sessions.manage',
  'audit-list': 'audit.view'
};

/* Pins that are a single repeated character, a straight run, or on this list
   are refused at creation and at reset. */
var ORG_WEAK_PINS = [
  '000000', '111111', '1111111', '123123', '123321', '112233', '121212',
  '123456', '1234567', '12345678', '123456789', '1234567890', '654321',
  '987654', '010203', 'noname', 'admin', 'admin123', 'administrator',
  'password', 'passw0rd', 'pass123', 'qwerty', 'qwerty123', 'abc123',
  'letmein', 'welcome', 'iloveyou', 'secret', 'letmein1', 'tournament',
  'qqsgp', 'qqsgp123', 'freefire', 'freefire1'
];

/* ------------------------ server-side stores ------------------------ */

/**
 * Reads a JSON document held in Script Properties under numbered chunks.
 * A property value is capped at roughly 9 KB, so anything that could grow
 * (accounts, sessions) is split and rejoined here. A corrupt chunk reads as
 * an empty store rather than throwing, which keeps a bad write from locking
 * every organiser out.
 */
function orgStoreRead_(prefix) {
  var properties;
  try {
    properties = PropertiesService.getScriptProperties();
  } catch (ignored) {
    return [];
  }

  var text = '';
  var index = 0;
  while (index < 200) {
    var chunk = properties.getProperty(prefix + '_' + index);
    if (chunk === null || chunk === undefined) break;
    text += chunk;
    index++;
  }

  if (!text) return [];

  try {
    var value = JSON.parse(text);
    return (value && value.length !== undefined) ? value : [];
  } catch (ignored) {
    return [];
  }
}

/** Splits a JSON document across chunks and clears any chunk left behind. */
function orgStoreWrite_(prefix, list) {
  var properties = PropertiesService.getScriptProperties();
  var text = JSON.stringify(list || []);
  var chunks = [];

  for (var at = 0; at < text.length; at += ORG.CHUNK_CHARS) {
    chunks.push(text.substr(at, ORG.CHUNK_CHARS));
  }
  if (chunks.length === 0) chunks.push('[]');

  for (var i = 0; i < chunks.length; i++) {
    properties.setProperty(prefix + '_' + i, chunks[i]);
  }

  // Remove the tail of a previous, longer document so a stale chunk can never
  // be appended to a shorter one.
  for (var stale = chunks.length; stale < 200; stale++) {
    if (properties.getProperty(prefix + '_' + stale) === null) break;
    properties.deleteProperty(prefix + '_' + stale);
  }

  return chunks.length;
}

/* ------------------------------ crypto ------------------------------ */

/** HMAC-SHA256 over raw bytes. Apps Script returns signed bytes; the XOR in
    PBKDF2 below relies on that, so nothing is normalised here. */
function orgHmacBytes_(messageBytes, keyBytes) {
  return Utilities.computeHmacSha256Signature(messageBytes, keyBytes);
}

function orgBase64_(bytes) {
  return Utilities.base64Encode(bytes);
}

function orgHexToBytes_(hex) {
  var bytes = [];
  for (var i = 0; i < hex.length; i++) bytes.push(hex.charCodeAt(i));
  return bytes;
}

/** The PIN as UTF-8 code units, capped to one byte each. */
function orgPinBytes_(pin) {
  var bytes = [];
  for (var i = 0; i < pin.length; i++) bytes.push(pin.charCodeAt(i) % 256);
  return bytes;
}

/**
 * PBKDF2-HMAC-SHA256, one output block (32 bytes).
 * U1 = HMAC(PIN, salt || INT(1)); Ui = HMAC(PIN, Ui-1); DK = U1 ^ U2 ^ ...
 */
function orgPbkdf2Bytes_(pinBytes, saltBytes, iterations) {
  var seed = saltBytes.concat([0, 0, 0, 1]);
  var block = orgHmacBytes_(seed, pinBytes);
  var result = block.slice(0);

  for (var round = 1; round < iterations; round++) {
    block = orgHmacBytes_(block, pinBytes);
    for (var i = 0; i < result.length; i++) result[i] = result[i] ^ block[i];
  }

  return result;
}

/** 32 hex characters of salt, from two random UUIDs. */
function orgNewSalt_() {
  return (Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '')).slice(0, 32);
}

/**
 * Chooses an iteration count that costs about PBKDF2_TARGET_MS on this
 * runtime, then clamps it. The count that was actually used is stored in the
 * verifier, so a later verification always repeats the same work.
 */
function orgCalibrateIterations_(pinBytes, saltBytes) {
  var started = new Date().getTime();
  orgPbkdf2Bytes_(pinBytes, saltBytes, ORG.PBKDF2_CALIBRATE_ITERATIONS);
  var elapsed = new Date().getTime() - started;

  if (elapsed <= 0) return ORG.PBKDF2_FLOOR;

  var perIteration = elapsed / ORG.PBKDF2_CALIBRATE_ITERATIONS;
  var wanted = Math.round(ORG.PBKDF2_TARGET_MS / perIteration);

  return Math.max(ORG.PBKDF2_FLOOR, Math.min(ORG.PBKDF2_CEIL, wanted));
}

/** Builds the stored verifier. The PIN itself is never written anywhere. */
function orgMakeVerifier_(pin) {
  var salt = orgNewSalt_();
  var pinBytes = orgPinBytes_(pin);
  var saltBytes = orgHexToBytes_(salt);
  var iterations = orgCalibrateIterations_(pinBytes, saltBytes);
  var digest = orgPbkdf2Bytes_(pinBytes, saltBytes, iterations);

  return ORG.PBKDF2_ALGORITHM + '$' + iterations + '$' + salt + '$' + orgBase64_(digest);
}

/**
 * Repeats exactly the work a real verification does, for a submitted id that
 * does not exist. Without it, a wrong id would answer measurably faster than a
 * wrong PIN and the login form would leak which ids are real.
 */
function orgDummyVerifier_() {
  var properties = PropertiesService.getScriptProperties();
  var stored = properties.getProperty('org_dummy_v1');
  if (stored) return stored;

  stored = orgMakeVerifier_(Utilities.getUuid());

  try {
    properties.setProperty('org_dummy_v1', stored);
  } catch (ignored) {}

  return stored;
}

/** true when the PIN matches the stored verifier. Never reveals the PIN. */
function orgCheckVerifier_(pin, verifier) {
  var parts = String(verifier || '').split('$');
  if (parts.length !== 4) return false;
  if (parts[0] !== ORG.PBKDF2_ALGORITHM) return false;

  var iterations = Number(parts[1]);
  if (!isFinite(iterations) || iterations < 1 || iterations > 2000000) return false;

  var digest = orgPbkdf2Bytes_(orgPinBytes_(pin), orgHexToBytes_(parts[2]), iterations);

  return constantTimeEquals_(orgBase64_(digest), parts[3]);
}

/** 64 hex characters of session token, from two random UUIDs. */
function orgNewToken_() {
  return (Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, '')).slice(0, 64);
}

/** Only the hash of a session token is stored, so a store leak is not a login. */
function orgTokenHash_(token) {
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'qqsgp-session|' + token);
  return Utilities.base64EncodeWebSafe(digest).replace(/=+$/, '');
}

/* --------------------------- input policy --------------------------- */

/** Organiser ids are lowercase and URL-safe, so they are easy to type on a phone. */
function orgNormaliseId_(value) {
  return cleanText_(value).toLowerCase();
}

function orgIdValid_(id) {
  return /^[a-z0-9][a-z0-9._-]*$/.test(id) && id.length >= ORG.ID_MIN && id.length <= ORG.ID_MAX;
}

/**
 * The PIN policy. A short all-numeric PIN is genuinely weaker than a password:
 * six digits is a one-in-a-million guess and eight is not much better against
 * an offline attacker, which is why the verifier is slow, the account locks
 * after five wrong tries, and a longer alphanumeric PIN is recommended.
 */
function orgPinProblem_(id, pin) {
  if (typeof pin !== 'string') return 'Enter your PIN.';
  if (pin.length < ORG.PIN_MIN) return 'The PIN must be at least ' + ORG.PIN_MIN + ' characters.';
  if (pin.length > ORG.PIN_MAX) return 'The PIN must be ' + ORG.PIN_MAX + ' characters or fewer.';
  if (/^\s|\s$/.test(pin)) return 'The PIN cannot start or end with a space.';
  if (/[\x00-\x1f]/.test(pin)) return 'The PIN cannot contain control characters.';

  var lower = pin.toLowerCase();
  var compact = lower.replace(/[^a-z0-9]/g, '');

  if (compact.length && /^(.)\1*$/.test(compact)) {
    return 'That PIN is one character repeated. Choose something less predictable.';
  }
  if (orgIsSequence_(compact)) {
    return 'That PIN is a straight run of characters. Choose something less predictable.';
  }
  if (ORG_WEAK_PINS.indexOf(compact) !== -1) {
    return 'That PIN is too common. Choose something less predictable.';
  }
  if (id) {
    var idCompact = id.replace(/[^a-z0-9]/g, '');
    if (idCompact && compact === idCompact) return 'The PIN cannot be your organiser ID.';
    if (idCompact.length >= ORG.ID_MIN && compact.indexOf(idCompact) !== -1) {
      return 'The PIN cannot contain your organiser ID.';
    }
  }

  return '';
}

/** true for 4 or more characters stepping by one, up or down, e.g. 1234 or 8765. */
function orgIsSequence_(compact) {
  if (compact.length < 4) return false;

  for (var start = 0; start + 4 <= compact.length; start++) {
    var step = compact.charCodeAt(start + 1) - compact.charCodeAt(start);
    if (step !== 1 && step !== -1) continue;

    var run = 2;
    while (start + run < compact.length &&
           compact.charCodeAt(start + run) - compact.charCodeAt(start + run - 1) === step) {
      run++;
    }
    if (run >= 4) return true;
  }

  return false;
}

function orgCleanDevice_(value) {
  var label = cleanText_(value).replace(/[^\w .\-()/]/g, '').slice(0, 60);
  return label || 'Unnamed device';
}

/* ---------------------------- the accounts ---------------------------- */

function orgAccounts_() {
  return orgStoreRead_(ORG.ACCOUNTS_PROPERTY);
}

function orgFindAccount_(id) {
  var wanted = orgNormaliseId_(id);
  var accounts = orgAccounts_();

  for (var i = 0; i < accounts.length; i++) {
    if (orgNormaliseId_(accounts[i].id) === wanted) return accounts[i];
  }

  return null;
}

/** Everything the browser may know about an account. The verifier never leaves. */
function orgPublicAccount_(account) {
  if (!account) return null;
  return {
    id: account.id,
    name: account.name || account.id,
    role: account.role === ORG_ROLE.SUPER ? ORG_ROLE.SUPER : ORG_ROLE.ORGANIZER,
    enabled: account.enabled !== false,
    created: account.created || '',
    createdBy: account.createdBy || '',
    pinChanged: account.pinChanged || '',
    lastLogin: account.lastLogin || '',
    lastDevice: account.lastDevice || ''
  };
}

/** Never logs or returns a PIN; the caller only sees how many accounts exist. */
function orgCountSuperAdmins_(accounts) {
  var count = 0;
  for (var i = 0; i < (accounts || []).length; i++) {
    if (accounts[i].role === ORG_ROLE.SUPER && accounts[i].enabled !== false) count++;
  }
  return count;
}

/**
 * Creates an account. The PIN is hashed here and discarded; it is not stored,
 * not returned and not logged. Only a Super Admin, or the one-time setup
 * helper run from the sheet menu, can reach this.
 */
function orgCreateAccount_(options) {
  var id = orgNormaliseId_(options && options.id);
  var pin = (options && options.pin) || '';
  var role = (options && options.role) === ORG_ROLE.SUPER ? ORG_ROLE.SUPER : ORG_ROLE.ORGANIZER;

  if (!orgIdValid_(id)) {
    return {
      ok: false,
      code: 'ORGID',
      error: 'The organiser ID must be ' + ORG.ID_MIN + '-' + ORG.ID_MAX +
        ' characters: letters, numbers, dot, dash or underscore, starting with a letter or number.'
    };
  }

  var problem = orgPinProblem_(id, pin);
  if (problem) return { ok: false, code: 'PIN', error: problem };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'The account store is busy. Try again in a moment.' };
  }

  try {
    var accounts = orgAccounts_();
    for (var i = 0; i < accounts.length; i++) {
      if (orgNormaliseId_(accounts[i].id) === id) {
        return { ok: false, code: 'EXISTS', error: 'That organiser ID is already taken.' };
      }
    }

    var name = cleanText_(options && options.name).slice(0, ORG.NAME_MAX) || id;
    var now = new Date().toISOString();
    var account = {
      id: id,
      name: name,
      role: role,
      enabled: true,
      verifier: orgMakeVerifier_(pin),
      created: now,
      createdBy: cleanText_(options && options.createdBy).slice(0, ORG.ID_MAX) || 'setup',
      pinChanged: now,
      lastLogin: '',
      lastDevice: ''
    };

    accounts.push(account);
    orgStoreWrite_(ORG.ACCOUNTS_PROPERTY, accounts);

    return { ok: true, account: orgPublicAccount_(account), accounts: accounts.length };
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

/**
 * Changes one account. Two rules are enforced here, not in the browser: the
 * last enabled Super Admin can never be demoted or disabled (that would lock
 * everybody out of account management), and a PIN change always invalidates
 * that account's existing sessions.
 */
function orgUpdateAccount_(id, patch, actor) {
  var wanted = orgNormaliseId_(id);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'The account store is busy. Try again in a moment.' };
  }

  try {
    var accounts = orgAccounts_();
    var index = -1;
    for (var i = 0; i < accounts.length; i++) {
      if (orgNormaliseId_(accounts[i].id) === wanted) { index = i; break; }
    }
    if (index === -1) return { ok: false, code: 'NOACCOUNT', error: 'That organiser account no longer exists.' };

    var account = accounts[index];
    var next = {
      id: account.id,
      name: account.name,
      role: account.role,
      enabled: account.enabled !== false,
      verifier: account.verifier,
      created: account.created,
      createdBy: account.createdBy,
      pinChanged: account.pinChanged,
      lastLogin: account.lastLogin,
      lastDevice: account.lastDevice
    };

    if (patch.role !== undefined) {
      next.role = patch.role === ORG_ROLE.SUPER ? ORG_ROLE.SUPER : ORG_ROLE.ORGANIZER;
    }
    if (patch.enabled !== undefined) next.enabled = patch.enabled === true || patch.enabled === 'true';
    if (patch.name !== undefined) next.name = cleanText_(patch.name).slice(0, ORG.NAME_MAX) || next.id;

    if (patch.pin !== undefined && patch.pin !== '') {
      var problem = orgPinProblem_(next.id, patch.pin);
      if (problem) return { ok: false, code: 'PIN', error: problem };
      next.verifier = orgMakeVerifier_(patch.pin);
      next.pinChanged = new Date().toISOString();
    }

    var demoting = !(next.role === ORG_ROLE.SUPER && next.enabled);
    if (demoting) {
      var remaining = 0;
      for (var j = 0; j < accounts.length; j++) {
        if (j === index) continue;
        if (accounts[j].role === ORG_ROLE.SUPER && accounts[j].enabled !== false) remaining++;
      }
      if (remaining === 0) {
        return {
          ok: false,
          code: 'LASTSUPER',
          error: 'This is the only active Super Admin. Give another organiser that role first, or create one.'
        };
      }
    }

    accounts[index] = next;
    orgStoreWrite_(ORG.ACCOUNTS_PROPERTY, accounts);

    // A PIN reset, a disable, or a role change ends whichever sessions that
    // account is holding, on every device.
    var revoked = 0;
    if (patch.pin !== undefined && patch.pin !== '') revoked = orgRevokeAccountSessions_(next.id);
    if (patch.enabled !== undefined && !next.enabled) revoked += orgRevokeAccountSessions_(next.id);
    if (patch.role !== undefined && next.role !== account.role) revoked += orgRevokeAccountSessions_(next.id);

    return {
      ok: true,
      account: orgPublicAccount_(next),
      sessionsRevoked: revoked,
      actor: actor ? actor.id : ''
    };
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

/** Deletes an account outright. The last Super Admin cannot be removed. */
function orgDeleteAccount_(id) {
  var wanted = orgNormaliseId_(id);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'The account store is busy. Try again in a moment.' };
  }

  try {
    var accounts = orgAccounts_();
    var kept = [];
    var found = false;

    for (var i = 0; i < accounts.length; i++) {
      if (orgNormaliseId_(accounts[i].id) === wanted) { found = true; continue; }
      kept.push(accounts[i]);
    }
    if (!found) return { ok: false, code: 'NOACCOUNT', error: 'That organiser account no longer exists.' };
    if (orgCountSuperAdmins_(kept) === 0) {
      return { ok: false, code: 'LASTSUPER', error: 'This is the only Super Admin. Add another one before deleting it.' };
    }

    orgStoreWrite_(ORG.ACCOUNTS_PROPERTY, kept);
    var revoked = orgRevokeAccountSessions_(wanted);

    return { ok: true, deleted: wanted, sessionsRevoked: revoked };
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

/* ----------------------------- sessions ----------------------------- */

function orgSessions_() {
  return orgStoreRead_(ORG.SESSIONS_PROPERTY);
}

/** Drops expired sessions and caps the store so it can never grow unbounded. */
function orgPruneSessions_(sessions, nowMs, keepTokenHash) {
  var alive = [];
  var perAccount = {};

  // Newest first, so the cap always discards the oldest device.
  var ordered = sessions.slice(0).sort(function (a, b) {
    return (Number(b.seen) || 0) - (Number(a.seen) || 0);
  });

  for (var i = 0; i < ordered.length; i++) {
    var session = ordered[i];
    if (!session || !session.t) continue;

    var expired = nowMs > Number(session.abs) || nowMs > Number(session.idle);
    if (expired && session.t !== keepTokenHash) continue;

    var id = String(session.a || '');
    perAccount[id] = perAccount[id] || 0;
    if (perAccount[id] >= ORG.MAX_SESSIONS_PER_ACCOUNT) continue;
    perAccount[id]++;

    if (alive.length >= ORG.MAX_SESSIONS_TOTAL) continue;
    alive.push(session);
  }

  return alive;
}

function orgCreateSession_(account, device, remember) {
  var now = new Date().getTime();
  var token = orgNewToken_();
  var hash = orgTokenHash_(token);

  var absolute = now + (remember ? ORG.REMEMBER_ABSOLUTE_SECONDS : ORG.ABSOLUTE_SECONDS) * 1000;
  var record = {
    t: hash,
    a: account.id,
    iat: now,
    seen: now,
    idle: now + ORG.IDLE_SECONDS * 1000,
    abs: absolute,
    dev: orgCleanDevice_(device)
  };

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'Could not start a session right now. Try again.' };
  }

  try {
    var sessions = orgPruneSessions_(orgSessions_(), now, hash);
    sessions.push(record);
    orgStoreWrite_(ORG.SESSIONS_PROPERTY, sessions);
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }

  return {
    ok: true,
    session: token,
    device: record.dev,
    idleMinutes: Math.round(ORG.IDLE_SECONDS / 60),
    expiresAt: new Date(absolute).toISOString()
  };
}

/**
 * Turns a session token into an actor. Anything expired, revoked, unknown, or
 * belonging to a disabled account is refused, and the stored session is
 * dropped when it is found to be dead.
 */
function orgResolveSession_(token) {
  if (typeof token !== 'string' || !/^[a-f0-9]{64}$/.test(token)) {
    return { ok: false, code: 'AUTH', error: 'Sign in to continue.' };
  }

  var hash = orgTokenHash_(token);
  var now = new Date().getTime();
  var sessions = orgSessions_();
  var index = -1;

  for (var i = 0; i < sessions.length; i++) {
    if (sessions[i] && sessions[i].t === hash) { index = i; break; }
  }

  if (index === -1) return { ok: false, code: 'SESSION', error: 'Your session is no longer valid. Sign in again.' };

  var session = sessions[index];
  if (now > Number(session.abs) || now > Number(session.idle)) {
    orgDropSession_(hash);
    return { ok: false, code: 'SESSION', error: 'Your session expired. Sign in again.' };
  }

  var account = orgFindAccount_(session.a);
  if (!account || account.enabled === false) {
    orgRevokeAccountSessions_(session.a);
    return {
      ok: false,
      code: 'SESSION',
      error: account ? 'This organiser account has been disabled.' : 'Your account is no longer available.'
    };
  }

  // Sliding idle timeout, written at most once every SLIDE_AFTER_SECONDS so a
  // 30-second auto-refresh does not rewrite the store on every poll.
  if (now - Number(session.seen) > ORG.SLIDE_AFTER_SECONDS * 1000) {
    session.seen = now;
    session.idle = now + ORG.IDLE_SECONDS * 1000;
    sessions[index] = session;
    try {
      orgStoreWrite_(ORG.SESSIONS_PROPERTY, sessions);
    } catch (ignored) {}
  }

  return {
    ok: true,
    actor: {
      id: account.id,
      name: account.name || account.id,
      role: account.role === ORG_ROLE.SUPER ? ORG_ROLE.SUPER : ORG_ROLE.ORGANIZER,
      source: 'session'
    },
    session: { device: session.dev || '', expiresAt: new Date(Number(session.abs)).toISOString() }
  };
}

function orgDropSession_(hash) {
  var sessions = orgSessions_();
  var kept = [];
  for (var i = 0; i < sessions.length; i++) {
    if (sessions[i] && sessions[i].t === hash) continue;
    kept.push(sessions[i]);
  }
  orgStoreWrite_(ORG.SESSIONS_PROPERTY, kept);
  return true;
}

function orgRevokeSession_(token) {
  if (typeof token !== 'string' || !token) return 0;
  return orgDropSession_(orgTokenHash_(token)) ? 1 : 0;
}

/** Ends every session an account holds, on every device. */
function orgRevokeAccountSessions_(id) {
  var wanted = orgNormaliseId_(id);
  var sessions = orgSessions_();
  var kept = [];
  var removed = 0;

  for (var i = 0; i < sessions.length; i++) {
    if (sessions[i] && orgNormaliseId_(sessions[i].a) === wanted) { removed++; continue; }
    kept.push(sessions[i]);
  }

  if (removed) orgStoreWrite_(ORG.SESSIONS_PROPERTY, kept);
  return removed;
}

/** Session list for the Super Admin view. Tokens are never included. */
function orgSessionList_() {
  var now = new Date().getTime();
  var sessions = orgPruneSessions_(orgSessions_(), now, '');
  var out = [];

  for (var i = 0; i < sessions.length; i++) {
    var session = sessions[i];
    var account = orgFindAccount_(session.a);
    out.push({
      id: String(session.t).slice(0, 10),
      handle: String(session.t),
      organiser: session.a,
      name: account ? (account.name || account.id) : session.a,
      role: account ? account.role : 'UNKNOWN',
      device: session.dev || 'Unnamed device',
      started: new Date(Number(session.iat)).toISOString(),
      lastSeen: new Date(Number(session.seen)).toISOString(),
      expiresAt: new Date(Number(session.abs)).toISOString()
    });
  }

  out.sort(function (a, b) { return a.lastSeen < b.lastSeen ? 1 : -1; });
  return out;
}

/* ---------------------- lockout and rate limiting ---------------------- */

/* Keys are derived from a hash of the submitted id, so a crafted id cannot
   turn into a malformed cache key or collide with another account's counter. */
function orgFailKey_(id) { return 'org_f_' + orgTokenHash_(String(id || '').toLowerCase()).slice(0, 24); }
function orgLockKey_(id) { return 'org_l_' + orgTokenHash_(String(id || '').toLowerCase()).slice(0, 24); }

/** Seconds left on the lockout for this id, or 0 when it is not locked. */
function orgLockRemaining_(id) {
  var cache = CacheService.getScriptCache();
  var lockedUntil = Number(cache.get(orgLockKey_(id)) || 0);
  var left = Math.ceil((lockedUntil - new Date().getTime()) / 1000);
  return left > 0 ? left : 0;
}

function orgRecordLoginFail_(id) {
  var cache = CacheService.getScriptCache();
  var fails = Number(cache.get(orgFailKey_(id)) || 0) + 1;
  var window = ORG.LOGIN_FAIL_WINDOW_SECONDS;

  if (fails >= ORG.LOGIN_MAX_FAILS) {
    cache.put(orgLockKey_(id), String(new Date().getTime() + ORG.LOGIN_LOCK_SECONDS * 1000), ORG.LOGIN_LOCK_SECONDS);
    cache.put(orgFailKey_(id), String(fails), window);
    return { locked: true, fails: fails };
  }

  cache.put(orgFailKey_(id), String(fails), window);
  return { locked: false, fails: fails };
}

function orgClearLoginFails_(id) {
  var cache = CacheService.getScriptCache();
  cache.remove(orgFailKey_(id));
  cache.remove(orgLockKey_(id));
}

/* ------------------------------- audit ------------------------------- */

var AUDIT_HEADERS = ['Timestamp', 'Actor', 'Role', 'Action', 'Target', 'Detail', 'Result'];

/**
 * Appends one audit row. Recording must never break the operation it
 * describes: no PIN, no session token and no registration phone number is ever
 * written here, and any failure is swallowed after being logged.
 */
function orgAudit_(actor, action, target, detail, result) {
  try {
    var spreadsheet = openBook_();
    if (!spreadsheet) return false;

    var sheet = spreadsheet.getSheetByName(ORG.AUDIT_SHEET_NAME);
    if (!sheet) {
      sheet = spreadsheet.insertSheet(ORG.AUDIT_SHEET_NAME);
      sheet.getRange(1, 1, 1, AUDIT_HEADERS.length).setValues([AUDIT_HEADERS]).setFontWeight('bold');
      sheet.setFrozenRows(1);
    }

    var who = actor ? (actor.id || '') : '';
    var role = actor ? (actor.role || '') : '';
    var safeDetail = cleanText_(detail).replace(/[\r\n]+/g, ' ').slice(0, 200);

    sheet.appendRow([
      new Date(),
      cleanText_(who).slice(0, ORG.ID_MAX) || 'anonymous',
      cleanText_(role).slice(0, 12),
      cleanText_(action).slice(0, 40),
      cleanText_(target).slice(0, 40),
      safeDetail,
      cleanText_(result).slice(0, 20) || 'ok'
    ]);

    if (sheet.getLastRow() > ORG.AUDIT_MAX_ROWS + 1) {
      sheet.deleteRows(2, sheet.getLastRow() - ORG.AUDIT_MAX_ROWS - 1);
    }

    return true;
  } catch (error) {
    console.log('Audit write failed: ' + messageOf_(error));
    return false;
  }
}

function orgAuditList_(payload) {
  var spreadsheet = openBook_();
  var sheet = spreadsheet ? spreadsheet.getSheetByName(ORG.AUDIT_SHEET_NAME) : null;
  var pageSize = Math.min(Math.max(Number(payload.pageSize) || ORG.AUDIT_PAGE_SIZE, 1), 100);
  var page = Math.max(Number(payload.page) || 1, 1);

  if (!sheet || sheet.getLastRow() < 2) {
    return { ok: true, entries: [], total: 0, page: page, pageSize: pageSize };
  }

  var rows = sheet.getLastRow() - 1;
  var values = sheet.getRange(2, 1, rows, AUDIT_HEADERS.length).getValues();
  var entries = [];

  for (var i = values.length - 1; i >= 0; i--) {
    var at = values[i][0];
    entries.push({
      at: isDate_(at) ? at.toISOString() : cleanText_(at),
      atLabel: isDate_(at)
        ? Utilities.formatDate(at, Session.getScriptTimeZone(), 'dd MMM yyyy, hh:mm a')
        : cleanText_(at),
      actor: cleanText_(values[i][1]),
      role: cleanText_(values[i][2]),
      action: cleanText_(values[i][3]),
      target: cleanText_(values[i][4]),
      detail: cleanText_(values[i][5]),
      result: cleanText_(values[i][6])
    });
  }

  var start = (page - 1) * pageSize;
  return {
    ok: true,
    entries: entries.slice(start, start + pageSize),
    total: entries.length,
    page: page,
    pageSize: pageSize,
    generatedAt: new Date().toISOString()
  };
}

/* --------------------------- sign in and out --------------------------- */

/** Records the last successful sign-in without touching the verifier. */
function orgTouchAccount_(id, device) {
  try {
    var accounts = orgAccounts_();
    for (var i = 0; i < accounts.length; i++) {
      if (orgNormaliseId_(accounts[i].id) === id) {
        accounts[i].lastLogin = new Date().toISOString();
        accounts[i].lastDevice = device;
        orgStoreWrite_(ORG.ACCOUNTS_PROPERTY, accounts);
        return true;
      }
    }
  } catch (ignored) {}
  return false;
}

/**
 * POST ?action=admin with { action:'login', organiserId, pin, device, remember }.
 *
 * Runs before authorisation because its whole job is to create the session.
 * An unknown id is put through exactly the same PBKDF2 work as a real one, so
 * the response time does not say whether the id exists.
 */
function orgLogin_(payload) {
  var id = orgNormaliseId_(payload.organiserId || payload.id);
  var pin = typeof payload.pin === 'string' ? payload.pin : '';
  var device = orgCleanDevice_(payload.device);

  if (!id || id.length > 64 || !pin) {
    return { ok: false, code: 'CREDENTIALS', error: 'Enter your organiser ID and personal PIN.' };
  }

  var locked = orgLockRemaining_(id);
  if (locked > 0) {
    return {
      ok: false,
      code: 'LOCKED',
      retryAfterSeconds: locked,
      error: 'Too many failed attempts. Try again in ' + Math.max(1, Math.ceil(locked / 60)) + ' minute(s).'
    };
  }

  var account = orgFindAccount_(id);
  var matches = false;

  try {
    matches = orgCheckVerifier_(pin, account ? account.verifier : orgDummyVerifier_());
  } catch (error) {
    console.log('PIN verification failed: ' + messageOf_(error));
    return { ok: false, code: 'SERVER', error: 'Could not verify the PIN right now. Try again.' };
  }

  if (!account || !matches) {
    var fail = orgRecordLoginFail_(id);
    orgAudit_({ id: id, role: '' }, 'login', id, fail.locked ? 'locked out' : '', 'refused');
    return {
      ok: false,
      code: 'CREDENTIALS',
      attemptsLeft: Math.max(0, ORG.LOGIN_MAX_FAILS - fail.fails),
      error: fail.locked
        ? 'Too many failed attempts. This ID is locked for ' + Math.max(1, Math.ceil(ORG.LOGIN_LOCK_SECONDS / 60)) + ' minute(s).'
        : 'That organiser ID and PIN do not match.'
    };
  }

  if (account.enabled === false) {
    orgAudit_({ id: id, role: account.role }, 'login', id, 'disabled account', 'refused');
    return { ok: false, code: 'DISABLED', error: 'This organiser account is disabled. Ask a Super Admin to enable it.' };
  }

  orgClearLoginFails_(id);

  var session = orgCreateSession_(account, device, payload.remember === true || payload.remember === 'true');
  if (!session.ok) return session;

  orgTouchAccount_(account.id, device);
  orgAudit_({ id: account.id, role: account.role }, 'login', account.id, device, 'ok');

  return {
    ok: true,
    actor: {
      id: account.id,
      name: account.name || account.id,
      role: account.role === ORG_ROLE.SUPER ? ORG_ROLE.SUPER : ORG_ROLE.ORGANIZER,
      source: 'session'
    },
    session: session.session,
    device: device,
    idleMinutes: session.idleMinutes,
    expiresAt: session.expiresAt,
    permissions: orgPermissionsOf_(account.role)
  };
}

/** Ends the session named by the token. Safe to call with a dead token. */
function orgLogout_(payload) {
  var token = cleanText_(payload.session);
  var revoked = token ? orgRevokeSession_(token) : 0;

  if (revoked) {
    var resolved = null;
    try {
      resolved = null;
    } catch (ignored) {}
    orgAudit_({ id: 'session', role: '' }, 'logout', '', '', 'ok');
  }

  return { ok: true, revoked: revoked };
}

function orgPermissionsOf_(role) {
  return (role === ORG_ROLE.SUPER ? ORG_PERMISSIONS.SUPER : ORG_PERMISSIONS.ORGANIZER).slice(0);
}

/* ------------------------ authorisation and roles ------------------------ */

/**
 * Decides who is calling. A session token is the normal path; the legacy
 * dashboard key is kept as a break-glass Super Admin credential so the owner
 * cannot be locked out of their own tournament, and it can be retired at any
 * time by deleting the admin_key property (see ADMIN.md).
 */
function orgAuthorize_(payload) {
  var token = typeof payload.session === 'string' ? payload.session : '';
  if (token) return orgResolveSession_(token);

  if (adminAuthorized_(payload.key)) {
    return {
      ok: true,
      actor: { id: 'dashboard-key', name: 'Dashboard key', role: ORG_ROLE.SUPER, source: 'key' },
      session: null
    };
  }

  return { ok: false, code: 'AUTH', error: 'Wrong or missing dashboard key.' };
}

/** Server-side permission check. The browser never decides this. */
function orgAllowedTo_(actor, action) {
  var needed = ORG_ACTION_PERMISSION[action];
  // Deny by default. An action without a permission entry is a bug, not an
  // open door, so it is refused instead of being allowed to everybody.
  if (!needed) return false;
  return orgPermissionsOf_(actor.role).indexOf(needed) !== -1;
}

/* --------------------------- account actions --------------------------- */

/**
 * Returns a result for an account or session action, or null when the action
 * belongs to the registration API below. Every branch re-checks the role: the
 * only reason an Organizer cannot manage organisers is this code, not the
 * fact that the panel is hidden.
 */
function orgHandleAccountAction_(action, payload, actor) {
  if (action === 'session-info') {
    return {
      ok: true,
      actor: actor,
      permissions: orgPermissionsOf_(actor.role),
      session: actor.source === 'session' ? payload.session : null
    };
  }

  if (action === 'account-list') {
    var accounts = orgAccounts_();
    return {
      ok: true,
      accounts: accounts.map(orgPublicAccount_),
      superAdmins: orgCountSuperAdmins_(accounts),
      sessions: orgSessionList_(),
      generatedAt: new Date().toISOString()
    };
  }

  if (action === 'account-create') {
    var created = orgCreateAccount_({
      id: payload.organiserId,
      name: payload.name,
      pin: payload.pin,
      role: payload.role,
      createdBy: actor.id
    });
    if (!created.ok) return created;
    orgAudit_(actor, 'account-create', created.account.id, created.account.role, 'ok');
    return { ok: true, account: created.account, accounts: created.accounts };
  }

  if (action === 'account-update') {
    var update = orgUpdateAccount_(payload.id, {
      role: payload.role,
      enabled: payload.enabled,
      name: payload.name
    }, actor);
    if (!update.ok) return update;
    orgAudit_(actor, 'account-update', update.account.id,
      'role=' + update.account.role + ' enabled=' + update.account.enabled, 'ok');
    return update;
  }

  if (action === 'account-reset-pin') {
    if (payload.pin === undefined || payload.pin === '') {
      return { ok: false, code: 'PIN', error: 'Provide the new PIN.' };
    }
    var reset = orgUpdateAccount_(payload.id, { pin: payload.pin }, actor);
    if (!reset.ok) return reset;
    orgAudit_(actor, 'account-reset-pin', reset.account.id, '', 'ok');
    return { ok: true, account: reset.account, sessionsRevoked: reset.sessionsRevoked };
  }

  if (action === 'account-delete') {
    var deleted = orgDeleteAccount_(payload.id);
    if (!deleted.ok) return deleted;
    orgAudit_(actor, 'account-delete', deleted.deleted, 'sessions=' + deleted.sessionsRevoked, 'ok');
    return deleted;
  }

  if (action === 'session-list') {
    return { ok: true, sessions: orgSessionList_(), generatedAt: new Date().toISOString() };
  }

  if (action === 'session-revoke') {
    var handle = cleanText_(payload.handle);
    if (!/^[A-Za-z0-9_-]{20,44}$/.test(handle)) {
      return { ok: false, code: 'SESSION', error: 'Unknown session.' };
    }
    var sessions = orgSessions_();
    var owner = '';
    for (var i = 0; i < sessions.length; i++) {
      if (sessions[i] && sessions[i].t === handle) { owner = sessions[i].a; break; }
    }
    if (!owner) return { ok: false, code: 'SESSION', error: 'That session has already ended.' };
    orgDropSession_(handle);
    orgAudit_(actor, 'session-revoke', owner, 'device=' + cleanText_((payload.device || '')).slice(0, 40), 'ok');
    return { ok: true, revoked: true, organiser: owner };
  }

  if (action === 'account-revoke-sessions') {
    var id = orgNormaliseId_(payload.id);
    if (!orgFindAccount_(id)) return { ok: false, code: 'NOACCOUNT', error: 'That organiser account no longer exists.' };
    var removed = orgRevokeAccountSessions_(id);
    orgAudit_(actor, 'account-revoke-sessions', id, 'ended=' + removed, 'ok');
    return { ok: true, revoked: removed };
  }

  if (action === 'self-change-pin') {
    if (actor.source !== 'session') {
      return { ok: false, code: 'SESSION', error: 'Sign in with your own account to change your PIN.' };
    }

    var me = orgFindAccount_(actor.id);
    if (!me) return { ok: false, code: 'NOACCOUNT', error: 'Your account is no longer available.' };

    var current = typeof payload.currentPin === 'string' ? payload.currentPin : '';
    if (!current || !orgCheckVerifier_(current, me.verifier)) {
      orgAudit_(actor, 'self-change-pin', actor.id, 'wrong current PIN', 'refused');
      return { ok: false, code: 'CREDENTIALS', error: 'Your current PIN is not correct.' };
    }

    var changed = orgUpdateAccount_(actor.id, { pin: payload.newPin }, actor);
    if (!changed.ok) return changed;

    // The change just ended every session for this account, this one included,
    // so a fresh session is issued instead of leaving the organiser signed out
    // mid-task on the device they are holding.
    var account = orgFindAccount_(actor.id);
    var fresh = orgCreateSession_(account, orgCleanDevice_(payload.device), false);
    orgAudit_(actor, 'self-change-pin', actor.id, 'sessions ended=' + changed.sessionsRevoked, 'ok');

    return { ok: true, session: fresh.ok ? fresh.session : '', endsOtherDevices: changed.sessionsRevoked };
  }

  if (action === 'audit-list') {
    var log = orgAuditList_(payload);
    if (log.ok) log.actor = actor;
    return log;
  }

  return null;
}

/* ================================================================
   ROW LOOKUP
   ----------------------------------------------------------------
   Records are addressed by a hash of their timestamp and team name.
   The dashboard recomputes it, so a caller cannot name a row.
   ================================================================ */

/** Finds the 1-based sheet row for a record id, or -1. */
function findRowById_(sheet, id) {
  var rows = countTeams_(sheet);
  if (rows === 0) return -1;

  var values = sheet.getRange(2, 1, rows, HEADERS.length).getValues();
  for (var i = 0; i < values.length; i++) {
    if (teamIdFromRow_(values[i]) === id) {
      return i + 2;
    }
  }

  return -1;
}

/**
 * Records a team's own payment choice.
 *   ONLINE -> PENDING VERIFICATION (never PAID)
 *   CASH   -> PENDING, until an organiser receives the cash
 * Repeating the same choice is a no-op, so a refresh or a retry cannot create
 * a second state, and a PAID row can never be dragged back to pending by the
 * team that already paid.
 *//* ================================================================
   VERIFIED ONLINE PAYMENTS (YOUPI PG)
   ----------------------------------------------------------------
   The old online flow was a claim dressed up as automation: the team typed
   a reference, the row said PAID, and nothing had checked the money. This
   section replaces it end to end.

   The shape of a payment now:

     1. payorder    Validates the form, snapshots the live fee, opens a
                    session at the configured gateway for exactly that
                    amount, and records the attempt in PaymentDrafts. No
                    registration row exists yet.
     2. paystatus   Asks the gateway, with our secret key, what happened to
                    that session. Only a confirmed payment, in INR, for the
                    exact snapshotted fee, against the session we opened, may
                    register the team.
     3. paywebhook  The provider's doorbell. It is used to find the draft;
                    the amount and the status always come from step 2's API
                    answer. A forged callback therefore cannot create a paid
                    row - it can only make us ask the gateway a question.
     4. finalise    Under a script lock, writes the row once, stores the
                    payment ids and the verified amount, and audits both the
                    payment and the registration.

   Which gateway is used is deployment configuration:

     * YOUPI PG (default) - hosted checkout page on the merchant's own
       instance. The page embeds that checkout. YouPI decides whether money
       arrived by observing bank SMS / Gmail alerts and reports a
       verificationLevel; anything below the configured level is held for an
       organiser instead of registering a team.
   YouPI's signature header cannot be read by Apps Script, so its callback is
   treated as a doorbell: the proof is always a fresh API answer, fetched over
   TLS with the merchant secret. A proxy is only needed if signature-level
   checking is required as well.
   ================================================================ */

var SETTINGS_HEADERS = ['Key', 'Value', 'Updated At', 'Updated By'];
var SETTING_FEE = 'entry_fee';

var DRAFT_HEADERS = [
  'Token', 'Created At', 'Expires At', 'Team', 'Department', 'Members JSON',
  'WhatsApp Consent', 'Fee', 'Currency', 'Order ID', 'QR ID', 'QR Image URL',
  'Status', 'Payment ID', 'Paid Amount', 'Registration ID', 'Last Checked At',
  'Provider', 'Checkout URL', 'Verification'
];

var DCOL = {
  TOKEN: 1, CREATED: 2, EXPIRES: 3, TEAM: 4, DEPT: 5, MEMBERS: 6,
  CONSENT: 7, FEE: 8, CURRENCY: 9, ORDER: 10, QR: 11, QR_IMAGE: 12,
  STATUS: 13, PAYMENT: 14, PAID_AMOUNT: 15, REG: 16, CHECKED: 17,
  PROVIDER: 18, CHECKOUT: 19, VERIFICATION: 20
};

var DRAFT = {
  OPEN: 'OPEN',
  CREATING: 'CREATING',
  FINALISED: 'FINALISED',
  CANCELLED: 'CANCELLED',
  EXPIRED: 'EXPIRED',
  MISMATCH: 'MISMATCH',
  // The provider answered, but not in the shape only the owning merchant can
  // see. That is not evidence this account was paid, so the attempt is closed
  // and deliberately kept OUT of the organiser review queue: a payment that
  // went somewhere else must never be accepted by hand here.
  IDENTITY: 'IDENTITY MISMATCH',
  UNPLACED: 'PAID - NO SLOT',
  // The gateway observed a credit on the receiving account but has NOT
  // reconciled it against the bank statement. That is evidence of money, not
  // of settlement: the team is not registered and the attempt cannot be
  // reused, so nobody pays twice while a reconciliation is outstanding.
  OBSERVED: 'OBSERVED - AWAITING RECONCILIATION',
  // The gateway says money arrived and is reconciled, but its own confidence
  // is below the level this event requires. A human decides; the team is not
  // registered yet.
  UNVERIFIED: 'NEEDS REVIEW'
};

var PAY_ACTOR = { id: 'payment-gateway', role: 'PAYMENT' };

/* ------------------------------ settings ------------------------------ */

function settingsSheet_() {
  var book = openBook_();
  if (!book) throw new Error('No spreadsheet found.');

  var sheet = book.getSheetByName(CONFIG.PAYMENT_SETTINGS_SHEET);
  if (!sheet) {
    sheet = book.insertSheet(CONFIG.PAYMENT_SETTINGS_SHEET);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, SETTINGS_HEADERS.length).setValues([SETTINGS_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  return sheet;
}

/** All settings as a plain object. A broken tab must never stop a payment. */
function readSettings_() {
  var out = {};
  try {
    var sheet = settingsSheet_();
    var rows = sheet.getLastRow() - 1;
    if (rows < 1) return out;
    var values = sheet.getRange(2, 1, rows, 2).getValues();
    for (var i = 0; i < values.length; i++) {
      var key = cleanText_(values[i][0]);
      if (key) out[key] = cleanText_(values[i][1]);
    }
  } catch (ignored) {}
  return out;
}

/**
 * The live entry fee. The Settings tab is the single source of truth; the
 * constant in CONFIG is only the default for a sheet that has never been
 * configured. Anything unreadable falls back instead of charging a team zero.
 */
function entryFee_() {
  var raw = readSettings_()[SETTING_FEE];
  var value = Number(raw);
  if (isFinite(value) && value >= 1 && value <= 10000) return Math.round(value);
  return CONFIG.TEAM_FEE;
}

function saveEntryFee_(fee, actor) {
  var value = Number(fee);
  if (!isFinite(value) || value < 1 || value > 10000) {
    return { ok: false, code: 'FEE', error: 'The entry fee must be a whole number between 1 and 10000.' };
  }
  value = Math.round(value);

  var sheet = settingsSheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  var stamp = new Date();
  var who = actor ? actor.id : 'organiser';

  if (rows > 0) {
    var values = sheet.getRange(2, 1, rows, 1).getValues();
    for (var i = 0; i < values.length; i++) {
      if (cleanText_(values[i][0]) === SETTING_FEE) {
        sheet.getRange(i + 2, 2, 1, 3).setValues([[value, stamp, who]]);
        return { ok: true, fee: value };
      }
    }
  }

  sheet.appendRow([SETTING_FEE, value, stamp, who]);
  return { ok: true, fee: value };
}

function publicConfig_() {
  // A forced gateway mode with no merchant properties is a misconfiguration,
  // not a reason to leave a team with no way to pay: fall back to the manual
  // path so manual UPI and cash stay available.
  var manual = manualPaymentMode_() || !youpiConfigured_();
  return {
    ok: true,
    fee: entryFee_(),
    currency: CONFIG.PAYMENT_CURRENCY,
    provider: manual ? 'MANUAL' : 'YOUPI',
    // The page must not offer a payment it cannot verify. In manual mode there
    // is no gateway; the team pays by UPI or cash and an organiser verifies it.
    online: manual ? false : youpiConfigured_(),
    manualUpi: manual,
    // A public QR image is optional. The UPI ID itself is never returned: the
    // organiser can show the QR or share the ID privately if they prefer.
    upiQrUrl: manual ? upiQrUrl_() : '',
    // What the page may honestly say about the payment path.
    hosted: !manual,
    label: manual ? 'UPI or cash' : 'YouPI PG',
    minVerification: manual ? 0 : youpiMinVerification_(),
    maxTeams: maxTeams_(),
    generatedAt: new Date().toISOString()
  };
}

/* --------------------------- provider access --------------------------- */

function propertyOr_(name) {
  try {
    return PropertiesService.getScriptProperties().getProperty(name) || '';
  } catch (ignored) {
    return '';
  }
}

function trimSlash_(value) {
  return cleanText_(value).replace(/\/+$/, '');
}

/* ------------------------------ YouPI PG ------------------------------ */

function youpiBaseUrl_() {
  return trimSlash_(propertyOr_(CONFIG.YOUPI_BASE_URL_PROPERTY));
}

/**
 * Names of the Script Properties that keep online payment off, in the order
 * they are checked. Names only - never values, never the key itself - so an
 * organiser can see what is missing without a secret ever leaving the server.
 */
function youpiConfigMissing_() {
  var missing = [];
  if (!/^https?:\/\/[^\s]+$/i.test(youpiBaseUrl_())) {
    missing.push(CONFIG.YOUPI_BASE_URL_PROPERTY);
  }
  if (!propertyOr_(CONFIG.YOUPI_MERCHANT_ID_PROPERTY)) {
    missing.push(CONFIG.YOUPI_MERCHANT_ID_PROPERTY);
  }
  if (!propertyOr_(CONFIG.YOUPI_MERCHANT_KEY_PROPERTY)) {
    missing.push(CONFIG.YOUPI_MERCHANT_KEY_PROPERTY);
  }
  return missing;
}

function youpiConfigured_() {
  return youpiConfigMissing_().length === 0;
}

function youpiMinVerification_() {
  var rawText = cleanText_(propertyOr_(CONFIG.YOUPI_MIN_VERIFICATION_PROPERTY));
  if (!rawText) return CONFIG.YOUPI_DEFAULT_MIN_VERIFICATION;
  var raw = Number(rawText);
  if (!isFinite(raw) || raw < 0 || raw > 2) return CONFIG.YOUPI_DEFAULT_MIN_VERIFICATION;
  return Math.round(raw);
}

/**
 * One call to a self-hosted YouPI PG instance.
 *
 * The merchant key is sent as X-Merchant-Key. YouPI treats that same value as
 * the merchant's webhook secret, so it is kept in Script Properties and never
 * written to a sheet, a log line or a browser response.
 */
function youpiCall_(method, path, payload, extraHeaders) {
  var base = youpiBaseUrl_();
  var merchantId = propertyOr_(CONFIG.YOUPI_MERCHANT_ID_PROPERTY);
  var merchantKey = propertyOr_(CONFIG.YOUPI_MERCHANT_KEY_PROPERTY);
  if (!base || !merchantId || !merchantKey) {
    return { ok: false, code: 'NOT_CONFIGURED', error: 'Online payment is not configured yet.' };
  }

  var headers = {
    'X-Merchant-Id': merchantId,
    'X-Merchant-Key': merchantKey
  };
  if (extraHeaders) {
    Object.keys(extraHeaders).forEach(function (name) { headers[name] = extraHeaders[name]; });
  }

  var options = {
    method: method,
    contentType: 'application/json',
    muteHttpExceptions: true,
    headers: headers
  };
  if (payload) options.payload = JSON.stringify(payload);

  var response;
  try {
    response = UrlFetchApp.fetch(base + path, options);
  } catch (error) {
    return { ok: false, code: 'NETWORK', error: 'The payment gateway could not be reached.' };
  }

  var code = 0;
  var text = '';
  try {
    code = response.getResponseCode();
    text = response.getContentText();
  } catch (ignored) {}

  var body = null;
  try { body = text ? JSON.parse(text) : null; } catch (ignored) {}

  if (code < 200 || code >= 300) {
    return {
      ok: false,
      code: code === 401 ? 'AUTH' : 'PROVIDER',
      status: code,
      error: (body && (body.error || body.message)) || ('The payment gateway returned ' + code + '.')
    };
  }

  return { ok: true, status: code, body: body || {} };
}

/**
 * POST /api/v1/payments on the merchant's own YouPI instance.
 *
 * The order id is generated here (not taken from the browser), the amount is
 * the fee snapshot in rupees with two decimals, and the response's
 * paymentId/checkoutUrl are the only things kept. The customer pays inside
 * YouPI's own checkout page - this site never draws its QR.
 */
function youpiCreatePayment_(token, teamName, fee, expires) {
  var orderId = 'QQGPT-' + String(token).slice(0, 18).toUpperCase();
  var res = youpiCall_('POST', '/api/v1/payments', {
    orderId: orderId,
    amount: Number(fee).toFixed(2),
    currency: CONFIG.PAYMENT_CURRENCY,
    description: 'QQGPT entry fee - ' + cleanText_(teamName).slice(0, 60),
    metadata: { token: token, team: cleanText_(teamName).slice(0, 120), purpose: 'QQGPT entry fee' }
  }, {
    // YouPI returns the existing session for the same order id, but an explicit
    // idempotency key makes a retried create safe even if the order lookup
    // changes. It is derived from our own token, never from the browser.
    'Idempotency-Key': orderId
  });
  if (!res.ok) return res;

  var body = res.body || {};
  var paymentId = cleanText_(body.paymentId);
  var checkoutUrl = cleanText_(body.checkoutUrl);
  if (!paymentId) return { ok: false, code: 'PROVIDER', error: 'The gateway did not return a payment id.' };
  if (!/^https?:\/\/[^\s]+$/i.test(checkoutUrl)) {
    return { ok: false, code: 'PROVIDER', error: 'The gateway did not return a checkout page.' };
  }

  // The order id is ours. A gateway answering about some other order must not
  // be allowed to become this draft's identity.
  var echoed = cleanText_(body.orderId);
  if (echoed && echoed !== orderId) {
    return { ok: false, code: 'PROVIDER', error: 'The gateway answered for a different order.' };
  }

  return {
    ok: true,
    paymentId: paymentId,
    orderId: orderId,
    checkoutUrl: checkoutUrl,
    amount: Number(body.amount) || Number(fee),
    currency: cleanText_(body.currency) || CONFIG.PAYMENT_CURRENCY
  };
}

/* ------------------------------ drafts ------------------------------ */

function draftSheet_() {
  var book = openBook_();
  if (!book) throw new Error('No spreadsheet found.');

  var sheet = book.getSheetByName(CONFIG.PAYMENT_DRAFT_SHEET);
  if (!sheet) {
    sheet = book.insertSheet(CONFIG.PAYMENT_DRAFT_SHEET);
  }

  // An existing tab may predate the provider columns. Widen it instead of
  // writing past the last column, which would throw on every payment.
  if (sheet.getMaxColumns() < DRAFT_HEADERS.length) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), DRAFT_HEADERS.length - sheet.getMaxColumns());
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, DRAFT_HEADERS.length).setValues([DRAFT_HEADERS]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  } else {
    var header = sheet.getRange(1, 1, 1, DRAFT_HEADERS.length).getValues()[0];
    var missing = false;
    for (var i = 0; i < DRAFT_HEADERS.length; i++) {
      if (cleanText_(header[i]) !== DRAFT_HEADERS[i]) { missing = true; break; }
    }
    if (missing) {
      sheet.getRange(1, 1, 1, DRAFT_HEADERS.length).setValues([DRAFT_HEADERS]).setFontWeight('bold');
    }
  }
  return sheet;
}

function newPaymentToken_() {
  return String(Utilities.getUuid()).replace(/-/g, '');
}

function draftFromValues_(row) {
  return {
    token: cleanText_(row[DCOL.TOKEN - 1]),
    created: row[DCOL.CREATED - 1],
    expiresAt: row[DCOL.EXPIRES - 1],
    teamName: cleanText_(row[DCOL.TEAM - 1]),
    department: cleanText_(row[DCOL.DEPT - 1]),
    membersJson: cleanText_(row[DCOL.MEMBERS - 1]),
    consent: cleanText_(row[DCOL.CONSENT - 1]),
    fee: Number(row[DCOL.FEE - 1]) || 0,
    currency: cleanText_(row[DCOL.CURRENCY - 1]),
    orderId: cleanText_(row[DCOL.ORDER - 1]),
    qrId: cleanText_(row[DCOL.QR - 1]),
    qrImageUrl: cleanText_(row[DCOL.QR_IMAGE - 1]),
    status: cleanText_(row[DCOL.STATUS - 1]),
    paymentId: cleanText_(row[DCOL.PAYMENT - 1]),
    paidAmount: Number(row[DCOL.PAID_AMOUNT - 1]) || 0,
    registrationId: cleanText_(row[DCOL.REG - 1]),
    checkedAt: row[DCOL.CHECKED - 1],
    provider: cleanText_(row[DCOL.PROVIDER - 1]) || 'YOUPI',
    checkoutUrl: cleanText_(row[DCOL.CHECKOUT - 1]),
    verification: cleanText_(row[DCOL.VERIFICATION - 1])
  };
}

function allDrafts_(sheet) {
  var rows = sheet.getLastRow() - 1;
  if (rows < 1) return [];
  var values = sheet.getRange(2, 1, rows, DRAFT_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var draft = draftFromValues_(values[i]);
    draft.row = i + 2;
    if (draft.token) out.push(draft);
  }
  return out;
}

function findDraft_(sheet, token) {
  if (!/^[A-Za-z0-9-]{8,64}$/.test(token)) return null;
  var drafts = allDrafts_(sheet);
  for (var i = 0; i < drafts.length; i++) {
    if (drafts[i].token === token) return drafts[i];
  }
  return null;
}

/** Finds a draft by one of the server-generated ids. Never by anything the
 *  browser or a callback body can invent on its own: these ids only exist
 *  because YouPI created them for a session we opened. */
function findDraftByProviderId_(sheet, field, value) {
  if (!value) return null;
  var drafts = allDrafts_(sheet);
  for (var i = 0; i < drafts.length; i++) {
    if (drafts[i][field] === value) return drafts[i];
  }
  return null;
}

function saveDraft_(draft) {
  var sheet = draftSheet_();
  var row = [
    draft.token, new Date(), draft.expiresAt, draft.teamName, draft.department,
    JSON.stringify(draft.members), draft.consent ? 'YES' : 'NO', draft.fee,
    draft.currency, draft.orderId || '', '', '', draft.status || DRAFT.OPEN,
    '', '', '', '', 'YOUPI', draft.checkoutUrl || '', ''
  ];
  var target = sheet.getLastRow() + 1;
  sheet.getRange(target, DCOL.CREATED).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  sheet.getRange(target, DCOL.EXPIRES).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  sheet.getRange(target, 1, 1, DRAFT_HEADERS.length).setValues([row]);
  return target;
}

function setDraftRow_(sheet, row, fields) {
  if (fields.status) sheet.getRange(row, DCOL.STATUS).setValue(fields.status);
  if (fields.orderId !== undefined) sheet.getRange(row, DCOL.ORDER).setValue(fields.orderId);
  if (fields.checkoutUrl !== undefined) sheet.getRange(row, DCOL.CHECKOUT).setValue(fields.checkoutUrl);
  if (fields.provider !== undefined) sheet.getRange(row, DCOL.PROVIDER).setValue(fields.provider);
  if (fields.paymentId !== undefined) sheet.getRange(row, DCOL.PAYMENT).setValue(fields.paymentId);
  if (fields.paidAmount !== undefined) sheet.getRange(row, DCOL.PAID_AMOUNT).setValue(fields.paidAmount);
  if (fields.registrationId !== undefined) sheet.getRange(row, DCOL.REG).setValue(fields.registrationId);
  if (fields.verification !== undefined) sheet.getRange(row, DCOL.VERIFICATION).setValue(fields.verification);
  sheet.getRange(row, DCOL.CHECKED).setValue(new Date());
}

function draftExpired_(draft) {
  var when = draft.expiresAt;
  if (Object.prototype.toString.call(when) !== '[object Date]') return false;
  return when.getTime() <= new Date().getTime();
}

/* ------------------------ opening a payment ------------------------ */

function openHeldDraftForTeam_(sheet, teamName) {
  var target = cleanText_(teamName).toLowerCase();
  var drafts = allDrafts_(sheet);
  for (var i = 0; i < drafts.length; i++) {
    var draft = drafts[i];
    // OBSERVED belongs here: money has been seen for this team and is waiting
    // for reconciliation, so handing out a second checkout is how someone pays
    // twice for one entry.
    if ([DRAFT.UNVERIFIED, DRAFT.MISMATCH, DRAFT.UNPLACED, DRAFT.OBSERVED].indexOf(draft.status) === -1) continue;
    if (cleanText_(draft.teamName).toLowerCase() === target) return draft;
  }
  return null;
}

function openDraftForTeam_(sheet, teamName) {
  var target = cleanText_(teamName).toLowerCase();
  var drafts = allDrafts_(sheet);
  for (var i = 0; i < drafts.length; i++) {
    var draft = drafts[i];
    if (draft.status !== DRAFT.OPEN && draft.status !== DRAFT.CREATING) continue;
    if (draftExpired_(draft)) continue;
    if (cleanText_(draft.teamName).toLowerCase() === target) return draft;
  }
  return null;
}

/**
 * POST ?action=payorder  { teamName, department, members, rulesAccepted }
 *
 * Nothing is registered here. The team's answers and the fee at this moment
 * are kept in PaymentDrafts, and the page receives a token plus the image URL
 * of a single-use UPI QR for exactly that amount.
 */
/**
 * Answers a payorder request from an attempt that already exists.
 *
 * A draft that never received the gateway's answer (status CREATING, or an
 * OPEN row still missing its ids) is retried with the SAME token: the order
 * id is derived from that token, so YouPI returns the session it already
 * opened instead of creating a competing one. The amount sent is the draft's
 * own fee snapshot, so a later fee change cannot reprice an order that is
 * already in flight.
 */
function resumeYoupiDraft_(draftSheet, open) {
  // A previous request may have timed out after YouPI created the session
  // but before the response reached Apps Script. Retry with the SAME token,
  // so the deterministic orderId lets YouPI return the existing session.
  if (open.status === DRAFT.CREATING || !open.orderId || !open.checkoutUrl) {
    var resumedCreate = youpiCreatePayment_(open.token, open.teamName, open.fee, open.expiresAt);
    if (!resumedCreate.ok) {
      orgAudit_(PAY_ACTOR, 'payment-open-retry-failed', open.token,
        'youpi create retry failed: ' + cleanText_(resumedCreate.error), 'failed');
      return { ok: false, code: 'PROVIDER', error: 'The payment could not be started yet. Please retry shortly.' };
    }
    setDraftRow_(draftSheet, open.row, {
      status: DRAFT.OPEN,
      orderId: resumedCreate.orderId,
      paymentId: resumedCreate.paymentId,
      checkoutUrl: resumedCreate.checkoutUrl,
      provider: 'YOUPI'
    });
    open.status = DRAFT.OPEN;
    open.orderId = resumedCreate.orderId;
    open.paymentId = resumedCreate.paymentId;
    open.checkoutUrl = resumedCreate.checkoutUrl;
    open.provider = 'YOUPI';
  }
  return {
    ok: true,
    resumed: true,
    token: open.token,
    amount: open.fee,
    currency: open.currency || CONFIG.PAYMENT_CURRENCY,
    provider: open.provider || 'YOUPI',
    hosted: true,
    checkoutUrl: open.checkoutUrl,
    expiresAt: open.expiresAt instanceof Date ? open.expiresAt.toISOString() : ''
  };
}

function publicPaymentOrder_(e) {
  // Manual mode is an explicit organiser decision, so it must close this path
  // even when the merchant properties exist: the page reports online as off in
  // that mode, and a direct POST must not open an order the page never offered.
  if (manualPaymentMode_() || !youpiConfigured_()) {
    return {
      ok: false,
      code: 'PAYMENT_OFFLINE',
      error: 'Online payment is not switched on yet. Your entry can still be paid in cash.'
    };
  }

  var body = readBody_(e);
  if (!body.ok) return { ok: false, code: 'BODY', error: body.error };

  var payload = body.value || {};

  // The payment choice is not a form field here: choosing online IS opening an
  // order. Anything the browser sends under `payment` is ignored, so nobody can
  // smuggle "PAID" into this path either.
  var formOnly = {};
  for (var key in payload) {
    if (Object.prototype.hasOwnProperty.call(payload, key) && key !== 'payment') {
      formOnly[key] = payload[key];
    }
  }

  var checked = validateRegistration_(formOnly);
  if (!checked.ok) return { ok: false, code: 'FORM', error: checked.error };

  var team = checked.value;
  var fee = entryFee_();
  if (!fee) return { ok: false, code: 'FEE', error: 'The entry fee is not set. Ask an organiser.' };

  var draftSheet = draftSheet_();

  // A team whose earlier payment is already waiting for an organiser must not
  // be handed a second way to pay: that is how someone pays twice.
  var held = openHeldDraftForTeam_(draftSheet, team.teamName);
  if (held) {
    return {
      ok: false,
      code: 'REVIEW',
      error: 'A payment for "' + team.teamName + '" is already being checked by an organiser. ' +
        'Please contact the organisers before paying again.'
    };
  }

  // Resume an attempt that is still inside its window instead of opening a
  // second QR for the same team.
  var open = openDraftForTeam_(draftSheet, team.teamName);
  if (open) return resumeYoupiDraft_(draftSheet, open);

  var token = null;
  var expires = null;
  var draftRow = 0;
  var raced = null;

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'The server is busy. Please try again in a few seconds.' };
  }
  try {
    var sheet = adminSheet_();
    ensureHeaders_(sheet);
    // The same cap the cash form uses: the organiser's Settings value, counted
    // without rejected or placeholder rows. A constant here would refuse an
    // order the page still offers.
    var cap = maxTeams_();
    if (cap > 0 && activeTeamCount_(sheet) >= cap) {
      return { ok: false, code: 'FULL', error: 'All ' + cap + ' team slots are taken. Registration is closed.' };
    }
    ensureTeamIds_(sheet, true);
    var conflict = registrationConflict_(sheet, team);
    if (!conflict.ok) {
      return { ok: false, code: 'DUPLICATE', error: conflict.error };
    }

    // The check above ran before this execution queued for the lock, so it is
    // repeated here. Two clicks arriving together both see "no attempt yet";
    // without this re-check each one would persist its own token and open a
    // competing order for the same team. The network call stays outside the
    // lock - only the one-writer decision is inside it.
    raced = openDraftForTeam_(draftSheet, team.teamName);
    if (!raced) {
      token = newPaymentToken_();
      expires = new Date(new Date().getTime() + CONFIG.PAYMENT_DRAFT_TTL_MINUTES * 60 * 1000);

      // Persist the token and immutable fee/form snapshot BEFORE contacting
      // YouPI. If the request times out after YouPI creates the order, the
      // next attempt finds this CREATING draft and retries with the same
      // deterministic orderId.
      draftRow = saveDraft_({
        token: token,
        expiresAt: expires,
        teamName: team.teamName,
        department: team.department,
        members: team.members,
        consent: team.whatsappConsent === true,
        fee: fee,
        currency: CONFIG.PAYMENT_CURRENCY,
        orderId: '',
        checkoutUrl: '',
        provider: 'YOUPI',
        status: DRAFT.CREATING
      });
    }
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }

  // The other request already owns this team's attempt: continue that one
  // rather than minting a second token beside it.
  if (raced) return resumeYoupiDraft_(draftSheet, raced);

  var created = youpiCreatePayment_(token, team.teamName, fee, expires);
  if (!created.ok) {
    orgAudit_(PAY_ACTOR, 'payment-open-failed', token,
      'youpi create failed; draft retained for idempotent retry: ' + cleanText_(created.error), 'failed');
    return { ok: false, code: 'PROVIDER', error: 'The payment could not be started yet. Please retry shortly.' };
  }
  var orderId = created.orderId;
  var paymentId = created.paymentId;
  var checkoutUrl = created.checkoutUrl;

  // Store the provider identity only after a valid response. A retry after an
  // ambiguous timeout reuses the persisted token/orderId rather than minting
  // another session.
  setDraftRow_(draftSheet, draftRow, {
    status: DRAFT.OPEN,
    orderId: orderId,
    paymentId: paymentId,
    checkoutUrl: checkoutUrl,
    provider: 'YOUPI'
  });

  orgAudit_(PAY_ACTOR, 'payment-opened', orderId || paymentId,
    team.teamName + ' · ₹' + fee + ' ' + CONFIG.PAYMENT_CURRENCY + ' · YOUPI' +
    (paymentId ? ' · session ' + paymentId : ''), 'ok');

  return {
    ok: true,
    token: token,
    amount: fee,
    currency: CONFIG.PAYMENT_CURRENCY,
    provider: 'YOUPI',
    hosted: true,
    checkoutUrl: checkoutUrl,
    expiresAt: expires.toISOString()
  };
}

/* ------------------------ checking a payment ------------------------ */

/**
 * YouPI's own answer about the session we opened, read with the merchant key.
 *
 * Current YouPI contract (commit 405327c):
 *   OBSERVED_SUCCESS + settlementState NOT_RECONCILED  money seen, not settled
 *   RECONCILED      + settlementState RECONCILED       matched to a statement
 *   SUCCESS                                            COD / counter / manual
 *   MANUAL_REVIEW                                      held by the gateway
 *
 * Only a RECONCILED session may register a team. An observation is recorded
 * (state OBSERVED) so it is not lost, but it is never settlement: YouPI's own
 * README says its status is not conclusive proof, and SUCCESS no longer means
 * a UPI payment arrived.
 *
 * The gateway also reports its confidence separately: verificationLevel 2
 * means both the bank SMS and the Gmail alert agreed. This deployment can
 * require 2 (the default). Below the required level the money is recorded but
 * the team is NOT registered: the attempt goes to NEEDS REVIEW for an
 * organiser, who can accept it.
 */
function verifyYoupiPayment_(draft) {
  if (!draft.paymentId) return { state: 'PENDING' };

  var res = youpiCall_('GET', '/api/v1/payments/' + encodeURIComponent(draft.paymentId));
  if (!res.ok) return { state: 'PENDING', error: res.error };

  var session = res.body || {};

  // YOUPI does not return a merchantId, so the owner-only verification level IS
  // the identity signal: a redacted (non-owner) answer has no verificationLevel
  // at all. A missing level must never be read as "0" and quietly become a
  // payable attempt - that is how a payment that went to another account ends
  // up in the organiser's review queue.
  var announcedLevel = session.verificationLevel;
  if (announcedLevel === undefined || announcedLevel === null || cleanText_(announcedLevel) === '') {
    return {
      state: 'MISMATCH',
      reason: 'identity',
      provider: 'YOUPI',
      paymentId: cleanText_(session.paymentId) || draft.paymentId,
      amount: Number(session.amountPaise) || 0,
      currency: cleanText_(session.currency).toUpperCase()
    };
  }

  var status = cleanText_(session.status).toUpperCase();
  var settlement = cleanText_(session.settlementState).toUpperCase();
  var amountPaise = Number(session.amountPaise);
  if (!isFinite(amountPaise) || !amountPaise) amountPaise = Math.round((Number(session.amount) || 0) * 100);
  var currency = cleanText_(session.currency).toUpperCase();
  var method = cleanText_(session.method).toUpperCase();
  var level = Number(session.verificationLevel) || 0;

  if (status === 'CANCELLED') return { state: 'CANCELLED' };
  if (status === 'EXPIRED') return { state: 'EXPIRED' };
  if (status === 'FAILED') return { state: 'FAILED' };

  // Money was seen on the receiving account. YouPI has not matched it to the
  // bank statement, so it is not settlement and must never register a team.
  if (status === 'OBSERVED_SUCCESS') {
    return {
      state: 'OBSERVED',
      provider: 'YOUPI',
      paymentId: cleanText_(session.paymentId) || draft.paymentId,
      orderId: cleanText_(session.orderId),
      amount: amountPaise,
      currency: currency,
      method: method || 'UPI',
      settlementState: settlement || 'NOT_RECONCILED',
      verificationLevel: level,
      verificationTag: cleanText_(session.verificationTag)
    };
  }

  // SUCCESS is the COD / counter / manual outcome. It is not a reconciled UPI
  // payment, so an online registration is not closed on it.
  if (status === 'SUCCESS' || status === 'MANUAL_REVIEW') {
    return {
      state: 'PENDING',
      paymentStatus: status,
      settlementState: settlement || (status === 'SUCCESS' ? 'NOT_BANK_SETTLEMENT' : 'MANUAL_REVIEW'),
      unreconciled: true
    };
  }

  if (status !== 'RECONCILED') return { state: 'PENDING', paymentStatus: status };

  // A RECONCILED label without the matching settlementState is not the
  // documented shape. Treat it as still unreconciled rather than as paid.
  if (settlement !== 'RECONCILED') {
    return {
      state: 'PENDING',
      paymentStatus: status,
      settlementState: settlement || 'UNKNOWN',
      awaitingReconciliation: true
    };
  }

  // This project only opens UPI sessions. A reconciled COD or counter session
  // is not this draft's payment, however convincing its ids look.
  if (method && method !== 'UPI') {
    return { state: 'PENDING', paymentStatus: status, method: method, awaitingReconciliation: true };
  }

  var expected = Math.round(Number(draft.fee) * 100);
  var proof = {
    state: 'PAID',
    provider: 'YOUPI',
    paymentId: cleanText_(session.paymentId) || draft.paymentId,
    orderId: cleanText_(session.orderId),
    amount: amountPaise,
    currency: currency,
    method: method || 'UPI',
    settlementState: 'RECONCILED',
    verificationLevel: level,
    verificationTag: cleanText_(session.verificationTag)
  };

  if (!proof.orderId || proof.orderId !== draft.orderId) {
    return { state: 'MISMATCH', reason: 'order', provider: 'YOUPI', paymentId: proof.paymentId,
      amount: amountPaise, currency: currency };
  }
  if (currency !== CONFIG.PAYMENT_CURRENCY) {
    return { state: 'MISMATCH', reason: 'currency', provider: 'YOUPI', paymentId: proof.paymentId,
      amount: amountPaise, currency: currency };
  }
  if (amountPaise !== expected) {
    return { state: 'MISMATCH', reason: 'amount', provider: 'YOUPI', paymentId: proof.paymentId,
      amount: amountPaise, currency: currency };
  }

  if (proof.verificationLevel < youpiMinVerification_()) {
    return {
      state: 'UNVERIFIED',
      provider: 'YOUPI',
      paymentId: proof.paymentId,
      amount: amountPaise,
      currency: currency,
      verificationLevel: proof.verificationLevel,
      reason: 'level'
    };
  }

  return proof;
}

function latestDraftPayment_(draft) {
  return verifyYoupiPayment_(draft);
}

/**
 * Writes the registration row for a verified payment, exactly once.
 *
 * Called under a script lock and safe to call twice: a draft that is already
 * FINALISED returns the same registration id instead of adding a second team.
 */
function finaliseVerifiedPayment_(draft, evidence) {
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'The sheet is busy. Your payment is safe - refresh in a moment.' };
  }

  try {
    var draftSheet = draftSheet_();
    var fresh = findDraft_(draftSheet, draft.token);
    if (!fresh) return { ok: false, code: 'TOKEN', error: 'Unknown payment.' };

    if (fresh.status === DRAFT.FINALISED) {
      return {
        ok: true, already: true, state: 'PAID', team: fresh.teamName,
        registrationId: fresh.registrationId, amount: fresh.paidAmount || fresh.fee,
        currency: fresh.currency
      };
    }
    var manual = evidence.manual === true;

    // A held-for-review draft may still become valid: YouPI's second observer
    // (Gmail) can upgrade a level-1 payment to level 2 a moment later, and the
    // strongest evidence always wins. A wrong amount or a team that could not
    // be placed is NOT re-opened by a later poll - only an organiser can do
    // that, with a note.
    if (!manual && (fresh.status === DRAFT.UNPLACED || fresh.status === DRAFT.MISMATCH)) {
      return {
        ok: false, code: 'REVIEW', paid: true,
        error: 'This payment is recorded but the team was not registered. An organiser will contact you.'
      };
    }

    if (evidence.state !== 'PAID') {
      return { ok: false, code: 'UNVERIFIED', error: 'The payment has not been verified yet.' };
    }

    var paidAmount = Number(evidence.amount);
    var expected = Math.round(Number(fresh.fee) * 100);
    if (!manual && (paidAmount !== expected || cleanText_(evidence.currency).toUpperCase() !== CONFIG.PAYMENT_CURRENCY)) {
      setDraftRow_(draftSheet, fresh.row, {
        status: DRAFT.MISMATCH, paymentId: evidence.paymentId || '', paidAmount: paidAmount / 100
      });
      orgAudit_(PAY_ACTOR, 'payment-mismatch', fresh.orderId || fresh.paymentId || fresh.qrId,
        'paid ' + paidAmount / 100 + ' ' + evidence.currency + ', expected ' + fresh.fee + ' ' + CONFIG.PAYMENT_CURRENCY, 'refused');
      return {
        ok: false, code: 'MISMATCH', paid: true,
        error: 'The amount received did not match the entry fee. An organiser will check it - nothing was lost.'
      };
    }

    var sheet = adminSheet_();
    ensureHeaders_(sheet);
    var members = [];
    try { members = JSON.parse(fresh.membersJson || '[]'); } catch (ignored) { members = []; }

    if (!members || members.length < MIN_PLAYERS) {
      setDraftRow_(draftSheet, fresh.row, { status: DRAFT.MISMATCH, paymentId: evidence.paymentId, paidAmount: paidAmount / 100 });
      orgAudit_(PAY_ACTOR, 'payment-unusable', fresh.orderId || fresh.qrId, 'draft has no players', 'refused');
      return { ok: false, code: 'REVIEW', paid: true, error: 'The payment could not be matched to a team. An organiser will contact you.' };
    }

    // Money can arrive after the last slot was taken or after a teammate
    // registered the same name: keep the payment, refuse the second entry, and
    // leave a trail an organiser can act on.
    var capAtPayment = maxTeams_();
    var full = capAtPayment > 0 && activeTeamCount_(sheet) >= capAtPayment;
    var conflict = registrationConflict_(sheet, { teamName: fresh.teamName, members: members });
    if (full || !conflict.ok) {
      setDraftRow_(draftSheet, fresh.row, {
        status: DRAFT.UNPLACED, paymentId: evidence.paymentId, paidAmount: paidAmount / 100
      });
      orgAudit_(PAY_ACTOR, 'payment-no-slot', fresh.orderId || fresh.qrId,
        fresh.teamName + ' paid ₹' + paidAmount / 100 + ' but ' + (full ? 'the event is full' : conflict.error), 'refused');
      return {
        ok: false, code: 'FULL', paid: true,
        error: 'Your payment was received, but the team could not be added automatically. An organiser will contact you.'
      };
    }

    var verifiedAt = new Date();
    var provider = cleanText_(evidence.provider) || fresh.provider || 'YOUPI';
    var level = evidence.verificationLevel === undefined || evidence.verificationLevel === ''
      ? ''
      : Number(evidence.verificationLevel);
    var note = 'Verified by YouPI PG: session ' + evidence.paymentId + ', ₹' +
      (paidAmount / 100) + ' ' + evidence.currency +
      (level === '' ? '' : ', verification level ' + level + '/' + youpiMinVerification_());
    if (manual) {
      note += ' Accepted by organiser ' + cleanText_(evidence.acceptedBy) +
        ' after manual check: ' + cleanText_(evidence.acceptedNote);
    }
    var registration = {
      teamName: fresh.teamName,
      department: fresh.department,
      members: members,
      whatsappConsent: fresh.consent === 'YES',
      consentAt: fresh.consent === 'YES' ? verifiedAt : '',
      payment: {
        method: 'ONLINE',
        status: PAY.PAID,
        fee: Number(fresh.fee),
        utr: evidence.paymentId,
        note: note + '.',
        by: manual ? cleanText_(evidence.acceptedBy) : provider,
        orderId: fresh.orderId,
        paymentId: evidence.paymentId,
        paidAmount: paidAmount / 100,
        paidCurrency: evidence.currency,
        verifiedAt: verifiedAt,
        provider: provider
      }
    };

    registration.teamId = newTeamId_(sheet);
    var rowNumber = appendRegistration_(sheet, registration);
    refreshBodyStyles_(sheet);
    clearStatsCache_();

    var registrationId = sheet.getRange(rowNumber, COL.TEAM_ID).getValue();

    setDraftRow_(draftSheet, fresh.row, {
      status: DRAFT.FINALISED,
      paymentId: evidence.paymentId,
      paidAmount: paidAmount / 100,
      registrationId: registrationId,
      verification: manual ? 'MANUAL by ' + cleanText_(evidence.acceptedBy)
        : provider + (level === '' ? '' : ' L' + level)
    });

    orgAudit_(PAY_ACTOR, manual ? 'payment-manual-verified' : 'payment-verified',
      fresh.orderId || fresh.paymentId || fresh.qrId,
      'payment ' + evidence.paymentId + ' · ₹' + (paidAmount / 100) + ' ' + evidence.currency +
      ' · ' + provider + (level === '' ? '' : ' L' + level) + ' · team ' + fresh.teamName, 'verified');
    orgAudit_(PAY_ACTOR, 'registration-created', registrationId,
      fresh.teamName + ' · row ' + rowNumber, 'ok');

    // Nice-to-haves. Neither may undo a registration that has already been
    // written and paid for.
    try { notifyOrganizer_(registration, rowNumber); } catch (ignored) {}
    try { maybeSendReceipt_(sheet, rowNumber); } catch (ignored) {}

    return {
      ok: true,
      state: 'PAID',
      team: fresh.teamName,
      registrationId: registrationId,
      row: rowNumber,
      amount: paidAmount / 100,
      currency: evidence.currency,
      paidAt: verifiedAt.toISOString()
    };
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

/**
 * Records an observed (but unreconciled) credit without treating it as paid.
 *
 * The draft is moved to OBSERVED so the team cannot open a second checkout
 * while the bank reconciliation is outstanding. The poll continues, and a
 * later RECONCILED answer finalises the same draft.
 */
function recordObservedPayment_(sheet, draft, evidence) {
  if (draft.status !== DRAFT.OBSERVED) {
    setDraftRow_(sheet, draft.row, {
      status: DRAFT.OBSERVED,
      paymentId: evidence.paymentId || draft.paymentId,
      paidAmount: (evidence.amount || 0) / 100,
      verification: 'YOUPI L' + (evidence.verificationLevel || 0) + ' OBSERVED'
    });
    orgAudit_(PAY_ACTOR, 'payment-observed', draft.orderId || draft.paymentId,
      'gateway observed ₹' + ((evidence.amount || 0) / 100) + ' ' + (evidence.currency || 'INR') +
      ' at verification level ' + (evidence.verificationLevel || 0) +
      ' · not reconciled · team ' + draft.teamName + ' · awaiting bank statement', 'review');
  }
  return {
    ok: true,
    state: 'PENDING',
    paymentStatus: 'OBSERVED_SUCCESS',
    settlementState: evidence.settlementState || 'NOT_RECONCILED',
    awaitingReconciliation: true,
    verificationLevel: evidence.verificationLevel || 0
  };
}

/**
 * POST ?action=paystatus  { token }
 * The page polls this. Every answer is derived from YouPI, not from the
 * timestamp of the last poll, so a refresh cannot invent a paid team.
 */
function publicPaymentStatus_(e) {
  var body = readBody_(e);
  if (!body.ok) return { ok: false, code: 'BODY', error: body.error };

  var token = cleanText_(body.value && body.value.token);
  var sheet = draftSheet_();
  var draft = findDraft_(sheet, token);
  if (!draft) return { ok: false, code: 'TOKEN', error: 'That payment is not known here. Start the payment again.' };

  if (draft.status === DRAFT.FINALISED) {
    return {
      ok: true, state: 'PAID', team: draft.teamName,
      registrationId: draft.registrationId, amount: draft.paidAmount || draft.fee,
      currency: draft.currency
    };
  }
  if (draft.status === DRAFT.CANCELLED) return { ok: true, state: 'CANCELLED' };
  if (draft.status === DRAFT.MISMATCH) {
    return { ok: true, state: 'REVIEW', error: 'The payment did not match the entry fee. An organiser will check it.' };
  }
  if (draft.status === DRAFT.UNPLACED) {
    return { ok: true, state: 'REVIEW', error: 'Your payment was received, but the team was not added automatically. An organiser will contact you.' };
  }
  // A YouPI session has its own window and a payment can land a few seconds
  // after ours, so it is always asked before giving up.

  var evidence = latestDraftPayment_(draft);

  if (evidence.state === 'UNVERIFIED') {
    setDraftRow_(sheet, draft.row, {
      status: DRAFT.UNVERIFIED,
      paymentId: evidence.paymentId || '',
      paidAmount: (evidence.amount || 0) / 100,
      verification: 'YOUPI L' + (evidence.verificationLevel || 0)
    });
    orgAudit_(PAY_ACTOR, 'payment-unverified', draft.orderId || draft.paymentId,
      'gateway reported money at verification level ' + (evidence.verificationLevel || 0) +
      ' (needs ' + youpiMinVerification_() + ') · team ' + draft.teamName + ' · held for review', 'review');
    return {
      ok: true, state: 'REVIEW',
      error: 'Your payment was reported by the gateway, but it could not be verified strongly enough to register your team automatically. An organiser will confirm it with you.'
    };
  }

  if (evidence.state === 'CANCELLED' || evidence.state === 'FAILED' || evidence.state === 'EXPIRED') {
    setDraftRow_(sheet, draft.row, { status: DRAFT.CANCELLED });
    orgAudit_(PAY_ACTOR, 'payment-' + evidence.state.toLowerCase(), draft.orderId || draft.paymentId,
      draft.teamName, 'closed');
    return { ok: true, state: evidence.state };
  }

  if (evidence.state === 'PENDING' && draftExpired_(draft)) {
    setDraftRow_(sheet, draft.row, { status: DRAFT.EXPIRED });
    return { ok: true, state: 'EXPIRED' };
  }

  if (evidence.state === 'OBSERVED') {
    return recordObservedPayment_(sheet, draft, evidence);
  }

  if (evidence.state === 'PAID') {
    var result = finaliseVerifiedPayment_(draft, evidence);
    if (result.ok) {
      return {
        ok: true, state: 'PAID', team: result.team,
        registrationId: result.registrationId, amount: result.amount,
        currency: result.currency, paidAt: result.paidAt
      };
    }
    return { ok: true, state: result.code === 'BUSY' ? 'PENDING' : 'REVIEW', error: result.error };
  }

  if (evidence.state === 'MISMATCH' && evidence.reason === 'identity') {
    // The gateway did not answer as the owning merchant. Close the attempt
    // without putting it in the review queue, and record why at most once.
    if (draft.status !== DRAFT.IDENTITY) {
      setDraftRow_(sheet, draft.row, {
        status: DRAFT.IDENTITY,
        paymentId: evidence.paymentId || ''
      });
      orgAudit_(PAY_ACTOR, 'payment-identity', draft.orderId || draft.paymentId,
        'provider answered without the owner-only verification level; not proof this merchant was paid', 'refused');
    }
    return {
      ok: true, state: 'REVIEW',
      error: 'This payment could not be matched to the tournament account. Nothing has been registered — please contact the organisers.'
    };
  }

  if (evidence.state === 'MISMATCH') {
    setDraftRow_(sheet, draft.row, {
      status: DRAFT.MISMATCH, paymentId: evidence.paymentId || '',
      paidAmount: (evidence.amount || 0) / 100
    });
    orgAudit_(PAY_ACTOR, 'payment-mismatch', draft.orderId || draft.paymentId || draft.qrId,
      'paid ' + (evidence.amount || 0) / 100 + ' ' + evidence.currency + ', expected ' + draft.fee, 'refused');
    return { ok: true, state: 'REVIEW', error: 'The amount received did not match the entry fee. An organiser will check it.' };
  }

  return {
    ok: true, state: 'PENDING',
    expiresAt: draft.expiresAt instanceof Date ? draft.expiresAt.toISOString() : ''
  };
}

/** POST ?action=paycancel  { token } - the team backed out. */
function publicPaymentCancel_(e) {
  var body = readBody_(e);
  if (!body.ok) return { ok: false, code: 'BODY', error: body.error };

  var token = cleanText_(body.value && body.value.token);
  var sheet = draftSheet_();
  var draft = findDraft_(sheet, token);
  if (!draft) return { ok: false, code: 'TOKEN', error: 'That payment is not known here.' };

  if (draft.status === DRAFT.FINALISED) {
    return { ok: true, state: 'PAID', team: draft.teamName, registrationId: draft.registrationId };
  }
  if (draft.status === DRAFT.OBSERVED) {
    return {
      ok: true, state: 'PENDING', awaitingReconciliation: true,
      error: 'Your payment has been seen and is waiting for reconciliation. Please do not pay again.'
    };
  }
  if (draft.status !== DRAFT.OPEN) return { ok: true, state: draft.status };

  setDraftRow_(sheet, draft.row, { status: DRAFT.CANCELLED });
  if (draft.paymentId) {
    youpiCall_('POST', '/api/v1/checkout/' + encodeURIComponent(draft.paymentId) + '/cancel', {});
  }
  orgAudit_(PAY_ACTOR, 'payment-cancelled', draft.orderId || draft.paymentId, draft.teamName, 'cancelled');

  return { ok: true, state: 'CANCELLED' };
}

/**
 * POST ?action=paywebhook - the gateway calls this. Only the ids in the body
 * are read; the money is confirmed by latestDraftPayment_ against the session
 * we opened, so a forged body cannot mark anything paid.
 */
function publicPaymentWebhook_(e) {
  var body = readBody_(e);
  if (!body.ok) return { ok: false, code: 'BODY', error: body.error };

  var payload = body.value || {};

  // YouPI PG posts { event, paymentId, orderId, amount, amountPaise, currency,
  // utr, ... } with an X-Gateway-Signature header. Apps Script cannot read
  // request headers, so the signature is NOT checked here and the body is
  // therefore treated as a doorbell only: the gateway is asked directly,
  // with the merchant key, before anything is written.
  if (!payload.payload && (payload.paymentId || payload.orderId) && payload.event) {
    var ySheet = draftSheet_();
    var yDraft = payload.paymentId ? findDraftByProviderId_(ySheet, 'paymentId', cleanText_(payload.paymentId)) : null;
    if (!yDraft && payload.orderId) yDraft = findDraftByProviderId_(ySheet, 'orderId', cleanText_(payload.orderId));
    if (!yDraft) return { ok: true, ignored: true };
    if (yDraft.status === DRAFT.FINALISED) return { ok: true, duplicate: true };

    var yEvidence = latestDraftPayment_(yDraft);
    if (yEvidence.state === 'MISMATCH' && yEvidence.reason === 'identity') {
      if (yDraft.status !== DRAFT.IDENTITY) {
        setDraftRow_(ySheet, yDraft.row, {
          status: DRAFT.IDENTITY, paymentId: yEvidence.paymentId || ''
        });
        orgAudit_(PAY_ACTOR, 'payment-identity', yDraft.orderId || yDraft.paymentId,
          'provider answered without the owner-only verification level; not proof this merchant was paid', 'refused');
      }
      return { ok: true, state: 'REVIEW' };
    }
    if (yEvidence.state === 'UNVERIFIED') {
      setDraftRow_(ySheet, yDraft.row, {
        status: DRAFT.UNVERIFIED, paymentId: yEvidence.paymentId || '',
        paidAmount: (yEvidence.amount || 0) / 100,
        verification: 'YOUPI L' + (yEvidence.verificationLevel || 0)
      });
      orgAudit_(PAY_ACTOR, 'payment-unverified', yDraft.orderId || yDraft.paymentId,
        'gateway reported money at verification level ' + (yEvidence.verificationLevel || 0) +
        ' · team ' + yDraft.teamName + ' · held for review', 'review');
      return { ok: true, state: 'REVIEW' };
    }
    if (yEvidence.state === 'OBSERVED') {
      recordObservedPayment_(ySheet, yDraft, yEvidence);
      return { ok: true, state: 'PENDING', awaitingReconciliation: true };
    }
    if (yEvidence.state !== 'PAID') return { ok: true, state: yEvidence.state || 'PENDING' };

    var yResult = finaliseVerifiedPayment_(yDraft, yEvidence);
    return { ok: true, state: yResult.ok ? 'PAID' : 'PENDING', duplicate: yResult.already === true };
  }

  return { ok: true, ignored: true };
}

/* ================================================================
   ADMIN DASHBOARD API
   ----------------------------------------------------------------
   Everything in this section is reachable only through
   POST ?action=admin with a JSON body, and every call is authorised
   on the server before any sheet data is read. The dashboard key
   lives in Script Properties -- it is not in this file, not in the
   website, and not in the repository.

   A caller can never name a row: records are addressed by a hash of
   their timestamp and team name, which is recomputed here and
   matched against the sheet. Unknown ids simply do not match.
   ================================================================ */

var STATUS_DEFAULT = 'PENDING';
var ADMIN_FAILS_KEY = 'qqsgp_admin_fails';
var ADMIN_LOCK_KEY = 'qqsgp_admin_lock';

/** Blank (older rows) is a pending entry; anything unknown is treated the same. */
function normaliseStatus_(value) {
  var status = cleanText_(value).toUpperCase();
  return STATUSES.indexOf(status) === -1 ? STATUS_DEFAULT : status;
}

function isDate_(value) {
  return Object.prototype.toString.call(value) === '[object Date]';
}

/** Opaque, stable record id. One-way: it reveals nothing about the row. */
function recordId_(stamp, teamName) {
  var base = (isDate_(stamp) ? String(stamp.getTime()) : cleanText_(stamp)) + '|' + cleanText_(teamName);
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, base);
  return Utilities.base64EncodeWebSafe(digest).replace(/=+$/, '').slice(0, 22);
}

/* ---------------------------- authorisation ---------------------------- */

function constantTimeEquals_(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  if (a.length !== b.length) return false;
  var diff = 0;
  for (var i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

/**
 * Deny by default. No key configured means no dashboard for anyone.
 * Repeated wrong keys lock the endpoint for a while, so guessing is slow.
 */
function adminAuthorized_(key) {
  var expected = '';
  try {
    expected = PropertiesService.getScriptProperties().getProperty(CONFIG.ADMIN_KEY_PROPERTY) || '';
  } catch (ignored) {
    expected = '';
  }
  if (expected.length < 20) return false;

  var cache = CacheService.getScriptCache();
  if (cache.get(ADMIN_LOCK_KEY) === '1') return false;
  if (typeof key !== 'string' || key.length === 0) return false;

  if (!constantTimeEquals_(key, expected)) {
    var fails = Number(cache.get(ADMIN_FAILS_KEY) || 0) + 1;
    cache.put(ADMIN_FAILS_KEY, String(fails), CONFIG.ADMIN_LOCK_SECONDS);
    if (fails >= CONFIG.ADMIN_MAX_FAILS) {
      cache.put(ADMIN_LOCK_KEY, '1', CONFIG.ADMIN_LOCK_SECONDS);
    }
    return false;
  }

  cache.remove(ADMIN_FAILS_KEY);
  return true;
}

/* ------------------------------ records ------------------------------ */

function adminSheet_() {
  var sheet = getSheet_();
  ensureHeaders_(sheet);
  return sheet;
}

function recordFromRow_(rowNumber, row) {
  var stamp = row[COL.TIMESTAMP - 1];
  var teamName = cleanText_(row[COL.TEAM - 1]);
  var id = teamIdFromRow_(row);
  var players = [];

  for (var n = 0; n < NAME_COLUMNS.length; n++) {
    var name = cleanText_(row[NAME_COLUMNS[n] - 1]);
    if (!name) continue;
    players.push({
      name: name,
      whatsapp: n < PHONE_COLUMNS.length ? cleanText_(row[PHONE_COLUMNS[n] - 1]) : ''
    });
  }

  return {
    id: id,
    teamId: id,
    row: rowNumber,
    timestamp: isDate_(stamp) ? stamp.toISOString() : '',
    timestampLabel: isDate_(stamp)
      ? Utilities.formatDate(stamp, Session.getScriptTimeZone(), 'dd MMM yyyy, hh:mm a')
      : cleanText_(stamp),
    teamName: teamName,
    department: cleanText_(row[COL.DEPARTMENT - 1]),
    players: players,
    playerCount: players.length,
    status: normaliseStatus_(row[COL.STATUS - 1]),
    note: cleanText_(row[COL.NOTE - 1]),
    // Blank on rows that predate the consent column, which reads as "no".
    whatsappConsent: cleanText_(row[COL.CONSENT - 1]).toUpperCase() === 'YES',
    consentAt: isDate_(row[COL.CONSENT_AT - 1]) ? row[COL.CONSENT_AT - 1].toISOString() : '',
    // Rows written before rules acceptance existed read as "not recorded",
    // never as if the team had accepted a version it never saw.
    rulesVersion: cleanText_(row[COL.RULES_VERSION - 1]),
    rulesAcceptedAt: isDate_(row[COL.RULES_ACCEPTED_AT - 1])
      ? row[COL.RULES_ACCEPTED_AT - 1].toISOString()
      : '',
    payment: paymentFromRow_(row)
  };
}

/**
 * Payment fields for one row. Rows written before the payment columns existed
 * read as NOT SELECTED with the configured fee, so nothing has to be migrated
 * before the dashboard can show them.
 */
function paymentFromRow_(row) {
  var feeCell = row[COL.FEE - 1];
  var fee = Number(feeCell);
  var recorded = cleanText_(feeCell) !== '' && isFinite(fee) && fee > 0;
  var stamp = row[COL.PAY_AT - 1];
  var method = normalisePaymentMethod_(row[COL.METHOD - 1]);

  return {
    entryFee: recorded ? fee : CONFIG.TEAM_FEE,
    feeRecorded: recorded,
    method: method,
    status: normalisePaymentStatus_(row[COL.PAY_STATUS - 1], method),
    utr: cleanText_(row[COL.UTR - 1]),
    note: cleanText_(row[COL.PAY_NOTE - 1]),
    updatedAt: isDate_(stamp)
      ? Utilities.formatDate(stamp, Session.getScriptTimeZone(), 'dd MMM yyyy, hh:mm a')
      : cleanText_(stamp),
    updatedBy: cleanText_(row[COL.PAY_BY - 1]),
    // Evidence the provider gave us, never what the browser said. Blank on
    // cash rows and on every row written before this existed.
    orderId: cleanText_(row[COL.PAY_ORDER - 1]),
    paymentId: cleanText_(row[COL.PAY_ID - 1]),
    paidAmount: Number(row[COL.PAID_AMOUNT - 1]) || 0,
    paidCurrency: cleanText_(row[COL.PAID_CURRENCY - 1]),
    verifiedAt: isDate_(row[COL.PAY_VERIFIED_AT - 1])
      ? Utilities.formatDate(row[COL.PAY_VERIFIED_AT - 1], Session.getScriptTimeZone(), 'dd MMM yyyy, hh:mm a')
      : cleanText_(row[COL.PAY_VERIFIED_AT - 1]),
    provider: cleanText_(row[COL.PAY_PROVIDER - 1])
  };
}

/**
 * Reads a payment status, tolerating the spellings a hand edit can produce.
 * A row with a method but no status is a team that chose and has not been
 * verified yet — never silently "paid".
 */
function normalisePaymentStatus_(value, method) {
  var text = cleanText_(value).toUpperCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (PAYMENT_STATUSES.indexOf(text) !== -1) return text;
  if (!text) return method ? PAY.PENDING_VERIFICATION : PAY.NOT_SELECTED;
  return PAY.NEEDS_REVIEW;
}

function normalisePaymentMethod_(value) {
  var text = cleanText_(value).toUpperCase();
  if (text === 'ONLINE') return 'ONLINE';
  if (text === 'UPI') return 'UPI';
  if (text === 'CASH') return 'CASH';
  return '';
}

function readRecords_(sheet) {
  var rows = countTeams_(sheet);
  if (rows === 0) return [];

  var width = HEADERS.length;
  var values = sheet.getRange(2, 1, rows, width).getValues();
  var records = [];

  for (var i = 0; i < values.length; i++) {
    records.push(recordFromRow_(i + 2, values[i]));
  }

  return records;
}

function adminCounts_(records) {
  var counts = {
    total: 0, players: 0, PENDING: 0, APPROVED: 0, REJECTED: 0, WAITLISTED: 0,
    // Payment totals are counted separately from approval: a team can be
    // approved and still owe money, or paid and still be awaiting approval.
    onlineAwaiting: 0, cashPending: 0, paid: 0, needsReview: 0, notSelected: 0,
    paidTeams: 0, amountCollected: 0, amountOutstanding: 0,
    // Online payments are confirmed from the team's own UPI reference, so they
    // are counted separately: useful for a spot check at the venue.
    selfReported: 0
  };

  for (var i = 0; i < records.length; i++) {
    var record = records[i];
    var pay = record.payment || {};

    counts.total++;
    counts.players += record.playerCount;
    counts[record.status] = (counts[record.status] || 0) + 1;

    if (pay.status === PAY.PAID) {
      counts.paid++;
      counts.paidTeams++;
      counts.amountCollected += Number(pay.entryFee) || 0;
      if (pay.method === 'ONLINE' && /^TEAM/i.test(String(pay.updatedBy))) {
        counts.selfReported++;
      }
    } else {
      if (pay.status === PAY.PENDING_VERIFICATION) counts.onlineAwaiting++;
      else if (pay.status === PAY.PENDING) counts.cashPending++;
      else if (pay.status === PAY.NEEDS_REVIEW) counts.needsReview++;
      else if (pay.status === PAY.NOT_SELECTED) counts.notSelected++;

      // A rejected payment is not "outstanding": the organisers have decided
      // it will not be collected through this path. Everything else is.
      if (pay.status !== PAY.REJECTED) {
        counts.amountOutstanding += Number(pay.entryFee) || 0;
      }
    }
  }

  counts.fee = entryFee_();
  return counts;
}

function filterRecords_(records, payload) {
  var status = cleanText_(payload.status).toUpperCase();
  var department = cleanText_(payload.department);
  var query = cleanText_(payload.q).toLowerCase();
  var payment = normalisePaymentFilter_(payload.payment);
  var method = normalisePaymentMethod_(payload.method);

  return records.filter(function (record) {
    if (status && status !== 'ALL' && record.status !== status) return false;
    if (department && record.department !== department) return false;
    if (method && record.payment.method !== method) return false;

    if (payment) {
      // Two friendly groupings the dashboard offers on top of the raw statuses.
      if (payment === 'AWAITING') {
        if ([PAY.PENDING, PAY.PENDING_VERIFICATION, PAY.NEEDS_REVIEW].indexOf(record.payment.status) === -1) {
          return false;
        }
      } else if (payment === 'UNPAID') {
        if (record.payment.status === PAY.PAID) return false;
      } else if (record.payment.status !== payment) {
        return false;
      }
    }

    if (!query) return true;

    if (record.teamName.toLowerCase().indexOf(query) !== -1) return true;
    if (record.department.toLowerCase().indexOf(query) !== -1) return true;
    if (record.id.toLowerCase().indexOf(query) !== -1) return true;

    for (var i = 0; i < record.players.length; i++) {
      if (record.players[i].name.toLowerCase().indexOf(query) !== -1) return true;
    }

    return false;
  });
}

/** "ALL"/blank means no filter; the two grouped views are handled above. */
function normalisePaymentFilter_(value) {
  var text = cleanText_(value).toUpperCase().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');
  if (!text || text === 'ALL') return '';
  if (text === 'AWAITING' || text === 'UNPAID') return text;
  return PAYMENT_STATUSES.indexOf(text) === -1 ? '' : text;
}

function uniqueDepartments_(records) {
  var seen = {};
  var list = [];

  for (var i = 0; i < records.length; i++) {
    var name = records[i].department;
    if (!name || seen[name]) continue;
    seen[name] = true;
    list.push(name);
  }

  list.sort();
  return list;
}

/* ------------------------------ actions ------------------------------ */

function adminHandle_(e) {
  var body = readBody_(e);
  if (!body.ok) return { ok: false, code: 'BODY', error: body.error };

  var payload = body.value || {};
  if (!payload || typeof payload !== 'object') {
    return { ok: false, code: 'BODY', error: 'The submitted data is not valid.' };
  }

  var action = cleanText_(payload.action);

  // Signing in and out are the only calls that run before authorisation: one
  // creates the session and the other destroys it, so neither can depend on
  // already having one.
  if (action === 'login') return orgLogin_(payload);
  if (action === 'logout') return orgLogout_(payload);

  var auth = orgAuthorize_(payload);
  if (!auth.ok) return auth;

  /* An action nobody defined is not a permission problem, it is an unknown
     action. It is refused before the permission check so the dashboard gets
     the same clear answer it always has. */
  if (!ORG_ACTION_PERMISSION[action]) {
    return { ok: false, code: 'ACTION', error: 'Unknown dashboard action.' };
  }

  // Role check, on the server, before any sheet data is read.
  if (!orgAllowedTo_(auth.actor, action)) {
    orgAudit_(auth.actor, 'permission-denied', action, '', 'refused');
    return {
      ok: false,
      code: 'FORBIDDEN',
      error: 'Your role (' + auth.actor.role + ') is not allowed to do that.'
    };
  }

  var accountResult = orgHandleAccountAction_(action, payload, auth.actor);
  if (accountResult) return accountResult;

  if (action === 'list') return adminList_(payload);
  if (action === 'status') return adminSetStatus_(payload);
  if (action === 'note') return adminSaveNote_(payload);
  if (action === 'payment-status') return adminSetPayment_(payload, auth.actor);
  if (action === 'export') return adminExport_(payload);
  if (action === 'settings-get') return adminSettingsGet_();
  if (action === 'settings-set') return adminSettingsSet_(payload, auth.actor);
  if (action === 'drafts-list') return adminDraftsList_();
  if (action === 'draft-resolve') return adminDraftResolve_(payload, auth.actor);

  // Tournament operations: at most six matches, rooms, slots, results.
  if (action === 'teams') return adminTeams_();
  if (action === 'team-cleanup') return adminTestCleanup_(payload, auth.actor);
  if (action === 'tournament') return adminTournament_();
  if (action === 'match-save') return adminMatchSave_(payload, auth.actor);
  if (action === 'match-count-set') return adminMatchCountSet_(payload, auth.actor);
  if (action === 'room-save') return adminRoomSave_(payload, auth.actor);
  if (action === 'match-assign') return adminMatchAssign_(payload, auth.actor);
  if (action === 'match-unassign') return adminMatchUnassign_(payload, auth.actor);
  if (action === 'room-transfer') return adminRoomTransfer_(payload, auth.actor);
  if (action === 'room-auto-assign') return adminRoomAutoAssign_(payload, auth.actor);
  if (action === 'result-history') return adminResultHistory_(payload);
  if (action === 'qualifier-get') return adminQualifierGet_();
  if (action === 'qualifier-save') return adminQualifierSave_(payload, auth.actor);
  if (action === 'qualifier-confirm') return adminQualifierConfirm_(payload, auth.actor);
  if (action === 'qualifier-unpublish') return adminQualifierUnpublish_(payload, auth.actor);
  if (action === 'result-save') return adminResultSave_(payload, auth.actor);
  if (action === 'room-result-save') return adminRoomResultsSave_(payload, auth.actor);
  if (action === 'room-result-status') return adminRoomResultStatus_(payload, auth.actor);
  if (action === 'result-evidence') return adminResultEvidence_(payload, auth.actor);
  if (action === 'rules-get') return adminRulesGet_();
  if (action === 'rules-save') return adminRulesSave_(payload, auth.actor);
  if (action === 'penalty-list') return adminPenaltyList_();
  if (action === 'penalty-save') return adminPenaltySave_(payload, auth.actor);
  if (action === 'penalty-void') return adminPenaltyVoid_(payload, auth.actor);
  if (action === 'penalty-notice') return adminPenaltyNotice_(payload);
  if (action === 'result-approve') return adminResultApprove_(payload, auth.actor);
  if (action === 'result-publish') return adminResultPublish_(payload, auth.actor);
  if (action === 'result-unpublish') return adminResultUnpublish_(payload, auth.actor);

  // WhatsApp: configuration, log, retry, and announcements.
  if (action === 'notif-config') return adminNotifConfig_();
  if (action === 'notif-list') return adminNotifList_(payload);
  if (action === 'notif-retry') return adminNotifRetry_(payload);
  if (action === 'announce-preview') return adminAnnouncePreview_(payload);
  if (action === 'announce-send') return adminAnnounceSend_(payload);

  return { ok: false, code: 'ACTION', error: 'Unknown dashboard action.' };
}

/**
 * The live tournament settings. The fee is stored in the sheet, written from
 * the dashboard, and read here so the page and the backend can never disagree
 * about what a team owes.
 */
/* ------------------- rules, scoring and penalty admin ------------------- */

function adminRulesGet_() {
  var doc = rulesDoc_();
  doc.gameText = rulesToText_(doc.game);
  doc.collegeText = rulesToText_(doc.college);
  doc.penaltyScaleText = penaltyScaleToText_(doc.penaltyScale);
  /* Whether any result has been recorded decides whether a scoring change
     needs an explicit confirmation. */
  doc.resultsRecorded = readResults_().length;
  doc.previousScoring = parseRulesBlocks_(readSettings_()['scoring_previous'], null);
  return doc;
}

/**
 * Saves the rulebook and the scoring configuration. Everything is validated
 * before anything is written, so a bad placement list never leaves the rules
 * half-saved. Publish bumps the version that new registrations accept.
 */
function adminRulesSave_(payload, actor) {
  var live = readResults_().length > 0;
  var plan = { game: null, college: null, scale: null, placement: null, kill: null, scoringChanged: false };

  if (payload.gameText !== undefined) {
    var game = rulesFromText_(payload.gameText, 'Game rule');
    if (!game.length) {
      return { ok: false, code: 'GAME', error: 'Add at least one game rule with one point under it.' };
    }
    plan.game = game;
  }

  if (payload.collegeText !== undefined) {
    var college = rulesFromText_(payload.collegeText, 'COLLEGE EVENT CONDUCT AND DISCIPLINE');
    if (!college.length) {
      return { ok: false, code: 'COLLEGE', error: 'Add at least one college conduct expectation.' };
    }
    plan.college = college;
  }

  if (payload.penaltyScaleText !== undefined) {
    var scale = penaltyScaleFromText_(payload.penaltyScaleText);
    for (var s = 0; s < scale.length; s++) {
      if (scale[s].points > CONFIG.PENALTY_MAX_POINTS) {
        return {
          ok: false, code: 'SCALE',
          error: '“' + scale[s].type + '” deducts more than the ' + CONFIG.PENALTY_MAX_POINTS + ' point maximum.'
        };
      }
    }
    plan.scale = scale;
  }

  var currentPlacement = placementPoints_().slice(0);
  var currentKill = killPoints_();

  if (payload.killPoints !== undefined && payload.killPoints !== '') {
    var kp = Number(payload.killPoints);
    if (!isFinite(kp) || kp < 0 || kp > 10) {
      return { ok: false, code: 'KILL', error: 'Kill points must be between 0 and 10.' };
    }
    kp = Math.round(kp * 100) / 100;
    if (kp !== Math.round(currentKill * 100) / 100) {
      plan.kill = kp;
      plan.scoringChanged = true;
    }
  }

  if (payload.placementPoints !== undefined && payload.placementPoints !== '') {
    var raw = payload.placementPoints;
    var list = raw;
    if (typeof raw === 'string') {
      try { list = JSON.parse(raw); } catch (ignored) {
        list = raw.split(',').map(function (part) { return Number(cleanText_(part)); });
      }
    }
    if (!list || list.length === undefined || list.length < 1 || list.length > 100) {
      return { ok: false, code: 'POINTS', error: 'Placement points must be a list of numbers.' };
    }
    var clean = [];
    for (var i = 0; i < list.length; i++) {
      var n = Number(list[i]);
      if (!isFinite(n) || n < 0 || n > 100) {
        return { ok: false, code: 'POINTS', error: 'Each placement point value must be between 0 and 100.' };
      }
      clean.push(Math.round(n));
    }
    if (JSON.stringify(clean) !== JSON.stringify(currentPlacement)) {
      plan.placement = clean;
      plan.scoringChanged = true;
    }
  }

  /* Changing scoring after results exist needs a deliberate confirmation and a
     written reason. The previous values are preserved beside the new ones. */
  if (plan.scoringChanged && live) {
    if (payload.confirmScoring !== true) {
      return {
        ok: false, code: 'CONFIRM',
        error: 'Results have already been recorded. Send the change again with the confirmation ticked.'
      };
    }
    if (!cleanText_(payload.reason)) {
      return { ok: false, code: 'REASON', error: 'Write the reason for changing scoring during a running tournament.' };
    }
  }

  if (plan.game) saveSetting_('rules_game', JSON.stringify(plan.game), actor);
  if (plan.college) saveSetting_('rules_college', JSON.stringify(plan.college), actor);
  if (plan.scale) saveSetting_('penalty_scale', JSON.stringify(plan.scale), actor);

  if (plan.scoringChanged) {
    saveSetting_('scoring_previous', JSON.stringify({
      placementPoints: currentPlacement,
      killPoints: currentKill,
      savedAt: new Date().toISOString(),
      savedBy: actor ? actor.id : ''
    }), actor);
    if (plan.kill !== null) saveSetting_('kill_points', String(plan.kill), actor);
    if (plan.placement !== null) saveSetting_('placement_points', JSON.stringify(plan.placement), actor);
    orgAudit_(actor, 'scoring-change', 'scoring',
      'placement ' + JSON.stringify(plan.placement !== null ? plan.placement : currentPlacement) +
      ' · kill ' + (plan.kill !== null ? plan.kill : currentKill) +
      (cleanText_(payload.reason) ? ' · ' + cleanText_(payload.reason) : ''), 'ok');
    clearStatsCache_();
  }

  var version = rulesVersion_();
  var published = payload.publish === true;
  if (published) {
    version += 1;
    saveSetting_('rules_version', String(version), actor);
    saveSetting_('rules_published_at', new Date().toISOString(), actor);
  }

  orgAudit_(actor, published ? 'rules-publish' : 'rules-save', 'v' + version,
    published ? 'rulebook published' : 'rulebook saved', 'ok');

  return { ok: true, version: String(version), published: published, rules: adminRulesGet_() };
}

function newPenaltyId_(sheet) {
  var stamp = String(new Date().getTime()).slice(-10);
  return 'PEN-' + stamp + '-' + (Math.max(sheet.getLastRow(), 0) + 1);
}

function adminPenaltyList_() {
  var list = readPenalties_();
  list.sort(function (a, b) {
    if (a.timestamp === b.timestamp) return b.row - a.row;
    return a.timestamp < b.timestamp ? 1 : -1;
  });
  var active = 0;
  var deducted = 0;
  for (var i = 0; i < list.length; i++) {
    if (list[i].status !== 'ACTIVE') continue;
    active++;
    deducted += Number(list[i].points) || 0;
  }
  return {
    ok: true,
    penalties: list,
    activeCount: active,
    totalDeducted: Math.round(deducted * 100) / 100,
    scale: penaltyScale_()
  };
}

function adminPenaltySave_(payload, actor) {
  var matchIds = tournamentMatchIds_();
  var matchId = normaliseMatchId_(payload.matchId);
  if (matchIds.indexOf(matchId) === -1) {
    return { ok: false, code: 'MATCH', error: 'Choose one of the configured matches.' };
  }

  var team = tournamentTeam_(payload.teamId);
  if (!team) {
    return { ok: false, code: 'TEAM', error: 'Choose the registered team this penalty applies to.' };
  }

  var reason = cleanText_(payload.reason).slice(0, 300);
  if (reason.length < 5) {
    return { ok: false, code: 'REASON', error: 'Write the reason for the penalty (at least 5 characters).' };
  }

  var misconduct = cleanText_(payload.misconduct).slice(0, 60) || 'Misconduct';
  var points = Number(payload.points);
  if (!isFinite(points) || points < 0 || points > CONFIG.PENALTY_MAX_POINTS) {
    return {
      ok: false, code: 'POINTS',
      error: 'Points deducted must be between 0 and ' + CONFIG.PENALTY_MAX_POINTS + '.'
    };
  }
  points = Math.round(points * 100) / 100;

  var warning = payload.warning === true || cleanText_(payload.warning).toUpperCase() === 'YES';
  var note = cleanText_(payload.note).slice(0, 400);
  var evidence = cleanText_(payload.evidence).slice(0, 300);
  if (evidence && !/^https?:\/\//i.test(evidence)) {
    return { ok: false, code: 'EVIDENCE', error: 'Evidence must be a link starting with http:// or https://.' };
  }

  var matches = readMatches_();
  var stage = 'QUALIFIER';
  for (var m = 0; m < matches.length; m++) if (matches[m].id === matchId) stage = matches[m].stage;

  /* The same deduction is never recorded twice: the board would subtract it
     twice. The organiser is pointed at the existing row instead. */
  var existing = readPenalties_();
  for (var p = 0; p < existing.length; p++) {
    var row = existing[p];
    if (row.status !== 'ACTIVE' || row.matchId !== matchId || row.teamId !== team.id) continue;
    if (row.misconduct === misconduct && row.reason === reason && Math.abs(row.points - points) < 0.001) {
      return {
        ok: false, code: 'DUPLICATE',
        error: 'That penalty is already recorded. Void the existing one instead of adding it again.'
      };
    }
  }

  var assignment = assignmentFor_(readMatchTeams_(), matchId, team.id);
  var room = assignment ? assignment.room : '';

  var sheet = penaltySheet_();
  var now = new Date();
  var id = newPenaltyId_(sheet);
  var who = actor ? actor.id : 'organiser';

  sheet.appendRow([
    id, now, matchId, stage, team.id, team.teamName, room,
    misconduct, reason, warning ? 'YES' : 'NO', points, note, evidence,
    'ACTIVE', who, now, who
  ]);

  orgAudit_(actor, 'penalty-save', id,
    matchId + ' · ' + team.teamName + ' · -' + points + ' · ' + misconduct, 'ok');

  var fresh = adminPenaltyList_();
  return { ok: true, id: id, penalty: fresh };
}

function adminPenaltyVoid_(payload, actor) {
  var id = cleanText_(payload.id).slice(0, 40);
  if (!id) return { ok: false, code: 'ID', error: 'Choose a recorded penalty.' };

  var sheet = penaltySheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (rows === 0) return { ok: false, code: 'ID', error: 'That penalty is not in the sheet.' };
  var values = sheet.getRange(2, 1, rows, PENALTY_HEADERS.length).getValues();

  for (var i = 0; i < values.length; i++) {
    if (cleanText_(values[i][PENALTY_COL.ID - 1]) !== id) continue;
    var status = cleanText_(values[i][PENALTY_COL.STATUS - 1]).toUpperCase();
    if (status === 'VOID') {
      return { ok: false, code: 'VOID', error: 'That penalty is already void.' };
    }
    var who = actor ? actor.id : 'organiser';
    sheet.getRange(i + 2, PENALTY_COL.STATUS).setValue('VOID');
    sheet.getRange(i + 2, PENALTY_COL.UPDATED).setValue(new Date());
    sheet.getRange(i + 2, PENALTY_COL.UPDATED_BY).setValue(who);
    orgAudit_(actor, 'penalty-void', id, cleanText_(payload.reason) || 'voided', 'ok');
    return { ok: true, penalty: adminPenaltyList_() };
  }

  return { ok: false, code: 'ID', error: 'That penalty is not in the sheet.' };
}

/** Ready-to-send notice for the affected team leader. Nothing is sent here. */
function adminPenaltyNotice_(payload) {
  var id = cleanText_(payload.id).slice(0, 40);
  var list = readPenalties_();
  var hit = null;
  for (var i = 0; i < list.length; i++) if (list[i].id === id) hit = list[i];
  if (!hit) return { ok: false, code: 'ID', error: 'That penalty is not in the sheet.' };

  var lines = [
    'Tournament penalty notice',
    '',
    'Team: ' + hit.teamName,
    'Match: ' + hit.matchId + ' · ' + hit.stage,
    'Misconduct: ' + hit.misconduct,
    'Reason: ' + hit.reason,
    'Points deducted: -' + hit.points
  ];
  if (hit.warning) lines.push('A warning was also issued to the team.');
  lines.push('');
  lines.push('If you believe this is wrong, contact the organisers on this number within the published dispute window.');
  lines.push('— Tournament organisers');

  return { ok: true, message: lines.join('\n'), team: hit.teamName, matchId: hit.matchId };
}

function adminSettingsGet_() {
  var manual = manualPaymentMode_();
  var points = placementPoints_();
  return {
    ok: true,
    fee: entryFee_(),
    currency: CONFIG.PAYMENT_CURRENCY,
    provider: manual ? 'MANUAL' : 'YOUPI',
    online: manual ? false : youpiConfigured_(),
    manualUpi: manual,
    minVerification: manual ? 0 : youpiMinVerification_(),
    maxTeams: maxTeams_(),
    placementPoints: points,
    killPoints: killPoints_(),
    tieBreakers: tieBreakers_(),
    // Read-only facts the organiser needs to trust the dashboard: which
    // gateway is wired in, and whether it is actually reachable/configured.
    hosted: !manual,
    gatewayHost: manual ? '' : youpiBaseUrl_(),
    // Property NAMES only, for the organiser's own diagnosis. The values are
    // never included, so this cannot leak the merchant key.
    missing: manual ? [] : youpiConfigMissing_()
  };
}

function adminSettingsSet_(payload, actor) {
  var result = saveEntryFee_(payload.fee, actor);
  if (!result.ok) return result;

  // Optional tournament controls. Each is validated here, not trusted from
  // the browser, and written to the same Settings tab as the fee.
  if (payload.maxTeams !== undefined && payload.maxTeams !== '') {
    var max = Number(payload.maxTeams);
    if (!isFinite(max) || max < 0 || max > 1000 || Math.round(max) !== max) {
      return { ok: false, code: 'MAX', error: 'Maximum teams must be a whole number from 0 to 1000.' };
    }
    saveSetting_( 'max_teams', String(max), actor);
  }
  var scoringChanged = false;
  var newKill = null;
  var newPlacement = null;

  if (payload.killPoints !== undefined && payload.killPoints !== '') {
    var kp = Number(payload.killPoints);
    if (!isFinite(kp) || kp < 0 || kp > 10) {
      return { ok: false, code: 'KILL', error: 'Kill points must be between 0 and 10.' };
    }
    kp = Math.round(kp * 100) / 100;
    if (kp !== Math.round(killPoints_() * 100) / 100) { newKill = kp; scoringChanged = true; }
  }
  if (payload.placementPoints !== undefined && payload.placementPoints !== '') {
    var raw = payload.placementPoints;
    var list = raw;
    if (typeof raw === 'string') {
      try { list = JSON.parse(raw); } catch (ignored) {
        list = raw.split(',').map(function (part) { return Number(cleanText_(part)); });
      }
    }
    if (!list || list.length === undefined || list.length < 1 || list.length > 100) {
      return { ok: false, code: 'POINTS', error: 'Placement points must be a list of numbers.' };
    }
    var clean = [];
    for (var i = 0; i < list.length; i++) {
      var n = Number(list[i]);
      if (!isFinite(n) || n < 0 || n > 100) {
        return { ok: false, code: 'POINTS', error: 'Each placement point value must be between 0 and 100.' };
      }
      clean.push(Math.round(n));
    }
    if (JSON.stringify(clean) !== JSON.stringify(placementPoints_())) {
      newPlacement = clean;
      scoringChanged = true;
    }
  }

  /* This is the second path that can change scoring, so it honours the same
     guard as the rulebook panel: once results exist a change needs an explicit
     confirmation and a written reason, and the old values are archived. */
  if (scoringChanged && readResults_().length > 0) {
    if (payload.confirmScoring !== true) {
      return {
        ok: false, code: 'CONFIRM',
        error: 'Results have already been recorded. Send the change again with the confirmation ticked.'
      };
    }
    if (!cleanText_(payload.reason)) {
      return { ok: false, code: 'REASON', error: 'Write the reason for changing scoring during a running tournament.' };
    }
  }

  if (scoringChanged) {
    saveSetting_('scoring_previous', JSON.stringify({
      placementPoints: placementPoints_(),
      killPoints: killPoints_(),
      savedAt: new Date().toISOString(),
      savedBy: actor ? actor.id : ''
    }), actor);
    if (newKill !== null) saveSetting_('kill_points', String(newKill), actor);
    if (newPlacement !== null) saveSetting_('placement_points', JSON.stringify(newPlacement), actor);
    orgAudit_(actor, 'scoring-change', 'scoring',
      'placement ' + JSON.stringify(newPlacement !== null ? newPlacement : placementPoints_()) +
      ' · kill ' + (newKill !== null ? newKill : killPoints_()) +
      ' · via tournament settings' +
      (cleanText_(payload.reason) ? ' · ' + cleanText_(payload.reason) : ''), 'ok');
  }
  if (payload.tieBreakers !== undefined && payload.tieBreakers !== '') {
    var tie = parseTieBreakers_(payload.tieBreakers);
    if (!tie) {
      return { ok: false, code: 'TIE', error: 'Tie-breakers must be an order of total, kills and placement.' };
    }
    saveSetting_('tie_breakers', JSON.stringify(tie), actor);
  }

  clearStatsCache_();
  orgAudit_(actor, 'settings-fee', String(result.fee), 'entry fee set to ₹' + result.fee, 'ok');

  return {
    ok: true, fee: result.fee, maxTeams: maxTeams_(),
    placementPoints: placementPoints_(), killPoints: killPoints_(), tieBreakers: tieBreakers_(),
    scoringChanged: scoringChanged, currency: CONFIG.PAYMENT_CURRENCY
  };
}

/** Writes or replaces one key/value row in the Settings tab. */
function saveSetting_(key, value, actor) {
  var sheet = settingsSheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  var stamp = new Date();
  var who = actor ? actor.id : 'organiser';
  if (rows > 0) {
    var values = sheet.getRange(2, 1, rows, 1).getValues();
    for (var i = 0; i < values.length; i++) {
      if (cleanText_(values[i][0]) === key) {
        sheet.getRange(i + 2, 2, 1, 3).setValues([[value, stamp, who]]);
        return true;
      }
    }
  }
  sheet.appendRow([key, value, stamp, who]);
  return true;
}

/* --------------------- payments held for review --------------------- */

/**
 * Payment attempts the gateway reported but this project would not register
 * on its own: a wrong amount, a session that could not be placed, or a YouPI
 * payment whose verification level was below the required threshold.
 *
 * These rows are the ONLY way a held payment becomes a team, and only an
 * organiser can press the button. No secret is returned: a draft token, ids
 * and amounts only.
 */
function adminDraftsList_() {
  var sheet = draftSheet_();
  var drafts = allDrafts_(sheet);
  var held = [];

  for (var i = 0; i < drafts.length; i++) {
    var draft = drafts[i];
    if ([DRAFT.UNVERIFIED, DRAFT.MISMATCH, DRAFT.UNPLACED].indexOf(draft.status) === -1) continue;
    held.push({
      token: draft.token,
      teamName: draft.teamName,
      department: draft.department,
      fee: draft.fee,
      currency: draft.currency || CONFIG.PAYMENT_CURRENCY,
      provider: draft.provider || 'YOUPI',
      orderId: draft.orderId,
      paymentId: draft.paymentId,
      paidAmount: draft.paidAmount,
      verification: draft.verification,
      status: draft.status,
      createdAt: draft.created instanceof Date ? draft.created.toISOString() : ''
    });
  }

  held.sort(function (a, b) {
    return String(b.createdAt).localeCompare(String(a.createdAt));
  });

  return {
    ok: true,
    drafts: held.slice(0, 50),
    total: held.length,
    minVerification: youpiMinVerification_(),
    provider: 'YOUPI'
  };
}

/**
 * POST ?action=admin { action: 'draft-resolve', token, decision, note }
 *
 * accept  - the organiser has seen the money (bank statement, UPI app, or the
 *           gateway's own trail) and registers the team as PAID, recording
 *           who accepted it and why.
 * reject  - nothing is registered; the draft is closed with the reason.
 *
 * Idempotent: accepting an already-finalised draft returns the same
 * registration id instead of adding a second team.
 */
function adminDraftResolve_(payload, actor) {
  var token = cleanText_(payload.token);
  var decision = cleanText_(payload.decision).toLowerCase();
  var note = cleanText_(payload.note).slice(0, CONFIG.ADMIN_NOTE_LIMIT);
  if (!token) return { ok: false, code: 'TOKEN', error: 'Which payment?' };
  if (decision !== 'accept' && decision !== 'reject') {
    return { ok: false, code: 'DECISION', error: 'Choose accept or reject.' };
  }

  var sheet = draftSheet_();
  var draft = findDraft_(sheet, token);
  if (!draft) return { ok: false, code: 'TOKEN', error: 'That payment attempt is not in the sheet.' };

  if (draft.status === DRAFT.FINALISED) {
    return { ok: true, already: true, registrationId: draft.registrationId, team: draft.teamName };
  }
  if ([DRAFT.UNVERIFIED, DRAFT.MISMATCH, DRAFT.UNPLACED].indexOf(draft.status) === -1) {
    return { ok: false, code: 'STATUS', error: 'That attempt is not waiting for review.' };
  }

  if (decision === 'reject') {
    if (!note) return { ok: false, code: 'NOTE', error: 'Say why the payment was rejected.' };
    setDraftRow_(sheet, draft.row, { status: DRAFT.CANCELLED });
    orgAudit_(actor, 'payment-rejected', draft.orderId || draft.paymentId || draft.token,
      draft.teamName + ' · ' + note, 'rejected');
    return { ok: true, state: 'REJECTED' };
  }

  if (!note) {
    return { ok: false, code: 'NOTE', error: 'Say how you checked that the money arrived.' };
  }

  var amountPaise = Math.round((Number(draft.paidAmount) || Number(draft.fee)) * 100);
  var provider = draft.provider || 'YOUPI';
  var registered = finaliseVerifiedPayment_(draft, {
    state: 'PAID',
    manual: true,
    provider: provider,
    paymentId: draft.paymentId || draft.orderId || draft.token,
    orderId: draft.orderId,
    amount: amountPaise,
    currency: draft.currency || CONFIG.PAYMENT_CURRENCY,
    verificationLevel: draft.verification ? draft.verification : '',
    acceptedBy: actor ? actor.id : 'organiser',
    acceptedNote: note
  });

  if (!registered.ok && registered.code !== 'REVIEW') return registered;

  orgAudit_(actor, 'payment-manual-accept', draft.orderId || draft.paymentId || draft.token,
    draft.teamName + ' · ₹' + (amountPaise / 100) + ' · ' + note, 'accepted');

  return {
    ok: true,
    state: registered.ok ? 'PAID' : 'REVIEW',
    team: draft.teamName,
    registrationId: registered.registrationId || '',
    amount: amountPaise / 100,
    error: registered.ok ? undefined : registered.error
  };
}

function adminList_(payload) {
  var sheet = adminSheet_();
  // Old rows get their stable Team ID on the first dashboard read, so a link
  // copied from the dashboard stays valid even before a new registration.
  ensureTeamIds_(sheet, false);
  var all = readRecords_(sheet);
  var filtered = filterRecords_(all, payload);

  // Newest first, so the team that just registered is the one on top.
  filtered.sort(function (a, b) {
    if (!a.timestamp || !b.timestamp) return b.row - a.row;
    return a.timestamp < b.timestamp ? 1 : (a.timestamp > b.timestamp ? -1 : b.row - a.row);
  });

  var pageSize = Math.min(Math.max(Number(payload.pageSize) || CONFIG.ADMIN_PAGE_SIZE, 1), 100);
  var page = Math.max(Number(payload.page) || 1, 1);
  var start = (page - 1) * pageSize;

  return {
    ok: true,
    records: filtered.slice(start, start + pageSize),
    total: filtered.length,
    page: page,
    pageSize: pageSize,
    counts: adminCounts_(all),
    departments: uniqueDepartments_(all),
    generatedAt: new Date().toISOString()
  };
}

/** Shared path for status and note changes: lookup, staleness check, write. */
function adminUpdate_(payload, change) {
  var id = cleanText_(payload.id);
  if (!/^[A-Za-z0-9_-]{10,44}$/.test(id)) {
    return { ok: false, code: 'ID', error: 'Unknown registration.' };
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'The sheet is busy. Try again in a moment.' };
  }

  try {
    var sheet = adminSheet_();
    var rows = countTeams_(sheet);
    if (rows === 0) return { ok: false, code: 'ID', error: 'That registration no longer exists.' };

    var width = HEADERS.length;
    var values = sheet.getRange(2, 1, rows, width).getValues();
    var targetRow = -1;

    for (var i = 0; i < values.length; i++) {
      if (teamIdFromRow_(values[i]) === id) { targetRow = i + 2; break; }
    }

    if (targetRow === -1) {
      return { ok: false, code: 'ID', error: 'That registration no longer exists.' };
    }

    var current = recordFromRow_(targetRow, values[targetRow - 2]);
    var expected = cleanText_(payload.expectedStatus).toUpperCase();
    if (expected && current.status !== expected) {
      return {
        ok: false,
        code: 'STALE',
        error: 'This team was changed somewhere else. Reload and try again.',
        record: current
      };
    }

    change(sheet, targetRow, current);
    clearStatsCache_();

    var after = sheet.getRange(targetRow, 1, 1, width).getValues()[0];
    var fresh = recordFromRow_(targetRow, after);

    return { ok: true, record: fresh, counts: adminCounts_(readRecords_(sheet)) };
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

function adminSetStatus_(payload) {
  var status = cleanText_(payload.status).toUpperCase();
  if (STATUSES.indexOf(status) === -1) {
    return { ok: false, code: 'STATUS', error: 'Unknown status.' };
  }

  var result = adminUpdate_(payload, function (sheet, rowNumber) {
    sheet.getRange(rowNumber, COL.STATUS).setValue(status);
  });

  if (!result.ok) return result;

  // The status is already saved at this point. A WhatsApp failure below is
  // reported, never rolled back, and never turned into a failed status change.
  result.notification = queueStatusNotification_(result.record, status);
  return result;
}

function adminSaveNote_(payload) {
  var note = cleanText_(payload.note);

  if (note.length > CONFIG.ADMIN_NOTE_LIMIT) {
    return { ok: false, code: 'NOTE', error: 'Note must be ' + CONFIG.ADMIN_NOTE_LIMIT + ' characters or fewer.' };
  }
  if (hasMarkup_(note)) {
    return { ok: false, code: 'NOTE', error: 'Note contains characters that are not allowed.' };
  }

  return adminUpdate_(payload, function (sheet, rowNumber) {
    sheet.getRange(rowNumber, COL.NOTE).setValue(note);
  });
}

/**
 * The only path to PAID. An organiser records the outcome after checking the
 * money — never because a team typed a reference or showed a screenshot.
 * Payment status and registration status stay independent: marking a team paid
 * does not approve it, and approving a team does not mark it paid.
 */
function adminSetPayment_(payload, actor) {
  var id = cleanText_(payload.id);
  if (!/^[A-Za-z0-9_-]{10,44}$/.test(id)) {
    return { ok: false, code: 'ID', error: 'Unknown registration.' };
  }

  var status = cleanText_(payload.paymentStatus).toUpperCase()
    .replace(/[_-]+/g, ' ').replace(/\s+/g, ' ');

  if (PAYMENT_STATUSES.indexOf(status) === -1) {
    return { ok: false, code: 'PAYMENT', error: 'Unknown payment status.' };
  }

  // "Not selected" is where a row starts. Letting the dashboard write it back
  // would quietly erase the record of a payment that was looked at.
  if (status === PAY.NOT_SELECTED) {
    return {
      ok: false,
      code: 'PAYMENT',
      error: 'A recorded payment cannot be reset to "not selected". Use Pending if it was never collected.'
    };
  }

  var methodWanted = cleanText_(payload.method);
  var method = methodWanted ? normalisePaymentMethod_(methodWanted) : '';
  if (methodWanted && !method) {
    return { ok: false, code: 'METHOD', error: 'Payment method must be Online, UPI or Cash.' };
  }

  var note = cleanText_(payload.note);
  if (note.length > 200) {
    return { ok: false, code: 'NOTE', error: 'The payment note must be 200 characters or fewer.' };
  }
  if (hasMarkup_(note)) {
    return { ok: false, code: 'NOTE', error: 'The payment note contains characters that are not allowed.' };
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'The sheet is busy. Try again in a moment.' };
  }

  try {
    var sheet = adminSheet_();
    var rowNumber = findRowById_(sheet, id);
    if (rowNumber === -1) {
      return { ok: false, code: 'ID', error: 'That registration no longer exists.' };
    }

    var row = sheet.getRange(rowNumber, 1, 1, HEADERS.length).getValues()[0];
    var current = paymentFromRow_(row);

    // Two devices can act at once. The one holding an older view is told to
    // reload instead of silently overwriting the other's decision.
    var expectedRaw = cleanText_(payload.expectedPayment);
    if (expectedRaw) {
      var expected = normalisePaymentStatus_(expectedRaw, current.method);
      if (current.status !== expected) {
        return {
          ok: false,
          code: 'STALE',
          error: 'This payment was changed somewhere else. Reload and check it again.',
          record: recordFromRow_(rowNumber, row)
        };
      }
    }

    if (status === PAY.PAID && !current.method && !method) {
      return {
        ok: false,
        code: 'METHOD',
        error: 'Set the payment method to Online, UPI or Cash before marking it paid.'
      };
    }

    sheet.getRange(rowNumber, COL.PAY_STATUS).setValue(status);
    if (method) sheet.getRange(rowNumber, COL.METHOD).setValue(method);
    if (note) sheet.getRange(rowNumber, COL.PAY_NOTE).setValue(note);
    sheet.getRange(rowNumber, COL.PAY_AT).setValue(new Date());
    sheet.getRange(rowNumber, COL.PAY_BY).setValue(actor ? actor.id : 'organiser');

    // Keep the fee on the row truthful: a blank cell on a pre-fee row should
    // read as the configured fee rather than as "zero rupees owed".
    if (!current.feeRecorded) {
      sheet.getRange(rowNumber, COL.FEE).setValue(CONFIG.TEAM_FEE);
    }

    refreshPaymentStyles_(sheet);

    var after = sheet.getRange(rowNumber, 1, 1, HEADERS.length).getValues()[0];
    var fresh = recordFromRow_(rowNumber, after);

    orgAudit_(
      actor,
      'payment-status',
      id,
      current.status + ' -> ' + fresh.payment.status +
        (method ? ' | method=' + fresh.payment.method : '') +
        (note ? ' | ' + note : ''),
      'ok'
    );

    // A payment receipt is sent only when the money was actually marked PAID,
    // and only after the sheet write succeeded. It is never a substitute for
    // the organiser's verification.
    var notification = null;
    if (fresh.payment.status === PAY.PAID && current.status !== PAY.PAID) {
      try {
        notification = createAndSendNotification_(fresh, 'PAYMENT_RECEIVED',
          'Your entry fee of ₹' + (fresh.payment.entryFee || CONFIG.TEAM_FEE) +
          ' has been received and marked paid. Keep this message for your records.',
          'PAYMENT|' + id + '|' + fresh.payment.updatedAt);
      } catch (notificationError) {
        console.error('Payment notification failed: ' + messageOf_(notificationError));
      }
    }

    return {
      ok: true,
      record: fresh,
      notification: notification,
      counts: adminCounts_(readRecords_(sheet))
    };
  } finally {
    try { lock.releaseLock(); } catch (ignored) {}
  }
}

function csvCell_(value) {
  var text = cleanText_(value);
  if (/[",\n\r]/.test(text)) {
    return '"' + text.replace(/"/g, '""') + '"';
  }
  return text;
}

function adminExport_(payload) {
  var dataset = cleanText_(payload.dataset).toLowerCase();
  if (dataset && dataset !== 'registrations') return adminTournamentExport_(dataset, payload);

  var sheet = adminSheet_();
  var records = filterRecords_(readRecords_(sheet), payload);

  var lines = [[
    'Timestamp', 'Team Name', 'Department',
    'Player 1', 'Player 1 WhatsApp', 'Player 2', 'Player 2 WhatsApp',
    'Player 3', 'Player 4', 'Status', 'Note',
    'Entry Fee', 'Payment Method', 'Payment Status', 'UTR / Reference',
    'Payment Note', 'Payment Updated At', 'Payment Updated By', 'Record ID'
  ].map(csvCell_).join(',')];

  for (var i = 0; i < records.length; i++) {
    var r = records[i];
    var players = [];
    for (var n = 0; n < 4; n++) players.push(r.players[n] ? r.players[n].name : '');

    lines.push([
      r.timestampLabel,
      r.teamName,
      r.department,
      players[0],
      r.players[0] ? r.players[0].whatsapp : '',
      players[1],
      r.players[1] ? r.players[1].whatsapp : '',
      players[2],
      players[3],
      r.status,
      r.note,
      r.payment.entryFee,
      r.payment.method,
      r.payment.status,
      r.payment.utr,
      r.payment.note,
      r.payment.updatedAt,
      r.payment.updatedBy,
      r.id
    ].map(csvCell_).join(','));
  }

  var csv = lines.join('\r\n');
  if (cleanText_(payload.format).toLowerCase() === 'xlsx') {
    return xlsxPayload_(csvRows_(csv), 'Registrations', 'qqsgp-registrations');
  }

  return {
    ok: true,
    filename: 'qqsgp-registrations-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd-HHmm') + '.csv',
    csv: csv,
    total: records.length
  };
}

/** CSV and Excel exports for the tournament tabs. Admin-only. */
function adminTournamentExport_(dataset, payload) {
  var headers;
  var rows = [];
  var name = 'Tournament';

  if (dataset === 'matches') {
    name = 'Matches';
    headers = MATCH_HEADERS.slice(0);
    var matches = readMatches_();
    for (var m = 0; m < matches.length; m++) {
      var x = matches[m];
      rows.push([x.id, x.no, x.map, x.scheduledLabel, x.status, x.roomId,
        x.roomPassword, x.releaseLabel, x.notes, x.updatedAt, x.updatedBy, x.publishedAt]);
    }
  } else if (dataset === 'results') {
    name = 'Results';
    headers = RESULT_HEADERS.slice(0);
    var results = readResults_();
    for (var r = 0; r < results.length; r++) {
      var z = results[r];
      rows.push([z.matchId, z.teamId, z.teamName, z.placement, z.kills,
        z.placementPoints, z.killPoints, z.total, z.status, z.notes,
        z.updatedAt, z.updatedBy, z.publishedAt]);
    }
  } else {
    name = 'Leaderboard';
    headers = ['Rank', 'Team ID', 'Team', 'Matches', 'Kills', 'Placement Points', 'Kill Points', 'Total', 'Best Placement'];
    var board = leaderboard_(readResults_(), false);
    for (var b = 0; b < board.length; b++) {
      rows.push([board[b].rank, board[b].teamId, board[b].teamName, board[b].matches,
        board[b].kills, board[b].placementPoints, board[b].killPoints, board[b].total,
        board[b].bestPlacement]);
    }
  }

  var lines = [headers.map(csvCell_).join(',')];
  for (var i = 0; i < rows.length; i++) lines.push(rows[i].map(csvCell_).join(','));
  var csv = lines.join('\r\n');
  if (cleanText_(payload.format).toLowerCase() === 'xlsx') return xlsxPayload_(rows.length ? [headers].concat(rows) : [headers], name, 'qqsgp-' + dataset);
  return {
    ok: true,
    filename: 'qqsgp-' + dataset + '-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd-HHmm') + '.csv',
    csv: csv,
    total: rows.length
  };
}

function csvRows_(text) {
  var rows = [];
  var row = [];
  var cell = '';
  var quoted = false;
  for (var i = 0; i < text.length; i++) {
    var ch = text.charAt(i);
    if (quoted) {
      if (ch === '"' && text.charAt(i + 1) === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; }
    else if (ch !== '\r') cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

function xmlEscape_(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

function xlsxColumn_(index) {
  var n = index + 1;
  var out = '';
  while (n > 0) {
    var rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

/**
 * A small, dependency-free XLSX writer. There is no npm in Apps Script, so the
 * OOXML package is assembled with Utilities.zip. Values are written as inline
 * strings; Excel opens them as text, which is exactly what an audit export
 * should be (no phone number is silently turned into a number).
 */
function xlsxPayload_(rows, sheetName, baseName) {
  var sheetRows = [];
  for (var r = 0; r < rows.length; r++) {
    var cells = [];
    for (var c = 0; c < rows[r].length; c++) {
      var ref = xlsxColumn_(c) + (r + 1);
      cells.push('<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' +
        xmlEscape_(rows[r][c]) + '</t></is></c>');
    }
    sheetRows.push('<row r="' + (r + 1) + '">' + cells.join('') + '</row>');
  }

  var sheetXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<sheetData>' + sheetRows.join('') + '</sheetData></worksheet>';
  var workbookXml = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets><sheet name="' + xmlEscape_(sheetName).slice(0, 31) + '" sheetId="1" r:id="rId1"/></sheets></workbook>';
  var workbookRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
    '<Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>' +
    '</Relationships>';
  var rootRels = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>';
  var contentTypes = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '</Types>';
  var styles = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
    '<fonts count="1"><font><sz val="11"/><name val="Calibri"/></font></fonts>' +
    '<fills count="1"><fill><patternFill patternType="none"/></fill></fills>' +
    '<borders count="1"><border/></borders><cellStyleXfs count="1"><xf/></cellStyleXfs>' +
    '<cellXfs count="1"><xf xfId="0"/></cellXfs></styleSheet>';

  var blobs = [
    Utilities.newBlob(contentTypes, 'text/xml', '[Content_Types].xml'),
    Utilities.newBlob(rootRels, 'text/xml', '_rels/.rels'),
    Utilities.newBlob(workbookXml, 'text/xml', 'xl/workbook.xml'),
    Utilities.newBlob(workbookRels, 'text/xml', 'xl/_rels/workbook.xml.rels'),
    Utilities.newBlob(styles, 'text/xml', 'xl/styles.xml'),
    Utilities.newBlob(sheetXml, 'text/xml', 'xl/worksheets/sheet1.xml')
  ];
  var zip = Utilities.zip(blobs, baseName + '.xlsx');
  return {
    ok: true,
    filename: baseName + '-' + Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd-HHmm') + '.xlsx',
    mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    excel: Utilities.base64Encode(zip.getBytes()),
    total: Math.max(rows.length - 1, 0)
  };
}

/* --------------------------- setup helpers --------------------------- */

/**
 * Run this ONCE from the Apps Script editor. It creates the dashboard key and
 * prints it to the execution log. Copy the key into the dashboard when it asks.
 * Running it again invalidates the previous key.
 */
function setupAdminKey() {
  var key = (Utilities.getUuid().replace(/-/g, '') + Utilities.getUuid().replace(/-/g, ''));
  PropertiesService.getScriptProperties().setProperty(CONFIG.ADMIN_KEY_PROPERTY, key);

  try {
    var cache = CacheService.getScriptCache();
    cache.remove(ADMIN_LOCK_KEY);
    cache.remove(ADMIN_FAILS_KEY);
  } catch (ignored) {}

  console.log('Dashboard key created. Paste it into admin.html once and keep it private:\n' + key);
  return key;
}

/* ==================================================================
   ORGANISER ACCOUNT SETUP
   ------------------------------------------------------------------
   There is no default PIN and no administrator password in this file.
   The first Super Admin is created here, either from the sheet's
   "Tournament" menu (which asks you to type the ID and PIN you want)
   or by running setupSuperAdmin() from the editor, which generates a
   strong random PIN and prints it once.
   ================================================================== */

/** A strong throwaway PIN, e.g. "KK4F-7M2A-QW9Z-3TXE". Printed once only. */
function orgStrongPin_() {
  var alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var groups = [];

  for (var group = 0; group < 4; group++) {
    var piece = '';
    for (var i = 0; i < 4; i++) {
      var uuid = Utilities.getUuid().replace(/[^0-9a-f]/g, '');
      piece += alphabet.charAt(parseInt(uuid.slice(0, 4), 16) % alphabet.length);
    }
    groups.push(piece);
  }

  return groups.join('-');
}

/**
 * Creates the first Super Admin. Run from the Apps Script editor when you have
 * no account yet, or from the sheet menu to type your own ID and PIN.
 * Returns the public account; the PIN is only ever returned when this helper
 * generated it, so it can be shown to you once and then never again.
 */
function setupSuperAdmin(organiserId, pin, name) {
  var existing = orgCountSuperAdmins_(orgAccounts_());

  if (existing > 0 && !(organiserId && pin)) {
    var message = 'A Super Admin already exists (' + existing + ' active). Sign in with it, or run ' +
      'createOrganiserAccount(id, pin, role) to add another account.';
    console.log(message);
    return { ok: false, code: 'EXISTS', error: message };
  }

  var generated = !pin;
  var id = organiserId || 'admin';
  var secret = pin || orgStrongPin_();

  var created = orgCreateAccount_({
    id: id,
    name: name || id,
    pin: secret,
    role: ORG_ROLE.SUPER,
    createdBy: 'setupSuperAdmin'
  });

  if (!created.ok) {
    console.log('Could not create the Super Admin: ' + created.error);
    return created;
  }

  orgAudit_({ id: 'setup', role: 'SUPER' }, 'account-create', created.account.id, 'first super admin', 'ok');

  if (generated) {
    console.log('Super Admin created. Write these down now - the PIN is not stored and cannot be shown again.');
    console.log('Organiser ID: ' + id);
    console.log('PIN: ' + secret);
  } else {
    console.log('Super Admin "' + id + '" created.');
  }

  return { ok: true, account: created.account, pin: generated ? secret : '', generated: generated };
}

/** Adds an account from the editor: createOrganiserAccount('ravi', 'pin1234'). */
function createOrganiserAccount(organiserId, pin, role, name) {
  var created = orgCreateAccount_({
    id: organiserId,
    name: name || organiserId,
    pin: pin,
    role: role === ORG_ROLE.SUPER ? ORG_ROLE.SUPER : ORG_ROLE.ORGANIZER,
    createdBy: 'editor'
  });

  console.log(created.ok
    ? 'Created organiser "' + created.account.id + '" with the ' + created.account.role + ' role.'
    : 'Not created: ' + created.error);

  return created;
}

/** Ends every session for an account from the editor. */
function revokeOrganiserSessions(organiserId) {
  var removed = orgRevokeAccountSessions_(organiserId);
  console.log('Ended ' + removed + ' session(s) for "' + orgNormaliseId_(organiserId) + '".');
  return removed;
}

/** Lists organiser accounts without printing anything secret. */
function organiserStatus() {
  var accounts = orgAccounts_();
  if (!accounts.length) {
    console.log('No organiser accounts yet. Run setupSuperAdmin() to create the first Super Admin.');
    return { ok: true, accounts: [], superAdmins: 0 };
  }

  var lines = ['Organiser accounts (' + accounts.length + '):'];
  for (var i = 0; i < accounts.length; i++) {
    var account = accounts[i];
    lines.push('  ' + account.id + ' - ' + account.role +
      (account.enabled === false ? ' [DISABLED]' : '') +
      (account.lastLogin ? ' last in ' + account.lastLogin : ' never signed in'));
  }
  lines.push('Active sessions: ' + orgSessionList_().length);
  console.log(lines.join('\n'));

  return { ok: true, accounts: accounts.map(orgPublicAccount_), superAdmins: orgCountSuperAdmins_(accounts) };
}

/** Confirms the key exists, without ever printing it. */
function adminStatus() {
  var key = PropertiesService.getScriptProperties().getProperty(CONFIG.ADMIN_KEY_PROPERTY) || '';
  console.log(key.length >= 20
    ? 'Dashboard key is configured (' + key.length + ' characters).'
    : 'No dashboard key yet. Run setupAdminKey() first.');
  console.log('Organiser accounts: ' + orgAccounts_().length + ', active sessions: ' + orgSessionList_().length + '.');
}

/* -------------------- sheet menu for organiser accounts -------------------- */

/**
 * These menu items ask for the ID and PIN in the spreadsheet's own dialog, so
 * the first account can be created without ever putting a PIN in a file, a
 * chat or a public page. The PIN is hashed immediately and never shown again.
 */
function menuCreateAccount() {
  var ui = SpreadsheetApp.getUi();

  var first = ui.prompt('Organiser account', 'Organiser ID (letters, numbers, dot, dash or underscore):', ui.ButtonSet.OK_CANCEL);
  if (first.getSelectedButton() !== ui.Button.OK) return;
  var id = orgNormaliseId_(first.getResponseText());

  var second = ui.prompt('Organiser account',
    'Personal PIN for "' + id + '" (' + ORG.PIN_MIN + '+ characters - letters and numbers are stronger than digits alone):',
    ui.ButtonSet.OK_CANCEL);
  if (second.getSelectedButton() !== ui.Button.OK) return;
  var pin = second.getResponseText();

  var roleAnswer = ui.prompt('Organiser account', 'Role: type SUPER or ORGANIZER.', ui.ButtonSet.OK_CANCEL);
  if (roleAnswer.getSelectedButton() !== ui.Button.OK) return;
  var role = cleanText_(roleAnswer.getResponseText()).toUpperCase() === 'SUPER' ? ORG_ROLE.SUPER : ORG_ROLE.ORGANIZER;

  if (orgCountSuperAdmins_(orgAccounts_()) === 0) role = ORG_ROLE.SUPER;

  var created = orgCreateAccount_({ id: id, name: id, pin: pin, role: role, createdBy: 'sheet-menu' });
  orgAudit_({ id: 'sheet-menu', role: 'SUPER' }, 'account-create', id, created.ok ? role : created.error, created.ok ? 'ok' : 'refused');

  showAlert_(created.ok ? 'Organiser created' : 'Not created', created.ok
    ? '"' + created.account.id + '" can now sign in on the dashboard as ' + created.account.role +
      '. The PIN is not stored - if it is lost, use "reset a PIN".'
    : created.error);
}

function menuResetPin() {
  var ui = SpreadsheetApp.getUi();

  var first = ui.prompt('Reset a PIN', 'Organiser ID:', ui.ButtonSet.OK_CANCEL);
  if (first.getSelectedButton() !== ui.Button.OK) return;
  var id = orgNormaliseId_(first.getResponseText());

  var second = ui.prompt('Reset a PIN', 'New PIN for "' + id + '":', ui.ButtonSet.OK_CANCEL);
  if (second.getSelectedButton() !== ui.Button.OK) return;

  var reset = orgUpdateAccount_(id, { pin: second.getResponseText() }, { id: 'sheet-menu', role: 'SUPER' });
  orgAudit_({ id: 'sheet-menu', role: 'SUPER' }, 'account-reset-pin', id, reset.ok ? 'ok' : reset.error, reset.ok ? 'ok' : 'refused');

  showAlert_(reset.ok ? 'PIN reset' : 'Not reset', reset.ok
    ? 'The new PIN is active and ' + reset.sessionsRevoked + ' existing session(s) have ended.'
    : reset.error);
}

function menuToggleAccount() {
  var ui = SpreadsheetApp.getUi();

  var first = ui.prompt('Enable or disable', 'Organiser ID:', ui.ButtonSet.OK_CANCEL);
  if (first.getSelectedButton() !== ui.Button.OK) return;
  var id = orgNormaliseId_(first.getResponseText());

  var account = orgFindAccount_(id);
  if (!account) { showAlert_('Unknown account', 'No organiser account called "' + id + '".'); return; }

  var next = account.enabled === false;
  var answer = ui.alert('Confirm', (next ? 'Enable' : 'Disable') + ' "' + id + '"?', ui.ButtonSet.YES_NO);
  if (answer !== ui.Button.YES) return;

  var updated = orgUpdateAccount_(id, { enabled: next }, { id: 'sheet-menu', role: 'SUPER' });
  orgAudit_({ id: 'sheet-menu', role: 'SUPER' }, 'account-update', id, 'enabled=' + next + ' ' + (updated.ok ? 'ok' : updated.error), updated.ok ? 'ok' : 'refused');

  showAlert_(updated.ok ? 'Account updated' : 'Not updated', updated.ok
    ? id + ' is now ' + (next ? 'enabled' : 'disabled') + '. ' + updated.sessionsRevoked + ' session(s) ended.'
    : updated.error);
}

function menuRevokeSessions() {
  var ui = SpreadsheetApp.getUi();

  var answer = ui.prompt('Sign out everywhere', 'Organiser ID (leave empty for every account):', ui.ButtonSet.OK_CANCEL);
  if (answer.getSelectedButton() !== ui.Button.OK) return;

  var id = orgNormaliseId_(answer.getResponseText());
  var removed;

  if (!id) {
    removed = 0;
    var accounts = orgAccounts_();
    for (var i = 0; i < accounts.length; i++) removed += orgRevokeAccountSessions_(accounts[i].id);
  } else {
    removed = orgRevokeAccountSessions_(id);
  }

  orgAudit_({ id: 'sheet-menu', role: 'SUPER' }, 'account-revoke-sessions', id || 'all', 'ended=' + removed, 'ok');
  showAlert_('Sessions ended', 'Ended ' + removed + ' session(s). Those devices must sign in again.');
}

function menuListAccounts() {
  var accounts = orgAccounts_();

  if (!accounts.length) {
    showAlert_('No accounts yet', 'Use "Organiser accounts: create" to add the first Super Admin.');
    return;
  }

  var sessions = orgSessionList_();
  var lines = [];

  for (var i = 0; i < accounts.length; i++) {
    var account = accounts[i];
    var mine = sessions.filter(function (session) { return session.organiser === account.id; });
    lines.push(account.id + '  -  ' + account.role +
      (account.enabled === false ? '  [DISABLED]' : '') +
      '  -  ' + mine.length + ' session(s)' +
      (account.lastLogin ? '  -  last in ' + account.lastLogin : '  -  never signed in'));
  }

  showAlert_('Organiser accounts (' + accounts.length + ')', lines.join('\n'));
}

/* ================================================================
   WHATSAPP NOTIFICATIONS  (optional module)
   ----------------------------------------------------------------
   Official WhatsApp Business Cloud API only. Nothing here touches
   WhatsApp Web, a browser session or an unofficial bridge.

   Every credential is read from Script Properties at call time and
   is never written into a response, a sheet cell or a log line.
   The names are listed in WHATSAPP.md.

   Shape of the flow:
     status saved in the sheet
       -> notification row created (deterministic id = no duplicates)
       -> message submitted to Meta
       -> provider message id + delivery state stored
       -> webhook events move SENT -> DELIVERED -> READ
   A WhatsApp failure never changes a team's status. A status change
   that failed to save never sends anything.
   ================================================================ */

/* Script Property names. Values are never printed or returned. */
var WA_PROP = {
  TOKEN: 'whatsapp_token',
  PHONE_ID: 'whatsapp_phone_number_id',
  API_VERSION: 'whatsapp_api_version',
  VERIFY_TOKEN: 'whatsapp_verify_token',
  ENABLED: 'whatsapp_enabled',
  MODE: 'whatsapp_mode',
  LANGUAGE: 'whatsapp_template_lang',
  TEMPLATE_PREFIX: 'whatsapp_template_prefix',
  RECEIPT: 'whatsapp_send_receipt',
  TEST_NUMBER: 'whatsapp_test_number'
};

var NOTIF_HEADERS = [
  'Notification ID', 'Created', 'Registration ID', 'Team Name', 'Recipient',
  'Type', 'Template', 'Related Status', 'Body', 'Provider Message ID',
  'Delivery Status', 'Attempts', 'Last Attempt', 'Error', 'Updated'
];

var NOTIF_COL = {
  ID: 1, CREATED: 2, REGISTRATION: 3, TEAM: 4, RECIPIENT: 5, TYPE: 6,
  TEMPLATE: 7, RELATED: 8, BODY: 9, PROVIDER: 10, STATE: 11,
  ATTEMPTS: 12, LAST: 13, ERROR: 14, UPDATED: 15
};

/* Statuses a notification row can hold. Delivered/read only ever come from a
   webhook event; nothing here guesses that a message was delivered. */
var NOTIF_STATES = ['QUEUED', 'SENT', 'DELIVERED', 'READ', 'FAILED', 'UNCERTAIN', 'SKIPPED'];

var STATE_RANK = { SENT: 1, DELIVERED: 2, READ: 3 };

/* Which notification a status change produces. PENDING produces none. */
var STATUS_NOTIFICATION = {
  APPROVED: 'APPROVED',
  REJECTED: 'REJECTED',
  WAITLISTED: 'WAITLISTED'
};

/* Template variables in order. The approved template must declare the same
   number of placeholders; WHATSAPP.md carries the exact body to submit. */
var WA_VARS = {
  REGISTRATION_RECEIVED: ['leader', 'team', 'id'],
  APPROVED: ['leader', 'team', 'id'],
  REJECTED: ['leader', 'team', 'id'],
  WAITLISTED: ['leader', 'team', 'id'],
  PAYMENT_RECEIVED: ['leader', 'team', 'message'],
  MATCH_SCHEDULED: ['leader', 'team', 'message'],
  MATCH_RESCHEDULED: ['leader', 'team', 'message'],
  MATCH_REMINDER: ['leader', 'team', 'message'],
  ROOM_DETAILS: ['leader', 'team', 'message'],
  RESULTS_PUBLISHED: ['leader', 'team', 'message'],
  ANNOUNCEMENT: ['leader', 'team', 'message']
};

var WA_TEMPLATE_SUFFIX = {
  REGISTRATION_RECEIVED: 'registration_received',
  APPROVED: 'team_approved',
  REJECTED: 'team_rejected',
  WAITLISTED: 'team_waitlisted',
  PAYMENT_RECEIVED: 'payment_received',
  MATCH_SCHEDULED: 'match_scheduled',
  MATCH_RESCHEDULED: 'match_rescheduled',
  MATCH_REMINDER: 'match_reminder',
  ROOM_DETAILS: 'room_details',
  RESULTS_PUBLISHED: 'results_published',
  ANNOUNCEMENT: 'announcement'
};

var WA_TYPE_LABEL = {
  REGISTRATION_RECEIVED: 'Registration received',
  APPROVED: 'Team approved',
  REJECTED: 'Team rejected',
  WAITLISTED: 'Team waitlisted',
  PAYMENT_RECEIVED: 'Payment received',
  MATCH_SCHEDULED: 'Match scheduled',
  MATCH_RESCHEDULED: 'Match rescheduled',
  MATCH_REMINDER: 'Match reminder',
  ROOM_DETAILS: 'Room details',
  RESULTS_PUBLISHED: 'Results published',
  ANNOUNCEMENT: 'Announcement'
};

/* Fallback wording, used for text mode and stored as the audit body. */
function waText_(type, record, message) {
  var leader = leaderOf_(record);
  var name = leader.name || 'there';
  var team = record.teamName || 'your team';
  var id = record.id || '';
  var idLine = id ? ' Registration ID: ' + id + '.' : '';

  if (type === 'APPROVED') {
    return 'Hello ' + name + ', congratulations! Your team ' + team +
      ' has been approved for the QQGPT Free Fire Championship.' + idLine +
      ' Watch for match schedules and reporting instructions. ' +
      '- QQGPT Tournament Organizers';
  }
  if (type === 'REJECTED') {
    return 'Hello ' + name + ', the registration status of your team ' + team +
      ' for the QQGPT Free Fire Championship has been updated.' + idLine +
      ' Please contact the tournament organizers if you need clarification. ' +
      '- QQGPT Tournament Organizers';
  }
  if (type === 'WAITLISTED') {
    return 'Hello ' + name + ', your team ' + team +
      ' has been placed on the waiting list for the QQGPT Free Fire Championship.' + idLine +
      ' We will notify you if your registration status changes. ' +
      '- QQGPT Tournament Organizers';
  }
  if (type === 'ANNOUNCEMENT' || type === 'PAYMENT_RECEIVED' ||
      type === 'MATCH_SCHEDULED' || type === 'MATCH_RESCHEDULED' ||
      type === 'MATCH_REMINDER' || type === 'ROOM_DETAILS' ||
      type === 'RESULTS_PUBLISHED') {
    return 'Hello ' + name + ', QQGPT update for ' + team + ': ' + message + ' ' +
      '- QQGPT Tournament Organizers';
  }
  return 'Hello ' + name + ', your team ' + team +
    ' is registered for the QQGPT Free Fire Championship.' + idLine +
    ' We will message you once the organizers review it. ' +
    '- QQGPT Tournament Organizers';
}

/* ------------------------------ config ------------------------------ */

function waProp_(name, fallback) {
  var value = '';
  try {
    value = PropertiesService.getScriptProperties().getProperty(name) || '';
  } catch (ignored) {
    value = '';
  }
  value = String(value).trim();
  return value === '' ? (fallback === undefined ? '' : fallback) : value;
}

function waConfig_() {
  var token = waProp_(WA_PROP.TOKEN);
  var phoneId = waProp_(WA_PROP.PHONE_ID);
  var enabled = waProp_(WA_PROP.ENABLED).toLowerCase();
  var mode = waProp_(WA_PROP.MODE, 'template').toLowerCase();
  var on = enabled === 'yes' || enabled === 'true';

  return {
    token: token,
    phoneId: phoneId,
    version: waProp_(WA_PROP.API_VERSION, 'v21.0'),
    language: waProp_(WA_PROP.LANGUAGE, 'en'),
    prefix: waProp_(WA_PROP.TEMPLATE_PREFIX, 'qqsgp'),
    verifyToken: waProp_(WA_PROP.VERIFY_TOKEN),
    // Opt-in on/off switch, so the module can be installed before the account
    // is ready and switched on with one property.
    enabled: on,
    mode: mode === 'text' ? 'text' : 'template',
    sendReceipt: waProp_(WA_PROP.RECEIPT).toLowerCase() === 'yes',
    configured: token !== '' && phoneId !== '' && on
  };
}

function waTemplateName_(type) {
  var override = waProp_('whatsapp_tpl_' + type.toLowerCase());
  if (override) return override;
  var cfg = waConfig_();
  return cfg.prefix + '_' + (WA_TEMPLATE_SUFFIX[type] || 'message');
}

/* ------------------------------ helpers ----------------------------- */

function leaderOf_(record) {
  if (record && record.players && record.players.length) return record.players[0];
  return { name: '', whatsapp: '' };
}

/** Digits only, with the Indian country code added to a bare 10-digit number. */
function normalisePhone_(value) {
  var digits = String(value === null || value === undefined ? '' : value).replace(/\D/g, '');
  if (digits.length === 10) digits = '91' + digits;
  else if (digits.length === 11 && digits.charAt(0) === '0') digits = '91' + digits.slice(1);
  else if (digits.length === 12 && digits.indexOf('91') === 0) digits = digits;
  if (!/^[1-9]\d{7,14}$/.test(digits)) return '';
  return digits;
}

function shorter_(value, limit) {
  var text = cleanText_(value);
  var max = limit || 300;
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
}

function notifId_(a, b) {
  var digest = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256, String(a) + '|' + String(b)
  );
  return Utilities.base64EncodeWebSafe(digest).replace(/=+$/, '').slice(0, 22);
}

/* --------------------------- notification log --------------------------- */

function notifSheet_() {
  var spreadsheet = sheetId_()
    ? SpreadsheetApp.openById(sheetId_())
    : SpreadsheetApp.getActiveSpreadsheet();
  if (!spreadsheet) throw new Error('No spreadsheet found for the notification log.');

  var sheet = spreadsheet.getSheetByName(CONFIG.NOTIF_SHEET_NAME);
  if (!sheet) sheet = spreadsheet.insertSheet(CONFIG.NOTIF_SHEET_NAME);

  var width = NOTIF_HEADERS.length;
  if (sheet.getMaxColumns() < width) {
    sheet.insertColumnsAfter(sheet.getMaxColumns(), width - sheet.getMaxColumns());
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, width).setValues([NOTIF_HEADERS]);
    try { sheet.setFrozenRows(1); } catch (ignored) {}
  }

  return sheet;
}

function notifFromRow_(rowNumber, row) {
  var created = row[NOTIF_COL.CREATED - 1];
  var last = row[NOTIF_COL.LAST - 1];
  var updated = row[NOTIF_COL.UPDATED - 1];
  var tz = Session.getScriptTimeZone();

  function label(value) {
    if (!isDate_(value)) return cleanText_(value);
    return Utilities.formatDate(value, tz, 'dd MMM yyyy, hh:mm a');
  }

  var type = cleanText_(row[NOTIF_COL.TYPE - 1]);

  return {
    row: rowNumber,
    id: cleanText_(row[NOTIF_COL.ID - 1]),
    created: isDate_(created) ? created.toISOString() : '',
    createdLabel: label(created),
    registrationId: cleanText_(row[NOTIF_COL.REGISTRATION - 1]),
    teamName: cleanText_(row[NOTIF_COL.TEAM - 1]),
    recipient: cleanText_(row[NOTIF_COL.RECIPIENT - 1]),
    type: type,
    typeLabel: WA_TYPE_LABEL[type] || type,
    template: cleanText_(row[NOTIF_COL.TEMPLATE - 1]),
    relatedStatus: cleanText_(row[NOTIF_COL.RELATED - 1]),
    body: cleanText_(row[NOTIF_COL.BODY - 1]),
    providerMessageId: cleanText_(row[NOTIF_COL.PROVIDER - 1]),
    state: cleanText_(row[NOTIF_COL.STATE - 1]).toUpperCase() || 'QUEUED',
    attempts: Number(row[NOTIF_COL.ATTEMPTS - 1] || 0),
    // Raw ISO copy for calculations; the label is for humans.
    lastAttempt: isDate_(last) ? last.toISOString() : '',
    lastAttemptLabel: label(last),
    error: cleanText_(row[NOTIF_COL.ERROR - 1]),
    updatedLabel: label(updated)
  };
}

function readNotifications_(sheet) {
  var rows = sheet.getLastRow() - 1;
  if (rows <= 0) return [];
  var values = sheet.getRange(2, 1, rows, NOTIF_HEADERS.length).getValues();
  var list = [];
  for (var i = 0; i < values.length; i++) list.push(notifFromRow_(i + 2, values[i]));
  return list;
}

function findNotificationById_(id) {
  if (!id) return null;
  var list = readNotifications_(notifSheet_());
  for (var i = 0; i < list.length; i++) if (list[i].id === id) return list[i];
  return null;
}

function appendNotification_(n) {
  var sheet = notifSheet_();
  var row = sheet.getLastRow() + 1;

  sheet.getRange(row, NOTIF_COL.CREATED).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  sheet.getRange(row, NOTIF_COL.LAST).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  sheet.getRange(row, NOTIF_COL.UPDATED).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');

  sheet.getRange(row, 1, 1, NOTIF_HEADERS.length).setValues([[
    n.id, n.created, n.registrationId, n.teamName, n.recipient,
    n.type, n.template, n.relatedStatus, n.body, n.providerMessageId,
    n.state, n.attempts || 0, n.lastAttempt || '', n.error || '', n.updated || n.created
  ]]);

  return row;
}

function updateNotification_(rowNumber, patch) {
  var sheet = notifSheet_();
  var fields = [
    [NOTIF_COL.PROVIDER, 'providerMessageId'],
    [NOTIF_COL.STATE, 'state'],
    [NOTIF_COL.ATTEMPTS, 'attempts'],
    [NOTIF_COL.LAST, 'lastAttempt'],
    [NOTIF_COL.ERROR, 'error'],
    [NOTIF_COL.BODY, 'body'],
    [NOTIF_COL.UPDATED, 'updated']
  ];

  for (var i = 0; i < fields.length; i++) {
    var key = fields[i][1];
    if (!Object.prototype.hasOwnProperty.call(patch, key)) continue;
    sheet.getRange(rowNumber, fields[i][0]).setValue(patch[key]);
  }
}

/* ------------------------------- delivery ------------------------------ */

/**
 * Submits one message. Returns { state, providerMessageId, error }.
 *
 *   SENT      -> the provider accepted the request (an id came back)
 *   FAILED    -> the provider rejected it, or a 4xx/5xx answered
 *   UNCERTAIN -> the connection failed; the request may or may not have
 *                arrived. Never retried automatically.
 */
function deliverWhatsApp_(cfg, recipient, type, templateName, vars, body) {
  if (!cfg.configured) {
    return { state: 'SKIPPED', error: 'WhatsApp is not configured on the server.' };
  }

  var url = 'https://graph.facebook.com/' + cfg.version + '/' + cfg.phoneId + '/messages';
  var payload;

  if (cfg.mode === 'text') {
    // Development/testing only. Meta allows free-form text inside an open
    // 24-hour customer service window; business-initiated messages need an
    // approved template. WHATSAPP.md explains when this is acceptable.
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipient,
      type: 'text',
      text: { preview_url: false, body: body }
    };
  } else {
    payload = {
      messaging_product: 'whatsapp',
      recipient_type: 'individual',
      to: recipient,
      type: 'template',
      template: {
        name: templateName,
        language: { code: cfg.language },
        components: [{ type: 'body', parameters: (vars || []).map(function (v) {
          return { type: 'text', text: String(v) };
        }) }]
      }
    };
  }

  var response;
  try {
    response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { Authorization: 'Bearer ' + cfg.token },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
  } catch (error) {
    return {
      state: 'UNCERTAIN',
      error: shorter_('No response from the provider: ' + messageOf_(error))
    };
  }

  var code = response.getResponseCode();
  var text = response.getContentText() || '';
  var parsed = null;
  try { parsed = JSON.parse(text); } catch (ignored) { parsed = null; }

  if (code >= 200 && code < 300 && parsed && parsed.messages && parsed.messages[0] && parsed.messages[0].id) {
    return { state: 'SENT', providerMessageId: String(parsed.messages[0].id), error: '' };
  }

  var detail = 'HTTP ' + code;
  if (parsed && parsed.error) {
    detail = cleanText_(parsed.error.message || '') || detail;
    if (parsed.error.code) detail += ' (code ' + parsed.error.code + ')';
  }

  return { state: 'FAILED', error: shorter_(detail) };
}

/**
 * Creates the notification row for one team and one type, then sends it.
 * Deterministic ids mean a double click, a retry or a repeated webhook can
 * never produce a second message for the same event.
 */
function createAndSendNotification_(record, type, message, announcementId) {
  var cfg = waConfig_();

  // Not configured at all: record nothing, so the log does not fill up with
  // rows that were never eligible to send.
  if (!cfg.configured) {
    return { attempted: false, state: 'DISABLED', reason: 'WhatsApp is not configured on the server.' };
  }

  var leader = leaderOf_(record);
  var recipient = normalisePhone_(leader.whatsapp);
  var base = announcementId || (record.id + '|' + type + '|' + record.status);
  var id = notifId_(base, type === 'ANNOUNCEMENT' ? record.id : recipient);

  var existing = findNotificationById_(id);
  if (existing) {
    return {
      attempted: false, id: existing.id, state: existing.state,
      duplicate: true, providerMessageId: existing.providerMessageId, error: existing.error
    };
  }

  var templateName = waTemplateName_(type);
  var body = waText_(type, record, message || '');

  var row = {
    id: id,
    created: new Date(),
    registrationId: record.id || '',
    teamName: record.teamName || '',
    recipient: recipient,
    type: type,
    template: cfg.mode === 'text' ? 'text' : templateName,
    relatedStatus: type === 'ANNOUNCEMENT' ? '' : record.status,
    body: body,
    providerMessageId: '',
    state: 'QUEUED',
    attempts: 0,
    lastAttempt: '',
    error: '',
    updated: new Date()
  };

  if (!record.whatsappConsent) {
    row.state = 'SKIPPED';
    row.error = 'No WhatsApp consent recorded for this team.';
    appendNotification_(row);
    return { attempted: false, id: id, state: 'SKIPPED', reason: row.error };
  }

  if (!recipient) {
    row.state = 'SKIPPED';
    row.error = 'No valid WhatsApp number on the registration.';
    appendNotification_(row);
    return { attempted: false, id: id, state: 'SKIPPED', reason: row.error };
  }

  var notificationRow = appendNotification_(row);

  var vars = WA_VARS[type] ? WA_VARS[type].map(function (key) {
    if (key === 'leader') return leader.name || 'there';
    if (key === 'team') return record.teamName || 'your team';
    if (key === 'id') return record.id || '';
    return message || '';
  }) : [];

  var result = deliverWhatsApp_(cfg, recipient, type, templateName, vars, body);

  updateNotification_(notificationRow, {
    state: result.state,
    providerMessageId: result.providerMessageId || '',
    attempts: 1,
    lastAttempt: new Date(),
    error: result.error || '',
    updated: new Date()
  });

  return {
    attempted: true,
    id: id,
    row: notificationRow,
    state: result.state,
    providerMessageId: result.providerMessageId || '',
    error: result.error || '',
    body: body
  };
}

/** Called only after the status change has been written to the sheet. */
function queueStatusNotification_(record, status) {
  var type = STATUS_NOTIFICATION[status];
  if (!type) return { attempted: false, state: 'NONE' };
  try {
    return createAndSendNotification_(record, type, '', '');
  } catch (error) {
    // A broken notification must never turn a saved status change into an
    // error the organiser sees as "nothing happened".
    console.error('Notification failed: ' + messageOf_(error));
    return { attempted: false, state: 'ERROR', reason: messageOf_(error) };
  }
}

/** Optional "we received your entry" receipt. Off unless switched on. */
function maybeSendReceipt_(sheet, rowNumber) {
  var cfg = waConfig_();
  if (!cfg.configured || !cfg.sendReceipt) return null;

  try {
    var values = sheet.getRange(rowNumber, 1, 1, HEADERS.length).getValues()[0];
    var record = recordFromRow_(rowNumber, values);
    return createAndSendNotification_(record, 'REGISTRATION_RECEIVED', '', '');
  } catch (error) {
    console.error('Receipt failed: ' + messageOf_(error));
    return null;
  }
}

/* --------------------------- webhook receipts --------------------------- */

/**
 * Meta's verification handshake. Answers the raw challenge, so it cannot use
 * the JSON helper.
 */
function whatsappWebhookVerify_(e) {
  var params = (e && e.parameter) || {};
  var challenge = cleanText_(params['hub.challenge']);
  var token = String(params['hub.verify_token'] || '');
  var expected = waConfig_().verifyToken;

  var text = ContentService.createTextOutput();
  if (!expected || !constantTimeEquals_(token, expected)) {
    text.setContent('forbidden');
    return text;
  }
  text.setContent(challenge);
  return text;
}

/**
 * Delivery receipts. Apps Script does not expose request headers, so the
 * X-Hub-Signature-256 header Meta sends cannot be checked here. The endpoint is
 * instead protected by a long random token in the URL (`k`), which Meta echoes
 * back on every call, and it can only move a notification's delivery state.
 */
function whatsappWebhookEvent_(e) {
  var cfg = waConfig_();
  var params = (e && e.parameter) || {};
  var secret = cfg.verifyToken;

  if (!secret || !constantTimeEquals_(String(params.k || ''), secret)) {
    return jsonResponse_({ ok: false, error: 'Not authorised.' });
  }

  var raw = (e && e.postData && e.postData.contents) || '';
  if (!raw) return jsonResponse_({ ok: true, ignored: true });

  var payload;
  try {
    payload = JSON.parse(raw);
  } catch (ignored) {
    return jsonResponse_({ ok: false, error: 'Unreadable payload.' });
  }

  var updated = 0;
  try {
    var entries = payload.entry || [];
    for (var i = 0; i < entries.length; i++) {
      var changes = entries[i].changes || [];
      for (var c = 0; c < changes.length; c++) {
        var value = changes[c].value || {};
        var statuses = value.statuses || [];
        for (var s = 0; s < statuses.length; s++) {
          if (applyDeliveryStatus_(statuses[s])) updated++;
        }
      }
    }
  } catch (error) {
    console.error('Webhook parse failed: ' + messageOf_(error));
    return jsonResponse_({ ok: false });
  }

  return jsonResponse_({ ok: true, updated: updated });
}

function applyDeliveryStatus_(status) {
  var wamid = cleanText_(status && status.id);
  var state = cleanText_(status && status.status).toLowerCase();
  if (!wamid || !state) return false;

  var mapped = { sent: 'SENT', delivered: 'DELIVERED', read: 'READ', failed: 'FAILED' }[state];
  if (!mapped) return false;

  var sheet = notifSheet_();
  var list = readNotifications_(sheet);
  var target = null;
  for (var i = 0; i < list.length; i++) {
    if (list[i].providerMessageId === wamid) { target = list[i]; break; }
  }
  if (!target) return false;

  // Never walk a message backwards (a late 'delivered' must not undo 'read').
  if (STATE_RANK[target.state] && STATE_RANK[mapped] && STATE_RANK[mapped] < STATE_RANK[target.state]) {
    return false;
  }

  var error = '';
  if (mapped === 'FAILED' && status.errors && status.errors.length) {
    var first = status.errors[0] || {};
    error = shorter_((first.title || 'Delivery failed') + (first.detail ? ': ' + first.detail : ''));
  }

  updateNotification_(target.row, {
    state: mapped,
    error: error || target.error,
    updated: new Date()
  });
  return true;
}

/* ------------------------------ admin API ------------------------------ */

function adminNotifConfig_() {
  var cfg = waConfig_();
  var templates = {};
  for (var type in WA_VARS) {
    if (Object.prototype.hasOwnProperty.call(WA_VARS, type)) templates[type] = waTemplateName_(type);
  }

  return {
    ok: true,
    configured: cfg.configured,
    enabled: cfg.enabled,
    mode: cfg.mode,
    apiVersion: cfg.version,
    language: cfg.language,
    receiptEnabled: cfg.sendReceipt,
    webhookReady: cfg.verifyToken !== '',
    templates: templates,
    maxAttempts: CONFIG.WHATSAPP_MAX_ATTEMPTS,
    retryBackoffSeconds: CONFIG.WHATSAPP_RETRY_BACKOFF_SECONDS
  };
}

function adminNotifList_(payload) {
  var sheet = notifSheet_();
  var all = readNotifications_(sheet);
  var state = cleanText_(payload.state).toUpperCase();
  var type = cleanText_(payload.type).toUpperCase();
  var query = cleanText_(payload.q).toLowerCase();

  var filtered = all.filter(function (n) {
    if (state && state !== 'ALL' && n.state !== state) return false;
    if (type && type !== 'ALL' && n.type !== type) return false;
    if (!query) return true;
    return n.teamName.toLowerCase().indexOf(query) !== -1 ||
      n.recipient.indexOf(query) !== -1 ||
      n.registrationId.toLowerCase().indexOf(query) !== -1 ||
      n.body.toLowerCase().indexOf(query) !== -1;
  });

  filtered.sort(function (a, b) {
    if (!a.created || !b.created) return b.row - a.row;
    return a.created < b.created ? 1 : (a.created > b.created ? -1 : b.row - a.row);
  });

  var counts = { total: all.length, SENT: 0, DELIVERED: 0, READ: 0, FAILED: 0, UNCERTAIN: 0, SKIPPED: 0, QUEUED: 0 };
  for (var i = 0; i < all.length; i++) {
    counts[all[i].state] = (counts[all[i].state] || 0) + 1;
  }

  var pageSize = Math.min(Math.max(Number(payload.pageSize) || CONFIG.ADMIN_PAGE_SIZE, 1), 100);
  var page = Math.max(Number(payload.page) || 1, 1);
  var start = (page - 1) * pageSize;

  return {
    ok: true,
    notifications: filtered.slice(start, start + pageSize),
    total: filtered.length,
    page: page,
    pageSize: pageSize,
    counts: counts,
    config: adminNotifConfig_()
  };
}

function adminNotifRetry_(payload) {
  var id = cleanText_(payload.id);
  if (!/^[A-Za-z0-9_-]{10,44}$/.test(id)) {
    return { ok: false, code: 'ID', error: 'Unknown notification.' };
  }

  var notification = findNotificationById_(id);
  if (!notification) return { ok: false, code: 'ID', error: 'Unknown notification.' };

  if (notification.state === 'SENT' || notification.state === 'DELIVERED' || notification.state === 'READ') {
    return { ok: false, code: 'ALREADY_SENT', error: 'This message was already accepted by the provider. It was not sent again.' };
  }
  if (notification.state === 'SKIPPED') {
    return { ok: false, code: 'SKIPPED', error: notification.error || 'This notification was skipped and cannot be retried.' };
  }
  if (notification.state === 'UNCERTAIN' && payload.force !== true) {
    return {
      ok: false,
      code: 'UNCERTAIN',
      error: 'The earlier attempt may already have reached the team. Confirm a resend to avoid a duplicate message.'
    };
  }
  if (notification.attempts >= CONFIG.WHATSAPP_MAX_ATTEMPTS) {
    return { ok: false, code: 'LIMIT', error: 'Retry limit reached for this notification.' };
  }

  var last = notification.lastAttempt ? new Date(notification.lastAttempt) : null;
  if (last && !isNaN(last.getTime()) && (Date.now() - last.getTime()) < CONFIG.WHATSAPP_RETRY_BACKOFF_SECONDS * 1000 && payload.force !== true) {
    return { ok: false, code: 'BACKOFF', error: 'Too soon after the last attempt. Wait a moment and try again.' };
  }

  var record = null;
  var records = readRecords_(adminSheet_());
  for (var i = 0; i < records.length; i++) {
    if (records[i].id === notification.registrationId) { record = records[i]; break; }
  }
  if (!record) {
    return { ok: false, code: 'ID', error: 'The registration behind this notification no longer exists.' };
  }

  var cfg = waConfig_();
  if (!cfg.configured) {
    return { ok: false, code: 'CONFIG', error: 'WhatsApp is not configured on the server yet.' };
  }

  var vars = (WA_VARS[notification.type] || []).map(function (key) {
    if (key === 'leader') return leaderOf_(record).name || 'there';
    if (key === 'team') return record.teamName || 'your team';
    if (key === 'id') return record.id || '';
    return '';
  });

  var result = deliverWhatsApp_(cfg, notification.recipient, notification.type, notification.template, vars, notification.body);

  updateNotification_(notification.row, {
    state: result.state,
    providerMessageId: result.providerMessageId || notification.providerMessageId,
    attempts: notification.attempts + 1,
    lastAttempt: new Date(),
    error: result.error || '',
    updated: new Date()
  });

  return {
    ok: true,
    notification: notifFromRow_(notification.row, [
      notification.id, notification.created, notification.registrationId, notification.teamName,
      notification.recipient, notification.type, notification.template, notification.relatedStatus,
      notification.body, result.providerMessageId || notification.providerMessageId,
      result.state, notification.attempts + 1, new Date(), result.error || '', new Date()
    ])
  };
}

/* --------------------------- announcements --------------------------- */

function audienceRecords_(records, audience, ids) {
  var wanted = {};
  if (audience === 'SELECTED') {
    for (var i = 0; i < ids.length; i++) wanted[ids[i]] = true;
  }

  return records.filter(function (record) {
    if (record.status === 'REJECTED') return false; // never announce to rejected teams
    if (audience === 'SELECTED') return wanted[record.id] === true;
    if (audience === 'APPROVED') return record.status === 'APPROVED';
    if (audience === 'WAITLISTED') return record.status === 'WAITLISTED';
    if (audience === 'PENDING') return record.status === 'PENDING';
    return true; // ALL = everyone not rejected
  });
}

function selectedIds_(raw) {
  if (!raw || Object.prototype.toString.call(raw) !== '[object Array]') return [];
  var out = [];
  for (var i = 0; i < raw.length && i < 500; i++) {
    var id = cleanText_(raw[i]);
    if (/^[A-Za-z0-9_-]{10,44}$/.test(id)) out.push(id);
  }
  return out;
}

function announceToken_(audience, message, recipients) {
  var ids = recipients.map(function (r) { return r.id; }).sort().join(',');
  return notifId_('announce', audience + '|' + message + '|' + ids);
}

function adminAnnouncePreview_(payload) {
  var message = cleanText_(payload.message);
  if (!message) return { ok: false, code: 'MESSAGE', error: 'Write the announcement first.' };
  if (message.length > CONFIG.WHATSAPP_ANNOUNCE_MAX) {
    return { ok: false, code: 'MESSAGE', error: 'Announcement must be ' + CONFIG.WHATSAPP_ANNOUNCE_MAX + ' characters or fewer.' };
  }
  if (hasMarkup_(message)) {
    return { ok: false, code: 'MESSAGE', error: 'Announcement contains characters that are not allowed.' };
  }

  var audience = cleanText_(payload.audience).toUpperCase() || 'APPROVED';
  if (['ALL', 'APPROVED', 'WAITLISTED', 'PENDING', 'SELECTED'].indexOf(audience) === -1) {
    return { ok: false, code: 'AUDIENCE', error: 'Unknown audience.' };
  }

  var ids = selectedIds_(payload.ids);
  if (audience === 'SELECTED' && ids.length === 0) {
    return { ok: false, code: 'AUDIENCE', error: 'Select at least one team.' };
  }

  var chosen = audienceRecords_(readRecords_(adminSheet_()), audience, ids);
  var eligible = [];
  var blocked = { noConsent: 0, noNumber: 0 };

  for (var i = 0; i < chosen.length; i++) {
    if (!chosen[i].whatsappConsent) { blocked.noConsent++; continue; }
    if (!normalisePhone_(leaderOf_(chosen[i]).whatsapp)) { blocked.noNumber++; continue; }
    eligible.push(chosen[i]);
  }

  var token = announceToken_(audience, message, eligible);

  // Deterministic inside the window, so the same announcement composed twice
  // reuses the same notification ids and the provider is only called once.
  var bucket = Math.floor(Date.now() / (CONFIG.WHATSAPP_ANNOUNCE_WINDOW_MINUTES * 60000));
  var envelope = {
    announcementId: notifId_('announcement', audience + '|' + message + '|' +
      eligible.map(function (r) { return r.id; }).sort().join(',') + '|' + bucket),
    audience: audience,
    message: message,
    recipients: eligible.map(function (r) { return r.id; }),
    createdAt: new Date().toISOString()
  };

  try {
    CacheService.getScriptCache().put('ann_' + token, JSON.stringify(envelope), 900);
  } catch (ignored) {}

  var cfg = waConfig_();

  return {
    ok: true,
    token: token,
    audience: audience,
    count: eligible.length,
    blocked: blocked,
    configured: cfg.configured,
    mode: cfg.mode,
    expirySeconds: 900,
    samples: eligible.slice(0, 6).map(function (r) {
      return { team: r.teamName, leader: leaderOf_(r).name, status: r.status };
    })
  };
}

function adminAnnounceSend_(payload) {
  var token = cleanText_(payload.token);
  if (!/^[A-Za-z0-9_-]{10,44}$/.test(token)) {
    return { ok: false, code: 'TOKEN', error: 'Prepare the announcement again.' };
  }

  var cfg = waConfig_();
  if (!cfg.configured) {
    return { ok: false, code: 'CONFIG', error: 'WhatsApp is not configured on the server yet, so nothing was sent.' };
  }

  var cache = CacheService.getScriptCache();
  var raw = null;
  try { raw = cache.get('ann_' + token); } catch (ignored) { raw = null; }

  if (!raw) {
    return { ok: false, code: 'EXPIRED', error: 'This preview has expired. Prepare the recipients again before sending.' };
  }

  var envelope;
  try { envelope = JSON.parse(raw); } catch (ignored) {
    return { ok: false, code: 'EXPIRED', error: 'This preview has expired. Prepare the recipients again before sending.' };
  }

  // Throttle bulk sends: a stuck button cannot spam the provider.
  var minute = 'wa_rl_' + Math.floor(Date.now() / 60000);
  var used = Number(cache.get(minute) || 0);
  if (used >= CONFIG.WHATSAPP_PER_MINUTE_LIMIT) {
    return { ok: false, code: 'RATE', error: 'Sending limit reached for this minute. Try again shortly.' };
  }

  var records = readRecords_(adminSheet_());
  var byId = {};
  for (var i = 0; i < records.length; i++) byId[records[i].id] = records[i];

  var counts = { sent: 0, failed: 0, skipped: 0, duplicate: 0 };
  var first = [];

  for (var n = 0; n < envelope.recipients.length; n++) {
    if (used >= CONFIG.WHATSAPP_PER_MINUTE_LIMIT) break;
    var record = byId[envelope.recipients[n]];
    if (!record) { counts.skipped++; continue; }

    var result;
    try {
      result = createAndSendNotification_(record, 'ANNOUNCEMENT', envelope.message, envelope.announcementId);
    } catch (error) {
      result = { attempted: false, state: 'FAILED', reason: messageOf_(error) };
    }

    // A duplicate is reported as a duplicate, never as a fresh send, even
    // though the stored row already carries a SENT state.
    if (result.duplicate) counts.duplicate++;
    else if (result.state === 'SENT') counts.sent++;
    else if (result.state === 'SKIPPED') counts.skipped++;
    else counts.failed++;

    used++;
    try { cache.put(minute, String(used), 60); } catch (ignored) {}

    if (first.length < 8) {
      first.push({
        team: record.teamName,
        state: result.state,
        duplicate: result.duplicate === true,
        error: result.error || result.reason || ''
      });
    }
  }

  return {
    ok: true,
    announcementId: envelope.announcementId,
    total: envelope.recipients.length,
    sent: counts.sent,
    failed: counts.failed,
    skipped: counts.skipped,
    duplicate: counts.duplicate,
    results: first
  };
}

/* --------------------------- setup helpers --------------------------- */

/**
 * Run once from the Apps Script editor to print what is missing. It never
 * prints a token, key or number: only whether each value is set.
 */
function whatsappStatus() {
  var cfg = waConfig_();
  var lines = [
    'WhatsApp configuration',
    '  token set:            ' + (cfg.token !== ''),
    '  phone number id set:  ' + (cfg.phoneId !== ''),
    '  enabled:              ' + cfg.enabled,
    '  mode:                 ' + cfg.mode,
    '  api version:          ' + cfg.version,
    '  template language:    ' + cfg.language,
    '  webhook token set:    ' + (cfg.verifyToken !== ''),
    '  receipt on register:  ' + cfg.sendReceipt
  ];
  console.log(lines.join('\n'));
  return cfg.configured;
}

/**
 * Sends one real test message to the number in `whatsapp_test_number`
 * (10 digits, or with the country code). Use this before switching the
 * module on for the whole event.
 */
function sendTestWhatsApp() {
  var number = normalisePhone_(waProp_(WA_PROP.TEST_NUMBER));
  if (!number) {
    console.log('Set the whatsapp_test_number Script Property first (10 digits).');
    return false;
  }

  var cfg = waConfig_();
  if (!cfg.configured) {
    console.log('WhatsApp is not configured yet. See WHATSAPP.md.');
    return false;
  }

  var body = 'QQGPT test message: WhatsApp notifications are connected. ' +
    'If you can read this, the credentials work.';

  var result = deliverWhatsApp_(cfg, number, 'TEST', waTemplateName_('REGISTRATION_RECEIVED'),
    ['Test team leader', 'Test Team', 'TEST-ID'], body);

  console.log('Result: ' + result.state +
    (result.providerMessageId ? ' (' + result.providerMessageId + ')' : '') +
    (result.error ? ' - ' + result.error : ''));

  return result.state === 'SENT';
}

/* ==================================================================
   TOURNAMENT OPERATIONS
   ------------------------------------------------------------------
   Exactly six matches (M1-M6), team assignments, room release, placement
   and kill scoring, approval, publication, public schedule and leaderboard.

   Storage is deliberately three plain tabs:
     Matches     one row for each of M1-M6, edited in place.
     MatchTeams  one row per team per match; withdrawn, never deleted.
     Results     one row per team per match; republishing replaces the
                 published timestamp, but the result history stays in place.

   The public endpoints never return a room password before its release time
   and never return a result that has not been published. Both rules live in
   the server, not in the browser.
   ================================================================== */

var MATCH_HEADERS = [
  'Match ID', 'Match No', 'Map', 'Scheduled At', 'Status',
  'Room ID', 'Room Password', 'Room Release At', 'Notes',
  'Updated At', 'Updated By', 'Published At', 'Stage', 'Room'
];

var MATCH_COL = {
  ID: 1, NO: 2, MAP: 3, SCHEDULED: 4, STATUS: 5,
  ROOM_ID: 6, ROOM_PASSWORD: 7, RELEASE: 8, NOTES: 9,
  UPDATED: 10, UPDATED_BY: 11, PUBLISHED: 12, STAGE: 13, ROOM: 14
};

var MATCH_STAGES = ['QUALIFIER', 'KNOCKOUT 1', 'KNOCKOUT 2', 'GRAND FINAL'];
var MATCH_ROOM_SIZE = 12;

var MATCH_TEAM_HEADERS = [
  'Match ID', 'Team ID', 'Team Name', 'Slot', 'Assigned At',
  'Assigned By', 'State', 'Room'
];

var MATCH_TEAM_COL = {
  MATCH: 1, TEAM_ID: 2, TEAM_NAME: 3, SLOT: 4,
  ASSIGNED: 5, ASSIGNED_BY: 6, STATE: 7, ROOM: 8
};

var RESULT_HEADERS = [
  'Match ID', 'Team ID', 'Team Name', 'Placement', 'Kills',
  'Placement Points', 'Kill Points', 'Total Points', 'Status', 'Notes',
  'Updated At', 'Updated By', 'Published At', 'Room'
];

var RESULT_COL = {
  MATCH: 1, TEAM_ID: 2, TEAM_NAME: 3, PLACEMENT: 4, KILLS: 5,
  PLACEMENT_POINTS: 6, KILL_POINTS: 7, TOTAL: 8, STATUS: 9, NOTES: 10,
  UPDATED: 11, UPDATED_BY: 12, PUBLISHED: 13, ROOM: 14
};

/* One row per match and room. Room A's credentials are mirrored onto the
   Matches tab in the legacy columns so older readers keep working. The last
   four columns are room-scoped match details: one room's map, start time and
   status can differ from the other room's. A blank value means "inherit the
   Matches row", which is exactly how every row written before they existed
   behaves. */
var ROOM_HEADERS = [
  'Match ID', 'Room', 'Room ID', 'Room Password', 'Release At',
  'Notes', 'Updated At', 'Updated By',
  'Map', 'Scheduled At', 'Status', 'Published At'
];

var ROOM_COL = {
  MATCH: 1, ROOM: 2, ROOM_ID: 3, ROOM_PASSWORD: 4, RELEASE: 5,
  NOTES: 6, UPDATED: 7, UPDATED_BY: 8,
  MAP: 9, SCHEDULED: 10, STATUS: 11, PUBLISHED: 12
};

/* The referee photo for one room's result submission. The file lives in Drive;
   this tab keeps only the reference, never the image bytes. */
var EVIDENCE_HEADERS = [
  'Match ID', 'Room', 'File ID', 'File URL', 'File Name', 'Mime Type',
  'Size', 'Uploaded At', 'Uploaded By', 'Stage'
];

var EVIDENCE_COL = {
  MATCH: 1, ROOM: 2, FILE_ID: 3, URL: 4, NAME: 5, MIME: 6,
  SIZE: 7, UPLOADED: 8, UPLOADED_BY: 9, STAGE: 10
};

var MATCH_STATUSES = ['DRAFT', 'SCHEDULED', 'LIVE', 'COMPLETED', 'CANCELLED'];
/* APPROVED is shown as "Submitted" and VERIFIED as "Verified". The stored
   values stay as they are so rows written by older deployments still read. */
var RESULT_STATUSES = ['DRAFT', 'APPROVED', 'VERIFIED', 'PUBLISHED'];
var MATCH_TEAM_STATES = ['ACTIVE', 'WITHDRAWN'];

var MATCH_IDS_PROPERTY = 'match_ids';

/**
 * Every match number the tournament can ever have, and the only place it is
 * defined: CONFIG.MATCH_IDS (M1-M6). Nothing appends to this list at runtime,
 * so an accidental M7 cannot appear. `match_ids` in Script Properties used to
 * hold extra ids from the old "Add room" button; it is ignored from now on.
 */
function tournamentMatchIds_() {
  var base = CONFIG.MATCH_IDS || ['M1', 'M2', 'M3', 'M4', 'M5', 'M6'];
  var ids = [];
  var seen = {};
  for (var i = 0; i < base.length && i < 6; i++) {
    var id = cleanText_(base[i]).toUpperCase();
    if (!/^M[1-6]$/.test(id) || seen[id]) continue;
    seen[id] = true;
    ids.push(id);
  }
  ids.sort(function (a, b) { return (Number(a.slice(1)) || 0) - (Number(b.slice(1)) || 0); });
  return ids.length ? ids : ['M1'];
}

/** How many matches are actually played this stage: 1 to 6, default 6. */
function configuredMatchCount_() {
  var raw = Number(readSettings_()['match_count']);
  if (isFinite(raw) && raw >= 1 && raw <= 6) return Math.round(raw);
  var fallback = Number(CONFIG.DEFAULT_MATCH_COUNT);
  return isFinite(fallback) && fallback >= 1 && fallback <= 6 ? Math.round(fallback) : 6;
}

/** Per-stage overrides, e.g. {"KNOCKOUT 1": 2, "GRAND FINAL": 1}. */
function stageMatchCounts_() {
  var out = {};
  try {
    var raw = readSettings_()['stage_match_counts'];
    if (!raw) return out;
    var parsed = JSON.parse(raw);
    for (var key in parsed) {
      if (!Object.prototype.hasOwnProperty.call(parsed, key)) continue;
      var stage = normaliseMatchStage_(key);
      var count = Number(parsed[key]);
      if (isFinite(count) && count >= 1 && count <= 6) out[stage] = Math.round(count);
    }
  } catch (ignored) {}
  return out;
}

function matchCountForStage_(stage) {
  var counts = stageMatchCounts_();
  var key = normaliseMatchStage_(stage);
  return counts[key] ? counts[key] : configuredMatchCount_();
}

/** Every room letter the tournament can ever use: A..MAX_ROOMS. */
function allRoomCodes_() {
  var max = Number(CONFIG.MAX_ROOMS) || 8;
  if (max < 1) max = 1;
  if (max > 26) max = 26;
  var out = [];
  for (var i = 0; i < max; i++) out.push(String.fromCharCode(65 + i));
  return out;
}

/** Approved teams are the only teams that can hold a seat. */
function approvedTeamCount_() {
  var sheet = adminSheet_();
  ensureHeaders_(sheet);
  var rows = countTeams_(sheet);
  if (rows === 0) return 0;
  var values = sheet.getRange(2, COL.STATUS, rows, 1).getValues();
  var out = 0;
  for (var i = 0; i < values.length; i++) {
    if (normaliseStatus_(values[i][0]) === 'APPROVED') out++;
  }
  return out;
}

/**
 * Room letters that already hold something: an active seat, a credential, a
 * room-scoped match detail or a result. Read straight from the tabs, never
 * through the readers, so seeding rooms cannot recurse into itself.
 */
function roomsInUseRaw_() {
  var out = {};
  var book = openBook_();
  if (!book) return out;

  var seats = book.getSheetByName(CONFIG.MATCH_TEAM_SHEET_NAME);
  if (seats && seats.getLastRow() > 1) {
    var seatRows = seats.getLastRow() - 1;
    var seatCols = Math.max(seats.getLastColumn(), MATCH_TEAM_COL.ROOM);
    var seatValues = seats.getRange(2, 1, seatRows, seatCols).getValues();
    for (var i = 0; i < seatValues.length; i++) {
      var state = cleanText_(seatValues[i][MATCH_TEAM_COL.STATE - 1]).toUpperCase();
      var seatCode = cleanText_(seatValues[i][MATCH_TEAM_COL.ROOM - 1]).toUpperCase().slice(0, 1);
      if (state === 'ACTIVE' && seatCode) out[seatCode] = true;
    }
  }

  var rooms = book.getSheetByName(CONFIG.ROOM_SHEET_NAME);
  if (rooms && rooms.getLastRow() > 1) {
    var roomRows = rooms.getLastRow() - 1;
    var roomCols = rooms.getLastColumn();
    var roomValues = rooms.getRange(2, 1, roomRows, roomCols).getValues();
    for (var r = 0; r < roomValues.length; r++) {
      var roomCode = cleanText_(roomValues[r][ROOM_COL.ROOM - 1]).toUpperCase().slice(0, 1);
      if (!roomCode) continue;
      /* A seeded row with nothing in it is not a reason to keep a room. */
      for (var c = ROOM_COL.ROOM_ID; c <= roomCols; c++) {
        if (c === ROOM_COL.UPDATED || c === ROOM_COL.UPDATED_BY) continue;
        if (cleanText_(roomValues[r][c - 1])) { out[roomCode] = true; break; }
      }
    }
  }

  var results = book.getSheetByName(CONFIG.RESULT_SHEET_NAME);
  if (results && results.getLastRow() > 1) {
    var resultCols = Math.max(results.getLastColumn(), RESULT_COL.ROOM);
    var resultValues = results.getRange(2, 1, results.getLastRow() - 1, resultCols).getValues();
    for (var d = 0; d < resultValues.length; d++) {
      var resultCode = cleanText_(resultValues[d][RESULT_COL.ROOM - 1]).toUpperCase().slice(0, 1);
      if (resultCode) out[resultCode] = true;
    }
  }
  return out;
}

/**
 * The rooms this tournament actually needs right now: one room per 12 approved
 * teams (at least one), plus any room that already holds data, so withdrawing
 * a team can never hide a room that still has history in it.
 */
/** How many rooms a field of `teamCount` approved teams needs (12 per room). */
function roomsNeededFor_(teamCount) {
  var count = Number(teamCount) || 0;
  var needed = Math.ceil(Math.max(count, 1) / MATCH_ROOM_SIZE);
  return Math.max(1, Math.min(allRoomCodes_().length, needed));
}

function matchRoomCodes_() {
  var codes = allRoomCodes_();
  var needed = roomsNeededFor_(approvedTeamCount_());
  var used = roomsInUseRaw_();
  var out = [];
  for (var i = 0; i < codes.length; i++) {
    if (i < needed || used[codes[i]]) out.push(codes[i]);
  }
  return out.length ? out : [codes[0]];
}

function normaliseRoomCode_(value) {
  var code = cleanText_(value).toUpperCase().replace(/^ROOM\s+/, '').slice(0, 1);
  return allRoomCodes_().indexOf(code) === -1 ? '' : code;
}

function roomLabel_(code) {
  return 'ROOM ' + (code || 'A');
}

function normaliseMatchId_(value) {
  var id = cleanText_(value).toUpperCase();
  return tournamentMatchIds_().indexOf(id) === -1 ? '' : id;
}

function normaliseMatchStatus_(value) {
  var state = cleanText_(value).toUpperCase();
  return MATCH_STATUSES.indexOf(state) === -1 ? 'SCHEDULED' : state;
}

function normaliseMatchStage_(value) {
  var stage = cleanText_(value).toUpperCase().replace(/\s+/g, ' ');
  if (stage === 'QUALIFIERS' || stage === 'QUALIFIER ROUND' || stage === 'LEAGUE') return 'QUALIFIER';
  if (stage === 'KNOCKOUT STAGE 1' || stage === 'KNOCKOUT-1' || stage === 'KO 1') return 'KNOCKOUT 1';
  if (stage === 'KNOCKOUT STAGE 2' || stage === 'KNOCKOUT-2' || stage === 'KO 2') return 'KNOCKOUT 2';
  if (stage === 'FINAL' || stage === 'GRAND FINALS' || stage === 'GRAND-FINAL') return 'GRAND FINAL';
  return MATCH_STAGES.indexOf(stage) === -1 ? 'QUALIFIER' : stage;
}

function normaliseResultStatus_(value) {
  var state = cleanText_(value).toUpperCase();
  return RESULT_STATUSES.indexOf(state) === -1 ? 'DRAFT' : state;
}

function manualPaymentMode_() {
  var mode = cleanText_(propertyOr_('payment_mode')).toLowerCase();
  if (mode === 'manual') return true;
  if (mode === 'youpi') return false;
  // Auto: the safe default. Without merchant properties there is no gateway to
  // call, so registrations use the organiser-verified UPI / cash path.
  return !youpiConfigured_();
}

/** A public QR image is optional; an ID or account number is never returned. */
function upiQrUrl_() {
  var url = cleanText_(propertyOr_('upi_qr_url'));
  if (!url) return '';
  if (/^https:\/\/[^\s]+$/i.test(url)) return url;
  if (/^[A-Za-z0-9._/-]+$/.test(url) && url.indexOf('..') === -1) return url;
  return '';
}

function maxTeams_() {
  var raw = readSettings_()['max_teams'];
  var value = Number(raw);
  if (raw !== '' && raw !== undefined && isFinite(value) && value >= 0 && value <= 1000) {
    return Math.round(value);
  }
  return Number(CONFIG.MAX_TEAMS) > 0 ? Math.round(Number(CONFIG.MAX_TEAMS)) : 0;
}

/**
 * Rejected rows stay as evidence but never consume a tournament slot, and
 * neither does a placeholder row with no players: the slots-left figure the
 * website reports is built from the same count, so a leftover test batch can
 * never close registration on a genuine team.
 */
function activeTeamCount_(sheet) {
  var rows = countTeams_(sheet);
  if (rows === 0) return 0;
  var width = Math.min(HEADERS.length, sheet.getMaxColumns());
  var values = sheet.getRange(2, 1, rows, width).getValues();
  var active = 0;
  for (var i = 0; i < values.length; i++) {
    if (normaliseStatus_(values[i][COL.STATUS - 1]) === 'REJECTED') continue;
    if (!rowHasPlayers_(values[i], width)) continue;
    active++;
  }
  return active;
}

function placementPoints_() {
  var raw = readSettings_()['placement_points'];
  if (raw) {
    try {
      var parsed = JSON.parse(raw);
      if (parsed && parsed.length !== undefined && parsed.length > 0) {
        var clean = [];
        for (var i = 0; i < parsed.length && i < 100; i++) {
          var n = Number(parsed[i]);
          clean.push(isFinite(n) && n >= 0 ? Math.round(n) : 0);
        }
        return clean;
      }
    } catch (ignored) {}
  }
  return CONFIG.DEFAULT_PLACEMENT_POINTS.slice(0);
}

function killPoints_() {
  var raw = readSettings_()['kill_points'];
  var value = Number(raw);
  if (raw !== '' && raw !== undefined && isFinite(value) && value >= 0 && value <= 10) {
    return Math.round(value * 100) / 100;
  }
  return Number(CONFIG.DEFAULT_KILL_POINTS) || 1;
}

/** Parse a tie-breaker order. Returns null when the order is not usable. */
function parseTieBreakers_(value) {
  var list = value;
  if (typeof list === 'string') {
    try { list = JSON.parse(list); } catch (ignored) { list = list.split(','); }
  }
  if (!list || list.length === undefined || !list.length) return null;
  var allowed = { total: true, kills: true, placement: true };
  var seen = {};
  var out = [];
  for (var i = 0; i < list.length; i++) {
    var key = cleanText_(list[i]).toLowerCase().replace(/[ _-]+/g, '');
    if (key === 'bestplacement') key = 'placement';
    if (!allowed[key] || seen[key]) continue;
    seen[key] = true;
    out.push(key);
  }
  return out.length === 3 ? out : null;
}

function tieBreakers_() {
  return parseTieBreakers_(readSettings_()['tie_breakers']) ||
    (CONFIG.DEFAULT_TIE_BREAKERS || ['total', 'kills', 'placement']).slice(0);
}

function compareTieBreak_(a, b, key) {
  if (key === 'total') return (Number(b.total) || 0) - (Number(a.total) || 0);
  if (key === 'kills') return (Number(b.kills) || 0) - (Number(a.kills) || 0);
  // Lower placement number is better. A missing placement sorts last.
  return (Number(a.bestPlacement || a.placement) || 999) -
    (Number(b.bestPlacement || b.placement) || 999);
}

function sortByTieBreakers_(rows, order) {
  var tie = order || tieBreakers_();
  rows.sort(function (a, b) {
    for (var i = 0; i < tie.length; i++) {
      var cmp = compareTieBreak_(a, b, tie[i]);
      if (cmp) return cmp;
    }
    return cleanText_(a.teamName).localeCompare(cleanText_(b.teamName));
  });
  return rows;
}

function tournamentSheet_(name, headers, widths) {
  var book = openBook_();
  if (!book) throw new Error('No spreadsheet found.');
  var sheet = book.getSheetByName(name);
  if (!sheet) sheet = book.insertSheet(name);
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
  }
  if (widths && sheet.getLastColumn() < headers.length) {
    for (var i = 0; i < widths.length; i++) sheet.setColumnWidth(i + 1, widths[i]);
  }
  return sheet;
}

function matchSheet_() {
  return tournamentSheet_(CONFIG.MATCH_SHEET_NAME, MATCH_HEADERS, [70, 70, 120, 165, 110, 120, 130, 165, 220, 155, 120, 155, 120, 80]);
}

function matchTeamSheet_() {
  return tournamentSheet_(CONFIG.MATCH_TEAM_SHEET_NAME, MATCH_TEAM_HEADERS, [70, 22, 170, 60, 155, 120, 100]);
}

function resultSheet_() {
  return tournamentSheet_(CONFIG.RESULT_SHEET_NAME, RESULT_HEADERS, [70, 22, 170, 80, 70, 120, 90, 90, 95, 220, 155, 120, 155, 70]);
}

function roomSheet_() {
  return tournamentSheet_(CONFIG.ROOM_SHEET_NAME, ROOM_HEADERS,
    [70, 60, 120, 130, 165, 220, 155, 120, 120, 165, 110, 155]);
}

function evidenceSheet_() {
  return tournamentSheet_(CONFIG.EVIDENCE_SHEET_NAME, EVIDENCE_HEADERS, [70, 60, 120, 260, 180, 110, 80, 155, 120, 120]);
}

/* ================================================================
   RULES, SCORING AND MISCONDUCT PENALTIES
   ================================================================

   The public rulebook, the dashboard and the scoring engine all read the same
   values from here. Nothing about placement points, kill points, the map
   rotation or the penalty scale is hard-coded a second time in the website. */

/** The published rules version. A registration stores the number it accepted. */
function rulesVersion_() {
  var raw = Number(readSettings_()['rules_version']);
  if (isFinite(raw) && raw > 0) return Math.round(raw);
  return Number(CONFIG.DEFAULT_RULES_VERSION) || 1;
}

var DEFAULT_GAME_RULES = [
  {
    title: 'Rule 1 — Registered player names',
    items: [
      'Every player must enter their correct name during team registration.',
      'Only the players registered for that team are allowed to join the tournament room.',
      'The same registered players must participate in the match.',
      'A player cannot be replaced or changed independently by the team.',
      'If a team needs to change a registered player, its team leader must contact the tournament organiser and get approval before the match.',
      'An unapproved player substitution may result in the team being prevented from participating.'
    ]
  },
  {
    title: 'Rule 2 — Internet connection',
    items: [
      'Every participant must arrange their own stable Wi-Fi or mobile data connection.',
      'Players are responsible for ensuring that their internet connection and device are ready before the match.',
      'Participants should join on time and avoid unnecessary interruptions.'
    ]
  },
  {
    title: 'Rule 3 — Respectful behaviour',
    items: [
      'Bad words, abusive language, harassment, threats and disrespectful behaviour are not allowed.',
      'Participants must respect other teams, players, referees, organisers and college representatives.',
      'Unsporting behaviour by any team member may result in a penalty against the entire team.',
      'Repeated or serious misconduct may result in stronger disciplinary action according to the published tournament penalty rules and college approval.'
    ]
  },
  {
    title: 'Rule 4 — Fair play',
    items: [
      'Every team must participate fairly.',
      'Cheating, hacking, unauthorised tools or deliberate exploitation of game bugs are prohibited.',
      "Players must follow the tournament organiser's match instructions.",
      "Teams must not interfere with another team's participation."
    ]
  }
];

/* Proposed conduct expectations, not a claim to be the college's complete
   official regulations. The organiser can edit every line in the dashboard. */
var DEFAULT_COLLEGE_RULES = [
  {
    title: 'COLLEGE EVENT CONDUCT AND DISCIPLINE',
    items: [
      'Every participant must respect college faculty, staff, organisers, referees and fellow students.',
      'No fighting, threatening, abusing or harassing anyone during the tournament.',
      'Participants must maintain discipline inside the college campus.',
      'Do not damage college property, furniture, equipment or facilities.',
      'Keep the campus and tournament venue clean.',
      'Do not disturb classes, laboratories, examinations or other college activities.',
      'Follow the instructions of authorised college representatives and tournament organisers.',
      'Participants must follow the approved venue, reporting time and event schedule.',
      'Do not enter restricted college areas without permission.',
      'Any serious misconduct may be reported to the authorised college representative and handled according to applicable college rules.'
    ]
  }
];

/* "### Heading" starts a rule, "- point" adds an item, a bare line is an item
   of the current rule. Plain enough that an organiser can edit it in a textarea
   without breaking anything. */
function rulesFromText_(text, fallbackTitle) {
  var lines = String(text === undefined || text === null ? '' : text).split(/\r?\n/);
  var out = [];
  var current = null;
  for (var i = 0; i < lines.length; i++) {
    var line = cleanText_(lines[i]).replace(/\s+/g, ' ');
    if (!line) continue;
    var heading = line.match(/^#{1,6}\s+(.*)$/);
    if (heading) {
      current = { title: cleanText_(heading[1]).slice(0, 140), items: [] };
      out.push(current);
      continue;
    }
    var item = line.replace(/^[-*\u2022]\s+/, '');
    if (!current) {
      current = { title: cleanText_(fallbackTitle).slice(0, 140), items: [] };
      out.push(current);
    }
    current.items.push(item.slice(0, 400));
  }
  /* A heading with nothing under it is not a rule. */
  return out.filter(function (block) { return block.items.length > 0; });
}

function rulesToText_(blocks) {
  var list = blocks;
  if (!list || list.length === undefined) list = [];
  var lines = [];
  for (var i = 0; i < list.length; i++) {
    if (list[i].title) lines.push('### ' + list[i].title);
    var items = list[i].items || [];
    for (var j = 0; j < items.length; j++) lines.push('- ' + items[j]);
    lines.push('');
  }
  return lines.join('\n').replace(/\n+$/, '');
}

function parseRulesBlocks_(raw, fallback) {
  if (!raw) return fallback;
  try {
    var parsed = JSON.parse(raw);
    if (parsed && parsed.length) return parsed;
  } catch (ignored) {}
  return fallback;
}

/** The penalty scale is organiser-configured lines: TYPE | points | warning. */
function penaltyScaleFromText_(text) {
  var lines = String(text === undefined || text === null ? '' : text).split(/\r?\n/);
  var out = [];
  for (var i = 0; i < lines.length; i++) {
    var line = cleanText_(lines[i]);
    if (!line || /^#/.test(line)) continue;
    var parts = line.split('|');
    var type = cleanText_(parts[0]).slice(0, 60);
    if (!type) continue;
    var points = Number(cleanText_(parts[1]));
    if (!isFinite(points) || points < 0) points = 0;
    var warning = parts.length > 2 ? cleanText_(parts[2]).toUpperCase() : '';
    out.push({
      type: type,
      points: Math.round(points * 100) / 100,
      warning: /^(YES|Y|TRUE|WARN)$/.test(warning) ? 'YES' : 'NO'
    });
  }
  return out;
}

function penaltyScaleToText_(scale) {
  var list = scale || [];
  return list.map(function (row) {
    return row.type + ' | ' + row.points + ' | ' + row.warning;
  }).join('\n');
}

function penaltyScale_() {
  return parseRulesBlocks_(readSettings_()['penalty_scale'], []);
}

/** The public rulebook: one payload the website renders instead of guessing. */
function rulesDoc_() {
  var settings = readSettings_();
  var matches = readMatches_();
  /* Only the matches the organiser has configured are listed: three matches
     means M1, M2 and M3, and M7 can never appear. */
  var visible = {};
  var stageIndex = {};
  var configured = configuredMatchCount_();
  for (var s = 0; s < matches.length; s++) {
    var used = stageIndex[matches[s].stage] || 0;
    stageIndex[matches[s].stage] = used + 1;
    if (used >= matchCountForStage_(matches[s].stage)) continue;
    visible[matches[s].id] = true;
  }
  var maps = [];
  for (var i = 0; i < matches.length; i++) {
    if (!visible[matches[i].id]) continue;
    if (Number(matches[i].id.slice(1)) > configured) continue;
    maps.push({
      id: matches[i].id,
      map: matches[i].map || CONFIG.DEFAULT_MAP_ROTATION[matches[i].id] || 'To be announced'
    });
  }
  return {
    ok: true,
    version: String(rulesVersion_()),
    publishedAt: cleanText_(settings['rules_published_at']),
    game: parseRulesBlocks_(settings['rules_game'], DEFAULT_GAME_RULES),
    college: parseRulesBlocks_(settings['rules_college'], DEFAULT_COLLEGE_RULES),
    scoring: {
      placementPoints: placementPoints_(),
      killPoints: killPoints_(),
      /* The public formula, printed from the same two numbers the engine
         uses: placement + kills x killPoints - penalty. */
      formula: 'Total Match Points = Placement Points + Kill Points − Penalty Points'
    },
    maps: maps,
    penaltyScale: penaltyScale_(),
    penaltyNote: 'Penalty amounts are set by the organiser and published before the tournament starts. ' +
      'A confirmed misconduct deducts points from that match only, once.'
  };
}

/* ---------------------------- penalties ---------------------------- */

var PENALTY_HEADERS = [
  'Penalty ID', 'Timestamp', 'Match ID', 'Stage', 'Team ID', 'Team Name',
  'Room', 'Misconduct', 'Reason', 'Warning', 'Points Deducted', 'Note',
  'Evidence', 'Status', 'Created By', 'Updated At', 'Updated By'
];

var PENALTY_COL = {
  ID: 1, TIME: 2, MATCH: 3, STAGE: 4, TEAM_ID: 5, TEAM_NAME: 6, ROOM: 7,
  MISCONDUCT: 8, REASON: 9, WARNING: 10, POINTS: 11, NOTE: 12,
  EVIDENCE: 13, STATUS: 14, CREATED_BY: 15, UPDATED: 16, UPDATED_BY: 17
};

var PENALTY_STATUSES = ['ACTIVE', 'VOID'];

function penaltySheet_() {
  return tournamentSheet_(CONFIG.PENALTY_SHEET_NAME, PENALTY_HEADERS,
    [130, 155, 70, 120, 90, 170, 70, 150, 260, 80, 100, 240, 180, 80, 120, 155, 120]);
}

function penaltyFromRow_(rowNumber, row) {
  return {
    row: rowNumber,
    id: cleanText_(row[PENALTY_COL.ID - 1]),
    timestamp: tournamentIso_(row[PENALTY_COL.TIME - 1]),
    timestampLabel: isDate_(row[PENALTY_COL.TIME - 1])
      ? Utilities.formatDate(row[PENALTY_COL.TIME - 1], Session.getScriptTimeZone(), 'dd MMM yyyy, hh:mm a')
      : cleanText_(row[PENALTY_COL.TIME - 1]),
    matchId: normaliseMatchId_(row[PENALTY_COL.MATCH - 1]),
    stage: normaliseMatchStage_(row[PENALTY_COL.STAGE - 1]),
    teamId: cleanText_(row[PENALTY_COL.TEAM_ID - 1]),
    teamName: cleanText_(row[PENALTY_COL.TEAM_NAME - 1]),
    room: cleanText_(row[PENALTY_COL.ROOM - 1]).toUpperCase().slice(0, 1),
    misconduct: cleanText_(row[PENALTY_COL.MISCONDUCT - 1]),
    reason: cleanText_(row[PENALTY_COL.REASON - 1]),
    warning: cleanText_(row[PENALTY_COL.WARNING - 1]).toUpperCase() === 'YES',
    points: Number(row[PENALTY_COL.POINTS - 1]) || 0,
    note: cleanText_(row[PENALTY_COL.NOTE - 1]),
    evidence: cleanText_(row[PENALTY_COL.EVIDENCE - 1]),
    status: cleanText_(row[PENALTY_COL.STATUS - 1]).toUpperCase() === 'VOID' ? 'VOID' : 'ACTIVE',
    createdBy: cleanText_(row[PENALTY_COL.CREATED_BY - 1]),
    updatedAt: tournamentIso_(row[PENALTY_COL.UPDATED - 1]),
    updatedBy: cleanText_(row[PENALTY_COL.UPDATED_BY - 1])
  };
}

function readPenalties_() {
  var sheet = penaltySheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (rows === 0) return [];
  var values = sheet.getRange(2, 1, rows, PENALTY_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var record = penaltyFromRow_(i + 2, values[i]);
    if (record.id || record.teamId) out.push(record);
  }
  return out;
}

/**
 * ACTIVE penalties summed once per match and team. This is the only place a
 * deduction enters a score, so a penalty can never be taken off twice: the
 * stored result keeps its gross points and the board subtracts this total.
 */
function activePenaltyTotals_() {
  var list = readPenalties_();
  var totals = {};
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    if (p.status !== 'ACTIVE' || !p.matchId) continue;
    var key = p.matchId + '|' + (p.teamId || ('name:' + cleanText_(p.teamName).toLowerCase()));
    if (!totals[key]) totals[key] = { points: 0, ids: [], reasons: [] };
    totals[key].points = Math.round((totals[key].points + (Number(p.points) || 0)) * 100) / 100;
    totals[key].ids.push(p.id);
    if (p.reason) totals[key].reasons.push(p.reason);
  }
  return totals;
}

function penaltyFor_(totals, matchId, teamId, teamName) {
  var byId = totals[matchId + '|' + cleanText_(teamId)];
  if (byId) return byId;
  return totals[matchId + '|name:' + cleanText_(teamName).toLowerCase()] || null;
}

/** Re-scores rows in place: gross points minus that match's ACTIVE penalties. */
function applyPenalties_(rows) {
  var totals = activePenaltyTotals_();
  for (var i = 0; i < rows.length; i++) {
    var hit = penaltyFor_(totals, rows[i].matchId, rows[i].teamId, rows[i].teamName);
    rows[i].penaltyPoints = hit ? hit.points : 0;
    rows[i].penaltyIds = hit ? hit.ids : [];
    rows[i].penaltyReasons = hit ? hit.reasons : [];
    var gross = (Number(rows[i].placementPoints) || 0) + (Number(rows[i].killPoints) || 0);
    rows[i].total = Math.round((gross - rows[i].penaltyPoints) * 100) / 100;
  }
  return rows;
}

/* ------------------------- result history ------------------------- */

var RESULT_HISTORY_HEADERS = [
  'History ID', 'Changed At', 'Match ID', 'Room', 'Team ID', 'Team Name',
  'Old Placement', 'Old Kills', 'Old Placement Points', 'Old Kill Points',
  'Old Total', 'Old Status',
  'New Placement', 'New Kills', 'New Placement Points', 'New Kill Points',
  'New Total', 'New Status', 'Reason', 'Changed By'
];

var RESULT_HISTORY_COL = {
  ID: 1, AT: 2, MATCH: 3, ROOM: 4, TEAM_ID: 5, TEAM_NAME: 6,
  OLD_PLACEMENT: 7, OLD_KILLS: 8, OLD_PLACEMENT_POINTS: 9, OLD_KILL_POINTS: 10,
  OLD_TOTAL: 11, OLD_STATUS: 12,
  NEW_PLACEMENT: 13, NEW_KILLS: 14, NEW_PLACEMENT_POINTS: 15, NEW_KILL_POINTS: 16,
  NEW_TOTAL: 17, NEW_STATUS: 18, REASON: 19, BY: 20
};

function resultHistorySheet_() {
  return tournamentSheet_(CONFIG.RESULT_HISTORY_SHEET_NAME, RESULT_HISTORY_HEADERS,
    [130, 155, 70, 60, 150, 170, 90, 70, 110, 100, 80, 90, 90, 70, 110, 100, 80, 90, 240, 120]);
}

/** Appends one before/after entry. Written before the result row is replaced. */
function writeResultHistory_(entry, actor) {
  var sheet = resultHistorySheet_();
  var now = new Date();
  var id = 'RH-' + String(now.getTime()).slice(-10) + '-' + (Math.max(sheet.getLastRow(), 0));
  sheet.appendRow([
    id, now, entry.matchId, entry.room, entry.teamId, entry.teamName,
    entry.oldPlacement, entry.oldKills, entry.oldPlacementPoints, entry.oldKillPoints,
    entry.oldTotal, entry.oldStatus,
    entry.newPlacement, entry.newKills, entry.newPlacementPoints, entry.newKillPoints,
    entry.newTotal, entry.newStatus, entry.reason || '', actor ? actor.id : 'organiser'
  ]);
  return id;
}

function readResultHistory_(payload) {
  var sheet = resultHistorySheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (!rows) return [];
  var values = sheet.getRange(2, 1, rows, RESULT_HISTORY_HEADERS.length).getValues();
  var matchId = normaliseMatchId_(payload && payload.matchId);
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var row = values[i];
    var rowMatch = normaliseMatchId_(row[RESULT_HISTORY_COL.MATCH - 1]);
    if (matchId && rowMatch !== matchId) continue;
    out.push({
      id: cleanText_(row[RESULT_HISTORY_COL.ID - 1]),
      changedAt: tournamentIso_(row[RESULT_HISTORY_COL.AT - 1]),
      matchId: rowMatch,
      room: cleanText_(row[RESULT_HISTORY_COL.ROOM - 1]).toUpperCase().slice(0, 1),
      teamId: cleanText_(row[RESULT_HISTORY_COL.TEAM_ID - 1]),
      teamName: cleanText_(row[RESULT_HISTORY_COL.TEAM_NAME - 1]),
      oldPlacement: Number(row[RESULT_HISTORY_COL.OLD_PLACEMENT - 1]) || 0,
      oldKills: Number(row[RESULT_HISTORY_COL.OLD_KILLS - 1]) || 0,
      oldTotal: Number(row[RESULT_HISTORY_COL.OLD_TOTAL - 1]) || 0,
      oldStatus: cleanText_(row[RESULT_HISTORY_COL.OLD_STATUS - 1]),
      newPlacement: Number(row[RESULT_HISTORY_COL.NEW_PLACEMENT - 1]) || 0,
      newKills: Number(row[RESULT_HISTORY_COL.NEW_KILLS - 1]) || 0,
      newTotal: Number(row[RESULT_HISTORY_COL.NEW_TOTAL - 1]) || 0,
      newStatus: cleanText_(row[RESULT_HISTORY_COL.NEW_STATUS - 1]),
      reason: cleanText_(row[RESULT_HISTORY_COL.REASON - 1]),
      changedBy: cleanText_(row[RESULT_HISTORY_COL.BY - 1])
    });
  }
  out.sort(function (a, b) { return String(b.changedAt).localeCompare(String(a.changedAt)); });
  var limit = Number(payload && payload.limit);
  if (isFinite(limit) && limit > 0) out = out.slice(0, Math.round(limit));
  return out;
}

function adminResultHistory_(payload) {
  return { ok: true, entries: readResultHistory_(payload || {}) };
}

/* --------------------- manual qualification ----------------------- */

function qualifierState_() {
  var state = {
    limit: 0, selected: [], confirmed: false,
    confirmedAt: '', confirmedBy: '', updatedAt: ''
  };
  try {
    var parsed = JSON.parse(readSettings_()['qualifiers'] || 'null');
    if (parsed && typeof parsed === 'object') {
      var limit = Number(parsed.limit);
      if (isFinite(limit) && limit >= 0 && limit <= 500) state.limit = Math.round(limit);
      state.confirmed = parsed.confirmed === true;
      state.confirmedAt = cleanText_(parsed.confirmedAt);
      state.confirmedBy = cleanText_(parsed.confirmedBy);
      state.updatedAt = cleanText_(parsed.updatedAt);
      var selected = parsed.selected || [];
      for (var i = 0; i < selected.length; i++) {
        var teamId = cleanText_(selected[i].teamId);
        if (!teamId) continue;
        state.selected.push({
          teamId: teamId,
          teamName: cleanText_(selected[i].teamName),
          note: cleanText_(selected[i].note).slice(0, 300),
          by: cleanText_(selected[i].by),
          at: cleanText_(selected[i].at)
        });
      }
    }
  } catch (ignored) {}
  return state;
}

/** The qualifier list with each team's room, slot and official points. */
function qualifierPayload_(publishedOnly) {
  var state = qualifierState_();
  var assignments = readMatchTeams_();
  var results = readResults_();
  var board = leaderboard_(results, publishedOnly === true, null, assignments);
  var byId = {};
  for (var b = 0; b < board.length; b++) byId[board[b].teamId] = board[b];
  var teams = [];
  for (var i = 0; i < state.selected.length; i++) {
    var pick = state.selected[i];
    var row = byId[pick.teamId] || null;
    teams.push({
      teamId: pick.teamId,
      teamName: pick.teamName || (row ? row.teamName : ''),
      room: row ? row.room : '',
      slot: row ? row.slot : '',
      total: row ? row.total : 0,
      note: pick.note,
      by: pick.by,
      at: pick.at
    });
  }
  return {
    published: state.confirmed,
    confirmed: state.confirmed,
    limit: state.limit,
    confirmedAt: state.confirmedAt,
    confirmedBy: state.confirmedBy,
    updatedAt: state.updatedAt,
    selected: teams,
    count: teams.length
  };
}

function adminQualifierGet_() {
  var payload = qualifierPayload_(false);
  payload.ok = true;
  payload.board = leaderboard_(readResults_(), false, null, readMatchTeams_());
  return payload;
}

/** Saves the organiser's selection. Rank is never used to decide anything. */
function adminQualifierSave_(payload, actor) {
  var state = qualifierState_();
  var teams = adminTeams_().teams || [];
  var approved = {};
  for (var i = 0; i < teams.length; i++) {
    if (teams[i].status === 'APPROVED') approved[teams[i].id] = teams[i];
  }

  if (payload.limit !== undefined && payload.limit !== '') {
    var limit = Number(payload.limit);
    if (!isFinite(limit) || limit < 1 || limit > 500 || Math.round(limit) !== limit) {
      return { ok: false, code: 'LIMIT', error: 'Choose how many teams qualify, from 1 to 500.' };
    }
    state.limit = limit;
  }

  if (payload.selected !== undefined) {
    var list = payload.selected || [];
    if (list.length !== undefined && list.length > 500) {
      return { ok: false, code: 'SELECT', error: 'That is more qualifiers than this tournament can hold.' };
    }
    var previous = {};
    for (var p = 0; p < state.selected.length; p++) previous[state.selected[p].teamId] = state.selected[p];
    var seen = {};
    var next = [];
    var now = new Date().toISOString();
    var who = actor ? actor.id : 'organiser';
    for (var s = 0; s < list.length; s++) {
      var item = list[s];
      var teamId = cleanText_(typeof item === 'string' ? item : item.teamId);
      if (!teamId) continue;
      if (seen[teamId]) continue;
      if (!approved[teamId]) {
        return { ok: false, code: 'ELIGIBLE', error: 'Only an approved team can be selected as a qualifier.' };
      }
      seen[teamId] = true;
      var note = cleanText_(typeof item === 'string' ? '' : item.note).slice(0, 300);
      var old = previous[teamId];
      next.push({
        teamId: teamId,
        teamName: approved[teamId].teamName,
        note: note,
        by: old ? old.by : who,
        at: old ? old.at : now
      });
    }
    state.selected = next;
    if (state.limit && next.length > state.limit) {
      return {
        ok: false, code: 'LIMIT',
        error: next.length + ' teams are selected but only ' + state.limit + ' can qualify. Raise the number or remove a team.'
      };
    }
  }

  if (!state.limit && state.selected.length) state.limit = state.selected.length;
  state.updatedAt = new Date().toISOString();
  saveSetting_('qualifiers', JSON.stringify(state), actor);
  orgAudit_(actor, 'qualifier-save', 'qualifiers',
    state.selected.length + ' selected of ' + (state.limit || '?'), 'ok');

  var fresh = adminQualifierGet_();
  fresh.message = state.selected.length + ' team(s) selected. Publish to make them official.';
  return fresh;
}

/** Publishing the qualifiers is a deliberate, separate step. */
function adminQualifierConfirm_(payload, actor) {
  if (payload.confirm !== true) {
    return {
      ok: false, code: 'CONFIRM',
      error: 'Tick the confirmation to publish this qualifier list. It is shown publicly once published.'
    };
  }
  var state = qualifierState_();
  if (!state.selected.length) {
    return { ok: false, code: 'EMPTY', error: 'Select at least one qualifying team first.' };
  }
  if (state.limit && state.selected.length > state.limit) {
    return { ok: false, code: 'LIMIT', error: 'More teams are selected than the number that qualifies.' };
  }

  /* A selected team that is no longer approved must not be published. */
  var teams = adminTeams_().teams || [];
  var approved = {};
  for (var i = 0; i < teams.length; i++) if (teams[i].status === 'APPROVED') approved[teams[i].id] = true;
  var dropped = [];
  var kept = [];
  for (var s = 0; s < state.selected.length; s++) {
    if (approved[state.selected[s].teamId]) kept.push(state.selected[s]);
    else dropped.push(state.selected[s].teamName || state.selected[s].teamId);
  }
  if (dropped.length) {
    return {
      ok: false, code: 'ELIGIBLE',
      error: 'These teams are no longer approved: ' + dropped.join(', ') + '. Remove them first.'
    };
  }

  state.confirmed = true;
  state.confirmedAt = new Date().toISOString();
  state.confirmedBy = actor ? actor.id : 'organiser';
  state.updatedAt = state.confirmedAt;
  saveSetting_('qualifiers', JSON.stringify(state), actor);
  orgAudit_(actor, 'qualifier-publish', 'qualifiers', state.selected.length + ' qualifier(s)', 'ok');

  var fresh = adminQualifierGet_();
  fresh.message = state.selected.length + ' qualifier(s) published to the website.';
  return fresh;
}

function adminQualifierUnpublish_(payload, actor) {
  var state = qualifierState_();
  if (!state.confirmed) return { ok: false, code: 'EMPTY', error: 'The qualifier list is not published.' };
  state.confirmed = false;
  state.confirmedAt = '';
  state.confirmedBy = '';
  state.updatedAt = new Date().toISOString();
  saveSetting_('qualifiers', JSON.stringify(state), actor);
  orgAudit_(actor, 'qualifier-unpublish', 'qualifiers', 'unpublished', 'ok');
  var fresh = adminQualifierGet_();
  fresh.message = 'The qualifier list is hidden again. The selection is kept.';
  return fresh;
}

function roomFromRow_(rowNumber, row) {
  var release = tournamentDateTime_(row[ROOM_COL.RELEASE - 1]);
  var roomId = cleanText_(row[ROOM_COL.ROOM_ID - 1]);
  var roomPassword = cleanText_(row[ROOM_COL.ROOM_PASSWORD - 1]);
  var code = cleanText_(row[ROOM_COL.ROOM - 1]).toUpperCase().slice(0, 1) || 'A';
  var scheduled = tournamentDateTime_(row[ROOM_COL.SCHEDULED - 1]);
  var published = tournamentDateTime_(row[ROOM_COL.PUBLISHED - 1]);
  return {
    row: rowNumber,
    matchId: normaliseMatchId_(row[ROOM_COL.MATCH - 1]),
    room: code,
    label: roomLabel_(code),
    roomId: roomId,
    roomPassword: roomPassword,
    hasRoom: !!(roomId || roomPassword),
    releaseAt: release ? release.toISOString() : '',
    releaseLabel: release ? tournamentLabel_(release) : '',
    roomReleased: !!(release && release.getTime() <= new Date().getTime()),
    notes: cleanText_(row[ROOM_COL.NOTES - 1]),
    // Blank means this room has not overridden the match-level detail.
    map: cleanText_(row[ROOM_COL.MAP - 1]),
    scheduledAt: scheduled ? scheduled.toISOString() : '',
    scheduledLabel: scheduled ? tournamentLabel_(scheduled) : '',
    status: cleanText_(row[ROOM_COL.STATUS - 1]).toUpperCase(),
    publishedAt: published ? published.toISOString() : ''
  };
}

/** Every room row, ordered by match number and then room letter. */
function readRooms_() {
  ensureTournamentSheets_();
  var sheet = roomSheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (rows === 0) return [];
  var values = sheet.getRange(2, 1, rows, ROOM_HEADERS.length).getValues();
  var out = [];
  var seen = {};
  for (var i = 0; i < values.length; i++) {
    var room = roomFromRow_(i + 2, values[i]);
    if (!room.matchId) continue;
    var key = room.matchId + '|' + room.room;
    if (seen[key]) continue;
    seen[key] = true;
    out.push(room);
  }
  out.sort(function (a, b) {
    var diff = (Number(a.matchId.slice(1)) || 0) - (Number(b.matchId.slice(1)) || 0);
    return diff || a.room.localeCompare(b.room);
  });
  return out;
}

function roomFor_(rooms, matchId, code) {
  for (var i = 0; i < rooms.length; i++) {
    if (rooms[i].matchId === matchId && rooms[i].room === code) return rooms[i];
  }
  return null;
}

/** The room a team actually sits in for a match, from its active assignment. */
function roomOfTeam_(assignments, matchId, teamId) {
  for (var i = 0; i < assignments.length; i++) {
    var a = assignments[i];
    if (a.state === 'ACTIVE' && a.matchId === matchId && a.teamId === teamId) return a.room || 'A';
  }
  return '';
}

function assignmentFor_(assignments, matchId, teamId) {
  for (var i = 0; i < assignments.length; i++) {
    var a = assignments[i];
    if (a.state === 'ACTIVE' && a.matchId === matchId && a.teamId === teamId) return a;
  }
  return null;
}

function tournamentDateTime_(value) {
  if (Object.prototype.toString.call(value) === '[object Date]') {
    return isNaN(value.getTime()) ? null : value;
  }
  var text = cleanText_(value);
  if (!text) return null;
  // A datetime-local value has no timezone. The dashboard is an Indian
  // tournament, so interpret it as IST rather than the script project's
  // timezone (which may be UTC or anything else).
  var naive = text.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?$/);
  var date = naive
    ? new Date(naive[1] + '-' + naive[2] + '-' + naive[3] + 'T' + naive[4] + ':' + naive[5] +
      ':' + (naive[6] || '00') + '+05:30')
    : new Date(text);
  return isNaN(date.getTime()) ? null : date;
}

function tournamentIso_(value) {
  var date = tournamentDateTime_(value);
  return date ? date.toISOString() : '';
}

function tournamentLabel_(value) {
  var date = tournamentDateTime_(value);
  if (!date) return 'Not scheduled';
  return Utilities.formatDate(date, CONFIG.TIMEZONE || 'Asia/Kolkata', 'dd MMM yyyy, hh:mm a') + ' IST';
}

/** Adds any header columns an older copy of this tab is missing. */
function extendHeaders_(sheet, headers) {
  var last = sheet.getLastColumn();
  if (last >= headers.length) return;
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    sheet.setFrozenRows(1);
    return;
  }
  sheet.getRange(1, last + 1, 1, headers.length - last)
    .setValues([headers.slice(last)])
    .setFontWeight('bold');
}

function ensureTournamentSheets_() {
  var sheet = matchSheet_();
  var lastColumn = sheet.getLastColumn();
  if (lastColumn < MATCH_HEADERS.length) {

    sheet.getRange(1, lastColumn + 1, 1, MATCH_HEADERS.length - lastColumn)
      .setValues([MATCH_HEADERS.slice(lastColumn)])
      .setFontWeight('bold');
  }
  var existing = {};
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (rows > 0) {
    var ids = sheet.getRange(2, 1, rows, 1).getValues();
    for (var i = 0; i < ids.length; i++) {
      var id = normaliseMatchId_(ids[i][0]);
      if (id) existing[id] = true;
    }
  }
  var now = new Date();
  for (var m = 0; m < tournamentMatchIds_().length; m++) {
    var matchId = tournamentMatchIds_()[m];
    if (existing[matchId]) continue;
    /* A new match starts on the published sample rotation, so the rulebook and
       the schedule agree from the first load. */
    sheet.appendRow([matchId, m + 1, CONFIG.DEFAULT_MAP_ROTATION[matchId] || '', '', 'SCHEDULED',
      '', '', '', '', now, 'system', '', 'QUALIFIER', '']);
  }
  var teamSheet = matchTeamSheet_();
  extendHeaders_(teamSheet, MATCH_TEAM_HEADERS);
  var resultsSheet = resultSheet_();
  extendHeaders_(resultsSheet, RESULT_HEADERS);

  /* One row per match and room. A room that does not exist yet is seeded from
     the legacy Matches credentials for Room A, so an existing tournament keeps
     the Room ID and password it already published. */
  var roomsSheet = roomSheet_();
  extendHeaders_(roomsSheet, ROOM_HEADERS);
  var have = {};
  if (roomsSheet.getLastRow() > 1) {
    var roomRows = roomsSheet.getRange(2, 1, roomsSheet.getLastRow() - 1, 2).getValues();
    for (var r = 0; r < roomRows.length; r++) {
      var rm = normaliseMatchId_(roomRows[r][0]);
      var rc = cleanText_(roomRows[r][1]).toUpperCase().slice(0, 1);
      if (rm && rc) have[rm + '|' + rc] = true;
    }
  }
  var matchRows = Math.max(sheet.getLastRow() - 1, 0);
  var matchValues = matchRows > 0
    ? sheet.getRange(2, 1, matchRows, MATCH_HEADERS.length).getValues()
    : [];
  /* Rows seeded before the rotation existed get their sample map once. A map
     the organiser has already chosen is never overwritten. */
  for (var b = 0; b < matchValues.length; b++) {
    var bid = normaliseMatchId_(matchValues[b][MATCH_COL.ID - 1]);
    if (!bid || cleanText_(matchValues[b][MATCH_COL.MAP - 1])) continue;
    var seedMap = CONFIG.DEFAULT_MAP_ROTATION[bid] || '';
    if (!seedMap) continue;
    sheet.getRange(b + 2, MATCH_COL.MAP).setValue(seedMap);
    matchValues[b][MATCH_COL.MAP - 1] = seedMap;
  }

  var legacy = {};
  for (var l = 0; l < matchValues.length; l++) {
    var lid = normaliseMatchId_(matchValues[l][MATCH_COL.ID - 1]);
    if (!lid) continue;
    legacy[lid] = {
      roomId: cleanText_(matchValues[l][MATCH_COL.ROOM_ID - 1]),
      roomPassword: cleanText_(matchValues[l][MATCH_COL.ROOM_PASSWORD - 1]),
      release: matchValues[l][MATCH_COL.RELEASE - 1]
    };
  }
  var ids = tournamentMatchIds_();
  var codes = matchRoomCodes_();
  for (var i = 0; i < ids.length; i++) {
    for (var c = 0; c < codes.length; c++) {
      if (have[ids[i] + '|' + codes[c]]) continue;
      var seed = codes[c] === 'A' ? legacy[ids[i]] || {} : {};
      roomsSheet.appendRow([ids[i], codes[c], seed.roomId || '', seed.roomPassword || '',
        seed.release || '', '', now, 'system']);
      have[ids[i] + '|' + codes[c]] = true;
    }
  }
  evidenceSheet_();
  resultHistorySheet_();

  sheet.getRange(2, MATCH_COL.SCHEDULED, Math.max(sheet.getLastRow() - 1, 1), 1).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  sheet.getRange(2, MATCH_COL.RELEASE, Math.max(sheet.getLastRow() - 1, 1), 1).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  roomsSheet.getRange(2, ROOM_COL.RELEASE, Math.max(roomsSheet.getLastRow() - 1, 1), 1).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  roomsSheet.getRange(2, ROOM_COL.SCHEDULED, Math.max(roomsSheet.getLastRow() - 1, 1), 1).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');
  resultsSheet.getRange(2, RESULT_COL.UPDATED, Math.max(resultsSheet.getLastRow() - 1, 1), 1).setNumberFormat('dd mmm yyyy, hh:mm AM/PM');

  /* The old dashboard remembered extra rooms here (M7, M8...). Six matches is
     the rule now, so the property is dropped once and never written again. */
  try {
    var props = PropertiesService.getScriptProperties();
    if (props.getProperty(MATCH_IDS_PROPERTY)) props.deleteProperty(MATCH_IDS_PROPERTY);
  } catch (ignored2) {}
}

function matchFromRow_(rowNumber, row) {
  var scheduled = tournamentDateTime_(row[MATCH_COL.SCHEDULED - 1]);
  var release = tournamentDateTime_(row[MATCH_COL.RELEASE - 1]);
  var roomPassword = cleanText_(row[MATCH_COL.ROOM_PASSWORD - 1]);
  var roomId = cleanText_(row[MATCH_COL.ROOM_ID - 1]);
  return {
    row: rowNumber,
    id: normaliseMatchId_(row[MATCH_COL.ID - 1]),
    no: Number(row[MATCH_COL.NO - 1]) || 0,
    map: cleanText_(row[MATCH_COL.MAP - 1]),
    scheduledAt: scheduled ? scheduled.toISOString() : '',
    scheduledLabel: scheduled ? tournamentLabel_(scheduled) : 'Not scheduled',
    status: normaliseMatchStatus_(row[MATCH_COL.STATUS - 1]),
    roomId: roomId,
    roomPassword: roomPassword,
    hasRoom: !!(roomId || roomPassword),
    releaseAt: release ? release.toISOString() : '',
    releaseLabel: release ? tournamentLabel_(release) : '',
    roomReleased: !!(release && release.getTime() <= new Date().getTime()),
    notes: cleanText_(row[MATCH_COL.NOTES - 1]),
    updatedAt: tournamentIso_(row[MATCH_COL.UPDATED - 1]),
    updatedBy: cleanText_(row[MATCH_COL.UPDATED_BY - 1]),
    publishedAt: tournamentIso_(row[MATCH_COL.PUBLISHED - 1]),
    stage: normaliseMatchStage_(row[MATCH_COL.STAGE - 1]),
    room: cleanText_(row[MATCH_COL.ROOM - 1]).slice(0, 20)
  };
}

function readMatches_() {
  ensureTournamentSheets_();
  var sheet = matchSheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (rows === 0) return [];
  var values = sheet.getRange(2, 1, rows, MATCH_HEADERS.length).getValues();
  var byId = {};
  for (var i = 0; i < values.length; i++) {
    var match = matchFromRow_(i + 2, values[i]);
    if (match.id && !byId[match.id]) byId[match.id] = match;
  }
  var out = [];
  for (var m = 0; m < tournamentMatchIds_().length; m++) {
    var id = tournamentMatchIds_()[m];
    if (byId[id]) out.push(byId[id]);
  }
  return out;
}

function matchTeamFromRow_(rowNumber, row) {
  return {
    row: rowNumber,
    matchId: normaliseMatchId_(row[MATCH_TEAM_COL.MATCH - 1]),
    teamId: cleanText_(row[MATCH_TEAM_COL.TEAM_ID - 1]),
    teamName: cleanText_(row[MATCH_TEAM_COL.TEAM_NAME - 1]),
    slot: Number(row[MATCH_TEAM_COL.SLOT - 1]) || 0,
    assignedAt: tournamentIso_(row[MATCH_TEAM_COL.ASSIGNED - 1]),
    assignedBy: cleanText_(row[MATCH_TEAM_COL.ASSIGNED_BY - 1]),
    state: cleanText_(row[MATCH_TEAM_COL.STATE - 1]).toUpperCase() === 'WITHDRAWN' ? 'WITHDRAWN' : 'ACTIVE',
    // Rows written before rooms existed have no room and were all "Room A".
    room: cleanText_(row[MATCH_TEAM_COL.ROOM - 1]).toUpperCase().slice(0, 1) || 'A'
  };
}

function readMatchTeams_() {
  ensureTournamentSheets_();
  var sheet = matchTeamSheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (rows === 0) return [];
  var values = sheet.getRange(2, 1, rows, MATCH_TEAM_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) out.push(matchTeamFromRow_(i + 2, values[i]));
  return out;
}

function resultFromRow_(rowNumber, row) {
  return {
    row: rowNumber,
    matchId: normaliseMatchId_(row[RESULT_COL.MATCH - 1]),
    teamId: cleanText_(row[RESULT_COL.TEAM_ID - 1]),
    teamName: cleanText_(row[RESULT_COL.TEAM_NAME - 1]),
    placement: Number(row[RESULT_COL.PLACEMENT - 1]) || 0,
    kills: Number(row[RESULT_COL.KILLS - 1]) || 0,
    placementPoints: Number(row[RESULT_COL.PLACEMENT_POINTS - 1]) || 0,
    killPoints: Number(row[RESULT_COL.KILL_POINTS - 1]) || 0,
    total: Number(row[RESULT_COL.TOTAL - 1]) || 0,
    status: normaliseResultStatus_(row[RESULT_COL.STATUS - 1]),
    notes: cleanText_(row[RESULT_COL.NOTES - 1]),
    updatedAt: tournamentIso_(row[RESULT_COL.UPDATED - 1]),
    updatedBy: cleanText_(row[RESULT_COL.UPDATED_BY - 1]),
    publishedAt: tournamentIso_(row[RESULT_COL.PUBLISHED - 1]),
    // Older rows carry no room; the caller fills it from the assignment.
    room: cleanText_(row[RESULT_COL.ROOM - 1]).toUpperCase().slice(0, 1)
  };
}

function readResults_() {
  ensureTournamentSheets_();
  var sheet = resultSheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (rows === 0) return [];
  var values = sheet.getRange(2, 1, rows, RESULT_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) out.push(resultFromRow_(i + 2, values[i]));
  /* Every reader of a result goes through here, so the penalty deduction is
     applied exactly once, wherever the score is used. */
  return applyPenalties_(out);
}

function tournamentTeam_(teamId) {
  var id = cleanText_(teamId);
  if (!id) return null;
  var sheet = adminSheet_();
  ensureHeaders_(sheet);
  ensureTeamIds_(sheet, false);
  var records = readRecords_(sheet);
  for (var i = 0; i < records.length; i++) if (records[i].id === id) return records[i];
  return null;
}

function adminTeams_() {
  var sheet = adminSheet_();
  ensureHeaders_(sheet);
  ensureTeamIds_(sheet, false);
  var records = readRecords_(sheet);
  var out = [];
  for (var i = 0; i < records.length; i++) {
    var record = records[i];
    if (record.status === 'REJECTED') continue;
    out.push({
      id: record.id,
      teamName: record.teamName,
      department: record.department,
      status: record.status,
      whatsappConsent: !!record.whatsappConsent
    });
  }
  out.sort(function (a, b) { return a.teamName.localeCompare(b.teamName); });
  return { ok: true, teams: out };
}

/**
 * Removes registrations that were only created for testing. Nothing is guessed:
 * the caller must name the exact teams (or a prefix of four characters or
 * more), confirm explicitly and write a reason. A team that already owns a
 * result or an active penalty is kept, and the seats a removed team held are
 * withdrawn rather than deleted, so a room's history still explains itself.
 * Every removal is audited with the team id that was deleted.
 */
function adminTestCleanup_(payload, actor) {
  if (payload.confirm !== true) {
    return { ok: false, code: 'CONFIRM', error: 'Removing registrations needs an explicit confirmation.' };
  }

  var reason = cleanText_(payload.reason).slice(0, 200);
  if (!reason) {
    return { ok: false, code: 'REASON', error: 'Write why these teams are being removed. It is kept in the audit log.' };
  }

  var names = {};
  var list = payload.names;
  if (typeof list === 'string') list = list.split(',');
  if (list && typeof list.length === 'number') {
    for (var n = 0; n < list.length; n++) {
      var exact = cleanText_(list[n]).toLowerCase();
      if (exact) names[exact] = true;
    }
  }

  var prefix = cleanText_(payload.prefix).toLowerCase();
  if (prefix && prefix.length < 4) {
    return { ok: false, code: 'PREFIX', error: 'A name prefix needs at least four characters, so nothing is removed by accident.' };
  }
  if (!Object.keys(names).length && !prefix) {
    return { ok: false, code: 'NAMES', error: 'Name at least one team, or give a prefix of four or more characters.' };
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return { ok: false, code: 'BUSY', error: 'The sheet is busy. Try again in a moment.' };
  }

  try {
    var sheet = adminSheet_();
    ensureHeaders_(sheet);
    ensureTeamIds_(sheet, false);
    var records = readRecords_(sheet);

    var targets = [];
    for (var r = 0; r < records.length; r++) {
      var record = records[r];
      var key = cleanText_(record.teamName).toLowerCase();
      if (!key) continue;
      if (!names[key] && !(prefix && key.indexOf(prefix) === 0)) continue;
      targets.push(record);
    }
    if (!targets.length) {
      return { ok: false, code: 'EMPTY', error: 'No registration matched those names, so nothing was removed.' };
    }

    /* Scoring and rule history are never touched here: a team that already
       owns a result or an active penalty is reported and kept. */
    var guarded = {};
    var results = readResults_();
    for (var g = 0; g < results.length; g++) {
      if (results[g].teamId) guarded[results[g].teamId] = 'a stored result';
    }
    var penalties = readPenalties_();
    for (var p = 0; p < penalties.length; p++) {
      if (penalties[p].status !== 'ACTIVE') continue;
      if (penalties[p].teamId) guarded[penalties[p].teamId] = 'an active penalty';
    }

    var removed = [];
    var skipped = [];
    var doomed = [];
    for (var t = 0; t < targets.length; t++) {
      var guard = guarded[targets[t].id];
      if (guard) {
        skipped.push({
          teamName: targets[t].teamName,
          teamId: targets[t].id,
          reason: 'Kept because it already has ' + guard + '.'
        });
        continue;
      }
      doomed.push(targets[t]);
    }

    var now = new Date();
    var who = actor ? actor.id : 'organiser';
    var withdrawn = 0;
    if (doomed.length) {
      var seats = readMatchTeams_();
      var seatSheet = matchTeamSheet_();
      for (var s = 0; s < seats.length; s++) {
        if (seats[s].state !== 'ACTIVE') continue;
        var held = false;
        for (var d = 0; d < doomed.length; d++) {
          if (doomed[d].id === seats[s].teamId) held = true;
        }
        if (!held) continue;
        seatSheet.getRange(seats[s].row, MATCH_TEAM_COL.STATE).setValue('WITHDRAWN');
        seatSheet.getRange(seats[s].row, MATCH_TEAM_COL.ASSIGNED).setValue(now);
        seatSheet.getRange(seats[s].row, MATCH_TEAM_COL.ASSIGNED_BY).setValue(who);
        withdrawn++;
      }
    }

    /* Bottom-up, so deleting one row never shifts the next row's number. */
    doomed.sort(function (a, b) { return b.row - a.row; });
    for (var k = 0; k < doomed.length; k++) {
      sheet.deleteRow(doomed[k].row);
      removed.push({ teamName: doomed[k].teamName, teamId: doomed[k].id, status: doomed[k].status });
      orgAudit_(actor, 'team-cleanup', doomed[k].id,
        (doomed[k].teamName || '') + ' · ' + doomed[k].status + ' · ' + reason, 'removed');
    }
    removed.reverse();

    orgAudit_(actor, 'team-cleanup', 'registrations',
      removed.length + ' removed, ' + skipped.length + ' kept, ' + withdrawn + ' seats withdrawn · ' + reason, 'ok');

    return {
      ok: true,
      removed: removed,
      skipped: skipped,
      removedCount: removed.length,
      seatCount: withdrawn,
      remaining: records.length - removed.length,
      message: removed.length + ' registration' + (removed.length === 1 ? '' : 's') + ' removed.' +
        (skipped.length ? ' ' + skipped.length + ' kept: they already have results or penalties.' : '')
    };
  } finally {
    lock.releaseLock();
  }
}

function activeMatchTeamIds_(matchId, room) {
  var list = readMatchTeams_();
  var out = [];
  for (var i = 0; i < list.length; i++) {
    if (list[i].matchId !== matchId || list[i].state !== 'ACTIVE' || !list[i].teamId) continue;
    if (room && list[i].room !== room) continue;
    out.push(list[i].teamId);
  }
  return out;
}

/** Gives every result its room, taken from the assignment when the row is old. */
function attachResultRooms_(results, assignments) {
  for (var i = 0; i < results.length; i++) {
    if (results[i].room) continue;
    var a = assignmentFor_(assignments, results[i].matchId, results[i].teamId);
    results[i].room = a ? a.room : 'A';
  }
  return results;
}

/** Draft → Submitted → Verified → Published, for one room's result rows. */
function roomResultStatus_(rows) {
  if (!rows || !rows.length) return 'EMPTY';
  var lowest = 99;
  var order = { DRAFT: 0, APPROVED: 1, VERIFIED: 2, PUBLISHED: 3 };
  for (var i = 0; i < rows.length; i++) {
    var value = order[rows[i].status];
    if (value === undefined) value = 0;
    if (value < lowest) lowest = value;
  }
  if (lowest >= 3) return 'PUBLISHED';
  if (lowest >= 2) return 'VERIFIED';
  if (lowest >= 1) return 'APPROVED';
  return 'DRAFT';
}

/**
 * Sorts a set of result rows and numbers them #1, #2, #3 …
 * The rows are copied: a room board, a match board and a stage board all rank
 * the same underlying results, and they must not overwrite each other's ranks.
 */
function standingsFor_(rows, tie) {
  var copy = [];
  var list = rows || [];
  for (var i = 0; i < list.length; i++) {
    var clone = {};
    for (var key in list[i]) {
      if (Object.prototype.hasOwnProperty.call(list[i], key)) clone[key] = list[i][key];
    }
    copy.push(clone);
  }
  sortByTieBreakers_(copy, tie || tieBreakers_());
  for (var r = 0; r < copy.length; r++) copy[r].rank = r + 1;
  return copy;
}

/** Teams that may appear in an official board: verified or published only. */
function officialRows_(rows) {
  var out = [];
  for (var i = 0; i < rows.length; i++) {
    if (rows[i].status === 'VERIFIED' || rows[i].status === 'PUBLISHED') out.push(rows[i]);
  }
  return out;
}

/** Matches of one stage that are actually configured (1 to 6). */
function stageMatchList_(stage, matches, limit) {
  var wanted = normaliseMatchStage_(stage);
  var max = Number(limit) || configuredMatchCount_();
  var out = [];
  for (var i = 0; i < matches.length && out.length < max; i++) {
    if (matches[i].stage === wanted) out.push(matches[i]);
  }
  return out;
}

/**
 * THE cumulative board. Every other overall table is this function with a
 * different filter, so the dashboard and the public website can never disagree:
 *   - stage only            → stage overall
 *   - stage + room          → that room's overall table
 *   - no stage, all official → combined tournament overall
 * A team that did not play a match has no entry for it (null), never 0 points.
 * A cancelled match is listed but never counted and never blocks finality.
 */
function cumulativeBoard_(options) {
  var opts = options || {};
  var matches = opts.matches || [];
  var results = opts.results || [];
  var tie = opts.tie || tieBreakers_();
  var room = opts.room ? normaliseRoomCode_(opts.room) : '';
  var stage = opts.stage ? normaliseMatchStage_(opts.stage) : '';
  var stageMatches = stage
    ? stageMatchList_(stage, matches, opts.limit)
    : matches.slice(0, Number(opts.limit) || matches.length);

  var ids = [];
  var cancelled = {};
  for (var m = 0; m < stageMatches.length; m++) {
    ids.push(stageMatches[m].id);
    cancelled[stageMatches[m].id] = stageMatches[m].status === 'CANCELLED';
  }

  var teams = {};
  var order = [];
  for (var i = 0; i < results.length; i++) {
    var row = results[i];
    if (ids.indexOf(row.matchId) === -1) continue;
    if (cancelled[row.matchId]) continue;
    if (room && (row.room || 'A') !== room) continue;
    if (row.status !== 'VERIFIED' && row.status !== 'PUBLISHED') continue;
    if (!teams[row.teamId]) {
      teams[row.teamId] = {
        teamId: row.teamId, teamName: row.teamName, total: 0, kills: 0,
        placementPoints: 0, killPoints: 0, penaltyPoints: 0, matches: 0,
        bestPlacement: 0, byMatch: {}, countedMatches: {},
        room: row.room || 'A', slot: row.slot || ''
      };
      order.push(row.teamId);
    }
    var team = teams[row.teamId];
    team.teamName = team.teamName || row.teamName;
    team.total = Math.round((team.total + (Number(row.total) || 0)) * 100) / 100;
    team.kills += Number(row.kills) || 0;
    team.placementPoints += Number(row.placementPoints) || 0;
    team.killPoints += Number(row.killPoints) || 0;
    team.penaltyPoints = Math.round((team.penaltyPoints + (Number(row.penaltyPoints) || 0)) * 100) / 100;
    team.matches++;
    team.byMatch[row.matchId] = Number(row.total) || 0;
    team.countedMatches[row.matchId] = true;
    if (row.room) team.room = row.room;
    if (!team.bestPlacement || (row.placement && row.placement < team.bestPlacement)) {
      team.bestPlacement = row.placement;
    }
  }

  var rows = [];
  for (var t = 0; t < order.length; t++) rows.push(teams[order[t]]);
  sortByTieBreakers_(rows, tie);
  for (var r = 0; r < rows.length; r++) rows[r].rank = r + 1;

  var matchInfo = [];
  var pending = 0;
  var countable = 0;
  for (var k = 0; k < ids.length; k++) {
    var count = 0;
    var official = 0;
    for (var j = 0; j < results.length; j++) {
      if (results[j].matchId !== ids[k]) continue;
      if (room && (results[j].room || 'A') !== room) continue;
      count++;
      if (results[j].status === 'VERIFIED' || results[j].status === 'PUBLISHED') official++;
    }
    var isCancelled = !!cancelled[ids[k]];
    var verified = isCancelled ? false : (count > 0 && official === count);
    if (!isCancelled) {
      countable++;
      if (!verified) pending++;
    }
    matchInfo.push({ id: ids[k], results: count, official: official, verified: verified, cancelled: isCancelled });
  }

  return {
    stage: stage,
    room: room,
    matches: matchInfo,
    rows: rows,
    provisional: pending > 0,
    final: countable > 0 && pending === 0
  };
}

/** The stage board, unchanged for every existing caller. */
function stageBoard_(stage, matches, results, limit) {
  return cumulativeBoard_({ stage: stage, matches: matches, results: results, limit: limit });
}

/** One room's cumulative table for a stage. */
function roomBoard_(stage, room, matches, results, limit) {
  return cumulativeBoard_({ stage: stage, room: room, matches: matches, results: results, limit: limit });
}

/** Every room's cumulative table, keyed by stage and then room. */
function roomBoardsByStage_(stages, rooms, matches, results) {
  var out = {};
  for (var s = 0; s < stages.length; s++) {
    out[stages[s]] = {};
    for (var r = 0; r < rooms.length; r++) {
      out[stages[s]][rooms[r]] = roomBoard_(stages[s], rooms[r], matches, results,
        matchCountForStage_(stages[s]));
    }
  }
  return out;
}

/**
 * The combined tournament board: every official result of every room, added
 * once per team. `room` and `slot` come from the team's active seat, so a team
 * is never listed twice for playing in two rooms. Results from a cancelled
 * match are excluded, exactly as on every other board.
 */
function leaderboard_(results, publishedOnly, matches, assignments) {
  var list = matches || readMatches_();
  var seats = assignments || readMatchTeams_();
  var cancelled = {};
  for (var c = 0; c < list.length; c++) {
    if (list[c].status === 'CANCELLED') cancelled[list[c].id] = true;
  }

  var byTeam = {};
  var order = [];
  for (var i = 0; i < results.length; i++) {
    var row = results[i];
    if (!row.teamId || !row.matchId) continue;
    if (row.status === 'DRAFT') continue;
    if (publishedOnly && row.status !== 'PUBLISHED') continue;
    if (cancelled[row.matchId]) continue;
    var team = byTeam[row.teamId];
    if (!team) {
      team = {
        teamId: row.teamId, teamName: row.teamName, matches: 0, kills: 0, booyah: 0,
        placementPoints: 0, killPoints: 0, penaltyPoints: 0, total: 0,
        bestPlacement: 0, byMatch: {}, room: '', slot: ''
      };
      byTeam[row.teamId] = team;
      order.push(row.teamId);
    }
    team.teamName = team.teamName || row.teamName;
    team.matches++;
    if (Number(row.placement) === 1) team.booyah++;
    team.kills += Number(row.kills) || 0;
    team.placementPoints += Number(row.placementPoints) || 0;
    team.killPoints += Number(row.killPoints) || 0;
    /* Deductions are already inside row.total; this is the running display
       total, summed once per published match row. */
    team.penaltyPoints = Math.round((team.penaltyPoints + (Number(row.penaltyPoints) || 0)) * 100) / 100;
    team.total = Math.round((team.total + (Number(row.total) || 0)) * 100) / 100;
    team.byMatch[row.matchId] = Number(row.total) || 0;
    if (!team.bestPlacement || (row.placement && row.placement < team.bestPlacement)) team.bestPlacement = row.placement;
  }

  /* Room and slot are a property of the seat, not of the score. */
  for (var t = 0; t < order.length; t++) {
    var entry = byTeam[order[t]];
    var seat = null;
    for (var a = 0; a < seats.length; a++) {
      if (seats[a].teamId !== entry.teamId || seats[a].state !== 'ACTIVE') continue;
      if (!seat || String(seats[a].matchId) > String(seat.matchId)) seat = seats[a];
    }
    if (seat) {
      entry.room = seat.room || 'A';
      entry.slot = seat.slot || '';
    }
  }

  var out = [];
  for (var id2 = 0; id2 < order.length; id2++) out.push(byTeam[order[id2]]);
  sortByTieBreakers_(out, tieBreakers_());
  for (var r2 = 0; r2 < out.length; r2++) out[r2].rank = r2 + 1;
  return out;
}

function adminTournament_() {
  ensureTournamentSheets_();
  var matches = readMatches_();
  var assignments = readMatchTeams_();
  var results = attachResultRooms_(readResults_(), assignments);
  var rooms = readRooms_();
  var tie = tieBreakers_();
  var codes = matchRoomCodes_();

  var byMatchRoom = {};
  for (var i = 0; i < assignments.length; i++) {
    var a = assignments[i];
    if (a.state !== 'ACTIVE') continue;
    var key = a.matchId + '|' + a.room;
    if (!byMatchRoom[key]) byMatchRoom[key] = [];
    byMatchRoom[key].push({
      teamId: a.teamId, teamName: a.teamName, slot: a.slot, room: a.room, assignedAt: a.assignedAt
    });
  }

  var resultByMatchRoom = {};
  var countByMatch = {};
  var publishedByMatch = {};
  for (var r = 0; r < results.length; r++) {
    var rk = results[r].matchId + '|' + results[r].room;
    if (!resultByMatchRoom[rk]) resultByMatchRoom[rk] = [];
    resultByMatchRoom[rk].push(results[r]);
    countByMatch[results[r].matchId] = (countByMatch[results[r].matchId] || 0) + 1;
    if (results[r].status === 'PUBLISHED') {
      publishedByMatch[results[r].matchId] = (publishedByMatch[results[r].matchId] || 0) + 1;
    }
  }

  /* The organiser controls how many matches a stage plays. A match is visible
     when its position inside its own stage is below that stage's count, so only
     M1..Mn ever reach a dropdown. */
  var seenStage = {};
  for (var m = 0; m < matches.length; m++) {
    var stage = matches[m].stage;
    var used = seenStage[stage] || 0;
    matches[m].visible = used < matchCountForStage_(stage);
    seenStage[stage] = used + 1;
    matches[m].removable = false;
    matches[m].rooms = [];
    for (var c = 0; c < codes.length; c++) {
      var room = roomFor_(rooms, matches[m].id, codes[c]);
      var panelTeams = (byMatchRoom[matches[m].id + '|' + codes[c]] || []).slice(0);
      panelTeams.sort(function (x, y) { return x.slot - y.slot; });
      var panelResults = resultByMatchRoom[matches[m].id + '|' + codes[c]] || [];
      var publishedPanel = 0;
      for (var p = 0; p < panelResults.length; p++) {
        if (panelResults[p].status === 'PUBLISHED') publishedPanel++;
      }
      /* Each room owns its own map, start time and status; a blank stored
         value inherits the Matches row, which is how old rows behave. */
      var schedule = roomScheduleFor_(room, matches[m]);
      matches[m].rooms.push({
        room: codes[c],
        label: roomLabel_(codes[c]),
        roomId: room ? room.roomId : '',
        roomPassword: room ? room.roomPassword : '',
        hasRoom: !!(room && room.hasRoom),
        releaseAt: room ? room.releaseAt : '',
        releaseLabel: room && room.releaseLabel ? room.releaseLabel : '',
        roomReleased: !!(room && room.roomReleased),
        map: schedule.map,
        scheduledAt: schedule.scheduledAt,
        scheduledLabel: schedule.scheduledLabel,
        scheduleStatus: schedule.status,
        mapInherited: schedule.inheritedMap,
        scheduleInherited: schedule.inheritedSchedule,
        statusInherited: schedule.inheritedStatus,
        publishedAt: schedule.publishedAt,
        teams: panelTeams,
        teamCount: panelTeams.length,
        resultCount: panelResults.length,
        publishedCount: publishedPanel,
        status: roomResultStatus_(panelResults),
        leaderboard: standingsFor_(officialRows_(panelResults), tie),
        overall: roomBoard_(matches[m].stage, codes[c], matches, results,
          matchCountForStage_(matches[m].stage))
      });
    }
    // Room A stays mirrored on the match itself for older readers.
    var roomA = matches[m].rooms[0];
    if (roomA) {
      matches[m].roomId = roomA.roomId;
      matches[m].roomPassword = roomA.roomPassword;
      matches[m].hasRoom = roomA.hasRoom;
      matches[m].releaseAt = roomA.releaseAt;
      matches[m].releaseLabel = roomA.releaseLabel;
      matches[m].roomReleased = roomA.roomReleased;
    }
    matches[m].teams = [];
    for (var pc = 0; pc < matches[m].rooms.length; pc++) {
      matches[m].teams = matches[m].teams.concat(matches[m].rooms[pc].teams);
    }
    matches[m].teamCount = matches[m].teams.length;
    matches[m].resultCount = countByMatch[matches[m].id] || 0;
    matches[m].publishedCount = publishedByMatch[matches[m].id] || 0;
  }

  var matchBoards = {};
  var stageBoards = {};
  for (var b = 0; b < matches.length; b++) {
    var matchRows = [];
    for (var q = 0; q < results.length; q++) if (results[q].matchId === matches[b].id) matchRows.push(results[q]);
    matchBoards[matches[b].id] = standingsFor_(officialRows_(matchRows), tie);
  }
  for (var s = 0; s < MATCH_STAGES.length; s++) {
    stageBoards[MATCH_STAGES[s]] = stageBoard_(MATCH_STAGES[s], matches, results, matchCountForStage_(MATCH_STAGES[s]));
  }

  return {
    ok: true,
    matches: matches,
    results: results,
    rooms: codes,
    maxRooms: allRoomCodes_().length,
    roomOveralls: roomBoardsByStage_(MATCH_STAGES, codes, matches, results),
    overallBoard: leaderboard_(results, false, matches, assignments),
    qualifiers: qualifierPayload_(false),
    resultHistory: readResultHistory_({ limit: 50 }),
    matchIds: tournamentMatchIds_(),
    matchCount: configuredMatchCount_(),
    stageMatchCounts: stageMatchCounts_(),
    stages: MATCH_STAGES.slice(0),
    matchBoards: matchBoards,
    stageBoards: stageBoards,
    evidence: readEvidence_(),
    teams: adminTeams_().teams,
    leaderboard: leaderboard_(results, false, matches, assignments),
    publishedLeaderboard: leaderboard_(results, true, matches, assignments),
    placementPoints: placementPoints_(),
    killPoints: killPoints_(),
    tieBreakers: tie,
    maxTeams: maxTeams_(),
    approvedTeams: approvedTeamCount_(),
    generatedAt: new Date().toISOString()
  };
}

function readEvidence_() {
  var sheet = evidenceSheet_();
  var rows = Math.max(sheet.getLastRow() - 1, 0);
  if (!rows) return [];
  var values = sheet.getRange(2, 1, rows, EVIDENCE_HEADERS.length).getValues();
  var out = [];
  for (var i = 0; i < values.length; i++) {
    var matchId = normaliseMatchId_(values[i][EVIDENCE_COL.MATCH - 1]);
    if (!matchId) continue;
    var code = cleanText_(values[i][EVIDENCE_COL.ROOM - 1]).toUpperCase().slice(0, 1) || 'A';
    out.push({
      row: i + 2,
      matchId: matchId,
      room: code,
      label: roomLabel_(code),
      fileId: cleanText_(values[i][EVIDENCE_COL.FILE_ID - 1]),
      url: cleanText_(values[i][EVIDENCE_COL.URL - 1]),
      name: cleanText_(values[i][EVIDENCE_COL.NAME - 1]),
      mime: cleanText_(values[i][EVIDENCE_COL.MIME - 1]),
      size: Number(values[i][EVIDENCE_COL.SIZE - 1]) || 0,
      uploadedAt: tournamentIso_(values[i][EVIDENCE_COL.UPLOADED - 1]),
      uploadedBy: cleanText_(values[i][EVIDENCE_COL.UPLOADED_BY - 1]),
      stage: cleanText_(values[i][EVIDENCE_COL.STAGE - 1])
    });
  }
  return out;
}

function evidenceFor_(matchId, room) {
  var list = readEvidence_();
  for (var i = 0; i < list.length; i++) {
    if (list[i].matchId === matchId && list[i].room === room) return list[i];
  }
  return null;
}

/** One full TournamentRooms row, so a strict setValues never loses columns. */
function roomRowValues_(row, now, who) {
  return [
    row.matchId, row.room, row.roomId || '', row.roomPassword || '', row.releaseAt || '',
    row.notes || '', now, who,
    row.map || '', row.scheduledAt || '', row.status || '', row.publishedAt || ''
  ];
}

/** The effective room-scoped match details, inheriting the Matches row when a
    room has not overridden them (which is how old rows behave). */
function roomScheduleFor_(room, match) {
  var base = match || {};
  return {
    map: cleanText_(room && room.map) || cleanText_(base.map),
    scheduledAt: (room && room.scheduledAt) || cleanText_(base.scheduledAt),
    scheduledLabel: (room && room.scheduledAt)
      ? room.scheduledLabel
      : (base.scheduledLabel || 'Not scheduled'),
    status: normaliseMatchStatus_(cleanText_(room && room.status) || base.status),
    inheritedMap: !(room && room.map),
    inheritedSchedule: !(room && room.scheduledAt),
    inheritedStatus: !(room && room.status),
    publishedAt: (room && room.publishedAt) || cleanText_(base.publishedAt)
  };
}

/**
 * Saves one room: its credentials, release time and its own map, start time and
 * status. Saving Room A can never write Room B's row and vice versa. Fields the
 * caller does not send keep their stored value, so a credential save never
 * blanks a schedule and a schedule save never blanks a credential.
 */
function adminRoomSave_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  var code = normaliseRoomCode_(payload.room || 'A');
  if (!code) return { ok: false, code: 'ROOM', error: 'Choose a room.' };

  var target = roomFor_(readRooms_(), matchId, code);
  if (!target) {
    return {
      ok: false, code: 'ROOM',
      error: roomLabel_(code) + ' is not open yet. This field only needs ' +
        matchRoomCodes_().map(function (r) { return roomLabel_(r); }).join(', ') +
        '. Reload the dashboard after approving more teams.'
    };
  }

  var match = null;
  var matches = readMatches_();
  for (var i = 0; i < matches.length; i++) if (matches[i].id === matchId) match = matches[i];
  var effective = roomScheduleFor_(target, match);

  var roomId = payload.roomId === undefined ? (target.roomId || '') : cleanText_(payload.roomId).slice(0, 40);
  var roomPassword = payload.roomPassword === undefined
    ? (target.roomPassword || '') : cleanText_(payload.roomPassword).slice(0, 40);

  var releaseAt = tournamentDateTime_(target.releaseAt);
  if (payload.releaseAt !== undefined) {
    var releaseText = cleanText_(payload.releaseAt);
    releaseAt = releaseText ? tournamentDateTime_(releaseText) : null;
    if (releaseText && !releaseAt) {
      return { ok: false, code: 'DATE', error: 'The release time is not valid.' };
    }
  }
  if ((roomId || roomPassword) && (!releaseAt || isNaN(releaseAt.getTime()))) {
    return { ok: false, code: 'RELEASE', error: 'Set a release time. Credentials must never be visible early.' };
  }

  var map = payload.map === undefined ? effective.map : cleanText_(payload.map).slice(0, 40);
  var scheduledAt = effective.scheduledAt;
  if (payload.scheduledAt !== undefined) {
    var whenText = cleanText_(payload.scheduledAt);
    var when = whenText ? tournamentDateTime_(whenText) : null;
    if (whenText && !when) {
      return { ok: false, code: 'DATE', error: 'The scheduled date and time is not valid.' };
    }
    scheduledAt = when ? when.toISOString() : '';
  }
  var status = payload.status === undefined
    ? effective.status : normaliseMatchStatus_(payload.status);

  /* A room's map is locked once that room's match is live or completed. */
  var mapChanged = !!(map && effective.map && effective.map !== map);
  var locked = effective.status === 'COMPLETED' || effective.status === 'LIVE' || !!effective.publishedAt;
  if (mapChanged && locked && payload.confirmMapChange !== true) {
    return {
      ok: false, code: 'MAP',
      error: 'This room is already ' + effective.status.toLowerCase() +
        '. Tick the map confirmation to change it; the change is recorded in the audit log.'
    };
  }

  var now = new Date();
  var who = actor ? actor.id : 'organiser';
  roomSheet_().getRange(target.row, 1, 1, ROOM_HEADERS.length).setValues([roomRowValues_({
    matchId: matchId,
    room: code,
    roomId: roomId,
    roomPassword: roomId || roomPassword ? roomPassword : '',
    releaseAt: releaseAt ? releaseAt.toISOString() : '',
    notes: payload.notes === undefined ? (target.notes || '') : cleanText_(payload.notes).slice(0, 300),
    map: payload.map === undefined ? (target.map || '') : map,
    scheduledAt: payload.scheduledAt === undefined ? (target.scheduledAt || '') : scheduledAt,
    status: payload.status === undefined ? (target.status || '') : status,
    publishedAt: target.publishedAt || ''
  }, now, who)]);

  // Room A is mirrored onto the Matches tab for readers that predate rooms.
  if (code === 'A' && match) {
    var sheet = matchSheet_();
    sheet.getRange(match.row, MATCH_COL.ROOM_ID).setValue(roomId);
    sheet.getRange(match.row, MATCH_COL.ROOM_PASSWORD).setValue(roomPassword);
    sheet.getRange(match.row, MATCH_COL.RELEASE).setValue(releaseAt || '');
  }

  if (mapChanged) {
    orgAudit_(actor, 'room-map', matchId + ':' + code,
      effective.map + ' -> ' + map +
      (cleanText_(payload.mapReason) ? ' · ' + cleanText_(payload.mapReason) : ''),
      locked ? 'confirmed' : 'ok');
  }
  orgAudit_(actor, 'room-save', matchId + ':' + code,
    (roomId ? 'room id set' : 'room id cleared') +
    (releaseAt ? ' · release ' + tournamentLabel_(releaseAt) : '') +
    ' · ' + status, 'ok');
  return {
    ok: true,
    room: roomFor_(readRooms_(), matchId, code),
    message: roomLabel_(code) + ' of ' + matchId + ' saved.'
  };
}

/** 1 to 6 matches, stored once for the whole event or per stage. */
function adminMatchCountSet_(payload, actor) {
  var count = Number(payload.matchCount);
  if (!isFinite(count) || count < 1 || count > 6 || Math.round(count) !== count) {
    return { ok: false, code: 'COUNT', error: 'Choose a number of matches from 1 to 6.' };
  }
  var stage = cleanText_(payload.stage);
  if (stage) {
    var key = normaliseMatchStage_(stage);
    var map = stageMatchCounts_();
    map[key] = count;
    saveSetting_('stage_match_counts', JSON.stringify(map), actor);
    orgAudit_(actor, 'match-count', key, String(count), 'ok');
    return { ok: true, matchCount: configuredMatchCount_(), stageMatchCounts: stageMatchCounts_(), message: key + ' plays ' + count + ' match' + (count === 1 ? '' : 'es') + '.' };
  }
  saveSetting_('match_count', String(count), actor);
  orgAudit_(actor, 'match-count', 'all stages', String(count), 'ok');
  return { ok: true, matchCount: count, message: 'The tournament now plays ' + count + ' match' + (count === 1 ? '' : 'es') + '.' };
}

/**
 * Saves every result of one room in a single call: the grid the organiser
 * fills row by row is one save, so a slow script cannot leave half a room
 * written. Validated again here — the browser is never trusted.
 */
function adminRoomResultsSave_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  var code = normaliseRoomCode_(payload.room || 'A');
  if (!code) return { ok: false, code: 'ROOM', error: 'Choose a room.' };
  var rows = payload.rows && payload.rows.length !== undefined ? payload.rows : [];
  if (!rows.length) return { ok: false, code: 'EMPTY', error: 'There is nothing to save.' };

  var assignments = readMatchTeams_();
  var seated = {};
  for (var a = 0; a < assignments.length; a++) {
    if (assignments[a].state !== 'ACTIVE' || assignments[a].matchId !== matchId || assignments[a].room !== code) continue;
    seated[assignments[a].teamId] = assignments[a];
  }

  var results = readResults_();
  var existing = {};
  for (var r = 0; r < results.length; r++) {
    if (results[r].matchId !== matchId) continue;
    existing[results[r].teamId] = results[r];
  }

  var points = placementPoints_();
  var perKill = killPoints_();
  var usedPlacements = {};
  var usedTeams = {};
  var prepared = [];
  var lockNote = '';

  for (var i = 0; i < rows.length; i++) {
    var input = rows[i] || {};
    var teamId = cleanText_(input.teamId);
    if (!teamId || !seated[teamId]) {
      return { ok: false, code: 'ASSIGN', error: 'A team in that table is no longer in ' + roomLabel_(code) + '. Reload the page.' };
    }
    if (usedTeams[teamId]) {
      return { ok: false, code: 'DUP', error: 'The same team appears twice in this room.' };
    }
    usedTeams[teamId] = true;

    var placement = Number(input.placement);
    var kills = Number(input.kills);
    if (!isFinite(placement) || placement < 1 || placement > MATCH_ROOM_SIZE || Math.round(placement) !== placement) {
      return { ok: false, code: 'PLACEMENT', error: 'Placement must be a whole number from 1 to 12.' };
    }
    if (!isFinite(kills) || kills < 0 || kills > 100 || Math.round(kills) !== kills) {
      return { ok: false, code: 'KILLS', error: 'Kills must be a whole number from 0 to 100.' };
    }
    if (usedPlacements[placement]) {
      return { ok: false, code: 'PLACEMENT', error: 'Placement ' + placement + ' is used twice in ' + roomLabel_(code) + '.' };
    }
    usedPlacements[placement] = true;

    var current = existing[teamId];
    if (current && (current.status === 'VERIFIED' || current.status === 'PUBLISHED') && payload.correct !== true) {
      return {
        ok: false, code: 'CORRECTION',
        error: 'Correcting a locked result needs a confirmed correction. ' + matchId + ' ' + roomLabel_(code) + ' is ' + current.status.toLowerCase() + '.'
      };
    }
    if (current && current.status === 'PUBLISHED') lockNote = 'published';

    var placementPoints = Number(points[placement - 1]) || 0;
    var killPoints = Math.round(kills * perKill * 100) / 100;
    prepared.push({
      teamId: teamId,
      teamName: seated[teamId].teamName,
      placement: placement,
      kills: kills,
      placementPoints: placementPoints,
      killPoints: killPoints,
      total: Math.round((placementPoints + killPoints) * 100) / 100,
      previous: current ? {
        placement: current.placement, kills: current.kills,
        placementPoints: current.placementPoints, killPoints: current.killPoints,
        total: Math.round(((Number(current.placementPoints) || 0) +
          (Number(current.killPoints) || 0)) * 100) / 100,
        status: current.status
      } : null
    });
  }

  var sheet = resultSheet_();
  var now = new Date();
  var who = actor ? actor.id : 'organiser';
  var notes = cleanText_(payload.notes).slice(0, 300);
  var reason = cleanText_(payload.reason).slice(0, 300);
  for (var p = 0; p < prepared.length; p++) {
    var row = prepared[p];
    var target = existing[row.teamId];
    var values = [matchId, row.teamId, row.teamName, row.placement, row.kills,
      row.placementPoints, row.killPoints, row.total, 'DRAFT', notes, now, who, '', code];
    if (target) sheet.getRange(target.row, 1, 1, RESULT_HEADERS.length).setValues([values]);
    else sheet.appendRow(values);
    if (row.previous && (row.previous.placement !== row.placement || row.previous.kills !== row.kills)) {
      /* The overwritten values are kept in their own tab before anything else
         can happen, so a correction never destroys the previous result. */
      writeResultHistory_({
        matchId: matchId, room: code, teamId: row.teamId, teamName: row.teamName,
        oldPlacement: row.previous.placement, oldKills: row.previous.kills,
        oldPlacementPoints: row.previous.placementPoints, oldKillPoints: row.previous.killPoints,
        oldTotal: row.previous.total, oldStatus: row.previous.status,
        newPlacement: row.placement, newKills: row.kills,
        newPlacementPoints: row.placementPoints, newKillPoints: row.killPoints,
        newTotal: row.total, newStatus: 'DRAFT', reason: reason
      }, actor);
      orgAudit_(actor, 'result-correct', matchId + ':' + code + ':' + row.teamId,
        'was P' + row.previous.placement + ' / ' + row.previous.kills + ' kills (' + row.previous.total + ' pts, ' + row.previous.status + ')' +
        ' → P' + row.placement + ' / ' + row.kills + ' kills (' + row.total + ' pts)' +
        (reason ? ' · ' + reason : ''), 'ok');
    }
  }

  orgAudit_(actor, 'room-result-save', matchId + ':' + code, prepared.length + ' row(s)', 'ok');
  return {
    ok: true,
    saved: prepared.length,
    message: prepared.length + ' result(s) saved for ' + matchId + ' ' + roomLabel_(code) + ' as draft.' +
      (lockNote ? ' The earlier published version stays in the audit trail.' : '')
  };
}

/** Moves one room's results along Draft → Submitted → Verified → Published. */
function adminRoomResultStatus_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  var code = normaliseRoomCode_(payload.room || 'A');
  if (!code) return { ok: false, code: 'ROOM', error: 'Choose a room.' };
  var status = cleanText_(payload.status).toUpperCase();
  if (status === 'SUBMITTED') status = 'APPROVED';
  if (status === 'VERIFIED') status = 'VERIFIED';
  if (RESULT_STATUSES.indexOf(status) === -1) {
    return { ok: false, code: 'STATUS', error: 'Unknown result status.' };
  }

  var assignments = readMatchTeams_();
  var results = attachResultRooms_(readResults_(), assignments);
  var rows = [];
  for (var i = 0; i < results.length; i++) {
    if (results[i].matchId === matchId && (results[i].room || 'A') === code) rows.push(results[i]);
  }
  if (!rows.length) return { ok: false, code: 'EMPTY', error: 'Enter results for ' + roomLabel_(code) + ' first.' };
  if (status === 'PUBLISHED') {
    for (var d = 0; d < rows.length; d++) {
      if (rows[d].status === 'DRAFT') {
        return { ok: false, code: 'DRAFTS', error: 'Submit ' + roomLabel_(code) + ' results before publishing them.' };
      }
    }
  }

  var sheet = resultSheet_();
  var now = new Date();
  var touched = 0;
  for (var r = 0; r < rows.length; r++) {
    /* Published is terminal: submitting or verifying a room must never quietly
       take a published result off the website. Unpublishing is its own action. */
    if (rows[r].status === 'PUBLISHED' && status !== 'PUBLISHED' && payload.unpublish !== true) continue;
    sheet.getRange(rows[r].row, RESULT_COL.STATUS).setValue(status);
    sheet.getRange(rows[r].row, RESULT_COL.ROOM).setValue(code);
    if (status === 'PUBLISHED') sheet.getRange(rows[r].row, RESULT_COL.PUBLISHED).setValue(now);
    touched++;
  }
  if (!touched) {
    return { ok: false, code: 'EMPTY', error: 'Every result in ' + roomLabel_(code) + ' is already published.' };
  }
  orgAudit_(actor, 'room-result-status', matchId + ':' + code, status + ' · ' + rows.length + ' row(s)', 'ok');
  return { ok: true, status: status, message: matchId + ' ' + roomLabel_(code) + ' results are ' + status.toLowerCase() + '.' };
}

/**
 * Attaches a referee photo to one room's result submission. Optional, and only
 * images are accepted. The bytes go to Drive; the sheet keeps the reference.
 */
function adminResultEvidence_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  var code = normaliseRoomCode_(payload.room || 'A');
  if (!code) return { ok: false, code: 'ROOM', error: 'Choose a room.' };
  var mime = cleanText_(payload.mimeType).toLowerCase();
  var allowed = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp' };
  if (!allowed[mime]) return { ok: false, code: 'TYPE', error: 'Evidence must be a PNG, JPEG or WebP image.' };
  var data = cleanText_(payload.dataBase64);
  if (!data) return { ok: false, code: 'FILE', error: 'The image did not arrive. Try choosing it again.' };
  var limit = CONFIG.EVIDENCE_MAX_BYTES || 1572864;
  // Size is judged from the encoded length before decoding, so an oversized
  // upload is refused without ever being decoded.
  if (Math.floor((data.length * 3) / 4) > limit + 3) {
    return { ok: false, code: 'SIZE', error: 'Evidence must be 1.5 MB or smaller.' };
  }
  var bytes;
  try { bytes = Utilities.base64Decode(data); } catch (error) {
    return { ok: false, code: 'FILE', error: 'The image could not be read.' };
  }
  if (bytes.length > limit) {
    return { ok: false, code: 'SIZE', error: 'Evidence must be 1.5 MB or smaller.' };
  }
  if (typeof DriveApp === 'undefined') {
    return { ok: false, code: 'DRIVE', error: 'Evidence storage is not available here.' };
  }

  var match = null;
  var matches = readMatches_();
  for (var i = 0; i < matches.length; i++) if (matches[i].id === matchId) match = matches[i];
  var name = 'evidence-' + matchId + '-room-' + code + '-' + new Date().getTime() + '.' + allowed[mime];
  var file;
  try {
    var folder;
    var folders = DriveApp.getFoldersByName(CONFIG.EVIDENCE_FOLDER || 'QQGPT Referee Evidence');
    folder = folders.hasNext() ? folders.next() : DriveApp.createFolder(CONFIG.EVIDENCE_FOLDER || 'QQGPT Referee Evidence');
    file = folder.createFile(Utilities.newBlob(bytes, mime, name));
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (ignored) {}
  } catch (error) {
    return { ok: false, code: 'DRIVE', error: 'The evidence could not be saved: ' + messageOf_(error) };
  }

  var url = 'https://drive.google.com/file/d/' + file.getId() + '/view';
  var sheet = evidenceSheet_();
  var existing = evidenceFor_(matchId, code);
  var now = new Date();
  var who = actor ? actor.id : 'organiser';
  var values = [matchId, code, file.getId(), url, name, mime, bytes.length, now, who,
    match ? match.stage : 'QUALIFIER'];
  if (existing) sheet.getRange(existing.row, 1, 1, EVIDENCE_HEADERS.length).setValues([values]);
  else sheet.appendRow(values);

  orgAudit_(actor, 'result-evidence', matchId + ':' + code, name, 'ok');
  return { ok: true, evidence: evidenceFor_(matchId, code), message: 'Referee photo attached to ' + matchId + ' ' + roomLabel_(code) + '.' };
}

function adminMatchSave_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match room.' };

  var map = cleanText_(payload.map).slice(0, 40);
  var status = normaliseMatchStatus_(payload.status);
  var scheduledAt = cleanText_(payload.scheduledAt) ? tournamentDateTime_(payload.scheduledAt) : null;
  if (cleanText_(payload.scheduledAt) && !scheduledAt) {
    return { ok: false, code: 'DATE', error: 'The scheduled date and time is not valid.' };
  }

  var sheet = matchSheet_();
  var matches = readMatches_();
  var target = null;
  for (var i = 0; i < matches.length; i++) if (matches[i].id === matchId) target = matches[i];
  if (!target) return { ok: false, code: 'MATCH', error: 'That match row is missing. Reload the dashboard.' };

  /* Credentials belong to a room, not to a match. They are only touched when
     the caller actually sends the fields, so saving a new schedule cannot
     wipe Room A's Room ID and password. Room A is mirrored onto this row for
     readers that predate rooms. */
  var credentialFields = payload.roomId !== undefined || payload.roomPassword !== undefined ||
    payload.releaseAt !== undefined;
  var roomARow = roomFor_(readRooms_(), matchId, 'A');
  var roomId;
  var roomPassword;
  var releaseAt;
  if (credentialFields) {
    roomId = cleanText_(payload.roomId).slice(0, 40);
    roomPassword = cleanText_(payload.roomPassword).slice(0, 40);
    releaseAt = cleanText_(payload.releaseAt) ? tournamentDateTime_(payload.releaseAt) : null;
    if (cleanText_(payload.releaseAt) && !releaseAt) {
      return { ok: false, code: 'DATE', error: 'The room release time is not valid.' };
    }
    if ((roomId || roomPassword) && !releaseAt) {
      return { ok: false, code: 'RELEASE', error: 'Set a room release time. Credentials must never be visible early.' };
    }
  } else {
    roomId = roomARow ? roomARow.roomId : target.roomId;
    roomPassword = roomARow ? roomARow.roomPassword : target.roomPassword;
    releaseAt = tournamentDateTime_(roomARow && roomARow.releaseAt ? roomARow.releaseAt : target.releaseAt);
  }
  var notes = cleanText_(payload.notes).slice(0, 500);

  var stage = normaliseMatchStage_(payload.stage || target.stage || 'QUALIFIER');
  var room = cleanText_(payload.roomLabel !== undefined ? payload.roomLabel : target.room).slice(0, 20);

  /* A map may be changed while a match is still being planned. Once it is live
     or completed the change needs a deliberate confirmation, and either way the
     before/after is written to the audit log. */
  var mapChanged = !!(map && cleanText_(target.map) && cleanText_(target.map) !== map);
  var mapLocked = target.status === 'COMPLETED' || target.status === 'LIVE' || !!target.publishedAt;
  if (mapChanged && mapLocked && payload.confirmMapChange !== true) {
    return {
      ok: false, code: 'MAP',
      error: 'This match is already ' + (target.status === 'COMPLETED' ? 'completed' : 'live') +
        '. Tick the map confirmation to change it; the change is recorded in the audit log.'
    };
  }

  var now = new Date();
  var who = actor ? actor.id : 'organiser';
  sheet.getRange(target.row, 1, 1, MATCH_HEADERS.length).setValues([[
    matchId, target.no || Number(matchId.slice(1)), map, scheduledAt || '', status,
    roomId, roomPassword, releaseAt || '', notes, now, who,
    status === 'COMPLETED' && !target.publishedAt ? now : (target.publishedAt || ''),
    stage, room
  ]]);

  if (credentialFields && roomARow) {
    roomSheet_().getRange(roomARow.row, 1, 1, ROOM_HEADERS.length).setValues([roomRowValues_({
      matchId: matchId, room: 'A', roomId: roomId, roomPassword: roomPassword,
      releaseAt: releaseAt ? releaseAt.toISOString() : '', notes: roomARow.notes || '',
      map: roomARow.map || '', scheduledAt: roomARow.scheduledAt || '',
      status: roomARow.status || '', publishedAt: roomARow.publishedAt || ''
    }, now, who)]);
  }

  var fresh = null;
  var all = readMatches_();
  for (var m = 0; m < all.length; m++) if (all[m].id === matchId) fresh = all[m];

  orgAudit_(actor, 'match-save', matchId,
    (map ? map + ' · ' : '') + (scheduledAt ? tournamentLabel_(scheduledAt) : 'no time') + ' · ' + status,
    'ok');

  if (mapChanged) {
    orgAudit_(actor, 'match-map', matchId,
      cleanText_(target.map) + ' -> ' + map +
      (cleanText_(payload.mapReason) ? ' · ' + cleanText_(payload.mapReason) : ''),
      mapLocked ? 'confirmed' : 'ok');
  }

  // Notifications are best-effort and never undo a saved match.
  try {
    var teamIds = activeMatchTeamIds_(matchId);
    if (scheduledAt && teamIds.length) {
      var type = target.scheduledAt && target.scheduledAt !== scheduledAt.toISOString()
        ? 'MATCH_RESCHEDULED' : 'MATCH_SCHEDULED';
      queueMatchNotifications_(type, fresh, teamIds,
        matchScheduleMessage_(fresh), 'schedule|' + scheduledAt.toISOString());
    }
    if (roomId && releaseAt && releaseAt.getTime() <= now.getTime() && teamIds.length) {
      queueMatchNotifications_('ROOM_DETAILS', fresh, teamIds,
        roomDetailsMessage_(fresh), 'room|' + releaseAt.toISOString());
    }
  } catch (error) {
    console.error('Match notification failed: ' + messageOf_(error));
  }

  return { ok: true, match: fresh, message: 'Match saved.' };
}

/** The matches the organiser is actually playing (1 to 6 per stage). */
function visibleMatchIds_() {
  var matches = readMatches_();
  var seen = {};
  var out = [];
  for (var i = 0; i < matches.length; i++) {
    var stage = matches[i].stage;
    var used = seen[stage] || 0;
    seen[stage] = used + 1;
    if (used >= matchCountForStage_(stage)) continue;
    out.push(matches[i].id);
  }
  return out;
}

/**
 * Validates one seat without writing anything, so a multi-match assignment or a
 * transfer can be checked as a whole before the first row changes.
 */
function seatPlan_(list, matchId, teamId, code, slot, allowMove) {
  var activeCount = 0;
  var slotTaken = {};
  var live = null;
  var reusable = null;
  for (var i = 0; i < list.length; i++) {
    var row = list[i];
    if (row.matchId !== matchId) continue;
    if (row.state === 'ACTIVE') {
      if (row.teamId === teamId) live = row;
      if (row.room !== code) continue;
      activeCount++;
      slotTaken[row.slot] = row.teamId;
    } else if (row.teamId === teamId && !reusable) {
      reusable = row;
    }
  }

  var wanted = Number(slot) || 0;
  if (wanted && (wanted < 1 || wanted > MATCH_ROOM_SIZE || Math.round(wanted) !== wanted)) {
    return { ok: false, code: 'SLOT', error: 'Choose a whole slot number from 1 to 12.' };
  }

  if (live && live.room === code && (!wanted || Number(wanted) === Number(live.slot))) {
    return { ok: true, unchanged: true, seat: { room: code, slot: live.slot } };
  }
  if (live && !allowMove) {
    return {
      ok: false, code: 'ALREADY', already: true, transfer: true, matchId: matchId, teamId: teamId,
      room: live.room, slot: live.slot,
      error: 'This team is already assigned to ' + roomLabel_(live.room) + ' — Slot ' + live.slot + '.',
      hint: 'Use Transfer to move it; the old seat stays in the history.'
    };
  }

  /* A taken slot is reported before a full room: it is the more useful answer. */
  if (wanted) {
    var holder = slotTaken[wanted];
    if (holder && holder !== teamId) {
      return { ok: false, code: 'SLOT', error: 'Slot ' + wanted + ' is already taken in ' + roomLabel_(code) + '.' };
    }
  }

  /* A team already seated in this room counts once, not twice. */
  var occupied = activeCount - (live && live.room === code ? 1 : 0);
  if (occupied >= MATCH_ROOM_SIZE) {
    return { ok: false, code: 'FULL', error: roomLabel_(code) + ' already holds 12 teams.' };
  }

  if (!wanted) {
    for (var s = 1; s <= MATCH_ROOM_SIZE; s++) {
      if (!slotTaken[s] || slotTaken[s] === teamId) { wanted = s; break; }
    }
  }
  if (!wanted) return { ok: false, code: 'FULL', error: roomLabel_(code) + ' has no free slot.' };

  return {
    ok: true,
    seat: { room: code, slot: wanted },
    live: live,
    reusable: reusable,
    moved: !!(live && (live.room !== code || Number(live.slot) !== Number(wanted)))
  };
}

/** Writes a validated seat. A previous seat is withdrawn, never deleted. */
function applySeatPlan_(plan, matchId, teamId, teamName, now, who) {
  var sheet = matchTeamSheet_();
  if (plan.live) sheet.getRange(plan.live.row, MATCH_TEAM_COL.STATE).setValue('WITHDRAWN');
  var values = [matchId, teamId, teamName, plan.seat.slot, now, who, 'ACTIVE', plan.seat.room];
  if (plan.reusable && !plan.live) {
    sheet.getRange(plan.reusable.row, 1, 1, MATCH_TEAM_HEADERS.length).setValues([values]);
  } else {
    sheet.appendRow(values);
  }
}

function adminMatchAssign_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  var teamId = cleanText_(payload.teamId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  if (!teamId) return { ok: false, code: 'TEAM', error: 'Choose a team.' };

  var record = tournamentTeam_(teamId);
  if (!record) return { ok: false, code: 'TEAM', error: 'That team is not in the registration sheet.' };
  if (record.status !== 'APPROVED') {
    return { ok: false, code: 'STATUS', error: 'Only an approved team can be assigned to a match.' };
  }

  var code = normaliseRoomCode_(payload.room || 'A');
  if (!code) return { ok: false, code: 'ROOM', error: 'Choose a room.' };
  var openRooms = matchRoomCodes_();
  if (openRooms.indexOf(code) === -1) {
    return {
      ok: false, code: 'ROOM',
      error: roomLabel_(code) + ' is not open yet. This field only needs ' +
        openRooms.map(function (r) { return roomLabel_(r); }).join(', ') + '.'
    };
  }

  /* One call can seat the team in every configured match (the default policy:
     same room and slot for M1-M6), or in the one match that was picked. */
  var targets = payload.allMatches === true ? visibleMatchIds_() : [matchId];
  if (!targets.length) return { ok: false, code: 'MATCH', error: 'Choose a match.' };

  var list = readMatchTeams_();
  var plans = [];
  for (var t = 0; t < targets.length; t++) {
    var plan = seatPlan_(list, targets[t], teamId, code, payload.slot, payload.move === true);
    if (!plan.ok) {
      if (payload.allMatches === true) plan.error = targets[t] + ': ' + plan.error;
      return plan;
    }
    plans.push({ matchId: targets[t], plan: plan });
  }

  var now = new Date();
  var who = actor ? actor.id : 'organiser';
  var created = [];
  for (var p = 0; p < plans.length; p++) {
    if (plans[p].plan.unchanged) continue;
    applySeatPlan_(plans[p].plan, plans[p].matchId, teamId, record.teamName, now, who);
    created.push(plans[p].matchId + ' slot ' + plans[p].plan.seat.slot);
  }

  orgAudit_(actor, 'match-assign', matchId + ':' + teamId,
    record.teamName + ' · ' + roomLabel_(code) + ' slot ' + plans[0].plan.seat.slot +
    (created.length > 1 ? ' · ' + created.length + ' matches' : ''), 'ok');

  try {
    var match = null;
    var matches = readMatches_();
    for (var m = 0; m < matches.length; m++) if (matches[m].id === matchId) match = matches[m];
    if (match && match.scheduledAt) {
      queueMatchNotifications_('MATCH_SCHEDULED', match, [teamId],
        matchScheduleMessage_(match), 'schedule|' + match.scheduledAt);
    }
  } catch (error) {
    console.error('Assignment notification failed: ' + messageOf_(error));
  }

  return {
    ok: true, matchId: matchId, teamId: teamId, room: code, slot: plans[0].plan.seat.slot,
    matches: targets, seats: created,
    message: record.teamName + ' added to ' + roomLabel_(code) + ' — Slot ' + plans[0].plan.seat.slot +
      (created.length > 1 ? ' in ' + created.length + ' matches' : ' of ' + matchId) + '.'
  };
}

function adminMatchUnassign_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  var teamId = cleanText_(payload.teamId);
  if (!matchId || !teamId) return { ok: false, code: 'INPUT', error: 'Choose a match and a team.' };
  var wanted = cleanText_(payload.room) ? normaliseRoomCode_(payload.room) : '';
  var list = readMatchTeams_();
  var target = null;
  for (var i = 0; i < list.length; i++) {
    if (list[i].matchId !== matchId || list[i].teamId !== teamId || list[i].state !== 'ACTIVE') continue;
    if (wanted && list[i].room !== wanted) continue;
    target = list[i];
  }
  if (!target) return { ok: false, code: 'NOT_FOUND', error: 'That team is not assigned to this match.' };

  matchTeamSheet_().getRange(target.row, MATCH_TEAM_COL.STATE).setValue('WITHDRAWN');
  orgAudit_(actor, 'match-unassign', matchId + ':' + teamId, target.teamName + ' withdrawn from ' + roomLabel_(target.room), 'ok');
  return { ok: true, room: target.room, message: target.teamName + ' removed from ' + matchId + ' ' + roomLabel_(target.room) + '.' };
}

/**
 * One safe room transfer. The old seat is withdrawn (never deleted or edited),
 * a new active seat is written, and the move is audited with who, when and why.
 * Stored results are untouched: a result already recorded in a room stays in
 * that room, because Points and Room are copied onto the result row when it is
 * saved.
 */
function adminRoomTransfer_(payload, actor) {
  var teamId = cleanText_(payload.teamId);
  if (!teamId) return { ok: false, code: 'TEAM', error: 'Choose a team.' };
  var record = tournamentTeam_(teamId);
  if (!record) return { ok: false, code: 'TEAM', error: 'That team is not in the registration sheet.' };

  var reason = cleanText_(payload.reason).slice(0, 300);
  if (reason.length < 3) {
    return { ok: false, code: 'REASON', error: 'Write why this team is being moved. The reason is kept in the audit log.' };
  }

  var code = normaliseRoomCode_(payload.room);
  if (!code) return { ok: false, code: 'ROOM', error: 'Choose the destination room.' };
  var openRooms = matchRoomCodes_();
  if (openRooms.indexOf(code) === -1) {
    return { ok: false, code: 'ROOM', error: roomLabel_(code) + ' is not open in this tournament.' };
  }

  var list = readMatchTeams_();
  var targets = [];
  var fromRooms = {};
  if (payload.allMatches === true) {
    for (var i = 0; i < list.length; i++) {
      if (list[i].teamId !== teamId || list[i].state !== 'ACTIVE') continue;
      if (targets.indexOf(list[i].matchId) === -1) targets.push(list[i].matchId);
      fromRooms[list[i].room] = true;
    }
    if (!targets.length) {
      return { ok: false, code: 'NOSOURCE', error: 'This team has no seat to move. Assign it first.' };
    }
    targets.sort();
  } else {
    var matchId = normaliseMatchId_(payload.matchId);
    if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
    targets = [matchId];
    for (var s = 0; s < list.length; s++) {
      if (list[s].matchId === matchId && list[s].teamId === teamId && list[s].state === 'ACTIVE') {
        fromRooms[list[s].room] = true;
      }
    }
  }

  var plans = [];
  for (var t = 0; t < targets.length; t++) {
    var plan = seatPlan_(list, targets[t], teamId, code, payload.slot, true);
    if (!plan.ok) {
      plan.error = targets[t] + ': ' + plan.error;
      return plan;
    }
    if (!plan.live) {
      return {
        ok: false, code: 'NOSOURCE',
        error: targets[t] + ': this team has no seat there to move. Assign it first.'
      };
    }
    plans.push({ matchId: targets[t], plan: plan });
  }

  var now = new Date();
  var who = actor ? actor.id : 'organiser';
  var from = Object.keys(fromRooms).sort().join('');
  for (var p = 0; p < plans.length; p++) {
    applySeatPlan_(plans[p].plan, plans[p].matchId, teamId, record.teamName, now, who);
  }

  orgAudit_(actor, 'room-transfer', teamId + ':' + plans.map(function (item) { return item.matchId; }).join(','),
    record.teamName + ' · ' + (from || '?') + ' -> ' + code + ' slot ' + plans[0].plan.seat.slot +
    ' · ' + reason, 'ok');

  return {
    ok: true, teamId: teamId, from: from, room: code, slot: plans[0].plan.seat.slot,
    matches: targets,
    message: record.teamName + ' moved to ' + roomLabel_(code) + ' — Slot ' +
      plans[0].plan.seat.slot + '. The previous seat stays in the assignment history.'
  };
}

/**
 * Fills every empty seat from the approved team list, in name order: Room A from
 * slot 1, then Room B, and so on. It never moves a team that already has a seat
 * and never fills a room beyond 12. The allocation is chosen once and copied to
 * every configured match, so a team keeps the same room and slot for M1-M6.
 */
function adminRoomAutoAssign_(payload, actor) {
  var allMatches = payload.allMatches !== false;
  var targets = allMatches ? visibleMatchIds_() : [normaliseMatchId_(payload.matchId)];
  if (!targets.length || !targets[0]) return { ok: false, code: 'MATCH', error: 'Choose a match.' };

  var teams = adminTeams_().teams.filter(function (team) { return team.status === 'APPROVED'; });
  if (!teams.length) return { ok: false, code: 'EMPTY', error: 'There is no approved team to seat yet.' };
  teams.sort(function (a, b) { return a.teamName.localeCompare(b.teamName); });

  var list = readMatchTeams_();
  var rooms = matchRoomCodes_();
  var first = targets[0];
  var occupancy = {};
  var seated = {};
  for (var r = 0; r < rooms.length; r++) occupancy[rooms[r]] = { count: 0, slots: {} };
  for (var i = 0; i < list.length; i++) {
    if (list[i].matchId !== first || list[i].state !== 'ACTIVE') continue;
    if (!occupancy[list[i].room]) occupancy[list[i].room] = { count: 0, slots: {} };
    occupancy[list[i].room].count++;
    occupancy[list[i].room].slots[list[i].slot] = true;
    seated[list[i].teamId] = true;
  }

  /* Seats that already exist in the first match are part of the plan, so
     "copy to every match" still works when the first match is already full. */
  var existingSeats = [];
  for (var e = 0; e < list.length; e++) {
    if (list[e].matchId !== first || list[e].state !== 'ACTIVE') continue;
    existingSeats.push({ teamId: list[e].teamId, teamName: list[e].teamName, room: list[e].room, slot: list[e].slot });
  }

  var allocation = [];
  var full = 0;
  for (var t = 0; t < teams.length; t++) {
    if (seated[teams[t].id]) continue;
    var placed = null;
    for (var c = 0; c < rooms.length && !placed; c++) {
      var roomState = occupancy[rooms[c]];
      if (!roomState || roomState.count >= MATCH_ROOM_SIZE) continue;
      for (var slot = 1; slot <= MATCH_ROOM_SIZE; slot++) {
        if (roomState.slots[slot]) continue;
        placed = { room: rooms[c], slot: slot };
        break;
      }
    }
    if (!placed) { full++; continue; }
    occupancy[placed.room].count++;
    occupancy[placed.room].slots[placed.slot] = true;
    allocation.push({ teamId: teams[t].id, teamName: teams[t].teamName, room: placed.room, slot: placed.slot });
  }

  var copySeats = existingSeats.concat(allocation);
  if (!allocation.length && (targets.length === 1 || !copySeats.length)) {
    return { ok: false, code: 'EMPTY', error: 'Every approved team already has a seat in ' + first + '.' };
  }

  var now = new Date();
  var who = actor ? actor.id : 'organiser';
  var copied = 0;
  var conflicts = [];
  for (var a = 0; a < allocation.length; a++) {
    var seat = allocation[a];
    applySeatPlan_({ seat: { room: seat.room, slot: seat.slot } }, first, seat.teamId, seat.teamName, now, who);
  }
  /* The chosen room and slot are copied to every other configured match, so a
     team keeps the same seat from M1 to M6. A taken seat is reported, never
     silently reassigned. */
  for (var cp = 0; cp < copySeats.length && targets.length > 1; cp++) {
    var copy = copySeats[cp];
    for (var m = 1; m < targets.length; m++) {
      var plan = seatPlan_(list, targets[m], copy.teamId, copy.room, copy.slot, false);
      if (!plan.ok) { conflicts.push(targets[m] + ' ' + roomLabel_(copy.room) + ' slot ' + copy.slot + ': ' + plan.error); continue; }
      if (plan.unchanged) continue;
      applySeatPlan_(plan, targets[m], copy.teamId, copy.teamName, now, who);
      copied++;
    }
  }

  orgAudit_(actor, 'room-auto-assign', first + ':' + allocation.length,
    allocation.length + ' team(s) seated across ' + rooms.length + ' room(s)' +
    (copied ? ' · copied to ' + targets.length + ' match(es)' : ''), 'ok');

  var counts = {};
  for (var q = 0; q < rooms.length; q++) counts[rooms[q]] = occupancy[rooms[q]] ? occupancy[rooms[q]].count : 0;

  return {
    ok: true,
    seated: allocation.length,
    unseated: full,
    rooms: rooms,
    counts: counts,
    matches: targets,
    copied: copied,
    conflicts: conflicts,
    message: allocation.length + ' team(s) seated' +
      (full ? ', ' + full + ' still waiting for a free slot' : '') +
      (conflicts.length ? '. ' + conflicts.length + ' match seat(s) were already taken.' : '.')
  };
}

function adminResultSave_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  var teamId = cleanText_(payload.teamId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  if (!teamId) return { ok: false, code: 'TEAM', error: 'Choose a team.' };

  var assignments = readMatchTeams_();
  var seat = assignmentFor_(assignments, matchId, teamId);
  if (!seat) {
    return { ok: false, code: 'ASSIGN', error: 'Assign that team to the match before entering a result.' };
  }
  var code = normaliseRoomCode_(payload.room || seat.room) || seat.room || 'A';
  if (seat.room !== code) {
    return { ok: false, code: 'ROOM', error: 'That team sits in ' + roomLabel_(seat.room) + ', not ' + roomLabel_(code) + '.' };
  }
  var record = tournamentTeam_(teamId);
  if (!record) return { ok: false, code: 'TEAM', error: 'That team is not in the registration sheet.' };

  var placement = Number(payload.placement);
  var kills = Number(payload.kills);
  if (!isFinite(placement) || placement < 1 || placement > MATCH_ROOM_SIZE || Math.round(placement) !== placement) {
    return { ok: false, code: 'PLACEMENT', error: 'Placement must be a whole number from 1 to 12.' };
  }
  if (!isFinite(kills) || kills < 0 || kills > 100 || Math.round(kills) !== kills) {
    return { ok: false, code: 'KILLS', error: 'Kills must be a whole number from 0 to 100.' };
  }

  var results = attachResultRooms_(readResults_(), assignments);
  var existing = null;
  for (var i = 0; i < results.length; i++) {
    if (results[i].matchId !== matchId) continue;
    if (results[i].teamId === teamId) {
      existing = results[i];
      continue;
    }
    /* Placements only clash inside one room: Room A's 1st and Room B's 1st are
       both legitimate. */
    if ((results[i].room || 'A') === code && Number(results[i].placement) === placement) {
      return { ok: false, code: 'PLACEMENT', error: 'Placement ' + placement + ' is already used in ' + roomLabel_(code) + ' by ' + results[i].teamName + '.' };
    }
  }

  var points = placementPoints_();
  var placementPoints = Number(points[placement - 1]) || 0;
  var killPoints = Math.round(kills * killPoints_() * 100) / 100;
  var total = Math.round((placementPoints + killPoints) * 100) / 100;
  var now = new Date();
  var who = actor ? actor.id : 'organiser';
  var notes = cleanText_(payload.notes).slice(0, 300);
  var row = [matchId, teamId, record.teamName, placement, kills, placementPoints, killPoints, total, 'DRAFT', notes, now, who, '', code];

  if (existing) {
    if (Number(existing.placement) !== placement || Number(existing.kills) !== kills) {
      writeResultHistory_({
        matchId: matchId, room: code, teamId: teamId, teamName: record.teamName,
        oldPlacement: existing.placement, oldKills: existing.kills,
        oldPlacementPoints: existing.placementPoints, oldKillPoints: existing.killPoints,
        oldTotal: Math.round(((Number(existing.placementPoints) || 0) +
          (Number(existing.killPoints) || 0)) * 100) / 100,
        oldStatus: existing.status,
        newPlacement: placement, newKills: kills,
        newPlacementPoints: placementPoints, newKillPoints: killPoints,
        newTotal: total, newStatus: 'DRAFT',
        reason: cleanText_(payload.reason).slice(0, 300)
      }, actor);
    }
    resultSheet_().getRange(existing.row, 1, 1, RESULT_HEADERS.length).setValues([row]);
  } else {
    resultSheet_().appendRow(row);
  }

  orgAudit_(actor, 'result-save', matchId + ':' + teamId,
    'P' + placement + ' · ' + kills + ' kills · ' + total + ' pts', 'ok');

  var fresh = null;
  var all = readResults_();
  for (var r = 0; r < all.length; r++) if (all[r].matchId === matchId && all[r].teamId === teamId) fresh = all[r];
  return { ok: true, result: fresh, message: 'Result saved as draft.' };
}

function adminResultApprove_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  var teamId = cleanText_(payload.teamId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  var sheet = resultSheet_();
  var results = readResults_();
  var count = 0;
  for (var i = 0; i < results.length; i++) {
    var row = results[i];
    if (row.matchId !== matchId || row.status === 'PUBLISHED') continue;
    if (teamId && row.teamId !== teamId) continue;
    sheet.getRange(row.row, RESULT_COL.STATUS).setValue('APPROVED');
    count++;
  }
  if (!count) return { ok: false, code: 'EMPTY', error: 'There are no draft results to approve.' };
  orgAudit_(actor, 'result-approve', matchId, count + ' result(s) approved', 'ok');
  return { ok: true, approved: count, message: count + ' result(s) approved.' };
}

function adminResultPublish_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  var results = readResults_();
  var rows = [];
  for (var i = 0; i < results.length; i++) if (results[i].matchId === matchId) rows.push(results[i]);
  if (!rows.length) return { ok: false, code: 'EMPTY', error: 'Enter at least one result before publishing.' };
  var drafts = 0;
  for (var r = 0; r < rows.length; r++) if (rows[r].status === 'DRAFT') drafts++;
  if (drafts) return { ok: false, code: 'DRAFTS', error: 'Approve every result for ' + matchId + ' before publishing.' };

  var now = new Date();
  var sheet = resultSheet_();
  for (var p = 0; p < rows.length; p++) {
    sheet.getRange(rows[p].row, RESULT_COL.STATUS).setValue('PUBLISHED');
    sheet.getRange(rows[p].row, RESULT_COL.PUBLISHED).setValue(now);
  }
  orgAudit_(actor, 'result-publish', matchId, rows.length + ' result(s) published', 'ok');

  try {
    var match = null;
    var matches = readMatches_();
    for (var m = 0; m < matches.length; m++) if (matches[m].id === matchId) match = matches[m];
    if (match) {
      var teamIds = activeMatchTeamIds_(matchId);
      for (var t = 0; t < teamIds.length; t++) {
        var result = null;
        for (var x = 0; x < rows.length; x++) if (rows[x].teamId === teamIds[t]) result = rows[x];
        if (!result) continue;
        var record = tournamentTeam_(teamIds[t]);
        if (!record) continue;
        var message = 'Results for ' + matchId + ' are published. ' + record.teamName +
          ' finished #' + result.placement + ' with ' + result.kills + ' kills and ' + result.total +
          ' points. Check the public leaderboard for the full standings.';
        createAndSendNotification_(record, 'RESULTS_PUBLISHED', message,
          'RESULTS|' + matchId + '|' + now.toISOString() + '|' + record.id);
      }
    }
  } catch (error) {
    console.error('Result notification failed: ' + messageOf_(error));
  }

  return { ok: true, published: rows.length, message: 'Results published to the public leaderboard.' };
}

function adminResultUnpublish_(payload, actor) {
  var matchId = normaliseMatchId_(payload.matchId);
  if (!matchId) return { ok: false, code: 'MATCH', error: 'Choose a match.' };
  var sheet = resultSheet_();
  var results = readResults_();
  var count = 0;
  for (var i = 0; i < results.length; i++) {
    if (results[i].matchId !== matchId || results[i].status !== 'PUBLISHED') continue;
    sheet.getRange(results[i].row, RESULT_COL.STATUS).setValue('APPROVED');
    sheet.getRange(results[i].row, RESULT_COL.PUBLISHED).setValue('');
    count++;
  }
  if (!count) return { ok: false, code: 'EMPTY', error: 'That match has no published results.' };
  orgAudit_(actor, 'result-unpublish', matchId, count + ' result(s) returned to approved', 'ok');
  return { ok: true, message: 'Results unpublished.' };
}

function publicSchedule_() {
  var matches = readMatches_();
  var results = readResults_();
  var rooms = readRooms_();
  var assignments = readMatchTeams_();
  var codes = matchRoomCodes_();
  var out = [];
  var stageIndex = {};
  for (var i = 0; i < matches.length; i++) {
    var match = matches[i];
    /* Only the configured number of matches per stage is public. */
    var used = stageIndex[match.stage] || 0;
    stageIndex[match.stage] = used + 1;
    if (used >= matchCountForStage_(match.stage)) continue;

    var published = 0;
    for (var r = 0; r < results.length; r++) {
      if (results[r].matchId === match.id && results[r].status === 'PUBLISHED') published++;
    }

    var publicRooms = [];
    for (var c = 0; c < codes.length; c++) {
      var room = roomFor_(rooms, match.id, codes[c]);
      var seats = 0;
      for (var a = 0; a < assignments.length; a++) {
        if (assignments[a].state === 'ACTIVE' && assignments[a].matchId === match.id && assignments[a].room === codes[c]) seats++;
      }
      /* The only place a password can reach the browser: the room's own release
         time has passed. Being "Scheduled" is never enough. */
      var effective = roomScheduleFor_(room, match);
      var publishedHere = 0;
      for (var pr = 0; pr < results.length; pr++) {
        if (results[pr].matchId !== match.id) continue;
        if ((results[pr].room || 'A') !== codes[c]) continue;
        if (results[pr].status === 'PUBLISHED') publishedHere++;
      }
      var released = !!(room && room.roomReleased) && effective.status !== 'CANCELLED';
      publicRooms.push({
        room: codes[c],
        label: roomLabel_(codes[c]),
        seats: seats,
        released: released,
        id: released ? room.roomId : '',
        password: released ? room.roomPassword : '',
        releasedAt: released ? room.releaseAt : '',
        releaseAt: room ? room.releaseLabel : '',
        releaseAtIso: room ? room.releaseAt : '',
        // Room-scoped schedule: each room can play its own map and time.
        map: effective.map,
        scheduledAt: effective.scheduledAt,
        scheduledLabel: effective.scheduledLabel,
        status: effective.status,
        publishedCount: publishedHere
      });
    }

    var firstRoom = publicRooms[0];
    out.push({
      id: match.id,
      map: match.map,
      stage: match.stage,
      roomLabel: match.room,
      scheduledAt: match.scheduledAt,
      scheduledLabel: match.scheduledLabel,
      status: match.status,
      matchRooms: publicRooms,
      rooms: publicRooms,
      room: firstRoom && firstRoom.released
        ? { id: firstRoom.id, password: firstRoom.password, releasedAt: firstRoom.releasedAt }
        : null,
      releaseAt: firstRoom ? firstRoom.releaseAt : match.releaseLabel,
      releaseAtIso: firstRoom ? firstRoom.releaseAtIso : match.releaseAt,
      roomReleased: !!(firstRoom && firstRoom.released),
      resultsPublished: published > 0,
      publishedCount: published,
      notes: match.notes
    });
  }
  return { ok: true, matches: out, serverNow: new Date().toISOString(), generatedAt: new Date().toISOString() };
}

function publicResults_() {
  var assignments = readMatchTeams_();
  var results = attachResultRooms_(readResults_(), assignments);
  var published = [];
  for (var i = 0; i < results.length; i++) {
    if (results[i].status === 'PUBLISHED') {
      published.push({
        matchId: results[i].matchId,
        room: results[i].room || 'A',
        roomLabel: roomLabel_(results[i].room || 'A'),
        teamId: results[i].teamId,
        teamName: results[i].teamName,
        placement: results[i].placement,
        kills: results[i].kills,
        placementPoints: results[i].placementPoints,
        killPoints: results[i].killPoints,
        penaltyPoints: results[i].penaltyPoints || 0,
        total: results[i].total,
        publishedAt: results[i].publishedAt
      });
    }
  }
  // Rank each room separately, #1 through #12. The public table must show the
  // same order as the organiser's result table.
  var tie = tieBreakers_();
  /* Each room is ranked on its own, then every match and every stage gets a
     combined board. Room A's #1 is never assumed to beat Room B's #1. */
  var byMatchRoom = {};
  var byMatch = {};
  for (var p = 0; p < published.length; p++) {
    var roomKey = published[p].matchId + '|' + published[p].room;
    if (!byMatchRoom[roomKey]) byMatchRoom[roomKey] = [];
    byMatchRoom[roomKey].push(published[p]);
    if (!byMatch[published[p].matchId]) byMatch[published[p].matchId] = [];
    byMatch[published[p].matchId].push(published[p]);
  }

  var ranked = [];
  var roomBoards = {};
  var roomKeys = [];
  for (var rk in byMatchRoom) if (Object.prototype.hasOwnProperty.call(byMatchRoom, rk)) roomKeys.push(rk);
  roomKeys.sort();
  for (var k = 0; k < roomKeys.length; k++) {
    var roomRows = sortByTieBreakers_(byMatchRoom[roomKeys[k]], tie);
    for (var rr = 0; rr < roomRows.length; rr++) {
      roomRows[rr].rank = rr + 1;
      ranked.push(roomRows[rr]);
    }
    roomBoards[roomKeys[k]] = roomRows;
  }

  var matchBoards = {};
  var matchIds = [];
  for (var id in byMatch) if (Object.prototype.hasOwnProperty.call(byMatch, id)) matchIds.push(id);
  matchIds.sort();
  for (var m = 0; m < matchIds.length; m++) {
    var rows = sortByTieBreakers_(byMatch[matchIds[m]], tie);
    for (var r = 0; r < rows.length; r++) rows[r].rank = r + 1;
    matchBoards[matchIds[m]] = rows;
  }

  var matches = readMatches_();
  var stageBoards = {};
  for (var s = 0; s < MATCH_STAGES.length; s++) {
    stageBoards[MATCH_STAGES[s]] = stageBoard_(MATCH_STAGES[s], matches, results,
      matchCountForStage_(MATCH_STAGES[s]));
  }

  var rooms = matchRoomCodes_();
  var qualifiers = qualifierState_();
  return {
    ok: true,
    results: ranked,
    roomBoards: roomBoards,
    matchBoards: matchBoards,
    stageBoards: stageBoards,
    // One cumulative table per room, and one combined table across all rooms.
    roomOveralls: roomBoardsByStage_(MATCH_STAGES, rooms, matches, results),
    overallBoard: leaderboard_(results, true, matches, assignments),
    leaderboard: leaderboard_(results, true, matches, assignments),
    rooms: rooms,
    // The selection itself stays private until the organiser publishes it.
    qualifiers: qualifiers.confirmed
      ? qualifierPayload_(true)
      : { confirmed: false, published: false, selected: [], limit: qualifiers.limit },
    tieBreakers: tie,
    generatedAt: new Date().toISOString()
  };
}

function matchScheduleMessage_(match) {
  return 'Match ' + match.id + (match.map ? ' (' + match.map + ')' : '') +
    ' is scheduled for ' + match.scheduledLabel +
    '. Report on time. Room details are released separately at the published release time.';
}

function roomDetailsMessage_(match) {
  return 'Room details for ' + match.id + ': Room ID ' + (match.roomId || '—') +
    ', password ' + (match.roomPassword || '—') + '. Release time: ' + match.releaseLabel + '.';
}

function queueMatchNotifications_(type, match, teamIds, message, eventKey) {
  if (!match || !teamIds || !teamIds.length) return { attempted: 0, sent: 0, skipped: 0, failed: 0 };
  var out = { attempted: 0, sent: 0, skipped: 0, failed: 0 };
  for (var i = 0; i < teamIds.length; i++) {
    var record = tournamentTeam_(teamIds[i]);
    if (!record) continue;
    out.attempted++;
    try {
      var result = createAndSendNotification_(record, type, message,
        'MATCH|' + match.id + '|' + type + '|' + eventKey + '|' + record.id);
      if (result.state === 'SKIPPED') out.skipped++;
      else if (result.state === 'FAILED' || result.state === 'UNCERTAIN') out.failed++;
      else if (result.state === 'SENT' || result.state === 'DELIVERED' || result.state === 'READ') out.sent++;
    } catch (error) {
      out.failed++;
      console.error('Match notification failed: ' + messageOf_(error));
    }
  }
  return out;
}

/**
 * Time-driven reconciliation. Install these from the sheet menu once. They are
 * idempotent: a notification already recorded for the event is not sent again.
 */
function releaseRooms() {
  var matches = readMatches_();
  var now = new Date();
  var sent = 0;
  for (var i = 0; i < matches.length; i++) {
    var match = matches[i];
    if (!match.hasRoom || !match.releaseAt || match.status === 'CANCELLED') continue;
    var release = tournamentDateTime_(match.releaseAt);
    if (!release || release.getTime() > now.getTime()) continue;
    var teams = activeMatchTeamIds_(match.id);
    if (!teams.length) continue;
    var result = queueMatchNotifications_('ROOM_DETAILS', match, teams,
      roomDetailsMessage_(match), 'room|' + match.releaseAt);
    sent += result.sent;
  }
  return sent;
}

function sendMatchReminders() {
  var matches = readMatches_();
  var now = new Date().getTime();
  var sent = 0;
  for (var i = 0; i < matches.length; i++) {
    var match = matches[i];
    if (match.status !== 'SCHEDULED' || !match.scheduledAt) continue;
    var at = tournamentDateTime_(match.scheduledAt);
    if (!at) continue;
    var minutes = (at.getTime() - now) / 60000;
    if (minutes < 0 || minutes > 60) continue;
    var teams = activeMatchTeamIds_(match.id);
    if (!teams.length) continue;
    var result = queueMatchNotifications_('MATCH_REMINDER', match, teams,
      'Reminder: ' + matchScheduleMessage_(match), 'reminder|' + match.scheduledAt);
    sent += result.sent;
  }
  return sent;
}

function installTournamentTriggers() {
  var wanted = ['releaseRooms', 'sendMatchReminders'];
  var existing = ScriptApp.getProjectTriggers();
  var installed = [];
  for (var i = 0; i < existing.length; i++) {
    if (wanted.indexOf(existing[i].getHandlerFunction()) !== -1) installed.push(existing[i].getHandlerFunction());
  }
  if (installed.indexOf('releaseRooms') === -1) {
    ScriptApp.newTrigger('releaseRooms').timeBased().everyMinutes(5).create();
  }
  if (installed.indexOf('sendMatchReminders') === -1) {
    ScriptApp.newTrigger('sendMatchReminders').timeBased().everyMinutes(15).create();
  }
  return { ok: true, installed: wanted };
}

function tournamentSetup() {
  ensureTournamentSheets_();
  var info = {
    ok: true,
    matches: readMatches_().length,
    placementPoints: placementPoints_(),
    killPoints: killPoints_(),
    tieBreakers: tieBreakers_(),
    maxTeams: maxTeams_()
  };
  console.log(JSON.stringify(info));
  return info;
}
